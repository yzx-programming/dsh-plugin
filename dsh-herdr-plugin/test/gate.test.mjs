import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tempDir } from './helpers.mjs';
import { BoardStore } from '../lib/board-store.js';
import { BoardService } from '../lib/board.js';
import { assessTaskGate, normalizeCheckStatus, gateNotes } from '../lib/gate.js';
import { renderBoard, renderCloseout, acceptanceLabel } from '../lib/board-format.js';

const task = (over = {}) => ({ id: 'T-001', title: '实现接口', status: 'pending_acceptance', owner: 'left', owns: ['src/api'], dependsOn: [], acceptance: [], createdAt: 1, updatedAt: 1, ...over });
const evidence = (over = {}) => ({ id: 'E-001', taskId: 'T-001', files: ['src/api/a.js'], commits: [], checks: [{ command: 'npm test', result: '3 passed', status: 'pass' }], unverified: [], recordedBy: 'left', recordedAt: 2, contractVersion: 2, ...over });
const board = (over = {}) => ({
  id: 'tm1', title: '门禁', cwd: 'C:/repo', status: 'active', members: [{ slot: 'left' }, { slot: 'right' }],
  contract: { version: 2, testCommand: 'npm test', interfaces: [] }, tasks: [task()], evidence: [evidence()], decisions: [], outbox: [], closeout: null, ...over,
});
const codes = (gate, severity) => gate.issues.filter((i) => i.severity === severity).map((i) => i.code);

test('gate: verified evidence within owns with passing checks is ready; warnings are advisory', () => {
  let g = assessTaskGate(board(), task(), { now: 99 });
  assert.equal(g.level, 'ready');
  assert.equal(g.ready, true);
  assert.deepEqual([g.checks.pass, g.checks.fail, g.checks.unknown, g.checks.total], [1, 0, 0, 1]);
  assert.equal(g.checkedAt, 99);
  assert.deepEqual(g.evidenceIds, ['E-001']);

  const warn = board({ contract: { version: 3, testCommand: '' }, evidence: [evidence({ contractVersion: 2 })] });
  g = assessTaskGate(warn, task());
  assert.equal(g.ready, true);
  assert.equal(g.level, 'ready');
  assert.deepEqual(codes(g, 'warning').sort(), ['MISSING_TEST_COMMAND', 'STALE_EVIDENCE']);
  assert.equal(g.contractVersion, 3);
  assert.equal(g.evidenceContractVersion, 2);
  assert.equal(gateNotes(g).warnings.length, 2);
});

test('gate: missing evidence, fail and unknown checks, unverified items and partial pass all block', () => {
  let g = assessTaskGate(board({ evidence: [] }), task());
  assert.equal(g.level, 'missing_evidence');
  assert.deepEqual(codes(g, 'error'), ['NO_EVIDENCE']);
  assert.equal(g.ready, false);

  const mixed = evidence({ checks: [
    { command: 'unit', result: 'ok', status: 'pass' },
    { command: 'lint', result: '1 warning', status: 'fail' },
    { command: 'e2e', result: 'not run' },
  ], unverified: ['真实设备'] });
  g = assessTaskGate(board({ evidence: [mixed] }), task());
  assert.equal(g.ready, false);
  assert.equal(g.level, 'blocked');
  assert.deepEqual([g.checks.pass, g.checks.fail, g.checks.unknown], [1, 1, 1]);
  assert.ok(codes(g, 'error').includes('CHECKS_NOT_PASSED'));
  assert.ok(codes(g, 'error').includes('UNVERIFIED'));
  assert.match(g.blockers.find((b) => b.includes('验证结果未全部通过')), /lint=fail.*e2e=unknown/);
  const failOnly = assessTaskGate(board({ evidence: [evidence({ checks: [{ command: 'unit', result: 'red', status: 'fail' }] })] }), task());
  assert.deepEqual(codes(failOnly, 'error').sort(), ['CHECKS_NOT_PASSED', 'NO_PASSING_CHECK']);
  const noChecks = assessTaskGate(board({ evidence: [evidence({ checks: [] })] }), task());
  assert.deepEqual(codes(noChecks, 'error'), ['NO_CHECKS']);
  assert.equal(noChecks.level, 'incomplete');
  assert.equal(normalizeCheckStatus(undefined), 'unknown');
  assert.equal(normalizeCheckStatus('PASS'), 'pass');
  assert.throws(() => normalizeCheckStatus('skipped'), /pass \/ fail \/ unknown/);
});

