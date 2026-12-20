import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  normalizeLayout, dualLayout, applySlotOverrides, flattenLeaves, firstLeaf,
  countLeaves, isInternal, presetLayout, LAYOUT_PRESET_IDS,
} from '../lib/layout.js';
import {
  loadTeamTemplates, getTeamTemplate, loadRecentProjects, rememberRecentProject,
  buildTeamBrief, writeBriefFile, slotLabel, templatePanes,
} from '../lib/teams.js';
import { TaskLedger, ACTIVE_STATUSES } from '../lib/ledger.js';
import { composePrompt, normalizePreamble } from '../lib/prompt.js';
import { agentStartArgs, newAgentName, startAgentWithRetry } from '../lib/agents.js';
import { ensureCodexTrust } from '../lib/trust.js';
import { Watcher } from '../lib/watcher.js';
import { tempDir, FakeCli, FakeServer, makeWatcher, quietLogger } from './helpers.mjs';
import { createDispatcher } from '../lib/dispatch.js';

test('layout: dual layout, auto slots and overrides', () => {
  const dual = dualLayout({ role: '前端', kind: 'claude' }, { role: '后端', prompt: '做后端' });
  const { layout, leaves } = normalizeLayout(dual);
  assert.equal(layout.direction, 'right');
  assert.equal(layout.ratio, 0.5);
  assert.equal(leaves.length, 2);
  assert.deepEqual(leaves.map((l) => [l.slot, l.role, l.kind]), [
    ['left', '前端', 'claude'], ['right', '后端', 'claude'],
  ]);
  assert.equal(leaves[1].prompt, '做后端');

  const auto = normalizeLayout({
    direction: 'down',
    first: { role: '上' },
    second: { direction: 'right', first: { role: '下左' }, second: { role: '下右' } },
  });
  assert.equal(countLeaves(auto.layout), 3);
  assert.deepEqual(flattenLeaves(auto.layout).map((l) => l.slot), ['pane1', 'pane2', 'pane3']);
  assert.equal(firstLeaf(auto.layout).role, '上');
  assert.equal(isInternal(auto.layout), true);

  const patched = applySlotOverrides(auto.layout, { pane2: { role: '后端', kind: 'codex', cwd: '/x', prompt: '  p  ' } });
  const target = flattenLeaves(patched).find((l) => l.slot === 'pane2');
  assert.equal(target.role, '后端');
  assert.equal(target.kind, 'codex');
  assert.equal(target.cwd, '/x');
  assert.equal(target.prompt, 'p');
  // original stays untouched
  assert.equal(flattenLeaves(auto.layout).find((l) => l.slot === 'pane2').role, '下左');
});

test('layout: rejects invalid definitions', () => {
  assert.throws(() => normalizeLayout(null), /缺少布局/);
  assert.throws(() => normalizeLayout({ slot: 'left' }), /至少需要 2/);
  assert.throws(() => normalizeLayout({ direction: 'left', first: { slot: 'a' }, second: { slot: 'b' } }), /方向非法/);
  assert.throws(() => normalizeLayout({ direction: 'right', ratio: 1, first: { slot: 'a' }, second: { slot: 'b' } }), /ratio/);
  assert.throws(() => normalizeLayout({ direction: 'right', first: { slot: 'a' }, second: { slot: 'a' } }), /重复/);
  assert.throws(() => normalizeLayout({ direction: 'right', first: { slot: '1bad' }, second: { slot: 'b' } }), /slot 非法/);
  const seven = {
    direction: 'right', first: { slot: 'a' }, second: {
      direction: 'right', first: { slot: 'b' }, second: {
        direction: 'right', first: { slot: 'c' }, second: {
          direction: 'right', first: { slot: 'd' }, second: {
            direction: 'right', first: { slot: 'e' }, second: {
              direction: 'right', first: { slot: 'f' }, second: { slot: 'g' },
            },
          },
        },
      },
    },
  };
  assert.throws(() => normalizeLayout(seven), /最多支持 6/);
});

