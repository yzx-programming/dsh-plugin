import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createWorkstationService } from '../lib/workstation.js';
import { TaskLedger } from '../lib/ledger.js';
import { loadTeamTemplates } from '../lib/teams.js';
import { tempDir, FakeCli, FakeServer, makeWatcher, quietLogger } from './helpers.mjs';

function makeStation(overrides = {}) {
  const dir = tempDir('herdr-ws-');
  const cli = overrides.cli || new FakeCli();
  const server = overrides.server || new FakeServer();
  const ledger = new TaskLedger({ file: join(dir, 'tasks.json'), logger: quietLogger });
  const watcher = makeWatcher();
  const memories = [];
  const trusted = [];
  const templatesFile = overrides.templatesFile || join(dir, 'templates.json');
  let nameSeq = 0;
  const svc = createWorkstationService({
    cli, server, ledger, watcher, logger: quietLogger,
    preamble: 'STANDING',
    getTemplate: (id) => loadTeamTemplates({ file: templatesFile }).find((t) => t.id === id) || null,
    briefDir: join(dir, 'briefs'),
    rememberProject: (p) => memories.push(p),
    makeName: (slot) => `agent-${++nameSeq}-${slot}`,
    trust: (cwd) => { trusted.push(cwd); return { trusted: true }; },
    sleep: async () => {},
    ...overrides,
  });
  return { dir, cli, server, ledger, watcher, memories, trusted, svc };
}

test('workstation create: dual layout, brief, agents, first tasks and event order', async () => {
  const h = makeStation();
  const cwd = join(h.dir, 'repo');
  const r = await h.svc.create({
    title: '修登录', cwd, objective: '修好登录并补测试',
    left: { role: '前端', kind: 'claude', cwd: 'web', prompt: '做前端表单' },
    right: { role: '后端', kind: 'claude', cwd: 'api', prompt: '做后端接口' },
  }, { sid: 'sess-1' });
  assert.equal(r.created, true, JSON.stringify(r));
  assert.match(r.workstationId, /^ws/);
  assert.equal(r.workspaceId, 'workspace-1');
  assert.equal(r.tabId, 'tab-1');
  assert.equal(r.title, '修登录');
  assert.equal(r.template, null);
  assert.equal(r.cwd, cwd);
  assert.equal(r.warnings.length, 0);

  assert.equal(h.cli.count('workspaceCreate'), 1);
  assert.deepEqual(h.cli.named('workspaceCreate')[0], { cwd, label: '修登录', focus: false });
  assert.deepEqual(h.cli.named('paneSplit')[0], {
    pane: 'pane-root-1', direction: 'right', ratio: 0.5, cwd: resolve(cwd, 'api'), focus: false,
  });
  assert.deepEqual(h.cli.named('startAgent'), [
    { name: 'agent-1-left', kind: 'claude', pane: 'pane-root-1', timeoutMs: 60000 },
    { name: 'agent-2-right', kind: 'claude', pane: 'pane-split-1', timeoutMs: 60000 },
  ]);
  const calls = h.cli.calls.map((c) => c[0]);
  assert.deepEqual(calls, ['workspaceCreate', 'paneSplit', 'startAgent', 'startAgent', 'prompt', 'prompt']);

  assert.ok(existsSync(r.briefPath));
  assert.match(r.briefPath, /briefs/);
  const brief = readFileSync(r.briefPath, 'utf8');
  assert.match(brief, /修登录/);
  assert.match(brief, /修好登录并补测试/);
  assert.match(brief, /前端/);
  assert.match(brief, /后端/);
  assert.match(brief, new RegExp(resolve(cwd, 'web').replace(/\\/g, '\\\\')));

  const prompts = h.cli.named('prompt');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0].target, 'pane-root-1');
  assert.equal(prompts[1].target, 'pane-split-1');
  for (const p of prompts) {
    assert.match(p.text, /^STANDING\n\n---\n本次任务：\n团队协作 brief：/);
    assert.ok(p.text.includes(r.briefPath));
  }
  assert.match(prompts[0].text, /做前端表单$/);
  assert.match(prompts[1].text, /做后端接口$/);

  assert.equal(r.panes.length, 2);
  assert.deepEqual(r.panes.map((p) => [p.slot, p.role, p.kind, p.cwd, p.paneId, p.agentName, p.prompted]), [
    ['left', '前端', 'claude', resolve(cwd, 'web'), 'pane-root-1', 'agent-1-left', true],
    ['right', '后端', 'claude', resolve(cwd, 'api'), 'pane-split-1', 'agent-2-right', true],
  ]);
  assert.ok(r.panes.every((p) => p.taskId && p.promptError === null));

  const ws = h.ledger.getWorkstation(r.workstationId);
  assert.equal(ws.sessionId, 'sess-1');
  assert.equal(ws.workspaceId, 'workspace-1');
  assert.equal(ws.objective, '修好登录并补测试');
  assert.equal(ws.panes.length, 2);
  assert.equal(ws.panes[0].prompted, true);
  assert.equal(h.ledger.listWorkstations()[0].id, r.workstationId);
  const tasks = h.ledger.list({});
  assert.equal(tasks.length, 2);
  assert.deepEqual(tasks.map((t) => [t.slot, t.role, t.status, t.workstationId, t.sessionId]), [
    ['right', '后端', 'working', r.workstationId, 'sess-1'],
    ['left', '前端', 'working', r.workstationId, 'sess-1'],
  ]);
  for (const t of tasks) {
    assert.equal(t.prompt, t.slot === 'left' ? '做前端表单' : '做后端接口');
    assert.equal(t.workspaceId, 'workspace-1');
  }
  assert.equal(h.ledger.get(ws.panes[0].taskId).status, 'working');
  assert.equal(h.watcher.starts, 1);
  assert.deepEqual(h.trusted, [resolve(cwd, 'web'), resolve(cwd, 'api')]);
  assert.equal(h.memories.length, 1);
  assert.equal(h.memories[0].cwd, cwd);
  assert.equal(h.memories[0].title, '修登录');
  assert.equal(h.memories[0].template, '');
});

