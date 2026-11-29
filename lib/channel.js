/**
 * 飞书通道核心：整个 DSH 宿主里**唯一**的一条飞书长连接。
 *
 * 为什么由插件统一持有：同一个飞书自建 app 被多个插件各起一条 WSClient 时，
 * 事件只会被其中一条收到（互相抢），卡片回调也会丢失。所以这里把
 * 「消息接收（im.message.receive_v1）+ 卡片回调（card.action.trigger）+ 发送」
 * 收在一处，其余插件通过 ctx.feishuChannel 订阅与发送。
 *
 * 设计要点：
 * - SDK 动态 import：宿主是纯 ESM，而且没凭证时完全不需要加载 SDK；
 * - 没凭证不连接、不报错（configured=false 只是状态）；
 * - 启动失败记 lastError 不抛；发送类接口未连接直接抛错，由调用方自己兜；
 * - 订阅者分发不 await：WS 回调必须尽快回 ack，订阅者异常自己吞掉。
 */
import crypto from 'node:crypto';

// SDK 命名空间：sdk.Client / sdk.WSClient / sdk.EventDispatcher / sdk.LoggerLevel
let sdkModule = null;

// 模块态：插件启用期间常驻
let botClient = null; // 发送用 Client
let wsClient = null; // 唯一的长连接
let connected = false;
let lastError = '';
let botOpenId = ''; // bot 自己的 open_id（识别 @机器人 用）
let configured = false; // 是否拿到过完整凭证（与是否连接成功分开）
let startTask = null; // 防重入：进行中的启动任务，重复调用复用同一个 promise
let gen = 0; // 生命周期代号：stop/restart 后让旧的启动流程作废

const messageSubscribers = new Set();
const cardSubscribers = new Set();

/** 非文本消息的占位文案：订阅方至少知道发生了什么类型的消息。 */
const MSG_TYPE_LABELS = {
  image: '[图片]',
  file: '[文件]',
  audio: '[语音]',
  media: '[视频]',
  sticker: '[表情]',
  interactive: '[卡片]',
  share_chat: '[群名片]',
  share_user: '[个人名片]',
  post: '[富文本]',
  system: '[系统消息]',
};

async function loadSdk() {
  if (!sdkModule) sdkModule = await import('@larksuiteoapi/node-sdk');
  return sdkModule;
}