test('layout presets: row, column, left-right-stack and four-grid', () => {
  assert.deepEqual(LAYOUT_PRESET_IDS, ['row', 'column', 'left-right-stack', 'four-grid']);
  const row = presetLayout('row');
  assert.deepEqual(row.leaves.map((l) => [l.slot, l.role, l.kind]), [['left', '前端', 'claude'], ['right', '后端', 'claude']]);
  assert.equal(row.layout.direction, 'right');

  const column = presetLayout('column');
  assert.deepEqual(column.leaves.map((l) => [l.slot, l.role, l.kind]), [['top', '前端', 'claude'], ['bottom', '后端', 'claude']]);
  assert.equal(column.layout.direction, 'down');

  const stack = presetLayout('left-right-stack');
  assert.deepEqual(stack.leaves.map((l) => [l.slot, l.role, l.kind]), [
    ['left', '前端', 'claude'], ['right', '后端', 'claude'], ['bottom', '测试', 'claude'],
  ]);
  assert.equal(stack.layout.direction, 'right');
  assert.equal(stack.layout.second.direction, 'down');

  const grid = presetLayout('four-grid');
  assert.deepEqual(grid.leaves.map((l) => [l.slot, l.role, l.kind]), [
    ['left-top', '左上', 'claude'],
    ['left-bottom', '左下', 'claude'],
    ['right-top', '右上', 'claude'],
    ['right-bottom', '右下', 'claude'],
  ]);
  assert.equal(grid.layout.direction, 'right');
  assert.equal(grid.layout.first.direction, 'down');
  assert.equal(grid.layout.second.direction, 'down');

  assert.throws(() => presetLayout('grid'), /未知布局预设/);
  assert.throws(() => presetLayout(''), /未知布局预设/);
  assert.throws(() => presetLayout('__proto__'), /未知布局预设/);
});

test('teams: builtins, custom merge, panes shorthand and malformed rows', () => {
  const dir = tempDir();
  const file = join(dir, 'team-templates.json');
  const empty = loadTeamTemplates({ file });
  assert.deepEqual(empty.map((t) => t.id), ['frontend-backend', 'builder-reviewer', 'top-bottom', 'left-right-stack']);
  assert.equal(slotLabel('left'), '左栏');
  assert.equal(slotLabel('other'), 'other');
  assert.equal(templatePanes(empty[0]).length, 2);

  writeFileSync(file, JSON.stringify({ templates: [
    { id: 'builder-reviewer', title: '改造版评审', layout: dualLayout({ role: '实现' }, { role: '评审' }) },
    { id: 'full-stack', title: '全栈三栏', description: '三栏', panes: [{ role: '前端' }, { role: '后端' }, { role: '测试', kind: 'codex' }] },
    { id: 'broken', layout: { slot: 'only-one' } },
    null,
  ] }));
  const loaded = loadTeamTemplates({ file });
  assert.deepEqual(loaded.map((t) => t.id), ['frontend-backend', 'builder-reviewer', 'top-bottom', 'left-right-stack', 'full-stack']);
  const review = getTeamTemplate('builder-reviewer', { file });
  assert.equal(review.title, '改造版评审');
  assert.equal(review.builtin, false);
  assert.equal(review.panes[0].role, '实现');
  const full = getTeamTemplate('full-stack', { file });
  assert.equal(full.panes.length, 3);
  assert.deepEqual(full.panes.map((p) => p.slot), ['left', 'right', 'pane3']);
  assert.equal(getTeamTemplate('missing', { file }), null);
  assert.equal(getTeamTemplate('', { file }), null);
  assert.equal(loadTeamTemplates({ file: join(dir, 'nope.json') }).length, 4);
  const topBottom = getTeamTemplate('top-bottom');
  assert.deepEqual(topBottom.panes.map((p) => [p.slot, p.role]), [['top', '前端'], ['bottom', '后端']]);
  const stack = getTeamTemplate('left-right-stack');
  assert.deepEqual(stack.panes.map((p) => [p.slot, p.role]), [['left', '前端'], ['right', '后端'], ['bottom', '测试']]);
});

test('teams: recent projects dedupe, order and cap; invalid file tolerated', () => {
  const dir = tempDir();
  const file = join(dir, 'recent.json');
  assert.deepEqual(loadRecentProjects({ file }), []);
  for (let i = 0; i < 10; i++) {
    rememberRecentProject({ cwd: `C:/repo${i}`, template: 'frontend-backend', title: `T${i}` }, { file });
    // ensure distinct updatedAt ordering
    const data = JSON.parse(readFileSync(file, 'utf8'));
    data.projects[0].updatedAt = 1000 + i;
    writeFileSync(file, JSON.stringify(data));
  }
  const rows = loadRecentProjects({ file });
  assert.equal(rows.length, 8);
  assert.equal(rows[0].cwd, 'C:/repo9');
  rememberRecentProject({ cwd: 'c:/REPO9', template: 'custom', title: 'again' }, { file });
  const after = loadRecentProjects({ file });
  assert.equal(after.length, 8);
  assert.equal(after[0].title, 'again');
  assert.equal(after.filter((p) => p.cwd.toLowerCase() === 'c:/repo9').length, 1);
  writeFileSync(file, '{ broken');
  assert.deepEqual(loadRecentProjects({ file }), []);
});

