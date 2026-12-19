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

// 上传上限（飞书接口硬限制）：im.file.create 30MB、im.image.create 10MB，且都拒绝空文件。
const MAX_FILE_BYTES = 30 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
// 云文档缓存：tenant.query 拿到的企业域名（文档链接的 host）。失败缓存空串，避免每条都重试。
let docDomainCache = null;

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

/**
 * 事件里的 content 是 JSON 字符串；解析失败给空对象，不让一条坏消息搞挂分发。
 * 有些 SDK 版本 / 测试桩直接给对象，这里原样返回（只认普通对象，数组当空）。
 */
function parseContent(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/**
 * 富文本（post）的正文体：可能是 {title, content}，也可能按语言包一层
 * {zh_cn:{title,content}, en_us:{...}}；统一取一份可读的。
 */
function postBody(content) {
  if (!content || typeof content !== 'object') return {};
  if (Array.isArray(content.content)) return content;
  for (const key of ['zh_cn', 'en_us', 'ja_jp']) {
    const value = content[key];
    if (value && typeof value === 'object' && Array.isArray(value.content)) return value;
  }
  for (const value of Object.values(content)) {
    if (value && typeof value === 'object' && Array.isArray(value.content)) return value;
  }
  return {};
}

/** 富文本里的可见文本（段落文本 + 链接文字），标题另起一行。 */
function postText(content) {
  const body = postBody(content);
  const lines = [];
  for (const row of Array.isArray(body.content) ? body.content : []) {
    if (!Array.isArray(row)) continue;
    let line = '';
    for (const element of row) {
      if (!element || typeof element !== 'object') continue;
      if ((element.tag === 'text' || element.tag === 'a') && typeof element.text === 'string') {
        line += element.text;
      }
    }
    if (line.trim()) lines.push(line.trim());
  }
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  return title ? (lines.length ? title + '\n' + lines.join('\n') : title) : lines.join('\n');
}

/**
 * 一条消息里携带的媒体（图片/文件）。
 * 返回 [{ kind:'image'|'file', key, name, messageId }]：key 是下载用的 image_key /
 * file_key，messageId 是资源所属消息（引用消息的附件要按它下载）。
 */
export function collectMedia(msgType, content, messageId = '') {
  const out = [];
  const id = String(messageId || '');
  const push = (kind, key, name) => {
    if (!key) return;
    out.push({ kind, key: String(key), name: String(name || ''), messageId: id });
  };
  if (msgType === 'image') {
    push('image', content?.image_key, '');
  } else if (msgType === 'file') {
    push('file', content?.file_key, content?.file_name);
  } else if (msgType === 'post') {
    const body = postBody(content);
    for (const row of Array.isArray(body.content) ? body.content : []) {
      if (!Array.isArray(row)) continue;
      for (const element of row) {
        if (!element || typeof element !== 'object') continue;
        if (element.tag === 'img') push('image', element.image_key, '');
        else if (element.tag === 'file') push('file', element.file_key, element.file_name);
      }
    }
  }
  return out;
}

/** 一条消息里能看的正文：text 取 content.text，post 取富文本，其它类型给占位。 */
function extractText(msgType, content) {
  if (msgType === 'text') {
    const text = content?.text;
    return typeof text === 'string' ? text : '';
  }
  // 富文本：纯图片/文件的 post 没有可见文本，这里给空串（媒体在 media 里带上）。
  if (msgType === 'post') return postText(content);
  return MSG_TYPE_LABELS[msgType] || `[${msgType || '未知消息'}]`;
}

/** 把 im.message.receive_v1 拍平成订阅方认的稳定形状。 */
export function normalizeMessage(data) {
  const message = (data && data.message) || {};
  // 事件 v2 的 sender 在 data.sender；个别版本挂在 message.sender 上，两边都认
  const sender = (data && data.sender) || message.sender || {};
  const senderId = sender.sender_id && typeof sender.sender_id === 'object' ? sender.sender_id : {};
  // received 事件用 message_type；im.message.get 是 msg_type，两边都认。
  const msgType = String(message.message_type || message.msg_type || '');
  // content 可能是 JSON 字符串（事件）或对象（机器人的内部事件 / 测试桩）。
  const content = parseContent(message.content ?? message.body?.content);
  const messageId = String(message.message_id || '');
  // 话题/引用关系：不同版本/形态可能把 parent_id/root_id/thread_id 放在 message
  // 顶层，也可能随 event 一起拍在上层（data.parent_id 等）；两边都认。
  const parentId = String(message.parent_id || data?.parent_id || '');
  const rootId = String(message.root_id || data?.root_id || '');
  const threadId = String(message.thread_id || data?.thread_id || '');
  return {
    messageId,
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
    // 原始 content（JSON 对象）：引用消息 / 附件提取用，订阅方通常只读 text。
    content,
    // 本条消息携带的图片/文件（post 富文本会展开成多个）
    media: collectMedia(msgType, content, messageId),
    mentions: Array.isArray(message.mentions) ? message.mentions : [],
    parentId,
    rootId,
    threadId,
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
 * 发消息的公共骨架：回复（opts.replyToMessageId，thread 决定是否进话题）或直发群。
 * msgType 由调用方给（file / image / interactive / text），content 是已序列化的 JSON。
 */
async function sendMessage(chatId, msgType, content, opts, what) {
  if (!botClient) throw new Error('飞书通道未连接，无法发送' + what);
  if (!chatId) throw new Error('发送' + what + '缺少 chatId');
  if (opts.replyToMessageId) {
    const result = await botClient.im.message.reply({
      path: { message_id: String(opts.replyToMessageId) },
      data: {
        content,
        msg_type: msgType,
        // 回复到话题（thread）里，普通回复留空
        reply_in_thread: opts.thread === true,
      },
    });
    return messageIdOf(result, '回复' + what);
  }
  const result = await botClient.im.message.create({
    params: { receive_id_type: 'chat_id' },
    data: {
      receive_id: String(chatId),
      msg_type: msgType,
      content,
    },
  });
  return messageIdOf(result, '发送' + what);
}

/**
 * 发交互卡片（card 是飞书卡片 JSON 对象）。opts 与 sendText 一致。
 * 未连接抛错，调用方自己兜。
 */
export async function sendCard(chatId, card, opts = {}) {
  return sendMessage(chatId, 'interactive', JSON.stringify(card ?? {}), opts, '卡片');
}

/**
 * 扩展名 → im.file.create 的 file_type。
 *
 * 飞书只认 opus/mp4/pdf/doc/xls/ppt/stream 七种：md / txt / csv / zip 等
 * 一律按流式文件（stream）上传，文件名保持原样，群里仍显示真实文件名与后缀。
 */
export function fileTypeOf(name) {
  const ext = String(name || '').toLowerCase().split('.').pop() || '';
  switch (ext) {
    case 'pdf':
      return 'pdf';
    case 'doc':
    case 'docx':
      return 'doc';
    case 'xls':
    case 'xlsx':
      return 'xls';
    case 'ppt':
    case 'pptx':
      return 'ppt';
    case 'mp4':
      return 'mp4';
    case 'opus':
      return 'opus';
    default:
      return 'stream';
  }
}

/** 上传响应兼容两种形态：{file_key} 或 {code,data:{file_key}}。 */
function fileKeyOf(result, what) {
  if (result && typeof result.code !== 'undefined' && result.code !== 0) {
    throw new Error(`${what}失败：${result.msg || result.code}`);
  }
  const key = String(result?.file_key || result?.data?.file_key || '');
  if (!key) throw new Error(`${what}失败：没有返回 file_key`);
  return key;
}

/**
 * 发送文件消息到群/话题。
 *
 * files: { buffer, name } —— buffer 是文件内容（Uint8Array 亦可），name 是上传后的文件名。
 * 上传走 im.file.create（30MB 上限、拒绝空文件），再用 msg_type:'file' 发消息；
 * 文件名由上传时决定，消息 content 只带 file_key。
 * opts 与 sendText 一致（replyToMessageId / thread）；返回 messageId。
 * 未连接、空文件、超过 30MB、接口失败都抛错，由调用方兜。
 *
 * 为什么用 Buffer 而不是 ReadStream：30MB 上限已经把内存占用封死，Buffer 让
 * 调用方可以先读一次、必要时重试（流一旦开始读就不能重放）；bridge 侧读文件
 * 也用 fs.readFileSync，逻辑更简单。
 */
export async function sendFile(chatId, files = {}, opts = {}) {
  if (!chatId) throw new Error('发送文件缺少 chatId');
  const buffer = Buffer.isBuffer(files.buffer) ? files.buffer : Buffer.from(files.buffer || []);
  const name = String(files.name || '').trim() || 'file';
  // 先做纯本地校验（空文件/超限），不依赖连接状态，便于调用方提前失败。
  if (!buffer.length) throw new Error('发送文件失败：文件内容为空（飞书不接受空文件）');
  if (buffer.length > MAX_FILE_BYTES) {
    throw new Error('发送文件失败：' + name + ' 超过 30MB 上限（' + buffer.length + ' 字节）');
  }
  if (!botClient) throw new Error('飞书通道未连接，无法发送文件');
  const uploaded = await botClient.im.file.create({
    data: {
      file_type: fileTypeOf(name),
      file_name: name,
      file: buffer,
    },
  });
  const fileKey = fileKeyOf(uploaded, '上传文件');
  return sendMessage(chatId, 'file', JSON.stringify({ file_key: fileKey }), opts, '文件');
}

/**
 * 发送图片消息到群/话题。
 *
 * images: { buffer, name }（name 仅用于日志/错误信息，飞书 image 上传不带文件名）。
 * 上传走 im.image.create（image_type:'message'，10MB 上限、拒绝空图），
 * 再用 msg_type:'image' 发消息。opts 与 sendText 一致；返回 messageId。
 * 未连接、空图、超过 10MB、接口失败都抛错，由调用方兜。
 */
export async function sendImage(chatId, images = {}, opts = {}) {
  if (!chatId) throw new Error('发送图片缺少 chatId');
  const buffer = Buffer.isBuffer(images.buffer) ? images.buffer : Buffer.from(images.buffer || []);
  const name = String(images.name || '').trim() || 'image';
  // 先做纯本地校验（空图/超限），不依赖连接状态。
  if (!buffer.length) throw new Error('发送图片失败：图片内容为空');
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new Error('发送图片失败：' + name + ' 超过 10MB 上限（' + buffer.length + ' 字节）');
  }
  if (!botClient) throw new Error('飞书通道未连接，无法发送图片');
  const uploaded = await botClient.im.image.create({
    data: { image_type: 'message', image: buffer },
  });
  if (uploaded && typeof uploaded.code !== 'undefined' && uploaded.code !== 0) {
    throw new Error('上传图片失败：' + (uploaded.msg || uploaded.code));
  }
  const imageKey = String(uploaded?.image_key || uploaded?.data?.image_key || '');
  if (!imageKey) throw new Error('上传图片失败：没有返回 image_key');
  return sendMessage(chatId, 'image', JSON.stringify({ image_key: imageKey }), opts, '图片');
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

/**
 * 把卡片 JSON 1.0 组件粗略翻译成 2.0 兼容形态（cardkit.card.update 只收 2.0）：
 * - div + lark_md/plain_text → markdown（2.0 用 markdown 取代 div 文本）；
 * - note → markdown（2.0 没有 note 组件，拍平成小字说明行）；
 * - action / button / header / column_set 等两边同名，原样保留。
 * 已经是 2.0（有 schema / body）的原样返回。
 */
function upgradeElement(element) {
  if (!element || typeof element !== 'object') return element;
  if (element.tag === 'div' && element.text && typeof element.text === 'object') {
    const text = element.text;
    const content = typeof text.content === 'string' ? text.content : '';
    return { tag: 'markdown', content };
  }
  if (element.tag === 'note' && Array.isArray(element.elements)) {
    const content = element.elements
      .map((row) => (row && typeof row.content === 'string' ? row.content : ''))
      .filter(Boolean)
      .join(' ');
    return { tag: 'markdown', content };
  }
  return element;
}

function upgradeCardJson(card) {
  const value = card && typeof card === 'object' ? card : {};
  if (value.schema === '2.0' || (value.body && Array.isArray(value.body.elements))) return value;
  const config = value.config && typeof value.config === 'object' ? { ...value.config } : {};
  // 流式标记在实体更新时无意义，还会把卡片锁在「生成中」。
  delete config.streaming_mode;
  delete config.streaming_config;
  config.update_multi = true;
  const elements = Array.isArray(value.elements) ? value.elements.map(upgradeElement) : [];
  const upgraded = { schema: '2.0', config, body: { elements } };
  // 2.0 header 把模板色放在 header.template，结构同名，直接带过去。
  if (value.header) upgraded.header = value.header;
  return upgraded;
}

/**
 * 更新卡片（健壮版）：先走 patch（im.message.patch），失败再走 CardKit
 * idConvert(message_id → card_id) + card.update 全量替换。
 *
 * 为什么需要降级：交互卡片（问答/权限）常被平台视为「卡片实体」，
 * im.message.patch 对 2.0 卡片 / 流式实体不生效（点击后没有反馈）；
 * cardkit.card.update 才是实体更新的正路。
 *
 * 返回 'patch' | 'cardkit'；两条路都失败时抛错，调用方记日志不影响主流程。
 * opts.cardId 可选：已知实体 id 时直接用（省一次 idConvert）；sequence 同样可选。
 * opts.client 仅供测试注入：默认用通道自己的 Client。
 */
export async function updateCardRobust(messageId, card, { cardId, sequence = 1, client = null } = {}) {
  if (!messageId) throw new Error('更新卡片缺少 messageId');
  // 测试注入时 patch 走原生请求（同样没连接会抛），保证降级分支可覆盖。
  const activeClient = client || botClient;
  let patchError = null;
  try {
    if (activeClient && activeClient !== botClient) {
      const result = await activeClient.request({
        url: `/open-apis/im/v1/messages/${encodeURIComponent(String(messageId))}`,
        method: 'PATCH',
        data: { content: JSON.stringify(card ?? {}) },
      });
      messageIdOf(result, '更新卡片');
    } else {
      await updateCard(messageId, card);
    }
    return 'patch';
  } catch (error) {
    patchError = error;
  }
  const cardApi = activeClient?.cardkit?.v1?.card ?? null;
  if (!cardApi || typeof cardApi.update !== 'function' || typeof cardApi.idConvert !== 'function') {
    throw patchError;
  }
  let entityId = String(cardId || '');
  try {
    if (!entityId) {
      // idConvert 把「消息 id」转成「卡片实体 id」；接口已不推荐但仍是实体更新的入口。
      const converted = await cardApi.idConvert({ data: { message_id: String(messageId) } });
      ensureOk(converted, '转换卡片实体 ID');
      entityId = String(converted?.data?.card_id || '');
    }
    if (!entityId) throw patchError;
    const result = await cardApi.update({
      path: { card_id: entityId },
      data: {
        card: { type: 'card_json', data: JSON.stringify(upgradeCardJson(card)) },
        sequence: normalizeSequence(sequence),
        uuid: crypto.randomUUID(),
      },
    });
    ensureOk(result, '更新卡片实体');
    return 'cardkit';
  } catch (error) {
    // 两条路都失败：把 patch 的错误串进信息里，日志里能看到完整链路。
    const text = String((error && error.message) || error || '');
    const prior = String((patchError && patchError.message) || patchError || '');
    throw new Error('更新卡片失败（patch + cardkit 均失败）：' + text + '；patch: ' + prior);
  }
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

/** 从下载响应的 headers 里取 content-type（大小写不敏感，去掉 charset 参数）。 */
function contentTypeOf(headers) {
  if (!headers || typeof headers !== 'object') return '';
  let raw;
  if (typeof headers.get === 'function') {
    raw = headers.get('content-type');
  } else {
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'content-type') {
        raw = headers[key];
        break;
      }
    }
  }
  if (Array.isArray(raw)) raw = raw[0];
  const text = String(raw ?? '').split(';')[0].trim().toLowerCase();
  // axios 风格的 headers 可能带字符集/参数，上面已切掉
  return text;
}

/**
 * 下载消息里的资源（图片 / 文件）。
 * type: 'image' | 'file'（与飞书接口 params.type 一致）。
 * 返回 { buffer, contentType }；未连接、接口报错、流读取失败都抛错，调用方兜。
 */
export async function downloadResource(messageId, fileKey, type) {
  if (!botClient) throw new Error('飞书通道未连接，无法下载附件');
  if (!messageId || !fileKey) throw new Error('下载附件缺少 message_id / file_key');
  const kind = type === 'file' ? 'file' : 'image';
  let response;
  try {
    response = await botClient.im.messageResource.get({
      path: { message_id: String(messageId), file_key: String(fileKey) },
      params: { type: kind },
    });
  } catch (error) {
    throw new Error('下载附件失败：' + String((error && error.message) || error));
  }
  if (!response || typeof response.getReadableStream !== 'function') {
    throw new Error('下载附件失败：接口没有返回可读流');
  }
  const chunks = [];
  try {
    for await (const chunk of response.getReadableStream()) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
  } catch (error) {
    throw new Error('读取附件流失败：' + String((error && error.message) || error));
  }
  return { buffer: Buffer.concat(chunks), contentType: contentTypeOf(response.headers) };
}

/**
 * 按 message_id 读一条消息（引用消息的附件要按被引用消息下载）。
 * 返回与 normalizeMessage 同形状的子集：{ messageId, msgType, content, text, media, raw }。
 * message.list 之外的补充：parent_id/root_id 也带出来（引用关系排查用）。
 * 未连接或查不到都抛错，调用方兜。
 */
export async function getMessage(messageId) {
  if (!botClient) throw new Error('飞书通道未连接，无法读取消息');
  if (!messageId) throw new Error('读取消息缺少 message_id');
  const result = await botClient.im.message.get({ path: { message_id: String(messageId) } });
  if (result && typeof result.code !== 'undefined' && result.code !== 0) {
    throw new Error('读取消息失败：' + (result.msg || result.code));
  }
  const item = result?.data?.items?.[0] || result?.items?.[0] || null;
  if (!item) throw new Error('未找到被引用的消息');
  const msgType = String(item.msg_type || item.message_type || '');
  const content = parseContent(item.body?.content ?? item.content);
  return {
    messageId: String(item.message_id || messageId),
    msgType,
    content,
    text: extractText(msgType, content),
    media: collectMedia(msgType, content, item.message_id || messageId),
    parentId: String(item.parent_id || ''),
    rootId: String(item.root_id || ''),
    threadId: String(item.thread_id || ''),
    senderName: senderNameOf(item.sender),
    time: Number(item.create_time) || 0,
    raw: item,
  };
}

/** 消息 sender 的显示名（message.list 带 sender_name；get 不一定有）。 */
function senderNameOf(sender) {
  if (!sender || typeof sender !== 'object') return '';
  const names = sender.sender_i18n_names && typeof sender.sender_i18n_names === 'object' ? sender.sender_i18n_names : {};
  return String(sender.sender_name || names.zh_cn || names.en_us || sender.id || '');
}

/**
 * 读取会话最近的消息（群聊上下文用）。优先 im.message.list（按 chat_id，时间倒序），
 * 可选 start/end 时间窗。返回归一化后的数组（时间升序，最后一条最新），
 * 每项 { messageId, chatId, msgType, text, senderName, time, threadId, rootId, parentId }。
 *
 * 失败直接抛（调用方统一 try/catch 后静默跳过上下文注入）。
 */
export async function listMessages(chatId, { limit = 10, startTime, endTime } = {}) {
  if (!botClient) throw new Error('飞书通道未连接，无法读取群消息');
  if (!chatId) throw new Error('读取群消息缺少 chatId');
  const size = Math.min(Math.max(Math.floor(Number(limit) || 10), 1), 50);
  const params = {
    container_id_type: 'chat',
    container_id: String(chatId),
    sort_type: 'ByCreateTimeDesc',
    page_size: size,
    with_sender_name: true,
  };
  if (Number.isFinite(Number(startTime)) && Number(startTime) > 0) params.start_time = String(Math.floor(Number(startTime)));
  if (Number.isFinite(Number(endTime)) && Number(endTime) > 0) params.end_time = String(Math.floor(Number(endTime)));
  const result = await botClient.im.message.list({ params });
  if (result && typeof result.code !== 'undefined' && result.code !== 0) {
    throw new Error('读取群消息失败：' + (result.msg || result.code));
  }
  const items = Array.isArray(result?.data?.items) ? result.data.items : [];
  const rows = [];
  for (const item of items) {
    if (!item || item.deleted) continue;
    const msgType = String(item.msg_type || item.message_type || '');
    const content = parseContent(item.body?.content ?? item.content);
    rows.push({
      messageId: String(item.message_id || ''),
      chatId: String(item.chat_id || chatId),
      msgType,
      text: extractText(msgType, content),
      senderName: senderNameOf(item.sender),
      time: Number(item.create_time) || 0,
      threadId: String(item.thread_id || ''),
      rootId: String(item.root_id || ''),
      parentId: String(item.parent_id || ''),
    });
  }
  // 接口按时间倒序返回：反转成升序（上下文按时间先后排列更易读）。
  rows.reverse();
  return rows;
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

/** 当前 SDK 是否带云文档接口（document.create / convert + 创建块或创建嵌套块任一）。 */
export function supportsDocx() {
  const v1 = botClient?.docx?.v1;
  const doc = v1?.document;
  const children = v1?.documentBlockChildren;
  const descendant = v1?.documentBlockDescendant;
  return Boolean(
    doc &&
      typeof doc.create === 'function' &&
      typeof doc.convert === 'function' &&
      ((children && typeof children.create === 'function') ||
        (descendant && typeof descendant.create === 'function')),
  );
}

/** 企业域名（文档链接的 host）；查询失败不缓存（下次重试），返回 '' 时调用方用兜底域名。 */
async function fetchDocDomain(client) {
  if (docDomainCache !== null) return docDomainCache;
  let domain = '';
  try {
    // SDK 里 tenant 有两个入口（tenant.v2.tenant.query / tenant.tenant.query），新旧版本都认。
    const api = client.tenant?.v2?.tenant || client.tenant?.tenant;
    if (api && typeof api.query === 'function') {
      const result = await api.query({});
      if (!result || typeof result.code === 'undefined' || result.code === 0) {
        domain = String(result?.data?.tenant?.domain || '').trim();
      }
    }
  } catch {
    domain = '';
  }
  // 只缓存非空值：企业域名偶发失败时下次还能重试，避免永久退回 open.feishu.cn。
  if (domain) docDomainCache = domain;
  return domain;
}

/**
 * Markdown → 飞书云文档（docx）。
 *
 * 流程：document.create（标题）→ document.convert（markdown 转块）→
 * documentBlockChildren.create（创建块，首选）→ 失败时回退
 * documentBlockDescendant.create（创建嵌套块）。convert 用平台的 Markdown 解析，
 * 比手写块映射更稳；写块前必须在本地做白名单清洗（见 toWritableBlock）。
 *
 * 为什么首选「创建块」而不是「创建嵌套块」：
 * - 创建块的 children 元素契约里没有只读字段（block_id/parent_id/children/comment_ids
 *   都不在写入契约里），服务端校验更宽松；
 * - 创建嵌套块要求 children_id 是「临时 ID」、descendants 里引用父子关系，convert
 *   返回的块是查询形状（带 comment_ids / style.sequence / table.cells / merge_info），
 *   直接塞回去就会 1770001 invalid param。
 * 创建嵌套块只在两种情况下用：块本身有子块（表格等容器），或创建块失败时回退。
 *
 * 图片在 convert 前就被改写成纯文本链接：飞书插入 Image 块后还要 upload_all 素材 +
 * patch replace_image，缺权限时整篇写失败，先保正文。
 *
 * 返回 { documentId, url }；任何一步失败都抛错（错误里带 code/msg/log_id/请求摘要，
 * 调用方降级发 md 文件）。
 * 注意：云文档需要应用具备 docx:document 权限；没有时接口报 403。
 * opts.client 仅供测试注入：默认用通道自己的 Client。
 */
export async function sendMarkdownDoc(title, markdown, { folderToken = '', client = null } = {}) {
  const active = client || botClient;
  if (!active) throw new Error('飞书通道未连接，无法创建云文档');
  const docx = active.docx?.v1;
  const hasChildrenWrite = typeof docx?.documentBlockChildren?.create === 'function';
  const hasDescendantWrite = typeof docx?.documentBlockDescendant?.create === 'function';
  if (
    !docx ||
    typeof docx.document?.create !== 'function' ||
    typeof docx.document?.convert !== 'function' ||
    (!hasChildrenWrite && !hasDescendantWrite)
  ) {
    throw new Error('当前飞书 SDK 不支持云文档接口');
  }
  const docTitle = String(title || '').trim() || '未命名文档';
  const body = markdownImagesToText(markdown);
  // 1) 建空文档（标题即文件名去扩展名）
  const createData = { title: docTitle.slice(0, 200), ...(folderToken ? { folder_token: folderToken } : {}) };
  const created = await callDocx(
    () => docx.document.create({ data: createData }),
    '创建云文档',
    { method: 'POST', path: '/open-apis/docx/v1/documents', data: createData },
  );
  const documentId = String(created?.data?.document?.document_id || created?.document?.document_id || '');
  if (!documentId) throw new Error('创建云文档失败：没有返回 document_id');
  // 2) Markdown → 文档块（平台解析，支持标题/列表/代码块/引用/表格）
  const convertData = { content_type: 'markdown', content: body };
  const converted = await callDocx(
    () => docx.document.convert({ data: convertData }),
    '转换 Markdown 为文档块',
    { method: 'POST', path: '/open-apis/docx/v1/documents/convert', data: convertData },
  );
  const blocks = Array.isArray(converted?.data?.blocks) ? converted.data.blocks : [];
  const childrenId = Array.isArray(converted?.data?.first_level_block_ids)
    ? converted.data.first_level_block_ids.map(String)
    : [];
  // 3) 把一级块挂到文档根块（parent 用 document_id 作为 block_id）
  await writeDocBlocks(docx, documentId, childrenId, blocks);
  const domain = await fetchDocDomain(active);
  return { documentId, url: docUrl(documentId, domain) };
}

/**
 * Markdown 图片语法 → 纯文本链接：`![alt](url)` → `[图片：alt](url)`。
 * 这样 convert 不会产出 Image 块，避免「插入图片块还要上传素材 + replace_image」的额外步骤。
 */
function markdownImagesToText(markdown) {
  const toLink = (alt, url) => {
    const label = String(alt || '').trim();
    return (label ? '[图片：' + label + ']' : '[图片]') + '(' + String(url || '').trim() + ')';
  };
  return String(markdown ?? '')
    // 尖括号包裹的 URL（可含空格）：![alt](<url>)
    .replace(/!\[([^\]]*)\]\(<([^>]+)>\)/g, (_all, alt, url) => toLink(alt, url))
    // 普通 URL，忽略可选 title：![alt](url "title")
    .replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_all, alt, url) => toLink(alt, url));
}

