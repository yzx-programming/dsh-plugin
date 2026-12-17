import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { allMessages, assistantConfig, bizOfChat, bizRules, enrichedMessagesByIds, feishuState, markFeishuSeen, patchFeishuMessage } from './feishu.js';
import { getTask, hostContext, runAgentTask, runAnalysisOnce } from './agent-bridge.js';
import { readTodos, saveNote, saveTodos } from './store.js';
import { analystRouting, ANALYST_PRESET_ID, SESSION_SYSTEM_PROMPT } from './analyst.js';
import { getTriageCache, setTriageCache, getSessionCache, setSessionCache } from './db.js';
import { moduleStore } from './modules.js';
import { relatedExperiences } from './experience.js';
import { loopStore } from './action-loop.js';
import { localYmd } from './dates.js';

/**
 * AI 分诊：摘要 / 分类 / 紧急度 / 回复草稿 / 待办候选。
 *
 * 设计原则（对齐设计稿）：
 * - 只产建议，不静默改数据；写库动作一律由 /feishu/* 的 confirm 接口触发。
 * - 结果都带 `ai: true` 标记，前端必须显式标注「AI 生成」。
 * - 待办候选单独一个队列，用户点「加入待办」才进 todos.json。
 */

const ROOT = path.join(os.homedir(), '.dsh', 'ai-workbench');
const FILES = {
  triage: path.join(ROOT, 'feishu-triage.json'),
  rules: path.join(ROOT, 'feishu-rules.json'),
};
const MAX_TRIAGE = 800;
const TURN_TIMEOUT_MS = 240000;

// 处理闭环钩子：api.js 注册「新待办 → 通知群卡片」，triage 不直接 import api，用回调注入避免循环依赖。
let todoHook = null;
export function setTodoHook(fn) {
  todoHook = typeof fn === 'function' ? fn : null;
}
// 「完成即闭环」钩子：待办被标完成时，若挂着带答复的待验收动作，交 api.js 异步发回原会话。
let todoDoneHook = null;
export function setTodoDoneHook(fn) {
  todoDoneHook = typeof fn === 'function' ? fn : null;
}

const CATEGORY_KEYS = ['bug', 'ask', 'need', 'notice', 'other'];
const CATEGORY_LABELS = { bug: '报错故障', ask: '提问求助', need: '需求排期', notice: '通知同步', other: '其他' };
// 轻量规则分类（CATEGORY_RULES + categorise）在 feishu.js 里；这里转出，
// 让经验沉淀等模块只依赖 triage 这一层，不用直接 import 庞大的 feishu.js。
export { CATEGORY_RULES, categorise } from './feishu.js';
const SCENES = ['事务', '娱乐', '闲聊', '通知', '其他'];

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------ 规则存储 */

export function readRules() {
  const saved = readJson(FILES.rules, { rules: [] });
  return Array.isArray(saved?.rules) ? saved.rules : [];
}

export function addRule(input) {
  const body = input || {};
  const kind = body.kind === 'todo-ignore' ? 'todo-ignore' : 'category';
  const match = String(body.match || '').trim().slice(0, 80);
  if (!match) return { ok: false, error: '规则内容不能为空' };
  const rules = readRules();
  if (rules.some((rule) => rule.kind === kind && rule.match === match)) return { ok: true, rules };
  rules.push({
    id: `rule_${crypto.randomUUID().slice(0, 8)}`,
    kind,
    match,
    value: kind === 'category' ? (CATEGORY_KEYS.includes(body.value) ? body.value : 'other') : '',
    createdAt: Date.now(),
  });
  writeJson(FILES.rules, { rules: rules.slice(-200) });
  return { ok: true, rules };
}

export function removeRule(id) {
  const rules = readRules().filter((rule) => rule.id !== id);
  writeJson(FILES.rules, { rules });
  return { ok: true, rules };
}

/** 规则命中：文本里含 match 就把这条消息归到那个分类（优先于模型判断）。 */
function ruleCategory(text) {
  const value = String(text || '');
  for (const rule of readRules()) {
    if (rule.kind !== 'category') continue;
    if (rule.match && value.includes(rule.match)) return rule.value;
  }
  return '';
}

/* ------------------------------------------------------------ 纠错反馈 */

function readCorrections() {
  const saved = readTriage();
  return Array.isArray(saved.corrections) ? saved.corrections : [];
}

/** 用户手动纠正过的例子，注入提示词让模型类比、别重复犯错。 */
function correctionLines() {
  const list = readCorrections().slice(-6);
  if (!list.length) return [];
  const rows = list.map((c) =>
    c.cat
      ? `  - “${c.snippet || ''}” 被我纠正为 ${CATEGORY_LABELS[c.cat] || c.cat}，同类消息照此判断。`
      : `  - 待办“${c.title || c.snippet || ''}” 被我删掉（不需要），同类消息不要再建待办。`
  );
  return ['我以前纠正过的例子（类比判断，别重复犯错）：', ...rows, ''];
}

/** 记一次纠正：改分类，或删掉自动建的待办。 */
export function correctTriage(input) {
  const body = input || {};
  const id = String(body.messageId || '');
  if (!id) return { ok: false, error: '缺少消息 id' };
  const wantsCat = CATEGORY_KEYS.includes(String(body.category || ''));
  const wantsDrop = !!body.dropTodo;
  if (!wantsCat && !wantsDrop) return { ok: false, error: '没有纠正内容' };
  const row = findMessageAny(id);
  const data = readTriageFresh();
  const list = Array.isArray(data.corrections) ? data.corrections : [];
  const item = {
    id: `cx_${crypto.randomUUID().slice(0, 8)}`,
    messageId: id,
    snippet: String(row ? row.text : '').replace(/\s+/g, ' ').slice(0, 60),
    chatName: row ? String(row.chatName || '') : '',
    at: Date.now(),
  };
  if (wantsCat) {
    item.cat = String(body.category);
    const cached = data.byMessage[id];
    if (cached && typeof cached === 'object') {
      cached.category = item.cat;
      cached.categoryLabel = CATEGORY_LABELS[item.cat] || '其他';
      cached.ruledBy = 'user';
    }
    patchFeishuMessage(id, { category: item.cat, aiCategory: false, userCategory: true });
  }
  if (wantsDrop) {
    item.dropTodo = true;
    item.title = String(body.todoTitle || '').slice(0, 80);
  }
  list.push(item);
  data.corrections = list.slice(-200);
  writeTriage(data);
  return { ok: true, correction: item };
}

/* ------------------------------------------------------------ 分诊缓存 */

export function dropTriageCache(ids) {
  const list = Array.isArray(ids) ? ids : [];
  if (!list.length) return 0;
  const data = readTriageFresh();
  let n = 0;
  for (const id of list) {
    if (data.byMessage && data.byMessage[id]) {
      delete data.byMessage[id];
      n += 1;
    }
  }
  if (Array.isArray(data.queue)) data.queue = data.queue.filter((q) => !(q && list.includes(q.id)));
  writeTriage(data);
  return n;
}

// feishu-triage.json 的读缓存（mtimeMs + size）。状态接口/列表每次请求都要
// 按 messageId 查摘要，121KB 反复 JSON.parse 没必要；写盘后由 writeTriage 刷新。
let triageCache = null;

