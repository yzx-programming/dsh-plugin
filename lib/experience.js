/**
 * 可进化经验记忆（MVP）：每条经验 = 一个 Markdown 文件（真身）+ 一行 SQLite 索引（加速器）。
 *
 * 目录规则：<经验库根目录>/<业务模块 || general>/<问题类型 || other>/<YYYY-MM-DD>/exp_<12hex>.md
 * - 文件里的人读部分：YAML front-matter（结构化字段）+ 正文分节（现象 / 根因 / 解法 / 命令 / 标签）。
 * - 索引里的人读部分：experiences 表（含 path 指回 md）+ experiences_fts（trigram，中文无需分词）。
 * - 幂等：同一 todo_id + action_id 再来一次只更新解法、复发次数 +1，并在 md 里追加「复发 #N」段。
 * - 降级：node:sqlite 不可用时仍写文件，检索/列表返回空，不影响闭环。
 *
 * 闭环钩子在 api.js 的 sendBack（review → sent）成功后调用 addExperience；
 * 外部插件（dsh-feishu）通过注入 relatedExperiences 做 prompt 召回，
 * 并通过 addBridgeExperience 把飞书 bot 的回答沉淀进经验库（source='feishu-bridge'）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ensureExperienceTables, getDb } from './db.js';
import { categorise, isSameTodoTitle, readTriage } from './triage.js';
import { moduleStore } from './modules.js';
import { readTodos } from './store.js';
import { workspacePath } from './workspace-map.js';

const DEFAULT_ROOT = 'E:/knowledge';
const DEFAULT_CATEGORY = 'other';
const DEFAULT_MODULE = 'general';
const CATEGORY_LABELS = { bug: '报错故障', ask: '提问求助', need: '需求排期', notice: '通知同步', other: '其他' };
const CATEGORY_KEYS = Object.keys(CATEGORY_LABELS);
const FILE_RE = /^exp_[0-9a-f]{12}\.md$/i;
const DAY_MS = 86400000;

function stateRoot() {
  return path.join(os.homedir(), '.dsh', 'ai-workbench');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 本地日期 YYYY-MM-DD（按天分目录用本地时区，和用户直觉一致）。 */