/** 事件里的 content 是 JSON 字符串；解析失败给空对象，不让一条坏消息搞挂分发。 */
function parseContent(raw) {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

/** 一条消息里能看的正文：text 消息取 content.text，其它类型给占位。 */
function extractText(msgType, content) {
  if (msgType === 'text') {
    const text = content?.text;
    return typeof text === 'string' ? text : '';
  }
  return MSG_TYPE_LABELS[msgType] || `[${msgType || '未知消息'}]`;
}

/** 把 im.message.receive_v1 拍平成订阅方认的稳定形状。 */
export function normalizeMessage(data) {
  const message = (data && data.message) || {};
  // 事件 v2 的 sender 在 data.sender；个别版本挂在 message.sender 上，两边都认
  const sender = (data && data.sender) || message.sender || {};
  const senderId = sender.sender_id && typeof sender.sender_id === 'object' ? sender.sender_id : {};
  const msgType = String(message.message_type || message.msg_type || '');
  const content = parseContent(message.content);
  return {
    messageId: String(message.message_id || ''),
    chatId: String(message.chat_id || ''),
    // group / p2p；事件里字段叫 chat_type
    chatType: message.chat_type === 'p2p' ? 'p2p' : 'group',
    sender: {
      id: String(senderId.open_id || senderId.user_id || sender.open_id || ''),
      open_id: String(sender.open_id || senderId.open_id || ''),
      sender_type: String(sender.sender_type || ''),
    },
    text: extractText(msgType, content),
    msgType,
    mentions: Array.isArray(message.mentions) ? message.mentions : [],
    parentId: String(message.parent_id || ''),
    rootId: String(message.root_id || ''),
    threadId: String(message.thread_id || ''),
    // create_time 是毫秒时间戳字符串
    time: Number(message.create_time) || 0,
  };
}

/** 把 card.action.trigger 拍平成订阅方认的稳定形状。 */
export function normalizeCardAction(data) {
  const action = (data && data.action) || {};
  const value = action.value && typeof action.value === 'object' ? action.value : {};
  return {
    action: value.action,
    actionId: value.actionId,
    value,
    operator: (data?.operator?.open_id) || '',
    chatId: data?.context?.open_chat_id || '',
    messageId: data?.context?.open_message_id || '',
  };
}

/** 逐个调用订阅者；Promise.allSettled 保证一个订阅者抛错不连累其它人。 */
function fanout(subscribers, payload) {
  if (!subscribers.size) return;
  const tasks = [];
  for (const fn of [...subscribers]) {
    try {
      tasks.push(Promise.resolve(fn(payload)).catch(() => {}));
    } catch {
      /* 同步抛错也吞掉：WS 回调不能被订阅者拖住 */
    }
  }
  // 不 await：WS 回包要尽快，订阅方异步处理自己的事
  Promise.allSettled(tasks).catch(() => {});
}

/**
 * im.message.receive_v1 处理：拍平后异步分发给 messageSubscribers。
 * 必须返回对象（SDK 把返回值当回调应答），异常也不能冒泡。
 */
export function onMessageEvent(data) {
  try {
    const message = normalizeMessage(data);
    if (!message.messageId) return {};
    fanout(messageSubscribers, message);
  } catch {
    /* 事件形状不对就算了，别让 SDK 收到异常 */
  }
  return {};
}

/** card.action.trigger 处理：拍平后分发给 cardSubscribers；返回 {} 即 ack。 */
export function onCardEvent(data) {
  try {
    fanout(cardSubscribers, normalizeCardAction(data));
  } catch {
    /* 单次点击失败不影响后续事件 */
  }
  return {};
}

/** 查 bot 身份：GET /open-apis/bot/v3/info → data.bot.open_id。失败返回 ''。 */
async function fetchBotOpenId(client) {
  try {
    const result = await client.request({
      url: '/open-apis/bot/v3/info',
      method: 'GET',
    });
    const code = result?.code;
    if (code !== undefined && code !== 0) return '';
    return String(result?.bot?.open_id || result?.data?.bot?.open_id || '');
  } catch {
    return '';
  }
}

async function doStart(creds) {
  // 已有连接实例（已连接或正在自动重连）：不再起第二条，直接回当前状态
  if (wsClient) return state();
  const appId = typeof creds?.appId === 'string' ? creds.appId.trim() : '';
  const appSecret = typeof creds?.appSecret === 'string' ? creds.appSecret.trim() : '';
  if (!appId || !appSecret) {
    lastError = ''; // 没配凭证不是错误，是未启用
    connected = false;
    configured = false;
    return state();
  }
  configured = true;
  const myGen = ++gen;
  try {
    const sdk = await loadSdk();
    if (myGen !== gen) return state(); // 启动期间被 stop / restart 掉了
    const eventDispatcher = new sdk.EventDispatcher({}).register({
      'card.action.trigger': onCardEvent,
      'im.message.receive_v1': onMessageEvent,
    });
    const client = new sdk.Client({ appId, appSecret });
    // loggerLevel 压到 error：长连接重连日志默认太吵。
    // 回调只服务状态：连接真正就绪才算 connected，断开/重连失败记 lastError。
    const ws = new sdk.WSClient({
      appId,
      appSecret,
      loggerLevel: sdk.LoggerLevel?.error,
      onReady: () => {
        if (myGen !== gen) return;
        connected = true;
        lastError = '';
      },
      onError: (error) => {
        if (myGen !== gen) return;
        connected = false;
        lastError = String((error && error.message) || error || '飞书长连接失败');
      },
      onReconnecting: () => {
        if (myGen !== gen) return;
        connected = false;
      },
      onReconnected: () => {
        if (myGen !== gen) return;
        connected = true;
        lastError = '';
      },
    });
    botClient = client;
    wsClient = ws;
    await ws.start({ eventDispatcher });
    if (myGen !== gen) {
      // start 期间被 stop / restart：这条连接已过期，关掉别留后台重连循环
      try {
        ws.close({ force: true });
      } catch {
        /* 已关就算了 */
      }
      if (wsClient === ws) wsClient = null;
      if (!wsClient) botClient = null;
      return state();
    }
    const openId = await fetchBotOpenId(client);
    if (myGen !== gen) return state();
    botOpenId = openId;
    // connected 只由 SDK 的 onReady / onReconnected 回调置真：start() 只是发起握手，
    // 握手失败时 SDK 会自己进后台重连循环，所以这里不抛，只把状态记进 lastError。
    if (!connected) {
      const status = typeof ws.getConnectionStatus === 'function' ? ws.getConnectionStatus() : null;
      lastError = `长连接未建立（${status?.state || 'unknown'}，SDK 会自动重连）`;
    }
  } catch (error) {
    // 起不来记错误不冒泡：插件其余功能照常
    if (myGen === gen) {
      lastError = String((error && error.message) || error);
      connected = false;
      try {
        wsClient?.close?.({ force: true });
      } catch {
        /* 半成品关不掉也不影响 */
      }
      wsClient = null;
      botClient = null;
      botOpenId = '';
    }
  }
  return state();
}

/**
 * 启动长连接。没凭证时静默跳过（state().configured=false）。
 * 重复调用复用进行中的启动任务；已连接时直接返回状态。
 */
export function start(creds) {
  if (startTask) return startTask;
  startTask = doStart(creds).finally(function () {
    startTask = null;
  });
  return startTask;
}

/** 发送时的公共返回处理：SDK 回 { code, msg, data:{ message_id } }。 */
function messageIdOf(result, what) {
  if (result && typeof result.code !== 'undefined' && result.code !== 0) {
    throw new Error(`${what}失败：${result.msg || result.code}`);
  }
  return String(result?.data?.message_id || '');
}

/**
 * 发文本消息。opts.replyToMessageId 时回复该消息（thread 为 true 则回复到话题里），
 * 否则直接发到 chatId。未连接抛错，调用方自己兜。
 */
export async function sendText(chatId, text, opts = {}) {
  if (!botClient) throw new Error('飞书通道未连接，无法发送文本消息');
  if (!chatId) throw new Error('发送文本消息缺少 chatId');
  const content = JSON.stringify({ text: String(text ?? '') });
  if (opts.replyToMessageId) {
    const result = await botClient.im.message.reply({
      path: { message_id: String(opts.replyToMessageId) },
      data: {
        content,
        msg_type: 'text',
        // 回复到话题（thread）里，普通回复留空
        reply_in_thread: opts.thread === true,
      },
    });
    return messageIdOf(result, '回复文本消息');
  }
  const result = await botClient.im.message.create({
    params: { receive_id_type: 'chat_id' },
    data: {
      receive_id: String(chatId),
      msg_type: 'text',
      content,
    },
  });
  return messageIdOf(result, '发送文本消息');
}

/**
 * 发交互卡片（card 是飞书卡片 JSON 对象）。opts 与 sendText 一致。
 * 未连接抛错，调用方自己兜。
 */
export async function sendCard(chatId, card, opts = {}) {
  if (!botClient) throw new Error('飞书通道未连接，无法发送卡片');
  if (!chatId) throw new Error('发送卡片缺少 chatId');
  const content = JSON.stringify(card ?? {});
  if (opts.replyToMessageId) {
    const result = await botClient.im.message.reply({
      path: { message_id: String(opts.replyToMessageId) },
      data: {
        content,
        msg_type: 'interactive',
        reply_in_thread: opts.thread === true,
      },
    });
    return messageIdOf(result, '回复卡片');
  }
  const result = await botClient.im.message.create({
    params: { receive_id_type: 'chat_id' },
    data: {
      receive_id: String(chatId),
      msg_type: 'interactive',
      content,
    },
  });
  return messageIdOf(result, '发送卡片');
}

/**
 * 更新已发送的**文本**消息（流式输出用）。
 *
 * SDK 的 im.message.update 走 PUT /open-apis/im/v1/messages/:message_id，
 * 只支持文本/富文本；卡片请用 im.message.patch（PATCH）更新。
 * 未连接抛错，调用方自己兜。
 */
export async function updateMessage(messageId, patch = {}) {
  if (!botClient) throw new Error('飞书通道未连接，无法更新消息');
  if (!messageId) throw new Error('更新消息缺少 messageId');
  const id = String(messageId);
  const data = {
    content: JSON.stringify({ text: String(patch?.text ?? '') }),
    msg_type: 'text',
  };
  // SDK 1.77 的 im.message.update 走 PUT /open-apis/im/v1/messages/:message_id；
  // 万一将来改名或删除，退回原生 PATCH（同一路径，飞书对文本消息两者都收）。
  const update = botClient.im?.message?.update;
  const result =
    typeof update === 'function'
      ? await update.call(botClient.im.message, { path: { message_id: id }, data })
      : await botClient.request({
          url: `/open-apis/im/v1/messages/${encodeURIComponent(id)}`,
          method: 'PATCH',
          data,
        });
  return messageIdOf(result, '更新消息');
}

/**
 * 更新已发送的**卡片**消息（流式渲染用）。
 *
 * SDK 的 im.message.patch 走 PATCH /open-apis/im/v1/messages/:message_id，
 * data.content 是整张卡片的 JSON 字符串（「更新已发送的消息卡片」接口）；
 * 文本消息请用 updateMessage。未连接抛错，调用方自己兜。
 */
export async function updateCard(messageId, card) {
  if (!botClient) throw new Error('飞书通道未连接，无法更新卡片');
  if (!messageId) throw new Error('更新卡片缺少 messageId');
  const id = String(messageId);
  const data = { content: JSON.stringify(card ?? {}) };
  // 与 updateMessage 同样的兜底：SDK 方法缺失时退回原生 PATCH（同一路径）。
  const patch = botClient.im?.message?.patch;
  const result =
    typeof patch === 'function'
      ? await patch.call(botClient.im.message, { path: { message_id: id }, data })
      : await botClient.request({
          url: `/open-apis/im/v1/messages/${encodeURIComponent(id)}`,
          method: 'PATCH',
          data,
        });
  // patch 成功时 data 为空对象，没有 message_id；这里回传入参 id 方便调用方串联。
  messageIdOf(result, '更新卡片');
  return id;
}

// ── CardKit 原生流式卡片（打字机效果）──────────────────────────────
// 协议（open.feishu.cn/document/cardkit-v1/streaming-updates-openapi-overview）：
//   1. cardkit.v1.card.create 创建卡片实体（card_json 2.0）→ card_id
//   2. im 发消息，content = {type:'card', data:{card_id}} → message_id
//   3. cardkit.v1.cardElement.content 传全量文本 → 平台按增量打字机输出
//   4. cardkit.v1.card.settings 关 streaming_mode（必须做，否则浪费实体）
// sequence 每卡严格递增，由调用方（bridge 的 round）持有；uuid 每次新生成。

/** 卡片实体 API 集合；SDK 版本过旧时返回 null，由调用方走降级路径。 */
function cardkitApi() {
  const kit = botClient && botClient.cardkit ? botClient.cardkit.v1 : null;
  if (!kit) return null;
  if (
    !kit.card ||
    typeof kit.card.create !== 'function' ||
    typeof kit.card.settings !== 'function' ||
    typeof kit.card.update !== 'function' ||
    !kit.cardElement ||
    typeof kit.cardElement.content !== 'function'
  ) {
    return null;
  }
  return kit;
}

/** CardKit 响应格式与 im 一致：code !== 0 视为失败并抛出。 */
function ensureOk(result, what) {
  if (result && typeof result.code !== 'undefined' && result.code !== 0) {
    throw new Error(`${what}失败：${result.msg || result.code}`);
  }
  return result;
}

/** 生成一个合法递增序号；非法输入直接抛，避免把 NaN 发给平台。 */
function normalizeSequence(sequence) {
  const value = Number(sequence);
  if (!Number.isFinite(value) || value <= 0) throw new Error('流式卡片操作缺少有效的 sequence');
  return Math.floor(value);
}

/**
 * 创建流式卡片实体并发送（opts 与 sendText 一致：replyToMessageId / thread）。
 * 返回 { messageId, cardId }；任一步失败都抛错，调用方回退 patch 路径。
 * 发送失败时尽力关闭实体（sequence=1），避免留下 10 分钟自动关闭的僵尸卡片。
 */
export async function createStreamCard(chatId, cardJson, opts = {}) {
  if (!botClient) throw new Error('飞书通道未连接，无法创建流式卡片');
  if (!chatId) throw new Error('创建流式卡片缺少 chatId');
  const kit = cardkitApi();
  if (!kit) throw new Error('当前飞书 SDK 不支持 CardKit 流式卡片');
  const created = await kit.card.create({
    data: { type: 'card_json', data: JSON.stringify(cardJson ?? {}) },
  });
  ensureOk(created, '创建流式卡片实体');
  const cardId = String(created?.data?.card_id || '');
  if (!cardId) throw new Error('创建流式卡片实体失败：没有返回 card_id');
  // 发送时只引用实体 ID；发送者必须是创建实体的同一应用。
  const content = JSON.stringify({ type: 'card', data: { card_id: cardId } });
  try {
    if (opts.replyToMessageId) {
      const result = await botClient.im.message.reply({
        path: { message_id: String(opts.replyToMessageId) },
        data: {
          content,
          msg_type: 'interactive',
          reply_in_thread: opts.thread === true,
        },
      });
      return { messageId: messageIdOf(result, '回复流式卡片'), cardId };
    }
    const result = await botClient.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: String(chatId),
        msg_type: 'interactive',
        content,
      },
    });
    return { messageId: messageIdOf(result, '发送流式卡片'), cardId };
  } catch (error) {
    // 实体已建好但没发出去：尽力关掉，原始错误照常抛给调用方。
    try {
      await closeStreamCard(cardId, 1);
    } catch {
      /* 关不掉就等平台 10 分钟自动关闭 */
    }
    throw error;
  }
}

