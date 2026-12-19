import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLoopStore } from '../lib/action-loop.js';

function tmpStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-loop-'));
  return { store: createLoopStore(root), root };
}

test('新状态机：notified → opening → running → review → sent', () => {
  const { store } = tmpStore();
  const a = store.create({ todoId: 'todo_1', module: 'qhr', messageId: 'om_1', chatId: 'oc_n' });
  assert.equal(a.state, 'notified');
  assert.equal(store.transition(a.id, 'opening').state, 'opening');
  assert.equal(store.transition(a.id, 'running', { sessionId: 's1' }).state, 'running');
  assert.equal(store.transition(a.id, 'review', { answer: '好的' }).state, 'review');
  assert.equal(store.transition(a.id, 'sent').state, 'sent');
  assert.throws(() => store.transition(a.id, 'running')); // 终态不可再转
});

test('重新处理：review → opening；忽略：任意活跃态 → dismissed', () => {
  const { store } = tmpStore();
  const a = store.create({ todoId: 'todo_2', module: 'qhr' });
  store.transition(a.id, 'opening');
  store.transition(a.id, 'running');
  store.transition(a.id, 'review');
  assert.equal(store.transition(a.id, 'opening').state, 'opening');
  assert.equal(store.transition(a.id, 'dismissed').state, 'dismissed');

  const b = store.create({ todoId: 'todo_3', module: 'qhr' });
  assert.equal(store.transition(b.id, 'dismissed').state, 'dismissed');
});

test('非法转移一律拒绝', () => {
  const { store } = tmpStore();
  const a = store.create({ todoId: 'todo_4', module: 'qhr' });
  assert.throws(() => store.transition(a.id, 'running'), /非法状态转移/); // 未点去完成不能直接跑
  assert.throws(() => store.transition(a.id, 'review'));
  assert.throws(() => store.transition(a.id, 'sent'));
  store.transition(a.id, 'opening');
  assert.throws(() => store.transition(a.id, 'review')); // opening 只能 track 进 running
  store.transition(a.id, 'running');
  assert.throws(() => store.transition(a.id, 'sent')); // 完成卡之前不能直接验收
});

test('同一待办不重复建 action；旧版本残留状态不视为活跃', () => {
  const { store } = tmpStore();
  const a = store.create({ todoId: 'todo_5', module: 'qhr' });
  assert.equal(store.create({ todoId: 'todo_5', module: 'qhr' }).id, a.id);
  store.transition(a.id, 'dismissed');
  // 终态后允许同一待办重新发起（工作台「发起处理」）
  const b = store.create({ todoId: 'todo_5', module: 'qhr' });
  assert.notEqual(b.id, a.id);
  // 模拟旧数据：failed 不在新状态机里，不可转移且不阻塞新动作
  store.patch(b.id, { state: 'failed' });
  assert.throws(() => store.transition(b.id, 'opening'));
  assert.notEqual(store.create({ todoId: 'todo_5', module: 'qhr' }).id, b.id);
});

test('pendingOpen / sessionId / answer 持久化，byCard / byTodo 可查', () => {
  const { store } = tmpStore();
  const a = store.create({ todoId: 'todo_6', module: 'qhr', messageId: 'om_6', chatId: 'oc_n' });
  store.patch(a.id, { cardMessageId: 'om_card_1' });
  const pendingOpen = { actionId: a.id, todoId: 'todo_6', module: 'qhr', preset: 'qhr-issue', cwd: 'E:/x', prompt: 'p' };
  store.transition(a.id, 'opening', { pendingOpen });
  const opening = store.get(a.id);
  assert.equal(opening.pendingOpen.preset, 'qhr-issue');
  store.transition(a.id, 'running', { sessionId: 'sess_1', pendingOpen: null });
  store.transition(a.id, 'review', { answer: '最终答复' });
  const review = store.byCard('om_card_1');
  assert.equal(review.state, 'review');
  assert.equal(review.answer, '最终答复');
  assert.equal(store.byTodo('todo_6').sessionId, 'sess_1');
  assert.equal(store.list('qhr').length, 1);
  assert.equal(store.list('msg').length, 0);
});
