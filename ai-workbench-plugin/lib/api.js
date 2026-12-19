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
  revision,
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
  ingestPushedMessage,
  listDrafts,
  liveContext,
  logoutUser,
  markFeishuSeen,
  messageLink,
  pollFeishuNow,
  pollUserLogin,
  readDrafts,
  queryMessages,
  repairMedia,
  runHistoryBackfill,
  saveFeishuConfig,
  sendDraft,
  setAfterPoll,
  autoCloseByMyReplies,
  ensureThreadContext,
  takeThreadFixedIds,
  allMessages,
  startFeishuCollector,
  startUserLogin,
  stopFeishuCollector,
  loopTodoCard,
  loopDoneCard,
  sendBackToSource,
  upsertDraft,
  userStatus,
} from './feishu.js';
import { loopStore } from './action-loop.js';
import { createReportCapture, REPORT_TOOL } from './analysis-report.js';
import { hostContext, getTask, listPresets, listTasks, runAgentTask } from './agent-bridge.js';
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
  readTriage,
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
  backfillTodoSource,
  analyzeSession,
  listItems,
  listItemsPage,
  itemCountsByModule,
  queryTodoList,
  saveTodosWithModule,
  todoModuleId,
  setTodoHook,
  setTodoDoneHook,
  sweepExpiredEvents,
  recordUrge,
} from './triage.js';
import { migrateFromJson, searchMessages, searchTodos, dbStats, getDb } from './db.js';
// 经验记忆：闭环 sent 后沉淀、检索与经验库页路由都经 experience.js。
// markStale 走 experienceStore 实例方法（模块顶层同名导出留给外部/测试用）。
import {
  addBridgeExperience,
  addExperience,
  cleanupJunkExperiences,
  saveManualExperience,
  deleteExperience,
  experienceStore,
  feedbackExperience,
  listExperiences,
  readExperience,
  relatedExperiences,
  reindexAll,
  resolveExperienceModule,
  resolveModuleByCwd,
  searchExperiences,
} from './experience.js';
import { syncWorkspaces } from './workspace-map.js';
import { readSessionEvents } from './session-feed.js';
import { moduleStore } from './modules.js';
import { groupClassStore } from './group-classes.js';
import { createFeishuChannelBridge } from './feishu-channel.js';
import { collectBrief, collectEod, buildBriefCard, buildEodCard, briefDue, eodDue } from './brief.js';
import { localYmd, normalizeHm } from './dates.js';
import { hotReloadStatus, requestHotReload } from './hotreload.js';

const BASE = '/ai-workbench/api';
const MAX_BODY = 1024 * 1024;

