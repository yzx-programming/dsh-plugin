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
import { readBridgeConfig, readCreds, writeBridgeConfig, writeCreds, clearCreds } from './lib/credentials.js';
import { createBridge } from './lib/bridge.js';
import {
  closeStreamCard,
  createStreamCard,
  downloadResource,
  docUrl,
  fileTypeOf,
  getBotOpenId,
  getClient,
  getMessage,
  listMessages,
  onCardAction,
  onMessage,
  restart,
  sendCard,
  sendFile,
  sendImage,
  sendMarkdownDoc,
  sendText,
  start,
  state,
  stop,
  streamCardText,
  supportsDocx,
  supportsStreamCard,
  updateCard,
  updateCardRobust,
  updateMessage,
  updateStreamCard,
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
 * - GET  /meta          → { ok, presets, workspaces, models, bridgeConfig }
 * - GET  /chats         → { ok, chats: [{ chatId, name, memberCount }] }
 * - POST /credentials   → 校验并落盘凭证后重启连接，返回 { ok, state }
 * - POST /restart       → 用当前凭证重启连接，返回 { ok, state }
 * - POST /bridge        → { chats?, defaults? } 合并写入 bridge 段并热重载，返回 { ok, bridgeConfig }
 * 所有响应都不含 appSecret（凭证接口只回状态）。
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
        if (method === 'GET' && (route === '/meta' || route === '/meta/')) {
          send(res, 200, await service.meta());
          return;
        }
        if (method === 'GET' && (route === '/chats' || route === '/chats/')) {
          send(res, 200, { ok: true, chats: await service.listChats() });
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
        if (method === 'POST' && route === '/bridge') {
          const body = await readBody(req);
          const bridgeConfig = await service.saveBridgeConfig(body);
          send(res, 200, { ok: true, bridgeConfig });
          return;
        }
        send(res, 404, { ok: false, error: '未知接口' });
      } catch (error) {
        send(res, 400, { ok: false, error: String((error && error.message) || error) });
      }
    },
  });
}

/**
 * 宿主可选服务：优先直接属性，其次 ctx.get。
 * 没写进 inject 的服务直接取值会抛（cordis 的 "cannot get property … without inject"），
 * 所以两条路各自兜错，不能共用一个 try。
 */
function hostService(ctx, name) {
  try {
    const direct = ctx?.[name];
    if (direct !== undefined && direct !== null) return direct;
  } catch {
    /* 未 inject：走 ctx.get */
  }
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : null;
  } catch {
    return null;
  }
}

/** 预设列表 → [{ id, name, description }]；拿不到就空数组。 */
async function listPresets(ctx) {
  const service = hostService(ctx, 'agentPresets');
  const out = [];
  const seen = new Set();
  const push = (id, name, description) => {
    const key = String(id || name || '').trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ id: key, name: String(name || key), description: String(description || '') });
  };
  try {
    if (service && typeof service.list === 'function') {
      const rows = await service.list();
      for (const row of Array.isArray(rows) ? rows : []) {
        if (typeof row === 'string') push(row);
        else if (row) push(row.id ?? row.name, row.name ?? row.id, row.description);
      }
    }
  } catch {
    /* 列不出来就空着，前端仍可手填 */
  }
  return out;
}

/** 工作区列表 → [{ workspaceId, path, title }]；宿主没有 workspaceRegistry 时为空。 */
function listWorkspaces(ctx) {
  const service = hostService(ctx, 'workspaceRegistry');
  if (!service || typeof service.list !== 'function') return [];
  try {
    return service
      .list()
      .map((row) => ({
        workspaceId: String(row?.id ?? row?.workspaceId ?? ''),
        path: String(row?.path ?? ''),
        title: String(row?.title ?? row?.path ?? ''),
      }))
      .filter((row) => row.workspaceId && row.path);
  } catch {
    return [];
  }
}

/** 当前默认模型选择（agentDefaultModel.currentSelection()），拿不到返回空。 */
function currentSelection(ctx) {
  const service = hostService(ctx, 'agentDefaultModel');
  if (!service || typeof service.currentSelection !== 'function') return {};
  try {
    const picked = service.currentSelection();
    if (!picked || typeof picked !== 'object') return {};
    const provider = typeof picked.provider === 'string' ? picked.provider : '';
    const model = typeof picked.model === 'string' ? picked.model : '';
    const reasoningEffort = typeof picked.reasoningEffort === 'string' ? picked.reasoningEffort : '';
    if (!provider || !model) return {};
    return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) };
  } catch {
    return {};
  }
}