/**
 * 创建块时能接受的字段白名单（来自飞书 BlockType 枚举 + “创建块/创建嵌套块”请求体契约）。
 * block_type → 负载字段名；1=page 2=text 3..11=heading1..9 12=bullet 13=ordered
 * 14=code 15=quote 17=todo 18=bitable 19=callout 20=chat_card 21=diagram 22=divider
 * 23=file 24=grid 25=grid_column 26=iframe 27=image 28=isv 29=mindnote 30=sheet
 * 31=table 32=table_cell 33=view 34=quote_container 35=task 36..39=okr 40=add_ons
 * 41=jira_issue 42=wiki_catalog 43=board 44..47=agenda 48=link_preview
 * 49=source_synced 50=reference_synced 51=sub_page_list 52=ai_template 999=undefined
 */
const BLOCK_PAYLOAD_KEY = {
  1: 'page',
  2: 'text',
  3: 'heading1',
  4: 'heading2',
  5: 'heading3',
  6: 'heading4',
  7: 'heading5',
  8: 'heading6',
  9: 'heading7',
  10: 'heading8',
  11: 'heading9',
  12: 'bullet',
  13: 'ordered',
  14: 'code',
  15: 'quote',
  17: 'todo',
  18: 'bitable',
  19: 'callout',
  20: 'chat_card',
  21: 'diagram',
  22: 'divider',
  23: 'file',
  24: 'grid',
  25: 'grid_column',
  26: 'iframe',
  27: 'image',
  28: 'isv',
  29: 'mindnote',
  30: 'sheet',
  31: 'table',
  32: 'table_cell',
  33: 'view',
  34: 'quote_container',
  35: 'task',
  36: 'okr',
  37: 'okr_objective',
  38: 'okr_key_result',
  39: 'okr_progress',
  40: 'add_ons',
  41: 'jira_issue',
  42: 'wiki_catalog',
  43: 'board',
  44: 'agenda',
  45: 'agenda_item',
  46: 'agenda_item_title',
  47: 'agenda_item_content',
  48: 'link_preview',
  49: 'source_synced',
  50: 'reference_synced',
  51: 'sub_page_list',
  52: 'ai_template',
  999: 'undefined',
};