function dayOf(ms) {
  const d = new Date(Number(ms) || Date.now());
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function toPosix(value) {
  return String(value || '').split(path.sep).join('/');
}

function clipText(value, limit) {
  const text = String(value == null ? '' : value).trim();
  if (text.length <= limit) return text;
  return text.slice(0, Math.max(0, limit - 1)) + '…';
}

/** 目录段只保留安全字符：业务模块 id / 分类键本来就该是 [a-z0-9_-]。 */
function safeSegment(value, fallback) {
  const text = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return text && text !== '.' && text !== '..' ? text.slice(0, 40) : fallback;
}

/* ------------------------------------------------------------ heuristic 提炼 */

/** 从答复里抽 ``` 代码块（SQL / 命令 / 片段），最多 12 段。 */
export function extractCommands(text) {
  const out = [];
  const re = /```[^\n`]*\n([\s\S]*?)```/g;
  let match;
  while ((match = re.exec(String(text || '')))) {
    const body = match[1].replace(/\s+$/, '').trim();
    if (body) out.push(body);
    if (out.length >= 12) break;
  }
  return out;
}

/**
 * 关键词抽取：单号（NO.04782 / ZP_1269579）、表名（sys_user）、错误码（5–7 位数字）、
 * 模块名、分类中文标签。去重保序，最多 24 个。错误码会跳过单号里已包含的数字。
 */
export function extractKeywords(input = {}) {
  const text = [input.title, input.symptom, input.solution].filter(Boolean).join('\n');
  const out = [];
  const seen = new Set();
  const usedRanges = [];
  const push = (value) => {
    const tag = String(value || '').trim().replace(/[，,、;；。]+$/, '');
    if (!tag) return;
    const key = tag.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(tag);
  };

  const orderRe = /\b(?:NO\.?\s?\d{2,8}|[A-Z]{2,8}_\d{3,12})\b/g;
  let match;
  while ((match = orderRe.exec(text))) {
    push(match[0].replace(/\s+/g, ''));
    usedRanges.push([match.index, match.index + match[0].length]);
  }

  const tableRe = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;
  while ((match = tableRe.exec(text))) {
    if (match[0].length >= 5) push(match[0]);
  }

  const codeRe = /\b\d{5,7}\b/g;
  while ((match = codeRe.exec(text))) {
    const start = match.index;
    const end = start + match[0].length;
    const insideOrder = usedRanges.some(([a, b]) => start >= a && end <= b);
    if (!insideOrder) push(match[0]);
  }

  if (input.module && input.module !== DEFAULT_MODULE) push(input.module);
  if (input.categoryLabel) push(input.categoryLabel);
  return out.slice(0, 24);
}

/**
 * 经验检索/沉淀的模块解析（纯函数，供 api.js 的 resolver 与测试共用）：
 * 显式 input.module 优先（dsh-feishu 每群 experienceModule 覆盖）→
 * moduleOfChat(chatId, chatName)（general 也原样返回 'general'，允许命中通用库）→
 * 都没有则空串（调用方走全局检索）。模块解析失败静默回空串，绝不抛。
 */
export function resolveExperienceModule(input = {}, modules = moduleStore) {
  try {
    const explicit = safeSegment(input.module, '');
    if (explicit) return explicit;
    if (!input.chatId && !input.chatName) return '';
    const mod = modules.moduleOfChat(String(input.chatId || ''), String(input.chatName || ''));
    return safeSegment(mod && mod.id, '') || '';
  } catch {
    return '';
  }
}

/** 路径归一化：反斜杠转正斜杠、去尾斜杠、转小写（Windows 大小写不敏感），供 cwd 比对。 */
function normCwd(value) {
  return String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/**
 * 按会话工作目录认业务模块：把模块/待办配置的工作区（cwd 路径或 workspaceId→路径）
 * 建成 归一化cwd → moduleId 映射，再用 session.header.cwd 命中。
 * 模块优先于待办；都没配工作区或没命中返回空串（调用方据此跳过沉淀）。
 */
export function resolveModuleByCwd(cwd) {
  const target = normCwd(cwd);
  if (!target) return '';
  try {
    const map = new Map();
    const put = (p, moduleId) => {
      const key = normCwd(p);
      const mod = safeSegment(moduleId, '');
      if (key && mod && !map.has(key)) map.set(key, mod);
    };
    for (const m of moduleStore.read().modules || []) {
      if (!m || m.enabled === false) continue;
      put(m.cwd, m.id);
      if (m.workspaceId) put(workspacePath(m.workspaceId), m.id);
    }
    for (const t of readTodos().todos || []) {
      if (!t) continue;
      put(t.cwd, t.module);
      if (t.workspaceId) put(workspacePath(t.workspaceId), t.module);
    }
    return map.get(target) || '';
  } catch {
    return '';
  }
}

/**
 * 从会话轨迹里抽「涉及文件」：只认写/改类工具的参数路径，不认命令文本里的路径
 * （那是 cd/ls 的目标，不是改过的文件）。兼容两种形状：
 * - 宿主原始事件 { type:'tool/call', data:{ name, arguments } }
 * - session-feed 节点 { kind:'assistant', blocks:[{ kind:'tool-call', name, argsRaw }] }
 */
export function extractFiles(events) {
  const pathKeys = ['path', 'file_path', 'filePath', 'file'];
  const writeTools = /(write|edit|patch|create|replace|apply|delete|remove|move|rename)/i;
  const out = [];
  const seen = new Set();
  const take = (name, args) => {
    if (!writeTools.test(String(name || ''))) return;
    if (!args || typeof args !== 'object') return;
    for (const key of pathKeys) {
      const value = args[key];
      if (typeof value !== 'string' || !value.trim()) continue;
      const file = value.trim();
      if (seen.has(file)) return;
      seen.add(file);
      out.push(file);
      return;
    }
  };
  const parseArgs = (value) => {
    if (value && typeof value === 'object') return value;
    if (typeof value !== 'string') return null;
    try { return JSON.parse(value); } catch { return null; }
  };
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'tool/call' && event.data) {
      take(event.data.name, parseArgs(event.data.arguments ?? event.data.args ?? event.data.input));
    } else if (Array.isArray(event.blocks)) {
      for (const block of event.blocks) {
        if (!block || block.kind !== 'tool-call') continue;
        take(block.name, parseArgs(block.argsRaw ?? block.args));
      }
    }
    if (out.length >= 20) break;
  }
  return out;
}

function normaliseTriageInput(input) {
  const todo = input.todo || {};
  const action = input.action || {};
  const triage = input.triage || {};
  const message = input.message || null;
  const moduleId = safeSegment(todo.module || triage.module || action.module || DEFAULT_MODULE, DEFAULT_MODULE);
  const rawCategory = String(triage.category || todo.cat || '');
  const category = CATEGORY_KEYS.includes(rawCategory) ? rawCategory : DEFAULT_CATEGORY;
  const title = clipText(todo.text || todo.title || triage.summary || '未命名经验', 100);
  const summary = String(triage.summary || todo.summary || '').trim();
  const original = String((message && message.text) || (todo.source && todo.source.quote) || '').trim();
  const solution = String(action.answer || triage.reply || '').trim();
  const symptom = [summary, original ? '来源原文：' + clipText(original, 600) : ''].filter(Boolean).join('\n\n');
  return { todo, action, triage, message, moduleId, category, title, summary, solution, symptom };
}

/** 纯函数：把闭环产物提炼成一条经验（不落盘、不建索引），测试可直接断言。 */
export function buildExperience(input = {}) {
  const base = normaliseTriageInput(input);
  const { todo, action, triage, moduleId, category, title, solution, symptom } = base;
  const createdAt = Number(action.updatedAt || action.createdAt || Date.now());
  const id = 'exp_' + crypto.randomBytes(6).toString('hex');
  const date = dayOf(createdAt);
  const categoryLabel = CATEGORY_LABELS[category] || CATEGORY_LABELS.other;
  const commands = extractCommands(solution);
  const tags = extractKeywords({ title, symptom, solution, module: moduleId, categoryLabel });
  const files = extractFiles(input.sessionEvents);
  // 文件路径也进标签：搜文件名能直接召回碰过这个文件的经验
  for (const file of files) {
    if (tags.length >= 24) break;
    const base = String(file).split(/[\/]/).pop() || '';
    if (base && !tags.includes(base)) tags.push(base);
  }
  const from = Number(action.createdAt || 0);
  const to = Number(action.updatedAt || 0);
  return {
    id,
    module: moduleId,
    biz: String(todo.biz || triage.biz || ''),
    bizLabel: String(todo.bizLabel || triage.bizLabel || todo.biz || triage.biz || ''),
    source: String(triage.source || todo.source_kind || 'loop'),
    category,
    categoryLabel,
    scene: String(triage.scene || ''),
    urgency: String(triage.urgency || triage.urg || ''),
    title,
    symptom,
    root_cause: '',
    solution,
    commands,
    files,
    tags,
    todo_id: String(todo.id || action.todoId || ''),
    action_id: String(action.id || ''),
    session_id: String(action.sessionId || ''),
    outcome: String(action.state || 'sent'),
    elapsed_ms: from > 0 && to >= from ? to - from : 0,
    turns: Array.isArray(action.turns) ? action.turns.length : 0,
    recur_count: 1,
    human: 0,
    stale: 0,
    // 沉淀验证 gate：有结构化证据/显式验证才标已验证，否则未验证（不拿推断冒充结论）
    verified: input.verified === true || (action.report && Array.isArray(action.report.evidence) && action.report.evidence.length > 0) ? 1 : 0,
    created_at: createdAt,
    updated_at: createdAt,
    date,
    path: [moduleId, category, date, id + '.md'].join('/'),
  };
}

/* ------------------------------------------------------------ Markdown 读写 */

function yamlValue(value) {
  const text = String(value == null ? '' : value);
  if (/^[A-Za-z0-9_./:-]+$/.test(text) && !/[:#]/.test(text)) return text;
  return JSON.stringify(text);
}

function yamlList(values) {
  const list = (Array.isArray(values) ? values : []).map((v) => String(v).replace(/[,\]]/g, ' ').trim()).filter(Boolean);
  return '[' + list.join(', ') + ']';
}

function renderFrontMatter(exp) {
  return [
    '---',
    `id: ${exp.id}`,
    `title: ${yamlValue(String(exp.title || '').replace(/[\r\n]+/g, ' '))}`,
    `module: ${exp.module}`,
    `category: ${exp.category}`,
    `scene: ${yamlValue(String(exp.scene || '').replace(/[\r\n]+/g, ' '))}`,
    `urgency: ${yamlValue(String(exp.urgency || '').replace(/[\r\n]+/g, ' '))}`,
    `date: ${exp.date || dayOf(exp.created_at)}`,
    `tags: ${yamlList(exp.tags)}`,
    `todo_id: ${exp.todo_id || ''}`,
    `action_id: ${exp.action_id || ''}`,
    `outcome: ${exp.outcome || 'sent'}`,
    `recur_count: ${Number(exp.recur_count) || 1}`,
    `source: ${exp.source || 'loop'}`,
    `human: ${Number(exp.human) ? 1 : 0}`,
    `stale: ${Number(exp.stale) ? 1 : 0}`,
    `verified: ${Number(exp.verified) ? 1 : 0}`,
    `feedback: ${Number(exp.feedback) || 0}`,
    `files: ${JSON.stringify(Array.isArray(exp.files) ? exp.files.slice(0, 20) : [])}`,
    `created: ${yamlValue(new Date(exp.created_at || Date.now()).toISOString())}`,
    '---',
    '',
  ].join('\n');
}

function renderBody(exp) {
  const commands = Array.isArray(exp.commands) ? exp.commands : [];
  const commandBlock = commands.length
    ? commands.map((code) => '```\n' + String(code).trim() + '\n```').join('\n\n')
    : '（无）';
  const tags = Array.isArray(exp.tags) ? exp.tags : [];
  return [
    `# ${exp.title}`,
    '',
    '## 现象',
    '',
    exp.symptom || '（未记录）',
    '',
    '## 根因',
    '',
    exp.root_cause || '（待补充）',
    '',
    '## 解法',
    '',
    exp.solution || '（未记录）',
    '',
    '## 命令',
    '',
    commandBlock,
    '',
    ...(Array.isArray(exp.files) && exp.files.length
      ? ['## 涉及文件', '', exp.files.map((file) => '- ' + String(file)).join('\n'), '']
      : []),
    '## 标签',
    '',
    tags.length ? tags.join('、') : '（无）',
    '',
  ].join('\n');
}