test('workstation create: custom multi-level template, slots, relative cwds and overrides', async () => {
  const dir = tempDir('herdr-ws-');
  const templatesFile = join(dir, 'templates.json');
  writeFileSync(templatesFile, JSON.stringify({ templates: [{
    id: 'full', title: '全栈三栏', layout: {
      direction: 'right', ratio: 0.45,
      first: { slot: 'left', role: '前端', kind: 'claude', cwd: 'web', prompt: '默认前端' },
      second: {
        direction: 'down', ratio: 0.6,
        first: { slot: 'top', role: '后端', kind: 'codex', cwd: 'api' },
        second: { slot: 'bottom', role: '测试', kind: 'claude', cwd: 'tests', prompt: '写测试' },
      },
    },
  }] }));
  const h = makeStation({ templatesFile });
  const cwd = join(dir, 'repo');
  const r = await h.svc.create({
    template: 'full', cwd, objective: '全栈交付', focus: true,
    left: { role: '前端改造', prompt: '先做页面' },
    right: { role: '不应出现', prompt: '不该覆盖' },
  }, { sid: 'sess-2' });
  assert.equal(r.created, true, JSON.stringify(r));
  assert.equal(r.template, 'full');
  assert.deepEqual(r.panes.map((p) => [p.slot, p.role, p.kind, p.cwd, p.paneId]), [
    ['left', '前端改造', 'claude', resolve(cwd, 'web'), 'pane-root-1'],
    ['top', '后端', 'codex', resolve(cwd, 'api'), 'pane-split-1'],
    ['bottom', '测试', 'claude', resolve(cwd, 'tests'), 'pane-split-2'],
  ]);
  assert.deepEqual(h.cli.named('paneSplit'), [
    { pane: 'pane-root-1', direction: 'right', ratio: 0.45, cwd: resolve(cwd, 'api'), focus: false },
    { pane: 'pane-split-1', direction: 'down', ratio: 0.6, cwd: resolve(cwd, 'tests'), focus: false },
  ]);
  assert.deepEqual(h.cli.named('startAgent').map((c) => [c.name, c.kind, c.pane]), [
    ['agent-1-left', 'claude', 'pane-root-1'],
    ['agent-2-top', 'codex', 'pane-split-1'],
    ['agent-3-bottom', 'claude', 'pane-split-2'],
  ]);
  assert.deepEqual(h.cli.named('workspaceCreate')[0].focus, true);
  assert.equal(h.cli.count('prompt'), 2);
  const prompts = h.cli.named('prompt');
  assert.match(prompts[0].text, /先做页面$/);
  assert.match(prompts[1].text, /写测试$/);
  assert.equal(h.watcher.starts, 1);
  assert.equal(h.memories[0].template, 'full');
  const ws = h.ledger.getWorkstation(r.workstationId);
  assert.equal(ws.panes.length, 3);
  assert.equal(ws.template, 'full');
  assert.equal(ws.panes.find((p) => p.slot === 'top').taskId, null);
  assert.equal(ws.panes.find((p) => p.slot === 'bottom').prompted, true);
  // claude and codex panes both get their folder-trust pre-seed
  assert.deepEqual(h.trusted, [resolve(cwd, 'web'), resolve(cwd, 'api'), resolve(cwd, 'tests')]);
});