/** 模型目录 → [{ provider, models: [{ id, name }] }]；llm 服务拿不到就空数组。 */
async function listModels(ctx) {
  const service = hostService(ctx, 'llm');
  if (!service || typeof service.listProviders !== 'function' || typeof service.listModels !== 'function') return [];
  let providers = [];
  try {
    providers = service.listProviders();
  } catch {
    return [];
  }
  const out = [];
  for (const provider of Array.isArray(providers) ? providers : []) {
    const id = String(provider?.id || '');
    if (!id) continue;
    try {
      const models = await service.listModels(id);
      const rows = (Array.isArray(models) ? models : [])
        .map((model) => ({ id: String(model?.id || ''), name: String(model?.name || model?.id || '') }))
        .filter((model) => model.id);
      out.push({ provider: id, name: String(provider?.name || id), models: rows });
    } catch {
      // 单个 provider 的目录失败：保留 provider 名字，模型留空让前端手填。
      out.push({ provider: id, name: String(provider?.name || id), models: [] });
    }
  }
  return out;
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
  let experienceResolver = null; // 经验召回 resolver（工作台侧注入），同样等 bridge 建好后补挂
  let experienceRecorder = null; // 经验沉淀 recorder（工作台侧注入），同上

  const service = {
    // 发送：未连接时直接抛错，由调用方自己兜
    sendText,
    sendCard,
    // 文件/图片：上传后发文件/图片消息；file_type 按扩展名映射（md/txt 等走 stream）
    sendFile,
    sendImage,
    fileTypeOf,
    // 云文档（可选能力）：md → docx（建文档 + convert + 创建块，容器块回退创建嵌套块），返回 { documentId, url }
    sendMarkdownDoc,
    supportsDocx,
    docUrl,
    updateMessage,
    updateCard,
    // 交互卡片更新：patch 失败时自动降级 cardkit.card.update（idConvert + card.update）
    updateCardRobust,
    // CardKit 流式卡片（打字机效果）：创建实体 → 流式写内容 → 关闭流式
    createStreamCard,
    streamCardText,
    updateStreamCard,
    closeStreamCard,
    supportsStreamCard,
    // 附件：按 message_id + file_key 下载图片/文件；读被引用消息（含 content JSON）
    downloadResource,
    getMessage,
    // 群聊上下文：按 chat_id 读最近消息（时间升序）
    listMessages,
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
    /** 对话桥的预设/工作目录/模型路由：fn({chatId,chatType,sessionKey}) → {preset,cwd,provider,model}|null。 */
    setPresetResolver(fn) {
      presetResolver = typeof fn === 'function' ? fn : null;
      bridge?.setPresetResolver(presetResolver);
    },
    /**
     * 历史经验召回：@bot 对话前按正文找相似经验注入 prompt。
     * fn({ text, limit }) → [{ title, module, category, root_cause, solution, ... }]；null 清除。
     * resolver 未注入或注入空值时 bridge 自然不召回，不影响对话。
     */
    setExperienceResolver(fn) {
      experienceResolver = typeof fn === 'function' ? fn : null;
      bridge?.setExperienceResolver(experienceResolver);
    },
    /**
     * 经验沉淀：@bot 一轮回答定稿后回调工作台写经验库。
     * fn({ chatId, chatName, sessionKey, sessionId, question, answer, module, preset })；null 清除。
     * recorder 允许异步（返回 Promise），bridge 侧不等待、失败静默，绝不阻断对话。
     */
    setExperienceRecorder(fn) {
      experienceRecorder = typeof fn === 'function' ? fn : null;
      bridge?.setExperienceRecorder(experienceRecorder);
    },
    /** 对话桥运行状态（会话数、进行中的轮次、待决策权限）。 */
    bridgeStatus() {
      return bridge ? bridge.status() : { enabled: false, sessions: 0, active: 0, pendingApprovals: 0 };
    },
    /**
     * 配置页首屏数据：预设、工作区、模型目录、当前 bridge 配置与宿主默认模型。
     * 每一项独立降级（拿不到给空），不让一个宿主服务缺失拖垮整个页面。
     */
    async meta() {
      const [presets, models] = await Promise.all([listPresets(ctx), listModels(ctx)]);
      return {
        ok: true,
        presets,
        workspaces: listWorkspaces(ctx),
        models,
        defaultSelection: currentSelection(ctx),
        bridgeConfig: bridge ? bridge.currentConfig() : readBridgeConfig(),
      };
    },
    /** bot 已加入的群聊（配置页的群列表）。 */
    async listChats() {
      if (!bridge || typeof bridge.listChats !== 'function') {
        throw new Error('对话桥尚未就绪，无法读取群聊列表');
      }
      return bridge.listChats();
    },
    /**
     * 写 bridge 段并热更新：逐群配置立即生效，不需要重启飞书连接。
     * 落盘成功后才 reloadConfig，失败时磁盘与内存都保持原样。
     */
    async saveBridgeConfig(patch) {
      const saved = writeBridgeConfig(patch);
      if (bridge && typeof bridge.reloadConfig === 'function') bridge.reloadConfig();
      return saved;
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
      if (experienceResolver) bridge.setExperienceResolver(experienceResolver);
      if (experienceRecorder) bridge.setExperienceRecorder(experienceRecorder);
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
