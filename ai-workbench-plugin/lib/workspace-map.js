/**
 * 工作区 id → 路径 注册表（服务端侧）。
 *
 * 背景：会话对象只带 header.cwd（绝对工作目录），不带 workspaceId；而模块/待办的工作区配置
 * 常常是 workspaceId（外壳工作区下拉）。要把「跑在某工作区的对话」认到对应业务模块，
 * 就得把 workspaceId 解析成路径再和 session.cwd 比对。外壳工作区列表只有客户端拿得到
 * （RUNTIME.workspaces.list），所以由客户端防抖同步过来，这里持久化一份供服务端解析。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FILE = path.join(os.homedir(), '.dsh', 'ai-workbench', 'workspaces.json');

let cache = null; // Map<workspaceId, { path, title }>

function read() {
  if (cache) return cache;
  try {
    const j = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const obj = j && typeof j.workspaces === 'object' && j.workspaces ? j.workspaces : {};
    cache = new Map(Object.entries(obj));
  } catch {
    cache = new Map();
  }
  return cache;
}

/** 客户端同步整份工作区列表（覆盖式）：只留 id+path 齐全的项。 */
export function syncWorkspaces(list) {
  const map = new Map();
  for (const row of Array.isArray(list) ? list : []) {
    const id = String((row && row.workspaceId) || '');
    const p = String((row && row.path) || '');
    if (id && p) map.set(id, { path: p, title: String((row && row.title) || '') });
  }
  cache = map;
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const obj = {};
    for (const [id, value] of map) obj[id] = value;
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ workspaces: obj }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, FILE);
  } catch {
    /* 落盘失败仍用内存缓存，不影响本次解析 */
  }
  return { ok: true, count: map.size };
}

/** workspaceId → 路径；没同步过/不存在返回空串。 */
export function workspacePath(workspaceId) {
  const hit = read().get(String(workspaceId || ''));
  return hit ? String(hit.path || '') : '';
}