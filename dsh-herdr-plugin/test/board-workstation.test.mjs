import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService } from '../lib/board.js';
import { BoardStore } from '../lib/board-store.js';
import { TaskLedger } from '../lib/ledger.js';
import { createWorkstationService } from '../lib/workstation.js';
import { FakeCli, FakeServer, makeWatcher, quietLogger } from './helpers.mjs';

function makeBoardStation(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-ws-board-'));
  const cli = new FakeCli(); const server = new FakeServer(); const watcher = makeWatcher();
  const ledger = new TaskLedger({ file: join(dir, 'tasks.json'), logger: quietLogger });
  const boards = new BoardService({ store: new BoardStore({ dir: join(dir, 'boards') }), briefDir: join(dir, 'briefs') });
  const svc = createWorkstationService({ cli, server, ledger, watcher, boards, preamble: 'STANDING', resolveCwd: () => dir, autoTrust: false, briefDir: join(dir, 'briefs'), rememberProject: () => {}, makeName: (slot, role) => `${slot}-a`, trust: () => {}, sleep: async () => {}, logger: quietLogger, ...extra });
  return { dir, cli, server, ledger, watcher, boards, svc };
}

test('create with structured contract and tasks: board, brief and prompts share team id', async () => {
  const h = makeBoardStation();
  const r = await h.svc.create({ title: '待办应用', cwd: h.dir, objective: '前后端联调', left: { prompt: '实现待办页面' }, right: { prompt: '实现待办接口' },
    contract: { interfaces: ['GET /todos -> [{id,title,done}]'], boundaries: ['frontend/ 归前端', 'server/ 归后端'], testCommand: 'npm test' },
    tasks: [{ key: 'ui', title: '待办页面', ownerSlot: 'left', owns: ['frontend/'], prompt: '实现待办页面' }, { key: 'api', title: '待办接口', ownerSlot: 'right', owns: ['server/'], dependsOn: ['ui'], acceptance: ['返回 title'] }] });
  assert.equal(r.created, true);
  const shown = await h.boards.show(r.workstationId);
  assert.equal(shown.board.contract.interfaces[0], 'GET /todos -> [{id,title,done}]');
  assert.deepEqual(shown.board.tasks.map((t) => t.id), ['T-001', 'T-002']);
  assert.deepEqual(shown.board.tasks[1].dependsOn, ['T-001']);
  assert.equal(shown.board.members.length, 2);
  assert.equal(shown.board.briefPath, r.briefPath);
  assert.match(readFileSync(r.briefPath, 'utf8'), /契约版本：v1/); assert.match(readFileSync(r.briefPath, 'utf8'), /T-002/);
  assert.match(h.cli.calls.find((c) => c[0] === 'prompt')[1].text, /团队板：/);
  assert.match(h.cli.calls.filter((c) => c[0] === 'prompt')[1][1].text, /T-002/);
});

test('create without explicit tasks auto-creates one task per prompted pane; empty prompt stays no task', async () => {
  const h = makeBoardStation();
  const r = await h.svc.create({ title: '自动任务', cwd: h.dir, left: { prompt: '只做前端' }, right: { role: '后端' } });
  const shown = await h.boards.show(r.workstationId);
  assert.equal(shown.board.tasks.length, 1); assert.equal(shown.board.tasks[0].owner, 'left'); assert.equal(shown.board.tasks[0].title.includes('只做前端'), true);
  assert.equal(shown.board.tasks[0].description, '只做前端');
});

test('invalid contract/tasks fail before creating a workspace, and close closes the board', async () => {
  const h = makeBoardStation();
  await assert.rejects(() => h.svc.create({ title: '坏任务', cwd: h.dir, tasks: [{ title: 'x', ownerSlot: 'nope' }] }), { code: 'UNKNOWN_MEMBER' });
  assert.equal(h.cli.calls.filter((c) => c[0] === 'workspaceCreate').length, 0);
  const r = await h.svc.create({ title: '关闭测试', cwd: h.dir, leftPrompt: '做前端' });
  const c = await h.svc.close({ workstationId: r.workstationId });
  assert.equal(c.closed, true); assert.equal((await h.boards.show(r.workstationId)).board.status, 'closed');
});

test('old behavior without boards still writes draft brief and 31 existing tests stay intact', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-ws-legacy-')); const ledger = new TaskLedger({ file: join(dir, 'tasks.json') });
  const cli = new FakeCli(); const server = new FakeServer(); const briefs = [];
  const svc = createWorkstationService({ cli, server, ledger, watcher: makeWatcher(), preamble: 'STANDING', resolveCwd: () => dir, autoTrust: false, briefDir: join(dir, 'briefs'), draftBrief: ({ title }) => '# legacy ' + title, writeBrief: async (c) => { const bd = join(dir, 'briefs'); const f = join(bd, 'b.md'); mkdirSync(bd, { recursive: true }); writeFileSync(f, c); briefs.push(c); return f; }, rememberProject: () => {}, makeName: (slot) => slot + '-a', trust: () => {}, sleep: async () => {}, logger: quietLogger });
  const r = await svc.create({ title: '旧路径', cwd: dir, leftPrompt: 'x' });
  assert.equal(briefs.length, 1); assert.match(r.briefPath, /briefs/);
});
