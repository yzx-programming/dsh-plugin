/**
 * 插件地基：宿主侧热重载（开发者改 lib/*.js 后无需重启宿主即生效）。
 *
 * 宿主自带两套监听：
 * - `dsh-client-hmr` 轮询每个插件的客户端 bundle（client.js），变化后通知浏览器热替换；
 * - `dsh-hmr` 监视 profile 配置与「显式开启的模块根」——后者默认 `root: []`，不包含插件源码。
 * 这里补上缺失的一环：插件自己轮询 lib/*.js 的 mtime+size，变化后把文件 URL 塞进
 * dsh-hmr 的 stashed 集合并调用它的 partialReload（模块缓存清理 + 重新 import + 重启插件 fiber）。
 * 插件重新 apply 后本监听器随之重建（新代码继续工作），disposer 负责停掉旧定时器。
 *
 * 降级：宿主没提供 `hmr` 服务（如无 profileContext 的精简模式）、或在测试环境里，静默跳过，
 * 状态可通过 GET /ai-workbench/api/dev/hmr 查看，POST /ai-workbench/api/dev/reload 手动触发一次。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const LIB_DIR_RAW = path.dirname(fileURLToPath(import.meta.url));
// 宿主加载插件时可能经 node_modules 符号链接进来：Node 默认解析符号链接，
// 但 dsh-hmr 的 loadCache 键取自 realpath，这里统一用 realpath 生成文件 URL。
const LIB_DIR = (() => {
  try {
    return fs.realpathSync(LIB_DIR_RAW);
  } catch {
    return LIB_DIR_RAW;
  }
})();
const POLL_MS = 400;

const status = {
  active: false,
  available: false,
  watching: 0,
  lastReloadAt: 0,
  lastReason: '',
  lastError: '',
};

let ctxRef = null;
let baseline = new Map();
let pollTimer = null;
let disposed = false;
let reloading = false;
let manualFlag = false;

function scanLib() {
  const out = new Map();
  let names = [];
  try {
    names = fs.readdirSync(LIB_DIR);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.endsWith('.js')) continue;
    try {
      const st = fs.statSync(path.join(LIB_DIR, name));
      out.set(name, `${st.mtimeMs}:${st.size}`);
    } catch {
      /* 文件被编辑器短暂移走/替换：下一拍再看 */
    }
  }
  return out;
}

function findHmr(ctx) {
  try {
    const svc = typeof ctx?.get === 'function' ? ctx.get('hmr') : null;
    return svc && typeof svc.runReload === 'function' ? svc : null;
  } catch {
    return null;
  }
}

function changedNames() {
  const now = scanLib();
  const changed = [];
  if (manualFlag) {
    for (const name of now.keys()) changed.push(name);
  } else {
    for (const [name, sig] of now) {
      if (baseline.get(name) !== sig) changed.push(name);
    }
    for (const name of baseline.keys()) {
      if (!now.has(name)) changed.push(name); // 文件被删：也触发一次重载（让 import 错误尽早暴露）
    }
  }
  baseline = now;
  status.watching = now.size;
  return changed;
}

function urlsOf(name) {
  const real = path.join(LIB_DIR, name);
  const urls = new Set();
  try {
    urls.add(pathToFileURL(real).href);
  } catch {
    /* 极端路径：忽略 */
  }
  try {
    urls.add(new URL('./' + name, import.meta.url).href);
  } catch {
    /* 同上 */
  }
  return [...urls];
}

async function doReload(names, reason) {
  if (disposed || reloading) return;
  const hmr = findHmr(ctxRef);
  const hasInternals = hmr && hmr.stashed && typeof hmr.stashed.add === 'function' && typeof hmr.partialReload === 'function';
  if (!hasInternals) {
    status.available = false;
    status.lastError = '宿主未提供可用的 dsh-hmr（hmr 服务缺失或版本不兼容）';
    return;
  }
  status.available = true;
  reloading = true;
  status.lastReason = reason || '';
  try {
    await hmr.runReload(async () => {
      for (const name of names) for (const url of urlsOf(name)) hmr.stashed.add(url);
      await hmr.partialReload();
    });
    status.lastReloadAt = Date.now();
    status.lastError = '';
  } catch (error) {
    status.lastError = String((error && error.message) || error);
  } finally {
    reloading = false;
    // 重载成功后旧 fiber 已被 dispose（disposed 置 true），下一拍不再动；
    // 失败（语法错等）时 hmr 已回滚，继续用旧代码监听后续修复。
    if (!disposed) baseline = scanLib();
  }
}

/**
 * 注册宿主侧热重载监听；返回 disposer（插件卸载/重载时清理）。
 * @param {object} ctx cordis 宿主上下文（取 hmr 服务用）
 */
export function setupHotReload(ctx) {
  const offHmr = findHmr(ctx);
  status.active = true;
  status.available = !!offHmr && typeof offHmr.partialReload === 'function';
  status.watching = 0;
  if (!status.available) {
    status.lastError = '宿主未提供可用的 dsh-hmr（改动 lib 后需手动重启宿主）';
    return () => {
      status.active = false;
    };
  }
  ctxRef = ctx;
  disposed = false;
  reloading = false;
  manualFlag = false;
  baseline = scanLib();
  status.watching = baseline.size;
  status.lastError = '';
  pollTimer = setInterval(() => {
    if (disposed || reloading) return;
    const changed = changedNames();
    if (manualFlag) manualFlag = false;
    if (!changed.length) return;
    doReload(changed, 'file-change').catch(() => {});
  }, POLL_MS);
  pollTimer.unref?.();
  return () => {
    disposed = true;
    status.active = false;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  };
}

/** 手动请求重载（POST /dev/reload）：下一次轮询即把所有 lib 文件当作变更重载。 */
export function requestHotReload() {
  manualFlag = true;
  return { ok: true, ...hotReloadStatus() };
}

export function hotReloadStatus() {
  return { ...status };
}
