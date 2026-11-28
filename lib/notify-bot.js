/**
 * 独立飞书通知 bot：交互卡片闭环的收发通道。
 *
 * 为什么不复用采集 bot 的凭证 / 长连接：
 * - im-connect 占着采集 bot 的长连接，同一个 app 起多个 WSClient 会互抢事件；
 * - 所以这里用一组**独立凭证**（feishu.json 的 notify.appId / notify.appSecret），
 *   跑自己的 WSClient 收卡片按钮回调，和采集链路完全隔离。
 *
 * 凭证走 feishu.js 的 readConfig()（同一个 feishu.json），接口只对外暴露
 * configured 布尔，appSecret 不出本机、不进任何 HTTP 响应。
 *
 * 没配凭证时 startNotifyBot() 直接跳过（不连接、不报错），闭环降级为不发卡。
 * SDK 动态 import：宿主 lib 是纯 ESM，且 SDK 只在真的要起长连接时才需要。
 */
import { readConfig } from './feishu.js';

// SDK namespace：sdk.Client / sdk.WSClient / sdk.EventDispatcher
let sdkModule = null;

// 模块态：插件启用期间常驻
let botClient = null;
let wsClient = null;
let cardHandler = null; // 回调由 N2（宿主闭环）注册，跨 restart 保留
let messageHandler = null; // 消息推送回调由 api 注册；没注册就只回 ack
let connected = false;
let lastError = '';
let startTask = null; // 防重入：进行中的启动任务，重复调用复用同一个 promise
let gen = 0; // 生命周期代号：stop/restart 后让旧的启动流程作废

async function loadSdk() {
  if (!sdkModule) sdkModule = await import('@larksuiteoapi/node-sdk');
  return sdkModule;
}

/** 从 feishu config 的 notify 段取独立凭证；任一项为空视为未配置。 */
export function readNotifyCreds() {
  try {
    const config = readConfig();
    const notify = config && typeof config.notify === 'object' ? config.notify : null;
    const appId = typeof notify?.appId === 'string' ? notify.appId.trim() : '';
    const appSecret = typeof notify?.appSecret === 'string' ? notify.appSecret.trim() : '';
    if (!appId || !appSecret) return null;
    return { appId, appSecret };
  } catch {
    return null;
  }
}

/** 卡片按钮回调：把飞书事件拍平成闭环要的字段，handler 异常不冒泡到 SDK。 */
async function dispatchCardAction(data) {
  const value = (data && data.action && data.action.value) || {};
  try {
    if (cardHandler) {
      await cardHandler({
        action: value.action,
        actionId: value.actionId,
        todoId: value.todoId,
        module: value.module,
        operator: data?.operator?.open_id || '',
        chatId: data?.context?.open_chat_id || '',
      });
    }
  } catch {
    /* 回调失败只影响这一次点击，不回传错误给飞书 */
  }
  return {};
}

/**
 * 消息推送回调（im.message.receive_v1）：把事件拍平成采集侧认的 message 形状。
 * 只做搬运、不做入库；入库在 feishu.js ingestPushedMessage（异步，不阻塞 WS 回调）。
 * 事件里 sender 可能在 data.sender（v2），也可能挂在 message.sender 上，两边都认。
 */
function dispatchMessageEvent(data) {
  try {
    const message = (data && data.message) || {};
    const sender = message.sender || (data && data.sender) || {};
    if (!message.message_id) return {};
    // sender.id 在 SDK 不同版本里可能是字符串，也可能是 { open_id }；统一拍成字符串字段
    const senderId = typeof sender.id === 'object' && sender.id ? sender.id.open_id || sender.id.user_id || '' : sender.id;
    const msg = {
      ...message,
      // 事件体用 message_type，轮询接口用 msg_type：统一成后者的字段名
      msg_type: message.msg_type || message.message_type || '',
      sender: {
        id: senderId || sender.sender_id?.open_id || sender.sender_id?.user_id || '',
        open_id: sender.open_id || sender.sender_id?.open_id || '',
        sender_type: sender.sender_type || '',
      },
    };
    if (messageHandler) {
      // 不 await：WS 回包不能被入库/写盘拖住，失败在回调侧自己兜
      Promise.resolve()
        .then(() => messageHandler(msg))
        .catch(() => {});
    }
  } catch {
    /* 事件形状不对就算了，别让 SDK 收到异常 */
  }
  return {};
}