test('workstation create: no prompts opens environment only and auto-generates title/brief', async () => {
  const h = makeStation();
  const cwd = join(h.dir, 'repo');
  const r = await h.svc.create({ cwd, left: { role: '实现' }, right: { role: '评审' } });
  assert.equal(r.created, true, JSON.stringify(r));
  assert.equal(r.title, '实现 × 评审');
  assert.equal(h.cli.count('workspaceCreate'), 1);
  assert.equal(h.cli.count('paneSplit'), 1);
  assert.equal(h.cli.count('startAgent'), 2);
  assert.equal(h.cli.count('prompt'), 0);
  assert.equal(h.watcher.starts, 0);
  assert.equal(h.ledger.list({}).length, 0);
  assert.equal(r.panes.every((p) => p.taskId === null && p.prompted === false), true);
  assert.match(readFileSync(r.briefPath, 'utf8'), /围绕「实现 × 评审」完成协作/);
  assert.equal(h.memories[0].template, '');
});

test('workstation create: column layoutPreset maps left/right overrides to top/bottom and honours overrides slot', async () => {
  const h = makeStation();
  const cwd = join(h.dir, 'repo');
  const r = await h.svc.create({
    cwd, layoutPreset: 'column',
    left: { role: '前端页', kind: 'claude', cwd: 'web', prompt: '做页面' },
    right: { role: '接口', kind: 'codex', cwd: 'api', prompt: '做接口' },
  }, { sid: 'sess-top' });
  assert.equal(r.created, true, JSON.stringify(r));
  assert.equal(r.template, null);
  assert.equal(r.title, '前端页 × 接口');
  assert.deepEqual(r.panes.map((p) => [p.slot, p.role, p.kind, p.cwd, p.paneId, p.agentName, p.prompted]), [
    ['top', '前端页', 'claude', resolve(cwd, 'web'), 'pane-root-1', 'agent-1-top', true],
    ['bottom', '接口', 'codex', resolve(cwd, 'api'), 'pane-split-1', 'agent-2-bottom', true],
  ]);
  assert.deepEqual(h.cli.named('paneSplit'), [
    { pane: 'pane-root-1', direction: 'down', ratio: 0.5, cwd: resolve(cwd, 'api'), focus: false },
  ]);
  assert.equal(h.ledger.getWorkstation(r.workstationId).layout.direction, 'down');
  // Claude and Codex panes get their own folder-trust pre-seed.
  assert.deepEqual(h.trusted, [resolve(cwd, 'web'), resolve(cwd, 'api')]);
  assert.match(r.briefPath ? readFileSync(r.briefPath, 'utf8') : '', /前端页/);

  // Direct slot overrides (what a vertical-template panel sends) win only for their own slot.
  const h2 = makeStation();
  const r2 = await h2.svc.create({
    cwd, template: 'top-bottom',
    overrides: {
      top: { role: '上栏定制', kind: 'claude', prompt: '做上栏' },
      bottom: { role: '下栏定制', kind: 'codex', prompt: '做下栏' },
    },
  }, { sid: 'sess-top2' });
  assert.equal(r2.created, true, JSON.stringify(r2));
  assert.deepEqual(r2.panes.map((p) => [p.slot, p.role, p.kind]), [
    ['top', '上栏定制', 'claude'], ['bottom', '下栏定制', 'codex'],
  ]);
  assert.equal(h2.cli.count('paneSplit'), 1);
  assert.equal(h2.cli.named('paneSplit')[0].direction, 'down');
  assert.equal(h2.ledger.getWorkstation(r2.workstationId).template, 'top-bottom');
});

