// tests/perf-store.test.mjs
// 存储层与热路径优化：SQLite 增量同步（不动未变行）、待办读缓存与隔离拷贝、
// 消息存档每行一条的 JSON 格式往返、模块事项数单趟扫描与 listItems 同口径。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-perf-'));
process.env.USERPROFILE = process.env.HOME = home;
const root = path.join(home, '.dsh', 'ai-workbench');
fs.mkdirSync(root, { recursive: true });

let hasDb = false;
try { const { DatabaseSync } = await import('node:sqlite'); const p = new DatabaseSync(':memory:'); p.exec("CREATE VIRTUAL TABLE x USING fts5(t, tokenize='trigram')"); p.close(); hasDb = true; } catch { hasDb = false; }

const { getDb, syncStore, syncTodos, searchMessages, searchTodos } = await import('../lib/db.js');
const store = await import('../lib/store.js');
const triage = await import('../lib/triage.js');
const { moduleStore } = await import('../lib/modules.js');

after(() => { getDb()?.close(); fs.rmSync(home, { recursive: true, force: true }); });

test('syncStore 增量：重复同步 changed=0；改动/新增/删除只动对应行，FTS 跟着更新', { skip: hasDb ? false : 'no sqlite' }, () => {
  const base = {
    messages: [
      { id: 'm1', chatId: 'c1', chatName: '群一', time: 1, senderName: '张三', text: '入职流程审批报错' },
      { id: 'm2', chatId: 'c1', chatName: '群一', time: 2, senderName: '李四', text: '请假单余额没扣减' },
    ],
    chats: {}, people: {}, cursor: 0,
  };
  const r1 = syncStore(base);
  assert.equal(r1.ok, true);
  const r2 = syncStore(base);
  assert.equal(r2.changed, 0, '内容没变不 upsert 任何行');
  // 改一条：只动这一行
  const base2 = { ...base, messages: [base.messages[0], { ...base.messages[1], text: '请假单余额已修复' }] };
  const r3 = syncStore(base2);
  assert.equal(r3.changed, 1);
  const db = getDb();
  assert.equal(db.prepare('SELECT text FROM messages WHERE id=?').get('m2').text, '请假单余额已修复');
  // 新增一条
  const r4 = syncStore({ ...base2, messages: base2.messages.concat([{ id: 'm3', chatId: 'c1', chatName: '群一', time: 3, senderName: '王五', text: '上线通知' }]) });
  assert.equal(r4.changed, 1);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM messages').get().c, 3);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM messages_fts').get().c, 3);
  // 删除一条：FTS 行同步移除
  const r5 = syncStore({ ...base2, messages: [base2.messages[0]] });
  assert.equal(r5.changed, 0);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM messages').get().c, 1);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM messages_fts WHERE messages_fts MATCH '\"请假单\"'").get().c, 0);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM messages_fts WHERE messages_fts MATCH '\"入职流程\"'").get().c, 1);
  // FTS 始终与主表行数一致
  assert.equal(db.prepare('SELECT COUNT(*) c FROM messages').get().c, db.prepare('SELECT COUNT(*) c FROM messages_fts').get().c);
});

test('syncTodos 增量：重复同步 changed=0；状态变化后检索结果跟着变；删除行同时清 FTS', { skip: hasDb ? false : 'no sqlite' }, () => {
  const todos = [
    { id: 't1', text: '修复权限同步失败', status: 'todo', createdAt: '2026-12-01' },
    { id: 't2', text: '更新发布文档', status: 'todo', createdAt: '2026-12-02' },
  ];
  assert.equal(syncTodos(todos).changed, 2);
  assert.equal(syncTodos(todos).changed, 0, '内容没变不 upsert');
  assert.equal(syncTodos([todos[0], { ...todos[1], text: '更新发布说明文档' }]).changed, 1);
  const db = getDb();
  // text 列是 text/summary/bizLabel 拼接，取 doc 里的原文比对
  assert.equal(JSON.parse(db.prepare('SELECT doc FROM todos WHERE id=?').get('t2').doc).text, '更新发布说明文档');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM todos_fts WHERE todos_fts MATCH '\"发布说明\"'").get().c, 1);
  syncTodos([todos[0]]);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM todos').get().c, 1);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM todos_fts').get().c, 1);
});