function statSig(file) {
  try {
    const st = fs.statSync(file);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

function normalizeTriage(saved) {
  const base = saved && typeof saved === 'object' ? saved : {};
  const byMessage = base.byMessage && typeof base.byMessage === 'object' ? base.byMessage : {};
  const queue = Array.isArray(base.queue) ? base.queue : [];
  // 保留 autoSince / autoSkipBefore / autoFail 等流水线字段，避免每次写盘被抹掉
  return { ...base, byMessage, queue };
}

function readTriageCached() {
  const sig = statSig(FILES.triage);
  if (!sig) {
    triageCache = null;
    return normalizeTriage(null);
  }
  if (triageCache && triageCache.mtimeMs === sig.mtimeMs && triageCache.size === sig.size) {
    return triageCache.data;
  }
  const saved = readJson(FILES.triage, null);
  // 解析失败（半截文件/读不到）时沿用旧缓存，别把空对象当真相写回去
  if (!saved) return triageCache ? triageCache.data : normalizeTriage(null);
  const data = normalizeTriage(saved);
  triageCache = { mtimeMs: sig.mtimeMs, size: sig.size, data };
  return data;
}

/** 永远从盘重读并刷新缓存：读-改-写、且中间可能跨 await 的路径必须用它。 */
function readTriageFresh() {
  const sig = statSig(FILES.triage);
  const saved = sig ? readJson(FILES.triage, null) : null;
  // 文件在但解析不出来：沿用旧缓存，别拿空对象覆盖磁盘
  if (sig && !saved) return triageCache ? triageCache.data : normalizeTriage(null);
  const data = normalizeTriage(saved);
  triageCache = sig ? { mtimeMs: sig.mtimeMs, size: sig.size, data } : null;
  return data;
}

function writeTriage(data) {
  const entries = Object.entries(data.byMessage || {});
  if (entries.length > MAX_TRIAGE) {
    entries.sort((a, b) => (b[1]?.createdAt || 0) - (a[1]?.createdAt || 0));
    data.byMessage = Object.fromEntries(entries.slice(0, MAX_TRIAGE));
  }
  data.queue = (data.queue || []).slice(-200);
  writeJson(FILES.triage, data);
  const sig = statSig(FILES.triage);
  triageCache = sig ? { mtimeMs: sig.mtimeMs, size: sig.size, data: normalizeTriage(data) } : null;
}

/** 分诊结论全量（只读，带 mtime 缓存）：经验沉淀等外部模块用。 */
export function readTriage() {
  return readTriageCached();
}

export function listTriage() {
  const data = readTriageCached();
  return { ok: true, byMessage: data.byMessage, queue: data.queue };
}

export function clearTriage(id) {
  const data = readTriageFresh();
  if (id) delete data.byMessage[id];
  else data.byMessage = {};
  writeTriage(data);
  return { ok: true };
}

/** todo 字段可能是对象（候选待办）或字符串，统一取一行人类可读标题。 */
function todoTitleOf(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object') return String(value.title || value.text || value.todo || '').trim();
  return '';
}

/** 列表用的精简摘要：messageId -> { s 摘要, u 紧急度, c 分类, t 待办 }，取最近 800 条。 */
export function triageSummaryMap() {
  const data = readTriage();
  const keys = Object.keys(data.byMessage || {});
  const out = {};
  for (const key of keys.slice(-800)) {
    const row = data.byMessage[key] || {};
    out[key] = {
      s: String(row.summary || ''),
      u: String(row.urg || row.urgency || ''),
      c: String(row.cat || row.category || ''),
      t: todoTitleOf(row.todo),
      r: String(row.reply || '').slice(0, 400),
      z: String(row.reason || '').slice(0, 120),
      n: String(row.scene || ''),
    };
  }
  return out;
}

/* ------------------------------------------------------------- 模型调用 */

const SCHEMA = [
  '只输出一个 JSON 对象，不要任何解释、不要 markdown 代码块。字段：',
  '{',
  '  "summary": "一句话摘要，<=40字",',
  '  "category": "bug|ask|need|notice|other",',
  '  "urgency": "P0|P1|P2",',
  '  "reason": "为什么这样判断，<=40字",',
  '  "reply": "可直接回给对方的答复正文（只在需要回复时给，否则空串）",',
  '  "todo": { "title": "祈使句待办标题", "priority": "P0|P1|P2", "due": "YYYY-MM-DD 或空串", "type": "修故障|做需求|答问题|协作配合" } 或 null',
  '  "biz": "业务线归属，从下面业务线列表里选一个名字，拿不准就写 通用"',
  '  "scene": "事务|娱乐|闲聊|通知|其他",',
  '}',
  'category 含义：bug=报错故障，ask=提问求助，need=需求排期，notice=通知同步，other=其他。',
  'urgency 含义：P0=线上故障/阻塞他人，P1=今天要做，P2=可以做但不急。',
  'biz 看消息内容判断属于哪条业务线（私聊也可能是某业务线的问题，不要只看会话名）；列表之外但很明确的新业务线可以直接写名字。',
  'scene 看消息性质：事务=工作/业务上要处理的事，娱乐=玩笑/段子/游戏/影视等轻松内容，闲聊=寒暄/日常聊天，通知=告知同步无需行动，其他=拿不准。结合上下文判断，私聊也可能是事务。',
  '只有当消息里确实有需要"我"去做的事（被请求、被分派、承诺、待修复问题时）才给 todo，寒暄和通知给 null。',
].join('\n');

function contextLines(row) {
  try {
    const mine = Number(row.time || 0);
    const all = (allMessages() || []).filter((m) => m.chatId === row.chatId && m.id !== row.id);
    all.sort((a, b) => Number(a.time || 0) - Number(b.time || 0));
    const byId = {};
    all.forEach((m) => {
      byId[m.id] = m;
    });
    const quoted = row.parentId && byId[row.parentId] ? [byId[row.parentId]] : [];
    const thread = row.rootId ? all.filter((m) => m.rootId === row.rootId && m.id !== row.parentId).slice(0, 3) : [];
    const WINDOW_MS = 72 * 3600 * 1000; // 近 3 天：实测会话间隔 p90≈2h，3 天足以覆盖一个完整工作话题，再旧多已换话题
    const before = all.filter((m) => Number(m.time || 0) <= mine && m.id !== row.parentId && mine - Number(m.time || 0) <= WINDOW_MS).slice(-40);
    const after = all.filter((m) => Number(m.time || 0) > mine && Number(m.time || 0) - mine <= WINDOW_MS).slice(0, 12);
    const fmt = (m) => {
      const who = m.senderName || (m.senderType === 'app' ? '机器人' : '对方');
      const d = new Date(Number(m.time) || Date.now());
      const hh = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
      const body = String(m.text || '').replace(/\s+/g, ' ').slice(0, 200) || '(图片/文件)';
      return `  ${hh} ${who}: ${body}`;
    };
    const tagLine = (m, prefix) => prefix + fmt(m).trimStart();
    return [
      ...quoted.map((m) => tagLine(m, '  ↪被引用原消息: ')),
      ...thread.map((m) => tagLine(m, '  ↪同话题: ')),
      ...before.map(fmt),
      ...after.map(fmt),
    ].slice(0, 64);
  } catch {
    return [];
  }
}

/* ------------------------------------------------ 历史经验（分诊 prompt 注入） */

// 分诊 prompt 的经验块：top-2，约 300 token（中文按 1.5 字符/token 近似，字符上限 500）。
// 与 dsh-feishu 的注入块同一格式；任何异常静默返回空串，不影响分诊。
const EXPERIENCE_PROMPT_LIMIT = 2;
const EXPERIENCE_PROMPT_BUDGET = 500;
const EXPERIENCE_PROMPT_HEADER = '【历史经验（仅供参考，可能过时；与当前证据冲突时以当前证据为准）】';

/** 分诊文本里的一行：多行字段压平，按字符截断。 */
function expLine(value, limit) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return text.length <= limit ? text : text.slice(0, Math.max(0, limit - 1)) + '…';
}

/**
 * 按分诊文本查相似历史经验并格式化成 prompt 块。
 * 返回 { block, firstId }：block 贴到 SCHEMA 前；firstId 是首条经验 id（无则空串），
 * 落库进 triage 的 knownIssue 字段供前端/闭环引用。
 */
function experiencePromptBlock(text, moduleId) {
  try {
    const probe = String(text || '').trim();
    if (!probe || !moduleId) return { block: '', firstId: '' };
    const rows = relatedExperiences({ text: probe, module: String(moduleId), strictModule: true, limit: EXPERIENCE_PROMPT_LIMIT });
    if (!Array.isArray(rows) || !rows.length) return { block: '', firstId: '' };
    const lines = [];
    let used = EXPERIENCE_PROMPT_HEADER.length;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i] || {};
      const tag = [expLine(row.module, 24), expLine(row.category, 16)].filter(Boolean).join('/');
      const head = (i + 1) + ') ' + (tag ? '[' + tag + '] ' : '') + expLine(row.title || '（无标题）', 60);
      const tail = [
        row.root_cause ? '根因：' + expLine(row.root_cause, 90) : '',
        row.solution ? '解法：' + expLine(row.solution, 120) : '',
      ].filter(Boolean).join('；');
      const line = head + (tail ? ' → ' + tail : '');
      if (used + line.length + 1 > EXPERIENCE_PROMPT_BUDGET) break;
      lines.push(line);
      used += line.length + 1;
    }
    if (!lines.length) return { block: '', firstId: '' };
    return { block: EXPERIENCE_PROMPT_HEADER + '\n' + lines.join('\n'), firstId: String(rows[0].id || '') };
  } catch {
    return { block: '', firstId: '' };
  }
}

function buildPrompt(row, expBlock) {
  const ctx = contextLines(row);
  const lines = [
    '你是飞书消息分诊助手。下面是别人发给我的飞书消息（可能 @ 了我，也可能是私聊），请判断它是什么、急不急、要不要回、有没有要我去做的事。',
    '',
    `会话：${row.chatName || row.chatId}（${row.chatType === 'p2p' ? '私聊' : '群聊'}）`,
    `业务线（按会话名规则推断，仅供参考）：${bizOfChat(row.chatName || '').label}`,
    `业务线列表（biz 字段从这里选）：${bizRules()
      .map((r) => r.label)
      .join(' / ')}`,
    `发信人：${row.senderName || '未知'}`,
    `时间：${new Date(Number(row.time) || Date.now()).toISOString()}`,
    row.mentions && row.mentions.length ? `@了：${row.mentions.map((m) => m.name).filter(Boolean).join('、')}` : '',
    ctx.length ? '同会话上下文（前后几条，帮你理解这条消息的背景，不要把它们当成本次要分析的消息）：' : '',
    ...ctx,
    ctx.length ? '' : '',
    '本次要分析的消息正文：',
    String(row.text || '').slice(0, 4000) || '（空）',
    '',
    expBlock || '',
    ...correctionLines(),
    SCHEMA,
  ];
  return lines.filter(Boolean).join('\n');
}

function parseLooseJson(text) {
  const raw = String(text || '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  const slice = raw.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch {
    // 常见：模型给了 ```json 包一层，或者尾逗号
    try {
      return JSON.parse(slice.replace(/,\s*}/g, '}').replace(/,\s*]/g, ']'));
    } catch {
      return null;
    }
  }
}

function findMessage(id) {
  const state = feishuState();
  return (state.messages || []).find((row) => row.id === id) || null;
}

/** 全量查消息（不截断最近 400 条）：写库路径（commitTodo/triageEvent 等）专用，AI 跑几分钟后源消息仍可命中。 */
function findMessageAny(id) {
  const want = String(id || '');
  if (!want) return null;
  const all = allMessages();
  for (let i = all.length - 1; i >= 0; i -= 1) {
    if (all[i] && all[i].id === want) return all[i];
  }
  return null;
}

function waitTask(taskId, timeoutMs = TURN_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const task = getTask(taskId);
      if (!task) {
        clearInterval(timer);
        reject(new Error('处理任务丢了，重试一次'));
        return;
      }
      if (task.status === 'done') {
        clearInterval(timer);
        resolve(task);
        return;
      }
      if (task.status === 'error') {
        clearInterval(timer);
        reject(new Error(task.error || 'AI 处理失败'));
        return;
      }
      if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`AI 处理超时（${Math.round(timeoutMs / 1000)} 秒没跑完）`));
      }
    }, 700);
  });
}

/**
 * 单次分析调用：analyst/standard 预设且配了模型时走免会话的 ctx.llm（不起会话、不挂预设），
 * 真实自定义预设、宿主无 llm 服务或未配模型时回落完整会话。返回 {text, error}，
 * 各调用点沿用原有错误形状（return / throw / 跳过）。
 */
async function runAnalysis(input) {
  const ctx = hostContext();
  const llm = ctx && (ctx.llm ?? ctx.get?.('llm'));
  const routing = analystRouting(input.preset);
  const preset = String(input.preset || '').trim();
  const lightOk = llm && typeof llm.stream === 'function'
    && (routing || !preset || preset === 'standard') && input.provider && input.model;
  if (lightOk) {
    try {
      return { text: await runAnalysisOnce(input), error: null };
    } catch (error) {
      return { text: '', error: error instanceof Error ? error.message : String(error) };
    }
  }
  try {
    const task = await runAgentTask(input);
    if (!task || task.error) return { text: '', error: task?.error || '没能启动处理会话' };
    const finished = await waitTask(task.id);
    return { text: String(finished.text || ''), error: null };
  } catch (error) {
    return { text: '', error: error instanceof Error ? error.message : String(error) };
  }
}