/**
 * 流式写入文本（全量）：平台比对新旧文本，旧文本是新文本前缀时增量打字机输出。
 * sequence 必须严格递增（调用方负责）；uuid 每次新生成保证幂等语义。
 */
export async function streamCardText(cardId, elementId, text, sequence) {
  if (!botClient) throw new Error('飞书通道未连接，无法流式更新卡片');
  if (!cardId) throw new Error('流式更新卡片缺少 cardId');
  if (!elementId) throw new Error('流式更新卡片缺少 elementId');
  const kit = cardkitApi();
  if (!kit) throw new Error('当前飞书 SDK 不支持 CardKit 流式卡片');
  const result = await kit.cardElement.content({
    path: { card_id: String(cardId), element_id: String(elementId) },
    data: {
      content: String(text ?? ''),
      sequence: normalizeSequence(sequence),
      uuid: crypto.randomUUID(),
    },
  });
  ensureOk(result, '流式更新卡片文本');
  return true;
}

/**
 * 全量替换卡片实体（收尾时换 header 颜色/状态用，卡片 JSON 2.0）。
 * sequence 与 content 共享同一递增计数器；失败抛错，调用方自行降级。
 */
export async function updateStreamCard(cardId, cardJson, sequence) {
  if (!botClient) throw new Error('飞书通道未连接，无法更新流式卡片');
  if (!cardId) throw new Error('更新流式卡片缺少 cardId');
  const kit = cardkitApi();
  if (!kit) throw new Error('当前飞书 SDK 不支持 CardKit 流式卡片');
  const result = await kit.card.update({
    path: { card_id: String(cardId) },
    data: {
      card: { type: 'card_json', data: JSON.stringify(cardJson ?? {}) },
      sequence: normalizeSequence(sequence),
      uuid: crypto.randomUUID(),
    },
  });
  ensureOk(result, '更新流式卡片');
  return true;
}