// 文本类块：负载形状都是 { style?, elements }。
const TEXT_BLOCK_TYPES = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 17]);
// 「创建块」契约里、convert 可能产出的可写 block_type。
// 文本类 2~15、17；容器类 19 高亮 / 22 分割线 / 24 分栏 / 25 分栏列 / 31 表格 /
// 32 表格单元格 / 34 引用容器。
// 27（image）故意不列：插入 Image 块后还要 upload_all 素材 + patch replace_image，
// 缺 drive 权限时整篇写失败；图片在 convert 前已被改写成纯文本链接，这里直接丢弃。
// 1（page）也不列：convert 偶尔把内容包进 page 根，写块前已展开成子块（hoistPageRoots）。
// 其余类型（49/50/52 等只读/查询类）即使混进来也不写入，避免查询形状再撞 1770001。
const WRITABLE_BLOCK_TYPES = new Set([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 17, 19, 22, 24, 25, 31, 32, 34]);
// 写入契约允许的 style 字段（注意：没有 sequence——那是只读的）。
const TEXT_STYLE_FIELDS = ['align', 'done', 'folded', 'language', 'wrap', 'background_color', 'indentation_level'];
// 写入契约允许的 text_element 类型。
const TEXT_ELEMENT_FIELDS = {
  text_run: ['content', 'text_element_style'],
  mention_user: ['user_id', 'text_element_style'],
  // mention_doc.title 是只读（文档明确标注），不写入。
  mention_doc: ['token', 'obj_type', 'url', 'fallback_type', 'text_element_style'],
  reminder: ['create_user_id', 'is_whole_day', 'expire_time', 'notify_time', 'text_element_style'],
  file: ['file_token', 'source_block_id', 'text_element_style'],
  inline_block: ['block_id', 'text_element_style'],
  equation: ['content', 'text_element_style'],
  link_preview: ['title', 'url', 'url_type', 'text_element_style'],
};
// text_element_style 允许字段（comment_ids 是只读的，创建 Block 时不允许传入）。
const TEXT_ELEMENT_STYLE_FIELDS = ['bold', 'italic', 'strikethrough', 'underline', 'inline_code', 'background_color', 'text_color', 'link'];
// 非文本块负载的允许字段（按负载名映射）。空数组表示只有空结构体。
const PAYLOAD_FIELD_WHITELIST = {
  image: ['align', 'caption', 'scale'],
  table: ['property'],
  grid: ['column_size'],
  grid_column: ['width_ratio'],
  callout: ['background_color', 'border_color', 'text_color'],
  divider: [],
  quote_container: [],
  table_cell: [],
  view: [],
  isv: [],
  agenda: [],
  agenda_item: [],
  file: ['view_type'],
  iframe: ['component'],
  sheet: ['row_size', 'column_size'],
  bitable: ['view_type'],
  task: ['folded'],
  chat_card: ['chat_id', 'align'],
  board: ['align', 'width', 'height'],
  link_preview: ['url', 'url_type'],
  add_ons: ['component_id', 'component_type_id', 'record'],
  okr: ['okr_id', 'objectives'],
  okr_objective: ['objective_id', 'kr_ids'],
  // convert 不会产出 okr_key_result / okr_progress / diagram / mindnote / jira_issue 等只读块，
  // 这里只留空壳防止误传字段；它们也不在 WRITABLE_BLOCK_TYPES 里。
  okr_key_result: ['kr_id', 'confidential', 'position', 'score', 'visible', 'weight'],
  okr_progress: [],
  diagram: [],
  mindnote: [],
  jira_issue: ['id', 'key'],
  wiki_catalog: ['wiki_token'],
  sub_page_list: ['wiki_token'],
  source_synced: ['elements'],
  reference_synced: ['source_document_id', 'source_block_id'],
  ai_template: [],
  vc_tabs: [],
  vc_summary_tab: [],
  vc_transcript_tab: [],
  minutes: ['token', 'minutes_id'],
  agenda_item_title: ['elements'],
  agenda_item_content: ['elements'],
  undefined: [],
};
// 表格 property 的允许字段（merge_info 只读：官方明确写表格块要先删）。
const TABLE_PROPERTY_FIELDS = ['row_size', 'column_size', 'column_width', 'header_row', 'header_column'];
// 带子块的容器类型：必须走「创建嵌套块」，否则子块（单元格等）挂不上。
const CONTAINER_BLOCK_TYPES = new Set([19, 24, 25, 31, 32, 34, 36]);
// 单次请求上限：创建块 children 1~50；创建嵌套块 descendants 1~1000。
const CHILDREN_BATCH_MAX = 50;
const DESCENDANT_BATCH_MAX = 1000;
// 文档编辑限流 3 次/秒：批次之间留 350ms。
const DOCX_BATCH_DELAY_MS = 350;
// 失败诊断里请求体摘要的最大长度。
const DOCX_REQUEST_SUMMARY_MAX = 2048;