async function doStart() {
  // 已起或正在起：直接返回当前状态（防重入）
  if (connected && wsClient) return notifyBotState();
  const creds = readNotifyCreds();
  if (!creds) {
    lastError = ''; // 没配凭证不是错误，是未启用
    return notifyBotState();
  }
  const myGen = ++gen;
  try {
    const sdk = await loadSdk();
    if (myGen !== gen) return notifyBotState(); // 启动期间被 stop / restart 掉了
    const eventDispatcher = new sdk.EventDispatcher({}).register({
      'card.action.trigger': dispatchCardAction,
      'im.message.receive_v1': dispatchMessageEvent,
    });
    // loggerLevel 压到 error：长连接重连日志默认太吵
    const ws = new sdk.WSClient({
      appId: creds.appId,
      appSecret: creds.appSecret,
      loggerLevel: sdk.LoggerLevel?.error,
    });
    botClient = new sdk.Client({ appId: creds.appId, appSecret: creds.appSecret });
    wsClient = ws;
    await ws.start({ eventDispatcher });
    if (myGen !== gen) {
      // start 期间被 stop / restart：这条连接已经过期，关掉别留后台重连循环
      try {
        ws.close({ force: true });
      } catch {
        /* 已关就算了 */
      }
      if (wsClient === ws) wsClient = null;
      if (botClient && !wsClient) botClient = null;
      return notifyBotState();
    }
    connected = true;
    lastError = '';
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
    }
  }
  return notifyBotState();
}

/** 启动通知 bot；未配独立凭证时静默跳过。重复调用复用进行中的启动任务。 */
export function startNotifyBot() {
  if (startTask) return startTask;
  startTask = doStart().finally(function () {
    startTask = null;
  });
  return startTask;
}

/** 发交互卡片到指定群/会话；bot 没起来直接抛错（调用方记状态不阻塞主流程）。 */
export async function sendInteractiveCard(chatId, card) {
  if (!botClient) throw new Error('通知 bot 未连接，无法发送交互卡片');
  if (!chatId) throw new Error('发送交互卡片缺少 chatId');
  const result = await botClient.im.message.create({
    params: { receive_id_type: 'chat_id' },
    data: {
      receive_id: chatId,
      msg_type: 'interactive',
      content: JSON.stringify(card),
    },
  });
  // SDK 返回 { code, msg, data: { message_id, ... } }；code 非 0 视为失败
  if (result && result.code) {
    throw new Error(`发送交互卡片失败：${result.msg || result.code}`);
  }
  return result?.data?.message_id || '';
}

/** 注册卡片按钮回调（N2 使用；跨 restart 保留，传 null 清除）。 */
export function setCardHandler(fn) {
  cardHandler = typeof fn === 'function' ? fn : null;
}

/** 注册消息推送回调（im.message.receive_v1；跨 restart 保留，传 null 清除）。 */
export function setMessageHandler(fn) {
  messageHandler = typeof fn === 'function' ? fn : null;
}

/** 停长连接：SDK 的 WSClient 只有 close({force})，没有 stop()。 */
export function stopNotifyBot() {
  gen += 1; // 进行中的启动流程作废
  try {
    wsClient?.close?.({ force: true });
  } catch {
    /* 已关就算了 */
  }
  wsClient = null;
  botClient = null;
  connected = false;
  return notifyBotState();
}

/** 凭证变更后重启（stop → start）。 */
export async function restartNotifyBot() {
  if (startTask) {
    try {
      await startTask;
    } catch {
      /* 上一次启动失败也照样重启 */
    }
  }
  stopNotifyBot();
  return startNotifyBot();
}

/** 给 HTTP 用的状态：不暴露 appSecret。 */
export function notifyBotState() {
  return {
    configured: !!readNotifyCreds(),
    connected,
    error: lastError || '',
  };
}
