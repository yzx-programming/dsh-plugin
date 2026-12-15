import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-business-'));
process.env.USERPROFILE = process.env.HOME = home;
const root = path.join(home, '.dsh', 'ai-workbench');
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(path.join(root, 'experience-config.json'), JSON.stringify({ root: path.join(home, 'knowledge') }));
const { registerWorkbenchApi } = await import('../lib/api.js');
const { getDb } = await import('../lib/db.js');
const { saveTodos } = await import('../lib/store.js');
const { addExperience } = await import('../lib/experience.js');
// Node 20 / 精简版 Node 没有 node:sqlite+FTS5 时，经验库索引不可用，跨线经验用例跳过
let hasFts = false;
try {
  const { DatabaseSync } = await import('node:sqlite');
  const probe = new DatabaseSync(':memory:');
  probe.exec("CREATE VIRTUAL TABLE probe USING fts5(t, tokenize='trigram')");
  probe.close();
  hasFts = true;
} catch { hasFts = false; }
const needsFts = hasFts ? false : '当前 Node 无 node:sqlite+FTS5（Node 20），跳过经验索引用例';
let handler, sessionEvent;
const dispose = registerWorkbenchApi({ register(route) { handler = route.handler; return () => {}; } }, {
  on(name, callback) { if (name === 'session/event') sessionEvent = callback; return () => {}; },
});

async function get(route, input) {
  let status, body;
  await handler({ method: input ? 'POST' : 'GET', url: '/ai-workbench/api' + route, socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { if (input) yield Buffer.from(JSON.stringify(input)); },
  }, {
    writeHead(code) { status = code; },
    end(raw) { body = JSON.parse(raw); },
  });
  return { status, body };
}

test.after(() => { dispose(); getDb()?.close(); fs.rmSync(home, { recursive: true, force: true }); });

test('business requests reject missing and unknown modules; 通用 is a selectable line', async () => {
  for (const module of ['', 'no-such-line']) {
    const result = await get('/todos/list?scope=business&module=' + module);
    assert.equal(result.status, 400, module || 'missing module');
  }
  // 导航里可以选择「通用」，它承接未归属数据
  assert.equal((await get('/todos/list?scope=business&module=general')).status, 200);
});

test('unscoped and valid business lists are still available', async () => {
  assert.equal((await get('/todos/list')).status, 200);
  assert.equal((await get('/todos/list?scope=business&module=qhr')).status, 200);
});

function seedTodos() {
  saveTodos({ todos: [
    { id: 'mine', module: 'qhr', text: 'QHR 排查', status: 'todo' },
    { id: 'other', module: 'msg', text: '消息排查', status: 'todo' },
    { id: 'general', text: '未归属事项', status: 'todo' },
  ] });
}

test('scoped todo list and direct lookup use the same business boundary', async () => {
  seedTodos();
  const base = '/todos/list?scope=business&module=qhr';
  const { body } = await get(base);
  assert.deepEqual(body.rows.map(row => row.id), ['mine']);
  assert.equal(body.stats.open, 1);
  assert.equal((await get(base + '&id=other')).status, 404);
  assert.equal((await get(base + '&id=mine')).body.rows[0].id, 'mine');
  assert.equal((await get('/todos/list?id=other')).body.rows[0].id, 'other');
});

function seedMessages() {
  const root = path.join(home, '.dsh', 'ai-workbench');
  const time = Date.now();
  fs.writeFileSync(path.join(root, 'feishu-messages.json'), JSON.stringify({ messages: [
    { id: 'message-a', chatId: 'chat-a', chatName: 'QHR', msgType: 'text', time, text: '权限消息 A', parentId: 'message-b' },
    { id: 'message-b', chatId: 'chat-b', chatName: '消息中台', msgType: 'text', time, text: '权限消息 B' },
  ] }));
}

test('scoped message detail rejects other lines and omits foreign quoted content', async () => {
  seedMessages();
  const base = '/messages?scope=business&module=qhr';
  assert.equal((await get(base + '&id=message-b')).status, 404);
  const own = await get(base + '&id=message-a');
  assert.equal(own.status, 200);
  assert.equal(own.body.rows[0].quote, undefined);
  assert.equal((await get('/messages?id=message-a')).body.rows[0].quote.text, '权限消息 B');
});

test('business search returns only matching records from the selected line', async () => {
  seedMessages();
  seedTodos();
  const { body } = await get(`/search?scope=business&module=qhr&q=${encodeURIComponent('权限')}`);
  assert.deepEqual(body.messages.map(row => row.id), ['message-a']);
  const todos = await get(`/search?scope=business&module=qhr&q=${encodeURIComponent('排查')}`);
  assert.deepEqual(todos.body.todos.map(row => row.id), ['mine']);
});