/**
 * 把 convert 返回的块转成写入契约接受的块（白名单清洗）。
 *
 * convert 返回的是「查询形状」：除业务字段外还带 block_id/parent_id/children/
 * comment_ids/merge_info/style.sequence/image.token/table.cells 等只读字段。
 * 飞书创建块的文档明确「创建 Block 时，不支持传入评论 ID」，这些字段混进去会报
 * 1770001 invalid param——所以这里白名单只留 block_type + 对应类型的业务负载，
 * 不能用黑名单逐个删。
 *
 * opts.blockId：创建嵌套块的 descendants 需要临时 block_id 时传入（创建块时不要传，
 * 其 children 元素契约里没有 block_id）。
 */
function toWritableBlock(block, { blockId = '' } = {}) {
  if (!block || typeof block !== 'object') return null;
  const blockType = Number(block.block_type);
  if (!Number.isInteger(blockType) || !WRITABLE_BLOCK_TYPES.has(blockType)) return null;
  const payloadKey = BLOCK_PAYLOAD_KEY[blockType];
  const out = { block_type: blockType };
  if (blockId) out.block_id = String(blockId);
  if (!payloadKey) return out;
  const payload = block[payloadKey];
  if (TEXT_BLOCK_TYPES.has(blockType)) {
    const clean = cleanTextPayload(payload);
    // elements 是写入必填：空数组服务端会回 1770001；容器块（表格单元格）又必须有子块，
    // 所以不能整块丢弃，补一个空 text_run（飞书文档也允许用空文本块占位）。
    if (!clean.elements.length) clean.elements = [{ text_run: { content: '' } }];
    out[payloadKey] = clean;
  } else {
    out[payloadKey] = cleanPlainPayload(payloadKey, payload);
  }
  return out;
}

