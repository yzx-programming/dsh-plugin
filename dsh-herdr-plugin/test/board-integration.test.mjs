import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHerdrApi } from '../lib/api.js';
import { BoardService } from '../lib/board.js';
import { BoardStore } from '../lib/board-store.js';
import { createTools } from '../lib/tools.js';

function makeApiHarness(boards) {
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
  });
  return { boardTool: list.find((t) => t.name === 'herdr_board'), workstationTool: list.find((t) => t.name === 'herdr_workstation'), answers, list };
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
