import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { registerHerdrApi } from '../lib/api.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8');

function loadClient() {
  const react = {
    createElement(type, props, ...children) { return { type, props: props || {}, children }; },
    useState(init) { return [init, () => {}]; }, useEffect() {}, useRef(v) { return { current: v }; },
    useCallback(fn) { return fn; }, useSyncExternalStore(_s, get) { return get(); },
  };
  let config = null;
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load(c) { config = c; } }, localStorage: { getItem() { return null; }, setItem() {} } },
    console, setInterval, clearInterval, setTimeout, clearTimeout, JSON,
  }, { filename: 'client.js' });
  return config.factory((id) => { if (id === 'react') return react; throw new Error('unexpected require ' + id); }).__internal;
}

const api = () => loadClient();

function fixture() {
  return {
    agents: [
      { pane_id: 'pane-b', agent: 'codex', agent_status: 'blocked' },
      { pane_id: 'pane-a', agent: 'claude', agent_status: 'working' },
      { pane_id: 'pane-w', agent: 'claude', agent_status: 'working' },
      { pane_id: 'outside', agent: 'claude', agent_status: 'blocked' },
    ],
    tasks: [
      { id: 't-b', workstationId: 'ws-b', slot: 'right', title: '补齐接口测试', status: 'blocked', updatedAt: 300 },
      { id: 't-fail', workstationId: 'ws-a', slot: 'left', title: '修复失败用例', status: 'failed', error: 'exit 1', updatedAt: 500 },
      { id: 't-outside', workstationId: null, slot: null, title: '独立分派', status: 'failed', updatedAt: 900 },
    ],
    workstations: [
      { id: 'ws-a', title: 'A 组', updatedAt: 100, panes: [
        { slot: 'left', role: '前端', kind: 'claude', paneId: 'pane-a', taskId: 't-fail' },
        { slot: 'right', role: '后端', kind: 'claude', paneId: 'pane-a2', taskId: null },
      ] },
      { id: 'ws-b', title: 'B 组', updatedAt: 200, panes: [
        { slot: 'left', role: '前端', kind: 'claude', paneId: 'pane-w' },
        { slot: 'right', role: '后端', kind: 'codex', paneId: 'pane-b', taskId: 't-b' },
      ] },
      { id: 'ws-c', title: 'C 组', updatedAt: 400, panes: [
        { slot: 'left', role: '前端', kind: 'claude', paneId: 'pane-c' },
      ] },
    ],
    boards: [
      { id: 'ws-a', revision: 4, updatedAt: 100, tasks: [
        { id: 'T-001', title: '实现登录页', owner: 'left', status: 'in_progress', gate: { level: 'missing_evidence', ready: false, blockers: ['缺少验证结果：至少记录一项 status=pass 的 checks'], checks: { total: 0, pass: 0, fail: 0, unknown: 0 } } },
      ], inbox: { pending: 2, delivering: 1, delivered: 3, failed: 1, acked: 5, unread: 3, recent: [] } },
      { id: 'ws-b', revision: 7, updatedAt: 250, tasks: [
        { id: 'T-001', title: '整理接口契约', owner: 'left', status: 'pending_acceptance', gate: { level: 'ready', ready: true, blockers: [], checks: { total: 2, pass: 2, fail: 0, unknown: 0 } } },
        { id: 'T-002', title: '接入真实接口', owner: 'right', status: 'pending_acceptance', gate: { level: 'blocked', ready: false, blockers: ['验证结果未全部通过（1 项 fail）'], checks: { total: 2, pass: 1, fail: 1, unknown: 0 } } },
        { id: 'T-003', title: '未提交任务', owner: 'left', status: 'in_progress', gate: { level: 'missing_evidence', ready: false, blockers: ['缺少证据'] } },
      ], inbox: { pending: 0, delivering: 0, delivered: 1, failed: 0, acked: 1, unread: 1, recent: [] } },
    ],
  };
}