test('teams: brief content and atomic write', () => {
  const dir = tempDir();
  const brief = buildTeamBrief({
    title: '登录修复', objective: '修好登录并补测试', cwd: 'C:/repo', template: 'frontend-backend',
    panes: [
      { slot: 'left', role: '前端', kind: 'claude', cwd: 'C:/repo/web', prompt: '改表单' },
      { slot: 'right', role: '后端', kind: 'codex', cwd: 'C:/repo/api', prompt: '' },
    ],
  });
  assert.match(brief, /团队协作 brief · 登录修复/);
  assert.match(brief, /修好登录并补测试/);
  assert.match(brief, /左栏 · 前端（claude）/);
  assert.match(brief, /右栏 · 后端（codex）/);
  assert.match(brief, /C:\/repo\/web/);
  assert.match(brief, /改表单/);
  const fallback = buildTeamBrief({ title: '空目标', panes: [] });
  assert.match(fallback, /围绕「空目标」完成协作/);
  const file = writeBriefFile(brief, { dir, prefix: 'team' });
  assert.ok(existsSync(file));
  assert.equal(readFileSync(file, 'utf8'), brief);
});

test('ledger: v1 compatibility, workstations persistence and state machine', () => {
  const dir = tempDir();
  const file = join(dir, 'tasks.json');
  writeFileSync(file, JSON.stringify({
    version: 1,
    tasks: [{ id: 'told', target: 'p0', kind: 'claude', status: 'working', prompt: 'old', events: [] }],
  }));
  const ledger = new TaskLedger({ file });
  assert.equal(ledger.get('told').status, 'working');
  const t = ledger.create({
    sessionId: 's1', target: 'p1', paneId: 'p1', workspaceId: 'w1', kind: 'claude',
    title: 'T', prompt: 'P', cwd: 'C:/r', workstationId: 'ws1', slot: 'left', role: '前端',
  });
  assert.equal(t.workstationId, 'ws1');
  assert.equal(ACTIVE_STATUSES.has('working'), true);
  ledger.transition(t.id, 'done');
  ledger.transition(t.id, 'working');
  assert.equal(ledger.get(t.id).status, 'done');

  const ws = ledger.createWorkstation({
    sessionId: 's1', title: '工位', cwd: 'C:/r', workspaceId: 'w1', tabId: 'tab',
    panes: [{ slot: 'left', paneId: 'p1', taskId: t.id }], template: 'frontend-backend',
    layout: dualLayout({}, {}), briefPath: 'b.md', objective: 'o',
  });
  assert.match(ws.id, /^ws/);
  const updated = ledger.updateWorkstation(ws.id, { panes: [{ slot: 'left', paneId: 'p1', taskId: t.id, prompted: true }] });
  assert.equal(updated.panes[0].prompted, true);
  assert.equal(updated.id, ws.id);
  assert.equal(ledger.listWorkstations().length, 1);
  ledger.closeWorkstation(ws.id);
  assert.equal(ledger.listWorkstations().length, 0);
  assert.equal(ledger.listWorkstations({ includeClosed: true }).length, 1);
  assert.equal(ledger.listWorkstations({ sessionId: 'other', includeClosed: true }).length, 0);
  assert.equal(ledger.listWorkstations({ sessionId: 's1', includeClosed: true }).length, 1);

  const reloaded = new TaskLedger({ file });
  assert.equal(reloaded.get(t.id).status, 'done');
  const wsAgain = reloaded.getWorkstation(ws.id);
  assert.equal(wsAgain.panes[0].prompted, true);
  assert.ok(wsAgain.closedAt > 0);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).version, 2);
  assert.equal(reloaded.updateWorkstation('missing', { title: 'x' }), null);
  assert.equal(reloaded.closeWorkstation('missing'), null);
});

test('prompt composition keeps empty preamble as identity', () => {
  assert.equal(normalizePreamble(null), '');
  assert.equal(normalizePreamble('   '), '');
  assert.equal(normalizePreamble(' sys '), 'sys');
  assert.equal(composePrompt('', 'hello'), 'hello');
  assert.equal(composePrompt('sys', 'hello'), 'sys\n\n---\n本次任务：\nhello');
});

