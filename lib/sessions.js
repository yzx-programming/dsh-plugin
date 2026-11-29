/**
 * 飞书话题 → DSH 会话映射的本地持久化。
 *
 * 文件：`~/.dsh/dsh-feishu/sessions.json`，形状：
 *
 *   {
 *     "<sessionKey>": {
 *       "sessionId": "feishu:0123456789abcdef",
 *       "preset": "standard",
 *       "cwd": "E:/work",
 *       "chatId": "oc_xxx",
 *       "createdAt": 1700000000000,
 *       "updatedAt": 1700000000000
 *     }
 *   }
 *
 * 只在建会话 / /new 时低频写盘；流式热路径不读盘。所有函数都不抛错，
 * 坏文件按空映射处理（调用方会重新建会话，代价可接受）。
 */
import fs from 'node:fs';
import path from 'node:path';

import { dataRoot } from './credentials.js';

/** 映射文件路径；root 缺省为 ~/.dsh/dsh-feishu。 */
export function sessionsPath(root = dataRoot()) {
  return path.join(root, 'sessions.json');
}

/** 读取映射：任何异常都返回空对象。 */
export function readSessions(root = dataRoot()) {
  try {
    const data = JSON.parse(fs.readFileSync(sessionsPath(root), 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    const out = {};
    for (const [key, value] of Object.entries(data)) {
      if (!key || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const sessionId = typeof value.sessionId === 'string' ? value.sessionId.trim() : '';
      if (!sessionId) continue;
      out[key] = {
        sessionId,
        preset: typeof value.preset === 'string' ? value.preset : '',
        cwd: typeof value.cwd === 'string' ? value.cwd : '',
        // 群/私聊 id：重启后工具要按它 reply 到话题（缺失时由 sessionKey 推断）。
        chatId: typeof value.chatId === 'string' ? value.chatId : '',
        createdAt: Number(value.createdAt) || Date.now(),
        updatedAt: Number(value.updatedAt) || Date.now(),
      };
    }
    return out;
  } catch {
    return {};
  }
}

/** 原子写映射（写临时文件再 rename）；失败静默，下一次变更会重试。 */
export function writeSessions(sessions, root = dataRoot()) {
  const file = sessionsPath(root);
  const dir = path.dirname(file);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.sessions.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(sessions, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}