test('buildActionItems 只汇总本队真实可行动项：阻塞、待验收、门禁阻断、执行失败', () => {
  const { buildActionItems } = api();
  const items = buildActionItems(fixture());
  assert.equal(items.length, 4, '独立分派、已完成状态、未提交任务与无阻塞普通任务不应混入');
  assert.deepEqual(Array.from(items, (x) => x.kind), ['agent_blocked', 'awaiting_acceptance', 'gate_blocked', 'execution_failed']);
  const blocked = items[0];
  assert.equal(blocked.workstationId, 'ws-b');
  assert.equal(blocked.paneId, 'pane-b');
  assert.equal(blocked.agentKind, 'codex');
  assert.equal(blocked.taskId, 't-b');
  assert.match(blocked.title, /后端/);
  assert.match(blocked.reason, /补齐接口测试/);
  const ready = items[1];
  assert.equal(ready.workstationId, 'ws-b');
  assert.equal(ready.taskId, 'T-001');
  assert.equal(ready.owner, 'left');
  assert.equal(ready.blockers.length, 0);
  const blockedGate = items[2];
  assert.equal(blockedGate.taskId, 'T-002');
  assert.match(blockedGate.blockers[0], /fail/);
  const failed = items[3];
  assert.equal(failed.workstationId, 'ws-a');
  assert.match(failed.reason, /exit 1/);
  assert.equal(failed.paneId, 'pane-a');
});

test('buildActionItems 的 promptError 进入执行失败且不重复报告同一 pane', () => {
  const { buildActionItems } = api();
  const data = fixture();
  data.workstations = [{ id: 'ws-x', title: 'X 组', panes: [{ slot: 'left', role: '前端', kind: 'codex', paneId: 'pane-x', promptError: '启动超时' }] }];
  data.boards = []; data.tasks = []; data.agents = [];
  const items = buildActionItems(data);
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'execution_failed');
  assert.match(items[0].reason, /首条任务发送失败：启动超时/);
  data.workstations[0].panes[0].taskId = 't-x';
  data.tasks = [{ id: 't-x', workstationId: 'ws-x', slot: 'left', status: 'failed', error: '退出码 1', title: '失败任务' }];
  const items2 = buildActionItems(data);
  assert.equal(items2.length, 1, '同一 pane 的 promptError 与 failed 任务只生成一张卡');
  assert.match(items2[0].reason, /启动超时/);
});

test('acceptanceCommand 使用真实团队、任务 ID 与 revision；inboxSummaryText 只讲投递事实', () => {
  const { acceptanceCommand, inboxSummaryText } = api();
  assert.equal(acceptanceCommand('ws-b', 'T-001', 7), 'herdr-team task accept ws-b T-001 --as lead --revision 7');
  assert.equal(acceptanceCommand('weird;rm', 'T-1', 2), "herdr-team task accept 'weird;rm' T-1 --as lead --revision 2");
  const text = inboxSummaryText({ pending: 2, delivering: 1, delivered: 3, failed: 1, acked: 5, unread: 9 });
  assert.equal(text, '待送达 2 · 投递中 1 · 已送达未确认 3 · 投递失败 1 · 已读确认 5');
  assert.doesNotMatch(text, /未读|unread/);
});

test('任务标题把旧版超长提示词收成可读的编号与角色，普通标题保留原文', () => {
  const { taskTitleLabel } = api();
  const legacy = 'T-001 · 红队挑刺者 · 你是 C 组左栏「红队挑刺者」。先读共同说明 `E:\\Desktop\\Shared AI\\dsh-workspace\\20261220\\008-团队板`，然后完成只读审阅。';
  assert.equal(taskTitleLabel(legacy), 'T-001 · 红队挑刺者');
  assert.equal(taskTitleLabel('T-002 · 接入真实接口'), 'T-002 · 接入真实接口');
  assert.equal(taskTitleLabel('T-003 · 测试 · 补齐双列布局回归'), 'T-003 · 测试 · 补齐双列布局回归');
  assert.equal(taskTitleLabel('  '), '未命名任务');
  const longPlain = '这是一个没有编号但非常长的旧任务描述，'.repeat(5);
  const clipped = taskTitleLabel(longPlain);
  assert.equal(clipped.length, 64);
  assert.ok(clipped.endsWith('…'));
});

test('主面板为顶部插件浮条预留空间，行动卡保留完整标题提示', () => {
  const { PANEL_PADDING } = api();
  assert.equal(PANEL_PADDING, '58px 24px 48px');
  assert.match(source, /padding: PANEL_PADDING/);
  assert.match(source, /title: item\.title \|\| '' \}, taskTitleLabel\(item\.title\)/);
});