test('workstation create: failures before ledger write roll back the workspace', async () => {
  // split failure
  let h = makeStation();
  h.cli.fail.paneSplit = 'split exploded';
  let r = await h.svc.create({ cwd: join(h.dir, 'repo'), left: { prompt: 'x' }, right: {} });
  assert.equal(r.created, false);
  assert.match(r.reason, /布局创建失败.*split exploded/);
  assert.equal(h.cli.count('workspaceCreate'), 1);
  assert.equal(h.cli.named('workspaceClose')[0].id, 'workspace-1');
  assert.equal(h.cli.count('startAgent'), 0);
  assert.equal(h.cli.count('prompt'), 0);
  assert.equal(h.ledger.list({}).length, 0);
  assert.equal(h.ledger.listWorkstations({ includeClosed: true }).length, 0);
  assert.equal(h.watcher.starts, 0);

  // second agent start failure
  h = makeStation();
  h.cli.failStartAt = 2;
  r = await h.svc.create({ cwd: join(h.dir, 'repo'), left: { prompt: 'x' }, right: { prompt: 'y' } });
  assert.equal(r.created, false);
  assert.match(r.reason, /agent start 失败（右栏/);
  assert.equal(h.cli.count('startAgent'), 2);
  assert.equal(h.cli.named('workspaceClose')[0].id, 'workspace-1');
  assert.equal(h.cli.count('prompt'), 0);
  assert.equal(h.ledger.list({}).length, 0);
  assert.equal(h.ledger.listWorkstations({ includeClosed: true }).length, 0);

  // workspaceCreate failure does not close an unknown workspace
  h = makeStation();
  h.cli.fail.workspaceCreate = 'cannot create workspace';
  r = await h.svc.create({ cwd: join(h.dir, 'repo') });
  assert.equal(r.created, false);
  assert.match(r.reason, /创建 workspace 失败.*cannot create workspace/);
  assert.equal(h.cli.count('workspaceClose'), 0);
  assert.equal(h.ledger.listWorkstations({ includeClosed: true }).length, 0);

  // remove the workspace if a pane split cannot be realized after a split
  h = makeStation();
  h.cli.fail.paneSplit = 'no space';
  r = await h.svc.create({ cwd: join(h.dir, 'repo'), layout: {
    direction: 'right', first: { slot: 'left' },
    second: { direction: 'down', first: { slot: 'top' }, second: { slot: 'bottom' } },
  } });
  assert.equal(r.created, false);
  assert.equal(h.cli.named('workspaceClose')[0].id, 'workspace-1');
});

test('workstation create: validation and server failures are rejected without side effects', async () => {
  let h = makeStation();
  let r = await h.svc.create({});
  assert.equal(r.created, false);
  assert.match(r.reason, /工作目录不能为空/);
  assert.equal(h.cli.calls.length, 0);

  r = await h.svc.create({ cwd: join(h.dir, 'repo'), template: 'nope' });
  assert.equal(r.created, false);
  assert.match(r.reason, /未知工位模板/);
  assert.equal(h.cli.calls.length, 0);

  r = await h.svc.create({ cwd: join(h.dir, 'repo'), layout: { slot: 'only' } });
  assert.equal(r.created, false);
  assert.match(r.reason, /至少需要 2/);
  assert.equal(h.cli.calls.length, 0);

  r = await h.svc.create({ cwd: join(h.dir, 'repo'), left: { prompt: 'x' }, right: {} });
  assert.equal(r.created, true);
  assert.equal(h.server.calls.every((c) => c.autoStart === true), true);

  h = makeStation({ server: new FakeServer('denied') });
  r = await h.svc.create({ cwd: join(h.dir, 'repo') });
  assert.equal(r.created, false);
  assert.match(r.reason, /access denied/);
  assert.equal(h.cli.calls.length, 0);
});