/**
 * 结束流式（streaming_mode:false）。不关会浪费卡片实体（平台 10 分钟才自动关），
 * 且流式模式下交互回调不能立即更新卡片。summary 可选，用于消息列表预览。
 * 失败抛错，调用方兜（收尾失败不影响已展示的正文）。
 */
export async function closeStreamCard(cardId, sequence, summary) {
  if (!botClient) throw new Error('飞书通道未连接，无法结束流式卡片');
  if (!cardId) throw new Error('结束流式卡片缺少 cardId');
  const kit = cardkitApi();
  if (!kit) throw new Error('当前飞书 SDK 不支持 CardKit 流式卡片');
  const config = { streaming_mode: false };
  if (typeof summary === 'string' && summary.trim()) config.summary = { content: summary.trim() };
  const result = await kit.card.settings({
    path: { card_id: String(cardId) },
    data: {
      settings: JSON.stringify({ config }),
      sequence: normalizeSequence(sequence),
      uuid: crypto.randomUUID(),
    },
  });
  ensureOk(result, '结束流式卡片');
  return true;
}

/** 订阅消息事件，返回取消订阅函数。 */
export function onMessage(fn) {
  if (typeof fn !== 'function') return () => {};
  messageSubscribers.add(fn);
  return function unsubscribe() {
    messageSubscribers.delete(fn);
  };
}

