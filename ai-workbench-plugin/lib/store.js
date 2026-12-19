/**
 * 工作台的本地数据层：网址导航、待办、笔记、密码保险箱都落在
 * `~/.dsh/ai-workbench/` 下面，都是人可读的 JSON / Markdown，方便备份和迁移。
 *
 * 保险箱单独加密：AES-256-GCM，密钥由主密码经 scrypt 派生，
 * 主密码本身不落盘，也不写进任何日志；进程重启后自动上锁。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncTodos } from './db.js';

const ROOT = path.join(os.homedir(), '.dsh', 'ai-workbench');
const NOTES = path.join(ROOT, 'notes');
const FILES = {
  links: path.join(ROOT, 'links.json'),
  todos: path.join(ROOT, 'todos.json'),
  vault: path.join(ROOT, 'vault.json'),
};

const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const AAD = Buffer.from('ai-workbench-vault-v1');

/**
 * 进程内变更计数器：/revision 给客户端轮询用——任何写盘（待办/闭环/模块配置/晨报/收尾）
 * 都会把对应计数 +1，工作台面板见计数变化就静默重拉，飞书卡片上的操作几秒内体现在界面。
 */
const REV = { todos: 0, loop: 0, modules: 0, notes: 0, links: 0 };
export function revision() {
  return { ...REV };
}
export function bumpRevision(kind, by = 1) {
  if (kind && Object.prototype.hasOwnProperty.call(REV, kind)) REV[kind] += by;
}

/** 进程内保存的保险箱密钥；上锁即丢弃。 */
let sessionKey = null;

// todos.json 读缓存（mtimeMs+size 签名）：todos 现在被查询/统计/首页/卡片调度高频读，
// 每次整份解析 ~9ms；命中只做一次 stat。saveTodos 写盘后同步刷新缓存。
let todosCache = null;

function ensureDirs() {
  fs.mkdirSync(NOTES, { recursive: true });
}

function readJson(file, fallback) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return fallback;
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  ensureDirs();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/* ---------------------------------------------------------------- 网址导航 */

/** 一条网址：name + 各环境地址（dev/test/prod 任意组合）+ 备注。 */
function normaliseLink(raw) {
  const link = raw && typeof raw === 'object' ? raw : {};
  const envs = link.envs && typeof link.envs === 'object' ? link.envs : {};
  const clean = {};
  for (const key of ['dev', 'test', 'prod', 'local']) {
    const value = envs[key];
    if (typeof value === 'string' && value.trim()) clean[key] = value.trim();
  }
  return {
    id: typeof link.id === 'string' && link.id ? link.id : crypto.randomUUID(),
    name: typeof link.name === 'string' ? link.name.trim() : '',
    group: typeof link.group === 'string' && link.group.trim() ? link.group.trim() : '常用系统',
    envs: clean,
    env: typeof link.env === 'string' && clean[link.env] ? link.env : Object.keys(clean)[0] || 'prod',
    note: typeof link.note === 'string' ? link.note.trim() : '',
    order: Number.isFinite(link.order) ? link.order : 0,
    pinned: link.pinned === true,
  };
}

export function readLinks() {
  const data = readJson(FILES.links, { links: [] });
  const links = Array.isArray(data.links) ? data.links.map(normaliseLink) : [];
  return { links };
}

export function saveLinks(input) {
  const list = Array.isArray(input) ? input : [];
  const links = list.map(normaliseLink).filter((link) => link.name || Object.keys(link.envs).length);
  writeJson(FILES.links, { links });
  bumpRevision('links');
  return { links };
}

/* ------------------------------------------------------------------ 待办 */