/** 单条分诊：命中缓存就直接返回，force 才重跑。 */
export async function triageMessage(input) {
  const body = input || {};
  const id = String(body.id || '');
  if (!id) return { ok: false, error: '缺少消息 id' };
  const data = readTriage();
  const cached = data.byMessage[id];
  if (cached && !body.force) return { ok: true, triage: cached, cached: true };
  if (!body.force) {
    const dbCached = getTriageCache(id);
    if (dbCached) return { ok: true, triage: dbCached, cached: true };
  }

  const row = findMessageAny(id);
  if (!row) return { ok: false, error: '这条消息已经不在收集箱里了，先刷新一下' };

  // 预设解析模块优先：显式 body > 模块 triagePreset > 全局 triagePreset > 默认分析师预设
  const mod = moduleStore.moduleOfChat(row.chatId, row.chatName);
  const preset = String(body.preset || mod.triagePreset || (feishuState().config || {}).triagePreset || ANALYST_PRESET_ID);
  const routing = analystRouting(preset);
  const base = assistantConfig();
  // 历史经验召回：按这条消息本身找 top-2 贴到 SCHEMA 前（异常静默，不影响分诊）
  const exp = experiencePromptBlock(row.text, mod?.id);
  const finished = await runAnalysis({
    prompt: buildPrompt(row, exp.block),
    preset,
    systemPrompt: routing ? routing.systemPrompt : undefined,
    cwd: body.cwd || mod.cwd || base.cwd,
    provider: body.provider || mod.provider || (routing && routing.provider) || base.provider,
    model: body.model || mod.model || (routing && routing.model) || base.model,
    title: `分诊 ${String(row.text || '').slice(0, 20)}`,
  });
  if (finished.error) return { ok: false, error: finished.error };
  const parsed = parseLooseJson(finished.text);
  if (!parsed) return { ok: false, error: 'AI 返回的不是 JSON，重试一次', raw: String(finished.text || '').slice(0, 800) };

  // AI 跑了几分钟，前面的缓存已过时：重新从盘读，避免覆盖这期间自动流水线写进来的条目
  const fresh = readTriageFresh();
  const forcedCategory = ruleCategory(row.text);
  const category = CATEGORY_KEYS.includes(String(parsed.category || '')) ? String(parsed.category) : 'other';
  const urgency = ['P0', 'P1', 'P2'].includes(String(parsed.urgency || '')) ? String(parsed.urgency) : 'P2';
  const biz = bizFromLabel(parsed.biz);
  const todo = parsed.todo && typeof parsed.todo === 'object' && String(parsed.todo.title || '').trim()
    ? {
        title: String(parsed.todo.title).trim().slice(0, 140),
        priority: ['P0', 'P1', 'P2'].includes(String(parsed.todo.priority || '')) ? String(parsed.todo.priority) : urgency,
        due: /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.todo.due || '')) ? String(parsed.todo.due) : '',
        type: String(parsed.todo.type || '').slice(0, 20),
      }
    : null;

  const triage = {
    messageId: id,
    summary: String(parsed.summary || '').slice(0, 120),
    category: forcedCategory || category,
    categoryLabel: CATEGORY_LABELS[forcedCategory || category] || '其他',
    urgency,
    reason: String(parsed.reason || '').slice(0, 160),
    reply: String(parsed.reply || '').slice(0, 4000),
    todo,
    ai: true,
    preset,
    ruledBy: forcedCategory ? 'rule' : 'ai',
    biz: biz.key,
    bizLabel: biz.label,
    scene: SCENES.includes(String(parsed.scene || '')) ? String(parsed.scene) : '其他',
    // 本次召回的首条历史经验 id（没有召回为空串）：闭环/前端可据此跳经验库核对
    knownIssue: exp.firstId || '',
    createdAt: Date.now(),
  };
  fresh.byMessage[id] = triage;
  writeTriage(fresh);
  try { setTriageCache(id, triage); } catch { /* 缓存失败不影响 */ }
  // 分类纠正落库：AI 判的和原规则不同就更新这条消息的分类
  if (triage.category !== row.category) patchFeishuMessage(id, { category: triage.category, aiCategory: true });
  // 业务线落库：AI 判的优先于会话名关键词
  patchFeishuMessage(id, { bizAi: biz.key, bizLabelAi: biz.label });
  return { ok: true, triage };
}

/** 模型给的业务线名字 → { key, label }；列表里没有的当成新分类收下，空/其他归通用。 */
export function bizFromLabel(raw) {
  const label = String(raw || '').trim().slice(0, 16);
  if (!label || label === '其他') return { key: 'general', label: '通用' };
  const rules = bizRules();
  const hit = rules.find((r) => r.label === label || r.key === label || label.includes(r.label));
  if (hit) return { key: hit.key, label: hit.label };
  return { key: 'ai:' + label, label };
}

/** 批量分诊：串行跑，避免同时起一堆会话；每条产出队列项。 */
export async function triageBatch(input) {
  const body = input || {};
  const ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 20) : [];
  const preset = String(body.preset || ANALYST_PRESET_ID);
  if (!ids.length) return { ok: false, error: '没有选中消息' };
  const data = readTriageFresh();
  const results = [];
  for (const id of ids) {
    try {
      const one = await triageMessage({ id, preset, force: body.force });
      if (!one.ok) {
        results.push({ messageId: id, ok: false, error: one.error });
        continue;
      }
      const triage = one.triage;
      const queued = {
        id: `q_${crypto.randomUUID().slice(0, 8)}`,
        messageId: id,
        status: 'pending',
        triage,
        createdAt: Date.now(),
      };
      data.queue.push(queued);
      results.push({ ok: true, item: queued });
    } catch (error) {
      results.push({ messageId: id, ok: false, error: error?.message || String(error) });
    }
  }
  writeTriage(data);
  return { ok: true, items: results };
}

/** 队列确认：同意 → 落库（可带建待办），跳过 → 只标状态。 */
export function confirmQueueItem(input) {
  const body = input || {};
  const data = readTriageFresh();
  const item = data.queue.find((row) => row.id === body.id || row.messageId === body.messageId);
  if (!item) return { ok: false, error: '队列项不存在' };
  const action = ['accept', 'skip', 'todo', 'done'].includes(body.action) ? body.action : 'accept';
  if (!body.dryRun) {
    if (action === 'done' || (action === 'accept' && body.markDone !== false)) {
      markFeishuSeen({ id: item.messageId, status: 'done', read: true });
    }
    if (action === 'todo') {
      const created = commitTodo({ messageId: item.messageId, candidate: body.candidate || item.triage?.todo });
      if (!created.ok) return created;
    }
    if (action === 'skip' && body.ignoreForever) addRule({ kind: 'todo-ignore', match: String(body.match || item.triage?.summary || '') });
    item.status = action === 'skip' ? 'skipped' : 'accepted';
  }
  writeTriage(data);
  return { ok: true, item, dryRun: !!body.dryRun };
}

/* ------------------------------------------------------------ 待办候选 */

export function listTodos() {
  return readTodos().todos;
}

/* ------------------------------------------------- 待办列表服务端分页 */

const TODO_VIEW_KEYS = ['todo', 'today', 'overdue', 'week', 'sleeping', 'waiting', 'all', 'done'];

/** 新建待办没填截止日时的默认到期：P0/P1 明天，P2 三天后——不留无日期悬空待办。 */
export function defaultDueFor(priority, base = Date.now()) {
  const p = String(priority || '');
  return localYmd(p === 'P0' || p === 'P1' ? 1 : 3, base);
}

const DUE_RE = /^\d{4}-\d{2}-\d{2}$/;
function resolveDue(raw, priority, base = Date.now()) {
  const value = String(raw || '');
  return DUE_RE.test(value) ? value : defaultDueFor(priority, base);
}

/** 待办的模块归属：和 buildModuleStats 同口径（module 优先，老数据 biz 兜底，其余 general）。 */
function todoEffectiveModule(todo, moduleIds) {
  const explicit = todoModuleId(todo);
  if (explicit) return explicit;
  const biz = String(todo?.biz || '');
  if (biz && moduleIds.has(biz)) return biz;
  return 'general';
}

function isOpenTodo(todo) {
  return !todo.done && todo.status !== 'done' && todo.status !== 'cancelled';
}
/** 等待他人：等对方回复/处理，不计逾期/今日/沉睡，单独一个视图与晨报分组。 */
export function isWaitingTodo(todo) {
  return isOpenTodo(todo) && todo.status === 'waiting';
}
function isDoneTodo(todo) {
  return (todo.status === 'done' || !!todo.done) && todo.status !== 'cancelled';
}

/**
 * 待办列表分页查询：服务端一次算好行、总数、视图计数和分类/业务线 facet。
 * view 口径与客户端 rowsForView 一致：
 *   todo 未完成 | today due===today | overdue due<today | week today<due<=weekEnd
 *   sleeping 未完成且（无 due 或逾期 > 7 天）（悬空/久未动，最老在前）
 *   all 未完成+已完成（不含已取消） | done 已完成+已取消
 * today/weekEnd 都按本地日期算（lib/dates.js），与用户日历一致。
 * 不传 page 返回全量 rows（兼容老调用）；传 page 才按 pageSize（默认 30，上限 100）切片。
 */
export function queryTodoList(input = {}) {
  const params = input || {};
  const all = readTodos().todos || [];
  const reg = moduleStore.read();
  const moduleIds = new Set(reg.modules.filter((m) => m.enabled).map((m) => m.id));
  const moduleFilter = String(params.module || '');
  const catFilter = String(params.cat || '');
  const bizFilter = String(params.biz || '');
  const q = String(params.q || '').trim().toLowerCase();
  const view = TODO_VIEW_KEYS.includes(params.view) ? params.view : 'todo';
  const moduleRows = moduleFilter
    ? all.filter((row) => todoEffectiveModule(row, moduleIds) === moduleFilter)
    : all;
  const listStats = () => stats(params.businessScoped ? moduleRows : all);

  // 单条模式：详情面板按 id 补读当前页没覆盖到的待办
  if (params.id) {
    const hit = (params.businessScoped ? moduleRows : all).find((row) => row.id === String(params.id)) || null;
    return {
      ok: true,
      rows: hit ? [hit] : [],
      todos: hit ? [hit] : [],
      total: hit ? 1 : 0,
      page: 0,
      pageSize: 1,
      stats: listStats(),
      catCounts: {},
      bizCounts: {},
      viewCounts: {},
      catTotal: 0,
      bizTotal: 0,
      doneTotal: 0,
    };
  }

  const today = localYmd(0);
  const weekEnd = localYmd(7);
  // 沉睡判定：无截止日，或逾期超过 7 天（长期没人动）
  const staleDue = localYmd(-7);

  const open = moduleRows.filter(isOpenTodo);
  // 需要我行动的未完成待办（不含「等待他人」）：今日/逾期/沉睡/本周都只盯这些
  const active = open.filter((row) => row.status !== 'waiting');
  const waiting = open
    .filter((row) => row.status === 'waiting')
    .slice()
    .sort((a, b) => String(a.waitingSince || a.createdAt || '').localeCompare(String(b.waitingSince || b.createdAt || '')));
  // 已完成的待办不消失，只是换个状态待在列表末尾（用户明确要求）
  // 和 cancelled 互斥：先完成又取消的记录只算「已取消」
  const done = moduleRows
    .filter(isDoneTodo)
    .sort((a, b) => String(b.completedAt || b.updatedAt || '').localeCompare(String(a.completedAt || a.updatedAt || '')));
  const cancelled = moduleRows.filter((row) => row.status === 'cancelled');

  const rowsForView = (key) => {
    if (key === 'done') return done.concat(cancelled);
    if (key === 'all') return open.concat(done);
    if (key === 'waiting') return waiting;
    if (key === 'today') return active.filter((row) => row.due && row.due === today);
    if (key === 'overdue') return active.filter((row) => row.due && row.due < today);
    if (key === 'week') return active.filter((row) => row.due && row.due > today && row.due <= weekEnd);
    // 沉睡：无截止日的悬空待办，或逾期超过 7 天的老待办；无日期的排前、越老越靠前
    if (key === 'sleeping') {
      return active
        .filter((row) => !row.due || row.due < staleDue)
        .slice()
        .sort((a, b) => {
          const ad = a.due || '';
          const bd = b.due || '';
          if (!ad !== !bd) return ad ? 1 : -1;
          if (ad && bd && ad !== bd) return ad.localeCompare(bd);
          return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
        });
    }
    return active;
  };

  const viewRows = rowsForView(view);
  const viewCounts = {};
  for (const key of TODO_VIEW_KEYS) viewCounts[key] = rowsForView(key).length;

  // 分类/业务线下拉计数按「当前视图基准行」统计（与旧版 viewRows 口径一致）
  const catCounts = {};
  const bizCounts = {};
  for (const row of viewRows) {
    const cat = row.cat || 'other';
    catCounts[cat] = (catCounts[cat] || 0) + 1;
    const biz = row.bizLabel || '通用';
    bizCounts[biz] = (bizCounts[biz] || 0) + 1;
  }

  const filtered = viewRows.filter((row) => {
    if (catFilter && (row.cat || 'other') !== catFilter) return false;
    if (bizFilter && (row.bizLabel || '通用') !== bizFilter) return false;
    if (q) {
      const hay = `${row.text || ''} ${row.summary || ''}`.toLowerCase();
      if (hay.indexOf(q) < 0) return false;
    }
    return true;
  });

  const viewGiven = params.view !== undefined && params.view !== null && params.view !== '';
  const rawPage = Math.floor(Number(params.page));
  const pageGiven = params.page !== undefined && params.page !== null && params.page !== '' && Number.isFinite(rawPage);
  // 完全无参/只带 module 的老调用：保持旧语义（返回全量待办，不按视图切）
  const legacyFull = !viewGiven && !pageGiven;
  const pageSizeRaw = Math.floor(Number(params.pageSize));
  const pageSize = pageGiven && Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 ? Math.min(100, pageSizeRaw) : 30;
  const total = filtered.length;
  let rows = filtered;
  let page = 0;
  if (pageGiven) {
    const pages = Math.max(1, Math.ceil(total / pageSize));
    page = Math.min(Math.max(0, rawPage), pages - 1);
    rows = filtered.slice(page * pageSize, page * pageSize + pageSize);
  }
  return {
    ok: true,
    rows: legacyFull ? moduleRows : rows,
    todos: legacyFull ? moduleRows : rows, // 兼容老字段名
    total: legacyFull ? moduleRows.length : total,
    page,
    pageSize: pageGiven ? pageSize : total || 1,
    stats: listStats(),
    catCounts,
    bizCounts,
    viewCounts,
    catTotal: viewRows.length,
    bizTotal: viewRows.length,
    doneTotal: done.length,
    view: viewGiven ? view : '',
  };
}

