import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 临时 HOME，绝不碰真实 ~/.dsh
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-todows-'));
process.env.USERPROFILE = home;
process.env.HOME = home;
fs.mkdirSync(path.join(home, '.dsh', 'ai-workbench'), { recursive: true });

const { readTodos, saveTodos } = await import('../lib/store.js');
const triage = await import('../lib/triage.js');

test('saveTodos 归一化保留待办级 workspaceId/cwd（带长度上限）', () => {
  const saved = saveTodos({
    todos: [
      { id: 't1', text: '处理权限申请', workspaceId: 'ws_abc', cwd: 'E:/repo/qhr' },
      { id: 't2', text: '超长', workspaceId: 'x'.repeat(200), cwd: 'y'.repeat(900) },
    ],
  });
  const t1 = saved.todos.find((r) => r.id === 't1');
  assert.equal(t1.workspaceId, 'ws_abc');
  assert.equal(t1.cwd, 'E:/repo/qhr');
  const t2 = saved.todos.find((r) => r.id === 't2');
  assert.equal(t2.workspaceId.length, 120);
  assert.equal(t2.cwd.length, 500);
  // 落盘后读回仍在
  const back = readTodos().todos.find((r) => r.id === 't1');
  assert.equal(back.workspaceId, 'ws_abc');
  assert.equal(back.cwd, 'E:/repo/qhr');
});

test('updateTodo 写回待办级工作区覆盖，空串可清回跟随模块', () => {
  const created = triage.createTodo({ text: '开通刘泽葵权限' });
  assert.equal(created.ok, true);
  const id = created.todo.id;

  const r1 = triage.updateTodo({ id, workspaceId: 'ws_qhr', cwd: '' });
  assert.equal(r1.ok, true);
  assert.equal(r1.todo.workspaceId, 'ws_qhr');

  const r2 = triage.updateTodo({ id, workspaceId: '', cwd: 'E:/Desktop/herdr-workspace/dsh' });
  assert.equal(r2.todo.workspaceId, '');
  assert.equal(r2.todo.cwd, 'E:/Desktop/herdr-workspace/dsh');

  // 清回跟随模块
  const r3 = triage.updateTodo({ id, workspaceId: '', cwd: '' });
  assert.equal(r3.todo.workspaceId, '');
  assert.equal(r3.todo.cwd, '');
  const back = readTodos().todos.find((r) => r.id === id);
  assert.equal(back.workspaceId, '');
  assert.equal(back.cwd, '');
});