/** 文本类负载：只留 { style(白名单字段), elements(逐元素白名单) }。 */
function cleanTextPayload(payload) {
  const out = {};
  if (payload && typeof payload === 'object' && payload.style && typeof payload.style === 'object') {
    const style = {};
    for (const field of TEXT_STYLE_FIELDS) {
      if (payload.style[field] !== undefined) style[field] = payload.style[field];
    }
    if (Object.keys(style).length) out.style = style;
  }
  // elements 是必填：有数组就传（清洗后为空的元素丢弃，避免 null 混进请求）。
  if (Array.isArray(payload?.elements)) {
    out.elements = payload.elements.map(cleanTextElement).filter(Boolean);
  }
  return out;
}

/** 单个 text_element：按元素类型白名单裁剪，并清掉 text_element_style.comment_ids。 */
function cleanTextElement(element) {
  if (!element || typeof element !== 'object') return null;
  // 每个元素只能命中一种类型（text_run / mention_user / …）。
  const kind = Object.keys(TEXT_ELEMENT_FIELDS).find((field) => element[field] !== undefined);
  if (!kind) return null;
  const value = element[kind];
  if (!value || typeof value !== 'object') return null;
  const item = {};
  for (const key of TEXT_ELEMENT_FIELDS[kind]) {
    if (value[key] === undefined) continue;
    item[key] = key === 'text_element_style' ? cleanTextElementStyle(value[key]) : value[key];
  }
  return { [kind]: item };
}