/** 标题归一：去空白标点、小写，供相似度比较。 */
function normTitle(s) {
  return String(s || '')
    .replace(/[\s,，。.!！?？:：;；、\-—_【】\[\]()（）"']/g, '')
    .toLowerCase();
}
function bigramSet(s) {
  const out = {};
  for (let i = 0; i < s.length - 1; i++) out[s.slice(i, i + 2)] = 1;
  return Object.keys(out);
}
/** 字符 bigram Jaccard，0-1。 */
function titleSim(a, b) {
  const A = bigramSet(normTitle(a));
  const B = bigramSet(normTitle(b));
  if (!A.length || !B.length) return 0;
  const inA = {};
  A.forEach((g) => {
    inA[g] = 1;
  });
  let inter = 0;
  B.forEach((g) => {
    if (inA[g]) inter++;
  });
  return inter / (A.length + B.length - inter);
}
/** 单号/编号 token（ZP_1269579_6598_1 这类），共享编号=强同事项信号。 */
function codeTokens(s) {
  const m = String(s || '').match(/[A-Z]{2,}[_-]?\d{4,}[\d_-]*/g) || [];
  return m.map((x) => x.toUpperCase());
}
function sharesCode(a, b) {
  const A = codeTokens(a);
  if (!A.length) return false;
  const B = codeTokens(b);
  return A.some((x) => B.includes(x));
}
/** 同一事项判定：包含关系 / 共享单号+略相似 / 高相似。 */
export function isSameTodoTitle(a, b) {
  const na = normTitle(a);
  const nb = normTitle(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  if (sharesCode(a, b) && titleSim(a, b) >= 0.3) return true;
  return titleSim(a, b) >= 0.55;
}
const PRIORITY_LADDER = ['P2', 'P1', 'P0'];
/** 重复提交一次升一级，最高 P0。 */
export function escalatePriority(p, steps) {
  const idx = Math.max(0, PRIORITY_LADDER.indexOf(String(p || 'P2')));
  return PRIORITY_LADDER[Math.min(PRIORITY_LADDER.length - 1, idx + Math.max(1, steps || 1))];
}
function sourceOfRow(row) {
  return {
    chatId: row.chatId || '',
    chatName: row.chatName || '',
    messageId: row.id || '',
    quote: String(row.text || '').slice(0, 600),
    link: row.link || '',
    senderName: String(row.senderName || ''),
    time: Number(row.time || 0),
  };
}

/** 待办模块归属：显式绑定/群名关键词优先；落 general 时按 AI 业务线提升（与 feishuState 的有效模块口径一致）。 */
function resolveTodoModule(row) {
  if (!row) return { id: 'general' };
  const mod = moduleStore.moduleOfChat(row.chatId, row.chatName);
  if (mod.id === 'general' && row.bizAi) {
    const hit = moduleStore.read().modules.find((m) => m.id === row.bizAi && m.enabled !== false);
    if (hit) return hit;
  }
  return mod;
}

// 模块归属同时抄一份在 rule 字段（`module:<id>`）：store.js 的 saveTodos 按字段白名单重建待办，
// 不认 module；rule 是白名单里现成且当前无写入方的字符串字段，外部 writer（飞书自动关闭）整表回存后
// 仍能从 rule 还原模块，不至于把闭环归属洗掉。
const MODULE_RULE_PREFIX = 'module:';

/** 待办的模块 id（空串 = 通用）；module 被外部整表回存洗掉时回退读 rule。 */
export function todoModuleId(todo) {
  const direct = String(todo?.module || '');
  if (direct) return direct;
  const rule = String(todo?.rule || '');
  return rule.startsWith(MODULE_RULE_PREFIX) ? rule.slice(MODULE_RULE_PREFIX.length) : '';
}

/**
 * 保存待办并保住模块归属。
 * store.js 的 saveTodos 按字段白名单重建待办（通用数据层不感知 module），
 * 而模块归属是闭环选预设的关键依据，落库后按 id 补回 todos.json（同进程同步完成）。
 * 同时把归属镜像进 rule（`module:<id>`）：别的 writer（feishu 自动关闭）整表回存后仍能还原。
 * 入参可以是数组或 {todos}；缺 module 的条目按盘上旧值补齐（客户端整表回存常见）。
 */
export function saveTodosWithModule(input) {
  const list = Array.isArray(input) ? input : (input && Array.isArray(input.todos) ? input.todos : []);
  const known = new Map();
  for (const row of readTodos().todos || []) {
    if (!row || !row.id) continue;
    const mod = todoModuleId(row);
    if (mod) known.set(row.id, mod);
  }
  const shouldMirror = (row) => !row.rule || String(row.rule).startsWith(MODULE_RULE_PREFIX);
  // 模块归属与 rule 镜像在 saveTodos 之前就写进条目：store.saveTodos 的白名单本就收 module/rule，
  // 一次写盘落定，不再「saveTodos 后再整表补写一次」（旧实现每次保存都要 stringify+写盘两遍）。
  for (const row of list) {
    if (!row || !row.id) continue;
    const direct = todoModuleId(row);
    const mod = direct || known.get(row.id) || '';
    if (!mod) continue;
    row.module = mod;
    if (shouldMirror(row)) row.rule = MODULE_RULE_PREFIX + mod;
    known.set(row.id, mod);
  }
  const saved = saveTodos(list);
  // 回填内存里的 module/rule（saveTodos 返回的是白名单重建后的新对象，与入参不是同一引用）
  for (const row of saved.todos || []) {
    if (!row || !row.id) continue;
    const mod = known.get(row.id);
    if (!mod) continue;
    row.module = mod;
    if (shouldMirror(row)) row.rule = MODULE_RULE_PREFIX + mod;
  }
  return saved;
}

/** 把 AI 候选写进 todos.json；同一事项（标题相似/共享单号）合并出处并升优先级，不新建。 */
export function commitTodo(input) {
  const body = input || {};
  const candidate = body.candidate || {};
  const messageId = String(body.messageId || '');
  const row = messageId ? findMessageAny(messageId) : null;
  const title = String(candidate.title || (row ? String(row.text || '').slice(0, 80) : '')).trim().slice(0, 140);
  if (!title) return { ok: false, error: '待办标题不能为空' };

  const { todos } = readTodos();
  const similar = todos.find((todo) => {
    if (todo.status === 'done' || todo.status === 'cancelled') return false;
    return isSameTodoTitle(title, todo.text);
  });

  if (similar) {
    // 同一事项被多条消息重复提交：合并出处、计数加急、优先级升一级，不新建
    similar.source = similar.source || {};
    similar.sources = Array.isArray(similar.sources) ? similar.sources : [];
    if (row && row.id && row.id !== similar.source.messageId && !similar.sources.some((s) => s && s.messageId === row.id)) {
      similar.sources.push(sourceOfRow(row));
    }
    similar.bump = Number(similar.bump || 0) + 1;
    similar.priority = escalatePriority(similar.priority, 1);
    similar.updatedAt = new Date().toISOString();
    // 老待办没有模块归属：合并时按本次来源补一次，闭环后续就能用对预设
    if (!todoModuleId(similar) && row) {
      const mod = resolveTodoModule(row);
      similar.module = mod.id === 'general' ? '' : mod.id;
    }
    saveTodosWithModule(todos);
    if (messageId) patchFeishuMessage(messageId, { todoCreated: true, todoId: similar.id });
    return { ok: true, merged: true, bump: similar.bump, todo: similar };
  }

  const trow = row ? (readTriage().byMessage || {})[row.id] || {} : {};
  // 模块归属落库：闭环发起/重试都读这一份，不再按群名二次解析（QHR 未绑定群时会漂移成 general）
  const mod = resolveTodoModule(row);
  const priority = ['P0', 'P1', 'P2'].includes(String(candidate.priority || '')) ? String(candidate.priority) : 'P2';
  const todo = {
    id: `todo_${crypto.randomUUID().slice(0, 8)}`,
    text: title,
    done: false,
    status: 'todo',
    // 没给截止日的候选按优先级补默认到期（P0/P1 明天、P2 三天后），不留悬空待办
    due: resolveDue(candidate.due, priority),
    priority,
    note: String(candidate.type || '').slice(0, 40),
    cat: String(trow.category || ''),
    summary: String(trow.summary || '').slice(0, 400),
    reason: String(trow.reason || '').slice(0, 300),
    reply: String(trow.reply || '').slice(0, 400),
    biz: row ? String(row.bizAi || '') : '',
    bizLabel: row ? String(row.bizLabelAi || '') : '',
    module: mod.id === 'general' ? '' : mod.id,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    aiExtracted: true,
    source: row ? sourceOfRow(row) : null,
  };
  todos.unshift(todo);
  saveTodosWithModule(todos);
  if (messageId) patchFeishuMessage(messageId, { todoCreated: true, todoId: todo.id });
  // 闭环通知（合并分支不触发，避免重复待办重复发卡片）
  if (todoHook) {
    try {
      todoHook(todo, row);
    } catch {
      /* 闭环失败不影响待办 */
    }
  }
  return { ok: true, todo };
}

/** 待办状态流转；完成时可选把源消息也标成已处理。 */
export function updateTodo(input) {
  const body = input || {};
  const { todos } = readTodos();
  const todo = todos.find((row) => row.id === body.id);
  if (!todo) return { ok: false, error: '待办不存在' };
  if (['todo', 'doing', 'waiting', 'done', 'cancelled'].includes(body.status)) {
    todo.status = body.status;
    todo.done = body.status === 'done';
    todo.completedAt = body.status === 'done' ? new Date().toISOString() : '';
    // 进入「等待他人」记下起算时间（用于显示等了几天）；离开则清掉
    if (body.status === 'waiting') {
      if (!todo.waitingSince) todo.waitingSince = new Date().toISOString();
    } else {
      todo.waitingSince = '';
    }
  }
  if (typeof body.done === 'boolean') {
    todo.done = body.done;
    todo.status = body.done ? 'done' : 'todo';
    if (todo.done) todo.waitingSince = '';
  }
  const prevDue = todo.due;
  for (const key of ['text', 'due', 'priority', 'note']) {
    if (typeof body[key] === 'string') todo[key] = body[key].slice(0, key === 'text' ? 500 : 60);
  }
  // 截止日往后推一次记一次：反复推到明天是拖延信号，列表/晨报要能看见
  if (typeof body.due === 'string' && body.due !== prevDue) {
    if (DUE_RE.test(body.due) && prevDue && body.due > prevDue) {
      todo.snoozeCount = Math.min(999, Number(todo.snoozeCount || 0) + 1);
    }
  }
  // 待办级处理工作区覆盖：与模块配置二选一，空串表示回落模块
  if (typeof body.workspaceId === 'string') todo.workspaceId = body.workspaceId.slice(0, 120);
  if (typeof body.cwd === 'string') todo.cwd = body.cwd.slice(0, 500);
  todo.updatedAt = new Date().toISOString();
  saveTodosWithModule(todos);
  // 待办完成 → 同待办的活跃闭环动作：待验收且有答复的交给「完成即闭环」钩子发回原会话（api.js 注册）；
  // 其余（未开会话/处理中/没答复）照旧关闭，否则卡片动作永远停在 notified/running 撑高活跃计数
  if (todo.status === 'done') {
    const sendBackReady = [];
    try {
      for (const a of loopStore.read().actions || []) {
        if (!a || a.todoId !== todo.id) continue;
        if (!['notified', 'opening', 'running', 'review'].includes(a.state)) continue;
        if (a.state === 'review' && String(a.answer || '').trim()) {
          sendBackReady.push(a);
          continue;
        }
        try {
          loopStore.transition(a.id, 'dismissed', { pendingOpen: null, closedBy: 'todo-done' });
        } catch {
          /* 单条转移失败不影响其余 */
        }
      }
    } catch {
      /* 联动失败不影响待办更新 */
    }
    if (sendBackReady.length && typeof todoDoneHook === 'function') {
      try {
        todoDoneHook(todo, sendBackReady);
      } catch {
        /* 发回钩子失败不影响待办本身 */
      }
    }
  }
  if (body.syncMessage && todo.source?.messageId) {
    markFeishuSeen({ id: todo.source.messageId, status: todo.status === 'done' ? 'done' : 'todo', read: true });
  }
  return { ok: true, todo };
}

/**
 * 删除单条待办；同时清掉源消息的 todoCreated 标记，避免消息侧出现「已转待办但点不进去」的死胡同。
 * 源消息（含合并进来的 sources）上若还挂着这条待办的 todoId，一并清掉：
 * 事项卡「去待办」是拿 message.todoId 跳转的，不清就会跳到已删除的待办。
 */
export function deleteTodo(input) {
  const body = input || {};
  const { todos } = readTodos();
  const idx = todos.findIndex((row) => row.id === body.id);
  if (idx < 0) return { ok: false, error: '待办不存在' };
  const removed = todos.splice(idx, 1)[0];
  saveTodosWithModule(todos);
  const ids = [];
  if (removed.source && removed.source.messageId) ids.push(removed.source.messageId);
  (removed.sources || []).forEach((s) => {
    if (s && s.messageId) ids.push(s.messageId);
  });
  for (const mid of new Set(ids)) {
    // 只清还指向这条待办的消息：可能已被去重/合并重指到别的待办，别误伤
    const row = findMessageAny(mid);
    if (row && row.todoId && row.todoId !== removed.id) continue;
    patchFeishuMessage(mid, { todoCreated: false, todoId: '' });
  }
  return { ok: true, id: removed.id };
}

/** 手工新建待办（非消息来源）：补全默认字段，避免缺 cat/priority 导致过滤、分组、看板异常。 */
export function createTodo(input) {
  const body = input || {};
  const text = String(body.text || '').trim().slice(0, 500);
  if (!text) return { ok: false, error: '待办标题不能为空' };
  const { todos } = readTodos();
  const priority = ['P0', 'P1', 'P2'].includes(String(body.priority || '')) ? String(body.priority) : 'P2';
  const todo = {
    id: `todo_${crypto.randomUUID().slice(0, 8)}`,
    text,
    done: false,
    status: 'todo',
    due: resolveDue(body.due, priority),
    priority,
    note: '',
    cat: '',
    biz: String(body.module || ''),
    bizLabel: String(body.moduleName || ''),
    module: String(body.module || ''),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    aiExtracted: false,
    source: null,
  };
  todos.unshift(todo);
  saveTodosWithModule(todos);
  return { ok: true, todo };
}

export function stats(todos = readTodos().todos) {
  const today = localYmd(0);
  const open = todos.filter((row) => row.status !== 'done' && row.status !== 'cancelled');
  // 等待他人不算逾期/今日/沉睡：等对方的事不 nagging 自己
  const active = open.filter((row) => row.status !== 'waiting');
  return {
    open: active.length,
    overdue: active.filter((row) => row.due && row.due < today).length,
    today: active.filter((row) => row.due === today).length,
    sleeping: active.filter((row) => !row.due || row.due < localYmd(-7)).length,
    waiting: open.filter((row) => row.status === 'waiting').length,
    p0: active.filter((row) => row.priority === 'P0').length,
  };
}

/* ------------------------------------------------- 一次性事件过期自动关闭 */
// 会议/培训/评审这类「到点就没了」的一次性事件：过了截止日还没完成，说明事件已经发生，自动关掉，
// 否则会一直挂在逾期/沉睡里制造噪音（例如「立即前往会议室参加上会」）。
const ONE_OFF_EVENT_RE = /上会|开会|会议|例会|评审会|评审会议|周会|晨会|夕会|分享会|培训|面试|述职|考试|宣讲|座谈会|参加.*会|出席/;

export function looksLikeOneOffEvent(todo) {
  const text = String((todo && todo.text) || '');
  return ONE_OFF_EVENT_RE.test(text);
}

/**
 * 清扫已过期的一次性事件待办：未完成、有截止日且早于今天、文本像一次性事件 → 标 cancelled + autoExpired。
 * 幂等：已 done/cancelled 的不动；返回本次关闭的条数。
 */
export function sweepExpiredEvents(now = Date.now()) {
  const today = localYmd(0, now);
  const { todos } = readTodos();
  let expired = 0;
  for (const t of todos) {
    if (!t || !isOpenTodo(t)) continue;
    if (t.status === 'waiting') continue;
    if (!t.due || !DUE_RE.test(t.due)) continue;
    if (t.due >= today) continue;
    if (!looksLikeOneOffEvent(t)) continue;
    if (t.autoExpired) continue;
    t.status = 'cancelled';
    t.autoExpired = true;
    t.completedAt = '';
    t.note = [String(t.note || ''), `一次性事件，截止 ${t.due} 已过，自动关闭`].filter(Boolean).join('；').slice(0, 2000);
    t.updatedAt = new Date().toISOString();
    expired += 1;
  }
  if (expired) saveTodosWithModule(todos);
  return { ok: true, expired };
}

/** 催办计数：等待他人的待办每催一次记一次（api.js /todos/urge 调用）。 */
export function recordUrge(id, at = Date.now()) {
  const { todos } = readTodos();
  const todo = todos.find((row) => row.id === id);
  if (!todo) return { ok: false, error: '待办不存在' };
  if (!isOpenTodo(todo)) return { ok: false, error: '待办已完成，无需催办' };
  if (todo.status !== 'waiting') {
    todo.status = 'waiting';
    todo.waitingSince = new Date(at).toISOString();
  }
  todo.urgeCount = Math.min(999, Number(todo.urgeCount || 0) + 1);
  todo.lastUrgeAt = at;
  todo.updatedAt = new Date(at).toISOString();
  saveTodosWithModule(todos);
  return { ok: true, todo };
}

/* ------------------------------------------------- 自动流水线：入库即分诊 */

/**
 * 每采集到一条新消息就自动跑一次分诊，并把可执行事项直接落成待办。
 * - 单线程串行，避免同时起一堆 AI 会话把机器和 token 打爆。
 * - 失败的消息记一条 autoFail 时间戳，一小时内不重试（防止死循环烧 token）。
 * - 进程重启后靠 byMessage 缓存判断"已分析过"，不会重复烧钱。
 */
const AUTO_INTERVAL_MS = 12000;
const AUTO_RETRY_MS = 60 * 60 * 1000;
const AUTO_TODO_FRESH_MS = 72 * 60 * 60 * 1000; // 只有 72 小时内的新消息才自动建待办
const AUTO_SINCE_GRACE_MS = 5 * 60 * 1000;

/** 自动建待办的起算时间：功能首次跑起来的时间点，历史积压只分析不灌待办。 */
function autoSince() {
  const data = readTriageFresh();
  const since = Number(data.autoSince || 0);
  if (since) return since;
  const now = Date.now();
  data.autoSince = now;
  writeTriage(data);
  return now;
}

let autoTimer = null;
let autoRunning = false;
let autoStartedAt = 0;
const autoRuntime = { lastRunAt: 0, lastError: '', cycles: 0, currentId: '', lastAddedTodo: '' };

function autoConfig() {
  const config = feishuState().config || {};
  return {
    enabled: config.autoTriage !== false,
    autoTodo: config.autoTodo !== false,
    preset: String(config.triagePreset || ANALYST_PRESET_ID),
  };
}

function analysedIds() {
  const byMessage = readTriage().byMessage || {};
  return new Set(Object.keys(byMessage));
}

/** 还没分析过、也不是我自己发的消息。 */
export function pendingForAuto() {
  const analysed = analysedIds();
  const data = readTriage();
  const fail = data.autoFail && typeof data.autoFail === 'object' ? data.autoFail : {};
  const now = Date.now();
  const skipBefore = Number(data.autoSkipBefore || 0);
  const autoState = feishuState();
  const autoMeId = (autoState.me && autoState.me.openId) || '';
  return (autoState.messages || []).filter((row) => {
    if (!row || !row.id || analysed.has(row.id)) return false;
    if (autoMeId && row.senderId === autoMeId) return false; // 我自己发的消息不跑 AI 分析
    if (row.status === 'done') return false;
    if (skipBefore && Number(row.time || 0) < skipBefore) return false;
    const failedAt = Number(fail[row.id] || 0);
    if (failedAt && now - failedAt < AUTO_RETRY_MS) return false;
    return true;
  });
}

const EVENT_GAP_MS = 10 * 60 * 1000;

/**
 * 同会话同人 10 分钟内的连续消息 = 一个"事件"，整体分析，避免一件事被切成多个摘要/待办。
 * 全量监听（watch）的群消息按会话聚合，不限发信人（群里多人讨论同一话题算一件事）。
 */
export function pendingEvents() {
  const rows = pendingForAuto().slice().sort((a, b) => Number(a.time || 0) - Number(b.time || 0));
  const events = [];
  let cur = null;
  for (const row of rows) {
    const t = Number(row.time || 0);
    const sameEvent = cur && cur.chatId === row.chatId && t - cur.last <= EVENT_GAP_MS
      && (row.watch ? cur.watch === true : (cur.senderId === row.senderId && !cur.watch));
    if (sameEvent) {
      cur.rows.push(row);
      cur.last = t;
    } else {
      cur = { chatId: row.chatId, senderId: row.senderId, watch: !!row.watch, last: t, rows: [row] };
      events.push(cur);
    }
  }
  return events;
}

function eventLine(row, who) {
  const d = new Date(Number(row.time) || Date.now());
  const hh = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  return `  ${hh} ${who}: ${String(row.text || '').replace(/\s+/g, ' ').slice(0, 1500) || '(图片/文件)'}`;
}

function buildPromptMulti(rows, expBlock) {
  const first = rows[0];
  const last = rows[rows.length - 1];
  const watch = !!first.watch; // 全量监听的群消息片段：多人连续发言按会话聚合
  const who = first.senderName || '对方';
  const ctx = contextLines(first);
  const lines = [
    watch
      ? '你是飞书消息分诊助手。下面是全量监听群里连续出现的一串消息，它们共同构成一段讨论，请整体判断：是什么、急不急、要不要回、有没有要我去做的事。'
      : `你是飞书消息分诊助手。下面是${who}在同一会话里连续发的一串消息，它们共同构成一件事，请整体判断：是什么、急不急、要不要回、有没有要我去做的事。`,
    '',
    `会话：${first.chatName || first.chatId}（${first.chatType === 'p2p' ? '私聊' : '群聊'}）`,
    `业务线（按会话名规则推断，仅供参考）：${bizOfChat(first.chatName || '').label}`,
    `业务线列表（biz 字段从这里选）：${bizRules()
      .map((r) => r.label)
      .join(' / ')}`,
    watch ? `参与人：群成员（下面 ${rows.length} 条可能来自多人）` : `发信人：${who}（下面 ${rows.length} 条都是此人发的）`,
    `时间跨度：${new Date(Number(first.time) || Date.now()).toISOString()} ~ ${new Date(Number(last.time) || Date.now()).toISOString()}`,
    watch ? '这是全量监听的群消息片段，多数与我无关：只有确实需要我行动才给 todo；summary 概括这段讨论的要点。' : '',
    ctx.length ? '同会话更前/更后的上下文（帮你理解背景，不是本次分析对象）：' : '',
    ...ctx,
    '本次要分析的消息正文（按时间顺序，视为一件事）：',
    ...rows.slice(0, 12).map((r) => eventLine(r, watch ? (r.senderName || '群成员') : who)),
    rows.length > 12 ? `  …（另有 ${rows.length - 12} 条省略）` : '',
    '',
    expBlock || '',
    ...correctionLines(),
    SCHEMA,
  ];
  return lines.filter(Boolean).join('\n');
}

/** 事件级分诊：结论写回事件内每条消息，待办只建一次。 */
export async function triageEvent(input) {
  const body = input || {};
  const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).filter(Boolean);
  if (!ids.length) return { ok: false, error: '没有消息' };
  if (ids.length === 1) return triageMessage({ id: ids[0], preset: body.preset, force: body.force });
  const cachedAll = readTriage();
  if (!body.force && ids.every((id) => cachedAll.byMessage[id])) {
    return { ok: true, triage: cachedAll.byMessage[ids[0]], cached: true };
  }
  // 缓存判定之后到写盘之间跨了两次 await（起会话 + 等结果，可能几分钟），
  // 写回时必须基于最新盘上数据，别拿这份读前的快照覆盖掉期间的写入。
  const rows = ids.map(findMessageAny).filter(Boolean);
  if (!rows.length) return { ok: false, error: '这些消息已经不在收集箱里了，先刷新一下' };
  // 事件用首条消息的会话解析模块；预设解析模块优先（同 triageMessage）
  const mod = moduleStore.moduleOfChat(rows[0].chatId, rows[0].chatName);
  const preset = String(body.preset || mod.triagePreset || (feishuState().config || {}).triagePreset || ANALYST_PRESET_ID);
  const routing = analystRouting(preset);
  const base = assistantConfig();
  // 历史经验召回：事件用整段正文拼起来检索（异常静默，不影响分诊）
  const exp = experiencePromptBlock(rows.map((r) => String(r.text || '')).join(' '), mod?.id);
  const finished = await runAnalysis({
    prompt: buildPromptMulti(rows, exp.block),
    preset,
    systemPrompt: routing ? routing.systemPrompt : undefined,
    cwd: body.cwd || mod.cwd || base.cwd,
    provider: body.provider || mod.provider || (routing && routing.provider) || base.provider,
    model: body.model || mod.model || (routing && routing.model) || base.model,
    title: `分诊事件 ${rows.length} 条`,
  });
  if (finished.error) return { ok: false, error: finished.error };
  const parsed = parseLooseJson(finished.text);
  if (!parsed) return { ok: false, error: 'AI 返回的不是 JSON，重试一次', raw: String(finished.text || '').slice(0, 800) };
  // AI 跑了几分钟，读前的缓存早过时：写回前重新从盘读，合并这期间别的写者落下的条目
  const data = readTriageFresh();
  const forcedCategory = ruleCategory(rows.map((r) => r.text).join('\n'));
  const category = CATEGORY_KEYS.includes(String(parsed.category || '')) ? String(parsed.category) : 'other';
  const urgency = ['P0', 'P1', 'P2'].includes(String(parsed.urgency || '')) ? String(parsed.urgency) : 'P2';
  const biz = bizFromLabel(parsed.biz);
  const todo =
    parsed.todo && typeof parsed.todo === 'object' && String(parsed.todo.title || '').trim()
      ? {
          title: String(parsed.todo.title).trim().slice(0, 140),
          priority: ['P0', 'P1', 'P2'].includes(String(parsed.todo.priority || '')) ? String(parsed.todo.priority) : urgency,
          due: /^\d{4}-\d{2}-\d{2}$/.test(String(parsed.todo.due || '')) ? String(parsed.todo.due) : '',
          type: String(parsed.todo.type || '').slice(0, 20),
        }
      : null;
  const triage = {
    messageId: ids[ids.length - 1],
    eventIds: ids,
    summary: String(parsed.summary || '').slice(0, 120),
    category: forcedCategory || category,
    categoryLabel: CATEGORY_LABELS[forcedCategory || category] || '其他',
    urgency,
    reason: String(parsed.reason || '').slice(0, 160),
    reply: String(parsed.reply || '').slice(0, 4000),
    todo,
    ai: true,
    preset,
    ruledBy: forcedCategory ? 'rule' : 'ai',
    biz: biz.key,
    bizLabel: biz.label,
    scene: SCENES.includes(String(parsed.scene || '')) ? String(parsed.scene) : '其他',
    // 本次召回的首条历史经验 id（没有召回为空串），随结论落库
    knownIssue: exp.firstId || '',
    createdAt: Date.now(),
  };
  // 再判一次：并发另一路可能已经写过同一条，保留先到的那份，别覆盖
  ids.forEach((id) => {
    if (!data.byMessage[id] || body.force) data.byMessage[id] = Object.assign({}, triage, { messageId: id });
  });
  writeTriage(data);
  rows.forEach((row) => {
    if (triage.category !== row.category) patchFeishuMessage(row.id, { category: triage.category, aiCategory: true });
    patchFeishuMessage(row.id, { bizAi: biz.key, bizLabelAi: biz.label });
  });
  return { ok: true, triage, event: true };
}

/** 用户要求：之前的消息不分析了，只分析此后新采集的。清缓存 + 抬基线。 */
export function resetAutoBaseline() {
  const data = readTriageFresh();
  const now = Date.now();
  data.autoSkipBefore = now;
  data.autoSince = now;
  data.byMessage = {};
  data.queue = [];
  writeTriage(data);
  return { ok: true, skipBefore: now };
}

export function autoTriageState() {
  const pending = pendingForAuto();
  const analysed = analysedIds().size;
  const config = autoConfig();
  return {
    enabled: config.enabled,
    autoTodo: config.autoTodo,
    preset: config.preset,
    running: autoRunning,
    started: !!autoTimer,
    analyzed: analysed,
    skipBefore: Number(readTriage().autoSkipBefore || 0),
    pending: pending.length,
    pendingIds: pending.slice(0, 60).map((row) => row.id),
    lastRunAt: autoRuntime.lastRunAt,
    lastError: autoRuntime.lastError,
    cycles: autoRuntime.cycles,
    currentId: autoRuntime.currentId,
    lastAddedTodo: autoRuntime.lastAddedTodo,
  };
}

function markFail(id, error) {
  const data = readTriageFresh();
  data.autoFail = data.autoFail && typeof data.autoFail === 'object' ? data.autoFail : {};
  data.autoFail[id] = Date.now();
  const entries = Object.entries(data.autoFail).sort((a, b) => b[1] - a[1]).slice(0, 500);
  data.autoFail = Object.fromEntries(entries);
  if (error) autoRuntime.lastError = `${String(error).slice(0, 120)}`;
  writeTriage(data);
}

/** 跑一轮自动分诊：默认一次处理 2 条，返回本轮结果。 */
export async function runAutoTriageOnce(options) {
  const body = options || {};
  const config = autoConfig();
  if (!body.force && !config.enabled) return { ok: true, skipped: 'auto-disabled' };
  if (autoRunning) return { ok: true, skipped: 'busy' };
  autoRunning = true;
  autoRuntime.cycles += 1;
  const limit = Math.max(1, Math.min(10, Number(body.limit) || 2));
  const processed = [];
  try {
    const events = pendingEvents().slice(0, limit);
    for (const ev of events) {
      const row = ev.rows[ev.rows.length - 1];
      const ids = ev.rows.map((r) => r.id);
      // 每个事件按首条消息解析模块：不同群可能属于不同模块，预设/自动待办开关各按模块走
      const first = ev.rows[0];
      const mod = moduleStore.moduleOfChat(first.chatId, first.chatName);
      const preset = String(body.preset || mod.triagePreset || config.preset);
      autoRuntime.currentId = ids.join(',');
      try {
        const one =
          ids.length > 1
            ? await triageEvent({ ids, preset })
            : await triageMessage({ id: row.id, preset });
        if (!one.ok) {
          ids.forEach((mid) => markFail(mid, one.error));
          processed.push({ id: ids.join(','), ok: false, messages: ids.length, error: one.error });
          continue;
        }
        let todo = null;
        // 历史积压的消息只分析不建待办，避免一开功能就灌进来几十条过期待办；
        // 功能启用之后新采集到的消息才自动落待办。
        const since = autoSince();
        const stamp = Number(row.time || 0);
        const fresh = stamp && stamp >= since - AUTO_SINCE_GRACE_MS && Date.now() - stamp < AUTO_TODO_FRESH_MS;
        if (config.autoTodo && mod.autoTodo !== false && fresh && one.triage?.todo) {
          const created = commitTodo({ messageId: row.id, candidate: one.triage.todo });
          if (created.ok) {
            todo = created.todo;
            autoRuntime.lastAddedTodo = created.todo?.id || '';
          }
        }
        processed.push({ id: ids.join(','), ok: true, messages: ids.length, triage: one.triage, todo });
      } catch (error) {
        ids.forEach((mid) => markFail(mid, error?.message || String(error)));
        processed.push({ id: ids.join(','), ok: false, messages: ids.length, error: error?.message || String(error) });
      }
    }
    autoRuntime.lastRunAt = Date.now();
    if (!processed.some((row) => !row.ok)) autoRuntime.lastError = '';
    return { ok: true, processed, state: autoTriageState() };
  } finally {
    autoRunning = false;
    autoRuntime.currentId = '';
  }
}

/** 采集刚结束就催一下，别等下一个定时点。 */
export function kickAutoTriage(delayMs) {
  const wait = Number.isFinite(delayMs) ? Math.max(0, delayMs) : 1500;
  const timer = setTimeout(() => {
    runAutoTriageOnce().catch(() => {});
  }, wait);
  timer.unref?.();
  return true;
}

export function startAutoTriage() {
  if (autoTimer) return { ok: true, already: true };
  autoStartedAt = Date.now();
  autoTimer = setInterval(() => {
    runAutoTriageOnce().catch(() => {});
  }, AUTO_INTERVAL_MS);
  autoTimer.unref?.();
  kickAutoTriage(4000);
  return { ok: true, started: true };
}

export function stopAutoTriage() {
  if (autoTimer) clearInterval(autoTimer);
  autoTimer = null;
  return { ok: true };
}

/* ------------------------------------------- 业务线补析（存量消息，轻量提示词） */

let bizBackfillRunning = false;
let bizBackfillDone = 0;
let bizBackfillError = null;

export function bizBackfillState() {
  return { running: bizBackfillRunning, done: bizBackfillDone, error: bizBackfillError };
}

/** 轻量业务线判定：只问业务线，提示词很小，跑得快。 */
async function bizClassifyOne(row) {
  const labels = bizRules()
    .map((r) => r.label)
    .join(' / ');
  const prompt = [
    `判断这条飞书消息属于哪条业务线。只输出以下名字之一，不要任何其他字：${labels} / 其他`,
    `会话：${row.chatName || row.chatId}（${row.chatType === 'p2p' ? '私聊' : '群聊'}）`,
    `发信人：${row.senderName || '未知'}`,
    `正文：${String(row.text || '').slice(0, 500) || '（空）'}`,
  ].join('\n');
  const base = assistantConfig();
  const finished = await runAnalysis({
    prompt,
    preset: 'standard',
    cwd: base.cwd,
    provider: base.provider,
    model: base.model,
    title: `业务线 ${String(row.text || '').slice(0, 12)}`,
  });
  if (finished.error) throw new Error(finished.error);
  const label = String(finished.text || '')
    .trim()
    .split(/[\n,，。;]/)[0]
    .trim();
  const biz = bizFromLabel(label);
  patchFeishuMessage(row.id, { bizAi: biz.key, bizLabelAi: biz.label });
  return biz;
}

/** 存量消息补业务线：后台串行跑，立即返回；默认最近 24 条没有 bizAi 的。 */
export function runBizBackfill(input) {
  const body = input || {};
  if (bizBackfillRunning) return { ok: false, error: '已经在补析了，等它跑完' };
  const limit = Math.min(Math.max(Number(body.limit) || 24, 1), 60);
  const state = feishuState();
  const targets = (state.messages || [])
    .filter((row) => !row.bizAi)
    .slice(-limit)
    .reverse();
  if (!targets.length) return { ok: true, started: 0 };
  bizBackfillRunning = true;
  (async () => {
    for (const row of targets) {
      try {
        await bizClassifyOne(row);
        bizBackfillDone += 1;
        bizBackfillError = null;
      } catch (error) {
        // 单条失败跳过，继续下一条；把最后一条的原因露出来方便排查
        bizBackfillError = String(error && error.message ? error.message : error);
      }
    }
    bizBackfillRunning = false;
  })();
  return { ok: true, started: targets.length };
}

/* ------------------------------------------------------------ 周报 digest */

function isoWeekKey(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dayNum + 3);
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((d - firstThursday) / 86400000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export function runWeeklyDigest() {
  const now = new Date();
  const monday = new Date(now);
  monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
  monday.setHours(0, 0, 0, 0);
  const start = monday.getTime();
  const st = feishuState();
  const cache = readTriage().byMessage || {};
  const msgs = (st.messages || []).filter((r) => (r.time || 0) >= start && !r.hist);
  const byBiz = {};
  msgs.forEach((r) => {
    const key = r.bizLabel || '通用';
    byBiz[key] = byBiz[key] || { n: 0, ask: 0, p01: [] };
    byBiz[key].n += 1;
    const cat = r.category || 'other';
    if (cat === 'ask' || cat === 'bug') byBiz[key].ask += 1;
    const one = cache[r.id] || {};
    const u = one.urgency || one.u || '';
    if ((u === 'P0' || u === 'P1') && byBiz[key].p01.length < 6) {
      byBiz[key].p01.push(`- [${u}] ${one.summary || String(r.text || '').slice(0, 60)}（${r.chatName || ''}）`);
    }
  });
  const todos = readTodos().todos || [];
  const doneThisWeek = todos.filter((t) => (t.status === 'done' || t.done) && Date.parse(t.completedAt || t.updatedAt || '') >= start);
  const lines = [];
  lines.push(`# 周报 ${isoWeekKey(now)}（${monday.getMonth() + 1}/${monday.getDate()} – ${now.getMonth() + 1}/${now.getDate()}）`);
  lines.push('');
  lines.push(`本周消息 ${msgs.length} 条 · 完成待办 ${doneThisWeek.length} 条`);
  lines.push('');
  Object.entries(byBiz)
    .sort((a, b) => b[1].n - a[1].n)
    .forEach(([biz, one]) => {
      lines.push(`## ${biz}（${one.n} 条，问题类 ${one.ask}）`);
      one.p01.forEach((l) => lines.push(l));
      lines.push('');
    });
  if (doneThisWeek.length) {
    lines.push('## 本周完成待办');
    doneThisWeek.slice(0, 20).forEach((t) => lines.push(`- ${t.text || ''}`));
    lines.push('');
  }
  const note = `周报-${isoWeekKey(now)}`;
  saveNote(note, lines.join('\n'));
  return { ok: true, note, messages: msgs.length, todos: doneThisWeek.length };
}

export function maybeAutoDigest() {
  const now = new Date();
  if (now.getDay() !== 5 || now.getHours() < 17) return null;
  const key = isoWeekKey(now);
  const data = readTriageFresh();
  if (data.digestWeek === key) return null;
  const result = runWeeklyDigest();
  data.digestWeek = key;
  writeTriage(data);
  return result;
}

/**
 * 把 dup 合并进 primary：出处并入 sources、bump 累加、优先级按次数升，并把消息 todoId 重指到 primary。
 * 重复项不再软删除留存（cancelled 会堆在「已完成」视图里），只打 `_drop` 标记，
 * 由 dedupeTodos 在 saveTodos 前按 id 从 todos 数组里过滤掉。
 */
function mergeTodoInto(primary, dup) {
  primary.sources = Array.isArray(primary.sources) ? primary.sources : [];
  const pushOne = (s) => {
    if (s && s.messageId && primary.id !== s.messageId && !primary.sources.some((x) => x && x.messageId === s.messageId) && primary.source?.messageId !== s.messageId) {
      primary.sources.push(s);
    }
  };
  pushOne(dup.source);
  (Array.isArray(dup.sources) ? dup.sources : []).forEach(pushOne);
  const steps = 1 + Number(dup.bump || 0);
  primary.bump = Number(primary.bump || 0) + steps;
  primary.priority = escalatePriority(primary.priority, steps);
  primary.updatedAt = new Date().toISOString();
  dup._drop = true;
  if (dup.source && dup.source.messageId) patchFeishuMessage(dup.source.messageId, { todoCreated: true, todoId: primary.id });
  (Array.isArray(dup.sources) ? dup.sources : []).forEach((s) => {
    if (s && s.messageId) patchFeishuMessage(s.messageId, { todoCreated: true, todoId: primary.id });
  });
}

/**
 * 存量待办去重：先启发式（包含/共享单号/高相似）分组，剩下的交给一次 AI 判断语义同事项。
 * 合并后保留最早一条为主，被合并的重复项硬删除（出处/计数/优先级并入主待办后不再留存）。
 */
export async function dedupeTodos() {
  const { todos } = readTodos();
  const open = todos.filter((t) => t.status !== 'done' && t.status !== 'cancelled' && !t.done);
  if (open.length < 2) return { ok: true, merged: 0, removed: 0, groups: [] };

  const groups = [];
  const taken = {};
  const byId = {};
  todos.forEach((t) => {
    byId[t.id] = t;
  });

  // 第一轮：AI 语义分组（一次会话看全部未完成待办，表述不同/跟进/重复提交都算同一件事）
  if (open.length <= 60) {
    const lines = open.map((t) => `- ${t.id} | ${t.text || ''} | ${String(t.summary || '').slice(0, 60)}`);
    const prompt = [
      '下面是若干条待办（id | 标题 | 摘要）。把"其实是同一件事"的待办分成组（表述不同、后续跟进、重复提交都算同一件事；拿不准就不要组）。',
      '只输出 JSON，格式：{"groups":[["id1","id2"],...]}；没有任何同事项组就输出 {"groups":[]}。',
      ...lines,
    ].join('\n');
    try {
      const base = assistantConfig();
      const finished = await runAnalysis({
        prompt,
        preset: 'standard',
        cwd: base.cwd,
        provider: base.provider,
        model: base.model,
        title: '待办去重分组',
      });
      if (!finished.error) {
        const raw = String(finished.text || '');
        const jsonMatch = raw.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          (Array.isArray(parsed.groups) ? parsed.groups : []).forEach((g) => {
            const clean = (Array.isArray(g) ? g : []).filter((id, pos) => byId[id] && !taken[id] && (g || []).indexOf(id) === pos);
            if (clean.length > 1) {
              clean.forEach((id) => {
                taken[id] = true;
              });
              groups.push(clean);
            }
          });
        }
      }
    } catch (error) {
      // AI 分组失败还有启发式兜底
    }
  }

  // 第二轮：启发式补漏（包含关系 / 共享单号 / 高相似）
  for (let i = 0; i < open.length; i++) {
    if (taken[open[i].id]) continue;
    const group = [open[i]];
    taken[open[i].id] = true;
    for (let j = i + 1; j < open.length; j++) {
      if (taken[open[j].id]) continue;
      if (isSameTodoTitle(open[i].text, open[j].text) || sharesCode(open[i].text || '', open[j].text || '')) {
        group.push(open[j]);
        taken[open[j].id] = true;
      }
    }
    if (group.length > 1) groups.push(group.map((t) => t.id));
  }

  if (!groups.length) return { ok: true, merged: 0, removed: 0, groups: [] };
  // 只动未完成的重复项；已完成的待办不在 open 里，天然不会被合并删除。
  const dropIds = new Set();
  groups.forEach((ids) => {
    const members = ids.map((id) => byId[id]).filter(Boolean);
    if (members.length < 2) return;
    members.sort((a, b) => Date.parse(a.createdAt || '') - Date.parse(b.createdAt || ''));
    const primary = members[0];
    members.slice(1).forEach((dup) => {
      mergeTodoInto(primary, dup);
      dropIds.add(dup.id);
    });
  });
  const kept = todos.filter((t) => !dropIds.has(t.id));
  saveTodosWithModule(kept);
  return { ok: true, merged: groups.length, removed: dropIds.size, groups };
}

// 存量待办业务线回填：早期创建的待办没有 biz/bizLabel，按来源消息的有效业务线补齐，
// 让侧栏业务线筛选真正能区分（否则全堆在「通用」）。
export function backfillTodoBiz() {
  const data = readTodos();
  const todos = data.todos || [];
  const byId = {};
  (allMessages() || []).forEach((m) => { byId[m.id] = m; });
  const rules = bizRules();
  let changed = 0;
  todos.forEach((t) => {
    if (t.bizLabel) return;
    const src = t.source || {};
    const m = byId[src.messageId || ''];
    let key = '';
    let label = '';
    if (m && m.bizAi) { key = m.bizAi; label = m.bizLabelAi || m.bizAi; }
    else {
      const b = bizOfChat((m && m.chatName) || src.chatName || '', rules);
      key = b.key; label = b.label;
    }
    if (label) { t.biz = key; t.bizLabel = label; changed += 1; }
  });
  if (changed) saveTodosWithModule(todos);
  return { ok: true, changed };
}

/**
 * 存量无来源待办回填：AI 分诊跑完时源消息可能已滑出最近 400 条窗口，
 * commitTodo 找不到 row → 待办丢失 source/module。用 triage.byMessage[].todo.title 与待办 text 做相似匹配补回。
 * 幂等：只处理 module 与 source 都为空的 aiExtracted 未完成待办。
 */
export function backfillTodoSource() {
  const { todos } = readTodos();
  const triage = readTriage();
  const byMessage = triage.byMessage || {};
  const candidates = [];
  for (const [mid, row] of Object.entries(byMessage)) {
    const title = String(row?.todo?.title || '').trim();
    if (title) candidates.push({ mid, title });
  }
  const all = allMessages();
  const msgById = new Map();
  for (const m of all) msgById.set(m.id, m);
  let changed = 0;
  for (const t of todos) {
    if (!t || t.status === 'done' || t.status === 'cancelled') continue;
    if (t.module || t.source) continue;
    if (!t.aiExtracted) continue;
    const hit = candidates.find((c) => isSameTodoTitle(c.title, t.text));
    if (!hit) continue;
    const row = msgById.get(hit.mid);
    const triageRow = byMessage[hit.mid] || {};
    let mod = { id: 'general' };
    if (row) mod = resolveTodoModule(row);
    else {
      const biz = String(triageRow.biz || '');
      const hitMod = moduleStore.read().modules.find((m) => m.id === biz && m.enabled !== false);
      if (hitMod) mod = hitMod;
    }
    if (row) t.source = sourceOfRow(row);
    t.module = mod && mod.id !== 'general' ? mod.id : '';
    t.biz = row ? String(row.bizAi || triageRow.biz || '') : String(triageRow.biz || '');
    t.bizLabel = row ? String(row.bizLabelAi || '') : String(triageRow.bizLabel || '');
    t.cat = t.cat || String(triageRow.category || '');
    t.updatedAt = new Date().toISOString();
    changed += 1;
  }
  if (changed) saveTodosWithModule(todos);
  return { ok: true, changed };
}

/** 会话归纳：把会话转录交给分析专员，产出 类型/总结/申请清单/进展/业务线，按事件数缓存。 */
export async function analyzeSession(input) {
  const body = input || {};
  const sessionId = String(body.sessionId || '');
  const transcript = String(body.transcript || '').slice(0, 24000);
  const eventCount = Number(body.eventCount || 0);
  if (!sessionId) return { ok: false, error: '缺少会话 id' };
  if (!transcript.trim()) return { ok: false, error: '这个会话还没有内容可归纳' };
  const cached = getSessionCache(sessionId);
  if (cached && !body.force && Number(cached.eventCount || 0) === eventCount && cached.summary) {
    return { ok: true, analysis: cached.summary, cached: true };
  }
  const routing = analystRouting(ANALYST_PRESET_ID) || {};
  const base = assistantConfig();
  const finished = await runAnalysis({
    prompt: '请归纳下面这个工作会话：\n\n' + transcript,
    preset: ANALYST_PRESET_ID,
    systemPrompt: SESSION_SYSTEM_PROMPT,
    cwd: base.cwd,
    provider: routing.provider || base.provider,
    model: routing.model || base.model,
    title: '会话归纳 ' + sessionId.slice(0, 16),
  });
  if (finished.error) return { ok: false, error: finished.error };
  const parsed = parseLooseJson(finished.text);
  if (!parsed) return { ok: false, error: 'AI 返回的不是 JSON，重试一次', raw: String(finished.text || '').slice(0, 600) };
  const analysis = {
    type: String(parsed.type || '其他').slice(0, 24),
    summary: String(parsed.summary || '').slice(0, 400),
    requests: Array.isArray(parsed.requests) ? parsed.requests.map((r) => String(r).slice(0, 160)).filter(Boolean).slice(0, 30) : [],
    outcome: String(parsed.outcome || '').slice(0, 160),
    biz: String(parsed.biz || '通用').slice(0, 24),
  };
  try { setSessionCache(sessionId, eventCount, analysis); } catch { /* 缓存失败不影响 */ }
  return { ok: true, analysis };
}

/** 事项专区：模块内已分诊消息/事件 → 要点卡片（重要优先）。 */
export function listItems(moduleId, limit = 200) {
  return listItemsPage({ module: moduleId, limit }).items;
}
/**
 * 事项列表分页：listItems 的全量版本 + facet 计数 + 切片。
 * - 保留 listItems 的折叠（事件/话题只出最新一条）与重要优先排序
 * - filter=important / hasTodo=1 先在服务端筛，计数也用服务端 temp 结果（预览=列表实际）
 * - 不传 page 返回前 limit 条（limit 默认 200，兼容旧调用）；传 page 时按 pageSize（默认 30，上限 100）
 */
/** 噪声要点：无实质内容的摘要（纯编号/寒暄/仅截图无文字/无上下文），不进入「可行动」视图。 */
function isNoiseItem(row) {
  const s = String((row && row.summary) || '');
  if (!s.trim()) return true;
  if (/没有(说明|上下文|具体|文字)|无任何文字|仅发了|只发了|无具体|没有具体/.test(s)) return true;
  if (/^(你好|您好|hi|hello|ok|好的|收到|谢谢)[\s!！。.~]*$/i.test(s.trim())) return true;
  if (/^[\d\s,，.、-]+$/.test(s.trim())) return true;
  return false;
}

/**
 * 各模块事项数（折叠后口径与 listItems(moduleId).length 一致），一趟扫描算完。
 * /state 的 buildModuleStats 用它替换「每个启用模块各调一次 listItems」——旧实现对分诊的
 * ≤800 条消息重复做 6 遍 enrichedMessagesByIds，实测 /state ~216ms；这里只做一遍。
 */
export function itemCountsByModule() {
  const byMessage = readTriage().byMessage || {};
  const triagedIds = Object.keys(byMessage);
  const counts = {};
  if (!triagedIds.length) return counts;
  const sourceRows = enrichedMessagesByIds(triagedIds).slice().reverse();
  // 折叠按模块分别做（listItemsPage 先按模块过滤再 seenEvent，跨模块的同事件 key 互不占用）
  const seenByModule = new Map();
  for (const row of sourceRows) {
    const t = byMessage[row.id];
    if (!t) continue;
    const mod = row.module || 'general';
    let seen = seenByModule.get(mod);
    if (!seen) {
      seen = new Set();
      seenByModule.set(mod, seen);
    }
    const key = (Array.isArray(t.eventIds) && t.eventIds.length) ? t.eventIds[0] : (row.rootId || row.parentId || row.id);
    if (seen.has(key)) continue;
    seen.add(key);
    counts[mod] = (counts[mod] || 0) + 1;
  }
  return counts;
}

export function listItemsPage(input = {}) {
  const params = input || {};
  const moduleId = String(params.module || '');
  const filter = ['important', 'todo', 'actionable'].includes(params.filter) ? params.filter : 'all';
  const hasTodoGiven = params.hasTodo === true || params.hasTodo === '1' || params.hasTodo === 'true';
  const importantGiven = params.important === true || params.important === '1' || params.important === 'true';
  const limit = Number.isFinite(Number(params.limit)) && Number(params.limit) > 0 ? Math.floor(Number(params.limit)) : 200;
  const pageGiven = params.page !== undefined && params.page !== null && params.page !== '' && Number.isFinite(Math.floor(Number(params.page)));
  // 老调用（不传 page）保持旧语义：只扫最近 limit 条再排序；分页调用才需要全量
  const scanCap = pageGiven || params.id ? Infinity : limit;
  const byMessage = readTriage().byMessage || {};
  // 只给已分诊的消息补展示字段（≤800 条），不为 2 万条全量消息建一遍 feishuState
  const triagedIds = Object.keys(byMessage);
  const sourceRows = enrichedMessagesByIds(triagedIds).slice().reverse();
  const seenEvent = new Set();
  const out = [];
  for (const row of sourceRows) {
    const mod = row.module || 'general';
    if (moduleId && mod !== moduleId) continue;
    if (params.id && row.id !== String(params.id)) continue;
    const t = byMessage[row.id];
    if (!t) continue;
    // 折叠键：事件级分诊优先按事件（eventIds[0]）折叠，避免同一讨论被拆成多张卡；
    // 单条分诊（无 eventIds）仍按话题 rootId/parentId/id 折叠。倒序遍历，首次遇到即事件里最新一条。
    const key = (Array.isArray(t.eventIds) && t.eventIds.length) ? t.eventIds[0] : (row.rootId || row.parentId || row.id);
    if (seenEvent.has(key)) continue;
    seenEvent.add(key);
    out.push({
      messageId: row.id, chatId: row.chatId, chatName: row.chatName, chatType: row.chatType,
      time: Number(row.time || 0), link: row.link || '', senderName: row.senderName || '',
      summary: t.summary || '', category: t.category || 'other', categoryLabel: t.categoryLabel || '其他',
      urgency: t.urgency || 'P2', reason: t.reason || '', biz: t.biz || mod, bizLabel: t.bizLabel || '',
      scene: t.scene || '其他', todoId: row.todoId || '', watch: !!row.watch,
      important: t.urgency === 'P0' || t.urgency === 'P1' || ['bug', 'need', 'ask'].includes(t.category),
    });
    if (out.length >= scanCap) break;
  }
  const sorted = out.sort((a, b) => (b.important - a.important) || (b.time - a.time));
  // facet 计数在过滤前算：切过滤时标签数字不跟着缩
  const counts = { important: 0, all: sorted.length, todo: 0, actionable: 0 };
  for (const row of sorted) {
    if (row.important) counts.important += 1;
    if (row.todoId) counts.todo += 1;
    if ((row.todoId || row.important) && !isNoiseItem(row)) counts.actionable += 1;
  }
  let rows = sorted;
  if (filter === 'important' || importantGiven) rows = rows.filter((row) => !!row.important);
  if (filter === 'todo' || hasTodoGiven) rows = rows.filter((row) => !!row.todoId);
  if (filter === 'actionable') rows = rows.filter((row) => (row.todoId || row.important) && !isNoiseItem(row));
  if (!pageGiven) return { ok: true, items: rows.slice(0, limit), rows: rows.slice(0, limit), total: rows.length, page: 0, pageSize: rows.length || 1, counts };
  const pageSizeRaw = Math.floor(Number(params.pageSize));
  const rawPage = Math.floor(Number(params.page));
  const pageSize = Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 ? Math.min(100, pageSizeRaw) : 30;
  const total = rows.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(0, rawPage), pages - 1);
  const sliced = rows.slice(page * pageSize, page * pageSize + pageSize);
  return { ok: true, items: sliced, rows: sliced, total, page, pageSize, counts };
}