function statSig(file) {
  try {
    const st = fs.statSync(file);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

function cloneTodoRow(row) {
  const copy = { ...row };
  if (row && row.source && typeof row.source === 'object') copy.source = { ...row.source };
  if (row && Array.isArray(row.sources)) copy.sources = row.sources.map((s) => (s && typeof s === 'object' ? { ...s } : s));
  return copy;
}

export function readTodos() {
  const sig = statSig(FILES.todos);
  if (!sig) {
    todosCache = null;
    return { todos: [] };
  }
  if (!todosCache || todosCache.mtimeMs !== sig.mtimeMs || todosCache.size !== sig.size) {
    const data = readJson(FILES.todos, null);
    if (!data || !Array.isArray(data.todos)) {
      // 半截/脏文件：沿用上次成功解析的内容，别让读请求看到空列表
      return { todos: todosCache ? todosCache.data.map(cloneTodoRow) : [] };
    }
    todosCache = { mtimeMs: sig.mtimeMs, size: sig.size, data: data.todos };
  }
  // 每次给调用方独立副本：调用方（updateTodo 等）会就地改行再 saveTodos，不能污染缓存
  return { todos: todosCache.data.map(cloneTodoRow) };
}

export function saveTodos(input) {
  // 兼容数组与 {todos:[...]} 两种入参，避免误传对象时把待办清空
  const list = Array.isArray(input) ? input : (input && Array.isArray(input.todos) ? input.todos : []);
  const todos = list.map((raw) => ({
    id: typeof raw?.id === 'string' && raw.id ? raw.id : crypto.randomUUID(),
    text: String(raw?.text ?? '').slice(0, 500),
    done: !!raw?.done,
    due: typeof raw?.due === 'string' ? raw.due : '',
    createdAt: typeof raw?.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    // 待办分诊扩展字段（老数据没有这些键，读出来是空，前端按缺省处理）
    // waiting：等待他人（等对方回复/处理），不计逾期/今日/沉睡，单独一个视图与晨报分组
    status: ['todo', 'doing', 'waiting', 'done', 'cancelled'].includes(raw?.status) ? raw.status : raw?.done ? 'done' : 'todo',
    priority: ['P0', 'P1', 'P2', ''].includes(raw?.priority) ? raw.priority : '',
    note: String(raw?.note ?? '').slice(0, 2000),
    source: raw?.source && typeof raw.source === 'object'
      ? {
          chatId: String(raw.source.chatId ?? ''),
          chatName: String(raw.source.chatName ?? ''),
          messageId: String(raw.source.messageId ?? ''),
          quote: String(raw.source.quote ?? '').slice(0, 600),
          link: String(raw.source.link ?? ''),
        }
      : null,
    aiExtracted: !!raw?.aiExtracted,
    rule: String(raw?.rule ?? '').slice(0, 200),
    feishuTodoId: String(raw?.feishuTodoId ?? ''),
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : '',
    completedAt: typeof raw?.completedAt === 'string' ? raw.completedAt : '',
    // 分诊/去重扩展字段（老数据没有这些键，读出来是空，前端按缺省处理）
    cat: String(raw?.cat ?? '').slice(0, 24),
    biz: String(raw?.biz ?? '').slice(0, 40),
    bizLabel: String(raw?.bizLabel ?? '').slice(0, 40),
    module: String(raw?.module ?? '').slice(0, 40),
    // 待办级处理工作区覆盖（空=跟随模块配置）：workspaceId 与 cwd 二选一，开会话时用
    workspaceId: String(raw?.workspaceId ?? '').slice(0, 120),
    cwd: String(raw?.cwd ?? '').slice(0, 500),
    summary: String(raw?.summary ?? '').slice(0, 600),
    reason: String(raw?.reason ?? '').slice(0, 400),
    reply: String(raw?.reply ?? '').slice(0, 600),
    bump: Number(raw?.bump) > 0 ? Math.min(99, Math.floor(Number(raw.bump))) : 0,
    // 推迟计数：截止日被往后改一次记一次，用来暴露「反复推到明天」的拖延待办
    snoozeCount: Number(raw?.snoozeCount) > 0 ? Math.min(999, Math.floor(Number(raw.snoozeCount))) : 0,
    // 等待他人：进入等待态的时间 + 催办次数/上次催办时间（催一下走 /todos/urge）
    waitingSince: typeof raw?.waitingSince === 'string' ? raw.waitingSince : '',
    urgeCount: Number(raw?.urgeCount) > 0 ? Math.min(999, Math.floor(Number(raw.urgeCount))) : 0,
    lastUrgeAt: Number(raw?.lastUrgeAt) > 0 ? Math.floor(Number(raw.lastUrgeAt)) : 0,
    // 一次性事件逾期自动过期（会议/培训等）：标了它就不再重复清扫，界面上可识别
    autoExpired: !!raw?.autoExpired,
    mergedInto: typeof raw?.mergedInto === 'string' ? raw.mergedInto : '',
    sources: Array.isArray(raw?.sources)
      ? raw.sources.slice(0, 12).map((s) => ({
          chatId: String(s?.chatId ?? ''),
          chatName: String(s?.chatName ?? ''),
          messageId: String(s?.messageId ?? ''),
          quote: String(s?.quote ?? '').slice(0, 600),
          link: String(s?.link ?? ''),
          senderName: String(s?.senderName ?? ''),
          time: Number(s?.time ?? 0) || 0,
        }))
      : [],
  }));
  writeJson(FILES.todos, { todos });
  // 写完同步刷新读缓存：下一次 readTodos 不再解析 470KB 的 JSON（mtime+size 对得上直接命中）
  try {
    const st = fs.statSync(FILES.todos);
    todosCache = { mtimeMs: st.mtimeMs, size: st.size, data: todos };
  } catch {
    todosCache = null;
  }
  try { syncTodos(todos); } catch { /* SQLite 检索层同步失败不影响待办 */ }
  bumpRevision('todos');
  return { todos };
}

/* ------------------------------------------------------------------ 笔记 */

function safeName(name) {
  const text = String(name || '').replace(/[\\/:*?"<>|]/g, '_').trim();
  return text.slice(0, 120);
}

export function listNotes() {
  ensureDirs();
  let names = [];
  try {
    names = fs.readdirSync(NOTES).filter((name) => name.endsWith('.md'));
  } catch {
    names = [];
  }
  const notes = names.map((file) => {
    const full = path.join(NOTES, file);
    let stat = null;
    try {
      stat = fs.statSync(full);
    } catch {
      stat = null;
    }
    return {
      name: file.replace(/\.md$/, ''),
      size: stat ? stat.size : 0,
      updatedAt: stat ? stat.mtimeMs : 0,
    };
  });
  notes.sort((a, b) => b.updatedAt - a.updatedAt);
  return { notes };
}

export function readNote(name) {
  const safe = safeName(name);
  if (!safe) return { name: '', content: '' };
  try {
    return { name: safe, content: fs.readFileSync(path.join(NOTES, `${safe}.md`), 'utf8') };
  } catch {
    return { name: safe, content: '' };
  }
}

export function saveNote(name, content) {
  const safe = safeName(name);
  if (!safe) throw new Error('笔记名不能为空');
  ensureDirs();
  fs.writeFileSync(path.join(NOTES, `${safe}.md`), String(content ?? ''), 'utf8');
  bumpRevision('notes');
  return { name: safe };
}

export function deleteNote(name) {
  const safe = safeName(name);
  if (!safe) return { ok: false };
  try {
    fs.rmSync(path.join(NOTES, `${safe}.md`));
  } catch {
    /* 已经不在了 */
  }
  bumpRevision('notes');
  return { ok: true };
}

/* ---------------------------------------------------------------- 保险箱 */

function vaultFile() {
  return readJson(FILES.vault, null);
}

function vaultKey(password, salt) {
  return crypto.scryptSync(String(password), salt, 32, SCRYPT);
}

function encryptItems(items, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const body = Buffer.concat([cipher.update(JSON.stringify(items), 'utf8'), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), body };
}

function decryptItems(file, key) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(file.iv, 'base64'));
  decipher.setAAD(AAD);
  decipher.setAuthTag(Buffer.from(file.tag, 'base64'));
  const plain = Buffer.concat([decipher.update(Buffer.from(file.data, 'base64')), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

/** 保险箱状态：有没有建过、这次开机解锁了没有、里面几条记录。 */
export function vaultStatus() {
  const file = vaultFile();
  const exists = !!file && typeof file.data === 'string';
  let count = 0;
  if (exists && sessionKey) {
    try {
      count = decryptItems(file, sessionKey).length;
    } catch {
      count = 0;
    }
  }
  return { exists, unlocked: !!sessionKey, count };
}

/** 用主密码解锁；主密码不会被保存，只在内存里留派生出来的密钥。 */
export function unlockVault(password, seedItems) {
  const file = vaultFile();
  if (!file || typeof file.data !== 'string') {
    // 第一次使用：用当前主密码起一个空保险箱。
    const salt = crypto.randomBytes(16);
    const key = vaultKey(password, salt);
    const items = Array.isArray(seedItems) ? seedItems : [];
    const sealed = encryptItems(items, key);
    writeJson(FILES.vault, {
      v: 1,
      salt: salt.toString('base64'),
      iv: sealed.iv.toString('base64'),
      tag: sealed.tag.toString('base64'),
      data: sealed.body.toString('base64'),
    });
    sessionKey = key;
    return { ok: true, created: true, items };
  }
  try {
    const key = vaultKey(password, Buffer.from(file.salt, 'base64'));
    const items = decryptItems(file, key);
    sessionKey = key;
    return { ok: true, created: false, items };
  } catch {
    return { ok: false, error: '主密码不对' };
  }
}

export function lockVault() {
  sessionKey = null;
  return { ok: true };
}

export function readVaultItems() {
  if (!sessionKey) return { ok: false, error: '保险箱还锁着' };
  const file = vaultFile();
  if (!file) return { ok: true, items: [] };
  try {
    return { ok: true, items: decryptItems(file, sessionKey) };
  } catch {
    return { ok: false, error: '解不开，数据可能坏了' };
  }
}

export function saveVaultItems(items) {
  if (!sessionKey) return { ok: false, error: '保险箱还锁着' };
  const file = vaultFile();
  const salt = file && file.salt ? Buffer.from(file.salt, 'base64') : crypto.randomBytes(16);
  const sealed = encryptItems(Array.isArray(items) ? items : [], sessionKey);
  writeJson(FILES.vault, {
    v: 1,
    salt: salt.toString('base64'),
    iv: sealed.iv.toString('base64'),
    tag: sealed.tag.toString('base64'),
    data: sealed.body.toString('base64'),
  });
  return { ok: true };
}

export const paths = { root: ROOT, notes: NOTES, files: FILES };
