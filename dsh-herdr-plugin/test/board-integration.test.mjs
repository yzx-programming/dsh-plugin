import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHerdrApi } from '../lib/api.js';
import { BoardService } from '../lib/board.js';
import { BoardStore } from '../lib/board-store.js';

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