/** text_element_style：去掉 comment_ids 等只读字段。 */
function cleanTextElementStyle(style) {
  const out = {};
  for (const field of TEXT_ELEMENT_STYLE_FIELDS) {
    if (style[field] !== undefined) out[field] = style[field];
  }
  return out;
}

/** 非文本块负载：按 PAYLOAD_FIELD_WHITELIST 裁剪；表格 property 单独处理 merge_info。 */
function cleanPlainPayload(payloadKey, payload) {
  if (!payload || typeof payload !== 'object') return {};
  if (payloadKey === 'table') {
    const property = payload.property;
    if (!property || typeof property !== 'object') return {};
    const cleaned = {};
    for (const field of TABLE_PROPERTY_FIELDS) {
      if (property[field] !== undefined) cleaned[field] = property[field];
    }
    return { property: cleaned };
  }
  const fields = PAYLOAD_FIELD_WHITELIST[payloadKey];
  if (!Array.isArray(fields)) return {};
  const out = {};
  for (const field of fields) {
    if (payload[field] !== undefined) out[field] = payload[field];
  }
  return out;
}

/** 块的子块 id：优先 children；表格 convert 用 table.cells 表示单元格。 */
function childBlockIdsOf(block) {
  if (!block || typeof block !== 'object') return [];
  const list =
    Array.isArray(block.children) && block.children.length
      ? block.children
      : Array.isArray(block.table?.cells)
        ? block.table.cells
        : [];
  return list.map((id) => String(id));
}

