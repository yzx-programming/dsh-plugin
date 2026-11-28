/**
 * 飞书 app 凭证的本地存储。
 *
 * 文件：`~/.dsh/dsh-feishu/config.json`，形状 `{ appId, appSecret }`。
 * appSecret 只留在本机，HTTP 接口一律只回状态、不回显它。
 *
 * 每个函数都接受可选的第二个参数 root（插件数据目录），默认取
 * `~/.dsh/dsh-feishu`；测试用它把读写引到临时目录，不碰真实凭证。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 默认插件数据目录：~/.dsh/dsh-feishu。 */
export function dataRoot() {
  return path.join(os.homedir(), '.dsh', 'dsh-feishu');
}

/** 凭证文件路径；root 缺省为 {@link dataRoot}。 */
export function configPath(root = dataRoot()) {
  return path.join(root, 'config.json');
}

/**
 * 读取整个 config.json（含 appId/appSecret 与 bridge 段），坏文件当空对象。
 * 只供本插件内部读配置用，HTTP 接口不回显它。
 */
export function readConfig(root = dataRoot()) {
  try {
    const raw = fs.readFileSync(configPath(root), 'utf8');
    const data = JSON.parse(raw);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

/**
 * 读取对话桥配置（config.json 的 bridge 段）。
 *
 * 形状：
 *   bridge: {
 *     defaultPreset: 'standard',
 *     defaultCwd: '',
 *     chats: { '<chatId 或 sessionKey>': { preset?, cwd? } },
 *     streamDeltas: true,     // 用 agent/assistant-stream 逐字增量渲染（默认开）
 *     showToolStatus: false,  // 在答复末尾追加「🔧 执行命令…」（默认关）
 *     approval: true          // 权限请求发飞书卡片（默认开）
 *   }
 * 字段缺失或类型不对一律回退默认值，不抛错。
 */
export function readBridgeConfig(root = dataRoot()) {
  const data = readConfig(root);
  const bridge = data?.bridge && typeof data.bridge === 'object' && !Array.isArray(data.bridge) ? data.bridge : {};
  const chats = {};
  const source = bridge.chats && typeof bridge.chats === 'object' && !Array.isArray(bridge.chats) ? bridge.chats : {};
  for (const [key, value] of Object.entries(source)) {
    if (!key || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const preset = typeof value.preset === 'string' ? value.preset.trim() : '';
    const cwd = typeof value.cwd === 'string' ? value.cwd.trim() : '';
    if (preset || cwd) chats[key] = { ...(preset ? { preset } : {}), ...(cwd ? { cwd } : {}) };
  }
  const defaultPreset = typeof bridge.defaultPreset === 'string' ? bridge.defaultPreset.trim() : '';
  const defaultCwd = typeof bridge.defaultCwd === 'string' ? bridge.defaultCwd.trim() : '';
  return {
    defaultPreset: defaultPreset || 'standard',
    defaultCwd,
    chats,
    streamDeltas: bridge.streamDeltas !== false,
    showToolStatus: bridge.showToolStatus === true,
    approval: bridge.approval !== false,
  };
}

/**
 * 读取凭证：appId 与 appSecret 都非空才返回对象，否则 null。
 * 文件缺失、JSON 坏掉、字段类型不对一律当作未配置，不抛错。
 */
export function readCreds(root = dataRoot()) {
  const data = readConfig(root);
  const appId = typeof data?.appId === 'string' ? data.appId.trim() : '';
  const appSecret = typeof data?.appSecret === 'string' ? data.appSecret.trim() : '';
  if (!appId || !appSecret) return null;
  return { appId, appSecret };
}

/**
 * 写入凭证：两项都必须是字符串（去空白后非空），否则抛错。
 * 目录不存在就建；先写同目录临时文件再 rename，避免半截文件。
 */
export function writeCreds(creds, root = dataRoot()) {
  const appId = typeof creds?.appId === 'string' ? creds.appId.trim() : '';
  const appSecret = typeof creds?.appSecret === 'string' ? creds.appSecret.trim() : '';
  if (!appId) throw new Error('缺少 appId');
  if (!appSecret) throw new Error('缺少 appSecret');
  const file = configPath(root);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  // 合并写：config.json 里还有 bridge 段等配置，不能因为改凭证被冲掉。
  const merged = { ...readConfig(root), appId, appSecret };
  const tmp = path.join(dir, `.config.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* 清理失败不影响原始错误 */
    }
    throw error;
  }
  return { appId, appSecret };
}

/**
 * 清除凭证（文件不存在也算成功）。
 * 只删 appId/appSecret，保留 bridge 等配置；删空了就连文件一起删。
 */
export function clearCreds(root = dataRoot()) {
  const file = configPath(root);
  const rest = readConfig(root);
  delete rest.appId;
  delete rest.appSecret;
  try {
    if (Object.keys(rest).length === 0) {
      fs.rmSync(file, { force: true });
      return;
    }
    const dir = path.dirname(file);
    const tmp = path.join(dir, `.config.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(rest, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    /* 写失败按已清除处理，下次 readCreds 会当作未配置 */
  }
}
