import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-dbsync-'));
process.env.USERPROFILE = process.env.HOME = home;
fs.mkdirSync(path.join(home, '.dsh', 'ai-workbench'), { recursive: true });
let hasDb = false;
try { const { DatabaseSync } = await import('node:sqlite'); const p = new DatabaseSync(':memory:'); p.exec("CREATE VIRTUAL TABLE x USING fts5(t, tokenize='trigram')"); p.close(); hasDb = true; } catch { hasDb = false; }
const { getDb, syncStore } = await import('../lib/db.js');

test('syncStore 增量：重复同步计数稳定、删除的消息从索引消失、检索仍命中', { skip: hasDb ? false : 'no sqlite' }, () => {
  const msgs = [
    { id: 'a', chatId: 'c', chatName: '群A', time: 1, senderName: '张三', text: '入职流程审批节点报错' },
    { id: 'b', chatId: 'c', chatName: '群A', time: 2, senderName: '李四', text: '请假单余额没扣减' },
  ];
  syncStore({ messages: msgs, chats: {}, people: {} });
  syncStore({ messages: msgs, chats: {}, people: {} });
  const db = getDb();
  assert.equal(db.prepare('SELECT COUNT(*) c FROM messages').get().c, 2);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM messages_fts').get().c, 2);
  syncStore({ messages: [msgs[0]], chats: {}, people: {} });
  assert.equal(db.prepare('SELECT COUNT(*) c FROM messages').get().c, 1);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM messages_fts WHERE messages_fts MATCH '\"请假单\"'").get().c, 0);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM messages_fts WHERE messages_fts MATCH '\"入职流程\"'").get().c, 1);
});