/** 订阅卡片按钮回调，返回取消订阅函数。 */
export function onCardAction(fn) {
  if (typeof fn !== 'function') return () => {};
  cardSubscribers.add(fn);
  return function unsubscribe() {
    cardSubscribers.delete(fn);
  };
}

/** 底层 Client（需要调别的飞书接口时用；未连接为 null）。 */
export function getClient() {
  return botClient;
}

/** 当前 SDK 是否支持 CardKit 流式卡片（版本过旧时为 false，bridge 据此走降级）。 */
export function supportsStreamCard() {
  return cardkitApi() !== null;
}

/** bot 自己的 open_id（未连接或查询失败为空字符串）。 */
export function getBotOpenId() {
  return botOpenId;
}

/** 给 HTTP 用的状态：不暴露 appSecret。 */
export function state() {
  return {
    configured,
    connected,
    error: lastError || '',
    botOpenId: botOpenId || '',
  };
}

/** 停长连接：SDK 的 WSClient 只有 close({force})，没有 stop()。 */
export function stop() {
  gen += 1; // 进行中的启动流程作废
  try {
    wsClient?.close?.({ force: true });
  } catch {
    /* 已关就算了 */
  }
  wsClient = null;
  botClient = null;
  connected = false;
  configured = false;
  botOpenId = '';
  return state();
}

/** 凭证变更后重启（等上一次启动收尾 → stop → start）。 */
export async function restart(creds) {
  if (startTask) {
    try {
      await startTask;
    } catch {
      /* 上一次启动失败也照样重启 */
    }
  }
  stop();
  return start(creds);
}