test('workstation create: first-task prompt failures keep the live agents and are reported', async () => {
  let h = makeStation();
  h.cli.failPromptAt = 2;
  let r = await h.svc.create({
    title: '部分失败', cwd: join(h.dir, 'repo'), objective: 'o',
    left: { role: '前端', prompt: '前端任务' }, right: { role: '后端', prompt: '后端任务' },
  }, { sid: 's1' });
  assert.equal(r.created, true);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /右栏 · 后端 首条任务发送失败：prompt failed at 2/);
  assert.equal(r.panes[0].prompted, true);
  assert.equal(r.panes[0].promptError, null);
  assert.equal(r.panes[1].prompted, false);
  assert.match(r.panes[1].promptError, /prompt failed at 2/);
  assert.equal(h.cli.count('workspaceClose'), 0);
  assert.equal(h.cli.count('startAgent'), 2);
  assert.equal(h.watcher.starts, 1);
  const ws = h.ledger.getWorkstation(r.workstationId);
  assert.equal(ws.panes[0].prompted, true);
  assert.equal(ws.panes[1].prompted, false);
  assert.equal(h.ledger.get(ws.panes[0].taskId).status, 'working');
  const failed = h.ledger.get(ws.panes[1].taskId);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /prompt failed at 2/);

  h = makeStation();
  h.cli.failPromptTargets.set('pane-root-1', 'left broken');
  h.cli.failPromptTargets.set('pane-split-1', 'right broken');
  r = await h.svc.create({ cwd: join(h.dir, 'repo'), left: { prompt: 'a' }, right: { prompt: 'b' } });
  assert.equal(r.created, true);
  assert.equal(r.warnings.length, 2);
  assert.equal(h.watcher.starts, 0);
  assert.ok(h.ledger.list({}).every((t) => t.status === 'failed'));
});

test('workstation follow-up: reuses active task, appends event, then creates a new task', async () => {
  const h = makeStation();
  const cwd = join(h.dir, 'repo');
  const r = await h.svc.create({
    title: '追加测试', cwd,
    left: { role: '前端', prompt: '首条左' }, right: { role: '后端', prompt: '首条右' },
  }, { sid: 's1' });
  const ws = h.ledger.getWorkstation(r.workstationId);
  const leftPane = ws.panes.find((p) => p.slot === 'left');
  const rightPane = ws.panes.find((p) => p.slot === 'right');
  const leftTaskId = leftPane.taskId;
  assert.equal(h.watcher.starts, 1);
  assert.equal(h.cli.count('prompt'), 2);

  let res = await h.svc.message({ workstationId: ws.id, slot: 'left', text: '补充一点' }, { sid: 'other' });
  assert.equal(res.sent, true);
  assert.equal(res.taskId, leftTaskId);
  assert.equal(res.slot, 'left');
  assert.equal(res.role, '前端');
  const sent = h.cli.named('prompt').at(-1);
  assert.equal(sent.target, 'pane-root-1');
  assert.match(sent.text, /^STANDING\n\n---\n本次任务：\n团队协作 brief：/);
  assert.ok(sent.text.includes(r.briefPath));
  assert.match(sent.text, /补充一点$/);
  let task = h.ledger.get(leftTaskId);
  assert.equal(task.status, 'working');
  assert.equal(task.events.at(-1).type, 'followup');
  assert.equal(task.events.at(-1).text, '补充一点');
  assert.equal(h.ledger.getWorkstation(ws.id).panes.find((p) => p.slot === 'left').taskId, leftTaskId);
  assert.equal(h.watcher.starts, 2);

  // blocked task is still active and returns to working on follow-up
  h.ledger.transition(leftTaskId, 'blocked');
  res = await h.svc.message({ workstationId: ws.id, slot: 'left', text: '继续' }, { sid: 's1' });
  assert.equal(res.sent, true);
  assert.equal(res.taskId, leftTaskId);
  assert.equal(h.ledger.get(leftTaskId).status, 'working');

  // done task: next follow-up opens a new task record
  h.ledger.transition(leftTaskId, 'done');
  res = await h.svc.message({ workstationId: ws.id, slot: 'left', text: '最后检查' }, { sid: 's1' });
  assert.equal(res.sent, true);
  assert.notEqual(res.taskId, leftTaskId);
  task = h.ledger.get(res.taskId);
  assert.equal(task.status, 'working');
  assert.equal(task.title, '追加测试 · 前端（追加）');
  assert.equal(task.prompt, '最后检查');
  assert.equal(task.workstationId, ws.id);
  assert.equal(task.slot, 'left');
  assert.equal(h.ledger.get(leftTaskId).status, 'done');
  assert.equal(h.ledger.getWorkstation(ws.id).panes.find((p) => p.slot === 'left').taskId, res.taskId);
  assert.equal(h.ledger.getWorkstation(ws.id).panes.find((p) => p.slot === 'right').taskId, rightPane.taskId);
  assert.equal(h.ledger.list({}).length, 3);
  assert.equal(h.cli.count('prompt'), 5);
});

