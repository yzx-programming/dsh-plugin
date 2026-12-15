// SQLite 数据底座：把消息/待办/分析缓存/会话归纳沉淀进一个可被 AI 快速检索的数据库。
// 设计取舍：JSON 仍是热读写路径（零风险、采集流水线不动），SQLite 作为「检索 + 缓存 + 耐久」层，
// 每次 writeStore/saveTodos 后同步进来；node:sqlite 不可用时整体降级为 no-op，不影响任何现有功能。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let DatabaseSync = null;
try {
  DatabaseSync = require('node:sqlite').DatabaseSync;
} catch {
  DatabaseSync = null; // 老 Node 没有 node:sqlite → 降级
}

const ROOT = path.join(os.homedir(), '.dsh', 'ai-workbench');
const DB_PATH = path.join(ROOT, 'workbench.db');

let db = null;
let ready = false;
let failed = false;
let openCheckpointTimer = null;

/**
 * 经验记忆表（lib/experience.js 用）：experiences 存结构化字段 + path 指回 md 文件，
 * experiences_fts 是 trigram 索引（中文按 3 字切分，无需分词器）。
 * 读写一律 rowid 对齐：FTS 行跟着 experiences 的 rowid 增删，避免 id 映射错位。
 */
export function ensureExperienceTables(handle) {
  if (!handle) return false;
  try {
    handle.exec(`
      CREATE TABLE IF NOT EXISTS experiences (
        id TEXT PRIMARY KEY,
        module TEXT, biz TEXT, bizLabel TEXT, category TEXT, scene TEXT, urgency TEXT,
        title TEXT, symptom TEXT, root_cause TEXT, solution TEXT,
        commands TEXT, files TEXT, tags TEXT,
        todo_id TEXT, action_id TEXT, session_id TEXT,
        path TEXT, human INTEGER DEFAULT 0, recur_count INTEGER DEFAULT 1,
        outcome TEXT, elapsed_ms INTEGER, turns INTEGER,
        created_at INTEGER, updated_at INTEGER, stale INTEGER DEFAULT 0,
        mtime INTEGER DEFAULT 0, size INTEGER DEFAULT 0,
        source TEXT
      );
      CREATE INDEX IF NOT EXISTS experiences_path ON experiences(path);
      CREATE INDEX IF NOT EXISTS experiences_todo ON experiences(todo_id, action_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS experiences_fts USING fts5(
        title, symptom, root_cause, solution, tags, id UNINDEXED, tokenize='trigram'
      );
    `);
    // 旧库迁移：后加列先看 PRAGMA，缺了才 ALTER（进化引擎：反馈/召回计数/验证标记）。
    try {
      const cols = handle.prepare('PRAGMA table_info(experiences)').all().map((row) => String(row.name || ''));
      if (!cols.includes('source')) handle.exec('ALTER TABLE experiences ADD COLUMN source TEXT');
      if (!cols.includes('feedback')) handle.exec('ALTER TABLE experiences ADD COLUMN feedback INTEGER DEFAULT 0');
      if (!cols.includes('recall_count')) handle.exec('ALTER TABLE experiences ADD COLUMN recall_count INTEGER DEFAULT 0');
      if (!cols.includes('last_recalled_at')) handle.exec('ALTER TABLE experiences ADD COLUMN last_recalled_at INTEGER DEFAULT 0');
      if (!cols.includes('verified')) handle.exec('ALTER TABLE experiences ADD COLUMN verified INTEGER DEFAULT 0');
    } catch {
      /* 迁移失败不影响主表使用：写入时走兜底判断 */
    }
    return true;
  } catch {
    return false; // 老 SQLite 不支持 FTS5 时经验库降级为「仅文件」
  }
}

/** 给需要直接操作经验索引的模块（lib/experience.js）用的库句柄；不可用返回 null。 */
export function getDb() {
  return open() && ready ? db : null;
}

