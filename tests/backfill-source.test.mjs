// tests/backfill-source.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-src-'));
process.env.USERPROFILE = process.env.HOME = home;
const root = path.join(home, '.dsh', 'ai-workbench');
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(path.join(root, 'modules.json'), JSON.stringify({
  version: 1, notifyChat: '', p2pRouting: 'ai',
  modules: [{ id: 'qhr', name: 'QHR', enabled: true, match: ['qhr'], chats: [], watchAll: false, preset: 'qhr-issue', triagePreset: '', cwd: '', workspaceId: '', autoTodo: true, items: true, loop: true, order: 1 }],
}));

const { commitTodo } = await import('../lib/triage.js');
const { readTodos } = await import('../lib/store.js');

test('commitTodo 在中位源消息滑出最近 400 条窗口时仍能找到 source 与 module', () => {
  const now = Date.now();
  const messages = [];
  for (let i = 0; i < 450; i += 1) {
    messages.push({ id: 'm_old', chatId: 'oc_qhr', chatName: 'QHR 需求群', time: now - 600000, text: 'QHR 需求群里的一条待办源消息', senderId: 'ou_x', senderName: '李妍', chatType: 'group', msgType: 'text', status: 'todo' });
  }
  // m_old 放在最前，随后追加 420 条新消息让它滑出最后 400 条
  for (let i = 0; i < 420; i += 1) {
    messages.push({ id: 'm_new_' + i, chatId: 'oc_other', chatName: '杂群', time: now - 1000 + i, text: '闲聊', senderId: 'ou_y', senderName: '别人', chatType: 'group', msgType: 'text', status: 'todo' });
  }
  fs.writeFileSync(path.join(root, 'feishu-messages.json'), JSON.stringify({ messages }));
  fs.writeFileSync(path.join(root, 'feishu-triage.json'), JSON.stringify({ byMessage: { m_old: { summary: 'QHR 需求', category: 'need', urgency: 'P1', todo: { title: 'QHR 需求群里的一条待办源消息' } } } }));
  const r = commitTodo({ messageId: 'm_old', candidate: { title: 'QHR 需求群里的一条待办源消息', priority: 'P1', due: '' } });
  assert.equal(r.ok, true);
  const todo = readTodos().todos.find((t) => t.id === r.todo.id);
  assert.equal(todo.module, 'qhr', '源消息滑出 400 窗口后 module 不能丢');
  assert.equal(todo.source.chatName, 'QHR 需求群');
  assert.equal(todo.source.messageId, 'm_old');
});

const { backfillTodoSource } = await import('../lib/triage.js');

test('backfillTodoSource：无来源待办按 triage.todo.title 匹配回填 module/biz/source，重复执行幂等', () => {
  const now = Date.now();
  fs.writeFileSync(path.join(root, 'feishu-messages.json'), JSON.stringify({ messages: [
    { id: 'm_bf', chatId: 'oc_qhr', chatName: 'QHR 需求群', time: now, text: '外包工试用期能自动转正吗', senderId: 'ou_x', senderName: '李妍', chatType: 'group', msgType: 'text', status: 'todo' },
  ] }));
  fs.writeFileSync(path.join(root, 'feishu-triage.json'), JSON.stringify({ byMessage: {
    m_bf: { summary: '询问外包工试用期自动转正', category: 'ask', urgency: 'P1', todo: { title: '核查QHR小时工/外包工试用期自动转正能力，缺失则提需求并评估排期' } },
  } }));
  fs.writeFileSync(path.join(root, 'todos.json'), JSON.stringify({ todos: [
    { id: 'todo_orphan', text: '核查QHR小时工/外包工试用期自动转正能力，缺失则提需求并评估排期', done: false, status: 'todo', priority: 'P2', createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString(), aiExtracted: true, source: null, module: '', biz: '', bizLabel: '', cat: '' },
  ] }));
  const r1 = backfillTodoSource();
  assert.equal(r1.ok, true);
  assert.ok(r1.changed >= 1);
  const t = readTodos().todos.find((x) => x.id === 'todo_orphan');
  assert.equal(t.module, 'qhr');
  assert.equal(t.source.messageId, 'm_bf');
  assert.equal(t.source.chatName, 'QHR 需求群');
  const r2 = backfillTodoSource();
  assert.equal(r2.changed, 0, '第二次应幂等');
});