test('gate: evidence must stay in owned paths, be part of a change and not overlap another open task', () => {
  let g = assessTaskGate(board({ evidence: [evidence({ files: ['src/other/a.js'], commits: [], checks: [{ command: 't', result: 'ok', status: 'pass' }] })] }), task());
  assert.deepEqual(codes(g, 'error'), ['OUT_OF_SCOPE']);
  assert.deepEqual(g.outsideScope, [{ evidenceId: 'E-001', file: 'src/other/a.js' }]);
  g = assessTaskGate(board({ evidence: [evidence({ files: [], commits: [], note: 'only a note' })] }), task());
  assert.deepEqual(codes(g, 'error'), ['NO_CHANGE_SCOPE']);
  g = assessTaskGate(board({ evidence: [evidence({ files: [], commits: ['abc123'] })] }), task());
  assert.equal(g.ready, true, 'commits count as change scope even without files');

  const overlapping = board({
    tasks: [task(), task({ id: 'T-002', owner: 'right', status: 'in_progress', owns: ['src/api/login.js'] })],
  });
  g = assessTaskGate(overlapping, overlapping.tasks[0]);
  assert.deepEqual(codes(g, 'error'), ['OWNERSHIP_CONFLICT']);
  assert.equal(g.conflicts.length, 1);
  const sameOwner = board({
    tasks: [task(), task({ id: 'T-002', owner: 'left', status: 'in_progress', owns: ['src/api/login.js'] })],
  });
  assert.equal(assessTaskGate(sameOwner, sameOwner.tasks[0]).ready, true, 'same owner is not a conflict');
});

test('gate: unfinished dependency blocks; finished dependency is ready; historical done is lenient', () => {
  const waiting = board({
    tasks: [task({ dependsOn: ['T-000'] }), task({ id: 'T-000', owner: 'right', status: 'in_progress', owns: ['src/legacy'] })],
  });
  let g = assessTaskGate(waiting, waiting.tasks[0]);
  assert.deepEqual(codes(g, 'error'), ['DEPENDENCY_NOT_DONE']);
  assert.match(g.blockers[0], /T-000.*in_progress/);
  waiting.tasks[1].status = 'done';
  assert.equal(assessTaskGate(waiting, waiting.tasks[0]).ready, true);

  const legacy = board({ evidence: [] });
  legacy.tasks[0].status = 'done';
  g = assessTaskGate(legacy, legacy.tasks[0]);
  assert.equal(g.ready, false);
  assert.equal(acceptanceLabel(legacy.tasks[0], g), '已完成（历史记录，缺门禁证据）');
});

async function serviceHarness() {
  const dir = tempDir('herdr-gate-');
  const { c, fn } = ((start) => { const c = { now: start }; return { c, fn: () => c.now }; })(1000);
  const emitted = [];
  const boards = new BoardService({
    store: new BoardStore({ dir: join(dir, 'boards') }), briefDir: join(dir, 'briefs'), now: fn,
    onEvents: async (board, events) => { emitted.push(...events.map((e) => ({ ...e, board: board.id }))); },
  });
  const lead = { actor: { kind: 'lead' } };
  const left = { actor: { kind: 'member', slot: 'left' } };
  const right = { actor: { kind: 'member', slot: 'right' } };
  await boards.createTeam({
    id: 'tm1', title: '验收测试', cwd: dir, objective: '证据说话',
    members: [{ slot: 'left', role: '前端' }, { slot: 'right', role: '后端' }],
    contract: { interfaces: ['GET /todos'], testCommand: 'npm test' },
    tasks: [
      { key: 'a', title: '接口 A', ownerSlot: 'left', owns: ['src/api'] },
      { key: 'b', title: '接口 B', ownerSlot: 'right', owns: ['src/ui'] },
    ],
  });
  const claimSubmit = async (id, actor) => {
    await boards.transitionTask('tm1', id, 'claim', actor);
    await boards.transitionTask('tm1', id, 'submit', actor);
  };
  await claimSubmit('T-001', left);
  return { dir, boards, emitted, lead, left, right, c, claimSubmit };
}

test('accept blocks without evidence, keeps task open and records a routed gate_blocked notification', async () => {
  const { boards, emitted, lead, c } = await serviceHarness();
  c.now = 2000;
  await assert.rejects(() => boards.transitionTask('tm1', 'T-001', 'accept', lead), (e) => {
    assert.equal(e.code, 'GATE_BLOCKED');
    assert.ok(e.details.blockers.some((b) => b.includes('缺少证据')));
    assert.equal(e.details.gate.issues[0].code, 'NO_EVIDENCE');
    return true;
  });
  const { board } = await boards.show('tm1');
  assert.equal(board.tasks[0].status, 'pending_acceptance');
  assert.equal(board.tasks[0].completedAt, null);
  assert.equal(board.tasks[0].acceptanceRecord, undefined);
  const blocked = board.outbox.filter((e) => e.type === 'gate_blocked');
  assert.equal(blocked.length, 1);
  assert.deepEqual(blocked[0].audience, ['left', 'lead']);
  assert.match(blocked[0].summary, /T-001.*门禁阻断/);
  assert.ok(!board.outbox.some((e) => e.type === 'task_accept'));
  assert.deepEqual(emitted.filter((e) => e.type === 'gate_blocked').map((e) => [e.id, e.audience]), [[blocked[0].id, ['left', 'lead']]]);

  await assert.rejects(() => boards.transitionTask('tm1', 'T-001', 'accept', lead), { code: 'GATE_BLOCKED' });
  const again = await boards.show('tm1');
  assert.equal(again.board.outbox.filter((e) => e.type === 'gate_blocked').length, 1, 'deduped on repeated attempts');
});

