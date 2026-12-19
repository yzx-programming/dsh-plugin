import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 先把 HOME/USERPROFILE 指到临时目录，再动态 import：feishu.js 的 ROOT 在求值时取 homedir。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-quote-'));
process.env.USERPROFILE = home;
process.env.HOME = home;
const root = path.join(home, '.dsh', 'ai-workbench');
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(path.join(root, 'feishu.json'), JSON.stringify({ enabled: true, chats: {} }));

const feishu = await import('../lib/feishu.js');

const T0 = 1_700_000_000_000;
function seed(messages) {
  fs.writeFileSync(
    path.join(root, 'feishu-messages.json'),
    JSON.stringify({ messages, chats: { oc_g1: { name: '招聘业务交接', type: 'group' } }, people: {}, cursor: 0 }),
  );
}

test('回复消息附带被引用原消息快照（quote），即使原消息是 hist 补拉行', () => {
  seed([
    // 被引用的原消息：补拉回来的 hist 行，平时不在列表露面
    {
      id: 'om_parent', chatId: 'oc_g1', chatName: '招聘业务交接', chatType: 'group',
      time: T0, msgType: 'text', text: '请帮忙开通刘泽葵【二次入职管理】、【招聘需求申请】权限',
      senderId: 'ou_spring', senderName: '荣泉泉', mentions: [], category: 'other',
      read: true, status: 'done', hist: true, ctx: true, parentId: '', rootId: '',
    },
    // 回复消息：正文只有一句，引用关系靠 parentId
    {
      id: 'om_reply', chatId: 'oc_g1', chatName: '招聘业务交接', chatType: 'group',
      time: T0 + 60_000, msgType: 'text', text: '邮件发过了，这个权限开通一下',
      senderId: 'ou_leone', senderName: '黎满', mentions: [], category: 'ask',
      read: false, status: 'todo', parentId: 'om_parent', rootId: '',
    },
  ]);
  const res = feishu.queryMessages({ chatId: 'oc_g1', view: 'all', pageSize: 100 });
  assert.equal(res.ok, true);
  // hist 原消息不单独成行（无搜索词）
  assert.ok(!res.rows.some((r) => r.id === 'om_parent'));
  const reply = res.rows.find((r) => r.id === 'om_reply');
  assert.ok(reply, '回复消息应在列表里');
  assert.ok(reply.quote, '回复消息应附带 quote');
  assert.equal(reply.quote.messageId, 'om_parent');
  assert.equal(reply.quote.senderName, '荣泉泉');
  assert.ok(reply.quote.text.includes('请帮忙开通刘泽葵'));
});

test('原消息不在库存时不画引用块（quote 缺省）', () => {
  seed([
    {
      id: 'om_reply2', chatId: 'oc_g1', chatName: '招聘业务交接', chatType: 'group',
      time: T0 + 120_000, msgType: 'text', text: '看下这个问题',
      senderId: 'ou_leone', senderName: '黎满', mentions: [], category: 'ask',
      read: false, status: 'todo', parentId: 'om_missing', rootId: '',
    },
  ]);
  const res = feishu.queryMessages({ chatId: 'oc_g1', view: 'all', pageSize: 100 });
  const reply = res.rows.find((r) => r.id === 'om_reply2');
  assert.ok(reply);
  assert.equal(reply.quote, undefined);
});

test('单条补读（id 过滤）同样附带 quote', () => {
  seed([
    {
      id: 'om_p3', chatId: 'oc_g1', chatName: '招聘业务交接', chatType: 'group',
      time: T0, msgType: 'text', text: '原始问题描述', senderId: 'ou_spring', senderName: '荣泉泉',
      mentions: [], category: 'other', read: true, status: 'done', parentId: '', rootId: '',
    },
    {
      id: 'om_r3', chatId: 'oc_g1', chatName: '招聘业务交接', chatType: 'group',
      time: T0 + 60_000, msgType: 'text', text: '帮忙处理下', senderId: 'ou_leone', senderName: '黎满',
      mentions: [], category: 'ask', read: false, status: 'todo', parentId: 'om_p3', rootId: '',
    },
  ]);
  const res = feishu.queryMessages({ id: 'om_r3' });
  assert.equal(res.rows.length, 1);
  assert.equal(res.rows[0].quote.messageId, 'om_p3');
  assert.equal(res.rows[0].quote.text, '原始问题描述');
});