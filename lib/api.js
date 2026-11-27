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
  saveTodos,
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
  upsertDraft,
  userStatus,
} from './feishu.js';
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
} from './triage.js';
import { migrateFromJson, searchMessages, searchTodos, dbStats } from './db.js';
import { readSessionEvents } from './session-feed.js';
import { moduleStore } from './modules.js';

const BASE = '/ai-workbench/api';
const MAX_BODY = 1024 * 1024;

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

/** 一份总览：首页一次拿全，少发几次请求。 */
function state() {
  return {
    links: readLinks().links,
    todos: readTodos().todos,
    notes: listNotes().notes,
    vault: vaultStatus(),
    feishu: feishuSummary(),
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
  });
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
          send(res, 200, Object.assign(feishuState(), { summaries: triageSummaryMap() }));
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
          send(res, 200, { ok: true, todos: listTodos(), stats: todoStats() });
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
          send(res, 200, { ok: true, items: listItems(url.searchParams.get('module') || '', Number(url.searchParams.get('limit') || 200)) });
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
          send(res, 200, { ok: true, ...saveTodos(body.todos) });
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
    stopAutoTriage();
    stopFeishuCollector();
    dispose();
  };
}
