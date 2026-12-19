import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-loop-'));
process.env.USERPROFILE = process.env.HOME = home;
const root = path.join(home, '.dsh', 'ai-workbench');
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(path.join(root, 'modules.json'), JSON.stringify({
  version: 1, notifyChat: 'oc_notify', p2pRouting: 'ai',
  modules: [{ id: 'qhr', name: 'QHR', enabled: true, match: ['qhr'], chats: [], watchAll: false, preset: '', triagePreset: '', cwd: '', workspaceId: '', autoTodo: true, items: true, loop: true, order: 1 }],
}));

const { loopStore } = await import('../lib/action-loop.js');
const { saveTodos, readTodos } = await import('../lib/store.js');
const { updateTodo, createTodo } = await import('../lib/triage.js');

test('updateTodo 置 done 时同 todoId 活跃 action 一并 dismissed 并写 closedBy', () => {
  const created = createTodo({ text: '测试待办联动关闭' });
  const todoId = created.todo.id;
  const action = loopStore.create({ todoId, module: 'qhr', messageId: 'm1', chatId: 'oc_notify' });
  assert.equal(action.state, 'notified');
  updateTodo({ id: todoId, status: 'done' });
  const after = loopStore.get(action.id);
  assert.equal(after.state, 'dismissed');
  assert.equal(after.closedBy, 'todo-done');
  // 已完成待办的再编辑不应报错
  assert.equal(updateTodo({ id: todoId, priority: 'P1' }).ok, true);
});

test('buildModuleStats 不把 notified 计入 loop，且只算待办未完成的活跃动作', async () => {
  const { registerWorkbenchApi } = await import('../lib/api.js');
  let handler;
  const dispose = registerWorkbenchApi({ register(route) { handler = route.handler; return () => {}; } }, { on() { return () => {}; } });
  const t = createTodo({ text: '统计口径测试' });
  const a1 = loopStore.create({ todoId: t.todo.id, module: 'qhr', messageId: 'm2', chatId: 'oc_notify' });
  loopStore.transition(a1.id, 'opening', { pendingOpen: { actionId: a1.id } });
  const t2 = createTodo({ text: '统计口径测试2' });
  loopStore.create({ todoId: t2.todo.id, module: 'qhr', messageId: 'm3', chatId: 'oc_notify' }); // notified
  let body;
  await handler({ method: 'GET', url: '/ai-workbench/api/state', socket: { remoteAddress: '127.0.0.1' } }, { writeHead() {}, end(raw) { body = JSON.parse(raw); } });
  assert.equal(body.moduleStats.qhr.loop, 1, 'opening 计 1，notified 不计');
  dispose();
});
