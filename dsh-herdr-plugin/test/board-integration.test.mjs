import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHerdrApi } from '../lib/api.js';
import { BoardService } from '../lib/board.js';
import { BoardStore } from '../lib/board-store.js';
import { createTools } from '../lib/tools.js';
import { InboxStore } from '../lib/inbox.js';

function makeApiHarness(boards, inbox = null) {
  let handler = null;
  const webServer = { register(opts) { handler = opts.handler; return { dispose() {} }; } };
  registerHerdrApi(webServer, {
    cli: { listAgents: async () => [] },
    server: { probe: async () => 'running', snapshotState: () => ({ state: 'running' }) },
    ledger: { list: () => [] },
    watcher: {},
    dispatcher: async () => ({}),
    workstations: { list: () => [] },
    teams: { templates: () => [], recent: () => [] },
    boards,
    inbox,
  });
  async function get(path) {
    let status = 0; let body = '';
    const res = { writeHead(s) { status = s; }, end(chunk) { body += chunk || ''; } };
    await handler({ method: 'GET', url: '/herdr-orchestrator/api' + path, socket: { remoteAddress: '127.0.0.1' } }, res);
    return { status, json: body ? JSON.parse(body) : null };
  }
  return { get };
}

test('GET /state exposes read-only boards summaries; GET /board returns text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-api-board-'));
  const boards = new BoardService({ store: new BoardStore({ dir: join(dir, 'boards') }), briefDir: join(dir, 'briefs') });
  await boards.createTeam({
    id: 'tm1', title: '团队板演示', objective: '一起交付',
    members: [{ slot: 'left', role: '前端' }, { slot: 'right', role: '后端' }],
    contract: { interfaces: ['GET /api/todos'] },
    tasks: [{ title: '实现接口', ownerSlot: 'right', owns: ['server/'], acceptance: ['返回 JSON'] }],
  });
  const h = makeApiHarness(boards);
  const state = await h.get('/state');
  assert.equal(state.status, 200);
  assert.equal(state.json.boards[0].id, 'tm1');
  assert.equal(state.json.boards[0].tasks[0].id, 'T-001');
  assert.equal(state.json.boards[0].tasks[0].status, 'todo');
  assert.equal(state.json.boards[0].tasks[0].owner, 'right');
  assert.equal(state.json.boards[0].tasks[0].evidenceCount, 0);

  const board = await h.get('/board?workstationId=tm1');
  assert.equal(board.status, 200);
  assert.equal(board.json.ok, true);
  assert.equal(board.json.board.id, 'tm1');
  assert.match(board.json.text, /T-001/);
  assert.equal((await h.get('/board')).status, 400);
  assert.equal((await h.get('/board?workstationId=nope')).status, 404);
});

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

function makeTools(boards, extra = {}) {
  const answers = [];
  const ctx = {
    get: (n) => n === 'userQuestions' ? { ask: async () => ({ answers: answers.shift() || [] }) } : undefined,
    agents: { currentInitiator: () => null },
  };
  const list = createTools({
    ctx, cli: extra.cli || {}, server: extra.server || {}, ledger: extra.ledger || {},
    watcher: extra.watcher || {}, originAgents: new Map(), dispatcher: extra.dispatcher || {},
    workstations: extra.workstations || {}, boards, resolveCwd: () => process.cwd(), logger: quietLogger,
    inbox: extra.inbox || null,
  });
  return { boardTool: list.find((t) => t.name === 'herdr_board'), workstationTool: list.find((t) => t.name === 'herdr_workstation'), inboxTool: list.find((t) => t.name === 'herdr_inbox'), answers, list };
}

test('herdr_board requires confirmation, then writes; show/closeout read-only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-board-tool-'));
  const boards = new BoardService({ store: new BoardStore({ dir: join(dir, 'boards') }), briefDir: join(dir, 'briefs') });
  await boards.createTeam({ id: 'tm1', title: '工具板', cwd: dir, members: [{ slot: 'left', role: '前端' }] });
  const { boardTool, answers } = makeTools(boards);
  assert.ok(boardTool, 'herdr_board 已注册');
  let r = await boardTool.execute({ action: 'task_add', workstationId: 'tm1', title: '写页面', ownerSlot: 'left', confirmed: true });
  assert.equal(r.ok, true); assert.match(r.text, /T-001/);
  r = await boardTool.execute({ action: 'task_accept', workstationId: 'tm1', taskId: 'T-001', confirmed: false });
  assert.equal(r.ok, false); assert.equal((await boards.show('tm1')).board.tasks[0].status, 'todo');
  r = await boardTool.execute({ action: 'show', workstationId: 'tm1' });
  assert.equal(r.ok, true); assert.match(r.text, /T-001/);
  r = await boardTool.execute({ action: 'task_add', workstationId: 'tm1', title: '', confirmed: true });
  assert.equal(r.ok, false); assert.match(r.text, /INVALID_INPUT/);

  // 内置确认通道：用户选择「确认」才落盘
  answers.push([{ id: 'herdr_confirm', selected: '确认' }]);
  r = await boardTool.execute({ action: 'contract_set', workstationId: 'tm1', interfaces: ['GET /todos'], confirmed: false });
  assert.equal(r.ok, true);
  assert.equal((await boards.show('tm1')).board.contract.version, 2);
  r = await boardTool.execute({ action: 'closeout', workstationId: 'tm1' });
  assert.equal(r.ok, true); assert.match(r.text, /T-001/);
});