test('workstation follow-up: validation, missing slot and prompt failure on active/new tasks', async () => {
  const h = makeStation();
  const r = await h.svc.create({
    cwd: join(h.dir, 'repo'), left: { role: '前端', prompt: '左' }, right: { role: '后端', prompt: '右' },
  });
  const ws = h.ledger.getWorkstation(r.workstationId);
  assert.equal((await h.svc.message({ workstationId: 'missing', slot: 'left', text: 'x' })).sent, false);
  assert.equal((await h.svc.message({ workstationId: ws.id, slot: 'left', text: '   ' })).sent, false);
  assert.equal((await h.svc.message({ workstationId: ws.id, slot: 'nope', text: 'x' })).sent, false);
  assert.equal((await h.svc.message({ workstationId: ws.id, text: 'x' })).sent, false);
  assert.equal(h.cli.count('prompt'), 2);

  // active task prompt failure: no new task, task stays active
  h.cli.failPromptTargets.set('pane-root-1', 'agent busy');
  let res = await h.svc.message({ workstationId: ws.id, slot: 'left', text: '不了' });
  assert.equal(res.sent, false);
  assert.match(res.reason, /agent busy/);
  const wsNow = h.ledger.getWorkstation(ws.id);
  assert.equal(wsNow.panes.find((p) => p.slot === 'left').taskId, ws.panes.find((p) => p.slot === 'left').taskId);
  assert.equal(h.ledger.get(ws.panes.find((p) => p.slot === 'left').taskId).status, 'working');

  // done task -> new task whose prompt fails: new task marked failed, pane error recorded
  h.cli.failPromptTargets.clear();
  h.ledger.transition(ws.panes.find((p) => p.slot === 'left').taskId, 'done');
  h.cli.failPromptTargets.set('pane-root-1', 'new task failed');
  res = await h.svc.message({ workstationId: ws.id, slot: 'left', text: '新任务' });
  assert.equal(res.sent, false);
  assert.match(res.reason, /new task failed/);
  const failedTask = h.ledger.get(res.taskId);
  assert.equal(failedTask.status, 'failed');
  assert.equal(h.ledger.getWorkstation(ws.id).panes.find((p) => p.slot === 'left').promptError, 'new task failed');

  // server unavailable
  h.server.state = 'stopped';
  res = await h.svc.message({ workstationId: ws.id, slot: 'right', text: 'x' });
  assert.equal(res.sent, false);
  assert.match(res.reason, /server/);
  assert.equal(h.server.calls.at(-1).autoStart, false);
});

