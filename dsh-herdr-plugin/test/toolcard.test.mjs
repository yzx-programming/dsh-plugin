import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8');

function loadClient(initialExpanded = false) {
  let selectedPanel = null;
  let stateValue = initialExpanded;
  const react = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children };
    },
    useState(init) {
      if (typeof stateValue === 'undefined') stateValue = init;
      return [stateValue, (next) => { stateValue = typeof next === 'function' ? next(stateValue) : next; }];
    },
    useEffect() {},
    useRef(value) { return { current: value }; },
    useCallback(fn) { return fn; },
    useSyncExternalStore(_subscribe, get) { return get(); },
  };
  let config = null;
  const sandbox = {
    window: {
      __ModuleLoader__: { load(c) { config = c; } },
      localStorage: { getItem() { return null; }, setItem() {} },
    },
    console,
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    JSON,
  };
  vm.runInNewContext(source, sandbox, { filename: 'client.js' });
  assert.ok(config && typeof config.factory === 'function');
  const loaded = config.factory((id) => {
    if (id === 'react') return react;
    throw new Error('unexpected require: ' + id);
  });
  return {
    exports: loaded,
    selectedPanel: () => selectedPanel,
    apply() {
      loaded.apply({
        layout: { selectPanel(id) { selectedPanel = id; } },
        slots: { inject(_name, fn) { fn(); }, register() {} },
      });
    },
  };
}

const { exports } = loadClient();
const build = exports.__internal.buildHerdrCard;

function prep(name, args) {
  return { phase: 'preparing', toolName: name, callId: 'c1', block: { name, args } };
}
function start(name, args, argsRaw) {
  return { phase: 'start', toolName: name, callId: 'c1', block: { name, args, argsRaw } };
}
function result(name, text, extra = {}) {
  return {
    phase: 'result', toolName: name, callId: 'c1',
    block: { kind: 'tool-result', name, content: [{ type: 'text', text }], isError: false, ...extra },
  };
}

function collectText(node, out = []) {
  if (node == null || node === false || node === true) return out;
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out; }
  if (Array.isArray(node)) { for (const child of node) collectText(child, out); return out; }
  if (node.children) collectText(node.children, out);
  return out;
}
function findNodes(node, predicate, out = []) {
  if (node == null || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const child of node) findNodes(child, predicate, out); return out; }
  if (predicate(node)) out.push(node);
  if (node.children) findNodes(node.children, predicate, out);
  return out;
}

test('准备阶段读取真实 preparing block 的 name/args，不显示未知', () => {
  const model = build(prep('herdr_dispatch', { title: '改造登录页', target: 'w1A:p2', kind: 'codex' }));
  assert.equal(model.toolName, 'herdr_dispatch');
  assert.equal(model.label, '分派任务');
  assert.equal(model.status, 'preparing');
  assert.match(model.title, /分派任务/);
  assert.doesNotMatch(JSON.stringify(model), /未知|结果 0/);
  assert.ok(model.facts.some(([k, v]) => k === '目标' && v.includes('w1A:p2')));
  assert.ok(model.facts.some(([k, v]) => k === '标题' && v.includes('改造登录页')));
});

test('开始阶段接受 PartialArguments + argsRaw，且 JSON 解析失败不影响渲染', () => {
  const a = build(start('herdr_read', { target: 'w1A:p2' }, '{"target":"w1A:p2","source":"recent","lines":80}'));
  assert.equal(a.status, 'running');
  assert.equal(a.label, '读取输出');
  assert.ok(a.facts.some(([k, v]) => k === '来源' && v.includes('recent')));
  assert.ok(a.facts.some(([k, v]) => k === '行数' && v.includes('80')));
  const b = build(start('herdr_workstation', { action: 'create' }, '{not json'));
  assert.equal(b.status, 'running');
  assert.equal(b.label, '创建工位');
});