function open() {
  if (db || failed || !DatabaseSync) return db;
  try {
    fs.mkdirSync(ROOT, { recursive: true });
    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* 首次打开无 WAL */ }
    if (!openCheckpointTimer) {
      openCheckpointTimer = setInterval(() => {
        try { db?.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* noop */ }
      }, 10 * 60 * 1000);
      openCheckpointTimer.unref?.();
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        chatId TEXT,
        chatName TEXT,
        time INTEGER,
        senderName TEXT,
        text TEXT,
        doc TEXT
      );
      CREATE TABLE IF NOT EXISTS todos (
        id TEXT PRIMARY KEY,
        status TEXT,
        createdAt TEXT,
        text TEXT,
        doc TEXT
      );
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS session_cache (
        sessionId TEXT PRIMARY KEY,
        eventCount INTEGER,
        summary TEXT,
        updatedAt INTEGER
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(text, senderName, chatName, id UNINDEXED, tokenize='trigram');
      CREATE VIRTUAL TABLE IF NOT EXISTS todos_fts USING fts5(text, id UNINDEXED, tokenize='trigram');
    `);
    ensureExperienceTables(db);
    ready = true;
  } catch (error) {
    failed = true;
    db = null;
    try { process.stderr.write('[ai-workbench] sqlite unavailable: ' + String((error && error.message) || error) + '\n'); } catch { /* noop */ }
  }
  return db;
}

export function dbAvailable() {
  open();
  return ready;
}

function setKv(k, v) {
  db.prepare('INSERT INTO kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, JSON.stringify(v));
}
function getKv(k, fallback) {
  const row = db.prepare('SELECT v FROM kv WHERE k=?').get(k);
  if (!row) return fallback;
  try { return JSON.parse(row.v); } catch { return fallback; }
}

// 增量同步消息进库 + 补 FTS 索引（只 upsert 变化/新增、删除移除的；事务内）。
export function syncStore(store) {
  if (!open()) return { ok: false, skipped: true };
  try {
    const messages = (store && store.messages) || [];
    db.exec('BEGIN');
    const existingRows = new Map(db.prepare('SELECT id, text, senderName, chatName FROM messages').all().map((r) => [r.id, r]));
    const existing = new Set(existingRows.keys());
    const present = new Set();
    const changed = new Set();
    const up = db.prepare('INSERT INTO messages(id, chatId, chatName, time, senderName, text, doc) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET chatId=excluded.chatId, chatName=excluded.chatName, time=excluded.time, senderName=excluded.senderName, text=excluded.text, doc=excluded.doc');
    for (const m of messages) {
      const id = String(m.id || '');
      if (!id) continue;
      present.add(id);
      const chatName = String(m.chatName || '');
      const senderName = String(m.senderName || '');
      const text = String(m.text || '');
      const old = existingRows.get(id);
      // 事后回填的名字（群名 / 发送人）变了要重建 FTS 行，否则按群名/发送人检索命中的是旧值
      if (old && (old.text !== text || old.senderName !== senderName || old.chatName !== chatName)) changed.add(id);
      up.run(id, String(m.chatId || ''), chatName, Number(m.time || 0), senderName, text, JSON.stringify(m));
    }
    const del = db.prepare('DELETE FROM messages WHERE id=?');
    const delFts = db.prepare('DELETE FROM messages_fts WHERE rowid = (SELECT rowid FROM messages WHERE id=?)');
    for (const id of existing) {
      if (present.has(id)) continue;
      delFts.run(id);
      del.run(id);
    }
    for (const id of changed) delFts.run(id);
    db.prepare('INSERT INTO messages_fts(rowid, id, text, senderName, chatName) SELECT m.rowid, m.id, m.text, m.senderName, m.chatName FROM messages m WHERE NOT EXISTS (SELECT 1 FROM messages_fts f WHERE f.rowid = m.rowid)').run();
    db.prepare('DELETE FROM messages_fts WHERE rowid NOT IN (SELECT rowid FROM messages)').run();
    const meta = Object.assign({}, store);
    delete meta.messages;
    setKv('storeMeta', meta);
    db.exec('COMMIT');
    return { ok: true, messages: messages.length };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* noop */ }
    return { ok: false, error: String((error && error.message) || error) };
  }
}

export function syncTodos(todos) {
  if (!open()) return { ok: false, skipped: true };
  try {
    const arr = Array.isArray(todos) ? todos : (todos && todos.todos) || [];
    db.exec('BEGIN');
    db.exec('DELETE FROM todos');
    const ins = db.prepare('INSERT INTO todos(id, status, createdAt, text, doc) VALUES(?,?,?,?,?)');
    for (const t of arr) {
      const text = [t.text || t.title || '', t.summary || '', t.bizLabel || ''].join(' ');
      ins.run(String(t.id || ''), String(t.status || ''), String(t.createdAt || ''), text, JSON.stringify(t));
    }
    db.exec('DELETE FROM todos_fts');
    db.exec('INSERT INTO todos_fts(id, text) SELECT id, text FROM todos');
    db.exec('COMMIT');
    return { ok: true, todos: arr.length };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* noop */ }
    return { ok: false, error: String((error && error.message) || error) };
  }
}

function ftsQuery(q) {
  // 把用户输入拆成词，用 OR 连接并加前缀匹配，避免 FTS5 语法字符报错。
  const tokens = String(q || '').trim().split(/\s+/).filter(Boolean).map((t) => '"' + t.replace(/"/g, '') + '"*');
  return tokens.join(' OR ');
}

export function searchMessages(q, limit) {
  if (!open()) return [];
  const needle = String(q || '').trim();
  if (!needle) return [];
  const lim = Math.min(Number(limit) || 30, 100);
  let ids = [];
  if ([...needle].length >= 3) {
    try {
      ids = db.prepare('SELECT id FROM messages_fts WHERE messages_fts MATCH ? ORDER BY bm25(messages_fts) LIMIT ?')
        .all('"' + needle.replace(/"/g, '""') + '"', lim).map((r) => r.id);
    } catch { ids = []; }
  }
  if (!ids.length) {
    const like = '%' + needle + '%';
    ids = db.prepare('SELECT id FROM messages WHERE text LIKE ? OR chatName LIKE ? OR senderName LIKE ? ORDER BY time DESC LIMIT ?')
      .all(like, like, like, lim).map((r) => r.id);
  }
  const get = db.prepare('SELECT doc FROM messages WHERE id=?');
  return ids.map((id) => { const d = get.get(id); try { return d ? JSON.parse(d.doc) : null; } catch { return null; } }).filter(Boolean);
}

export function searchTodos(q, limit) {
  if (!open()) return [];
  const needle = String(q || '').trim();
  if (!needle) return [];
  const lim = Math.min(Number(limit) || 30, 100);
  let ids = [];
  if ([...needle].length >= 3) {
    try {
      ids = db.prepare('SELECT id FROM todos_fts WHERE todos_fts MATCH ? ORDER BY bm25(todos_fts) LIMIT ?')
        .all('"' + needle.replace(/"/g, '""') + '"', lim).map((r) => r.id);
    } catch { ids = []; }
  }
  if (!ids.length) {
    ids = db.prepare('SELECT id FROM todos WHERE text LIKE ? ORDER BY createdAt DESC LIMIT ?')
      .all('%' + needle + '%', lim).map((r) => r.id);
  }
  const get = db.prepare('SELECT doc FROM todos WHERE id=?');
  return ids.map((id) => { const d = get.get(id); try { return d ? JSON.parse(d.doc) : null; } catch { return null; } }).filter(Boolean);
}

// 分析缓存（耐久）：按消息 id 存结论，避免重复跑 AI。
export function getTriageCache(id) {
  if (!open()) return null;
  return getKv('triage:' + id, null);
}
export function setTriageCache(id, value) {
  if (!open()) return;
  setKv('triage:' + id, value);
}

// 会话归纳缓存：按 sessionId + 事件数命中，事件没变就不重跑。
export function getSessionCache(sessionId) {
  if (!open()) return null;
  const row = db.prepare('SELECT eventCount, summary, updatedAt FROM session_cache WHERE sessionId=?').get(String(sessionId));
  if (!row) return null;
  try { return { eventCount: row.eventCount, summary: JSON.parse(row.summary), updatedAt: row.updatedAt }; } catch { return null; }
}
export function setSessionCache(sessionId, eventCount, summary) {
  if (!open()) return;
  db.prepare(
    'INSERT INTO session_cache(sessionId, eventCount, summary, updatedAt) VALUES(?,?,?,?) ON CONFLICT(sessionId) DO UPDATE SET eventCount=excluded.eventCount, summary=excluded.summary, updatedAt=excluded.updatedAt'
  ).run(String(sessionId), Number(eventCount || 0), JSON.stringify(summary || {}), Date.now());
}

export function dbStats() {
  if (!open()) return { available: false };
  try {
    const m = db.prepare('SELECT COUNT(*) AS n FROM messages').get();
    const t = db.prepare('SELECT COUNT(*) AS n FROM todos').get();
    const s = db.prepare('SELECT COUNT(*) AS n FROM session_cache').get();
    return { available: true, path: DB_PATH, messages: m.n, todos: t.n, sessions: s.n };
  } catch (error) {
    return { available: false, error: String((error && error.message) || error) };
  }
}

// 首次启动把既有 JSON 迁进库（只当库为空时）。直接读 JSON 文件，避免与 feishu/store 循环依赖。
function readJsonFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
export function migrateFromJson() {
  if (!open()) return { ok: false, skipped: true };
  try {
    const msgN = db.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
    const todoN = db.prepare('SELECT COUNT(*) AS n FROM todos').get().n;
    let messages = msgN;
    let todos = todoN;
    if (msgN === 0) {
      const store = readJsonFile(path.join(ROOT, 'feishu-messages.json'), {});
      messages = syncStore(store).messages || 0;
    }
    if (todoN === 0) {
      const todosData = readJsonFile(path.join(ROOT, 'todos.json'), { todos: [] });
      todos = syncTodos(todosData.todos || []).todos || 0;
    }
    return { ok: true, migrated: msgN === 0 || todoN === 0, messages, todos };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
}
