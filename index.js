/**
 * dsh-feishu —— 宿主端。
 *
 * 本插件统一持有整个 DSH 宿主里唯一的一条飞书长连接（消息接收 + 卡片回调），
 * 并以 cordis 服务 `ctx.feishuChannel` 暴露发送/订阅能力，供 ai-workbench
 * 等插件复用，根治「同一个飞书 app 被多个插件各起一条连接互相抢事件」。
 *
 * 凭证落盘在 `~/.dsh/dsh-feishu/config.json`（见 lib/credentials.js），
 * 本机 HTTP 路由 `/dsh-feishu/api` 只回连接状态，不回显 appSecret。
 */
import { clearCreds, readCreds, writeCreds } from './lib/credentials.js';
import { createBridge } from './lib/bridge.js';
import {
  getBotOpenId,
  getClient,
  onCardAction,
  onMessage,
  restart,
  sendCard,
  sendText,
  start,
  state,
  stop,
  updateMessage,
} from './lib/channel.js';

export const name = 'dsh-feishu';

/** 本机 HTTP 路由挂在 webServer 的 /dsh-feishu/api 前缀上。 */
export const inject = ['webServer', 'agents', 'agentPresets'];

const BASE = '/dsh-feishu/api';
const MAX_BODY = 64 * 1024; // 凭证很小，64KB 足够且防止误传大文件

/** 只信任本机回环来源。 */
function isTrusted(req) {
  const remote = req.socket?.remoteAddress ?? req.remoteAddress ?? '';
  return remote === '::1' || /^127\./.test(remote) || /^::ffff:127\./i.test(remote);
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY) throw new Error('请求体太大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

/**
 * 本机 API：
 * - GET  /state         → { ok, configured, connected, error, botOpenId }
 * - POST /credentials   → 校验并落盘凭证后重启连接，返回 { ok, state }
 * - POST /restart       → 用当前凭证重启连接，返回 { ok, state }
 * 所有响应都不含 appSecret。
 */
function registerApi(webServer, service) {
  return webServer.register({
    kind: 'prefix',
    path: BASE,
    async handler(req, res) {
      if (!isTrusted(req)) {
        send(res, 403, { ok: false, error: '只允许本机访问' });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      const route = url.pathname.startsWith(BASE) ? url.pathname.slice(BASE.length) : url.pathname;
      const method = (req.method ?? 'GET').toUpperCase();
      try {
        if (method === 'GET' && (route === '/state' || route === '/state/')) {
          send(res, 200, { ok: true, ...service.state() });
          return;
        }
        if (method === 'POST' && route === '/credentials') {
          const body = await readBody(req);
          const appId = typeof body?.appId === 'string' ? body.appId : '';
          const appSecret = typeof body?.appSecret === 'string' ? body.appSecret : '';
          await service.setCredentials({ appId, appSecret });
          send(res, 200, { ok: true, state: service.state() });
          return;
        }
        if (method === 'POST' && route === '/restart') {
          await service.restart();
          send(res, 200, { ok: true, state: service.state() });
          return;
        }
        send(res, 404, { ok: false, error: '未知接口' });
      } catch (error) {
        send(res, 400, { ok: false, error: String((error && error.message) || error) });
      }
    },
  });
}

/** @param {import('@deepseek-ai/cordis').Context} ctx - host context. */
export function apply(ctx) {
  /** 对外状态：只要磁盘上有完整凭证就算 configured（不必等连接成功）。 */
  const serviceState = () => {
    const snapshot = state();
    if (snapshot.configured) return snapshot;
    return { ...snapshot, configured: Boolean(readCreds()) };
  };

  let bridge = null;
  let presetResolver = null; // bridge 还没建好时先存着，建好后补挂

  const service = {
    // 发送：未连接时直接抛错，由调用方自己兜
    sendText,
    sendCard,
    updateMessage,
    // 订阅：返回取消订阅函数
    onMessage,
    onCardAction,
    getClient,
    getBotOpenId,
    state: serviceState,
    /** 用当前已落盘凭证重启连接（凭证变了以后调用）。 */
    async restart() {
      return restart(readCreds());
    },
    /** 校验并落盘凭证（内存里不留明文以外的副本），随后重启连接。 */
    async setCredentials(creds) {
      const saved = writeCreds(creds);
      await restart(saved);
      return serviceState();
    },
    /** 清除凭证并断开连接。 */
    async clearCredentials() {
      clearCreds();
      stop(); // 断开正在跑的连接，别带着旧凭证继续收消息
      return serviceState();
    },
    /** 对话桥的预设路由：fn({chatId,chatType,sessionKey}) → {preset,cwd}|null。 */
    setPresetResolver(fn) {
      presetResolver = typeof fn === 'function' ? fn : null;
      bridge?.setPresetResolver(presetResolver);
    },
    /** 对话桥运行状态（会话数、进行中的轮次、待决策权限）。 */
    bridgeStatus() {
      return bridge ? bridge.status() : { enabled: false, sessions: 0, active: 0, pendingApprovals: 0 };
    },
  };

  // cordis 的服务注册 API 就是 ctx.provide(name, value)（见 cordis 源码
  // ReflectService.provide，lib/index.js:800；未在 inject 里的服务名也能注册）。
  // provide 内部用 fiber.effect 注册，插件卸载时自动注销这个服务。
  ctx.provide('feishuChannel', service);

  // 启动：有凭证就连；没凭证静默跳过。dispose 时断开连接。
  ctx.effect(() => {
    start(readCreds()).catch(function () {
      /* 启动失败只记 state().error，不影响插件其余部分 */
    });
    return () => {
      stop();
    };
  }, 'dsh-feishu: channel lifecycle');

  ctx.effect(() => registerApi(ctx.webServer, service), 'dsh-feishu: local api');

  // 对话桥：订阅 feishuChannel 的消息/卡片事件，按话题建 DSH 会话并流式回写。
  // 与通道生命周期分开：没凭证也能建（只是收不到消息）。
  ctx.effect(() => {
    try {
      bridge = createBridge({ channel: service, ctx });
      if (presetResolver) bridge.setPresetResolver(presetResolver);
    } catch (error) {
      console.error('[dsh-feishu] 对话桥启动失败：' + String((error && error.message) || error));
      bridge = null;
    }
    return () => {
      try {
        bridge?.dispose();
      } catch {
        /* ignore */
      }
      bridge = null;
    };
  }, 'dsh-feishu: chat bridge');
}
