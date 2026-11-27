import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { parseDecision, createLoopStore } from '../lib/action-loop.js';

test('parseDecision notified', () => {
  assert.equal(parseDecision('1', 'notified').kind, 'start');
  assert.equal(parseDecision('确定', 'notified').kind, 'start');
  assert.equal(parseDecision('2', 'notified').kind, 'dismiss');
  assert.equal(parseDecision('忽略', 'notified').kind, 'dismiss');
  assert.equal(parseDecision('今天天气不错', 'notified'), null);
});
test('parseDecision reviewing', () => {
  assert.equal(parseDecision('1', 'reviewing').kind, 'send');
  assert.equal(parseDecision('发送', 'reviewing').kind, 'send');
  assert.equal(parseDecision('2', 'reviewing').kind, 'dismiss');
  assert.deepEqual(parseDecision('修改：语气再客气一点', 'reviewing'), { kind: 'revise', note: '语气再客气一点' });
  assert.deepEqual(parseDecision('把单号也带上', 'reviewing'), { kind: 'revise', note: '把单号也带上' });
});
test('状态机推进与非法转移', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-loop-'));
  const store = createLoopStore(root);
  const a = store.create({ todoId: 'todo_1', module: 'qhr', messageId: 'om_1', chatId: 'oc_n' });
  assert.equal(a.state, 'notified');
  assert.equal(store.transition(a.id, 'running').state, 'running');
  assert.equal(store.transition(a.id, 'reviewing').state, 'reviewing');
  assert.equal(store.transition(a.id, 'sent').state, 'sent');
  assert.throws(() => store.transition(a.id, 'running')); // 终态不可再转
  assert.equal(store.byCard('om_card_x'), null);
});