test('agent names and start retry', async () => {
  for (const slot of ['left', 'right', 'top', 'bottom', 'reviewer', 'Blue Sky!!', '', '__']) {
    const name = newAgentName(slot);
    assert.match(name, /^[a-z][a-z0-9_-]{0,31}$/);
  }
  assert.match(newAgentName('left'), /^ws-[0-9a-f]{6}-l$/);
  assert.match(newAgentName('right'), /^ws-[0-9a-f]{6}-r$/);
  assert.match(newAgentName('top'), /^ws-[0-9a-f]{6}-t$/);
  assert.match(newAgentName('reviewer'), /^ws-[0-9a-f]{6}-reviewer$/);

  let calls = 0;
  const sleeps = [];
  const transient = {
    async startAgent() {
      calls += 1;
      if (calls < 3) throw new Error('shell not ready yet');
      return { ok: true };
    },
  };
  const started = await startAgentWithRetry(transient, 'n', { kind: 'claude', pane: 'p', sleep: async (ms) => sleeps.push(ms) });
  assert.deepEqual(started, { ok: true });
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [1000, 1000]);

  let permanentCalls = 0;
  const permanent = {
    async startAgent() { permanentCalls += 1; throw new Error('unsupported kind'); },
  };
  await assert.rejects(() => startAgentWithRetry(permanent, 'n', { kind: 'x', pane: 'p', sleep: async () => {} }), /unsupported kind/);
  assert.equal(permanentCalls, 1);

  let exhausted = 0;
  const alwaysTransient = {
    async startAgent() { exhausted += 1; throw new Error('not an available shell'); },
  };
  await assert.rejects(() => startAgentWithRetry(alwaysTransient, 'n', { pane: 'p', attempts: 2, sleep: async () => {} }), /not an available shell/);
  assert.equal(exhausted, 2);
});

test('dispatch: new workspace path, preamble and watcher; prompt failure rolls back', async () => {
  const dir = tempDir();
  const ledger = new TaskLedger({ file: join(dir, 'tasks.json'), logger: quietLogger });
  const cli = new FakeCli();
  const server = new FakeServer();
  const watcher = makeWatcher();
  const dispatch = createDispatcher({
    cli, server, ledger, watcher, logger: quietLogger,
    preamble: 'STANDING', resolveCwd: () => 'C:/resolved',
  });
  const res = await dispatch({ prompt: '做任务', kind: 'codex', title: '新任务' }, { sid: 's1' });
  assert.equal(res.dispatched, true);
  assert.equal(res.target, 'pane-root-1');
  assert.equal(res.workspaceId, 'workspace-1');
  assert.equal(res.cwd, 'C:/resolved');
  const wsCall = cli.named('workspaceCreate')[0];
  assert.deepEqual(wsCall, { cwd: 'C:/resolved', label: '新任务', focus: false });
  const promptCall = cli.named('prompt')[0];
  assert.equal(promptCall.target, 'pane-root-1');
  assert.equal(promptCall.text, 'STANDING\n\n---\n本次任务：\n做任务');
  const task = ledger.get(res.taskId);
  assert.equal(task.status, 'working');
  assert.equal(task.prompt, '做任务');
  assert.equal(task.workspaceId, 'workspace-1');
  assert.equal(watcher.starts, 1);

  const cli2 = new FakeCli();
  cli2.failPromptTargets.set('pane-root-1', 'pane busy');
  const ledger2 = new TaskLedger({ file: join(dir, 'tasks2.json'), logger: quietLogger });
  const watcher2 = makeWatcher();
  const dispatch2 = createDispatcher({ cli: cli2, server: new FakeServer(), ledger: ledger2, watcher: watcher2, logger: quietLogger });
  const bad = await dispatch2({ prompt: 'x', kind: 'codex' }, { sid: 's2' });
  assert.equal(bad.dispatched, false);
  assert.match(bad.reason, /prompt failed: pane busy/);
  assert.equal(ledger2.get(bad.taskId).status, 'failed');
  assert.equal(cli2.named('workspaceClose')[0].id, 'workspace-1');
  assert.equal(watcher2.starts, 0);

  const cli3 = new FakeCli();
  const ledger3 = new TaskLedger({ file: join(dir, 'tasks3.json'), logger: quietLogger });
  const dispatch3 = createDispatcher({ cli: cli3, server: new FakeServer(), ledger: ledger3, watcher: watcher2, logger: quietLogger });
  const existing = await dispatch3({ prompt: '继续', kind: 'codex', target: 'pane-existing', cwd: 'C:/other' }, { sid: 's3' });
  assert.equal(existing.dispatched, true);
  assert.equal(cli3.count('workspaceCreate'), 0);
  assert.equal(cli3.named('prompt')[0].target, 'pane-existing');
  assert.equal(ledger3.get(existing.taskId).workspaceId, null);
});

test('dispatch: empty prompt and server failure', async () => {
  const dir = tempDir();
  const ledger = new TaskLedger({ file: join(dir, 'tasks.json'), logger: quietLogger });
  const cli = new FakeCli();
  const dispatch = createDispatcher({ cli, server: new FakeServer('denied'), ledger, watcher: makeWatcher(), logger: quietLogger });
  assert.deepEqual(await dispatch({ prompt: '  ' }), { dispatched: false, reason: 'empty prompt' });
  const denied = await dispatch({ prompt: 'x' });
  assert.equal(denied.dispatched, false);
  assert.match(denied.reason, /access denied/);
  assert.equal(cli.count('workspaceCreate'), 0);
});
