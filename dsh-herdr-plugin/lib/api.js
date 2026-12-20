// HTTP routes for the browser panel (loopback only). Mounted as a prefix route
// on the host webServer, mirroring the ai-workbench plugin's verified pattern.
//
//   GET  /herdr-orchestrator/api/state           -> { server, agents, tasks }
//   GET  /herdr-orchestrator/api/snapshot        -> herdr live snapshot
//   GET  /herdr-orchestrator/api/output?target=  -> raw agent terminal text
//   GET  /herdr-orchestrator/api/tasks           -> ledger tasks
//   POST /herdr-orchestrator/api/dispatch        -> { prompt, target?, kind?, title?, cwd? }
//   POST /herdr-orchestrator/api/respond         -> { target, keys? | text? }
//   POST /herdr-orchestrator/api/server/start    -> start detached server
//   POST /herdr-orchestrator/api/server/stop     -> stop plugin-owned server
//   POST /herdr-orchestrator/api/server/probe    -> probe server state
//   POST /herdr-orchestrator/api/workstation       -> create a team workstation
//   POST /herdr-orchestrator/api/workstation/close -> close a workstation's workspace
//   POST /herdr-orchestrator/api/workstation/message   -> message one pane
//   POST /herdr-orchestrator/api/workstation/broadcast -> message every pane
//   POST /herdr-orchestrator/api/workstation/summarize -> read-only closeout material
//   POST /herdr-orchestrator/api/focus             -> focus an agent inside Herdr
//
// Panel actions are user-initiated (button clicks), so the UI is the
// confirmation; these endpoints do not re-ask. Chat dispatch uses the
// ask-confirmed tool path instead.

import { loadRecentProjects, loadTeamTemplates } from './teams.js';

const BASE = '/herdr-orchestrator/api';
const ACTIVE = new Set(['dispatching', 'working', 'blocked']);

