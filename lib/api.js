/**
 * 工作台的本机 API：网址导航、待办、笔记、保险箱都要能持久化，
 * 而浏览器端拿不到宿主文件系统，所以由这里注册一组同源 HTTP 路由。
 *
 * 路径前缀 `/ai-workbench/api`（不占用 `/plugins` 前缀，避免和插件 bundle 的路由抢路径）。
 * 只信任本机回环来源；请求体限制 1MB。
 */
import fs from 'node:fs';

import {
  deleteNote,
  listNotes,
  lockVault,
  paths,
  readLinks,
  readNote,
  readTodos,
  readVaultItems,
  saveLinks,
  saveNote,
  saveVaultItems,
  unlockVault,
  vaultStatus,
} from './store.js';
import {
  assistantConfig,
  buildPrompt,
  discardDraft,
  feishuState,
  feishuSummary,
  fetchMediaBuffer,
  getChatMembers,
  historyState,
  listDrafts,
  logoutUser,
  markFeishuSeen,
  pollFeishuNow,
  pollUserLogin,
  readDrafts,
  queryMessages,
  repairMedia,
  runHistoryBackfill,
  saveFeishuConfig,
  sendDraft,
  sendCardToChat,
  setAfterPoll,
  autoCloseByMyReplies,
  ensureThreadContext,
  takeThreadFixedIds,
  allMessages,
  clarifyCard,
  startFeishuCollector,
  startUserLogin,
  stopFeishuCollector,
  todoNotifyCard,
  resultReviewCard,
  upsertDraft,
  userStatus,
} from './feishu.js';
import { loopStore, parseDecision } from './action-loop.js';
import { getTask, listPresets, listTasks, runAgentTask } from './agent-bridge.js';
import {
  addRule,
  autoTriageState,
  clearTriage,
  kickAutoTriage,
  runAutoTriageOnce,
  startAutoTriage,
  stopAutoTriage,
  removeRule,
  commitTodo,
  createTodo,
  deleteTodo,
  confirmQueueItem,
  listTodos,
  listTriage,
  readRules,
  resetAutoBaseline,
  stats as todoStats,
  triageBatch,
  triageMessage,
  triageSummaryMap,
  runBizBackfill,
  bizBackfillState,
  correctTriage,
  maybeAutoDigest,
  dropTriageCache,
  runWeeklyDigest,
  updateTodo,
  dedupeTodos,
  backfillTodoBiz,
  analyzeSession,
  listItems,
  listItemsPage,
  queryTodoList,
  saveTodosWithModule,
  todoModuleId,
  setTodoHook,
} from './triage.js';
import { migrateFromJson, searchMessages, searchTodos, dbStats } from './db.js';
import { readSessionEvents } from './session-feed.js';
import { moduleStore } from './modules.js';
import { notifyBotState, readNotifyCreds, restartNotifyBot, startNotifyBot, stopNotifyBot } from './notify-bot.js';

const BASE = '/ai-workbench/api';
const MAX_BODY = 1024 * 1024;

// 历史失败动作的模块归属修复只跑一次（进程级）：注册/重建 API 时都不再重复扫描重试。
let loopModuleRepairDone = false;

function isTrusted(req) {
  const remote = req.socket?.remoteAddress ?? req.remoteAddress ?? '';
  return remote === '::1' || /^127\./.test(remote) || /^::ffff:127\./i.test(remote);
}