test('结果阶段优先读取 block.content 的文本并解析已渲染输出', () => {
  const m = build(result('herdr_dispatch', 'dispatched T-004 -> w1A:p2'));
  assert.equal(m.toolName, 'herdr_dispatch');
  assert.equal(m.status, 'ok');
  assert.equal(m.statusText, '已分派');
  assert.match(m.summary, /T-004/);
  assert.match(m.summary, /w1A:p2/);
  assert.equal(m.rawText, 'dispatched T-004 -> w1A:p2');
  assert.ok(m.facts.some(([k, v]) => k === '任务标题' && v.includes('未提供')) || m.facts.some(([k, v]) => k === '任务 id'));
});

test('isError 与结构化 JSON 结果都归为失败，并显示原因', () => {
  const m = build(result('herdr_read', 'permission denied: pane gone', { isError: true }));
  assert.equal(m.status, 'error');
  assert.match(m.summary, /permission denied/);
  const j = build(result('herdr_dispatch', '{"dispatched":false,"taskId":"","target":"","reason":"empty prompt"}'));
  assert.equal(j.status, 'error');
  assert.match(j.summary, /empty prompt/);
});

test('确认提示/取消/拒绝不会冒充成功', () => {
  const hint = '需要用户确认：本工具内置确认通道在 Web GUI 不可用。请先用 ask_user_question';
  const c = build(result('herdr_workstation', hint + '确认创建工位'));
  assert.equal(c.toolName, 'herdr_workstation');
  assert.equal(c.status, 'confirm');
  assert.match(c.statusText, /确认/);
  assert.match(c.summary, /需要用户确认|待确认/);
  const cancel = build(result('herdr_workstation', '用户已取消发送'));
  assert.equal(cancel.status, 'cancelled');
  assert.match(cancel.summary, /取消/);
  const board = build(result('herdr_board', '[GATE_BLOCKED] 验收需要证据'));
  assert.equal(board.status, 'error');
  assert.match(board.summary, /GATE_BLOCKED/);
});

test('9 个 Herdr 工具在结果阶段都有中文动作与摘要，不出现未知/结果 0', () => {
  const cases = [
    ['herdr_dispatch', 'dispatched T-009 -> w9:p1', 'ok', '分派任务'],
    ['herdr_agents', '3 agent(s)', 'ok', 'Agent 名册'],
    ['herdr_tasks', '2 task(s)', 'ok', '任务账本'],
    ['herdr_read', '第一行输出\n第二行输出', 'ok', '读取输出'],
    ['herdr_respond', 'responded', 'ok', '发送响应'],
    ['herdr_server', 'server running', 'ok', 'Herdr 服务'],
    ['herdr_workstation', '已创建工位 WS-7「订单页」· workspace w7', 'ok', '创建工位'],
    ['herdr_board', '# 团队板 w7 · 修订 3\n- 任务 T-1', 'ok', '查看团队板'],
    ['herdr_inbox', '收件箱 tm7：共 2 条，待投递 1，投递中 0，已投递 1，失败 0，已读 0，未读 2', 'ok', '查看收件箱'],
  ];
  for (const [name, text, status, label] of cases) {
    const m = build(result(name, text));
    assert.equal(m.status, status, name);
    assert.equal(m.label, label, name);
    assert.ok(m.summary && m.summary.length > 0, name);
    assert.doesNotMatch(`${m.title} ${m.statusText} ${m.summary}`, /未知|结果 0/, name);
  }
});

test('收件箱 ack/replay 与豁免说明在卡片中可读', () => {
  const ack = build(result('herdr_inbox', '已读：匹配 1 条，更新 1 条（团队 tm1，left）'));
  assert.equal(ack.status, 'ok');
  assert.match(ack.summary, /已读|匹配|确认/);
  const bad = build(result('herdr_inbox', '重投全部事件必须指定 slot，避免误重投多人收件箱'));
  assert.equal(bad.status, 'error');
  assert.match(bad.summary, /指定 slot/);
  const waived = build(result('herdr_board', '# 团队板 tm1 · 修订 4\n门禁警告：1 条\n- T-001（waived）已豁免完成', { args: { action: 'task_accept', overrideReason: '用户确认先验收' } }));
  assert.equal(waived.status, 'ok');
  assert.match(JSON.stringify(waived), /豁免|验收/);
});