function isTrusted(req) {
  const addr = req.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr === 'localhost';
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) { reject(new Error('body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

export function registerHerdrApi(webServer, {
  cli, server, ledger, watcher, dispatcher, workstations, teams, boards, inbox, logger,
}) {
  const log = (level, msg) => { if (logger?.[level]) { try { logger[level](msg); } catch { /* ignore */ } } };

  return webServer.register({
    kind: 'prefix',
    path: BASE,
    async handler(req, res) {
      if (!isTrusted(req)) { send(res, 403, { error: 'loopback only' }); return; }
      const url = new URL(req.url, 'http://localhost');
      const route = (url.pathname.slice(BASE.length).replace(/\/+$/, '')) || '/';
      const method = (req.method || 'GET').toUpperCase();
      try {
        if (method === 'GET' && route === '/state') {
          const state = await server.probe();
          let agents = [];
          if (state === 'running') { try { agents = await cli.listAgents(); } catch (e) { log('warn', '[herdr] state list: ' + e.message); } }
          const templates = teams?.templates ? teams.templates() : loadTeamTemplates();
          const recentProjects = teams?.recent ? teams.recent() : loadRecentProjects();
          const boardSummaries = boards && typeof boards.listSummaries === 'function' ? await boards.listSummaries() : [];
          if (inbox && boardSummaries.length) {
            for (const b of boardSummaries) {
              try {
                const summary = await inbox.inbox.summary(b.id);
                const recent = (await inbox.inbox.list(b.id)).slice(-5).map((d) => ({
                  eventId: d.eventId, slot: d.slot, state: d.state, type: d.type, summary: d.summary,
                  createdAt: d.createdAt, lastError: d.lastError || '',
                }));
                b.inbox = { ...summary, recent };
              } catch { /* inbox is a read-only enhancement; never break /state */ }
            }
          }
          send(res, 200, {
            server: server.snapshotState(),
            agents,
            tasks: ledger.list({}),
            workstations: workstations?.list ? workstations.list({}) : [],
            boards: boardSummaries,
            templates,
            recentProjects,
          });
          return;
        }
        if (method === 'GET' && route === '/board') {
          const id = url.searchParams.get('workstationId') || '';
          if (!id) { send(res, 400, { error: 'workstationId required' }); return; }
          if (!boards) { send(res, 503, { error: 'team board service unavailable' }); return; }
          const shown = await boards.summarize(id);
          let inboxData = null;
          if (inbox) {
            try {
              inboxData = { summary: await inbox.inbox.summary(id), deliveries: (await inbox.inbox.list(id)).slice(-100) };
            } catch { /* optional */ }
          }
          send(res, 200, { ok: true, board: shown.board, conflicts: shown.conflicts, text: shown.text, inbox: inboxData });
          return;
        }
        if (method === 'GET' && route === '/snapshot') {
          const snap = await cli.snapshot();
          send(res, 200, snap);
          return;
        }
        if (method === 'GET' && route === '/output') {
          const target = url.searchParams.get('target');
          if (!target) { send(res, 400, { error: 'target required' }); return; }
          const source = url.searchParams.get('source') || undefined;
          const lines = url.searchParams.get('lines') ? Number(url.searchParams.get('lines')) : undefined;
          const text = await cli.readAgent(target, { source, lines });
          sendText(res, 200, String(text || ''));
          return;
        }
        if (method === 'GET' && route === '/tasks') {
          send(res, 200, { tasks: ledger.list({}) });
          return;
        }
        // 轻量：仅读账本（不调 herdr CLI），供会话行"herdr 在工作"标识轮询。
        // 含最新一条任务（含终态），以便结束后仍显示"herdr已完成/失败"。
        if (method === 'GET' && route === '/sessions') {
          const bySession = {};
          for (const t of ledger.list({})) {
            const sid = t.sessionId || '_none';
            const s = bySession[sid] || (bySession[sid] = { active: 0, working: 0, blocked: 0, titles: [], latest: null });
            if (!s.latest) s.latest = { status: t.status, updatedAt: t.updatedAt, title: t.title || t.id };
            if (ACTIVE.has(t.status)) {
              s.active++;
              if (t.status === 'blocked') s.blocked++; else s.working++;
              if (s.titles.length < 5) s.titles.push(t.title || t.id);
            }
          }
          send(res, 200, { bySession });
          return;
        }
        if (method === 'POST' && route === '/dispatch') {
          const body = await readBody(req);
          const result = await dispatcher(body, { sid: null });
          send(res, 200, result);
          return;
        }
        if (method === 'POST' && route === '/respond') {
          const body = await readBody(req);
          const target = String(body.target || '');
          if (!target) { send(res, 400, { error: 'target required' }); return; }
          if (Array.isArray(body.keys)) {
            const keys = body.keys.map(String);
            // 「批准回车」只对真正停在 blocked 的 Agent 生效。先读实时名册再发键，
            // 避免界面状态滞后时把普通输入/工作中断误当成批准，也不替用户选项。
            if (keys.some((k) => /^enter$/i.test(k.trim()))) {
              let agents;
              try { agents = await cli.listAgents(); }
              catch (e) { send(res, 503, { error: '暂时无法读取 Agent 状态，未发送批准：' + (e && e.message), code: 'AGENT_STATUS_UNAVAILABLE' }); return; }
              const hit = (agents || []).find((a) => a && (a.pane_id === target || a.target === target));
              if (!hit || hit.agent_status !== 'blocked') {
                send(res, 409, {
                  error: hit ? '仅等待输入（blocked）的 Agent 可以批准回车，当前状态：' + (hit.agent_status || 'unknown') : '名册中找不到该 Agent，无法确认它正在等待输入，未发送批准',
                  code: 'AGENT_NOT_BLOCKED', agentStatus: hit ? (hit.agent_status || 'unknown') : 'missing',
                });
                return;
              }
            }
            await cli.sendKeys(target, keys);
          }
          else if (body.text != null) await cli.prompt(target, String(body.text));
          else { send(res, 400, { error: 'keys or text required' }); return; }
          const t = ledger.findByTarget(target);
          if (t) { ledger.transition(t.id, 'working', { approvals: (t.approvals || 0) + 1 }); ledger.appendEvent(t.id, { type: 'responded', keys: body.keys, text: body.text }); }
          watcher.start();
          send(res, 200, { sent: true });
          return;
        }
        if (method === 'POST' && route === '/focus') {
          const body = await readBody(req);
          const target = String(body.target || '');
          if (!target) { send(res, 400, { error: 'target required' }); return; }
          await cli.agentFocus(target);
          send(res, 200, { focused: true, target });
          return;
        }
        if (method === 'POST' && route === '/workstation') {
          const body = await readBody(req);
          const result = await workstations.create(body, { sid: null });
          send(res, 200, result);
          return;
        }
        if (method === 'POST' && route === '/workstation/close') {
          const body = await readBody(req);
          const id = body.workstationId || body.id;
          if (!id) { send(res, 400, { error: 'workstationId required' }); return; }
          send(res, 200, await workstations.close({ workstationId: id }, { sid: null }));
          return;
        }
        if (method === 'POST' && route === '/workstation/message') {
          const body = await readBody(req);
          const id = body.workstationId || body.id;
          if (!id) { send(res, 400, { error: 'workstationId required' }); return; }
          const result = await workstations.message({
            workstationId: id, slot: body.slot, text: body.text,
          }, { sid: null });
          send(res, 200, result);
          return;
        }
        if (method === 'POST' && route === '/workstation/broadcast') {
          const body = await readBody(req);
          const id = body.workstationId || body.id;
          if (!id) { send(res, 400, { error: 'workstationId required' }); return; }
          const result = await workstations.broadcast({
            workstationId: id, text: body.text,
          }, { sid: null });
          send(res, 200, result);
          return;
        }
        if (method === 'POST' && route === '/workstation/summarize') {
          const body = await readBody(req);
          const id = body.workstationId || body.id;
          if (!id) { send(res, 400, { error: 'workstationId required' }); return; }
          send(res, 200, await workstations.summarize({ workstationId: id }));
          return;
        }
        if (method === 'POST' && route === '/server/start') {
          send(res, 200, await server.start());
          return;
        }
        if (method === 'POST' && route === '/server/stop') {
          send(res, 200, await server.stop());
          return;
        }
        if (method === 'POST' && route === '/server/probe') {
          const state = await server.probe();
          send(res, 200, { state, ...server.snapshotState() });
          return;
        }
        send(res, 404, { error: 'no such route', route, method });
      } catch (e) {
        log('warn', '[herdr] api error: ' + (e && e.message));
        if (e && e.code === 'BOARD_NOT_FOUND') { send(res, 404, { error: e.message, code: e.code }); return; }
        send(res, 500, { error: e && e.message, code: e && e.code });
      }
    },
  });
}