function renderExperience(exp) {
  return renderFrontMatter(exp) + renderBody(exp);
}

function unquote(value) {
  const text = String(value == null ? '' : value).trim();
  if (text.startsWith('"') && text.endsWith('"')) {
    try { return JSON.parse(text); } catch { return text.slice(1, -1); }
  }
  return text;
}

function parseTagList(value) {
  const text = String(value || '').trim();
  if (!text) return [];
  const inner = text.startsWith('[') && text.endsWith(']') ? text.slice(1, -1) : text;
  return inner
    .split(/[,，、\s]+/)
    .map((tag) => unquote(tag).trim())
    .filter(Boolean)
    .slice(0, 24);
}

/**
 * 解析一条 md：YAML front-matter + `## 分节`（`## 复发 #N` 段里的「解法更新」叠到解法后面）。
 * reindex 与「索引缺失时按文件兜底」共用。
 */
export function parseExperienceMarkdown(content, relPath, mtimeMs) {
  let body = String(content || '');
  const meta = {};
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(body);
  if (fm) {
    body = body.slice(fm[0].length);
    for (const line of fm[1].split(/\r?\n/)) {
      const at = line.indexOf(':');
      if (at <= 0) continue;
      meta[line.slice(0, at).trim()] = unquote(line.slice(at + 1));
    }
  }
  const sections = {};
  const marks = [];
  const headingRe = /^##\s+(.+?)\s*$/gm;
  let match;
  while ((match = headingRe.exec(body))) {
    marks.push({ name: match[1].trim(), start: headingRe.lastIndex, at: match.index });
  }
  for (let i = 0; i < marks.length; i += 1) {
    const end = i + 1 < marks.length ? marks[i + 1].at : body.length;
    sections[marks[i].name] = body.slice(marks[i].start, end).trim();
  }
  const titleLine = /^#\s+(.+?)\s*$/m.exec(body);
  const segments = String(relPath || '').split('/');
  const id = meta.id || path.basename(String(relPath || ''), '.md');
  const moduleId = safeSegment(meta.module || segments[0] || DEFAULT_MODULE, DEFAULT_MODULE);
  const category = CATEGORY_KEYS.includes(String(meta.category || ''))
    ? String(meta.category)
    : CATEGORY_KEYS.includes(segments[1] || '') ? segments[1] : DEFAULT_CATEGORY;
  const date = meta.date || (segments[2] && /^\d{4}-\d{2}-\d{2}$/.test(segments[2]) ? segments[2] : dayOf(mtimeMs));
  const commands = [...String(sections['命令'] || '').matchAll(/```[^\n`]*\n([\s\S]*?)```/g)]
    .map((m) => m[1].trim())
    .filter(Boolean);
  let solution = String(sections['解法'] || '');
  const recurrence = [...body.matchAll(/^##\s+复发\s+#\d+[^\n]*$/gm)];
  for (const mark of recurrence) {
    const chunk = body.slice(mark.index + mark[0].length);
    const update = /解法更新：\s*\n+([\s\S]*?)(?=\n##\s|$)/.exec(chunk);
    if (update && update[1].trim()) solution = (solution ? solution + '\n\n' : '') + update[1].trim();
  }
  const createdIso = meta.created || '';
  const parsedCreated = createdIso ? Date.parse(createdIso) : NaN;
  return {
    id,
    module: moduleId,
    biz: '',
    bizLabel: '',
    category,
    categoryLabel: CATEGORY_LABELS[category] || CATEGORY_LABELS.other,
    scene: String(meta.scene || ''),
    urgency: String(meta.urgency || ''),
    title: String(meta.title || (titleLine ? titleLine[1] : id)).trim(),
    symptom: String(sections['现象'] || ''),
    root_cause: String(sections['根因'] || '').replace(/^（待补充）$/, ''),
    solution,
    commands,
    files: parseFiles(meta.files),
    tags: parseTagsFromSections(meta, sections),
    todo_id: String(meta.todo_id || ''),
    action_id: String(meta.action_id || ''),
    session_id: '',
    outcome: String(meta.outcome || 'sent'),
    elapsed_ms: 0,
    turns: 0,
    recur_count: Math.max(Number(meta.recur_count) || 1, 1 + recurrence.length),
    source: String(meta.source || 'loop'),
    human: Number(meta.human) ? 1 : 0,
    stale: Number(meta.stale) ? 1 : 0,
    verified: Number(meta.verified) ? 1 : 0,
    feedback: Number(meta.feedback) || 0,
    created_at: Number.isFinite(parsedCreated) ? parsedCreated : Number(mtimeMs) || Date.now(),
    updated_at: Number(mtimeMs) || Date.now(),
    date,
    path: toPosix(relPath),
    mtime: Number(mtimeMs) || Date.now(),
  };
}

function parseFiles(value) {
  const text = String(value || '').trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.map(String).slice(0, 20) : [];
  } catch {
    return [];
  }
}

function parseTagsFromSections(meta, sections) {
  const fromMeta = parseTagList(meta.tags);
  if (fromMeta.length) return fromMeta;
  return parseTagList(sections['标签']);
}

/* ------------------------------------------------------------ 索引读写 */

function tagsText(exp) {
  return Array.isArray(exp.tags) ? exp.tags.join(' ') : String(exp.tags || '');
}

function commandsText(exp) {
  return Array.isArray(exp.commands) ? exp.commands.join('\n\n') : String(exp.commands || '');
}

function filesText(exp) {
  try { return JSON.stringify(Array.isArray(exp.files) ? exp.files : []); } catch { return '[]'; }
}

/** 写一行 experiences + 对应 FTS 行（同 id 覆盖）。失败返回 false，不抛。 */
function indexExperience(handle, exp) {
  if (!handle) return false;
  try {
    handle.prepare(
      `INSERT INTO experiences(
        id, module, biz, bizLabel, category, scene, urgency, title, symptom, root_cause, solution,
        commands, files, tags, todo_id, action_id, session_id, path, human, recur_count, outcome,
        elapsed_ms, turns, created_at, updated_at, stale, mtime, size, source, verified, feedback
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        module=excluded.module, biz=excluded.biz, bizLabel=excluded.bizLabel, category=excluded.category,
        scene=excluded.scene, urgency=excluded.urgency, title=excluded.title, symptom=excluded.symptom,
        root_cause=excluded.root_cause, solution=excluded.solution, commands=excluded.commands,
        files=excluded.files, tags=excluded.tags, todo_id=excluded.todo_id, action_id=excluded.action_id,
        session_id=excluded.session_id, path=excluded.path, human=excluded.human,
        recur_count=excluded.recur_count, outcome=excluded.outcome, elapsed_ms=excluded.elapsed_ms,
        turns=excluded.turns, created_at=excluded.created_at, updated_at=excluded.updated_at,
        stale=excluded.stale, mtime=excluded.mtime, size=excluded.size, source=excluded.source,
        verified=excluded.verified, feedback=excluded.feedback`,
    ).run(
      String(exp.id || ''),
      String(exp.module || DEFAULT_MODULE),
      String(exp.biz || ''),
      String(exp.bizLabel || ''),
      String(exp.category || DEFAULT_CATEGORY),
      String(exp.scene || ''),
      String(exp.urgency || ''),
      String(exp.title || ''),
      String(exp.symptom || ''),
      String(exp.root_cause || ''),
      String(exp.solution || ''),
      commandsText(exp),
      filesText(exp),
      tagsText(exp),
      String(exp.todo_id || ''),
      String(exp.action_id || ''),
      String(exp.session_id || ''),
      toPosix(exp.path || ''),
      Number(exp.human) ? 1 : 0,
      Number(exp.recur_count) || 1,
      String(exp.outcome || 'sent'),
      Number(exp.elapsed_ms) || 0,
      Number(exp.turns) || 0,
      Number(exp.created_at) || Date.now(),
      Number(exp.updated_at) || Date.now(),
      Number(exp.stale) ? 1 : 0,
      Number(exp.mtime) || Date.now(),
      Number(exp.size) || 0,
      String(exp.source || 'loop'),
      Number(exp.verified) ? 1 : 0,
      Number(exp.feedback) || 0,
    );
    const row = handle.prepare('SELECT rowid AS rid FROM experiences WHERE id=?').get(String(exp.id || ''));
    const rid = row && row.rid;
    if (rid !== undefined && rid !== null) {
      handle.prepare('DELETE FROM experiences_fts WHERE rowid=?').run(rid);
      handle.prepare(
        'INSERT INTO experiences_fts(rowid, title, symptom, root_cause, solution, tags, id) VALUES(?,?,?,?,?,?,?)',
      ).run(rid, String(exp.title || ''), String(exp.symptom || ''), String(exp.root_cause || ''), String(exp.solution || ''), tagsText(exp), String(exp.id || ''));
    }
    return true;
  } catch {
    return false;
  }
}

function deleteExperienceRow(handle, id) {
  try {
    const row = handle.prepare('SELECT rowid AS rid FROM experiences WHERE id=?').get(String(id));
    if (row && row.rid !== undefined && row.rid !== null) {
      handle.prepare('DELETE FROM experiences_fts WHERE rowid=?').run(row.rid);
    }
    handle.prepare('DELETE FROM experiences WHERE id=?').run(String(id));
    return true;
  } catch {
    return false;
  }
}

/** 检索结果：solution 截断 300 字，避免把整篇灌进 prompt / 列表。 */
function toSearchResult(row) {
  return {
    id: row.id,
    title: row.title || '',
    module: row.module || DEFAULT_MODULE,
    category: row.category || DEFAULT_CATEGORY,
    scene: row.scene || '',
    urgency: row.urgency || '',
    root_cause: row.root_cause || '',
    solution: clipText(row.solution || '', 300),
    tags: String(row.tags || ''),
    path: row.path || '',
    recur_count: Number(row.recur_count) || 1,
    outcome: row.outcome || '',
    source: row.source || 'loop',
    stale: Number(row.stale) ? 1 : 0,
    verified: Number(row.verified) ? 1 : 0,
    feedback: Number(row.feedback) || 0,
    recall_count: Number(row.recall_count) || 0,
    created_at: Number(row.created_at) || 0,
  };
}

function toListRow(row) {
  const result = toSearchResult(row);
  result.biz = row.biz || '';
  result.bizLabel = row.bizLabel || '';
  result.date = row.date || dayOf(result.created_at);
  result.excerpt = clipText(String(row.symptom || '').replace(/\s+/g, ' '), 160);
  return result;
}

/** 查询词切分：空白与常见中英文标点；trigram 至少要 3 个字才能 MATCH。 */
function searchTerms(value) {
  const tokens = String(value || '')
    .split(/[\s,，。;；:：、/\\|()（）[\]【】<>《》"“”'‘’!?！？]+/)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2);
  const out = [];
  const seen = new Set();
  for (const token of tokens) {
    // 长句没有空格时整句做短语命中率太低，取前 12 个字兜底；关键词抽出来的短词优先。
    const variants = token.length > 16 ? [token.slice(0, 12), token] : [token];
    for (const variant of variants) {
      if (seen.has(variant)) continue;
      seen.add(variant);
      out.push(variant);
      if (out.length >= 12) return out;
    }
  }
  return out;
}

function buildFtsMatch(terms) {
  const usable = terms.filter((term) => [...term].length >= 3);
  if (!usable.length) return '';
  return usable.map((term) => '"' + term.replace(/"/g, '') + '"').join(' OR ');
}

function likeQuery(handle, terms, where, params, limit) {
  if (!terms.length) return [];
  const clauses = [];
  const values = [];
  for (const term of terms.slice(0, 6)) {
    clauses.push('(e.title LIKE ? OR e.symptom LIKE ? OR e.solution LIKE ? OR e.tags LIKE ? OR e.root_cause LIKE ?)');
    const like = '%' + term + '%';
    values.push(like, like, like, like, like);
  }
  try {
    return handle.prepare(
      'SELECT e.*, 0 AS rank FROM experiences e WHERE e.stale=0 AND (' + clauses.join(' OR ') + ')' + where +
      ' ORDER BY e.created_at DESC LIMIT ?',
    ).all(...values, ...params, limit);
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------ 问题清洗 */

const JUNK_QUESTION_RE = /^(mnemon runtime memory snapshot|time sampled while preparing|\s*<system-reminder>|\[model changed:)/i;
const SYSTEM_TAG_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;
/** 剥掉系统注入片段（CLI 注入的 reminder / 记忆快照 / 模型切换提示），清完为空或仍是纯垃圾返回 ''。 */
export function sanitizeExperienceQuestion(raw) {
  let text = String(raw || '').replace(SYSTEM_TAG_RE, ' ');
  text = text.split(/\r?\n/).filter((line) => !JUNK_QUESTION_RE.test(line.trim()) && !/^\[model changed:/i.test(line.trim())).join('\n').trim();
  if (!text || JUNK_QUESTION_RE.test(text) || text.length < 2) return '';
  return text;
}

/* ------------------------------------------------------------ 经验库实例 */

/**
 * 创建经验库实例。参数供测试注入：
 * @param {object} [options]
 * @param {string} [options.configFile] 配置文件路径（默认 ~/.dsh/ai-workbench/experience-config.json）
 * @param {object} [options.db] 已打开的 DatabaseSync（已建好 experiences 表）
 * @param {() => object} [options.getDb] 惰性取库函数（优先于 db）
 * @param {object} [options.modules] 模块注册表（默认宿主单例 moduleStore；测试可注入 mock）
 */
export function createExperienceStore(options = {}) {
  const configFile = options.configFile || path.join(stateRoot(), 'experience-config.json');
  const providedDb = options.db || null;
  const dbProvider = typeof options.getDb === 'function' ? options.getDb : () => providedDb || getDb();
  const modules = options.modules || moduleStore;

  function db() {
    try { return dbProvider() || null; } catch { return null; }
  }

  function readConfig() {
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { saved = null; }
    return { root: String((saved && saved.root) || DEFAULT_ROOT), configFile, exists: !!saved };
  }

  function writeConfig(input) {
    const raw = input && typeof input === 'object' ? input.root : input;
    const root = String(raw || '').trim();
    if (!root) throw new Error('经验库目录不能为空');
    const dir = path.resolve(root);
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(stateRoot(), { recursive: true });
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    const tmp = configFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ root: dir }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, configFile);
    return { ok: true, root: dir };
  }

  /** 当前根目录（只解析，不建目录：只是浏览/检索时不碰用户的盘）。 */
  function rootDir() {
    return path.resolve(readConfig().root);
  }

  /** 相对路径 → 绝对路径（根目录 + 分段拼接，空格/中文安全）。 */
  function absPathOf(relPath) {
    return path.join(rootDir(), ...String(relPath || '').split('/'));
  }

  /** 真实路径是否落在经验库目录内（删除/读取前核对，索引 path 可能是手改的）。 */
  function insideRoot(root, abs) {
    const resolved = path.resolve(abs);
    const base = path.resolve(root);
    return resolved === base || resolved.startsWith(base + path.sep);
  }

  function writeExperienceFile(exp) {
    const abs = absPathOf(exp.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true }); // 写到哪建到哪（根目录也随之建出）
    const tmp = abs + '.tmp';
    fs.writeFileSync(tmp, renderExperience(exp), 'utf8');
    fs.renameSync(tmp, abs);
    const stat = fs.statSync(abs);
    return { abs, mtime: stat.mtimeMs, size: stat.size };
  }

  /** 写一条经验：幂等（todo_id+action_id 已存在 → 更新解法 / 复发 +1 / 追加「复发 #N」）。 */
  function addExperience(input = {}) {
    try {
      const exp = input && input.id && input.path && !input.todo && !input.action ? { ...input } : buildExperience(input);
      return persistExperience(exp);
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  }

  /**
   * 人工收藏一条经验（手动结构化保存，human=1，AI 以后不覆盖）。
   * 不复制聊天原文：入参必须是用户确认过的结构化字段；同业务线同标题重复提交返回已有卡，不生成新文件。
   */
  function saveManualExperience(input = {}) {
    const moduleId = String(input.module || '');
    if (!moduleId) return { ok: false, error: '必须指定业务线' };
    const title = clipText(String(input.title || '').trim(), 100);
    const symptom = String(input.symptom || '').trim();
    const steps = String(input.steps || '').trim();
    if (!title) return { ok: false, error: '标题不能为空' };
    if (!symptom) return { ok: false, error: '适用场景不能为空' };
    if (!steps) return { ok: false, error: '处理步骤不能为空' };
    const verified = input.verified === true;
    const solution = steps + '\n\n验证：' + (verified ? '已验证（' + String(input.verifyNote || '人工确认结果有效').trim() + '）' : '未验证');
    // 幂等：同业务线同归一化标题的人工卡直接复用。
    // 优先查索引；索引不可用（Node 自带 sqlite 无 FTS5 等降级场景）时扫文件兜底。
    try {
      const handle = db();
      if (handle) {
        const rows = handle.prepare('SELECT id, title, path FROM experiences WHERE module=? AND human=1').all(moduleId);
        const same = rows.find((row) => isSameTodoTitle(row.title || '', title));
        if (same) return { ok: true, id: same.id, path: same.path, existing: true };
      } else {
        const dir = path.join(rootDir(), safeSegment(moduleId, DEFAULT_MODULE));
        const files = [];
        walkMarkdown(dir, files);
        for (const abs of files) {
          let exp = null;
          try { exp = parseExperienceMarkdown(fs.readFileSync(abs, 'utf8'), toPosix(path.relative(rootDir(), abs)), 0); } catch { continue; }
          if (exp && exp.source === 'manual' && isSameTodoTitle(exp.title || '', title)) {
            return { ok: true, id: exp.id, path: exp.path, existing: true };
          }
        }
      }
    } catch {
      /* 查重失败照常新建 */
    }
    const exp = {
      id: 'exp_' + crypto.randomBytes(6).toString('hex'),
      module: moduleId,
      biz: '', bizLabel: '', category: 'other', categoryLabel: CATEGORY_LABELS.other,
      scene: '', urgency: '',
      title,
      symptom,
      root_cause: String(input.rootCause || '').trim(),
      solution,
      commands: [], files: [],
      tags: extractKeywords({ title, symptom, solution: steps, module: moduleId, categoryLabel: '' }).slice(0, 12),
      todo_id: '', action_id: '', session_id: '',
      source: 'manual', human: 1, recur_count: 1, outcome: 'sent', verified: verified ? 1 : 0,
      elapsed_ms: 0, turns: 0, stale: 0,
      created_at: Date.now(), updated_at: Date.now(),
      date: dayOf(Date.now()),
    };
    exp.path = [moduleId, exp.category, exp.date, exp.id + '.md'].join('/');
    try {
      return Object.assign({ ok: true }, persistExperience(exp));
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  }

  /**
   * 递归合并已有经验：更新解法、recur_count+1、md 末尾追加「## 复发 #N（标签）」段。
   * addExperience / addBridgeExperience 共用；已人工改过（human）的解法不被覆盖。
   * @param {string} [label] 复发段括号里的来源标签（默认当天日期；飞书对话传「飞书对话」）
   */
  function mergeRecurrence(existing, exp, label) {
    exp.id = existing.id;
    exp.path = existing.path;
    exp.created_at = Number(existing.created_at) || exp.created_at;
    exp.updated_at = Date.now();
    exp.recur_count = (Number(existing.recur_count) || 1) + 1;
    exp.human = Number(existing.human) || 0;
    exp.stale = Number(existing.stale) || 0;
    // 复发时保留原经验的来源标记：闭环经验被飞书对话撞上仍是「闭环」沉淀的那一条。
    exp.source = String(existing.source || exp.source || 'loop');
    if (exp.human) exp.solution = existing.solution || exp.solution; // 人工改过：AI 不覆盖
    const abs = absPathOf(existing.path);
    let content = '';
    try { content = fs.readFileSync(abs, 'utf8'); } catch { content = renderExperience(exp); }
    const tag = String(label || '').trim() || dayOf(exp.updated_at);
    content = content.replace(/\s+$/, '') + '\n\n## 复发 #' + exp.recur_count + '（' + tag + '）\n\n' +
      (exp.solution ? '解法更新：\n\n' + exp.solution : '（本次未记录解法）') + '\n';
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = abs + '.tmp';
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, abs);
    try {
      const stat = fs.statSync(abs);
      exp.mtime = stat.mtimeMs;
      exp.size = stat.size;
    } catch {
      exp.mtime = Date.now();
      exp.size = 0;
    }
    return exp;
  }

  /** 落盘 + 建索引（addExperience 的公共后半段）。 */
  function persistExperience(exp) {
    exp.recur_count = Number(exp.recur_count) || 1;
    exp.human = Number(exp.human) ? 1 : 0;
    exp.stale = Number(exp.stale) ? 1 : 0;
    exp.source = String(exp.source || 'loop');
    const handle = db();
    let existing = null;
    if (handle && exp.todo_id && exp.action_id) {
      try {
        existing = handle.prepare(
          'SELECT * FROM experiences WHERE todo_id=? AND action_id=? ORDER BY updated_at DESC LIMIT 1',
        ).get(String(exp.todo_id), String(exp.action_id)) || null;
      } catch {
        existing = null;
      }
    }
    if (existing) {
      mergeRecurrence(existing, exp);
    } else {
      const written = writeExperienceFile(exp);
      exp.mtime = written.mtime;
      exp.size = written.size;
    }
    const indexed = indexExperience(handle, exp);
    return { ok: true, id: exp.id, path: exp.path, recur_count: exp.recur_count, indexed, experience: toSearchResult(exp) };
  }

  /**
   * 飞书 bot 回答沉淀（dsh-feishu 注入的 recorder 调这里）：
   * - 模块：显式 module > moduleOfChat(chatId, chatName)（general 也照存 general 库）；
   * - 分类：规则分类 categorise(question)（feishu.js 的规则表，轻量、不调 AI）；
   * - 幂等：同 sessionId + 同一/相似问题重复入参直接跳过；同模块 + 标题相似视为复发，
   *   更新原经验解法、recur_count+1、追加「## 复发 #N（飞书对话）」；
   * - 任何异常都回 { ok:false }，绝不抛（对话侧只记 warn）。
   *
   * @param {object} input { chatId, chatName, sessionKey, sessionId, question, answer, module?, preset? }
   */
  function addBridgeExperience(input = {}) {
    try {
      const rawQuestion = String(input.question || '').trim();
      const question = sanitizeExperienceQuestion(rawQuestion);
      const answer = String(input.answer || '').trim();
      if (!question || !answer) {
        // 原始问题非空但被清洗成空：系统注入内容，静默不落盘
        if (rawQuestion && !question) return { ok: false, error: '系统注入内容不记经验' };
        return { ok: false, error: '缺少提问或回答' };
      }
      const chatId = String(input.chatId || '');
      const sessionId = String(input.sessionId || '');
      // 模块解析失败静默回退 general，不影响沉淀
      const moduleId = resolveExperienceModule({
        module: input.module,
        chatId,
        chatName: input.chatName,
      }, modules) || DEFAULT_MODULE;
      let category = DEFAULT_CATEGORY;
      try {
        const hit = categorise(question);
        if (hit && CATEGORY_KEYS.includes(String(hit.key))) category = String(hit.key);
      } catch {
        category = DEFAULT_CATEGORY;
      }
      const title = clipText(String(question).split(/\r?\n/)[0] || '', 60) || '飞书对话经验';
      const solution = clipText(answer, 4000);
      const categoryLabel = CATEGORY_LABELS[category] || CATEGORY_LABELS.other;
      const tags = extractKeywords({ title, symptom: question, solution, module: moduleId, categoryLabel });
      const now = Date.now();
      const handle = db();

      // 幂等：同 sessionId + question 只记一次（重复定稿/重放不重复污染）。
      // 复发只覆盖 md 不改 session_id，所以这里按「同 sessionId + 问题相同/标题相似」宽松命中即可。
      if (handle && sessionId) {
        try {
          const seen = handle.prepare(
            'SELECT id, title, symptom FROM experiences WHERE session_id=? ORDER BY created_at DESC LIMIT 20',
          ).all(sessionId);
          for (const row of seen) {
            let same = String(row.symptom || '') === question || String(row.title || '') === title;
            if (!same) {
              try {
                same = isSameTodoTitle(row.title || '', title);
              } catch {
                same = String(row.title || '').includes(title) || title.includes(String(row.title || ''));
              }
            }
            if (same) return { ok: true, skipped: true, id: row.id, reason: 'duplicate' };
          }
        } catch {
          /* 查询失败按未命中处理，继续走写入 */
        }
      }

      // 复发：同模块 + 标题相似 → 更新原经验（不新增文件）
      let recurrence = null;
      if (handle) {
        try {
          const candidates = handle.prepare(
            'SELECT * FROM experiences WHERE module=? AND stale=0 ORDER BY updated_at DESC LIMIT 200',
          ).all(moduleId);
          for (const row of candidates) {
            let same = false;
            try {
              same = isSameTodoTitle(row.title || '', title);
            } catch {
              same = String(row.title || '').includes(title) || title.includes(String(row.title || ''));
            }
            if (same) { recurrence = row; break; }
          }
        } catch {
          recurrence = null;
        }
      }

      const exp = {
        id: 'exp_' + crypto.randomBytes(6).toString('hex'),
        module: moduleId,
        biz: '',
        bizLabel: String(input.preset || ''),
        category,
        categoryLabel,
        scene: '',
        urgency: '',
        title,
        symptom: question,
        root_cause: '',
        solution,
        commands: extractCommands(solution),
        files: [],
        tags,
        todo_id: '',
        action_id: '',
        session_id: sessionId,
        path: '',
        human: 0,
        recur_count: 1,
        outcome: 'sent',
        elapsed_ms: 0,
        turns: 0,
        created_at: now,
        updated_at: now,
        date: dayOf(now),
        source: 'feishu-bridge',
      };
      exp.path = [moduleId, category, exp.date, exp.id + '.md'].join('/');

      if (recurrence) {
        mergeRecurrence(recurrence, exp, '飞书对话');
        exp.id = recurrence.id;
        exp.path = recurrence.path;
        exp.recur_count = (Number(recurrence.recur_count) || 1) + 1;
        const indexed = indexExperience(handle, exp);
        return { ok: true, id: exp.id, path: exp.path, recur_count: exp.recur_count, indexed, recurrence: true, experience: toSearchResult(exp) };
      }

      const written = writeExperienceFile(exp);
      exp.mtime = written.mtime;
      exp.size = written.size;
      const indexed = indexExperience(handle, exp);
      return { ok: true, id: exp.id, path: exp.path, recur_count: exp.recur_count, indexed, experience: toSearchResult(exp) };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  }

  function searchExperiences(input = {}) {
    const q = String(input.q || input.text || '').trim();
    const handle = db();
    if (!handle) return [];
    // 没有查询词时只按模块/分类浏览（供 resolver 按 module 拿最近 3 条兜底）
    if (!q) {
      if (!input.module && !input.category) return [];
      return browseExperiences(handle, input);
    }
    const limit = Math.min(Math.max(Number(input.limit) || 5, 1), 50);
    const where = [];
    const params = [];
    if (input.filterModule !== false && input.module) {
      where.push('e.module=?');
      params.push(String(input.module));
    }
    if (input.filterCategory !== false && input.category) {
      where.push('e.category=?');
      params.push(String(input.category));
    }
    const whereSql = where.length ? ' AND ' + where.join(' AND ') : '';
    const terms = searchTerms(q);
    const rows = [];
    const match = buildFtsMatch(terms);
    if (match) {
      try {
        rows.push(...handle.prepare(
          'SELECT e.*, bm25(experiences_fts) AS rank FROM experiences_fts ' +
          'JOIN experiences e ON e.rowid = experiences_fts.rowid ' +
          'WHERE experiences_fts MATCH ? AND e.stale=0' + whereSql + ' LIMIT 60',
        ).all(match, ...params));
      } catch {
        /* FTS 语法/分词异常 → LIKE 兜底 */
      }
    }
    if (!rows.length) rows.push(...likeQuery(handle, terms, whereSql, params, 60));

    const byId = new Map();
    for (const row of rows) if (!byId.has(row.id)) byId.set(row.id, row);
    // 当页只看最近 60 条候选：过期经验不参与加权（否则老库会被「近 90 天」挤满）
    const now = Date.now();
    const scored = [...byId.values()]
      .filter((row) => !input.excludeId || row.id !== input.excludeId)
      .map((row) => {
        let boost = 0;
        if (input.module && row.module === input.module) boost += 2;
        if (input.category && row.category === input.category) boost += 1;
        if (row.outcome === 'sent') boost += 1;
        if (now - (Number(row.created_at) || 0) <= 90 * DAY_MS) boost += 1;
        return { row, boost };
      });
    scored.sort((a, b) =>
      b.boost - a.boost ||
      (Number(a.row.rank) || 0) - (Number(b.row.rank) || 0) ||
      (Number(b.row.created_at) || 0) - (Number(a.row.created_at) || 0));
    return scored.slice(0, limit).map((item) => toSearchResult(item.row));
  }

  /** 无查询词的兜底：按模块/分类取最近经验（同模块 +2、同分类 +1 的加权自然排序）。 */
  function browseExperiences(handle, input) {
    if (!handle) return [];
    const limit = Math.min(Math.max(Number(input.limit) || 5, 1), 50);
    const where = ['stale=0'];
    const params = [];
    if (input.filterModule !== false && input.module) {
      where.push('module=?');
      params.push(String(input.module));
    }
    if (input.filterCategory !== false && input.category) {
      where.push('category=?');
      params.push(String(input.category));
    }
    try {
      const rows = handle.prepare(
        'SELECT *, 0 AS rank FROM experiences WHERE ' + where.join(' AND ') +
        ' ORDER BY updated_at DESC LIMIT ?',
      ).all(...params, limit);
      return rows.filter((row) => !input.excludeId || row.id !== input.excludeId).map(toSearchResult);
    } catch {
      return [];
    }
  }

  /**
   * 供 UI / dsh-feishu resolver：用一段文本按 module 加权找相似经验。
   * 进化门槛：有查询词但无真实命中时返回空（不拿「最近几条」凑数注入 prompt）；
   * 命中的经验记一次召回（recall_count / last_recalled_at），供衰减与度量。
   */
  function relatedExperiences(input = {}) {
    const text = String(input.text || input.q || '').trim();
    const moduleId = String(input.module || '');
    const limit = Math.min(Math.max(Number(input.limit) || 3, 1), 10);
    const excludeId = String(input.excludeId || '');
    if (!text) {
      return moduleId || input.category
        ? browseExperiences(db(), { module: moduleId, category: String(input.category || ''), limit, excludeId })
        : [];
    }
    const keywords = extractKeywords({
      title: text.slice(0, 300),
      symptom: '',
      solution: '',
      module: safeSegment(moduleId, DEFAULT_MODULE),
      categoryLabel: '',
    });
    const terms = [...keywords, ...searchTerms(text).slice(0, 4)];
    const q = [...new Set(terms)].join(' ');
    if (!q) return [];
    const hits = searchExperiences({
      q,
      module: moduleId,
      category: String(input.category || ''),
      limit,
      filterModule: input.strictModule === true,
      excludeId,
    });
    if (hits.length) {
      if (input.record !== false) recordRecall(hits.map((row) => row.id));
      return hits;
    }
    return [];
  }

  /** 记一次召回：累加 recall_count、刷新 last_recalled_at（失败静默）。 */
  function recordRecall(ids) {
    const handle = db();
    if (!handle || !Array.isArray(ids) || !ids.length) return;
    try {
      const stmt = handle.prepare('UPDATE experiences SET recall_count=recall_count+1, last_recalled_at=? WHERE id=?');
      const now = Date.now();
      for (const id of ids) stmt.run(now, String(id));
    } catch {
      /* 召回计数失败不影响召回结果 */
    }
  }

  /** 反馈：vote=1 有用 / -1 没用 / 0 清除。没用自动 stale（可恢复），有用解除 stale 并加权。 */
  function feedbackExperience(id, vote) {
    const handle = db();
    if (!handle) return { ok: false, error: '索引不可用（仅文件模式）' };
    const v = Number(vote) > 0 ? 1 : Number(vote) < 0 ? -1 : 0;
    try {
      const row = handle.prepare('SELECT id, path, stale, human FROM experiences WHERE id=?').get(String(id || ''));
      if (!row) return { ok: false, error: '经验不存在' };
      const stale = v < 0 ? 1 : v > 0 ? 0 : Number(row.stale) || 0;
      handle.prepare('UPDATE experiences SET feedback=?, stale=?, updated_at=? WHERE id=?').run(v, stale, Date.now(), String(id));
      // 同步回写文件 front-matter，重建索引不丢反馈
      try {
        const abs = absPathOf(row.path);
        let content = fs.readFileSync(abs, 'utf8');
        content = setFrontMatterField(content, 'feedback', String(v));
        content = setFrontMatterField(content, 'stale', String(stale));
        fs.writeFileSync(abs, content, 'utf8');
      } catch {
        /* 文件回写失败不影响库内反馈 */
      }
      return { ok: true, id: String(id), feedback: v, stale };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  }

  /** 替换/插入 front-matter 里的一个标量字段（保留其余内容）。 */
  function setFrontMatterField(content, key, value) {
    const re = new RegExp('^(' + key + ':).*$', 'm');
    if (re.test(content)) return content.replace(re, '$1 ' + value);
    return content.replace(/^---\r?\n/, '---\n' + key + ': ' + value + '\n');
  }

  function listExperiences(input = {}) {
    const handle = db();
    const pageSize = Math.min(Math.max(Number(input.pageSize) || 30, 1), 100);
    if (!handle) return { ok: true, rows: [], total: 0, page: 0, pageSize, pages: 0, db: false };
    const where = [];
    const params = [];
    const moduleId = String(input.module || '').trim();
    const category = String(input.category || '').trim();
    const date = String(input.date || '').trim();
    const q = String(input.q || '').trim();
    if (moduleId) {
      where.push('path LIKE ?');
      params.push(safeSegment(moduleId, DEFAULT_MODULE) + '/%');
    }
    if (category) {
      where.push('path LIKE ?');
      params.push('%/' + safeSegment(category, DEFAULT_CATEGORY) + '/%');
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      where.push('path LIKE ?');
      params.push('%/' + date + '/%');
    }
    if (q) {
      where.push('(title LIKE ? OR symptom LIKE ? OR solution LIKE ? OR tags LIKE ?)');
      const like = '%' + q + '%';
      params.push(like, like, like, like);
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    try {
      const total = Number(handle.prepare('SELECT COUNT(*) AS n FROM experiences' + whereSql).get(...params).n) || 0;
      const pages = Math.max(1, Math.ceil(total / pageSize));
      let page = Math.min(Math.max(Number(input.page) || 0, 0), pages - 1);
      const rows = handle.prepare(
        'SELECT * FROM experiences' + whereSql + ' ORDER BY created_at DESC LIMIT ? OFFSET ?',
      ).all(...params, pageSize, page * pageSize).map(toListRow);
      return { ok: true, rows, total, page, pageSize, pages };
    } catch (error) {
      return { ok: false, rows: [], total: 0, page: 0, pageSize, pages: 0, error: String((error && error.message) || error) };
    }
  }

  function markStale(id, stale) {
    const handle = db();
    if (!handle) return { ok: false, error: '索引不可用（仅文件模式）' };
    try {
      const result = handle.prepare('UPDATE experiences SET stale=?, updated_at=? WHERE id=?')
        .run(stale ? 1 : 0, Date.now(), String(id || ''));
      if (!result.changes) return { ok: false, error: '经验不存在' };
      return { ok: true, id: String(id), stale: stale ? 1 : 0 };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  }

  function findFileById(id) {
    const name = String(id || '') + '.md';
    if (!FILE_RE.test(name)) return null;
    const root = rootDir();
    if (!fs.existsSync(root)) return null;
    const stack = [root];
    while (stack.length) {
      const dir = stack.pop();
      let entries = [];
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile() && entry.name === name) return full;
      }
    }
    return null;
  }

  /** 读一条经验的 md 全文（索引里查 path；索引缺失时扫目录兜底）。 */
  function readExperience(id) {
    const handle = db();
    let row = null;
    if (handle) {
      try { row = handle.prepare('SELECT * FROM experiences WHERE id=?').get(String(id || '')) || null; } catch { row = null; }
    }
    let abs = '';
    if (row && row.path) {
      abs = absPathOf(row.path);
    } else {
      const found = findFileById(id);
      if (!found) return { ok: false, error: '经验不存在' };
      abs = found;
      try {
        const stat = fs.statSync(abs);
        row = parseExperienceMarkdown(fs.readFileSync(abs, 'utf8'), toPosix(path.relative(rootDir(), abs)), stat.mtimeMs);
      } catch {
        return { ok: false, error: '经验文件读不出来' };
      }
    }
    let content = '';
    try { content = fs.readFileSync(abs, 'utf8'); } catch { return { ok: false, error: '经验文件读不出来', row: toListRow(row) }; }
    return {
      ok: true,
      row: toListRow(row),
      content,
      path: row.path,
      absolutePath: abs,
      folder: path.dirname(abs),
    };
  }

  /** 删除一条经验：文件 + 索引一起删（文件不在也清索引）。 */
  function deleteExperience(id) {
    const handle = db();
    let row = null;
    if (handle) {
      try { row = handle.prepare('SELECT * FROM experiences WHERE id=?').get(String(id || '')) || null; } catch { row = null; }
    }
    const abs = row && row.path ? absPathOf(row.path) : findFileById(id);
    if (abs) {
      if (!insideRoot(rootDir(), abs)) return { ok: false, error: '经验文件不在经验库目录内，拒绝删除' };
      try { fs.rmSync(abs); } catch { /* 文件已经不在了 */ }
    }
    const indexed = handle ? deleteExperienceRow(handle, String(id || '')) : false;
    if (!abs && !indexed) return { ok: false, error: '经验不存在' };
    return { ok: true, id: String(id || ''), deleted: !!abs, indexed };
  }

  /** 一次性清理系统注入脏经验（标题命中系统前缀）；幂等，返回删除条数。 */
  function cleanupJunkExperiences() {
    const handle = db();
    if (!handle) return { ok: true, removed: 0 };
    let removed = 0;
    try {
      const rows = handle.prepare('SELECT id, title FROM experiences').all();
      for (const row of rows) {
        if (!JUNK_QUESTION_RE.test(String(row.title || '').trim())) continue;
        try { deleteExperience(row.id); removed += 1; } catch { /* 单条失败继续 */ }
      }
    } catch { /* 索引不可用 */ }
    return { ok: true, removed };
  }

  function walkMarkdown(dir, out) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkMarkdown(full, out);
      else if (entry.isFile() && FILE_RE.test(entry.name)) out.push(full);
    }
  }

  /**
   * 扫经验库重建索引：按文件 mtime 增量（没变的跳过），已删除文件的索引顺手清掉。
   * 启动时异步跑一次，失败静默。
   */
  function reindexAll(input = {}) {
    const root = rootDir();
    const handle = db();
    const files = [];
    if (fs.existsSync(root)) walkMarkdown(root, files); // 目录不存在就当作空库，别替用户建
    if (!handle) return { ok: true, files: files.length, indexed: 0, skipped: 0, pruned: 0, db: false };
    let indexed = 0;
    let skipped = 0;
    let pruned = 0;
    for (const abs of files) {
      let stat;
      try { stat = fs.statSync(abs); } catch { continue; }
      const relPath = toPosix(path.relative(root, abs));
      let existing = null;
      try {
        existing = handle.prepare('SELECT * FROM experiences WHERE path=? OR id=? LIMIT 1')
          .get(relPath, path.basename(abs, '.md')) || null;
      } catch {
        existing = null;
      }
      // 增量：同路径且 mtime+size 都没变 → 跳过（只比 mtime 在粗粒度文件系统上会漏改）
      if (!input.force && existing && existing.path === relPath &&
        Math.round(Number(existing.mtime || 0)) === Math.round(stat.mtimeMs) &&
        Number(existing.size || 0) === Number(stat.size)) {
        skipped += 1;
        continue;
      }
      let content = '';
      try { content = fs.readFileSync(abs, 'utf8'); } catch { continue; }
      const exp = parseExperienceMarkdown(content, relPath, stat.mtimeMs);
      if (existing) {
        exp.id = existing.id || exp.id;
        // 文件里有标记就以文件为准（重建不丢人工/过时/验证/反馈），老文件没标记才沿用库里的值
        if (!/^human:/m.test(content)) exp.human = Number(existing.human) || 0;
        if (!/^stale:/m.test(content)) exp.stale = Number(existing.stale) || 0;
        if (!/^verified:/m.test(content)) exp.verified = Number(existing.verified) || 0;
        if (!/^feedback:/m.test(content)) exp.feedback = Number(existing.feedback) || 0;
        exp.recall_count = Number(existing.recall_count) || 0;
        exp.last_recalled_at = Number(existing.last_recalled_at) || 0;
        if (Number(existing.human)) exp.root_cause = existing.root_cause || exp.root_cause;
        if (existing.todo_id) exp.todo_id = existing.todo_id;
        if (existing.action_id) exp.action_id = existing.action_id;
        if (existing.session_id) exp.session_id = existing.session_id;
        if (existing.biz) { exp.biz = existing.biz; exp.bizLabel = existing.bizLabel || existing.biz; }
      }
      exp.path = relPath;
      exp.mtime = stat.mtimeMs;
      exp.size = stat.size;
      if (indexExperience(handle, exp)) indexed += 1;
    }
    // 清理文件已不存在的索引（换根目录后旧路径会整体命中这里）
    try {
      const rows = handle.prepare('SELECT id, path, rowid AS rid FROM experiences').all();
      for (const row of rows) {
        const abs = path.join(root, ...String(row.path || '').split('/'));
        if (fs.existsSync(abs)) continue;
        handle.prepare('DELETE FROM experiences_fts WHERE rowid=?').run(row.rid);
        handle.prepare('DELETE FROM experiences WHERE id=?').run(row.id);
        pruned += 1;
      }
    } catch {
      /* 清理失败不影响本次重建结果 */
    }
    return { ok: true, files: files.length, indexed, skipped, pruned };
  }

  return {
    buildExperience,
    saveManualExperience,
    extractCommands,
    extractKeywords,
    configFile,
    readConfig,
    writeConfig,
    rootDir,
    addExperience,
    addBridgeExperience,
    searchExperiences,
    relatedExperiences,
    listExperiences,
    markStale,
    feedbackExperience,
    readExperience,
    deleteExperience,
    cleanupJunkExperiences,
    reindexAll,
  };
}

export const experienceStore = createExperienceStore();

export const readExpConfig = () => experienceStore.readConfig();
export const writeExpConfig = (input) => experienceStore.writeConfig(input);
export const addExperience = (input) => experienceStore.addExperience(input);
export const saveManualExperience = (input) => experienceStore.saveManualExperience(input);
export const addBridgeExperience = (input) => experienceStore.addBridgeExperience(input);
export const searchExperiences = (input) => experienceStore.searchExperiences(input);
export const relatedExperiences = (input) => experienceStore.relatedExperiences(input);
export const listExperiences = (input) => experienceStore.listExperiences(input);
export const markStale = (id, stale) => experienceStore.markStale(id, stale);
export const feedbackExperience = (id, vote) => experienceStore.feedbackExperience(id, vote);
export const readExperience = (id) => experienceStore.readExperience(id);
export const deleteExperience = (id) => experienceStore.deleteExperience(id);
export const cleanupJunkExperiences = () => experienceStore.cleanupJunkExperiences();
export const reindexAll = (input) => experienceStore.reindexAll(input);