test('workstation broadcast: all, partial and complete failure', async () => {
  const h = makeStation();
  const cwd = join(h.dir, 'repo');
  const r = await h.svc.create({
    cwd, left: { role: '前端', prompt: 'L' }, right: { role: '后端', prompt: 'R' },
  });
  const ws = h.ledger.getWorkstation(r.workstationId);
  assert.equal((await h.svc.broadcast({ workstationId: ws.id, text: ' ' })).sent, false);
  assert.equal((await h.svc.broadcast({ workstationId: 'missing', text: 'x' })).sent, false);
  assert.equal(h.cli.count('prompt'), 2);

  let res = await h.svc.broadcast({ workstationId: ws.id, text: '全员同步' });
  assert.equal(res.sent, true);
  assert.equal(res.partial, false);
  assert.equal(res.sentCount, 2);
  assert.equal(res.results.length, 2);
  assert.equal(h.cli.count('prompt'), 4);
  assert.match(h.cli.named('prompt').at(-2).text, /全员同步$/);
  assert.match(h.cli.named('prompt').at(-1).text, /全员同步$/);

  h.cli.failPromptTargets.set('pane-split-1', 'right gone');
  res = await h.svc.broadcast({ workstationId: ws.id, text: '部分失败' });
  assert.equal(res.sent, false);
  assert.equal(res.partial, true);
  assert.equal(res.sentCount, 1);
  assert.equal(res.warnings.length, 1);
  assert.match(res.warnings[0], /右栏 · 后端 发送失败：right gone/);
  assert.equal(res.results.find((x) => x.slot === 'left').sent, true);
  assert.equal(res.results.find((x) => x.slot === 'right').sent, false);

  h.cli.failPromptTargets.set('pane-root-1', 'left gone');
  res = await h.svc.broadcast({ workstationId: ws.id, text: '全部失败' });
  assert.equal(res.sent, false);
  assert.equal(res.partial, false);
  assert.equal(res.sentCount, 0);
  assert.equal(res.warnings.length, 2);
});

test('workstation summarize: read-only material with pane outputs, roster errors and fallback', async () => {
  const h = makeStation();
  const cwd = join(h.dir, 'repo');
  const r = await h.svc.create({
    title: '收口演示', objective: '给出可验收结论', cwd,
    left: { role: '前端', prompt: '做 A' }, right: { role: '后端', prompt: '做 B' },
  });
  const ws = h.ledger.getWorkstation(r.workstationId);
  h.cli.agents = [
    { pane_id: 'pane-root-1', agent_status: 'working' },
    { pane_id: 'pane-split-1', agent_status: 'done' },
  ];
  h.cli.outputs['pane-root-1'] = '左栏最近输出：已完成表单';
  h.cli.outputs['pane-split-1'] = '右栏最近输出：测试通过 12/12';
  const res = await h.svc.summarize({ workstationId: ws.id });
  assert.equal(res.ok, true);
  assert.equal(res.workstationId, ws.id);
  assert.equal(res.title, '收口演示');
  assert.equal(res.objective, '给出可验收结论');
  assert.equal(res.briefPath, r.briefPath);
  assert.equal(res.closedAt, null);
  assert.equal(res.listError, null);
  assert.equal(res.panes.length, 2);
  assert.deepEqual(res.panes.map((p) => [p.slot, p.label, p.status, p.output]), [
    ['left', '左栏', 'working', '左栏最近输出：已完成表单'],
    ['right', '右栏', 'done', '右栏最近输出：测试通过 12/12'],
  ]);
  assert.deepEqual(res.tasks.map((t) => t.slot).sort(), ['left', 'right']);
  assert.match(res.text, /工位收口素材 · 收口演示/);
  assert.match(res.text, /共同目标：给出可验收结论/);
  assert.match(res.text, /左栏最近输出：已完成表单/);
  assert.match(res.text, /右栏最近输出：测试通过 12\/12/);
  assert.match(res.text, /只读汇总素材/);
  assert.equal(h.ledger.getWorkstation(ws.id).closedAt, null);
  assert.ok(h.cli.named('readAgent').every((c) => c.opts.source === 'recent-unwrapped' && c.opts.lines === 120));

  // roster error: still succeeds, statuses missing
  h.cli.fail.listAgents = 'list down';
  const noRoster = await h.svc.summarize({ workstationId: ws.id });
  assert.equal(noRoster.ok, true);
  assert.match(noRoster.listError, /list down/);
  assert.ok(noRoster.panes.every((p) => p.status === 'missing'));

  // read error: fall back to stored task output, record readError
  h.cli.fail.readAgent = 'read down';
  h.ledger.get(ws.panes[0].taskId).output = 'stored left output';
  const noRead = await h.svc.summarize({ workstationId: ws.id });
  assert.equal(noRead.ok, true);
  assert.match(noRead.panes[0].readError, /read down/);
  assert.equal(noRead.panes[0].output, 'stored left output');

  assert.deepEqual(await h.svc.summarize({ workstationId: 'missing' }), { ok: false, reason: '工位不存在：missing' });
  assert.deepEqual(await h.svc.summarize({}), { ok: false, reason: '缺少工位 id' });
});

