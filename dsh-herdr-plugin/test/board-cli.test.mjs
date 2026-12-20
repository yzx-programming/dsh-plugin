import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardStore } from '../lib/board-store.js';
import { BoardService } from '../lib/board.js';
import { runBoardCli } from '../lib/board-cli.js';
import { runTeamCli } from '../lib/team-cli.js';
import { FakeCli, FakeServer } from './helpers.mjs';

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-board-cli-'));
  const boards = new BoardService({ store: new BoardStore({ dir: join(dir, 'boards') }), briefDir: join(dir, 'briefs') });
  await boards.createTeam({ id: 'tm1', title: '测试团队', cwd: dir, objective: '联调', members: [{ slot: 'left', role: '前端', kind: 'claude' }, { slot: 'right', role: '后端', kind: 'claude' }] });
  const out = []; const err = [];
  const run = (...argv) => runBoardCli(argv, { boards, out: (s) => out.push(s), err: (s) => err.push(s) });
  return { dir, boards, out, err, run };
}

test('CLI: lead adds task, member claims/blocks/resumes/submits, lead rejects/accepts', async () => {
  const h = await harness();
  assert.equal(await h.run('task', 'add', 'tm1', '--as', 'lead', '--title', '接口', '--owner', 'right', '--owns', 'server/api|server/db', '--acceptance', '返回 token|写测试'), 0);
  assert.equal(await h.run('task', 'claim', 'tm1', 'T-001', '--as', 'right'), 0);
  assert.match(h.out.join('\n'), /T-001.*in_progress/);
  assert.equal(await h.run('task', 'block', 'tm1', 'T-001', '--as', 'right', '--reason', '等字段'), 0);
  assert.match(h.out.join('\n'), /blocked/);
  assert.equal(await h.run('task', 'resume', 'tm1', 'T-001', '--as', 'right'), 0);
  assert.equal(await h.run('task', 'submit', 'tm1', 'T-001', '--as', 'right'), 0);
  assert.equal(await h.run('task', 'reject', 'tm1', 'T-001', '--as', 'lead', '--reason', '补测试'), 0);
  assert.equal(await h.run('task', 'submit', 'tm1', 'T-001', '--as', 'right'), 0);
  assert.equal(await h.run('task', 'accept', 'tm1', 'T-001', '--as', 'lead'), 1);
  assert.match(h.err.at(-1), /GATE_BLOCKED/);
  h.err.length = 0;
  assert.equal(await h.run('evidence', 'add', 'tm1', '--as', 'right', '--task', 'T-001', '--files', 'server/api/a.js', '--check', 'npm test => 3 passed => pass'), 0);
  assert.equal(await h.run('task', 'accept', 'tm1', 'T-001', '--as', 'lead'), 0);
  const shown = await h.boards.show('tm1');
  assert.equal(shown.board.tasks[0].status, 'done'); assert.equal(shown.board.tasks[0].owns.length, 2);
  assert.deepEqual(h.err, []);
});

test('CLI: contract, decision, evidence, revision and clear error output', async () => {
  const h = await harness();
  await h.boards.addTask('tm1', { title: '接口', ownerSlot: 'right' }, { actor: { kind: 'lead' } });
  assert.equal(await h.run('contract', 'set', 'tm1', '--as', 'lead', '--interfaces', 'GET /a -> 200', '--boundaries', 'server/ 归后端', '--acceptance', '测试绿', '--test-command', 'npm test', '--revision', '1'), 0);
  assert.equal(await h.run('decision', 'add', 'tm1', '--as', 'right', '--title', '字段名', '--conclusion', 'accessToken', '--rationale', '兼容旧版', '--impact', '前端'), 0);
  assert.equal(await h.run('evidence', 'add', 'tm1', '--as', 'right', '--task', 'T-001', '--files', 'server/a.js', '--check', 'npm test => 3 passed', '--check', 'node --check => ok', '--unverified', '真实浏览器'), 0);
  assert.equal(await h.run('board', 'show', 'tm1', '--json'), 0);
  const shown = JSON.parse(h.out.at(-1)); assert.equal(shown.board.contract.version, 2); assert.equal(shown.board.evidence[0].checks.length, 2);
  assert.equal(await h.run('task', 'claim', 'tm1', 'T-001', '--as', 'right', '--revision', '99'), 1);
  assert.match(h.err.at(-1), /\[STALE_REVISION\]/);
  assert.equal(await h.run('task', 'claim', 'tm1', 'T-001', '--as', 'left'), 1);
  assert.match(h.err.at(-1), /\[NOT_TASK_OWNER\]/);
  assert.equal(await h.run('task', 'claim', 'tm1', 'T-404', '--as', 'right'), 1);
  assert.match(h.err.at(-1), /\[TASK_NOT_FOUND\]/);
});

test('herdr-team start/close with boards creates and closes a team board', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-team-board-'));
  const cli = new FakeCli(); const server = new FakeServer(); const out = [];
  const boards = new BoardService({ store: new BoardStore({ dir: join(dir, 'boards') }), briefDir: join(dir, 'briefs') });
  const file = join(dir, 'team.json');
  const start = await runTeamCli(['start', 'frontend-backend', '--cwd', dir, '--title', '演示'], { cli, server, boards, file, out: (s) => out.push(s), err: () => {}, trust: () => {}, sleep: async () => {}, startAgent: async () => ({ ok: true }), makeName: (slot) => slot + '-a' });
  assert.equal(start, 0);
  const record = JSON.parse(readFileSync(file, 'utf8')).teams[0];
  assert.equal((await boards.show(record.id)).board.members.length, 2);
  const close = await runTeamCli(['close', record.id], { cli, server, boards, file, out: (s) => out.push(s), err: () => {} });
  assert.equal(close, 0); assert.equal((await boards.show(record.id)).board.status, 'closed');
});
