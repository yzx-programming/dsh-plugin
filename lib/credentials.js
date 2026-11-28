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
 * 读取凭证：appId 与 appSecret 都非空才返回对象，否则 null。
 * 文件缺失、JSON 坏掉、字段类型不对一律当作未配置，不抛错。
 */
export function readCreds(root = dataRoot()) {
  try {
    const raw = fs.readFileSync(configPath(root), 'utf8');
    const data = JSON.parse(raw);
    const appId = typeof data?.appId === 'string' ? data.appId.trim() : '';
    const appSecret = typeof data?.appSecret === 'string' ? data.appSecret.trim() : '';
    if (!appId || !appSecret) return null;
    return { appId, appSecret };
  } catch {
    return null;
  }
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
  const tmp = path.join(dir, `.config.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify({ appId, appSecret }, null, 2) + '\n', { mode: 0o600 });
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

/** 清除凭证（文件不存在也算成功）。 */
export function clearCreds(root = dataRoot()) {
  try {
    fs.rmSync(configPath(root), { force: true });
  } catch {
    /* 删不掉按已清除处理，下次 readCreds 会当作未配置 */
  }
}