test('各工具常见成功/失败/空输出文案映射正确', () => {
  assert.equal(build(result('herdr_respond', 'not sent: cancelled by user')).status, 'cancelled');
  assert.equal(build(result('herdr_respond', 'not sent: userQuestions service unavailable')).status, 'error');
  assert.equal(build(result('herdr_tasks', '5 task(s)')).summary, '已读取任务账本 · 5 条');
  assert.equal(build(result('herdr_agents', '1 agent(s)')).summary, '已读取名册 · 1 个 agent');
  assert.equal(build(result('herdr_read', '\n\n')).status, 'ok');
  assert.match(build(result('herdr_read', '\n\n')).summary, /空输出/);
  assert.equal(build(result('herdr_server', 'server missing: herdr executable not found.')).status, 'error');
  assert.equal(build(result('herdr_server', 'server stopped: cancelled')).status, 'cancelled');
  assert.equal(build(result('herdr_workstation', '广播失败：\n左栏 · 前端：失败：pane gone')).status, 'error');
  assert.equal(build(result('herdr_workstation', '已广播给工位 WS-7（2 栏）：\n左栏 · 前端：已发送 T-1')).status, 'ok');
  assert.equal(build(result('herdr_board', '[STALE_REVISION] 团队板已被其他操作更新，请先 show')).status, 'error');
  assert.equal(build(result('herdr_board', '更新契约失败')).status, 'error');
  assert.equal(build(result('herdr_board', '')).status, 'ok');
});

test('阶段与结果能防御空 props / 未知工具 / 损坏 content', () => {
  const a = build({});
  assert.ok(a.title);
  assert.ok(a.summary);
  const b = build({ phase: 'result', toolName: 'herdr_mystery', block: { content: [{ type: 'image', data: 'x' }], isError: false } });
  assert.equal(b.toolName, 'herdr_mystery');
  assert.equal(b.status, 'ok');
  assert.match(b.summary, /完成|无文本/);
  assert.doesNotMatch(b.summary, /结果 0|\[未知\]/);
  const c = build({ phase: 'result', toolName: 'herdr_read', block: { content: 'not-an-array', isError: true, error: { reason: 'transport down' } } });
  assert.equal(c.status, 'error');
  assert.match(c.summary, /transport down/);
});

test('HerdrToolView 折叠显示摘要，展开显示详情与原始文本，打开面板可用', () => {
  const collapsed = loadClient(false);
  collapsed.apply();
  const props = result('herdr_read', '第一行摘要\nFULL-DETAIL-MARKER-第二行');
  const tree1 = collapsed.exports.__internal.HerdrToolView(props);
  const text1 = collectText(tree1).join(' ');
  assert.match(text1, /第一行摘要/);
  assert.doesNotMatch(text1, /FULL-DETAIL-MARKER/);
  assert.match(text1, /打开面板/);
  const openBtn = findNodes(tree1, (n) => n.type === 'button' && collectText(n).join('').includes('打开面板'))[0];
  assert.ok(openBtn, 'should have open-panel button');
  openBtn.props.onClick({ stopPropagation() {} });
  assert.equal(collapsed.selectedPanel(), 'herdr-orchestrator');
  const toggle = findNodes(tree1, (n) => n.type === 'button' && n.props['aria-expanded'] === false)[0];
  assert.ok(toggle, 'should have collapsed toggle button');
  toggle.props.onClick();
  const tree2 = collapsed.exports.__internal.HerdrToolView(props);
  const text2 = collectText(tree2).join(' ');
  assert.match(text2, /FULL-DETAIL-MARKER/);
  assert.ok(findNodes(tree2, (n) => n.type === 'button' && n.props['aria-expanded'] === true).length === 1);
  const model = collapsed.exports.__internal.buildHerdrCard(props);
  assert.ok(model.facts.length >= 2);
});

test('HerdrToolView 出错时也输出可读占位，不抛异常', () => {
  const { exports: loaded } = loadClient();
  const tree = loaded.__internal.HerdrToolView({ phase: 'result', block: { get content() { throw new Error('boom'); } } });
  const text = collectText(tree).join(' ');
  assert.match(text, /Herdr/);
});