async function readBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY) throw new Error('请求体太大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

// ---------------------------------------------------------------- 网站图标
// 浏览器直连别家网站取 favicon 会被 ORB / 跨域拦掉（内网系统还会 302 到登录页），
// 所以由宿主去取一次、缓存在内存里，前端只认我们自己的地址。
// 同一个站点只取一次：缓存按 origin 记账，链接再多也不会把请求打爆。

const ICON_CACHE = new Map();
const ICON_OK_TTL = 6 * 60 * 60 * 1000;
const ICON_BAD_TTL = 30 * 60 * 1000;
const ICON_MAX = 256 * 1024;

function originOf(pageUrl) {
  try {
    const parsed = new URL(String(pageUrl));
    if (!/^https?:$/.test(parsed.protocol)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** 内网地址拿不到公共图标库，只试站点自己。 */
function isPrivateHost(origin) {
  const host = new URL(origin).hostname;
  if (/^(localhost|127\.|0\.0\.0\.0)/.test(host)) return true;
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return true;
  if (/\.(local|lan|internal|corp)$/i.test(host)) return true;
  return false;
}

function iconCandidates(origin) {
  const host = new URL(origin).hostname;
  const list = [origin + '/favicon.ico', origin + '/favicon.png', origin + '/apple-touch-icon.png'];
  if (!isPrivateHost(origin)) {
    list.push('https://icons.duckduckgo.com/ip3/' + host + '.ico');
    list.push('https://www.google.com/s2/favicons?sz=64&domain=' + host);
  }
  return list;
}

async function grabIcon(url) {
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(3000),
    headers: { accept: 'image/*,*/*;q=0.8', 'user-agent': 'Mozilla/5.0 (ai-workbench)' },
  });
  if (!response.ok) return null;
  const type = String(response.headers.get('content-type') ?? '').toLowerCase();
  if (!type.startsWith('image/')) return null;
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length || buffer.length > ICON_MAX) return null;
  return { data: buffer, type: type.includes('svg') ? 'image/svg+xml' : type };
}

async function fetchIcon(pageUrl) {
  const origin = originOf(pageUrl);
  if (!origin) return null;
  const hit = ICON_CACHE.get(origin);
  if (hit && Date.now() - hit.at < (hit.value ? ICON_OK_TTL : ICON_BAD_TTL)) return hit.value;

  let value = null;
  // 几个候选一起问，谁先给图用谁；全挂就当这个站没有图标。
  const settled = await Promise.allSettled(iconCandidates(origin).map(grabIcon));
  for (const row of settled) {
    if (row.status === 'fulfilled' && row.value) {
      value = row.value;
      break;
    }
  }
  ICON_CACHE.set(origin, { at: Date.now(), value });
  return value;
}

function sendIcon(res, icon) {
  res.writeHead(200, {
    'content-type': icon.type,
    'content-length': icon.data.length,
    'cache-control': 'public, max-age=86400',
  });
  res.end(icon.data);
}

const LOOP_ACTIVE_STATES = new Set(['notified', 'running', 'clarifying', 'reviewing', 'failed']);

/**
 * 各模块权威计数：客户端角标/磁贴/下拉/视图标签统一读这一份，不再各自按列表重算。
 * 形状：{ [moduleId]: { unread, open, done, items, loop }, all: {...} }，all 为各模块求和。
 * - unread：feishuSummary().moduleCounts（消息未读，已按有效模块提升）
 * - open/done：readTodos() 按持久化的 todo.module 分组（空归 general；老数据无 module 时按 biz 兜底）
 * - items：listItems(moduleId).length（各启用模块 + general）
 * - loop：loopStore 中活跃态动作数（notified/running/clarifying/reviewing/failed）
 */
function buildModuleStats(feishu) {
  const reg = moduleStore.read();
  const out = {};
  const ensure = (id) => {
    if (!out[id]) out[id] = { unread: 0, open: 0, done: 0, items: 0, loop: 0 };
    return out[id];
  };
  for (const mod of reg.modules) if (mod.enabled) ensure(mod.id);
  ensure('general');
  const moduleIds = new Set(reg.modules.filter((mod) => mod.enabled).map((mod) => mod.id));
  for (const [id, n] of Object.entries((feishu && feishu.moduleCounts) || {})) {
    ensure(id).unread += Number(n) || 0;
  }
  // open/done：待办模块归属优先 module（saveTodosWithModule 已补齐），老数据缺失时按 biz 兜底
  for (const todo of readTodos().todos || []) {
    const explicit = todoModuleId(todo);
    const biz = String(todo.biz || '');
    const id = explicit || (biz && moduleIds.has(biz) ? biz : 'general');
    const bucket = ensure(id);
    if (todo.status === 'done' || todo.done) bucket.done += 1;
    else if (todo.status !== 'cancelled') bucket.open += 1;
  }
  // items：直接复用 listItems(moduleId).length（口径与事项区一致；模块数通常很少，按模块各算一次）
  for (const id of Object.keys(out)) {
    try {
      out[id].items = listItems(id).length;
    } catch {
      out[id].items = 0; // 事项统计失败不影响其它计数
    }
  }
  for (const action of loopStore.read().actions || []) {
    if (!LOOP_ACTIVE_STATES.has(action.state)) continue;
    ensure(action.module || 'general').loop += 1;
  }
  const all = { unread: 0, open: 0, done: 0, items: 0, loop: 0 };
  for (const one of Object.values(out)) {
    for (const key of Object.keys(all)) all[key] += Number(one[key]) || 0;
  }
  out.all = all;
  return out;
}

/** 一份总览：首页一次拿全，少发几次请求。 */
function state() {
  const feishu = feishuSummary();
  return {
    links: readLinks().links,
    todos: readTodos().todos,
    notes: listNotes().notes,
    vault: vaultStatus(),
    feishu,
    moduleStats: buildModuleStats(feishu),
    modules: moduleStore.read(),
    root: paths.root,
  };
}

/**
 * 把宿主里正在跑的 AI 任务合并进草稿视图：
 * 跑着的显示实时文本，刚跑完的落盘并转成「待确认」。
 */
function withTasks(drafts) {
  return drafts.map((draft) => {
    const task = getTask(draft.taskId);
    if (!task) return draft;
    if (task.status === 'running') {
      return { ...draft, liveText: task.text || '', liveStatus: 'running' };
    }
    if (task.status === 'error') {
      return { ...draft, liveStatus: 'error', error: task.error || '处理失败' };
    }
    if (task.status === 'done' && draft.status === 'running') {
      return upsertDraft({ ...draft, text: task.text || '', status: 'pending', finishedAt: Date.now() });
    }
    if (task.status === 'done' && draft.status === 'pending' && !draft.text) {
      return { ...draft, text: task.text || '' };
    }
    return draft;
  });
}

/**
 * 注册工作台 API。
 * @param {import('@deepseek-ai/dsh-host-webserver').WebServer} webServer
 * @returns {() => void} disposer
 */
export function registerWorkbenchApi(webServer) {
  // 飞书收集器跟着宿主生命周期走：插件启用就开始轮询（enabled 才是总开关）
  startFeishuCollector();
  // 独立通知 bot（交互卡片）：有凭证才起长连接，没配静默跳过，失败只记 error
  startNotifyBot().catch(function () {
    /* 通知 bot 起不来不影响采集与其余功能 */
  });
  startAutoTriage(); // 新消息入库即自动分诊 + 自动生成待办
  try {
    backfillTodoBiz(); // 存量待办按来源消息补业务线，侧栏筛选才有意义
  } catch {
    /* 回填失败不影响启动 */
  }
  try {
    migrateFromJson(); // 首次把既有 JSON 迁进 SQLite 检索库
  } catch {
    /* 迁移失败不影响启动 */
  }
  try {
    // 旧默认 standard 升级为分析专员（用户若手动选过别的预设则保留）
    if ((feishuState().config || {}).triagePreset === 'standard') {
      saveFeishuConfig({ triagePreset: 'workbench-analyst' });
    }
  } catch {
    /* 预设迁移失败不影响启动 */
  }
  setAfterPoll(function () {
    try {
      const fixed = takeThreadFixedIds();
      if (fixed.length) dropTriageCache(fixed); // 补到被引用原消息后，旧结论作废重析
    } catch {
      /* 纠错回流失败不影响采集 */
    }
    try {
      maybeAutoDigest(); // 周五 17 点后每周一轮自动生成周报 digest
    } catch {
      /* 周报失败不影响采集 */
    }
    try {
      autoCloseByMyReplies().catch(function () {
        /* 自动关闭失败不影响采集 */
      });
    } catch {
      /* 自动关闭失败不影响采集 */
    }
    try {
      scanLoopReplies().catch(function () {
        /* 通知群回复扫描失败不影响采集 */
      });
    } catch {
      /* 通知群回复扫描失败不影响采集 */
    }
  });

  /* ------------------------------------------------ 飞书处理闭环编排
   * 待办 → 通知群卡片（确认）→ 起 AI 会话 → 处理完发审阅卡 → 回复确认 → 发回原会话。
   * 状态机在 action-loop.js，本段只做收发与推进；飞书调用失败一律记 action.error 不冒泡。
   */

  /**
   * 通知群发新待办卡片；模块未开闭环 / 就是 general / 没配通知群都直接跳过。
   * 模块取自待办持久化的 todo.module：commitTodo 时已按「绑定 > 群名关键词 > AI 业务线」解析过一次，
   * 这里不再二次 moduleOfChat，否则 QHR 这类没绑定群、群名又不含关键词的模块会漂移成 general。
   */
  async function notifyTodo(todo, row) {
    const reg = moduleStore.read();
    if (!reg.notifyChat) return;
    const src = todo.source || {};
    const moduleId = todoModuleId(todo);
    const mod = moduleId ? reg.modules.find((m) => m.id === moduleId) : null;
    if (!mod || !mod.loop || mod.id === 'general') return;
    const action = loopStore.create({
      todoId: todo.id,
      module: mod.id,
      messageId: src.messageId || row?.id || '',
      chatId: reg.notifyChat,
    });
    if (action.cardMessageId) return; // 已通知过（同一待办不重复发卡）
    if (action.state !== 'notified') return; // 工作台已手动发起过，不再补发确认卡
    try {
      const cardId = await sendCardToChat(reg.notifyChat, todoNotifyCard(todo, mod, action.id));
      loopStore.patch(action.id, { cardMessageId: cardId, cardSentAt: Date.now() });
    } catch (error) {
      loopStore.patch(action.id, { error: String((error && error.message) || error) });
    }
  }
  // triage 不 import api，用回调注入，避免循环依赖
  setTodoHook(function (todo, row) {
    notifyTodo(todo, row).catch(function () {
      /* 通知卡片失败不影响待办落库 */
    });
  });

  /**
   * 历史失败动作归属修复（一次性）：
   * 早期待办没存模块，闭环拿 standard 预设跑 QHR 而失败，action.module 也落成空。
   * 这里按 todoId 找到待办，用 待办持久化 module > 待办 biz（仅启用模块）> 来源消息 moduleOfChat 补出模块，
   * patch 回 action 后按补好的模块预设重试（startAction 内部会再兜一次 todo.module）。
   * 只处理 todo 仍存在的动作；失败只记 error 不冒泡，且模块级标志保证一个进程只跑一次。
   */
  async function repairLegacyLoopModules() {
    if (loopModuleRepairDone) return { ok: true, skipped: true };
    loopModuleRepairDone = true;
    const reg = moduleStore.read();
    const enabled = new Set(reg.modules.filter((m) => m.enabled).map((m) => m.id));
    const todos = listTodos();
    const retry = [];
    for (const action of loopStore.list()) {
      if (action.state !== 'failed' || action.module) continue;
      const todo = todos.find((t) => t.id === action.todoId);
      if (!todo) continue; // 待办已删：没有归属可修，也不该重试
      const src = todo.source || {};
      let moduleId = String(todoModuleId(todo) || '');
      if (!moduleId && todo.biz && enabled.has(String(todo.biz))) moduleId = String(todo.biz);
      if (!moduleId) {
        const mod = moduleStore.moduleOfChat(src.chatId, src.chatName);
        if (mod && mod.id !== 'general' && enabled.has(mod.id)) moduleId = mod.id;
      }
      if (!moduleId) continue; // 仍归不到具体模块：保持原样，别用错预设再失败一次
      try {
        loopStore.patch(action.id, { module: moduleId, error: '' });
      } catch {
        continue;
      }
      retry.push({ ...action, module: moduleId });
    }
    for (const action of retry) {
      try {
        await startAction(action);
      } catch (error) {
        try {
          loopStore.patch(action.id, { error: String((error && error.message) || error) });
        } catch {
          /* 状态已变，忽略 */
        }
      }
    }
    return { ok: true, repaired: retry.length };
  }
  const repairTimer = setTimeout(function () {
    repairLegacyLoopModules().catch(function () {
      /* 历史修复失败不影响启动 */
    });
  }, 3000);
  repairTimer.unref?.();

  /* ------------------------------------------------ 澄清问题（running ⇄ clarifying）
   * QHR 等预设的 SOP 会调 ask_user_question 澄清；这里把问题发到通知群，
   * 等 owner 回复后把答案喂回 agent。等待必须短于 agent-bridge 的 10 分钟任务超时。
   */
  const CLARIFY_TIMEOUT_MS = 8 * 60 * 1000;
  const CLARIFY_POLL_MS = 3000;
  const CLARIFY_FALLBACK = '用户未回复，按最可能假设继续并在答复中列出假设';

  /** 兜底答案：每个问题都要求按假设继续并列出假设。 */
  function clarifyFallback(questions) {
    return questions.map((q) => ({ id: q.id, selected: [], custom: CLARIFY_FALLBACK }));
  }

  /**
   * 把第一道澄清问题发到通知群并等 owner 回复，返回完整答案数组（每个问题一项）。
   * 返回 null 表示不认领：交回下一个 answerer（没有就 NO_PROVIDER，由 systemPrompt 兜底）。
   * 同一 action 的并发提问串行化：pendingQuestion 只有一个槽位。
   */
  const clarifyChains = new Map();
  function askClarification(actionId, questions, signal, mod) {
    const prev = clarifyChains.get(actionId) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => askClarificationOnce(actionId, questions, signal, mod));
    const tail = run.catch(() => {});
    clarifyChains.set(actionId, tail);
    tail.then(() => {
      if (clarifyChains.get(actionId) === tail) clarifyChains.delete(actionId);
    });
    return run;
  }

  async function askClarificationOnce(actionId, questions, signal, mod) {
    const list = Array.isArray(questions) ? questions : [];
    let latest = loopStore.get(actionId);
    if (!latest || !latest.chatId) return null; // 没配通知群（工作台手动发起）：不阻塞，走兜底
    if (!list.length) return null;
    // agent 可能在 startAction 转 running 之前就问：先把待确认/失败推进到 running 再转 clarifying
    if (latest.state === 'notified' || latest.state === 'failed') {
      try {
        latest = loopStore.transition(actionId, 'running', {});
      } catch {
        return null;
      }
    }
    if (!latest || !['running', 'clarifying'].includes(latest.state)) return null; // 已被丢弃/别的路径推进
    // 卡片列出全部问题；回复只对应第一题，其余问题让 agent 按兜底文案继续（飞书一条文本只装一个答案槽）
    const primary = list[0] || {};
    const first = { ...primary, id: primary.id || 'q1', question: primary.question || '' };
    let cardId = '';
    try {
      cardId = await sendCardToChat(latest.chatId, clarifyCard(list, { name: mod?.name || mod?.id || 'AI 工作台' }));
    } catch {
      return null; // 发卡失败就当没这个能力，别把任务卡住
    }
    try {
      loopStore.transition(actionId, 'clarifying', {
        cardMessageId: cardId,
        cardSentAt: Date.now(),
        pendingQuestion: { questions: [first] },
        pendingAnswer: null,
        clarifyReplyId: '',
      });
    } catch {
      return null;
    }
    const deadline = Date.now() + CLARIFY_TIMEOUT_MS;
    let answers = null;
    try {
      while (Date.now() < deadline) {
        if (signal?.aborted) break;
        const current = loopStore.get(actionId);
        if (current?.pendingAnswer) {
          answers = current.pendingAnswer;
          break;
        }
        if (current && current.state !== 'clarifying') break; // 被丢弃或已被推进，别再空等
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, CLARIFY_POLL_MS);
          timer.unref?.();
        });
      }
    } finally {
      // clarifying → running（用最新状态判断，状态已变就只清字段不转移）
      try {
        const current = loopStore.get(actionId);
        if (current && current.state === 'clarifying') {
          loopStore.transition(actionId, 'running', { pendingQuestion: null, pendingAnswer: null });
        } else if (current && (current.pendingQuestion || current.pendingAnswer)) {
          loopStore.patch(actionId, { pendingQuestion: null, pendingAnswer: null });
        }
      } catch {
        /* 状态已变，忽略 */
      }
    }
    if (Array.isArray(answers) && answers.length) {
      // 答案只覆盖第一题，把其余问题补齐（agent 侧按 id 逐题取答案）
      const answered = new Map(answers.map((a) => [String(a && a.id), a]));
      return list.map((q, i) => {
        const id = String(q?.id || 'q' + (i + 1));
        return answered.get(id) || { id, selected: [], custom: CLARIFY_FALLBACK };
      });
    }
    return clarifyFallback(list.map((q, i) => ({ id: String(q?.id || 'q' + (i + 1)) })));
  }

  /**
   * 起 AI 会话处理待办；失败标 failed 供重试（回复 1 / UI 再点发起）。
   * 模块归属读待办持久化的 todo.module（action.module 为历史空值时用它补上并回写，
   * 重试沿用同一模块 → 同一预设），不再按群名二次解析。
   */
  async function startAction(action) {
    const reg = moduleStore.read();
    const todo = listTodos().find((t) => t.id === action.todoId);
    const moduleId = String(action.module || todoModuleId(todo) || '');
    if (moduleId !== String(action.module || '')) {
      try {
        loopStore.patch(action.id, { module: moduleId });
        action = { ...action, module: moduleId };
      } catch {
        /* 回写失败不影响本次发起 */
      }
    }
    const mod = reg.modules.find((m) => m.id === moduleId) || {};
    const src = (feishuState().messages || []).find((m) => m.id === action.messageId);
    const prompt = src
      ? buildPrompt(src, `待办：${todo?.text || ''}。请处理并给出可直接回复对方的最终答复。`)
      : `待办：${todo?.text || ''}\n出处：${todo?.source?.quote || ''}`;
    let task;
    try {
      task = await runAgentTask({
        prompt,
        module: moduleId,
        preset: mod.preset || 'standard',
        cwd: mod.cwd || assistantConfig().cwd,
        provider: mod.provider || undefined,
        model: mod.model || undefined,
        title: String(todo?.text || '').slice(0, 80),
        // 兜底：澄清问题超时未获回复时，让 agent 按假设继续并显式列出假设
        systemPrompt: '本次为飞书自动处理模式：若澄清问题超时未获回复，按最可能假设继续，并在答复开头列出假设与待确认点。',
        // 澄清问题转发：发到通知群等 owner 回复；没有通知群时返回 null 走兜底
        onQuestion: (questions, signal) => askClarification(action.id, questions, signal, mod),
      });
    } catch (error) {
      const message = String((error && error.message) || error);
      try {
        if (action.state === 'notified') loopStore.transition(action.id, 'failed', { error: message });
        else loopStore.patch(action.id, { error: message }); // failed 重试再失败：保持 failed，只更新错误
      } catch {
        /* 状态已变，忽略 */
      }
      throw error;
    }
    // 会话可能在 runAgentTask 返回后、这里之前就发起澄清（已转 clarifying）：
    // 此时只能补 taskId，不能把 clarifying 拽回 running，否则等待循环会以为状态被改而放弃。
    const after = loopStore.get(action.id);
    if (!after) return action;
    if (after.state === 'clarifying' || after.state === 'running') {
      return loopStore.patch(action.id, { taskId: task.id, error: '' });
    }
    return loopStore.transition(action.id, 'running', { taskId: task.id, error: '' });
  }

  /** 任务跑完：成功落草稿 + 发审阅卡；失败发「重试/放弃」卡。 */
  async function finishAction(action) {
    const task = getTask(action.taskId);
    if (!task || task.status === 'running') return;
    if (task.status === 'error') {
      loopStore.transition(action.id, 'failed', { error: task.error || '处理失败' });
      if (!action.chatId) return; // 未配通知群（工作台手动发起）：只在 UI 里看错误
      try {
        const cardId = await sendCardToChat(action.chatId, {
          schema: '2.0',
          header: { title: { tag: 'plain_text', content: '处理失败' }, template: 'red' },
          body: { elements: [{ tag: 'markdown', content: `${task.error || ''}\n回复 **1** 重试 · **2** 放弃` }] },
        });
        loopStore.patch(action.id, { cardMessageId: cardId, cardSentAt: Date.now() });
      } catch (error) {
        loopStore.patch(action.id, { error: String((error && error.message) || error) });
      }
      return;
    }
    // 草稿落在原消息所在会话（sendDraft 按 messageId 回复），chatId/chatName/link 统一取 todo.source
    const todo = listTodos().find((t) => t.id === action.todoId);
    const src = (todo && todo.source) || {};
    const draft = upsertDraft({
      id: 'draft_' + action.taskId,
      taskId: action.taskId,
      messageId: src.messageId || action.messageId || '',
      chatId: src.chatId || '',
      chatName: src.chatName || '',
      link: src.link || '',
      title: String(task.title || 'AI 答复'),
      text: task.text || '',
      preset: task.preset,
      status: 'pending',
      createdAt: Date.now(),
    });
    const mod = moduleStore.read().modules.find((m) => m.id === action.module) || { name: action.module };
    if (!action.chatId) {
      // 没有通知群：结果进 reviewing 让工作台 UI 审阅/发送
      loopStore.transition(action.id, 'reviewing', { draftId: draft.id, cardMessageId: '' });
      return;
    }
    const cardId = await sendCardToChat(action.chatId, resultReviewCard(draft, mod));
    loopStore.transition(action.id, 'reviewing', { draftId: draft.id, cardMessageId: cardId, cardSentAt: Date.now() });
  }

  /**
   * 解析通知群里 owner 对澄清卡的回复：
   * 纯数字/逗号分隔 → 按第一题的选项序号映射成 label；其余文本 → 所有问题都用原文作 custom。
   * 每条问题都必须回一项（agent 侧按 id 取答案），没覆盖到的用兜底文案。
   */
  function parseClarifyAnswer(text, pendingQuestion) {
    const raw = String(text || '').trim();
    if (!raw) return null;
    const questions = Array.isArray(pendingQuestion?.questions) ? pendingQuestion.questions : [];
    if (!questions.length) return null;
    const ids = questions.map((q, i) => String((q && q.id) || 'q' + (i + 1)));
    const asCustom = () => ids.map((id) => ({ id, selected: [], custom: raw }));
    const compact = raw.replace(/\s+/g, '');
    if (!/^\d+(?:[,，、]\d+)*$/.test(compact)) return asCustom();
    const options = Array.isArray(questions[0]?.options) ? questions[0].options : [];
    const labels = [];
    let outOfRange = false;
    for (const piece of compact.split(/[,，、]/)) {
      const option = options[Number(piece) - 1];
      if (option && typeof option.label === 'string' && option.label) {
        if (!labels.includes(option.label)) labels.push(option.label);
      } else {
        outOfRange = true; // 序号越界：按自定义文本处理
      }
    }
    if (!labels.length) return asCustom();
    return ids.map((id, i) => {
      if (i > 0) return { id, selected: [], custom: CLARIFY_FALLBACK }; // 多题只回了第一题
      return { id, selected: labels, ...(outOfRange ? { custom: raw } : {}) };
    });
  }

  /** 通知群里已通知/待审阅/失败的 action：读最近一条回复推进状态。 */
  async function scanLoopReplies() {
    const reg = moduleStore.read();
    if (!reg.notifyChat) return;
    const active = loopStore.list().filter((a) => ['notified', 'reviewing', 'failed', 'clarifying'].includes(a.state));
    if (!active.length) return;
    const snapshot = feishuState();
    const msgs = (snapshot.messages || []).filter((m) => m.chatId === reg.notifyChat);
    const meId = snapshot.me.openId;
    for (const action of active) {
      try {
        // 引用卡片的消息，或不带引用、卡片发出后 30 分钟内的裸回复
        const replies = msgs.filter((m) => m.senderId === meId && Number(m.time) > action.updatedAt - 60000 && (
          (action.cardMessageId && (m.parentId === action.cardMessageId || m.rootId === action.cardMessageId)) ||
          (!m.parentId && !m.rootId && action.cardSentAt && Number(m.time) > action.cardSentAt - 60000 &&
            Number(m.time) - action.cardSentAt < 30 * 60000)
        ));
        for (const reply of replies.slice(-1)) {
          // clarifying 的回复是答案不是决策：序号→选项、其余文本→custom，单独处理
          if (action.state === 'clarifying') {
            if (action.pendingAnswer) continue; // 已有答案等在消费，别覆盖
            // 只认澄清卡发出之后的回复：回到「回复 1 开始处理」那条会撞序号 1
            if (!action.cardSentAt || Number(reply.time) < action.cardSentAt) continue;
            // 同一张澄清卡只认第一条答案，避免后续回复把答案盖掉
            if (action.clarifyReplyId && action.clarifyReplyId === reply.id) continue;
            const answers = parseClarifyAnswer(reply.text, action.pendingQuestion);
            if (!answers) continue;
            loopStore.patch(action.id, { pendingAnswer: answers, clarifyReplyId: reply.id || '' });
            continue;
          }
          // failed 的回复按 notified 语义解析：1 重试 → running，2 放弃 → dismissed
          const state = action.state === 'failed' ? 'notified' : action.state;
          const decision = parseDecision(reply.text, state);
          if (!decision) continue;
          if (decision.kind === 'dismiss') {
            loopStore.transition(action.id, 'dismissed');
            if (action.draftId) discardDraft(action.draftId);
            continue;
          }
          if (decision.kind === 'start' && (action.state === 'notified' || action.state === 'failed')) {
            await startAction(action);
            continue;
          }
          if (decision.kind === 'send' && action.state === 'reviewing') {
            if (!action.draftId) continue;
            await sendDraft(action.draftId);
            loopStore.transition(action.id, 'sent');
            updateTodo({ id: action.todoId, status: 'done' });
            continue;
          }
          if (decision.kind === 'revise' && action.state === 'reviewing') {
            // 先查轮次上限再起任务，避免起了会话才发现不能转 running
            if (Number(action.turns || 0) >= 3) {
              loopStore.transition(action.id, 'failed', { error: '修改重跑已达 3 轮上限，请在工作台手动处理' });
              continue;
            }
            const draft = readDrafts().find((d) => d.id === action.draftId);
            const task = await runAgentTask({
              prompt: `上一版答复：\n${draft?.text || ''}\n\n修改意见：${decision.note}\n\n请输出修改后的最终答复正文。`,
              module: action.module,
              preset: (moduleStore.read().modules.find((m) => m.id === action.module) || {}).preset || 'standard',
              title: '修改重跑',
            });
            try {
              loopStore.transition(action.id, 'running', { taskId: task.id, error: '' });
            } catch (error) {
              loopStore.transition(action.id, 'failed', { error: String((error && error.message) || error) });
            }
          }
        }
      } catch (error) {
        // 单条 action 出错不拖累其余；重复失败 3 次转 failed 避免无休止重试
        const message = String((error && error.message) || error);
        const tries = Number(action.errorTries || 0) + 1;
        try {
          if (tries >= 3 && ['running', 'notified', 'reviewing', 'clarifying'].includes(action.state)) {
            loopStore.transition(action.id, 'failed', { error: message, errorTries: tries });
          } else {
            loopStore.patch(action.id, { error: message, errorTries: tries });
          }
        } catch {
          /* 状态已变（如用户刚丢弃），忽略 */
        }
      }
    }
    // 顺带收尾 running（afterPoll 周期较长，主要靠 12s 定时器，这里只是兜一次）
    await scanLoopRunning();
  }

  /** 只收尾 running 任务：被 12s 定时器调用，不必等整轮飞书轮询。 */
  let loopRunningBusy = false; // 定时器与 afterPoll 可能撞车，避免同一任务发两张审阅卡
  async function scanLoopRunning() {
    if (loopRunningBusy) return;
    loopRunningBusy = true;
    try {
      for (const action of loopStore.list().filter((a) => a.state === 'running')) {
        try {
          await finishAction(action);
        } catch (error) {
          const message = String((error && error.message) || error);
          const tries = Number(action.errorTries || 0) + 1;
          try {
            if (tries >= 3) loopStore.transition(action.id, 'failed', { error: message, errorTries: tries });
            else loopStore.patch(action.id, { error: message, errorTries: tries });
          } catch {
            /* 状态已变，忽略 */
          }
        }
      }
    } finally {
      loopRunningBusy = false;
    }
  }

  const loopTimer = setInterval(function () {
    scanLoopRunning().catch(function () {
      /* 收尾失败不影响下一轮 */
    });
  }, 12000);
  loopTimer.unref?.();

  const dispose = webServer.register({
    kind: 'prefix',
    path: BASE,
    async handler(req, res) {
      if (!isTrusted(req)) {
        send(res, 403, { ok: false, error: '只允许本机访问' });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://localhost');
      const route = url.pathname.startsWith(BASE) ? url.pathname.slice(BASE.length) : url.pathname;
      const method = (req.method ?? 'GET').toUpperCase();

      try {
        if (method === 'GET' && (route === '/state' || route === '/state/')) {
          send(res, 200, { ok: true, ...state(), summaries: triageSummaryMap() });
          return;
        }
        if (method === 'GET' && route === '/icon') {
          const target = url.searchParams.get('u') ?? '';
          const icon = await fetchIcon(target);
          if (!icon) {
            // 抓不到就回一张 1×1 的透明 SVG：浏览器不会在控制台刷 404，
            // 前端 onLoad 会看到 naturalWidth < 16，自动退回首字母磁贴。
            const blank = Buffer.from(
              '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>',
              'utf8',
            );
            res.writeHead(200, {
              'content-type': 'image/svg+xml',
              'content-length': String(blank.length),
              'cache-control': 'no-store',
            });
            res.end(blank);
            return;
          }
          sendIcon(res, icon);
          return;
        }
        if (method === 'GET' && route === '/notes/get') {
          send(res, 200, { ok: true, ...readNote(url.searchParams.get('name') ?? '') });
          return;
        }
        if (method === 'GET' && route === '/vault/items') {
          send(res, 200, readVaultItems());
          return;
        }
        if (method === 'GET' && route === '/feishu/state') {
          // 客户端列表已改用 /messages 分页：默认不再返回 400 条 messages（chats/me/bot/config/summaries 照旧）；
          // 传 full=1 仍可拿旧形状，兼容老客户端/排查脚本。
          const full = ['1', 'true'].includes(String(url.searchParams.get('full') || ''));
          send(res, 200, Object.assign(feishuState({ messages: full }), { summaries: triageSummaryMap() }));
          return;
        }
        if (method === 'GET' && route === '/messages') {
          // 消息列表服务端分页：筛选 + 折叠 + 分页 + facet 计数一次算好（摘要由 triage 缓存提供，用于折叠键）
          send(res, 200, queryMessages({
            module: url.searchParams.get('module') || '',
            chatId: url.searchParams.get('chatId') || '',
            cat: url.searchParams.get('cat') || '',
            view: url.searchParams.get('view') || '',
            q: url.searchParams.get('q') || '',
            sort: url.searchParams.get('sort') || '',
            id: url.searchParams.get('id') || '',
            page: url.searchParams.get('page'),
            pageSize: url.searchParams.get('pageSize'),
          }, triageSummaryMap()));
          return;
        }
        if (method === 'GET' && route === '/notify/state') {
          // 独立通知 bot 长连接状态：只报 configured/connected/error，不暴露凭证
          send(res, 200, { ok: true, ...notifyBotState() });
          return;
        }
        if (method === 'GET' && route === '/feishu/media') {
          // 飞书图片/文件代理：浏览器拿不到 tenant_token，也过不了飞书跨域，宿主代取一次。
          const id = url.searchParams.get('id') ?? '';
          const key = url.searchParams.get('key') ?? '';
          const kind = url.searchParams.get('kind') ?? 'image';
          const name = url.searchParams.get('name') ?? '';
          if (!id || !key) {
            send(res, 400, { ok: false, error: '缺 id 或 key' });
            return;
          }
          try {
            const { buffer, contentType } = await fetchMediaBuffer(id, key, kind);
            const headers = {
              'content-type': contentType,
              'content-length': String(buffer.length),
              'cache-control': 'private, max-age=3600',
            };
            if (kind !== 'image' && name) {
              headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
            }
            res.writeHead(200, headers);
            res.end(buffer);
          } catch (error) {
            send(res, 502, { ok: false, error: String(error && error.message ? error.message : error) });
          }
          return;
        }
        if (method === 'GET' && route === '/feishu/presets') {
          send(res, 200, { ok: true, presets: await listPresets(), assistant: assistantConfig(), triagePreset: (feishuState().config || {}).triagePreset || 'workbench-analyst' });
          return;
        }
        if (method === 'GET' && route === '/feishu/drafts') {
          send(res, 200, { ok: true, drafts: withTasks(listDrafts()), tasks: listTasks() });
          return;
        }
        if (method === 'GET' && route === '/feishu/login') {
          send(res, 200, { ok: true, user: userStatus() });
          return;
        }
        if (method === 'GET' && route === '/feishu/triage') {
          send(res, 200, listTriage());
          return;
        }
        if (method === 'GET' && route === '/feishu/auto') {
          send(res, 200, { ok: true, auto: autoTriageState() });
          return;
        }
        if (method === 'GET' && route === '/todos/list') {
          // 无参调用保持旧的「全量 todos + stats」形状；带 page/view/筛选走服务端分页
          send(res, 200, queryTodoList({
            module: url.searchParams.get('module') || '',
            cat: url.searchParams.get('cat') || '',
            biz: url.searchParams.get('biz') || '',
            view: url.searchParams.get('view') || '',
            q: url.searchParams.get('q') || '',
            id: url.searchParams.get('id') || '',
            page: url.searchParams.get('page'),
            pageSize: url.searchParams.get('pageSize'),
          }));
          return;
        }
        if (method === 'GET' && route === '/rules') {
          send(res, 200, { ok: true, rules: readRules() });
          return;
        }
        if (method === 'GET' && route === '/feishu/biz/state') {
          send(res, 200, { ok: true, ...bizBackfillState() });
          return;
        }
        if (method === 'GET' && route === '/feishu/history/state') {
          send(res, 200, { ok: true, ...historyState() });
          return;
        }
        if (method === 'GET' && route === '/feishu/members') {
          const chatId = url.searchParams.get('chatId') ?? '';
          if (!chatId) {
            send(res, 400, { ok: false, error: '缺 chatId' });
            return;
          }
          try {
            send(res, 200, await getChatMembers(chatId));
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }
        if (method === 'GET' && route === '/search') {
          const q = url.searchParams.get('q') ?? '';
          const limit = Number(url.searchParams.get('limit') || 30);
          send(res, 200, { ok: true, query: q, messages: searchMessages(q, limit), todos: searchTodos(q, limit) });
          return;
        }
        if (method === 'GET' && route === '/items') {
          send(res, 200, listItemsPage({
            module: url.searchParams.get('module') || '',
            limit: url.searchParams.get('limit') || 200,
            page: url.searchParams.get('page'),
            pageSize: url.searchParams.get('pageSize'),
            filter: url.searchParams.get('filter') || '',
            important: url.searchParams.get('important') || '',
            hasTodo: url.searchParams.get('hasTodo') || '',
          }));
          return;
        }
        if (method === 'GET' && route === '/db/stats') {
          send(res, 200, { ok: true, ...dbStats() });
          return;
        }
        if (method === 'GET' && route === '/modules') {
          const reg = moduleStore.read();
          send(res, 200, { ok: true, ...reg, chats: feishuState().chats, presets: await listPresets() });
          return;
        }
        if (method === 'GET' && route === '/loop/state') {
          // 合并宿主任务实时态：跑着的带 liveText，跑完的带 liveStatus（模式同 withTasks）
          const moduleId = url.searchParams.get('module') || '';
          const actions = loopStore.list(moduleId).map((action) => {
            const task = action.taskId ? getTask(action.taskId) : null;
            if (!task) return action;
            return { ...action, liveText: task.text || '', liveStatus: task.status, liveError: task.error || '' };
          });
          send(res, 200, { ok: true, actions, notifyChat: moduleStore.read().notifyChat || '' });
          return;
        }
        if (method === 'GET' && route === '/session/events') {
          const sessionId = url.searchParams.get('sessionId') ?? '';
          if (!sessionId) {
            send(res, 400, { ok: false, error: '缺 sessionId' });
            return;
          }
          try {
            send(res, 200, await readSessionEvents(sessionId));
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }
        if (method !== 'POST') {
          send(res, 405, { ok: false, error: '只支持 GET / POST' });
          return;
        }

        const body = await readBody(req);

        if (route === '/links') {
          send(res, 200, { ok: true, ...saveLinks(body.links) });
          return;
        }
        if (route === '/todos') {
          send(res, 200, { ok: true, ...saveTodosWithModule(body.todos) });
          return;
        }
        if (route === '/feishu/triage') {
          const result = await triageMessage(body);
          send(res, result.ok ? 200 : 200, result);
          return;
        }
        if (route === '/feishu/auto/reset') {
          try {
            const result = resetAutoBaseline();
            send(res, 200, { ok: true, skipBefore: result.skipBefore, state: autoTriageState() });
          } catch (error) {
            send(res, 200, { ok: false, error: String(error && error.message ? error.message : error) });
          }
          return;
        }
        if (route === '/feishu/biz/backfill') {
          try {
            send(res, 200, runBizBackfill(body));
          } catch (error) {
            send(res, 200, { ok: false, error: String(error && error.message ? error.message : error) });
          }
          return;
        }
        if (route === '/feishu/history') {
          try {
            send(res, 200, runHistoryBackfill(body));
          } catch (error) {
            send(res, 200, { ok: false, error: String(error && error.message ? error.message : error) });
          }
          return;
        }
        if (route === '/feishu/digest') {
          try {
            send(res, 200, runWeeklyDigest());
          } catch (error) {
            send(res, 200, { ok: false, error: String(error && error.message ? error.message : error) });
          }
          return;
        }
        if (route === '/feishu/auto') {
          send(res, 200, await runAutoTriageOnce({ force: true, limit: body.limit, preset: body.preset }));
          return;
        }
        if (route === '/feishu/triage/batch') {
          send(res, 200, await triageBatch(body));
          return;
        }
        if (route === '/feishu/triage/queue') {
          send(res, 200, confirmQueueItem(body));
          return;
        }
        if (route === '/feishu/triage/clear') {
          send(res, 200, clearTriage(body.id));
          return;
        }
        if (route === '/todos/update') {
          send(res, 200, updateTodo(body));
          return;
        }
        if (route === '/todos/delete') {
          send(res, 200, deleteTodo(body));
          return;
        }
        if (route === '/todos/create') {
          send(res, 200, createTodo(body));
          return;
        }
        if (route === '/todos/commit') {
          send(res, 200, commitTodo(body));
          return;
        }
        if (route === '/todos/dedupe') {
          try {
            send(res, 200, await dedupeTodos());
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }
        if (route === '/todos/bizfill') {
          try {
            send(res, 200, backfillTodoBiz());
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }
        if (route === '/session/analyze') {
          try {
            send(res, 200, await analyzeSession(body));
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }
        if (route === '/rules/add') {
          send(res, 200, addRule(body));
          return;
        }
        if (route === '/rules/remove') {
          send(res, 200, removeRule(body.id));
          return;
        }
        if (route === '/modules/save') {
          try { send(res, 200, { ok: true, module: moduleStore.saveModule(body.module || body) }); }
          catch (error) { send(res, 200, { ok: false, error: String(error?.message || error) }); }
          return;
        }
        if (route === '/modules/delete') { send(res, 200, moduleStore.removeModule(String(body.id || ''))); return; }
        if (route === '/modules/config') {
          const reg = moduleStore.read();
          if (typeof body.notifyChat === 'string') reg.notifyChat = body.notifyChat;
          if (body.p2pRouting) reg.p2pRouting = body.p2pRouting;
          send(res, 200, { ok: true, ...moduleStore.save(reg) });
          return;
        }
        if (route === '/notes/save') {
          send(res, 200, { ok: true, ...saveNote(body.name, body.content) });
          return;
        }
        if (route === '/notes/delete') {
          send(res, 200, { ok: true, ...deleteNote(body.name) });
          return;
        }
        if (route === '/vault/unlock') {
          send(res, 200, unlockVault(String(body.password ?? ''), body.items));
          return;
        }
        if (route === '/vault/lock') {
          send(res, 200, lockVault());
          return;
        }
        if (route === '/vault/items') {
          send(res, 200, saveVaultItems(body.items));
          return;
        }
        if (route === '/feishu/config') {
          // 通知 bot 凭证变更后要重启长连接（只比内部值，不回传 secret）
          const credsBefore = readNotifyCreds();
          const saved = saveFeishuConfig(body);
          const credsAfter = readNotifyCreds();
          if (JSON.stringify(credsBefore) !== JSON.stringify(credsAfter)) {
            restartNotifyBot().catch(function () {
              /* 重启失败只影响卡片回调，不阻塞配置保存 */
            });
          }
          send(res, 200, saved);
          return;
        }
        if (route === '/feishu/seen') {
          send(res, 200, markFeishuSeen(body));
          return;
        }
        if (route === '/feishu/triage/correct') {
          try {
            send(res, 200, correctTriage(body));
          } catch (error) {
            send(res, 200, { ok: false, error: String(error && error.message ? error.message : error) });
          }
          return;
        }
        if (route === '/feishu/thread/repair') {
      try {
        const limit = Math.min(Math.max(Number((body && body.limit) || 40), 1), 80);
        const all = allMessages();
        const have = new Set(all.map((m) => m.id));
        const rows = all
          .filter((r) => !r.hist && (r.parentId || r.rootId) && ((r.parentId && !have.has(r.parentId)) || (r.rootId && !have.has(r.rootId))))
          .slice(-limit)
          .reverse();
        const added = await ensureThreadContext(rows, undefined);
        const ids = takeThreadFixedIds();
        const dropped = ids.length ? dropTriageCache(ids) : 0;
        send(res, 200, { ok: true, targets: rows.length, added: added.length, reanalyze: dropped });
      } catch (error) {
        send(res, 200, { ok: false, error: String((error && error.message) || error) });
      }
      return;
    }
    if (route === '/feishu/media/repair') {
          try {
            send(res, 200, await repairMedia(body && body.ids));
          } catch (error) {
            send(res, 200, { ok: false, error: String(error && error.message ? error.message : error) });
          }
          return;
        }
        if (route === '/feishu/refresh') {
          try {
            const result = await pollFeishuNow();
            if (result && result.added) kickAutoTriage(600);
            scanLoopReplies().catch(function () {
              /* 手动刷新顺带推进闭环，失败不影响拉取结果 */
            });
            send(res, 200, { ok: true, ...result, state: feishuState() });
          } catch (error) {
            // 拉取失败也要把状态回给前端（applyUrl / 报错原因都在里面）
            send(res, 200, { ok: false, error: error?.message ?? String(error), state: feishuState() });
          }
          return;
        }
        if (route === '/feishu/ask') {
          const target = (feishuState().messages || []).find((row) => row.id === String(body.id ?? ''));
          if (!target) {
            send(res, 200, { ok: false, error: '这条消息已经不在收集箱里了，先刷新一下' });
            return;
          }
          const assistant = assistantConfig();
          // 消息所属模块：模块配置优先，其次宿主通道的 assistant 配置。空串视为未配置。
          const mod = moduleStore.moduleOfChat(target.chatId, target.chatName);
          const pick = (...vals) => {
            for (const v of vals) {
              const s = String(v ?? '').trim();
              if (s) return s;
            }
            return '';
          };
          const preset = String(body.preset || mod.preset || assistant.preset || 'standard');
          try {
            const task = await runAgentTask({
              prompt: buildPrompt(target, body.note),
              preset,
              cwd: pick(body.cwd, mod.cwd, assistant.cwd),
              provider: pick(body.provider, mod.provider, assistant.provider),
              model: pick(body.model, mod.model, assistant.model),
              module: mod.id === 'general' ? '' : mod.id,
              title: String(target.text || '').split('\n')[0].slice(0, 80),
            });
            const draft = upsertDraft({
              id: 'draft_' + task.id,
              taskId: task.id,
              messageId: target.id,
              chatId: target.chatId,
              chatName: target.chatName || target.chatId,
              chatType: target.chatType || 'group',
              title: String(target.text || '').split('\n')[0].slice(0, 80),
              category: target.category || 'other',
              link: target.link || '',
              question: String(target.text || '').slice(0, 2000),
              text: '',
              preset,
              status: 'running',
              createdAt: Date.now(),
            });
            send(res, 200, { ok: true, draft, task: getTask(task.id) });
          } catch (error) {
            send(res, 200, { ok: false, error: error?.message ?? String(error) });
          }
          return;
        }
        if (route === '/feishu/login/start') {
          try {
            send(res, 200, await startUserLogin());
          } catch (error) {
            send(res, 200, { ok: false, error: error?.message ?? String(error) });
          }
          return;
        }
        if (route === '/feishu/login/poll') {
          try {
            send(res, 200, await pollUserLogin());
          } catch (error) {
            send(res, 200, { ok: false, error: error?.message ?? String(error) });
          }
          return;
        }
        if (route === '/feishu/logout') {
          send(res, 200, logoutUser());
          return;
        }
        if (route === '/feishu/draft/create') {
          const snapshot = feishuState();
          const row = (snapshot.messages || []).find((item) => item.id === String(body.messageId ?? ''));
          if (!row) {
            send(res, 200, { ok: false, error: '这条消息已经不在收集箱里了' });
            return;
          }
          const draft = upsertDraft({
            id: 'draft_' + String(row.id).slice(-12) + '_' + Date.now().toString(36),
            messageId: row.id,
            chatId: row.chatId,
            chatName: row.chatName || '',
            chatType: row.chatType || 'group',
            title: String(row.text || '').slice(0, 80),
            category: row.category || 'other',
            link: row.link || '',
            question: String(row.text || ''),
            text: String(body.text ?? ''),
            preset: String(body.preset ?? 'manual'),
            status: 'pending',
            createdAt: Date.now(),
          });
          send(res, 200, { ok: true, draft });
          return;
        }
        if (route === '/feishu/draft/save') {
          const drafts = readDrafts();
          const draft = drafts.find((row) => row.id === String(body.id ?? ''));
          if (!draft) {
            send(res, 200, { ok: false, error: '草稿不存在' });
            return;
          }
          send(res, 200, { ok: true, draft: upsertDraft({ ...draft, text: String(body.text ?? draft.text ?? '') }) });
          return;
        }
        if (route === '/feishu/draft/send') {
          try {
            const draft = await sendDraft(String(body.id ?? ''), body.text);
            send(res, 200, { ok: true, draft });
          } catch (error) {
            send(res, 200, { ok: false, error: error?.message ?? String(error) });
          }
          return;
        }
        if (route === '/feishu/draft/discard') {
          send(res, 200, discardDraft(String(body.id ?? '')));
          return;
        }

        /* ------------------------------------------------ 闭环手动兜底（工作台 UI） */
        if (route === '/loop/start') {
          // 手动发起：跳过飞书确认环节直接起会话；已有活跃 action（非终态）原样返回，不重复起
          try {
            const todo = listTodos().find((t) => t.id === String(body.todoId ?? ''));
            if (!todo) {
              send(res, 200, { ok: false, error: '待办不存在' });
              return;
            }
            const srcc = todo.source || {};
            const reg = moduleStore.read();
            // 模块归属以待办为准（commitTodo 落库时解析）；老待办没 module 才按来源消息兜底一次
            const moduleId = String(todoModuleId(todo) || '');
            // create 自带去重：同一待办已有非终态 action 时原样返回，不重复建
            const action = loopStore.create({
              todoId: todo.id,
              module: moduleId === 'general' ? '' : moduleId,
              messageId: srcc.messageId || '',
              chatId: reg.notifyChat || '', // 没配通知群也能手动跑：结果进 reviewing 供 UI 审阅
            });
            // 老 action 归属为空而待办已补出模块：修一次，后续沿用
            if (!action.module && moduleId && moduleId !== 'general') {
              Object.assign(action, loopStore.patch(action.id, { module: moduleId }));
            }
            // 只有待确认/失败才起会话（失败再点即重试）；处理中/待审阅原样返回不重复起
            if (!['notified', 'failed'].includes(action.state)) {
              send(res, 200, { ok: true, action });
              return;
            }
            send(res, 200, { ok: true, action: await startAction(action) });
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }
        if (route === '/loop/send') {
          try {
            const action = loopStore.get(String(body.actionId ?? ''));
            if (!action) {
              send(res, 200, { ok: false, error: '动作不存在' });
              return;
            }
            if (action.state !== 'reviewing' || !action.draftId) {
              send(res, 200, { ok: false, error: '当前状态不可发送' });
              return;
            }
            const draft = await sendDraft(String(body.draftId || action.draftId), body.text);
            send(res, 200, { ok: true, draft, action: loopStore.transition(action.id, 'sent') });
            updateTodo({ id: action.todoId, status: 'done' });
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }
        if (route === '/loop/dismiss') {
          try {
            const action = loopStore.get(String(body.actionId ?? ''));
            if (!action) {
              send(res, 200, { ok: false, error: '动作不存在' });
              return;
            }
            if (!['notified', 'running', 'reviewing', 'clarifying', 'failed'].includes(action.state)) {
              send(res, 200, { ok: false, error: '当前状态不可丢弃' });
              return;
            }
            if (action.draftId) discardDraft(action.draftId);
            send(res, 200, { ok: true, action: loopStore.transition(action.id, 'dismissed') });
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }

        if (route === '/client-error') {
          // 浏览器端渲染出错时把现场发回来，方便定位黑屏
          try {
            const line = `[${new Date().toISOString()}] ${String(body.message ?? '').slice(0, 2000)}\n${String(body.stack ?? '').slice(0, 4000)}\n`;
            fs.mkdirSync(paths.root, { recursive: true });
            fs.appendFileSync(`${paths.root}/client-errors.log`, line, 'utf8');
          } catch {
            /* 记不下来就算了 */
          }
          send(res, 200, { ok: true });
          return;
        }

        send(res, 404, { ok: false, error: '没有这个接口：' + route });
      } catch (error) {
        send(res, 500, { ok: false, error: error?.message ?? String(error) });
      }
    },
  });
  return () => {
    clearTimeout(repairTimer);
    clearInterval(loopTimer);
    setTodoHook(null); // 插件停用后别再往通知群发卡
    stopAutoTriage();
    stopFeishuCollector();
    stopNotifyBot(); // 独立通知 bot 长连接跟着插件一起停
    dispose();
  };
}