test('workstation close: session guard, cancellation, missing workspace and failures', async () => {
  let h = makeStation();
  let r = await h.svc.create({
    cwd: join(h.dir, 'repo'), left: { prompt: 'L' }, right: { prompt: 'R' },
  }, { sid: 's1' });
  let ws = h.ledger.getWorkstation(r.workstationId);
  assert.equal((await h.svc.close({ workstationId: 'missing' })).closed, false);
  let res = await h.svc.close({ workstationId: ws.id }, { sid: 's2' });
  assert.equal(res.closed, false);
  assert.match(res.reason, /只能关闭当前会话创建的工位/);
  assert.equal(h.cli.count('workspaceClose'), 0);
  assert.equal(h.ledger.getWorkstation(ws.id).closedAt, null);
  assert.equal(h.server.calls.at(-1).autoStart, true); // guard fails before ensureServer
  assert.equal(h.ledger.list({ activeOnly: true }).length, 2);

  res = await h.svc.close({ workstationId: ws.id }, { sid: 's1' });
  assert.equal(res.closed, true);
  assert.equal(res.workspaceId, 'workspace-1');
  assert.equal(h.cli.named('workspaceClose')[0].id, 'workspace-1');
  assert.equal(h.server.calls.at(-1).autoStart, false);
  assert.ok(h.ledger.list({}).every((t) => t.status === 'cancelled'));
  assert.ok(h.ledger.getWorkstation(ws.id).closedAt > 0);
  assert.equal(h.ledger.listWorkstations().length, 0);
  assert.equal(h.ledger.listWorkstations({ includeClosed: true }).length, 1);
  assert.equal((await h.svc.close({ workstationId: ws.id }, { sid: 's1' })).closed, false);
  assert.equal(h.cli.count('workspaceClose'), 1);

  // already-gone workspace is treated as closed; tasks are cancelled
  h = makeStation();
  r = await h.svc.create({ cwd: join(h.dir, 'repo'), left: { prompt: 'L' }, right: { prompt: 'R' } });
  h.cli.fail.workspaceClose = 'workspace not found: workspace-1';
  res = await h.svc.close({ workstationId: r.workstationId });
  assert.equal(res.closed, true);
  assert.ok(h.ledger.list({}).every((t) => t.status === 'cancelled'));

  // generic close error keeps the workstation and tasks
  h = makeStation();
  r = await h.svc.create({ cwd: join(h.dir, 'repo'), left: { prompt: 'L' }, right: { prompt: 'R' } });
  h.cli.fail.workspaceClose = 'network boom';
  res = await h.svc.close({ workstationId: r.workstationId });
  assert.equal(res.closed, false);
  assert.match(res.reason, /关闭 workspace 失败：network boom/);
  assert.equal(h.ledger.getWorkstation(r.workstationId).closedAt, null);
  assert.ok(h.ledger.list({}).every((t) => t.status === 'working'));
  assert.equal((await h.svc.close({})).closed, false);
});