test('teamView 分开统计任务与 Agent 状态，不把待验收说成执行失败，也不把空闲说成完成', () => {
  const { teamView } = api();
  const data = fixture();
  data.boards.push({ id: 'ws-c', revision: 1, tasks: [
    { id: 'T-009', title: '写文档', owner: 'left', status: 'pending_acceptance', gate: { level: 'ready', ready: true, blockers: [] } },
  ] });
  const b = teamView(data.workstations[1], data);
  assert.equal(b.boardTaskCounts.pending_acceptance, 2);
  assert.equal(b.boardTaskCounts.in_progress, 1);
  assert.equal(b.teamStatus.label, '等待输入', '同一队有阻塞时先提示处理阻塞，同时仍分开显示各任务失败');
  assert.equal(b.panes.find((p) => p.paneId === 'pane-b').agentStatusText, '等待输入');
  assert.equal(b.panes.find((p) => p.paneId === 'pane-w').agentStatusText, '工作中');
  const a = teamView(data.workstations[0], data);
  assert.equal(a.panes.find((p) => p.paneId === 'pane-a').agentStatusText, '工作中');
  assert.equal(a.panes.find((p) => p.paneId === 'pane-a').taskStatus, 'failed');
  assert.notEqual(a.panes.find((p) => p.paneId === 'pane-a').agentStatusText, a.panes.find((p) => p.paneId === 'pane-a').taskStatusText);
  const c = teamView(data.workstations[2], data);
  assert.equal(c.teamStatus.label, '待验收');
  assert.equal(c.allDone, false);
  data.boards[2].tasks[0].status = 'done';
  const c2 = teamView(data.workstations[2], data);
  assert.equal(c2.allDone, true, '任务全部结束且没有活跃 Agent 时才提示收口');
});

function makeRespondHarness(agents) {
  let handler = null;
  const sent = [];
  const transitions = [];
  const webServer = { register(opts) { handler = opts.handler; return { dispose() {} }; } };
  registerHerdrApi(webServer, {
    cli: {
      listAgents: async () => agents,
      sendKeys: async (target, keys) => { sent.push({ target, keys }); },
      prompt: async (target, text) => { sent.push({ target, text }); },
    },
    server: { probe: async () => 'running', snapshotState: () => ({ state: 'running' }) },
    ledger: { list: () => [], findByTarget: () => ({ id: 't1', status: 'blocked', approvals: 0 }), transition: (id, status, patch) => { transitions.push({ id, status, patch }); }, appendEvent: () => {} },
    watcher: { start() {} }, dispatcher: async () => ({}), workstations: { list: () => [] },
    teams: { templates: () => [], recent: () => [] }, boards: null, inbox: null,
  });
  async function post(route, body) {
    let status = 0; let raw = '';
    const req = { method: 'POST', url: '/herdr-orchestrator/api' + route, socket: { remoteAddress: '127.0.0.1' }, on(ev, fn) { if (ev === 'data') fn(JSON.stringify(body)); if (ev === 'end') fn(); } };
    const res = { writeHead(s) { status = s; }, end(chunk) { raw += chunk || ''; } };
    await handler(req, res);
    return { status, json: raw ? JSON.parse(raw) : null };
  }
  return { post, sent, transitions };
}

test('/respond 的批准回车前后端门禁：只允许 blocked Agent，拒绝时不发送任何按键', async () => {
  const h = makeRespondHarness([{ pane_id: 'pane-ok', agent_status: 'blocked' }, { pane_id: 'pane-no', agent_status: 'working' }]);
  const denied = await h.post('/respond', { target: 'pane-no', keys: ['Enter'] });
  assert.equal(denied.status, 409);
  assert.equal(denied.json.code, 'AGENT_NOT_BLOCKED');
  assert.match(denied.json.error, /等待输入/);
  assert.equal(h.sent.length, 0);
  assert.equal(h.transitions.length, 0);
  const missing = await h.post('/respond', { target: 'pane-gone', keys: ['Enter'] });
  assert.equal(missing.status, 409, '名册里找不到的 Agent 也不能批准');
  assert.equal(h.sent.length, 0);
  const ok = await h.post('/respond', { target: 'pane-ok', keys: ['Enter'] });
  assert.equal(ok.status, 200);
  assert.deepEqual(h.sent, [{ target: 'pane-ok', keys: ['Enter'] }]);
  assert.equal(h.transitions[0].status, 'working');
  const text = await h.post('/respond', { target: 'pane-no', text: '请继续补充测试' });
  assert.equal(text.status, 200, '普通文本消息不受批准门禁影响');
  assert.deepEqual(h.sent.at(-1), { target: 'pane-no', text: '请继续补充测试' });
});