test('a report is stored only from the bound session and keeps the action pending confirmation', async () => {
  seedTodos();
  const scope = '?scope=business&module=qhr';
  assert.equal((await get('/loop/start' + scope, { todoId: 'other' })).status, 404);
  const { body: started } = await get('/loop/start' + scope, { todoId: 'mine' });
  const actionId = started.action.id;
  const { body: second } = await get('/loop/start' + scope, { todoId: 'mine' });
  assert.equal(second.action.id, actionId);
  assert.equal((await get('/loop/track' + scope, { actionId, sessionId: 's1' })).body.ok, true);
  const emit = (sid, type, data) => sessionEvent({ id: sid }, { type, data });
  emit('s1', 'turn/end');
  let action = (await get('/loop/state' + scope)).body.actions.find(row => row.id === actionId);
  assert.equal(action.state, 'running');
  assert.equal(action.startedAt, 0);
  const report = (sid, conclusion) => {
    emit(sid, 'turn/start');
    emit(sid, 'tool/call', { name: 'ai_workbench_report', callId: 'report', arguments: { conclusion } });
    emit(sid, 'tool/result', { message: { toolCallId: 'report' } });
    emit(sid, 'turn/end');
  };
  report('other', '错误会话');
  report('s1', '正确会话');
  for (let i = 0; i < 60; i++) {
    action = (await get('/loop/state' + scope)).body.actions.find(row => row.id === actionId);
    if (action.state === 'review') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(action.state, 'review');
  assert.ok(action.startedAt > 0);
  assert.equal(action.report.conclusion, '正确会话');
  assert.equal(action.answer, '正确会话');
  const { body: reused } = await get('/loop/start' + scope, { todoId: 'mine' });
  assert.equal(reused.action.sessionId, 's1');
  assert.equal(reused.pendingOpen, undefined);
});

test('workbench overview aggregates tiles/focus/recent for one line', async () => {
  seedTodos();
  const bad = await get('/workbench/overview?module=nope');
  assert.equal(bad.status, 400);
  const { status, body } = await get('/workbench/overview?module=qhr');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.ok(Array.isArray(body.tiles) && body.tiles.length === 4, '四个统计磁贴');
  assert.ok(Array.isArray(body.focus), '今日焦点数组');
  assert.ok(Array.isArray(body.recent), '业务动态数组');
  const open = body.tiles.find((t) => t.key === 'open');
  assert.equal(open.value, 1, '待处理计数只算本线');
});

test('live-context degrades gracefully without Feishu credentials', async () => {
  const r = await get('/messages/live-context?chatId=oc_x&time=0');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, false);
  assert.deepEqual(r.body.rows, []);
});

test('actionable items filter drops noise and keeps linked/important', async () => {
  const { listItemsPage } = await import('../lib/triage.js');
  const root = path.join(home, '.dsh', 'ai-workbench');
  const t = Date.now();
  fs.writeFileSync(path.join(root, 'feishu-messages.json'), JSON.stringify({ messages: [
    { id: 'm_noise', chatId: 'c1', chatName: '群A', time: t, text: '12345', msgType: 'text' },
    { id: 'm_real', chatId: 'c1', chatName: '群A', time: t, text: '审批节点没生成，帮忙看下', msgType: 'text' },
  ] }));
  fs.writeFileSync(path.join(root, 'feishu-triage.json'), JSON.stringify({ byMessage: {
    m_noise: { summary: '对方只发了两个编号，没有说明具体事项', category: 'other', urgency: 'P2' },
    m_real: { summary: '审批节点未生成需排查', category: 'bug', urgency: 'P1', todoId: 'todo_x' },
  } }));
  const all = listItemsPage({ filter: 'all', page: 0, pageSize: 10 });
  const act = listItemsPage({ filter: 'actionable', page: 0, pageSize: 10 });
  assert.equal(all.rows.length, 2);
  assert.equal(act.rows.length, 1);
  assert.equal(act.rows[0].messageId, 'm_real');
  assert.equal(act.counts.actionable, 1);
});

test('evolution metrics and backlog endpoints respond', async () => {
  const m = await get('/workbench/metrics');
  assert.equal(m.status, 200);
  assert.equal(m.body.ok, true);
  assert.ok(m.body.loop && typeof m.body.loop.successRate === 'number');
  assert.ok(Array.isArray(m.body.trend) && m.body.trend.length === 7);
  const added = await get('/evolution/backlog', { text: '希望详情可拖拽', kind: 'idea' });
  assert.equal(added.body.ok, true);
  const list = await get('/evolution/backlog');
  assert.ok(list.body.items.some((row) => row.text === '希望详情可拖拽'));
  const upd = await get('/evolution/backlog/status', { id: added.body.item.id, status: 'done' });
  assert.equal(upd.body.item.status, 'done');
});

test('experience feedback marks stale on negative and restores on positive', { skip: needsFts }, async () => {
  const created = await get('/experience/save?scope=business&module=qhr', { title: '反馈测试卡', symptom: '场景', steps: '步骤', verified: true });
  assert.equal(created.body.ok, true);
  const id = created.body.id;
  const neg = await get('/experience/feedback', { id, vote: -1 });
  assert.equal(neg.body.stale, 1);
  const pos = await get('/experience/feedback', { id, vote: 1 });
  assert.equal(pos.body.stale, 0);
  assert.equal(pos.body.feedback, 1);
});

test('scoped experience requests cannot read or recall a different business', { skip: needsFts }, async () => {
  const a = addExperience({ todo: { module: 'qhr', text: '权限同步失败' }, action: { answer: '核对人事数据' } });
  const b = addExperience({ todo: { module: 'msg', text: '权限同步失败' }, action: { answer: '核对消息配置' } });
  assert.ok(a.ok && b.ok, JSON.stringify([a,b]));
  const scope = 'scope=business&module=qhr';
  assert.equal((await get(`/experience/file?${scope}&id=${b.id}`)).status, 404);
  assert.equal((await get(`/experience/related?${scope}&todoId=other`)).status, 404);
  const { body } = await get(`/experience/related?${scope}&text=${encodeURIComponent('权限同步失败')}`);
  assert.ok(body.rows.some(row => row.module === 'qhr'));
  assert.ok(body.rows.every(row => row.module === 'qhr'));
});