test('accept with passing evidence becomes verified with a durable acceptance record and task_accept event', async () => {
  const { boards, lead, left, c } = await serviceHarness();
  c.now = 2000;
  await boards.addEvidence('tm1', { taskId: 'T-001', files: ['src/api/todos.js'], checks: [{ command: 'npm test', result: '3 passed', status: 'pass' }] }, left);
  const pre = await boards.show('tm1');
  assert.equal(assessTaskGate(pre.board, pre.board.tasks[0]).level, 'ready');
  const r = await boards.transitionTask('tm1', 'T-001', 'accept', { ...lead, overrideReason: '不需要豁免' });
  assert.equal(r.task.status, 'done');
  assert.deepEqual(r.task.acceptanceRecord, { kind: 'verified', by: 'lead', at: 2000, contractVersion: 1, evidenceIds: ['E-001'] });
  assert.equal(r.gate.ready, true);
  assert.ok(pre.board.outbox.some((e) => e.type === 'evidence_added' && e.audience.join(',') === 'lead'));
  const board = (await boards.show('tm1')).board;
  assert.equal(board.outbox.filter((e) => e.type === 'task_accept').length, 1);
  assert.equal(board.outbox.filter((e) => e.type === 'gate_waived').length, 0);
  assert.equal(assessTaskGate(board, r.task).level, 'ready');
  assert.equal(acceptanceLabel(r.task, r.gate), '有证据完成');
  assert.match(renderBoard({ board }).toString(), /T-001 \[done\].*有证据完成/);
});

test('lead override records a waiver, notifies owner+lead, and renderers expose it without active gate noise', async () => {
  const { boards, emitted, lead, c } = await serviceHarness();
  c.now = 1500;
  await assert.rejects(() => boards.transitionTask('tm1', 'T-001', 'accept', lead), { code: 'GATE_BLOCKED' });
  c.now = 2000;
  const r = await boards.transitionTask('tm1', 'T-001', 'accept', { ...lead, overrideReason: '演示前先合并，周一补测' });
  assert.equal(r.task.status, 'done');
  assert.deepEqual(r.task.acceptanceRecord, { kind: 'waiver', reason: '演示前先合并，周一补测', by: 'lead', at: 2000 });
  const board = (await boards.show('tm1')).board;
  assert.equal(board.outbox.filter((e) => e.type === 'gate_waived').length, 1);
  const waivedEvent = board.outbox.find((e) => e.type === 'gate_waived');
  assert.deepEqual(waivedEvent.audience, ['left', 'lead']);
  assert.match(waivedEvent.summary, /演示前先合并.*缺少证据/);
  assert.equal(board.outbox.filter((e) => e.type === 'task_accept').length, 0, 'no contradictory generic task_accept');
  assert.equal(board.outbox.filter((e) => e.type === 'gate_blocked').length, 1);
  assert.equal(emitted.filter((e) => e.type === 'gate_waived').length, 1);

  const g = assessTaskGate(board, board.tasks[0]);
  assert.equal(g.level, 'waived');
  assert.equal(g.ready, false);
  assert.ok(codes(g, 'warning').includes('ACCEPTANCE_WAIVED'));
  assert.ok(codes(g, 'error').includes('NO_EVIDENCE'), 'raw blockers remain in the audit record');
  assert.equal(acceptanceLabel(board.tasks[0], g), '已豁免完成');
  const text = renderBoard({ board });
  assert.match(text, /T-001 \[done\].*已豁免完成/);
  assert.match(text, /豁免原因：演示前先合并，周一补测（lead）/);
  assert.doesNotMatch(text, /Outbox（只记录，不自动发送）/);
  assert.match(text, /事件收件箱（审计日志）/);
  assert.match(text, /投递状态与回执见 `herdr-team inbox tm1`/);
  const closeout = renderCloseout({ board });
  assert.match(closeout, /豁免完成：T-001（原因：演示前先合并，周一补测，by lead）/);
  assert.match(closeout, /待处理门禁问题：（无）/);
  assert.match(closeout, /门禁警告：1 条/);
  assert.match(closeout, /失败\/未知检查：（无）/);
});

test('closeout lists failed and unknown checks and pending gate questions for non-waived tasks', async () => {
  const { boards, lead, left, c } = await serviceHarness();
  c.now = 2000;
  await boards.addEvidence('tm1', { taskId: 'T-001', files: ['src/api/todos.js'], checks: [{ command: 'npm test', result: 'red', status: 'fail' }] }, left);
  await assert.rejects(() => boards.transitionTask('tm1', 'T-001', 'accept', lead), { code: 'GATE_BLOCKED' });
  const board = (await boards.show('tm1')).board;
  const text = renderCloseout({ board, conflicts: [] });
  assert.match(text, /门禁问题：.*验证结果未全部通过（1 项 fail）：npm test=fail/);
  assert.match(text, /失败\/未知检查：T-001：/);
  assert.match(text, /待处理门禁问题：.*T-001/);
  assert.match(text, /待验收（待补证据\/未就绪）：T-001（blocked）/);
});