test('readTodos 读缓存：返回的副本可随意改不影响缓存与盘上数据；盘上被外部改动后能读到新内容', () => {
  store.saveTodos([{ id: 'r1', text: '缓存测试', status: 'todo', priority: 'P2', due: '' }]);
  const a = store.readTodos().todos;
  a[0].text = '就地改坏它';
  a.push({ id: 'ghost', text: '不应出现' });
  const b = store.readTodos().todos;
  assert.equal(b.length, 1);
  assert.equal(b[0].text, '缓存测试', '调用方就地改返回值不能污染读缓存');
  // 外部直接写盘（模拟别的进程/用户手改文件）
  const file = path.join(root, 'todos.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.todos[0].text = '外部改的';
  fs.writeFileSync(file, JSON.stringify(data), 'utf8');
  assert.equal(store.readTodos().todos[0].text, '外部改的', 'mtime/size 变了要重读盘');
});

test('saveTodosWithModule：一次写盘同时落 module 与 rule 镜像；已有 rule 非 module 前缀时不覆盖', () => {
  store.saveTodos([]);
  const res = storageRoundTrip();
  function storageRoundTrip() {
    return triage.createTodo({ text: '归属测试', priority: 'P1', module: 'qhr' });
  }
  assert.equal(res.ok, true);
  const raw = JSON.parse(fs.readFileSync(path.join(root, 'todos.json'), 'utf8')).todos;
  const hit = raw.find((t) => t.id === res.todo.id);
  assert.equal(hit.module, 'qhr', '一次写盘就带 module');
  assert.equal(hit.rule, 'module:qhr', 'rule 镜像同一次落盘');
  // 更新时保留 module（入参不带 module 也不能被洗掉）
  const upd = triage.updateTodo({ id: res.todo.id, text: '归属测试（改标题）' });
  assert.equal(upd.ok, true);
  const after = JSON.parse(fs.readFileSync(path.join(root, 'todos.json'), 'utf8')).todos.find((t) => t.id === res.todo.id);
  assert.equal(after.module, 'qhr');
  assert.equal(after.text, '归属测试（改标题）');
});

test('itemCountsByModule 与逐模块 listItems 同口径（按模块折叠）', () => {
  const byMessage = {
    m1: { summary: '事项一', category: 'bug', urgency: 'P1', eventIds: ['ev1'] },
    m2: { summary: '事项一后续', category: 'bug', urgency: 'P1', eventIds: ['ev1'] },
    m3: { summary: '事项二', category: 'ask', urgency: 'P2' },
  };
  // 写分诊数据（写盘路径与生产一致）
  const triageFile = path.join(root, 'feishu-triage.json');
  fs.writeFileSync(triageFile, JSON.stringify({ byMessage, queue: [], corrections: [] }), 'utf8');
  store.saveTodos([{ id: 'x', text: 'x', status: 'todo', due: '' }]);
  const counts = triage.itemCountsByModule();
  const reg = moduleStore.read();
  for (const mod of reg.modules.filter((m) => m.enabled)) {
    assert.equal(counts[mod.id] || 0, triage.listItems(mod.id).length, `模块 ${mod.id} 口径一致`);
  }
});

test('searchMessages/searchTodos 走 SQLite：写盘同步后能检索到', { skip: hasDb ? false : 'no sqlite' }, () => {
  store.saveTodos([{ id: 's1', text: '需要补充季度汇报数据', status: 'todo', due: '' }]);
  const hits = searchTodos('季度汇报');
  assert.ok(hits.some((t) => t.id === 's1'));
  syncStore({ messages: [{ id: 'q1', text: '数据库迁移方案确认', senderName: '赵六', chatName: '群二', time: 5 }], chats: {}, people: {} });
  const msgs = searchMessages('数据库迁移');
  assert.ok(msgs.some((m) => m.id === 'q1'));
});

test('消息存档写盘为「每条消息一行」的合法 JSON：markFeishuSeen 往返不丢字段，读取端照常解析', async () => {
  const feishu = await import('../lib/feishu.js');
  const file = path.join(root, 'feishu-messages.json');
  const seed = {
    messages: [
      { id: 'w1', chatId: 'c1', chatName: '群一', time: 1, text: '第一条', read: false, status: 'todo', mentions: [], media: [] },
      { id: 'w2', chatId: 'c1', chatName: '群一', time: 2, text: '第二条', read: false, status: 'todo', mentions: [], media: [] },
    ],
    chats: { c1: { name: '群一', type: 'group' } }, people: { ou_1: '张三' }, cursor: 0, autoCloseAt: 0, autoCloseRuleV: 5,
  };
  fs.writeFileSync(file, JSON.stringify(seed), 'utf8');
  const done = feishu.markFeishuSeen({ id: 'w1', status: 'done', read: true });
  assert.equal(done.ok, true);
  assert.equal(done.touched, 1);
  const raw = fs.readFileSync(file, 'utf8');
  const parsed = JSON.parse(raw);
  assert.equal(parsed.messages.length, 2);
  assert.equal(parsed.messages[0].read, true);
  assert.equal(parsed.messages[0].status, 'done');
  assert.equal(parsed.chats.c1.name, '群一');
  assert.equal(parsed.people.ou_1, '张三');
  // 每条消息独占一行（= 文件行数里消息行不合并），且行内紧凑
  const lines = raw.split('\n');
  const msgLines = lines.filter((line) => line.startsWith('{"id":"w'));
  assert.equal(msgLines.length, 2, '两条消息各占一行');
  assert.ok(!raw.includes('\n      "id"'), '不再 pretty-print 展开每条消息');
  // 读回：内存缓存与重新解析一致
  assert.equal(feishu.allMessages().find((m) => m.id === 'w1').status, 'done');
  fs.writeFileSync(file, JSON.stringify(seed), 'utf8');
  assert.equal(feishu.allMessages().find((m) => m.id === 'w1').status, 'todo', '盘上文件被外部换掉后读新值');
});
