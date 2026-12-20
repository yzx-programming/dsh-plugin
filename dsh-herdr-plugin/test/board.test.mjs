import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardStore } from '../lib/board-store.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'herdr-board-'));
const fresh = (store, id = 'tm1') => store.create(id, { title: 'T', cwd: 'C:/r', objective: '', brief: null, briefPath: null, status: 'active', createdAt: 1, updatedAt: 1, createdBy: 'lead', members: [], contract: { version: 1, updatedAt: 1, updatedBy: 'lead', interfaces: [], boundaries: [], acceptance: [], testCommand: '' }, tasks: [], decisions: [], evidence: [], outbox: [], counters: { task: 0, decision: 0, evidence: 0, event: 0 }, closedAt: null, closeout: null });

test('store creates, reads, and mutates with revision increments', async () => {
  const s = new BoardStore({ dir: tmp() });
  const b = await fresh(s);
  assert.equal(b.revision, 0);
  assert.equal((await s.read('tm1')).title, 'T');
  const r = await s.mutate('tm1', (d) => { d.title = 'T2'; return { task: 'ok' }; });
  assert.equal(r.result.task, 'ok');
  assert.equal(r.board.revision, 1);
  assert.equal((await s.read('tm1')).title, 'T2');
  assert.equal(JSON.parse(readFileSync(join(s.dir, 'tm1', 'board.json'), 'utf8')).revision, 1);
});

test('store rejects unknown, invalid id, duplicate create', async () => {
  const s = new BoardStore({ dir: tmp() });
  await assert.rejects(() => s.read('missing'), { code: 'BOARD_NOT_FOUND' });
  await assert.rejects(() => s.read('../x'), { code: 'INVALID_TEAM_ID' });
  await fresh(s);
  await assert.rejects(() => fresh(s), { code: 'BOARD_EXISTS' });
});

test('mutator errors leave board unchanged and release the lock', async () => {
  const s = new BoardStore({ dir: tmp() });
  await fresh(s);
  await assert.rejects(() => s.mutate('tm1', () => { throw new Error('boom'); }), /boom/);
  assert.equal((await s.read('tm1')).revision, 0);
  await s.mutate('tm1', (d) => { d.title = 'after'; });
  assert.equal((await s.read('tm1')).title, 'after');
});

test('waiting lock times out, then stale lock can be reclaimed', async () => {
  const s = new BoardStore({ dir: tmp(), lockTimeoutMs: 60, lockStaleMs: 250 });
  await fresh(s);
  const lock = join(s.dir, 'tm1', '.lock');
  mkdirSync(lock);
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: 999999, token: 'x', createdAt: Date.now() }));
  await assert.rejects(() => s.mutate('tm1', (d) => { d.title = 'x'; }), { code: 'LOCK_TIMEOUT' });
  await new Promise((r) => setTimeout(r, 300));
  await s.mutate('tm1', (d) => { d.title = 'stolen'; });
  assert.equal((await s.read('tm1')).title, 'stolen');
  assert.equal(existsSync(lock), false);
});

import { renderBoard, renderBrief, renderCloseout } from '../lib/board-format.js';

const sample = () => ({
  id: 'tm1', revision: 3, title: '登录修复', cwd: 'D:/repo', objective: '修好登录', status: 'active',
  members: [{ slot: 'left', role: '前端', kind: 'claude' }, { slot: 'right', role: '后端', kind: 'claude' }],
  contract: { version: 2, updatedAt: 2, updatedBy: 'lead', interfaces: ['POST /login -> 200'], boundaries: ['前端不改后端目录'], acceptance: ['登录成功'], testCommand: 'npm test' },
  tasks: [{ id: 'T-001', title: '登录接口', description: '返回 token', owner: 'right', status: 'in_progress', dependsOn: [], acceptance: ['200'], owns: ['src/api'], blockReason: '等待字段确认', reviewNote: '', createdAt: 1, updatedAt: 2 }],
  decisions: [{ id: 'D-001', title: '字段名', conclusion: '用 accessToken', rationale: '与旧版一致', impact: ['前端'], recordedBy: 'right', recordedAt: 2 }],
  evidence: [{ id: 'E-001', taskId: 'T-001', files: ['src/api/login.js'], commits: [], checks: [{ command: 'npm test', result: '5 passed' }], unverified: ['浏览器实测'], note: '', recordedBy: 'right', recordedAt: 3 }],
  outbox: [{ id: 'O-0001', type: 'contract_changed', audience: ['left', 'right'], summary: '契约 v2', refs: ['contract', 'v2'], dedupeKey: 'x', status: 'pending', createdAt: 3 }],
});
const shown = { board: sample(), conflicts: [{ tasks: ['T-001', 'T-002'], owners: ['right', 'left'], paths: ['src/api', 'src/api/login.js'] }] };

