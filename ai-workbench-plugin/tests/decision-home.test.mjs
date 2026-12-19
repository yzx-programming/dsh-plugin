// tests/decision-home.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-dec-'));
process.env.USERPROFILE = process.env.HOME = home;
const root = path.join(home, '.dsh', 'ai-workbench');
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(path.join(root, 'modules.json'), JSON.stringify({
  version: 1, notifyChat: 'oc_notify', p2pRouting: 'ai',
  modules: [
    { id: 'qhr', name: 'QHR', enabled: true, match: ['qhr'], chats: [], watchAll: false, preset: '', triagePreset: '', cwd: '', workspaceId: '', autoTodo: true, items: true, loop: true, order: 1 },
    { id: 'general', name: '通用', enabled: true, match: [], chats: [], watchAll: false, preset: '', triagePreset: '', cwd: '', workspaceId: '', autoTodo: true, items: true, loop: false, order: 99 },
  ],
}));
const { registerWorkbenchApi } = await import('../lib/api.js');
const { loopStore } = await import('../lib/action-loop.js');
const { saveTodosWithModule } = await import('../lib/triage.js');
const { getDb } = await import('../lib/db.js');
let handler;
const dispose = registerWorkbenchApi({ register(route) { handler = route.handler; return () => {}; } }, { on() { return () => {}; } });
async function get(route, input) {
  let status, body;
  await handler({ method: input ? 'POST' : 'GET', url: '/ai-workbench/api' + route, socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { if (input) yield Buffer.from(JSON.stringify(input)); },
  }, { writeHead(code) { status = code; }, end(raw) { body = JSON.parse(raw); } });
  return { status, body };
}
test.after(() => { dispose(); getDb()?.close(); fs.rmSync(home, { recursive: true, force: true }); });

// 服务端「今天/昨天」按本地日期算（与 /workbench/decisions 的 localDay 同口径）
const localDay = (offset) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const today = localDay(0);
const yesterday = localDay(-1);

function seed() {
  saveTodosWithModule({ todos: [
    { id: 't_review', module: 'qhr', text: '待确认答复', status: 'todo', priority: 'P1', createdAt: new Date().toISOString(), due: '' },
    { id: 't_overdue', module: 'qhr', text: '逾期待办', status: 'todo', priority: 'P2', createdAt: new Date().toISOString(), due: '2020-01-01' },
    { id: 't_today', module: 'qhr', text: '今日到期', status: 'todo', priority: 'P2', createdAt: new Date().toISOString(), due: today },
    { id: 't_done_y', module: 'qhr', text: '昨天完成', status: 'done', done: true, completedAt: new Date(yesterday + 'T10:00:00').toISOString(), createdAt: '2026-12-01T00:00:00.000Z' },
    { id: 't_general', module: '', text: '通用待办', status: 'todo', priority: 'P2', createdAt: new Date().toISOString(), due: today },
  ] });
}

test('decisions 排序优先级 + 晨报数字一致 + general 边界 + 400', async () => {
  seed();
  const a = loopStore.create({ todoId: 't_review', module: 'qhr', messageId: 'm1', chatId: 'oc_notify' });
  loopStore.transition(a.id, 'opening', { pendingOpen: {} });
  loopStore.transition(a.id, 'running', { sessionId: 's1' });
  loopStore.transition(a.id, 'review', { answer: '这是 AI 答复正文' });
  const bad = await get('/workbench/decisions');
  assert.equal(bad.status, 400);
  const { status, body } = await get('/workbench/decisions?module=qhr');
  assert.equal(status, 200);
  const kinds = body.decisions.map((d) => d.kind);
  assert.equal(kinds[0], 'review');
  const review = body.decisions[0];
  assert.equal(review.actionId, a.id);
  assert.equal(review.action.answer, '这是 AI 答复正文');
  assert.ok(body.decisions.some((d) => d.kind === 'overdue' && d.todoId === 't_overdue'));
  assert.ok(body.decisions.some((d) => d.kind === 'due-today' && d.todoId === 't_today'));
  assert.ok(!body.decisions.some((d) => d.todoId === 't_general'), '不串线');
  assert.equal(body.greeting.decide, 1);
  assert.ok(body.greeting.due >= 2, '今日到期+逾期都算 due 口径');
  assert.ok(body.greeting.doneYesterday >= 1);
  const gen = await get('/workbench/decisions?module=general');
  assert.ok(gen.body.decisions.some((d) => d.todoId === 't_general'));
  assert.ok(!gen.body.decisions.some((d) => d.todoId === 't_review'));
});

test('POST /loop/reopen：review→opening 返回 pendingOpen；非 review 拒绝', async () => {
  const a = loopStore.list().find((x) => x.todoId === 't_review' && x.state === 'review');
  assert.ok(a, '前置：存在 review 动作');
  const r = await get('/loop/reopen', { actionId: a.id });
  assert.equal(r.body.ok, true);
  assert.equal(r.body.action.state, 'opening');
  assert.ok(r.body.pendingOpen && r.body.pendingOpen.actionId === a.id);
  const again = await get('/loop/reopen', { actionId: a.id });
  assert.equal(again.body.ok, false);
});