/** 该块是否必须走「创建嵌套块」（有子块，或本身就是容器类型）。 */
function needsNestedWrite(block) {
  if (!block || typeof block !== 'object') return false;
  if (childBlockIdsOf(block).length) return true;
  return CONTAINER_BLOCK_TYPES.has(Number(block.block_type));
}

/** 深度优先收集 root 及其所有子块（按文档顺序；convert 返回的块表里查）。 */
function collectBlockClosure(rootId, byId) {
  const order = [];
  const seen = new Set();
  const stack = [String(rootId)];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    const block = byId.get(id);
    if (!block) continue;
    seen.add(id);
    order.push(block);
    const childIds = childBlockIdsOf(block);
    for (let i = childIds.length - 1; i >= 0; i -= 1) stack.push(childIds[i]);
  }
  return order;
}

/**
 * 写顶层块：按文档顺序把一级块切成连续的 run——
 * 普通块走 documentBlockChildren.create（创建块，每批 ≤50，最稳）；
 * 容器块（表格等有子块的）或创建块已失败的 run 走
 * documentBlockDescendant.create（创建嵌套块，每批 ≤1000）。
 * 两个接口都往父块末端追加，所以按 run 顺序调用即可保持正文顺序。
 */
async function writeDocBlocks(docx, documentId, childrenId, blocks) {
  const byId = new Map();
  for (const block of blocks) {
    const id = String(block?.block_id || '');
    if (id) byId.set(id, block);
  }
  const roots = hoistPageRoots(childrenId, byId);
  if (!roots.length) return;
  // 根块 parent 用 document_id（文档树根节点）。
  const path = { document_id: documentId, block_id: documentId };
  const hasChildren = typeof docx?.documentBlockChildren?.create === 'function';
  const hasDescendant = typeof docx?.documentBlockDescendant?.create === 'function';
  if (!hasChildren && !hasDescendant) {
    throw new Error('当前飞书 SDK 不支持云文档写块接口（缺少 documentBlockChildren / documentBlockDescendant）');
  }
  let childrenFailed = !hasChildren;
  let previousRunWritten = false;
  for (let start = 0; start < roots.length; ) {
    const nested = needsNestedWrite(byId.get(roots[start]));
    let end = start + 1;
    while (end < roots.length && needsNestedWrite(byId.get(roots[end])) === nested) end += 1;
    let run = roots.slice(start, end);
    start = end;
    if (previousRunWritten) await delay(DOCX_BATCH_DELAY_MS);
    previousRunWritten = true;
    if (!nested && !childrenFailed) {
      const outcome = await writeChildrenRun(docx, path, run, byId);
      // 已写入的前缀不再重复；剩余部分回退创建嵌套块，后续 run 也统一走嵌套块（避免反复撞错）。
      run = outcome.remaining;
      childrenFailed = !outcome.ok;
      if (outcome.ok || !run.length) continue;
    }
    if (!hasDescendant) {
      throw new Error('当前飞书 SDK 不支持云文档写块接口（缺少 documentBlockDescendant），无法写入表格等容器块');
    }
    await writeWithDescendant(docx, path, run, byId);
  }
}

/** 用「创建块」写一批普通块；返回 { ok, remaining }（失败时 remaining 是未写入的块）。 */
async function writeChildrenRun(docx, path, roots, byId) {
  let offset = 0;
  let lastError = null;
  for (; offset < roots.length; offset += CHILDREN_BATCH_MAX) {
    const batch = roots.slice(offset, offset + CHILDREN_BATCH_MAX);
    const children = batch.map((id) => toWritableBlock(byId.get(id))).filter(Boolean);
    if (!children.length) continue;
    const request = { path, data: { children } };
    try {
      await callDocx(
        () => docx.documentBlockChildren.create(request),
        '写入云文档内容（创建块）',
        { method: 'POST', path: '/open-apis/docx/v1/documents/' + path.document_id + '/blocks/' + path.block_id + '/children', data: request.data },
      );
    } catch (error) {
      lastError = error;
      break;
    }
    if (offset + CHILDREN_BATCH_MAX < roots.length) await delay(DOCX_BATCH_DELAY_MS);
  }
  if (!lastError) return { ok: true, remaining: [] };
  const remaining = roots.slice(offset);
  // SDK 连创建嵌套块都没有时，只能把创建块的原始错误抛出去（诊断更贴近真实原因）。
  if (typeof docx?.documentBlockDescendant?.create !== 'function') throw lastError;
  return { ok: false, remaining };
}

/**
 * convert 有时把内容包在一个 page（block_type=1）里并放进 first_level_block_ids；
 * 文档根下再建 Page 块服务端不认（1770001）。这里把 page 根展开成它的子块。
 */
function hoistPageRoots(childrenId, byId) {
  const out = [];
  const seen = new Set();
  const stack = childrenId.map(String).reverse();
  while (stack.length) {
    const id = stack.pop();
    if (!id || seen.has(id)) continue;
    const block = byId.get(id);
    if (!block) continue;
    seen.add(id);
    if (Number(block.block_type) === 1) {
      const childIds = childBlockIdsOf(block);
      for (let i = childIds.length - 1; i >= 0; i -= 1) stack.push(childIds[i]);
      continue;
    }
    out.push(id);
  }
  return out;
}