/* 进化 backlog：用户在工作台提的「建议/报障」落这里，驱动下一轮迭代优先级。 */
function backlogFile() {
  return paths.root + '/evolution-backlog.json';
}
function readBacklog() {
  try {
    const j = JSON.parse(fs.readFileSync(backlogFile(), 'utf8'));
    return Array.isArray(j.items) ? j.items : [];
  } catch {
    return [];
  }
}
function addBacklog(input) {
  const text = String((input && input.text) || '').trim().slice(0, 500);
  if (!text) return { ok: false, error: '内容不能为空' };
  const items = readBacklog();
  const item = {
    id: 'bg_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    text,
    kind: ['idea', 'bug'].includes(input && input.kind) ? input.kind : 'idea',
    status: 'open',
    createdAt: Date.now(),
  };
  items.unshift(item);
  try {
    fs.mkdirSync(paths.root, { recursive: true });
    fs.writeFileSync(backlogFile(), JSON.stringify({ items: items.slice(0, 200) }, null, 2) + '\n', 'utf8');
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
  return { ok: true, item };
}
function setBacklogStatus(id, status) {
  const items = readBacklog();
  const hit = items.find((row) => row.id === id);
  if (!hit) return { ok: false, error: '条目不存在' };
  hit.status = ['open', 'doing', 'done', 'dropped'].includes(status) ? status : hit.status;
  hit.updatedAt = Date.now();
  try {
    fs.writeFileSync(backlogFile(), JSON.stringify({ items }, null, 2) + '\n', 'utf8');
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
  return { ok: true, item: hit };
}

// 卡片动作分发器：registerWorkbenchApi 注册时挂上，供排查脚本 / 单测直接驱动一次点击。
// 生产路径始终由 dsh-feishu 的 feishuChannel.onCardAction 回调进来。
let loopCardDispatcher = null;

/** 直接驱动一次卡片点击（测试/排查用）；未注册时返回错误，不抛。 */
export async function dispatchLoopCard(payload) {
  if (!loopCardDispatcher) return { ok: false, error: '闭环尚未注册' };
  return loopCardDispatcher(payload || {});
}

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

/** 群列表补 classId（手动分类归属，未分配为 ''）：/modules 与 /group-classes 共用。 */
function withClassId(chats) {
  const assign = groupClassStore.read().assign;
  return (Array.isArray(chats) ? chats : []).map((chat) => ({
    ...chat,
    classId: assign[String(chat.chatId)] || '',
  }));
}

/** 手动群分类的写操作统一入口：失败回 {ok:false,error}，成功回新快照方便客户端整页刷新。 */
function handleGroupClassAction(route, body = {}) {
  try {
    let result = { ok: true };
    if (route === '/group-classes/add') {
      result = { ok: true, class: groupClassStore.addClass({ id: body.id, name: body.name, moduleId: body.moduleId }) };
    } else if (route === '/group-classes/rename') {
      result = { ok: true, class: groupClassStore.renameClass(String(body.id || ''), body.name) };
    } else if (route === '/group-classes/set-module') {
      result = { ok: true, class: groupClassStore.setClassModule(String(body.id || ''), body.moduleId) };
    } else if (route === '/group-classes/remove') {
      result = groupClassStore.removeClass(String(body.id || ''));
    } else if (route === '/group-classes/assign') {
      result = groupClassStore.assign(body.chatId, body.classId);
    } else if (route === '/group-classes/batch-assign') {
      result = groupClassStore.batchAssign(body.chatIds, body.classId);
    }
    const data = groupClassStore.read();
    return { ...result, classes: data.classes, assign: data.assign };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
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

const LOOP_ACTIVE_STATES = new Set(['notified', 'opening', 'running', 'review']);

/**
 * 各模块权威计数：客户端角标/磁贴/下拉/视图标签统一读这一份，不再各自按列表重算。
 * 形状：{ [moduleId]: { unread, open, done, items, loop }, all: {...} }，all 为各模块求和。
 * - unread：feishuSummary().moduleCounts（消息未读，已按有效模块提升）
 * - open/done：readTodos() 按持久化的 todo.module 分组（空归 general；老数据无 module 时按 biz 兜底）
 * - items：listItems(moduleId).length（各启用模块 + general）
 * - loop：活跃态动作数（opening/running/review；notified 只是卡片已发不算活跃；对应待办已完成的不算）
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
  // items：口径与事项区一致（折叠后），一趟扫描算所有模块；不再每模块各扫一遍（6 模块 ~162ms → ~25ms）
  try {
    const itemCounts = itemCountsByModule();
    for (const id of Object.keys(out)) out[id].items = itemCounts[id] || 0;
  } catch {
    for (const id of Object.keys(out)) out[id].items = 0; // 事项统计失败不影响其它计数
  }
  const openTodoIds = new Set((readTodos().todos || []).filter((t) => t && t.status !== 'done' && t.status !== 'cancelled' && !t.done).map((t) => t.id));
  for (const action of loopStore.read().actions || []) {
    if (!LOOP_ACTIVE_STATES.has(action.state) || action.state === 'notified') continue;
    if (action.todoId && !openTodoIds.has(action.todoId)) continue;
    ensure(action.module || 'general').loop += 1;
  }
  const all = { unread: 0, open: 0, done: 0, items: 0, loop: 0 };
  for (const one of Object.values(out)) {
    for (const key of Object.keys(all)) all[key] += Number(one[key]) || 0;
  }
  out.all = all;
  return out;
}

/** 启动时幂等清扫僵尸闭环：running/opening 超 24h 且待办已完成或会话失联 → dismissed；review 超 7 天且待办已完成 → dismissed；notified 但待办已完成 → dismissed。 */
function sweepLoop() {
  const now = Date.now();
  const todos = readTodos().todos || [];
  const byId = new Map(todos.map((t) => [t.id, t]));
  let swept = 0;
  for (const a of loopStore.read().actions || []) {
    if (!a || !['notified', 'opening', 'running', 'review'].includes(a.state)) continue;
    const age = now - Number(a.updatedAt || a.createdAt || 0);
    const todo = byId.get(a.todoId);
    const todoDone = !todo || todo.status === 'done' || todo.status === 'cancelled';
    const stale = (a.state === 'notified' && todoDone)
      || ((a.state === 'opening' || a.state === 'running') && age > 24 * 3600 * 1000 && (todoDone || !a.sessionId))
      || (a.state === 'review' && age > 7 * 86400 * 1000 && todoDone);
    if (!stale) continue;
    try {
      loopStore.transition(a.id, 'dismissed', { pendingOpen: null, closedBy: 'stale' });
      swept += 1;
    } catch {
      /* 状态已变 */
    }
  }
  return { ok: true, swept };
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
    // 经验库根目录：只读展示（模块设置/经验库页共用），读配置失败不影响总览
    experienceRoot: (() => {
      try {
        return experienceStore.readConfig().root;
      } catch {
        return '';
      }
    })(),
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
 * @param {import('@deepseek-ai/cordis').Context} [ctx] 宿主上下文（取 feishuChannel 用；缺省取 agent-bridge 里的）
 * @returns {() => void} disposer
 */
export function registerWorkbenchApi(webServer, ctx) {
  // 晨报 / 收尾调度状态提前声明：startBrief 在函数体中段定义、启动时就调用（函数声明提升，但 const 不提升）
  const briefState = {
    active: false, timer: null, bootTimer: null,
    brief: { lastAttemptDay: '', lastAttemptAt: 0, lastError: '', running: false },
    eod: { lastAttemptDay: '', lastAttemptAt: 0, lastError: '', running: false },
  };
  // 飞书收集器跟着宿主生命周期走：插件启用就开始轮询（enabled 才是总开关）
  startFeishuCollector();
  // 长连接（消息接收 + 卡片回调）由 dsh-feishu 插件统一持有；这里只订阅，服务没装就降级。
  // 服务晚到/被重载时由 feishu-channel 自动重订，退订在 disposer 里。
  const channel = createFeishuChannelBridge(ctx || hostContext(), {
    onMessage: function (msg) {
      return ingestPushedMessage(msg)
        .then(function (added) {
          if (added) kickAutoTriage(600);
        })
        .catch(function () {
          /* 单条推送入库失败不影响采集，下一轮轮询会补到 */
        });
    },
    onCard: function (payload) {
      // dsh-feishu 已把 value 拍成 action/actionId（原始 value 也在），handleCardAction 只认前者
      return handleCardAction(payload).catch(function () {
        /* 单次点击失败不回传飞书，卡片上可重试 */
      });
    },
    onReady: function (svc) {
      // 经验库召回：dsh-feishu 组装 @bot prompt 时回调这里拿历史经验（没实现该方法就静默跳过）
      if (typeof svc.setExperienceResolver === 'function') {
        try {
          svc.setExperienceResolver(experienceResolver);
        } catch {
          /* 注入失败按未接入处理 */
        }
      }
      // 普通 Bot 回复不自动沉淀；替换可能残留的旧 recorder，但继续提供经验召回。
      if (typeof svc.setExperienceRecorder === 'function') {
        try {
          svc.setExperienceRecorder(null);
        } catch {
          /* 旧版通道可能不支持清除 */
        }
      }
      // 飞书 @bot 对话按业务模块选预设：群/会话 → 模块的 preset/cwd；没有就交回 dsh-feishu 配置
      if (typeof svc.setPresetResolver !== 'function') return;
      svc.setPresetResolver(function ({ chatId }) {
        try {
          const mod = moduleStore.moduleOfChat(chatId, chatId);
          // 模块可能是 general 兜底：只有配了 preset/cwd 才接管，否则交给 dsh-feishu 默认
          if (!mod) return null;
          const preset = String(mod.preset || '');
          const cwd = String(mod.cwd || '');
          if (!preset && !cwd) return null;
          return { preset, cwd };
        } catch {
          return null;
        }
      });
    },
  });
  startAutoTriage(); // 新消息入库即自动分诊 + 自动生成待办
  startBrief(); // 每日待办晨报：到点推飞书通知群（纯规则，幂等一天一份）
  try {
    backfillTodoBiz(); // 存量待办按来源消息补业务线，侧栏筛选才有意义
  } catch {
    /* 回填失败不影响启动 */
  }
  try {
    backfillTodoSource(); // 回填丢失来源/模块归属的存量待办
  } catch {
    /* 回填失败不影响启动 */
  }
  try {
    sweepLoop(); // 清理停滞的僵尸闭环动作
  } catch {
    /* 清扫失败不影响启动 */
  }
  try {
    migrateFromJson(); // 首次把既有 JSON 迁进 SQLite 检索库
  } catch {
    /* 迁移失败不影响启动 */
  }
  // 经验库索引：启动异步跑一次增量重建（扫 <root> 下所有 md，按 mtime 跳过没变的），失败静默
  setTimeout(function () {
    try {
      reindexAll();
    } catch {
      /* 经验库目录不可读：检索暂时为空，不影响其它功能 */
    }
  }, 1200).unref?.();
  try {
    cleanupJunkExperiences(); // 清掉系统注入的脏经验（幂等）
  } catch {
    /* 清理失败不影响启动 */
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
  });

  /* ------------------------------------------------ 飞书处理闭环编排（交互卡片驱动）
   * 待办 → dsh-feishu 的通道发交互卡（去完成/忽略）→ 客户端按 pendingOpen 开会话
   * → 全局 session/event 收 turn/end 定稿 → 发完成卡（已处理/使用AI回答/重新处理/忽略）
   * → 点按钮即验收，用采集 bot 发回原会话（群聊 @ 原人）。
   * 状态机在 action-loop.js，本段只做收发与推进；飞书调用失败一律记 action.error 不冒泡。
   */

  // opening 态的待开请求持久化在 action.pendingOpen 里；客户端轮询取走后很快 /loop/track。
  // 内存只留 tracked 会话，sent/dismissed/重新 track 时清掉，避免持有已结束会话的正文。

  /**
   * 模块记录：待办持久化 module 优先；老待办没 module 按来源会话名兜底一次。
   * 都归不到时退回 general（用助理默认预设）：工作台手动「发起处理」不该因为没归属就报错；
   * 通知群发卡仍只认开了 loop 的具体模块。
   */
  function loopModuleOf(todo) {
    const reg = moduleStore.read();
    const moduleId = String(todoModuleId(todo) || '');
    if (moduleId && moduleId !== 'general') {
      return reg.modules.find((m) => m.id === moduleId) || { id: moduleId, name: moduleId, preset: '', cwd: '' };
    }
    const src = todo?.source || {};
    const mod = moduleStore.moduleOfChat(src.chatId, src.chatName);
    return mod || { id: 'general', name: '通用', preset: '', cwd: '' };
  }

  /**
   * 来源消息：优先在采集箱里按 messageId 找（拿 senderId/chatType 最准），找不到退回 todo.source 快照。
   * 只读一次 feishuState，供 pendingOpen 与 sendBack 共用。
   */
  function loopSourceOf(todo) {
    const src = (todo && todo.source) || {};
    const row = src.messageId ? (feishuState().messages || []).find((m) => m.id === src.messageId) || null : null;
    if (row) {
      return {
        row,
        chatId: row.chatId || src.chatId || '',
        chatType: row.chatType || 'group',
        messageId: row.id || src.messageId || '',
        senderId: row.senderId || '',
        senderName: row.senderName || src.senderName || '',
        chatName: row.chatName || src.chatName || '',
        quote: String(row.text || src.quote || '').slice(0, 600),
      };
    }
    return {
      row: null,
      chatId: src.chatId || '',
      chatType: 'group', // store.js 不存 chatType：没有原消息时按群聊处理（@ 原人失败也不影响发送）
      messageId: src.messageId || '',
      senderId: '',
      senderName: src.senderName || '',
      chatName: src.chatName || '',
      quote: String(src.quote || '').slice(0, 600),
    };
  }

  /** 由来源 + 待办生成客户端预填的 prompt：与旧 startAction 的提示词口径一致。 */
  function buildLoopPrompt(todo, src) {
    const note = `待办：${todo.text}。请处理并给出可直接回复对方的最终答复。`;
    if (src.row) return buildPrompt(src.row, note);
    return `待办：${todo.text}\n出处：${src.quote || ''}\n${note}`;
  }

  /** 闭环动作存的是 '' 表示通用线；与模块 id 比较时统一成 general。 */
  function actionModuleOf(value) {
    return String(value || 'general');
  }

  /** 待开请求：客户端按它建会话（preset/cwd/prompt），track 之后进 running。 */
  function pendingOpenOf(action, mod, todo) {
    const src = loopSourceOf(todo);
    const assistant = assistantConfig();
    // 工作区优先级：待办级覆盖 > 模块绑定 > 全局回落；workspaceId 与 cwd 互斥（客户端 create 只传一个）
    const wsOverride = String(todo.workspaceId || '');
    const cwdOverride = String(todo.cwd || '');
    const workspaceId = wsOverride || (cwdOverride ? '' : (mod.workspaceId || ''));
    const cwd = wsOverride ? '' : (cwdOverride || (mod.workspaceId ? '' : (mod.cwd || assistant.cwd || '')));
    return {
      actionId: action.id,
      todoId: action.todoId,
      module: mod.id,
      moduleName: mod.name || mod.id,
      preset: mod.preset || assistant.preset || 'standard',
      workspaceId,
      cwd,
      prompt: buildLoopPrompt(todo, src) + (typeof ctx?.get?.('tools')?.register === 'function' ? `\n分析结束时调用 ${REPORT_TOOL} 回传结论、证据与待确认问题，再给出业务答复。` : ''),
      title: String(todo.text || '').slice(0, 80),
      createdAt: Date.now(),
    };
  }

  /** 通知群发待办卡（dsh-feishu 的飞书通道）。模块没开闭环 / 落到 general / 没配通知群 / 通道未就绪都跳过。 */
  async function notifyTodo(todo, row) {
    const reg = moduleStore.read();
    if (!reg.notifyChat) return;
    // 通道缺失/未连上时 sendCard 会抛错并记进 action.error；这里只做「凭证都没配」的快速跳过。
    if (!channel.get()) return;
    if (!channel.state().configured) return; // dsh-feishu 未配凭证：降级不发卡（工作台仍可手动发起）
    const moduleId = todoModuleId(todo);
    const mod = moduleId ? reg.modules.find((m) => m.id === moduleId) : null;
    if (!mod || !mod.loop || mod.id === 'general') return;
    const action = loopStore.create({
      todoId: todo.id,
      module: mod.id,
      messageId: (todo.source || {}).messageId || row?.id || '',
      chatId: reg.notifyChat,
    });
    if (action.cardMessageId) return; // 已通知过（同一待办不重复发卡）
    if (action.state !== 'notified') return; // 已在别处推进过，不再补发
    try {
      // 长连接由 dsh-feishu 持有；通道缺失/未连接时 sendCard 抛错，这里只记 action.error，
      // 不在这里重启通道（避免每条待办都卡在重连流程上）。
      const cardId = await channel.sendCard(reg.notifyChat, loopTodoCard(todo, mod, action.id));
      loopStore.patch(action.id, { cardMessageId: cardId, cardSentAt: Date.now(), error: '' });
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

  /* ------------------------------------------------ 会话追踪（global session/event）
   * 客户端 /loop/track 后把 sessionId 放进 tracked：只处理这些会话的事件，其余会话直接跳过。
   * 正文累积口径照搬 agent-bridge.pickBodyText：跳过会话名行，最后一条够长用最后一条，否则用最长。
   */
  const MIN_BODY_CHARS = 20;
  // 静默窗口：turn/end 后再等一拍才收尾；期间又冒出新正文/新一轮就取消（技能加载、多轮工具调用）。
  // 与 agent-bridge 的 quiet settle 同思路，避免一轮里第一个 turn/end 就把不完整正文定稿。
  const LOOP_SETTLE_MS = 2000;
  const tracked = new Map(); // sessionId → { actionId, parts: [], settleTimer, pending, ended, sawTurn, trackedAt }
  let sessionListenerOff = null;

  function looksLikeSessionName(text) {
    return /^(建议)?会话名称\s*[：:]/.test(String(text || '').trim());
  }
  function textOfContent(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    const parts = [];
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      if ((part.type === 'text' || part.kind === 'text') && typeof part.text === 'string') parts.push(part.text);
    }
    return parts.join('').trim();
  }
  function pickLoopBody(parts) {
    let last = '';
    let longest = '';
    for (const part of Array.isArray(parts) ? parts : []) {
      const text = String(part || '').trim();
      if (!text || looksLikeSessionName(text)) continue;
      last = text;
      if (text.length > longest.length) longest = text;
    }
    if (last.length >= MIN_BODY_CHARS) return last;
    return longest.length > last.length ? longest : last;
  }

  /* ------------------------------------ 工作区对话沉淀（含手动开的会话）
   * 跑在已配置工作区文件夹里的会话，每轮跑完且回答够长就沉淀一条经验（按会话+问题去重）。
   * 与闭环 tracked 互不干扰：tracked 仍负责完成卡/验收；这里只负责经验进库。
   * 闭环 sent 沉淀（saveExperienceFor）发现会话已被这里接管就跳过，避免重复建卡。
   */
  const WS_MIN_CHARS = 80;
  const WS_SETTLE_MS = 2500;
  const WS_MAX = 200;
  const wsSessions = new Map(); // sessionId → { module, question, parts, ended, sawTurn, settleTimer, lastSeen }
  // 工作区归属解析缓存（含「不属于任何工作区」的否定结果）：全局事件每条都来，
  // 不缓存的话无关会话每条事件都要重建 cwd→模块映射。短 TTL 让配置变更几十秒内生效。
  const wsResolved = new Map(); // sessionId → { mod, at }
  const WS_RESOLVE_TTL = 30000;
  function resolveWsModule(sessionId, cwd) {
    const hit = wsResolved.get(sessionId);
    if (hit && Date.now() - hit.at < WS_RESOLVE_TTL) return hit.mod;
    const mod = resolveModuleByCwd(cwd);
    wsResolved.set(sessionId, { mod, at: Date.now() });
    if (wsResolved.size > 500) {
      const oldest = Array.from(wsResolved.entries()).sort((a, b) => a[1].at - b[1].at).slice(0, wsResolved.size - 500);
      for (const [sid] of oldest) wsResolved.delete(sid);
    }
    return mod;
  }

  function clearWsSettle(row) {
    if (row && row.settleTimer) {
      clearTimeout(row.settleTimer);
      row.settleTimer = null;
    }
  }
  function pruneWsSessions() {
    if (wsSessions.size <= WS_MAX) return;
    const entries = Array.from(wsSessions.entries()).sort((a, b) => (a[1].lastSeen || 0) - (b[1].lastSeen || 0));
    for (const [sid, row] of entries.slice(0, wsSessions.size - WS_MAX)) {
      clearWsSettle(row);
      wsSessions.delete(sid);
    }
  }
  function scheduleWsSettle(sessionId, row) {
    clearWsSettle(row);
    const timer = setTimeout(function () {
      finishWsSession(sessionId, row);
    }, WS_SETTLE_MS);
    timer.unref?.();
    row.settleTimer = timer;
  }
  /** 静默窗口后定稿本轮：够长就沉淀，然后清空正文准备下一轮。 */
  function finishWsSession(sessionId, row) {
    row.settleTimer = null;
    if (wsSessions.get(sessionId) !== row) return;
    const answer = pickLoopBody(row.parts);
    const question = String(row.question || '').trim();
    row.parts = [];
    row.ended = false;
    if (!question || answer.length < WS_MIN_CHARS) return;
    try {
      addBridgeExperience({ chatId: '', chatName: '', sessionKey: '', sessionId, question, answer, module: row.module, preset: '' });
    } catch {
      /* 经验库写失败不影响会话 */
    }
  }
  /** 全局事件里按 cwd 认工作区会话：认到就累积提问/正文，turn/end 静默后沉淀。 */
  function handleWorkspaceSession(session, event) {
    try {
      const sessionId = session.id;
      let row = wsSessions.get(sessionId);
      if (!row) {
        const mod = resolveWsModule(sessionId, session.header && session.header.cwd);
        if (!mod) return; // 不在任何已配置工作区：缓存否定结果，后续事件直接返回
        row = { module: mod, question: '', parts: [], ended: false, sawTurn: false, settleTimer: null, lastSeen: Date.now() };
        wsSessions.set(sessionId, row);
        pruneWsSessions();
      }
      row.lastSeen = Date.now();
      if (event.type === 'user/message') {
        const q = textOfContent(event.data?.message?.content ?? event.data?.content);
        if (q) row.question = q;
        return;
      }
      if (event.type === 'assistant/message') {
        const text = textOfContent(event.data?.message?.content ?? event.data?.content);
        if (text) {
          row.parts.push(text);
          row.sawTurn = true;
          if (row.ended) scheduleWsSettle(sessionId, row);
        }
        return;
      }
      if (event.type === 'turn/start') {
        row.ended = false;
        row.sawTurn = true;
        row.parts = []; // 新一轮重新累积正文
        clearWsSettle(row);
        return;
      }
      if (event.type === 'turn/end') {
        if (!row.sawTurn) return;
        row.ended = true;
        scheduleWsSettle(sessionId, row);
      }
    } catch {
      /* 沉淀失败不影响会话 */
    }
  }

  /** 本轮跑完：定稿 answer，发完成卡，running → review。 */
  async function finishTrackedSession(sessionId, expected) {
    const row = tracked.get(sessionId);
    if (!row || (expected && row !== expected)) return; // 已被（重新）track 覆盖
    row.settleTimer = null;
    if (row.pending) return; // 等这轮真正跑完（例如还在等用户发消息）
    tracked.delete(sessionId);
    const action = loopStore.get(row.actionId);
    if (!action || action.state !== 'running' || action.sessionId !== sessionId) return; // 已被忽略/换会话
    const report = row.reportCapture?.report || null;
    const answer = pickLoopBody(row.parts) || report?.conclusion || '';
    let next;
    try {
      next = loopStore.transition(action.id, 'review', { answer, report, error: '' });
    } catch {
      return; // 状态已变（卡片里点了忽略等），不再发完成卡
    }
    if (!action.chatId) return; // 工作台手动发起且没配通知群：只留 review 给 UI，不发完成卡
    const mod = moduleStore.read().modules.find((m) => m.id === action.module) || { id: action.module, name: action.module || '通用' };
    // 完成卡「查看对话」跳回原会话：把源消息链接记到 action 上
    try {
      const todoRow = listTodos().find((t) => t.id === action.todoId);
      const src = todoRow ? loopSourceOf(todoRow) : null;
      if (src && src.messageId) {
        loopStore.patch(action.id, { sourceLink: messageLink(src.chatId, src.messageId, src.chatType === 'p2p' ? 'p2p' : 'group') });
      }
    } catch { /* 链接缺失不影响发卡 */ }
    try {
      const cardId = await channel.sendCard(action.chatId, loopDoneCard(loopStore.get(action.id), mod));
      loopStore.patch(action.id, { cardMessageId: cardId, cardSentAt: Date.now() });
    } catch (error) {
      loopStore.patch(action.id, { error: String((error && error.message) || error) });
    }
  }

  function clearSettle(row) {
    if (!row || !row.settleTimer) return;
    clearTimeout(row.settleTimer);
    row.settleTimer = null;
  }

  /** 丢弃某 action 的会话追踪（忽略 / 重新处理 / 停用）：顺手清掉静默计时器。 */
  function untrack(actionId) {
    for (const [sid, row] of tracked) {
      if (!actionId || row.actionId === actionId) {
        clearSettle(row);
        tracked.delete(sid);
      }
    }
  }

  /** 静默窗口后收尾：期间没有新正文/新一轮就定稿。 */
  function scheduleSettle(sessionId, row) {
    clearSettle(row);
    const timer = setTimeout(function () {
      finishTrackedSession(sessionId, row).catch(function () {
        /* 收尾失败只留 action.error，不冒泡 */
      });
    }, LOOP_SETTLE_MS);
    timer.unref?.();
    row.settleTimer = timer;
  }

  /** 全局监听：只认 trackedSessions；assistant/message 累积正文，turn/end 静默后收尾。 */
  function handleSessionEvent(session, event) {
    const sessionId = session && session.id;
    if (!sessionId || !event) return;
    // Only explicitly tracked workbench actions consume session events. Ordinary turns are not archived.
    const row = tracked.get(sessionId);
    if (!row) return; // 非闭环会话：一次 Map 查询就返回
    row.reportCapture.accept(event);
    if (event.type === 'assistant/message') {
      const text = textOfContent(event.data?.message?.content ?? event.data?.content);
      if (text) row.parts.push(text);
      if (text) row.sawTurn = true; // 有正文就说明这一轮真的跑起来了
      // turn/end 之后又冒正文（流式补发/技能继续）：重新计时，别丢掉这一条
      if (row.ended) scheduleSettle(sessionId, row);
      return;
    }
    if (event.type === 'turn/start') {
      const action = loopStore.get(row.actionId);
      if (action?.state === 'running' && action.sessionId === sessionId && !action.startedAt) {
        loopStore.patch(action.id, { startedAt: Date.now() });
      }
      row.pending = true;
      row.ended = false;
      row.sawTurn = true;
      clearSettle(row);
      return;
    }
    if (event.type === 'turn/end') {
      // 刚 track 时会话可能补发一个历史/初始化轮的 turn/end：没跑过任何一轮就不认，避免提前出完成卡
      if (!row.sawTurn) return;
      row.pending = false;
      row.ended = true;
      scheduleSettle(sessionId, row);
    }
  }

  function startSessionListener() {
    const listenerCtx = ctx || hostContext();
    if (!listenerCtx || typeof listenerCtx.on !== 'function') return; // 没有宿主上下文（测试/极端情况）时静默降级
    // global:true 捕获所有会话（含用户在 UI 手动跑的），入口再按 tracked 过滤，成本只有一次 Map 查。
    sessionListenerOff = listenerCtx.on('session/event', handleSessionEvent, { global: true });
  }
  startSessionListener();

  /** 重新处理：review → opening，重建 pendingOpen（同一会话可能还开着，客户端会新开一个）。 */
  function reopenAction(action) {
    const todo = listTodos().find((t) => t.id === action.todoId);
    if (!todo) throw new Error('待办已被删除，无法重新处理');
    const mod = loopModuleOf(todo);
    const pendingOpen = pendingOpenOf(action, mod, todo);
    untrack(action.id); // 旧会话的静默计时器/正文都作废
    const next = loopStore.transition(action.id, 'opening', {
      pendingOpen,
      module: mod.id,
      sessionId: '',
      answer: '',
      report: null,
      startedAt: 0,
      cardMessageId: '',
      cardSentAt: 0,
      error: '',
    });
    return { ...next, pendingOpen };
  }

  /**
   * 闭环 sent 后沉淀一条经验（MVP：纯 heuristic，不调 AI）。
   * 放到下一拍异步跑：发回成功立刻返回，经验库写失败/DB 不可用都只静默。
   */
  function saveExperienceFor(action, todo, src) {
    // 该会话已被工作区沉淀接管（每轮进库）：跳过闭环 sent 沉淀，避免同一会话重复建卡
    if (action && action.sessionId && wsSessions.has(action.sessionId)) return;
    try {
      setTimeout(function () {
        (async function () {
          try {
            const triage = (readTriage().byMessage || {})[String((todo.source || {}).messageId || src.messageId || '')] || {};
            const message = src.row || {
              id: src.messageId,
              chatId: src.chatId,
              chatName: src.chatName,
              senderName: src.senderName,
              text: src.quote,
            };
            // 会话轨迹里的文件路径：能读到就带上（抽 files/标签用），读不到不影响沉淀
            let sessionEvents = [];
            if (action.sessionId) {
              try {
                const feed = await readSessionEvents(action.sessionId);
                sessionEvents = (feed && feed.nodes) || [];
              } catch {
                sessionEvents = [];
              }
            }
            const result = addExperience({ todo, action, triage, message, sessionEvents });
            if (result && result.ok === false) {
              process.stderr.write('[ai-workbench] 经验沉淀失败: ' + String(result.error || '') + String.fromCharCode(10));
            }
          } catch {
            /* 经验沉淀失败不影响闭环 */
          }
        })();
      }, 0).unref?.();
    } catch {
      /* 定时器都排不上：放弃沉淀，不影响发回 */
    }
  }

  /**
   * 供 dsh-feishu 注入的 resolver：一段文本（+ 可选模块）→ 相似历史经验（最多 5 条）。
   * relatedExperiences 内部先抽关键词再走 searchExperiences（长句中文直接做 FTS 短语匹配几乎命中不了），
   * 一个都没命中时退回同模块最近几条；只回喂 prompt 需要的短字段，solution 已截断 300 字。
   * 同步函数：dsh-feishu 侧会 Promise.resolve 包一层并加 500ms 超时，这里不要做异步 IO；任何异常都回空数组。
   */
  function experienceResolver(input) {
    try {
      const text = String((input && (input.text || input.query)) || '');
      // 模块解析：显式 module 优先（dsh-feishu 每群覆盖）→ 群映射 moduleOfChat → 全局检索。
      // general 也照传 'general'（允许命中通用库）；解析失败静默回退全局。
      const moduleId = resolveExperienceModule({
        module: String((input && input.module) || ''),
        chatId: String((input && input.chatId) || ''),
        chatName: String((input && input.chatName) || ''),
      });
      if (!moduleId || !moduleStore.read().modules.some(m => m.enabled && m.id === moduleId)) return [];
      return relatedExperiences({
        text,
        module: moduleId,
        strictModule: true,
        category: String((input && input.category) || ''),
        limit: Math.min(Math.max(Number((input && input.limit) || 3) || 3, 1), 5),
      });
    } catch {
      return [];
    }
  }

  /**
   * 供 dsh-feishu 注入的 recorder：飞书话题里一轮回答定稿后沉淀经验（source='feishu-bridge'）。
   * dsh-feishu 侧已做「≥80 字 / 同轮一次 / 异步静默」的前置判断；这里再兜一层：
   * 任何异常都吞掉，经验库写失败绝不回传成对话失败。
   */
  function experienceRecorder(input) {
    try {
      return addBridgeExperience({
        chatId: String((input && input.chatId) || ''),
        chatName: String((input && input.chatName) || ''),
        sessionKey: String((input && input.sessionKey) || ''),
        sessionId: String((input && input.sessionId) || ''),
        question: String((input && input.question) || ''),
        answer: String((input && input.answer) || ''),
        module: String((input && input.module) || ''),
        preset: String((input && input.preset) || ''),
      });
    } catch {
      return { ok: false };
    }
  }

  /** GET /experience/* 路由的公共实现：失败也回 200 + {ok:false,error}，客户端好展示。 */
  function handleExperienceGet(route, url, businessModule = '') {
    const param = (key) => url.searchParams.get(key) || '';
    try {
      if (route === '/experience/config') {
        const config = experienceStore.readConfig();
        return { ok: true, root: config.root, resolvedRoot: experienceStore.rootDir() };
      }
      if (route === '/experience/list') {
        return {
          ok: true,
          root: experienceStore.readConfig().root,
          modules: moduleStore.read().modules.map((mod) => ({ id: mod.id, name: mod.name, enabled: mod.enabled })),
          ...listExperiences({
            module: param('module'),
            category: param('category'),
            date: param('date'),
            q: param('q'),
            page: param('page'),
            pageSize: param('pageSize'),
          }),
        };
      }
      if (route === '/experience/search') {
        return {
          ok: true,
          q: param('q'),
          rows: searchExperiences({
            q: param('q'),
            module: param('module'),
            category: param('category'),
            limit: param('limit'),
          }),
        };
      }
      if (route === '/experience/related') {
        const id = param('id');
        const todoId = param('todoId');
        let text = param('text');
        let moduleId = param('module');
        if (id) {
          // 按经验 id 反查：用这条经验自己的标题/现象当检索文本
          const hit = readExperience(id);
          if (hit && hit.ok && hit.row) {
            if (businessModule && hit.row.module !== businessModule) return null;
            text = text || hit.row.title || '';
            moduleId = moduleId || hit.row.module || '';
          } else if (businessModule) {
            return null;
          }
        }
        if (todoId) {
          const todo = businessModule
            ? queryTodoList({ module: businessModule, businessScoped: true, id: todoId }).rows[0]
            : listTodos().find((t) => t.id === todoId);
          if (todo) {
            text = text || [todo.text, todo.summary].filter(Boolean).join(' ');
            moduleId = moduleId || todoModuleId(todo);
          } else if (businessModule) {
            return null;
          }
        }
        return {
          ok: true,
          rows: relatedExperiences({ text, module: moduleId, strictModule: !!businessModule, category: param('category'), limit: param('limit') || 3, excludeId: id || '', record: false }),
        };
      }
      if (route === '/experience/file') {
        const hit = readExperience(param('id'));
        return businessModule && hit?.row?.module !== businessModule ? null : hit;
      }
      return { ok: false, error: '没有这个接口：' + route };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  }

  /** POST /experience/* 路由：stale / reindex / config / delete。 */
  function handleExperiencePost(route, body, businessModule = '') {
    try {
      if (route === '/experience/save') {
        // 手动收藏：必须来自一条明确的业务线，字段由人确认过，不复制聊天原文
        if (!businessModule) return { ok: false, error: '请先选择业务线再收藏经验' };
        return saveManualExperience(Object.assign({}, body, { module: businessModule }));
      }
      if (route === '/experience/stale') return experienceStore.markStale(String(body.id || ''), !!body.stale);
      if (route === '/experience/feedback') return feedbackExperience(String(body.id || ''), body.vote);
      if (route === '/experience/reindex') return reindexAll({ force: true });
      if (route === '/experience/config') {
        const saved = experienceStore.writeConfig({ root: body.root });
        const indexed = reindexAll({ force: true }); // 换根目录后索引整体重建（旧路径会被清理）
        return { ok: true, root: saved.root, reindex: indexed };
      }
      if (route === '/experience/delete') return deleteExperience(String(body.id || ''));
      return { ok: false, error: '没有这个接口：' + route };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  }

  /** 验收：点按钮后把 answer 发回原会话，成功才发回 + todo done + sent。 */
  const sendingBack = new Set(); // 防连点：同一 action 同时只允许一次发送
  async function sendBack(action) {
    if (!action.answer || !String(action.answer).trim()) throw new Error('AI 答复是空的，没有可发送的内容');
    if (sendingBack.has(action.id)) throw new Error('正在发送，请勿重复点击');
    const todo = listTodos().find((t) => t.id === action.todoId);
    if (!todo) throw new Error('待办已被删除，无法发回');
    const src = loopSourceOf(todo);
    sendingBack.add(action.id);
    try {
      const sent = await sendBackToSource(src, action.answer);
      const sentAs = sent && sent.asUser ? '我' : '机器人';
      // 发送成功才落状态；先 transition 再更新待办，避免「待办已 done 但动作没到终态」
      const next = loopStore.transition(action.id, 'sent', { sentMessageId: sent.messageId || '', sentAs, error: '' });
      untrack(action.id); // review 态已无追踪；兜底清一次（例如手工 /loop/send）
      updateTodo({ id: action.todoId, status: 'done' });
      saveExperienceFor(next, todo, src); // 经验沉淀：异步、失败静默，不阻塞发回
      // 源消息标成已处理：列表里不再挂着（私聊/群聊都标）
      if (src.messageId) {
        try {
          markFeishuSeen({ id: src.messageId, status: 'done', read: true });
        } catch {
          /* 标状态失败不影响已发回 */
        }
      }
      return next;
    } finally {
      sendingBack.delete(action.id);
    }
  }

  // 完成即闭环：待办被标完成（面板/晨报/收尾卡/任何地方）时，若挂着带答复的待验收动作，
  // 直接发回原会话（异步；失败挂 action.error 留给卡片/面板重试，待办保持完成不回滚）
  setTodoDoneHook(function (todo, actions) {
    for (const a of actions) {
      sendBack(a).catch(function (error) {
        try {
          loopStore.patch(a.id, { error: String((error && error.message) || error) });
        } catch {
          /* 记号失败不影响待办 */
        }
      });
    }
  });

  /* ------------------------------------------------ 每日晨报 + 晚间收尾（规则拼接主动推送） */
  function briefModuleNames() {
    const names = {};
    for (const m of moduleStore.read().modules || []) names[m.id] = m.name || m.id;
    return names;
  }
  /** 共用的飞书卡片更新入口：优先 updateCardRobust（patch 失败自动降级 cardkit.update）。 */
  function cardUpdater(svc) {
    if (typeof svc?.updateCardRobust === 'function') return svc.updateCardRobust.bind(svc);
    if (typeof svc?.updateCard === 'function') return svc.updateCard.bind(svc);
    return null;
  }
  async function pushCardWith(reg, chatId, build, fields) {
    const svc = channel.get();
    if (!svc) throw new Error('飞书通道未就绪');
    if (!channel.state().configured) throw new Error('飞书凭证未配置');
    const cardId = await svc.sendCard(chatId, build());
    reg[fields.lastDay] = localYmd(0);
    reg[fields.cardId] = String(cardId || '');
    moduleStore.save(reg);
    return { ok: true, day: reg[fields.lastDay], cardId: String(cardId || '') };
  }
  async function sendBriefCard() {
    const reg = moduleStore.read();
    if (!reg.notifyChat) throw new Error('尚未配置通知群');
    const brief = collectBrief(listTodos());
    const out = await pushCardWith(reg, reg.notifyChat, () => buildBriefCard(brief, { moduleNames: briefModuleNames() }), { lastDay: 'briefLastDay', cardId: 'briefCardMessageId' });
    return { ...out, counts: brief.counts };
  }
  async function sendEodCard() {
    const reg = moduleStore.read();
    if (!reg.notifyChat) throw new Error('尚未配置通知群');
    const eod = collectEod(listTodos());
    const out = await pushCardWith(reg, reg.notifyChat, () => buildEodCard(eod, { moduleNames: briefModuleNames() }), { lastDay: 'eodLastDay', cardId: 'eodCardMessageId' });
    return { ...out, doneToday: eod.doneToday, pendingCount: eod.pendingCount };
  }
  /** 卡片上点按钮后，用最新数据重建同一张卡片（拿不到 messageId / 通道时跳过）。 */
  async function refreshCard(kind, messageId) {
    const id = String(messageId || '');
    if (!id) return;
    const svc = channel.get();
    const update = cardUpdater(svc);
    if (!update) return;
    try {
      const card = kind === 'eod'
        ? buildEodCard(collectEod(listTodos()), { moduleNames: briefModuleNames() })
        : buildBriefCard(collectBrief(listTodos()), { moduleNames: briefModuleNames() });
      await update(id, card);
    } catch {
      /* 刷新卡片失败不影响待办已改 */
    }
  }
  /** 通用调度拍：归入 today/state 的退避状态。 */
  async function tickCard(kind, now = Date.now()) {
    const st = briefState[kind];
    if (!briefState.active || !st || st.running) return;
    const reg = moduleStore.read();
    const due = kind === 'eod' ? eodDue(reg, now, st) : briefDue(reg, now, st);
    if (due) return;
    const day = localYmd(0, now);
    st.lastAttemptDay = day;
    st.lastAttemptAt = now;
    st.running = true;
    try {
      await (kind === 'eod' ? sendEodCard() : sendBriefCard());
      st.lastError = '';
    } catch (error) {
      st.lastError = String((error && error.message) || error);
    } finally {
      st.running = false;
    }
  }
  async function tickBrief(now = Date.now()) {
    try {
      sweepExpiredEvents(now); // 过期的一次性事件（会议/培训）自动关闭，别挂在逾期里
    } catch {
      /* 清扫失败不影响卡片 */
    }
    await tickCard('brief', now);
    await tickCard('eod', now);
  }
  function startBrief() {
    if (briefState.timer) return;
    briefState.active = true;
    briefState.timer = setInterval(() => {
      tickBrief().catch(() => {});
    }, 60 * 1000);
    briefState.timer.unref?.();
    // 启动后先跑一拍：宿主晚于晨报时间启动也能补发当天那一份
    briefState.bootTimer = setTimeout(() => { tickBrief().catch(() => {}); }, 15 * 1000);
    briefState.bootTimer.unref?.();
  }
  function stopBrief() {
    briefState.active = false;
    if (briefState.timer) clearInterval(briefState.timer);
    if (briefState.bootTimer) clearTimeout(briefState.bootTimer);
    briefState.timer = null;
    briefState.bootTimer = null;
  }

  /**
   * 卡片按钮分发（dsh-feishu 的 feishuChannel.onCardAction 拍平后回调）：
   * go/dismiss 在 notified，resolve/ai_answer/reopen/dismiss 在 review。
   * 点按钮的瞬间就推进状态；异步发送（sendBack / 发卡）失败只记 action.error。
   */
  async function handleCardAction(payload) {
    const value = payload && typeof payload.value === 'object' && payload.value ? payload.value : {};
    const kind = String(payload?.action || value.action || '');
    const actionId = payload?.actionId || value.actionId || '';
    const todoId = payload?.todoId || value.todoId || '';
    const operator = payload?.operator || '';
    if (!kind) return { ok: false, error: '卡片回调缺 action' };

    // 晨报 / 晚间收尾卡片按钮：不属于闭环动作，直接改待办并刷新原卡片
    if (kind === 'brief-done' || kind === 'brief-snooze' || kind === 'eod-done' || kind === 'eod-snooze' || kind === 'eod-snooze-all') {
      const isEod = kind.startsWith('eod-');
      const cardKind = isEod ? 'eod' : 'brief';
      const targetId = String(todoId || value.todoId || '');
      const snoozeTodo = (id) => updateTodo({ id, due: localYmd(Number(value.days) || 1) });
      let result;
      if (kind === 'brief-done' || kind === 'eod-done') {
        if (!targetId) return { ok: false, error: '卡片缺 todoId' };
        result = updateTodo({ id: targetId, status: 'done', syncMessage: true });
      } else if (kind === 'eod-snooze-all') {
        // 「这 N 件全部推到明天」：晨报口径下今天该做没做完的（逾期+今日到期+进行中）都推
        const eod = collectEod(listTodos());
        const ids = (eod.items || []).map((it) => it.todo.id);
        let moved = 0;
        for (const id of ids) {
          const r = snoozeTodo(id);
          if (r && r.ok) moved += 1;
        }
        result = { ok: true, moved, todo: null };
        await refreshCard(cardKind, payload?.messageId || '');
        return { ok: true, action: kind, moved };
      } else {
        if (!targetId) return { ok: false, error: '卡片缺 todoId' };
        result = snoozeTodo(targetId);
      }
      if (!result || result.ok === false) return { ok: false, error: result?.error || '待办不存在' };
      await refreshCard(cardKind, payload?.messageId || '');
      return { ok: true, action: kind, todo: result.todo };
    }
    let current = actionId ? loopStore.get(String(actionId)) : null;
    if (!current && todoId) {
      // 老卡片可能只带 todoId：优先找活跃动作，别再推进已终态的历史动作
      current = loopStore.list().find((a) => a.todoId === String(todoId) && LOOP_ACTIVE_STATES.has(a.state)) || loopStore.byTodo(String(todoId));
    }
    if (!current) return { ok: false, error: '动作不存在' };
    if (operator) loopStore.patch(current.id, { operator });
    const state = current.state;

    if (kind === 'dismiss') {
      if (!LOOP_ACTIVE_STATES.has(state)) return { ok: false, error: '当前状态不可忽略' };
      // 卡片在待办群：点忽略的人就是 owner，顺手停掉这个动作的会话追踪
      untrack(current.id);
      return { ok: true, action: loopStore.transition(current.id, 'dismissed', { pendingOpen: null }) };
    }

    if (kind === 'go') {
      if (state !== 'notified') return { ok: false, error: `当前状态不可去完成（${state}）` };
      const todo = listTodos().find((t) => t.id === current.todoId);
      if (!todo) return { ok: false, error: '待办已被删除' };
      const mod = loopModuleOf(todo);
      const pendingOpen = pendingOpenOf(current, mod, todo);
      const fields = { pendingOpen, error: '' };
      if (!current.module) fields.module = mod.id; // 老 action 归属为空时补上，完成卡标题才正确
      const next = loopStore.transition(current.id, 'opening', fields);
      return { ok: true, action: next, pendingOpen };
    }

    if (kind === 'reopen') {
      if (state !== 'review') return { ok: false, error: `当前状态不可重新处理（${state}）` };
      const next = reopenAction(current);
      return { ok: true, action: next, pendingOpen: next.pendingOpen };
    }

    if (kind === 'resolve' || kind === 'ai_answer') {
      if (state !== 'review') return { ok: false, error: `当前状态不可验收（${state}）` };
      try {
        const next = await sendBack(current);
        return { ok: true, action: next };
      } catch (error) {
        loopStore.patch(current.id, { error: String((error && error.message) || error) });
        return { ok: false, error: String((error && error.message) || error) };
      }
    }

    return { ok: false, error: '未知的卡片动作：' + kind };
  }
  // 卡片回调已由 channel.onCardAction 订阅；disposer 里置 null，插件停用后不再推进
  loopCardDispatcher = handleCardAction;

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
        const businessScoped = url.searchParams.get('scope') === 'business';
        const businessModule = businessScoped ? url.searchParams.get('module') || '' : '';
        // 导航里可以选「通用」：general 是正式业务线（承接未归属消息/待办），不是 catch-all 以外的特例
        if (businessScoped && (!businessModule || !moduleStore.read().modules.some((m) => m.id === businessModule && m.enabled))) {
          send(res, 400, { ok: false, error: '请选择启用的业务线' });
          return;
        }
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
          const id = url.searchParams.get('id') || '';
          const result = queryMessages({
            module: url.searchParams.get('module') || '',
            businessScoped,
            chatId: url.searchParams.get('chatId') || '',
            cat: url.searchParams.get('cat') || '',
            view: url.searchParams.get('view') || '',
            q: url.searchParams.get('q') || '',
            sort: url.searchParams.get('sort') || '',
            id,
            page: url.searchParams.get('page'),
            pageSize: url.searchParams.get('pageSize'),
          }, triageSummaryMap());
          if (businessScoped && id && !result.rows.length) {
            send(res, 404, { ok: false, error: '当前业务线没有这条消息' });
          } else {
            send(res, 200, result);
          }
          return;
        }
        if (method === 'GET' && route === '/messages/live-context') {
          // 完整对话上下文（含我自己发的/对方回复）：直读飞书，补本地只存单侧的缺口
          try {
            const rows = await liveContext(url.searchParams.get('chatId') || '', url.searchParams.get('time'), url.searchParams.get('span'));
            send(res, 200, { ok: true, rows });
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error), rows: [] });
          }
          return;
        }
        if (method === 'GET' && route === '/notify/state') {
          // 飞书长连接状态（由 dsh-feishu 持有）：只报 configured/connected/error，不暴露凭证；
          // dsh-feishu 没装时回降级形状，工作台其余功能照常
          send(res, 200, { ok: true, ...channel.state() });
          return;
        }
        if (method === 'POST' && route === '/notify/restart') {
          // dsh-feishu 没有对外 HTTP 之外的消费路径时兜底：经服务对象重启它持有的长连接
          try {
            send(res, 200, { ok: true, state: await channel.restart() });
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }
        if (method === 'POST' && route === '/notify/clear') {
          // dsh-feishu 的 HTTP 没有 clear 路由，这里经服务对象 clearCredentials()
          try {
            send(res, 200, { ok: true, state: await channel.clearCredentials() });
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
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
          const id = url.searchParams.get('id') || '';
          const result = queryTodoList({
            module: url.searchParams.get('module') || '',
            businessScoped,
            cat: url.searchParams.get('cat') || '',
            biz: url.searchParams.get('biz') || '',
            view: url.searchParams.get('view') || '',
            q: url.searchParams.get('q') || '',
            id,
            page: url.searchParams.get('page'),
            pageSize: url.searchParams.get('pageSize'),
          });
          if (businessScoped && id && !result.rows.length) {
            send(res, 404, { ok: false, error: '当前业务线没有这条待办' });
          } else {
            send(res, 200, result);
          }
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
          if (businessModule) {
            const pageSize = Math.max(1, Math.min(100, Math.floor(limit) || 30));
            const filters = { module: businessModule, businessScoped: true, q, page: 0, pageSize };
            const summaries = triageSummaryMap();
            const messages = q.trim() ? queryMessages({ ...filters, view: 'all' }, summaries).rows : [];
            const todos = q.trim() ? queryTodoList({ ...filters, view: 'all' }).rows : [];
            send(res, 200, { ok: true, query: q, messages, todos });
            return;
          }
          send(res, 200, { ok: true, query: q, messages: searchMessages(q, limit), todos: searchTodos(q, limit) });
          return;
        }
        if (method === 'GET' && route === '/items') {
          const id = businessModule ? url.searchParams.get('id') || '' : '';
          const result = listItemsPage({
            id,
            module: url.searchParams.get('module') || '',
            limit: url.searchParams.get('limit') || 200,
            page: url.searchParams.get('page'),
            pageSize: url.searchParams.get('pageSize'),
            filter: url.searchParams.get('filter') || '',
            important: url.searchParams.get('important') || '',
            hasTodo: url.searchParams.get('hasTodo') || '',
          });
          send(res, id && !result.rows.length ? 404 : 200, id && !result.rows.length ? { ok: false, error: '当前业务线没有这条事项' } : result);
          return;
        }
        if (method === 'GET' && route === '/db/stats') {
          send(res, 200, { ok: true, ...dbStats() });
          return;
        }
        if (method === 'GET' && route.indexOf('/experience/') === 0) {
          const result = handleExperienceGet(route, url, businessModule);
          send(res, result === null ? 404 : 200, result ?? { ok: false, error: '当前业务线没有这条记录' });
          return;
        }
        if (method === 'GET' && route === '/modules') {
          const reg = moduleStore.read();
          // 群列表补手动分类归属；每个模块再带 mappedChats（分类映射到本模块的群），
          // 客户端模块设置只读展示「映射群聊」，不再手动绑群。
          const chats = withClassId(feishuState().chats);
          const modules = reg.modules.map((mod) => ({ ...mod, mappedChats: moduleStore.mappedChatsOf(mod.id) }));
          send(res, 200, { ok: true, ...reg, modules, chats, presets: await listPresets() });
          return;
        }
        if (method === 'GET' && route === '/group-classes') {
          const data = groupClassStore.read();
          send(res, 200, { ok: true, classes: data.classes, assign: data.assign, chats: withClassId(feishuState().chats) });
          return;
        }
        /* ------------------------------------------------ 闭环（交互卡片驱动） */
        const actionsForLine = (moduleId) => loopStore.list().filter((a) => actionModuleOf(a.module) === moduleId);
        if (method === 'GET' && route === '/loop/pending') {
          // 客户端轮询：opening 态的待开请求（只读 action.pendingOpen，不发飞书调用）
          const moduleId = url.searchParams.get('module') || '';
          const pending = (moduleId ? actionsForLine(moduleId) : loopStore.list())
            .filter((action) => action.state === 'opening' && action.pendingOpen)
            .map((action) => ({ ...action.pendingOpen, actionId: action.id, todoId: action.todoId, module: actionModuleOf(action.pendingOpen.module || action.module) }));
          send(res, 200, { ok: true, pending });
          return;
        }
        if (method === 'GET' && route === '/workbench/overview') {
          // 首页聚合：一次返回统计磁贴 + 今日焦点 + 业务动态，替代前端 5 个并发请求。
          const moduleId = url.searchParams.get('module') || '';
          if (!moduleId || !moduleStore.read().modules.some((m) => m.id === moduleId && m.enabled)) {
            send(res, 400, { ok: false, error: '请选择启用的业务线' });
            return;
          }
          const scoped = { module: moduleId, businessScoped: true };
          const todoPayload = queryTodoList({ ...scoped, view: 'todo', page: 0, pageSize: 20 });
          const itemsPayload = listItemsPage({ ...scoped, page: 0, pageSize: 8 });
          const msgPayload = queryMessages({ ...scoped, view: 'all', page: 0, pageSize: 6 }, triageSummaryMap());
          const expPayload = listExperiences({ ...scoped, page: 0, pageSize: 6 });
          const actions = actionsForLine(moduleId);
          const todoRows = Array.isArray(todoPayload.rows) ? todoPayload.rows : [];
          const actionByTodo = {};
          for (const a of actions) if (a && a.todoId) actionByTodo[a.todoId] = a;
          const today = localYmd(0);
          const focus = todoRows
            .filter((r) => r.status !== 'done' && r.status !== 'cancelled')
            .map((r) => ({
              row: r,
              urgency: r.due && r.due < today ? 0 : r.due === today ? 1 : r.priority === 'P0' ? 2 : r.priority === 'P1' ? 3 : 4,
              action: actionByTodo[r.id] || null,
            }))
            .sort((a, b) => a.urgency - b.urgency || String(a.row.createdAt || '').localeCompare(String(b.row.createdAt || '')))
            .slice(0, 6);
          const pack = (rows, type, field) => (rows || []).map((row) => {
            const time = row.updatedAt || row.updated_at || row.time || row.createdAt || row.created_at;
            return { id: row.id || row.messageId, type, label: row.title || row.summary || row.text || row.id || row.messageId, meta: field ? String(row[field] || '') : '', time: Number(time) || Date.parse(time) || 0 };
          });
          const recent = pack(itemsPayload.rows, '事项')
            .concat(pack(msgPayload.rows, '消息', 'chatName'), pack(expPayload.rows, '经验', 'categoryLabel'))
            .sort((a, b) => b.time - a.time || String(a.id).localeCompare(String(b.id)))
            .slice(0, 10);
          const viewCounts = todoPayload.viewCounts || {};
          const stats = todoPayload.stats || {};
          send(res, 200, {
            ok: true,
            tiles: [
              { key: 'open', label: '待处理', value: Number(viewCounts.todo != null ? viewCounts.todo : stats.open) || 0 },
              { key: 'today', label: '今日到期', value: Number(stats.today) || 0 },
              { key: 'running', label: 'AI 处理中', value: actions.filter((a) => a.state === 'opening' || a.state === 'running').length },
              { key: 'review', label: '待确认', value: actions.filter((a) => a.state === 'review').length },
            ],
            focus,
            recent,
          });
          return;
        }
        if (method === 'GET' && route === '/workbench/decisions') {
          // 决策首页聚合：晨报（纯规则）+ 今天待你决定（按优先级排序）+ 候选区 + 首次配置 checklist。
          const moduleId = url.searchParams.get('module') || '';
          const reg = moduleStore.read();
          if (!moduleId || !reg.modules.some((m) => m.id === moduleId && m.enabled)) {
            send(res, 400, { ok: false, error: '请选择启用的业务线' });
            return;
          }
          const scoped = { module: moduleId, businessScoped: true };
          const openPayload = queryTodoList({ ...scoped, view: 'todo', page: 0, pageSize: 200 });
          const openRows = Array.isArray(openPayload.rows) ? openPayload.rows : [];
          const waitingPayload = queryTodoList({ ...scoped, view: 'waiting', page: 0, pageSize: 50 });
          const waitingRows = Array.isArray(waitingPayload.rows) ? waitingPayload.rows : [];
          const donePayload = queryTodoList({ ...scoped, view: 'done', page: 0, pageSize: 200 });
          const lastDoneAt = (row) => {
            const d = new Date(row.completedAt || row.updatedAt || 0);
            return Number.isNaN(d.getTime()) ? '' : localYmd(0, d.getTime());
          };
          const today = localYmd(0);
          const day2 = localYmd(2);
          const yesterday = localYmd(-1);
          const doneYesterday = (donePayload.rows || []).filter((r) => lastDoneAt(r) === yesterday).length;
          const actions = actionsForLine(moduleId);
          const actionByTodo = new Map();
          for (const a of actions) {
            const prev = actionByTodo.get(a.todoId);
            if (!prev || Number(a.updatedAt || 0) > Number(prev.updatedAt || 0)) actionByTodo.set(a.todoId, a);
          }
          const openById = new Map(openRows.map((r) => [r.id, r]));
          const now = Date.now();
          const packSource = (t) => {
            const s = t.source || {};
            return { chatName: s.chatName || '', senderName: s.senderName || '', quote: String(s.quote || '').slice(0, 200) };
          };
          const decisions = [];
          const seenTodo = new Set();
          for (const a of actions) {
            const todo = openById.get(a.todoId);
            if (!todo) continue;
            const ageMs = now - Number(a.updatedAt || a.createdAt || now);
            if (a.state === 'review') {
              const hasAnswer = String(a.answer || (a.report && a.report.conclusion) || '').trim().length > 0;
              decisions.push({
                key: 'review:' + a.id,
                kind: hasAnswer ? 'review' : 'review-empty',
                priority: hasAnswer ? 0 : 1,
                todoId: todo.id,
                actionId: a.id,
                todo: { id: todo.id, text: todo.text || '', due: todo.due || '', priority: todo.priority || '', cat: todo.cat || '', summary: todo.summary || '' },
                action: { id: a.id, state: a.state, answer: a.answer || '', report: a.report || null, sessionId: a.sessionId || '' },
                source: packSource(todo),
                ageMs,
                stale: ageMs > 3 * 86400 * 1000,
              });
              seenTodo.add(todo.id);
            } else if (a.state === 'opening' || a.state === 'running') {
              decisions.push({
                key: 'run:' + a.id,
                kind: 'running',
                priority: 2,
                todoId: todo.id,
                actionId: a.id,
                todo: { id: todo.id, text: todo.text || '', due: todo.due || '', priority: todo.priority || '', cat: todo.cat || '', summary: todo.summary || '' },
                action: { id: a.id, state: a.state, answer: '', report: null, sessionId: a.sessionId || '' },
                source: packSource(todo),
                ageMs,
                stale: ageMs > 24 * 3600 * 1000,
              });
              seenTodo.add(todo.id);
            }
          }
          for (const todo of openRows) {
            if (seenTodo.has(todo.id)) continue;
            if (!todo.due) continue;
            let kind = '';
            if (todo.due < today) kind = 'overdue';
            else if (todo.due === today) kind = 'due-today';
            else if (todo.due <= day2) kind = 'due-soon';
            if (!kind) continue;
            const act = actionByTodo.get(todo.id) || null;
            decisions.push({
              key: 'due:' + todo.id,
              kind,
              priority: kind === 'overdue' ? 3 : kind === 'due-today' ? 4 : 5,
              todoId: todo.id,
              actionId: act ? act.id : '',
              todo: { id: todo.id, text: todo.text || '', due: todo.due || '', priority: todo.priority || '', cat: todo.cat || '', summary: todo.summary || '' },
              action: act ? { id: act.id, state: act.state, answer: '', report: null, sessionId: act.sessionId || '' } : null,
              source: packSource(todo),
              ageMs: 0,
              stale: false,
            });
          }
          decisions.sort((a, b) => a.priority - b.priority || Number(b.ageMs || 0) - Number(a.ageMs || 0));
          const fresh = decisions.filter((d) => !d.stale).slice(0, 8);
          const staleDecisions = decisions.filter((d) => d.stale).slice(0, 8);
          const decTodoIds = new Set(decisions.map((d) => d.todoId));
          const candidates = openRows
            .filter((t) => !decTodoIds.has(t.id))
            .sort((a, b) => {
              const pa = ['P0', 'P1', 'P2'].indexOf(a.priority || 'P2');
              const pb = ['P0', 'P1', 'P2'].indexOf(b.priority || 'P2');
              return pa - pb || String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
            })
            .slice(0, 8)
            .map((t) => ({
              todoId: t.id,
              text: t.text || '',
              due: t.due || '',
              priority: t.priority || '',
              cat: t.cat || '',
              note: t.note || '',
              step: actionByTodo.get(t.id) && actionByTodo.get(t.id).state === 'notified' ? 'notified' : 'todo',
              ageMs: now - Date.parse(t.createdAt || 0) || 0,
            }));
          const freshDecide = fresh.filter((d) => d.kind === 'review' || d.kind === 'review-empty').length;
          const dueCount = openRows.filter((t) => t.due && t.due <= today).length;
          const runningCount = fresh.filter((d) => d.kind === 'running').length;
          const waitingCount = waitingRows.length;
          const parts = [];
          if (freshDecide) parts.push(`${freshDecide} 条答复待确认`);
          if (dueCount) parts.push(`${dueCount} 条到期`);
          if (runningCount) parts.push(`${runningCount} 条处理中`);
          if (waitingCount) parts.push(`${waitingCount} 条等待他人`);
          const line = parts.length
            ? `今天 ${parts.join('、')}${doneYesterday ? ` · 昨天完成 ${doneYesterday} 件` : ''}`
            : `今天没有待你决定的事${openRows.length ? `，${openRows.length} 条待办在候着` : ''}${doneYesterday ? ` · 昨天完成 ${doneYesterday} 件` : ''}`;
          const cfg = feishuState().config || {};
          const checklist = [
            { key: 'feishu', label: '开启飞书采集', done: !!cfg.enabled, action: 'settings' },
            { key: 'credentials', label: '保存飞书凭证', done: !!(feishuState().credentials), action: 'settings' },
            { key: 'notify', label: '配置通知群（闭环卡片）', done: !!reg.notifyChat, action: 'admin' },
            { key: 'classes', label: '给群聊分类归属业务线', done: Object.keys(groupClassStore.read().assign || {}).length > 0, action: 'classes' },
          ];
          send(res, 200, {
            ok: true,
            module: moduleId,
            greeting: { line, decide: freshDecide, due: dueCount, running: runningCount, waiting: waitingCount, doneYesterday, generatedAt: now },
            decisions: fresh,
            stale: staleDecisions,
            candidates,
            waiting: waitingRows.slice(0, 8).map((t) => ({
              todoId: t.id,
              text: t.text || '',
              due: t.due || '',
              priority: t.priority || '',
              cat: t.cat || '',
              urgeCount: Number(t.urgeCount || 0),
              waitingSince: t.waitingSince || '',
            })),
            checklist: checklist.some((c) => !c.done) ? checklist : [],
          });
          return;
        }
        if (method === 'GET' && route === '/workbench/metrics') {
          // 进化度量：处理量 / 闭环成功率 / 平均处理时长 / 经验增长 / 召回 / 采纳，供统计页驱动迭代。
          const actions = loopStore.list();
          const sent = actions.filter((a) => a.state === 'sent');
          const dismissed = actions.filter((a) => a.state === 'dismissed');
          const resolved = sent.length + dismissed.length;
          const durations = sent.map((a) => Number(a.updatedAt || 0) - Number(a.createdAt || 0)).filter((d) => d > 0);
          const avgMs = durations.length ? Math.round(durations.reduce((s, d) => s + d, 0) / durations.length) : 0;
          const todos = readTodos().todos || [];
          const doneTodos = todos.filter((t) => t.status === 'done').length;
          let exp = { total: 0, verified: 0, stale: 0, recalled: 0, adopted: 0, negative: 0, last7: 0 };
          try {
            const handle = getDb();
            if (handle) {
              const row = handle.prepare('SELECT COUNT(*) c, SUM(verified) v, SUM(stale) s, SUM(recall_count>0) r, SUM(feedback>0) a, SUM(feedback<0) n, SUM(created_at>?) l FROM experiences').get(Date.now() - 7 * 86400000);
              exp = { total: row.c || 0, verified: row.v || 0, stale: row.s || 0, recalled: row.r || 0, adopted: row.a || 0, negative: row.n || 0, last7: row.l || 0 };
            }
          } catch { /* 索引不可用给零 */ }
          // 近 7 天每日完成量（sparkline 用）：日期标签用本地日历日（本地 0 点起算，不因 UTC 偏移错一天）
          const days = [];
          for (let i = 6; i >= 0; i -= 1) {
            const start = new Date(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - i);
            const end = start.getTime() + 86400000;
            days.push({ day: localYmd(0, start.getTime()).slice(5), count: sent.filter((a) => Number(a.updatedAt || 0) >= start.getTime() && Number(a.updatedAt || 0) < end).length });
          }
          send(res, 200, {
            ok: true,
            loop: { total: actions.length, sent: sent.length, dismissed: dismissed.length, successRate: resolved ? Math.round((sent.length / resolved) * 100) : 0, avgResolveMs: avgMs },
            todos: { total: todos.length, done: doneTodos },
            experience: exp,
            trend: days,
          });
          return;
        }
        if (method === 'GET' && route === '/evolution/backlog') {
          send(res, 200, { ok: true, items: readBacklog() });
          return;
        }
        if (method === 'GET' && route === '/loop/state') {
          // 动作列表：不再合并宿主 task 实时态（新闭环不再由宿主起会话，正文在 action.answer）
          const moduleId = url.searchParams.get('module') || '';
          const actions = moduleId ? actionsForLine(moduleId) : loopStore.list();
          send(res, 200, { ok: true, actions, notifyChat: moduleStore.read().notifyChat || '', states: ['notified', 'opening', 'running', 'review', 'sent', 'dismissed'] });
          return;
        }
        if (method === 'GET' && route === '/revision') {
          // 客户端轻量轮询：任何写盘（待办/闭环/模块/笔记）都会让对应计数 +1，
          // 面板见变化就静默重拉，飞书卡片上点完按钮这里几秒内就能同步过来。
          send(res, 200, { ok: true, rev: revision() });
          return;
        }
        if (method === 'GET' && route === '/dev/hmr') {
          // 宿主侧热重载状态排查：available=false 说明宿主未开 dsh-hmr，改 lib 需重启宿主
          send(res, 200, { ok: true, ...hotReloadStatus() });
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
        if (businessModule && ['/loop/track', '/loop/send', '/loop/dismiss', '/loop/reopen'].includes(route)) {
          const action = loopStore.get(String(body.actionId || ''));
          if (!action || actionModuleOf(action.module) !== businessModule || !queryTodoList({ module: businessModule, businessScoped: true, id: action.todoId }).rows.length) {
            send(res, 404, { ok: false, error: '当前业务线没有这条处理记录' });
            return;
          }
        }
        if (businessModule && ['/experience/stale', '/experience/delete'].includes(route) && readExperience(String(body.id || ''))?.row?.module !== businessModule) {
          send(res, 404, { ok: false, error: '当前业务线没有这条经验' });
          return;
        }

        if (route === '/evolution/backlog') {
          send(res, 200, addBacklog(body));
          return;
        }
        if (route === '/evolution/backlog/status') {
          send(res, 200, setBacklogStatus(String(body.id || ''), String(body.status || '')));
          return;
        }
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
          const mod = businessModule ? moduleStore.read().modules.find(m => m.id === businessModule && m.enabled) : null;
          if (businessModule && !mod) { send(res, 400, { ok: false, error: '请选择启用的业务线' }); return; }
          send(res, 200, createTodo({ ...body, module: mod?.id || '', moduleName: mod?.name || '' }));
          return;
        }
        if (route === '/todos/sweep') {
          // 手动清扫过期的一次性事件（列表页「清理过期事件」）
          try {
            send(res, 200, sweepExpiredEvents());
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }
        if (route === '/dev/reload') {
          // 手动触发一次宿主侧热重载（排查/脚本用；正常靠文件监听自动触发）
          send(res, 200, requestHotReload());
          return;
        }
        if (route === '/todos/urge') {
          // 催一下：等待他人的待办往原会话发一条提醒（@ 原发信人），记催办次数
          try {
            const id = String(body.id || '');
            const todo = listTodos().find((t) => t.id === id);
            if (!todo) { send(res, 200, { ok: false, error: '待办不存在' }); return; }
            if (todo.done || todo.status === 'done' || todo.status === 'cancelled') { send(res, 200, { ok: false, error: '待办已完成，无需催办' }); return; }
            const src = loopSourceOf(todo);
            if (!src.chatId) { send(res, 200, { ok: false, error: '这条待办没有关联会话，无法催办' }); return; }
            const note = String(body.note || '').trim().slice(0, 200) || `催一下：${String(todo.text || '').slice(0, 80)}，方便看下进展吗？`;
            const sent = await sendBackToSource(src, note);
            const rec = recordUrge(id);
            send(res, 200, { ok: true, urgeCount: rec.todo?.urgeCount || 0, sentAs: sent && sent.asUser ? '我' : '机器人' });
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }
        if (route === '/workspaces/sync') {
          // 客户端把外壳工作区列表（id→路径）同步过来：经验库按会话 cwd 认工作区要用
          const result = syncWorkspaces(body && body.workspaces);
          wsResolved.clear(); // 路径映射变了，作废工作区归属缓存，下一条事件重新认
          send(res, 200, result);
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
          if (typeof body.briefEnabled === 'boolean') reg.briefEnabled = body.briefEnabled;
          if (typeof body.briefTime === 'string') reg.briefTime = normalizeHm(body.briefTime, '09:00');
          if (typeof body.eodEnabled === 'boolean') reg.eodEnabled = body.eodEnabled;
          if (typeof body.eodTime === 'string') reg.eodTime = normalizeHm(body.eodTime, '21:30');
          send(res, 200, { ok: true, ...moduleStore.save(reg) });
          return;
        }
        if (route === '/brief/send') {
          // 手动立即发一份晨报（设置页「立即发送」/排查用）
          try {
            send(res, 200, await sendBriefCard());
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }
        if (route === '/eod/send') {
          try {
            send(res, 200, await sendEodCard());
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }
        if (route === '/group-classes/add' || route === '/group-classes/rename' || route === '/group-classes/set-module'
          || route === '/group-classes/remove' || route === '/group-classes/assign' || route === '/group-classes/batch-assign') {
          send(res, 200, handleGroupClassAction(route, body));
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
          // 只保存采集侧配置（凭证/轮询/开关…）。通知 bot 凭证与长连接已归 dsh-feishu 管理，
          // 客户端直接调 /dsh-feishu/api/credentials；这里静默忽略旧客户端传来的 notify 字段。
          send(res, 200, saveFeishuConfig(body));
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
        if (route === '/loop/reply-draft') {
          // 待办完成后回应用户：用完成时定稿的答复生成一张草稿，可由人编辑后以本人身份发回原会话
          try {
            const action = loopStore.get(String(body.actionId ?? ''));
            if (!action) { send(res, 200, { ok: false, error: '处理记录不存在' }); return; }
            if (action.state !== 'review' && action.state !== 'sent') { send(res, 200, { ok: false, error: '还没有可回复的结论' }); return; }
            const todo = listTodos().find((t) => t.id === action.todoId);
            if (!todo) { send(res, 200, { ok: false, error: '待办已被删除' }); return; }
            const text = String(body.text ?? action.answer ?? '').trim();
            if (!text) { send(res, 200, { ok: false, error: '结论是空的，没有可回复的内容' }); return; }
            const src = loopSourceOf(todo);
            const id = 'draft_' + String(action.id).slice(-12) + '_' + Date.now().toString(36);
            const draft = upsertDraft({
              id,
              actionId: action.id,
              todoId: action.todoId,
              messageId: src.messageId || '',
              chatId: src.chatId || '',
              chatName: src.chatName || '',
              chatType: src.chatType || 'group',
              title: String(todo.text || '待办回复').slice(0, 80),
              category: todo.cat || 'other',
              link: src.link || '',
              question: String(src.quote || ''),
              text,
              preset: 'loop-reply',
              status: 'pending',
              createdAt: Date.now(),
            });
            send(res, 200, { ok: true, draft });
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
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
            const draft = await sendDraft(String(body.id ?? ''), body.text, { as: String(body.as || '') });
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

        /* ------------------------------------------------ 闭环（交互卡片驱动） */
        if (route === '/loop/track') {
          // 客户端建好会话并预填后回报：opening → running，开始收这个会话的 turn/end
          try {
            const action = loopStore.get(String(body.actionId ?? ''));
            const sessionId = String(body.sessionId ?? '');
            if (!action) {
              send(res, 200, { ok: false, error: '动作不存在' });
              return;
            }
            if (!sessionId) {
              send(res, 200, { ok: false, error: '缺 sessionId' });
              return;
            }
            if (action.state !== 'opening') {
              // 客户端重试 track（同一会话）：幂等返回，别让轮询反复报错
              if (action.state === 'running' && action.sessionId === sessionId) {
                send(res, 200, { ok: true, action });
                return;
              }
              send(res, 200, { ok: false, error: `当前状态不可跟踪（${action.state}）` });
              return;
            }
            if (tracked.has(sessionId) || loopStore.list().some((other) => other.id !== action.id && other.sessionId === sessionId)) {
              send(res, 200, { ok: false, error: '该会话已绑定其他处理记录' });
              return;
            }
            const next = loopStore.transition(action.id, 'running', { sessionId, startedAt: 0, pendingOpen: null, error: '' });
            untrack(action.id); // 同一动作重 track（客户端重开）时丢弃旧会话的正文
            tracked.set(sessionId, { actionId: action.id, reportCapture: createReportCapture(), parts: [], settleTimer: null, pending: false, ended: false, sawTurn: false, trackedAt: Date.now() });
            send(res, 200, { ok: true, action: next });
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }
        if (route === '/loop/start') {
          // 工作台手动发起：跳过飞书确认，直接生成待开请求（客户端取 /loop/pending 后开会话）
          try {
            const todoId = String(body.todoId ?? '');
            const todo = businessModule
              ? queryTodoList({ module: businessModule, businessScoped: true, id: todoId }).rows[0]
              : listTodos().find((t) => t.id === todoId);
            if (!todo || !todoId) {
              send(res, businessModule ? 404 : 200, { ok: false, error: '待办不存在' });
              return;
            }
            const reg = moduleStore.read();
            const moduleId = businessModule || String(todoModuleId(todo) || '');
            const existing = loopStore.byTodo(todo.id);
            if (businessModule && existing && LOOP_ACTIVE_STATES.has(existing.state) && actionModuleOf(existing.module) !== businessModule) {
              send(res, 409, { ok: false, error: '该待办已有其他业务线的处理记录' });
              return;
            }
            const action = loopStore.create({
              todoId: todo.id,
              module: moduleId === 'general' ? '' : moduleId,
              messageId: (todo.source || {}).messageId || '',
              chatId: reg.notifyChat || '',
            });
            // 已有活跃动作：原样返回（不重复推进）；notified 手动发起视同点了「去完成」
            if (action.state !== 'notified') {
              send(res, 200, { ok: true, action });
              return;
            }
            const mod = businessModule ? reg.modules.find((m) => m.id === businessModule) : loopModuleOf(todo);
            const pendingOpen = pendingOpenOf(action, mod, todo);
            const next = loopStore.transition(action.id, 'opening', { pendingOpen, module: mod.id, error: '' });
            send(res, 200, { ok: true, action: next, pendingOpen });
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }
        if (route === '/loop/send') {
          // 工作台手动验收：与卡片「已处理 / 使用AI回答」同语义（必须先有 review 态 answer）
          try {
            const action = loopStore.get(String(body.actionId ?? ''));
            if (!action) {
              send(res, 200, { ok: false, error: '动作不存在' });
              return;
            }
            if (action.state !== 'review') {
              send(res, 200, { ok: false, error: '当前状态不可发送' });
              return;
            }
            if (typeof body.text === 'string' && body.text.trim()) loopStore.patch(action.id, { answer: body.text.trim() });
            send(res, 200, { ok: true, action: await sendBack(loopStore.get(action.id)) });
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
            if (!LOOP_ACTIVE_STATES.has(action.state)) {
              send(res, 200, { ok: false, error: '当前状态不可丢弃' });
              return;
            }
            untrack(action.id);
            send(res, 200, { ok: true, action: loopStore.transition(action.id, 'dismissed', { pendingOpen: null }) });
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }
        if (route === '/loop/reopen') {
          try {
            const action = loopStore.get(String(body.actionId ?? ''));
            if (!action) { send(res, 200, { ok: false, error: '动作不存在' }); return; }
            if (action.state !== 'review') { send(res, 200, { ok: false, error: '当前状态不可重新处理' }); return; }
            const next = reopenAction(action);
            send(res, 200, { ok: true, action: next, pendingOpen: next.pendingOpen });
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }

        if (route.indexOf('/experience/') === 0) {
          const out = handleExperiencePost(route, body, businessModule);
          send(res, route === '/experience/save' && out && out.ok === false ? 400 : 200, out);          return;
        }

        if (route === '/client-error') {
          // 浏览器端渲染出错时把现场发回来，方便定位黑屏；日志封顶 1MB，超了只留后一半，别无限长
          try {
            const logFile = `${paths.root}/client-errors.log`;
            const line = `[${new Date().toISOString()}] ${String(body.message ?? '').slice(0, 2000)}\n${String(body.stack ?? '').slice(0, 4000)}\n`;
            fs.mkdirSync(paths.root, { recursive: true });
            fs.appendFileSync(logFile, line, 'utf8');
            const size = fs.statSync(logFile).size;
            if (size > 1024 * 1024) {
              let text = fs.readFileSync(logFile, 'utf8');
              let cut = text.length - 512 * 1024;
              const nl = text.indexOf('\n', cut);
              if (nl >= 0) cut = nl + 1;
              text = text.slice(cut);
              fs.writeFileSync(logFile, text, 'utf8');
            }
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
    try {
      if (sessionListenerOff) sessionListenerOff();
    } catch {
      /* 监听注销失败不影响停用 */
    }
    sessionListenerOff = null;
    untrack();
    if (loopCardDispatcher === handleCardAction) loopCardDispatcher = null;
    channel.dispose(); // 退订 dsh-feishu 的消息/卡片回调，并清掉注入的预设/经验 resolver
    setTodoHook(null); // 插件停用后别再往通知群发卡
    setTodoDoneHook(null);
    stopAutoTriage();
    stopBrief();
    stopFeishuCollector();
    dispose();
  };
}