test('herdr_workstation forwards contract/tasks to create and exposes new schema', async () => {
  const boards = new BoardService({ store: new BoardStore({ dir: join(tmpdir(), 'herdr-ws-board-unused-' + Date.now()) }), briefDir: null });
  let received = null;
  const workstations = {
    create: async (args) => {
      received = args;
      return { created: true, workstationId: 'tm1', title: '契约工位', workspaceId: 'w1', cwd: args.cwd || '.', panes: [] };
    },
  };
  const { workstationTool, answers } = makeTools(boards, { workstations });
  assert.ok(workstationTool.parameters.properties.contract, 'contract schema 存在');
  assert.ok(workstationTool.parameters.properties.tasks, 'tasks schema 存在');
  const contract = { interfaces: ['GET /todos'], testCommand: 'npm test' };
  const tasks = [{ key: 'api', title: '实现接口', ownerSlot: 'right', owns: ['server/'] }];
  answers.push([{ id: 'herdr_confirm', selected: '确认创建' }]);
  const r = await workstationTool.execute({ action: 'create', title: '契约工位', cwd: 'D:/repo', contract, tasks, confirmed: false });
  assert.equal(r.ok, true);
  assert.equal(received.contract, contract);
  assert.equal(received.tasks, tasks);
});

test('API /state and /board expose durable inbox summaries without board writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-api-inbox-'));
  const store = new BoardStore({ dir: join(dir, 'boards') });
  const inboxStore = new InboxStore({ dir: store.dir, store });
  const boards = new BoardService({
    store, briefDir: join(dir, 'briefs'),
    onEvents: async (board, events) => { for (const event of events) await inboxStore.ingest(board.id, { event, slots: event.audience, now: 1000 }); },
  });
  await boards.createTeam({ id: 'tm1', title: '收件箱 API', members: [{ slot: 'left', role: '前端', paneId: 'w1:p1' }] });
  await boards.addTask('tm1', { title: 'A', ownerSlot: 'left' }, { actor: { kind: 'lead' } });
  const events = (await boards.show('tm1')).board.outbox;
  assert.ok(events.length >= 1);
  for (const event of events) await inboxStore.ingest('tm1', { event, slots: event.audience, now: 1000 });
  const revision = (await boards.show('tm1')).board.revision;
  const h = makeApiHarness(boards, { inbox: inboxStore });
  const state = await h.get('/state');
  assert.equal(state.status, 200);
  const summary = state.json.boards[0].inbox;
  assert.equal(summary.total, events.reduce((n, e) => n + e.audience.length, 0));
  assert.equal(summary.pending, summary.total);
  assert.equal(summary.unread, summary.total);
  assert.ok(summary.recent.length >= 1 && summary.recent.length <= 5);
  assert.ok(summary.recent.every((r) => r.eventId && r.slot && r.state === 'pending' && r.summary));
  const board = await h.get('/board?workstationId=tm1');
  assert.equal(board.status, 200);
  assert.equal(board.json.inbox.summary.total, summary.total);
  assert.equal(board.json.inbox.deliveries.length, summary.total);
  assert.equal((await boards.show('tm1')).board.revision, revision, 'inbox ingest never touches board revision');
});