/** 用「创建嵌套块」写一批顶层块（含全部子块）；每批 descendants 不超过 1000。 */
async function writeWithDescendant(docx, path, roots, byId) {
  let queue = [];
  let queueCount = 0;
  const flush = async () => {
    if (!queue.length) return;
    await writeDescendantBatch(docx, path, queue);
    queue = [];
    queueCount = 0;
  };
  for (let i = 0; i < roots.length; i += 1) {
    const closure = collectBlockClosure(roots[i], byId);
    if (!closure.length) continue;
    if (queue.length && queueCount + closure.length > DESCENDANT_BATCH_MAX) {
      await flush();
      if (i + 1 < roots.length) await delay(DOCX_BATCH_DELAY_MS);
    }
    queue.push(closure);
    queueCount += closure.length;
  }
  await flush();
}

/** 单次创建嵌套块：临时 block_id 用本批内的 tmp1..tmpN，children 只引用本批临时 ID。 */
async function writeDescendantBatch(docx, path, rootClosures) {
  const blocks = [];
  const seen = new Set();
  for (const closure of rootClosures) {
    for (const block of closure) {
      const id = String(block?.block_id || '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      blocks.push(block);
    }
  }
  const tempIdOf = new Map();
  blocks.forEach((block, index) => tempIdOf.set(String(block.block_id), 'tmp' + (index + 1)));
  const writableOf = new Map();
  for (const block of blocks) {
    const writable = toWritableBlock(block, { blockId: tempIdOf.get(String(block.block_id)) });
    // 不可写类型（如被丢弃的图片块）不进入请求；其临时 ID 也不被父块引用。
    if (writable) writableOf.set(String(block.block_id), writable);
  }
  // children_id 只放可写的根；整棵根不可写时，它的子块也不能作为孤立块塞进 descendants。
  const sourceById = new Map(blocks.map((block) => [String(block.block_id), block]));
  const writableRoots = rootClosures
    .map((closure) => String(closure[0]?.block_id || ''))
    .filter((id) => writableOf.has(id));
  if (!writableRoots.length) return;
  const reachable = new Set();
  const stack = [...writableRoots];
  while (stack.length) {
    const id = stack.pop();
    if (!id || reachable.has(id) || !writableOf.has(id)) continue;
    reachable.add(id);
    for (const childId of childBlockIdsOf(sourceById.get(id))) stack.push(childId);
  }
  const descendants = [];
  for (const block of blocks) {
    const sourceId = String(block.block_id);
    const writable = writableOf.get(sourceId);
    if (!writable || !reachable.has(sourceId)) continue;
    const childTempIds = childBlockIdsOf(block)
      .map((id) => (reachable.has(id) ? tempIdOf.get(id) : null))
      .filter(Boolean);
    if (childTempIds.length) writable.children = childTempIds;
    descendants.push(writable);
  }
  const childrenIdBatch = writableRoots.map((id) => tempIdOf.get(id));
  if (!childrenIdBatch.length) return;
  const request = { path, data: { children_id: childrenIdBatch, descendants } };
  await callDocx(
    () => docx.documentBlockDescendant.create(request),
    '写入云文档内容（创建嵌套块）',
    { method: 'POST', path: '/open-apis/docx/v1/documents/' + path.document_id + '/blocks/' + path.block_id + '/descendant', data: request.data },
  );
}

/**
 * 调一次 docx 接口：失败（code !== 0 或 HTTP 异常）时抛出带 code/msg/log_id/请求摘要
 * 的错误，方便用户直接贴回来定位；成功时原样返回，不做日志。
 */
async function callDocx(fn, what, request) {
  let result;
  try {
    result = await fn();
  } catch (error) {
    throw docxRequestError(what, docxErrorInfo(error), request);
  }
  if (result && typeof result.code !== 'undefined' && result.code !== 0) {
    throw docxRequestError(what, docxErrorInfo(result), request);
  }
  return result;
}

/** 构造失败错误：message 带诊断，同时把 code/logId 挂到字段上（bridge 的文件夹降级判断要用）。 */
function docxRequestError(what, info, request) {
  const error = new Error(describeDocxError(what, info, request));
  error.code = info.code;
  error.logId = info.logId;
  return error;
}

/** 从接口返回值或 axios 异常里取 code/msg/log_id（飞书 log_id 在响应头 x-tt-logid）。 */
function docxErrorInfo(error) {
  const payload = error?.response?.data && typeof error.response.data === 'object' ? error.response.data : {};
  const code = payload.code !== undefined ? payload.code : (error?.code !== undefined ? error.code : '');
  const msg = payload.msg || error?.msg || error?.message || '';
  const logId =
    error?.response?.headers?.['x-tt-logid'] ||
    payload.error?.log_id ||
    payload.log_id ||
    error?.log_id ||
    '';
  return { code, msg, logId };
}

/** 拼装失败诊断：what 失败：msg；code=…；log_id=…；请求=…（摘要 ≤2KB，token 字段已抹掉）。 */
function describeDocxError(what, info, request) {
  const parts = [what + '失败：' + (info.msg || info.code || '未知错误')];
  parts.push('code=' + (info.code === '' || info.code === undefined ? '未知' : info.code));
  parts.push('log_id=' + (info.logId || '无'));
  if (request) parts.push('请求=' + summarizeDocxRequest(request));
  return parts.join('；');
}

/** 请求体摘要：递归把 token 类字段换成 ***，JSON 序列化后截断 2KB（仅失败路径调用）。 */
function summarizeDocxRequest(request) {
  const redact = (value, depth) => {
    if (depth > 8 || value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = /token/i.test(key) ? '***' : redact(item, depth + 1);
    }
    return out;
  };
  let text = '';
  try {
    text = JSON.stringify(redact(request, 0));
  } catch {
    text = String(request);
  }
  return text.length > DOCX_REQUEST_SUMMARY_MAX ? text.slice(0, DOCX_REQUEST_SUMMARY_MAX) + '…' : text;
}

/** 云文档链接：飞书使用企业域名（tenant.query 的 domain），拿不到时用 open.feishu.cn 兜底。 */
export function docUrl(documentId, domain = '') {
  const id = String(documentId || '');
  if (!id) return '';
  const host = String(domain || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '') || 'open.feishu.cn';
  return 'https://' + host + '/docx/' + encodeURIComponent(id);
}

/** 简单延时（云文档写块之间用；unref 不影响宿主退出）。 */
function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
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
  docDomainCache = null; // 换凭证/换企业后重新查域名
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
