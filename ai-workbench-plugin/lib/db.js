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
let compactTimer = null;
// 「是否已确认 auto_vacuum 已开启」+「上次 VACUUM 后的库大小」，避免每次打开都 VACUUM
let vacuumChecked = false;

/** 库文件字节数（拿不到给 0）。 */
function dbSizeBytes() {
  try { return fs.statSync(DB_PATH).size; } catch { return 0; }
}

/**
 * 空间治理（进程内一次性）：
 * 1) 旧库是 auto_vacuum=NONE，历史整表重写留下大片空闲页（实测 59MB 里 ~20MB 是空洞）——
 *    条件满足时跑一次 VACUUM 把文件缩掉，并打开 auto_vacuum=INCREMENTAL，之后删行由增量回收；
 * 2) 之后每 10 分钟做一次 wal_checkpoint(TRUNCATE)（见 openCheckpointTimer）。
 * 只在库明显大于内容（> 24MB 且有 > 2000 空闲页）或 freelist 占比高时 VACUUM，避免每次启动卡 1 秒。
 */
function compactOnce() {
  if (!ready || !db) return;
  try {
    const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size || 4096);
    const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count || 0);
    const freePages = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count || 0);
    const sizeBytes = dbSizeBytes();
    const freeBytes = freePages * pageSize;
    const shouldVacuum = freePages > 2000 || (sizeBytes > 24 * 1024 * 1024 && freeBytes > sizeBytes * 0.15);
    if (shouldVacuum && !vacuumChecked) {
      vacuumChecked = true;
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
        db.exec('VACUUM;');
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        /* 压缩失败不影响功能；下次启动再试 */
      }
    }
    if (!vacuumChecked) {
      vacuumChecked = true;
      try { db.exec('PRAGMA auto_vacuum = INCREMENTAL;'); } catch { /* 老 SQLite 不支持 ex：忽略 */ }
    }
    if (pageCount > 0 && freePages > 200) {
      try { db.exec('PRAGMA incremental_vacuum;'); } catch { /* noop */ }
    }
  } catch {
    /* PRAGMA 读不到就跳过 */
  }
}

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
    if (!compactTimer) {
      // 周期回收：删行留下的空闲页（增量 auto_vacuum）顺手还给系统
      compactTimer = setInterval(() => {
        try {
          if (!db) return;
          const free = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count || 0);
          if (free > 200) db.exec('PRAGMA incremental_vacuum;');
          db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch { /* noop */ }
      }, 30 * 60 * 1000);
      compactTimer.unref?.();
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
    // 旧库迁移：为增量同步加 sig 列（内容签名），缺了才 ALTER
    try {
      const msgCols = db.prepare('PRAGMA table_info(messages)').all().map((row) => String(row.name || ''));
      if (!msgCols.includes('sig')) db.exec('ALTER TABLE messages ADD COLUMN sig TEXT');
      const todoCols = db.prepare('PRAGMA table_info(todos)').all().map((row) => String(row.name || ''));
      if (!todoCols.includes('sig')) db.exec('ALTER TABLE todos ADD COLUMN sig TEXT');
    } catch { /* 迁移失败：下次同步全量兜底（sig 为空视为变化） */ }
    ready = true;
    compactOnce();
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

// 内容签名（按自身字段 FNV-1a）：只用来判断「这行自上次同步后变没变」，
// 不用于校验。比 JSON.stringify 再哈希便宜一半（20k 行 ~60ms vs ~230ms）。
function sigOf(obj) {
  let h = 0x811c9dc5;
  for (const key in obj) {
    const v = obj[key];
    if (v === undefined) continue;
    let s;
    if (typeof v === 'string') s = v;
    else if (v === null) s = '\u0000n';
    else if (typeof v === 'object') s = JSON.stringify(v);
    else s = String(v);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    h ^= key.length;
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

// 进程内「库里各行的 sig」快照：首次同步从库读一次，之后与内存对照，
// 免掉每次写盘都 SELECT 2 万行（实测 ~100ms/次）。库重开/异常时清空回退查库。
let syncedMsgSigs = null;
let syncedTodoSigs = null;

/**
 * 增量同步消息进库 + 补 FTS 索引：
 * - 只处理 sig 变化/新增的行（之前每次全量 upsert 2 万行 + 重建 FTS，实测 ~0.6–1s/次）；
 * - 删除库里多出来的行；
 * - 变化行的 FTS 行按 rowid 删掉重建，不再全表 NOT EXISTS 扫描；
 * - 幂等：传同一份 store 再调一次，0 行 upsert。
 */
export function syncStore(store) {
  if (!open()) return { ok: false, skipped: true };
  try {
    const messages = (store && store.messages) || [];
    db.exec('BEGIN');
    // 内存签名快照（首次/失效时从库 load 一次）：之后每行只做一次内存比较，不再 SELECT 2 万行
    if (!syncedMsgSigs) {
      syncedMsgSigs = new Map();
      for (const r of db.prepare('SELECT id, sig FROM messages').iterate()) syncedMsgSigs.set(String(r.id), String(r.sig || ''));
    }
    const existingRows = syncedMsgSigs;
    const present = new Set();
    const changed = [];
    const up = db.prepare('INSERT INTO messages(id, chatId, chatName, time, senderName, text, doc, sig) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET chatId=excluded.chatId, chatName=excluded.chatName, time=excluded.time, senderName=excluded.senderName, text=excluded.text, doc=excluded.doc, sig=excluded.sig');
    for (const m of messages) {
      const id = String(m.id || '');
      if (!id) continue;
      present.add(id);
      const sig = sigOf(m);
      if (existingRows.get(id) === sig) continue;
      up.run(id, String(m.chatId || ''), String(m.chatName || ''), Number(m.time || 0), String(m.senderName || ''), String(m.text || ''), JSON.stringify(m), sig);
      existingRows.set(id, sig);
      changed.push(id);
    }
    const del = db.prepare('DELETE FROM messages WHERE id=?');
    const delFtsById = db.prepare('DELETE FROM messages_fts WHERE id=?');
    for (const id of existingRows.keys()) {
      if (present.has(id)) continue;
      delFtsById.run(id);
      del.run(id);
      existingRows.delete(id);
    }
    if (changed.length) {
      if (changed.length > 500) {
        // 大面积变化（首次迁移/整表重建）：逐行删+插 FTS 太慢，直接整表重建
        db.exec('DELETE FROM messages_fts');
        db.exec('INSERT INTO messages_fts(rowid, id, text, senderName, chatName) SELECT rowid, id, text, senderName, chatName FROM messages');
      } else {
        const delFts = db.prepare('DELETE FROM messages_fts WHERE rowid = (SELECT rowid FROM messages WHERE id=?)');
        const insFts = db.prepare('INSERT INTO messages_fts(rowid, id, text, senderName, chatName) SELECT rowid, id, text, senderName, chatName FROM messages WHERE id=?');
        for (const id of changed) {
          delFts.run(id);
          insFts.run(id);
        }
      }
    }
    // 漏斗兜底：历史上 FTS 行与主表可能错位（老版本整表重建遗留），只在数量对不上时修
    const msgCount = db.prepare('SELECT COUNT(*) AS c FROM messages').get().c;
    const ftsCount = db.prepare('SELECT COUNT(*) AS c FROM messages_fts').get().c;
    if (msgCount !== ftsCount) {
      db.exec('DELETE FROM messages_fts');
      db.exec('INSERT INTO messages_fts(rowid, id, text, senderName, chatName) SELECT rowid, id, text, senderName, chatName FROM messages');
    }
    const meta = Object.assign({}, store);
    delete meta.messages;
    setKv('storeMeta', meta);
    db.exec('COMMIT');
    return { ok: true, messages: messages.length, changed: changed.length };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* noop */ }
    syncedMsgSigs = null; // 失败回滚：内存快照可能已领先库，下次从库重建
    return { ok: false, error: String((error && error.message) || error) };
  }
}

/** 增量同步待办：sig 变化才 upsert + 重建该行 FTS；删除已不存在的行。 */
export function syncTodos(todos) {
  if (!open()) return { ok: false, skipped: true };
  try {
    const arr = Array.isArray(todos) ? todos : (todos && todos.todos) || [];
    db.exec('BEGIN');
    if (!syncedTodoSigs) {
      syncedTodoSigs = new Map();
      for (const r of db.prepare('SELECT id, sig FROM todos').iterate()) syncedTodoSigs.set(String(r.id), String(r.sig || ''));
    }
    const existing = syncedTodoSigs;
    const present = new Set();
    const changed = [];
    const up = db.prepare('INSERT INTO todos(id, status, createdAt, text, doc, sig) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, createdAt=excluded.createdAt, text=excluded.text, doc=excluded.doc, sig=excluded.sig');
    for (const t of arr) {
      const id = String(t.id || '');
      if (!id) continue;
      present.add(id);
      const sig = sigOf(t);
      if (existing.get(id) === sig) continue;
      const text = [t.text || t.title || '', t.summary || '', t.bizLabel || ''].join(' ');
      up.run(id, String(t.status || ''), String(t.createdAt || ''), text, JSON.stringify(t), sig);
      existing.set(id, sig);
      changed.push(id);
    }
    const del = db.prepare('DELETE FROM todos WHERE id=?');
    const delFts = db.prepare('DELETE FROM todos_fts WHERE id=?');
    for (const id of existing.keys()) {
      if (present.has(id)) continue;
      delFts.run(id);
      del.run(id);
      existing.delete(id);
    }
    if (changed.length) {
      const insFts = db.prepare('INSERT INTO todos_fts(id, text) SELECT id, text FROM todos WHERE id=?');
      for (const id of changed) {
        delFts.run(id);
        insFts.run(id);
      }
    }
    const todoCount = db.prepare('SELECT COUNT(*) AS c FROM todos').get().c;
    const ftsCount = db.prepare('SELECT COUNT(*) AS c FROM todos_fts').get().c;
    if (todoCount !== ftsCount) {
      db.exec('DELETE FROM todos_fts');
      db.exec('INSERT INTO todos_fts(id, text) SELECT id, text FROM todos');
    }
    db.exec('COMMIT');
    return { ok: true, todos: arr.length, changed: changed.length };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* noop */ }
    syncedTodoSigs = null; // 同上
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