test('renderers include contract, tasks, decisions, evidence and conflicts', () => {
  const boardText = renderBoard(shown);
  for (const s of ['契约 v2', 'POST /login -> 200', 'T-001', 'in_progress', '等待字段确认', 'D-001', 'accessToken', 'E-001', '5 passed', 'src/api', '浏览器实测']) assert.match(boardText, new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const brief = renderBrief(sample());
  for (const s of ['团队协作 brief', '登录修复', '契约版本：v2', 'T-001', '登录接口', 'D-001', 'npm test']) assert.ok(brief.includes(s), s);
  const closeout = renderCloseout(shown);
  assert.match(closeout, /收尾材料/);
  assert.match(closeout, /未验证项/);
  assert.match(closeout, /浏览器实测/);
});

import { BoardService, BoardError } from '../lib/board.js';

function svc() { const dir = tmp(); const store = new BoardStore({ dir }); return { dir, store, s: new BoardService({ store, briefDir: join(dir, 'briefs'), now: () => 1000 }) }; }
const base = { id: 'tm1', title: '测试', cwd: 'C:/repo', objective: '目标', template: 'frontend-backend',
  members: [{ slot: 'left', role: '前端', kind: 'claude' }, { slot: 'right', role: '后端', kind: 'claude' }] };

test('create writes brief and structures initial contract + tasks with keys', async () => {
  const { s, dir } = svc();
  const { board } = await s.createTeam({ ...base, contract: { interfaces: ['GET /a'], testCommand: 'npm test' }, tasks: [
    { key: 'ui', title: '页面', ownerSlot: 'left', owns: ['src/ui'] },
    { key: 'api', title: '接口', ownerSlot: 'right', dependsOn: ['ui'], owns: ['src/api'] } ] });
  assert.equal(board.contract.version, 1); assert.equal(board.tasks[1].id, 'T-002');
  assert.deepEqual(board.tasks[1].dependsOn, ['T-001']); assert.match(readFileSync(board.briefPath, 'utf8'), /团队协作 brief/);
  assert.throws(() => s.validateDraft({ ...base, tasks: [{ title: 'x', ownerSlot: 'nope' }] }), { code: 'UNKNOWN_MEMBER' });
  assert.throws(() => s.validateDraft({ ...base, tasks: [{ key: 'a', title: 'a', dependsOn: ['b'] }, { key: 'b', title: 'b', dependsOn: ['a'] }] }), { code: 'DEPENDENCY_CYCLE' });
  assert.equal(s.validateDraft({ ...base, tasks: [{ title: 'x', ownerSlot: 'left' }] }).ok, true);
});

test('contract update bumps version, refreshes brief, and checks revision', async () => {
  const { s } = svc(); const { board } = await s.createTeam({ ...base });
  const r = await s.setContract('tm1', { interfaces: ['POST /login -> 200'], testCommand: 'npm test' }, { actor: { kind: 'lead' } });
  assert.equal(r.board.contract.version, 2);
  assert.match(readFileSync(r.board.briefPath, 'utf8'), /POST \/login -> 200/);
  await assert.rejects(() => s.setContract('tm1', { interfaces: ['x'] }, { actor: { kind: 'lead' }, expectedRevision: 0 }), { code: 'STALE_REVISION' });
  await assert.rejects(() => s.setContract('tm1', { interfaces: ['y'] }, { actor: { kind: 'member', slot: 'left' } }), { code: 'FORBIDDEN' });
});

test('task FSM: claim, block, resume, submit, reject, resubmit, accept; illegal transitions', async () => {
  const { s } = svc(); await s.createTeam({ ...base, tasks: [{ key: 'api', title: '接口', ownerSlot: 'right', owns: ['src/api'] }] });
  const lead = { kind: 'lead' }, right = { kind: 'member', slot: 'right' }, left = { kind: 'member', slot: 'left' };
  await assert.rejects(() => s.transitionTask('tm1', 'T-001', 'claim', { actor: left }), { code: 'NOT_TASK_OWNER' });
  let r = await s.transitionTask('tm1', 'T-001', 'claim', { actor: right }); assert.equal(r.task.status, 'in_progress');
  await assert.rejects(() => s.transitionTask('tm1', 'T-001', 'accept', { actor: right }), { code: 'FORBIDDEN' });
  await assert.rejects(() => s.transitionTask('tm1', 'T-001', 'submit', { actor: lead }), { code: 'FORBIDDEN' });
  await assert.rejects(() => s.transitionTask('tm1', 'T-001', 'block', { actor: right }), { code: 'REASON_REQUIRED' });
  r = await s.transitionTask('tm1', 'T-001', 'block', { actor: right, reason: '等接口' }); assert.equal(r.task.blockReason, '等接口');
  r = await s.transitionTask('tm1', 'T-001', 'resume', { actor: right }); assert.equal(r.task.status, 'in_progress'); assert.equal(r.task.blockReason, '');
  r = await s.transitionTask('tm1', 'T-001', 'submit', { actor: right }); assert.equal(r.task.status, 'pending_acceptance');
  await assert.rejects(() => s.transitionTask('tm1', 'T-001', 'submit', { actor: right }), { code: 'INVALID_TRANSITION' });
  r = await s.transitionTask('tm1', 'T-001', 'reject', { actor: lead, reason: '缺错误码' }); assert.equal(r.task.status, 'in_progress'); assert.equal(r.task.reviewNote, '缺错误码');
  r = await s.transitionTask('tm1', 'T-001', 'submit', { actor: right }); assert.equal(r.task.reviewNote, '');
  await assert.rejects(() => s.transitionTask('tm1', 'T-001', 'accept', { actor: lead }), (e) => e.code === 'GATE_BLOCKED' && e.details.blockers.length > 0);
  await s.addEvidence('tm1', { taskId: 'T-001', files: ['src/api/a.js'], checks: [{ command: 'npm test', result: '3 passed', status: 'pass' }] }, { actor: right });
  r = await s.transitionTask('tm1', 'T-001', 'accept', { actor: lead }); assert.equal(r.task.status, 'done'); assert.equal(r.task.completedAt, 1000);
  await assert.rejects(() => s.transitionTask('tm1', 'T-001', 'cancel', { actor: lead }), { code: 'INVALID_TRANSITION' });
});

test('dependencies block claim until done; addTask/updateTask validate and detect cycles', async () => {
  const { s } = svc(); await s.createTeam({ ...base, tasks: [{ key: 'a', title: '先做', ownerSlot: 'left' }, { key: 'b', title: '后做', ownerSlot: 'right', dependsOn: ['a'] }] });
  const right = { kind: 'member', slot: 'right' }, left = { kind: 'member', slot: 'left' }, lead = { kind: 'lead' };
  await assert.rejects(() => s.transitionTask('tm1', 'T-002', 'claim', { actor: right }), { code: 'DEPENDENCIES_NOT_DONE' });
  await s.transitionTask('tm1', 'T-001', 'claim', { actor: left }); await s.transitionTask('tm1', 'T-001', 'submit', { actor: left });
  await s.addEvidence('tm1', { taskId: 'T-001', commits: ['abc123'], checks: [{ command: 'npm test', result: '3 passed', status: 'pass' }] }, { actor: left });
  await s.transitionTask('tm1', 'T-001', 'accept', { actor: lead });
  assert.equal((await s.transitionTask('tm1', 'T-002', 'claim', { actor: right })).task.status, 'in_progress');
  await assert.rejects(() => s.addTask('tm1', { title: '坏依赖', ownerSlot: 'left', dependsOn: ['T-404'] }, { actor: lead }), { code: 'INVALID_DEPENDENCY' });
  await assert.rejects(() => s.updateTask('tm1', 'T-002', { dependsOn: ['T-002'] }, { actor: lead }), { code: 'DEPENDENCY_CYCLE' });
  await assert.rejects(() => s.addTask('tm1', { title: '', ownerSlot: 'left' }, { actor: lead }), { code: 'INVALID_INPUT' });
  const t = await s.addTask('tm1', { title: '新任务', ownerSlot: 'left', owns: ['src/ui'] }, { actor: lead });
  assert.equal(t.task.id, 'T-003'); assert.equal(t.task.owner, 'left');
  const u = await s.updateTask('tm1', 'T-003', { title: '改名', ownerSlot: 'right', owns: ['src/api\\v2'] }, { actor: lead });
  assert.equal(u.task.title, '改名'); assert.equal(u.task.owner, 'right'); assert.deepEqual(u.task.owns, ['src/api/v2']);
  await assert.rejects(() => s.addTask('tm1', { title: 'x', owns: ['../secret'] }, { actor: lead }), { code: 'INVALID_INPUT' });
});

test('ownership overlap is reported between different owners, ignores terminal tasks', async () => {
  const { s } = svc(); await s.createTeam({ ...base, tasks: [
    { title: 'A', ownerSlot: 'left', owns: ['src/api', 'src/shared'] }, { title: 'B', ownerSlot: 'right', owns: ['src/api/handler.js', 'src/shared'] } ] });
  let shown = await s.show('tm1');
  assert.equal(shown.conflicts.length, 1); assert.deepEqual(shown.conflicts[0].tasks, ['T-001', 'T-002']); assert.deepEqual(shown.conflicts[0].paths, ['src/api', 'src/api/handler.js']);
  assert.match(shown.text, /写入重叠/); assert.match(shown.text, /src\/api/);
  await s.addTask('tm1', { title: 'C', ownerSlot: 'left', owns: ['src/api'] }, { actor: { kind: 'lead' } }); // 同 owner 不算
  // C 与 A 同 owner，但 C 与 B 仍是不同 owner 的重叠，所以新增一条 pair 冲突
  assert.equal((await s.show('tm1')).conflicts.length, 2);
  await s.transitionTask('tm1', 'T-001', 'cancel', { actor: { kind: 'lead' } });
  assert.equal((await s.show('tm1')).conflicts.length, 1);
  await s.transitionTask('tm1', 'T-002', 'cancel', { actor: { kind: 'lead' } });
  const after = await s.show('tm1'); assert.equal(after.conflicts.length, 0);
});

test('decisions and evidence are recorded with actor/time and validated', async () => {
  const { s } = svc(); await s.createTeam({ ...base, tasks: [{ title: '接口', ownerSlot: 'right' }] });
  const right = { kind: 'member', slot: 'right' }, left = { kind: 'member', slot: 'left' }, lead = { kind: 'lead' };
  await assert.rejects(() => s.addEvidence('tm1', { taskId: 'T-001', files: ['a.js'] }, { actor: left }), { code: 'NOT_TASK_OWNER' });
  await assert.rejects(() => s.addEvidence('tm1', { taskId: 'T-001' }, { actor: right }), { code: 'INVALID_INPUT' });
  const ev = await s.addEvidence('tm1', { taskId: 'T-001', files: ['server/a.js'], checks: [{ command: 'npm test', result: '3 passed' }], unverified: ['浏览器'] }, { actor: right });
  assert.equal(ev.evidence.id, 'E-001'); assert.equal(ev.evidence.recordedBy, 'right');
  const d = await s.addDecision('tm1', { title: '字段名', conclusion: 'accessToken', rationale: '兼容旧版', impact: ['前端'] }, { actor: right });
  assert.equal(d.decision.id, 'D-001'); assert.equal(d.decision.conclusion, 'accessToken');
  await assert.rejects(() => s.addDecision('tm1', { title: 'x' }, { actor: left }), { code: 'INVALID_INPUT' });
  const shown = await s.show('tm1'); assert.match(shown.text, /accessToken/); assert.match(shown.text, /npm test => 3 passed/);
  assert.ok((await s.store.read('tm1')).outbox.some((e) => e.type === 'decision_recorded' && e.status === 'pending'));
  assert.ok((await s.store.read('tm1')).outbox.some((e) => e.type === 'evidence_added'));
});

test('closeTeam writes closeout, blocks writes, and is idempotent', async () => {
  const { s } = svc(); await s.createTeam({ ...base, tasks: [{ title: '接口', ownerSlot: 'right', owns: ['server'] }] });
  const right = { kind: 'member', slot: 'right' }, lead = { kind: 'lead' };
  await s.addEvidence('tm1', { taskId: 'T-001', note: '接口已自测', unverified: ['真实浏览器未跑'] }, { actor: right });
  const closed = await s.closeTeam('tm1', { actor: lead }); assert.equal(closed.board.status, 'closed');
  assert.match(closed.board.closeout.text, /收尾材料/); assert.match(closed.board.closeout.text, /真实浏览器未跑/);
  const rev = closed.board.revision; const again = await s.closeTeam('tm1', { actor: lead });
  assert.equal(again.board.revision, rev);
  await assert.rejects(() => s.addTask('tm1', { title: '迟到的任务' }, { actor: lead }), { code: 'BOARD_CLOSED' });
  const out = await s.summarize('tm1'); assert.equal(out.text, closed.board.closeout.text);
});

test('P1 exit scenario: two members update contract, tasks, decisions, evidence to done', async () => {
  const { s } = svc(); const left = { kind: 'member', slot: 'left' }, right = { kind: 'member', slot: 'right' }, lead = { kind: 'lead' };
  await s.createTeam({ ...base, title: '待办应用', objective: '前后端各做一半', contract: { interfaces: ['GET /todos -> [{id,title,done}]'], boundaries: ['frontend/ 归前端，server/ 归后端'], acceptance: ['npm test 全绿'], testCommand: 'npm test' }, tasks: [
    { key: 'ui', title: '待办页面', ownerSlot: 'left', owns: ['frontend/'], acceptance: ['可勾选完成'] }, { key: 'api', title: '待办接口', ownerSlot: 'right', owns: ['server/'], acceptance: ['返回 id/title/done'] } ] });
  await s.transitionTask('tm1', 'T-001', 'claim', { actor: left }); await s.transitionTask('tm1', 'T-002', 'claim', { actor: right });
  await s.addDecision('tm1', { title: '完成字段类型', conclusion: 'done 用 boolean', impact: ['前端', '后端'] }, { actor: right });
  await s.setContract('tm1', { interfaces: ['GET /todos -> [{id:number,title:string,done:boolean}]'] }, { actor: lead });
  await s.addEvidence('tm1', { taskId: 'T-001', files: ['frontend/todo.js'], checks: [{ command: 'npm test', result: '2 passed', status: 'pass' }] }, { actor: left });
  await s.addEvidence('tm1', { taskId: 'T-002', files: ['server/todos.js'], checks: [{ command: 'npm test', result: '2 passed', status: 'pass' }] }, { actor: right });
  await s.transitionTask('tm1', 'T-001', 'submit', { actor: left }); await s.transitionTask('tm1', 'T-002', 'submit', { actor: right });
  await s.transitionTask('tm1', 'T-001', 'accept', { actor: lead }); await s.transitionTask('tm1', 'T-002', 'accept', { actor: lead });
  const shown = await s.show('tm1');
  assert.equal(shown.board.contract.version, 2); assert.deepEqual(shown.board.tasks.map((t) => t.status), ['done', 'done']);
  assert.equal(shown.board.decisions.length, 1); assert.equal(shown.board.evidence.length, 2); assert.equal(shown.conflicts.length, 0);
  assert.match(shown.text, /契约 v2/); assert.match(shown.text, /done 用 boolean/);
});