test('herdr_inbox lists, confirms ack, and replays failed rows only through the tool', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-tool-inbox-'));
  const store = new BoardStore({ dir: join(dir, 'boards') });
  let boards;
  const inboxStore = new InboxStore({ dir: store.dir, store });
  inboxStore.leaseMs = 10;
  boards = new BoardService({
    store, briefDir: join(dir, 'briefs'),
    onEvents: async (board, events) => { for (const event of events) await inboxStore.ingest(board.id, { event, slots: event.audience, now: 1000 }); },
  });
  await boards.createTeam({ id: 'tm1', title: '工具收件箱', members: [{ slot: 'left', role: '前端', paneId: 'w1:p1' }] });
  await boards.addTask('tm1', { title: 'A', ownerSlot: 'left' }, { actor: { kind: 'lead' } });
  const eventId = (await boards.show('tm1')).board.outbox[0].id;
  const { inboxTool, answers, boardTool } = makeTools(boards, { inbox: { inbox: inboxStore } });
  assert.ok(inboxTool, 'herdr_inbox 已注册');
  assert.deepEqual(inboxTool.parameters.properties.action.enum, ['list', 'ack', 'replay']);
  assert.ok(boardTool.parameters.properties.audience && boardTool.parameters.properties.overrideReason);
  assert.equal(boardTool.parameters.properties.checks.items.properties.status.enum.join(','), 'pass,fail,unknown');

  let r = await inboxTool.execute({ action: 'list', teamId: 'tm1', slot: 'left' });
  assert.equal(r.ok, true);
  assert.match(r.text, /待投递/);
  assert.match(r.text, new RegExp(eventId));
  assert.equal((await inboxStore.list('tm1')).find((d) => d.slot === 'left').state, 'pending');
  r = await inboxTool.execute({ action: 'list', teamId: 'tm1', slot: 'ghost' });
  assert.equal(r.ok, false);
  r = await inboxTool.execute({ action: 'list', teamId: 'missing' });
  assert.equal(r.ok, false);

  answers.push([{ id: 'herdr_confirm', selected: '取消' }]);
  r = await inboxTool.execute({ action: 'ack', teamId: 'tm1', slot: 'left', eventId });
  assert.equal(r.ok, false);
  assert.equal((await inboxStore.list('tm1')).find((d) => d.slot === 'left').state, 'pending');
  answers.push([{ id: 'herdr_confirm', selected: '确认' }]);
  r = await inboxTool.execute({ action: 'ack', teamId: 'tm1', slot: 'left', eventId });
  assert.equal(r.ok, true);
  assert.match(r.text, /已读：匹配 1 条，更新 1 条/);
  assert.equal((await inboxStore.list('tm1')).find((d) => d.slot === 'left').state, 'acked');
  const rev = (await boards.show('tm1')).board.revision;

  r = await inboxTool.execute({ action: 'replay', teamId: 'tm1', eventId: 'all' });
  assert.equal(r.ok, false);
  assert.match(r.text, /必须指定 slot/);
  r = await inboxTool.execute({ action: 'replay', teamId: 'tm1', slot: 'left', eventId, confirmed: true });
  assert.equal(r.ok, true, 'acked rows are not replayed');
  assert.match(r.text, /重置 0 条/);
  assert.equal((await boards.show('tm1')).board.revision, rev);

  // Deliver failure to failed, then confirm replay.
  await inboxTool.execute({ action: 'ack', teamId: 'tm1', slot: 'lead', eventId, confirmed: true });
  // ack lead does not matter for left; create a fresh event and fail it manually.
  await boards.addTask('tm1', { title: 'B', ownerSlot: 'left' }, { actor: { kind: 'lead' } });
  const second = (await boards.show('tm1')).board.outbox.filter((e) => e.type === 'task_added').at(-1);
  for (let i = 0; i < 3; i += 1) {
    await inboxStore.claim('tm1', { slot: 'left', now: 1000 + i, maxAttempts: 1, leaseMs: 10 });
    await inboxStore.markFailed('tm1', { eventId: second.id, slot: 'left', error: 'pane gone', now: 1000 + i, maxAttempts: 1 });
  }
  assert.equal((await inboxStore.list('tm1')).find((d) => d.eventId === second.id && d.slot === 'left').state, 'failed');
  r = await inboxTool.execute({ action: 'replay', teamId: 'tm1', slot: 'left', eventId: second.id, confirmed: false });
  assert.equal(r.ok, false);
  answers.push([{ id: 'herdr_confirm', selected: '确认' }]);
  r = await inboxTool.execute({ action: 'replay', teamId: 'tm1', slot: 'left', eventId: second.id });
  assert.equal(r.ok, true);
  assert.match(r.text, /重置 1 条/);
  const row = (await inboxStore.list('tm1')).find((d) => d.eventId === second.id && d.slot === 'left');
  assert.deepEqual([row.state, row.attempts], ['pending', 0]);
  r = await inboxTool.execute({ action: 'nope', teamId: 'tm1' });
  assert.equal(r.ok, false);
  assert.match(r.text, /未知 action/);
});
