// tests/todo-omission.test.mjs
// 优化 1（不留悬空待办：默认到期 + 沉睡视图 + 本地日期）与优化 2（每日晨报卡片）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-omit-'));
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

const { localYmd, normalizeHm } = await import('../lib/dates.js');
const { createTodo, updateTodo, commitTodo, queryTodoList, stats, defaultDueFor, saveTodosWithModule } = await import('../lib/triage.js');
const { collectBrief, buildBriefCard, briefDue } = await import('../lib/brief.js');
const { moduleStore } = await import('../lib/modules.js');
const { registerWorkbenchApi, dispatchLoopCard } = await import('../lib/api.js');
const { getDb } = await import('../lib/db.js');
const { readTodos } = await import('../lib/store.js');

let handler;
const dispose = registerWorkbenchApi({ register(route) { handler = route.handler; return () => {}; } }, { on() { return () => {}; } });
async function call(route, input) {
  let status, body;
  await handler({ method: input ? 'POST' : 'GET', url: '/ai-workbench/api' + route, socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { if (input) yield Buffer.from(JSON.stringify(input)); },
  }, { writeHead(code) { status = code; }, end(raw) { body = JSON.parse(raw); } });
  return { status, body };
}
test.after(() => { dispose(); getDb()?.close(); fs.rmSync(home, { recursive: true, force: true }); });

const today = localYmd(0);
const tomorrow = localYmd(1);
const threeDays = localYmd(3);
const oldDay = localYmd(-10);

test('默认到期：P0/P1 明天、P2 三天后；显式 due 保留；createTodo 不再落空字符串', () => {
  assert.equal(defaultDueFor('P0'), tomorrow);
  assert.equal(defaultDueFor('P1'), tomorrow);
  assert.equal(defaultDueFor('P2'), threeDays);
  assert.equal(defaultDueFor(''), threeDays);
  const p0 = createTodo({ text: '紧急线上问题', priority: 'P0' });
  assert.equal(p0.ok, true);
  assert.equal(p0.todo.due, tomorrow);
  const p1 = createTodo({ text: '高优待办', priority: 'P1' });
  assert.equal(p1.todo.due, tomorrow);
  const plain = createTodo({ text: '普通待办' });
  assert.equal(plain.todo.priority, 'P2');
  assert.equal(plain.todo.due, threeDays);
  const explicit = createTodo({ text: '指定截止', priority: 'P2', due: '2027-01-05' });
  assert.equal(explicit.todo.due, '2027-01-05');
  // commitTodo（AI 候选）没 due 时同样补默认到期
  const ai = commitTodo({ messageId: '', candidate: { title: 'AI 候选无日期', priority: 'P1', due: '' } });
  assert.equal(ai.ok, true);
  assert.equal(ai.todo.due, tomorrow);
  const aiP2 = commitTodo({ messageId: '', candidate: { title: 'AI 候选普通', priority: 'P2' } });
  assert.equal(aiP2.todo.due, threeDays);
  const aiDue = commitTodo({ messageId: '', candidate: { title: 'AI 候选有日期', priority: 'P2', due: '2027-02-02' } });
  assert.equal(aiDue.todo.due, '2027-02-02');
});

test('沉睡视图：无截止日 + 逾期超 7 天的未完成待办；正常待办不算，排序无日期在前', () => {
  saveTodosWithModule({ todos: [
    { id: 's_old_nodue', module: 'qhr', text: '很久以前的无日期待办', status: 'todo', priority: 'P2', due: '', createdAt: '2026-11-01T00:00:00.000Z' },
    { id: 's_new_nodue', module: 'qhr', text: '新无日期待办', status: 'todo', priority: 'P2', due: '', createdAt: new Date().toISOString() },
    { id: 's_stale', module: 'qhr', text: '逾期十天', status: 'todo', priority: 'P2', due: oldDay, createdAt: '2026-12-01T00:00:00.000Z' },
    { id: 's_recent_overdue', module: 'qhr', text: '逾期三天', status: 'todo', priority: 'P2', due: localYmd(-3), createdAt: new Date().toISOString() },
    { id: 's_today', module: 'qhr', text: '今天到期', status: 'todo', priority: 'P2', due: today, createdAt: new Date().toISOString() },
    { id: 's_done', module: 'qhr', text: '已完成无日期', status: 'done', done: true, due: '', createdAt: '2026-11-01T00:00:00.000Z' },
  ] });
  const r = queryTodoList({ module: 'qhr', businessScoped: true, view: 'sleeping', page: 0, pageSize: 30 });
  const ids = r.rows.map((x) => x.id);
  assert.deepEqual(ids, ['s_old_nodue', 's_new_nodue', 's_stale']);
  assert.equal(r.viewCounts.sleeping, 3);
  assert.equal(r.viewCounts.overdue, 2, '逾期视图仍只算 due < today 的未完成');
  assert.equal(r.viewCounts.today, 1);
  // stats 也带 sleeping，且 today 按本地日期
  const st = stats();
  assert.ok(st.sleeping >= 3);
  assert.equal(st.today, 1);
});

test('日期口径：本地日期与 queryTodoList 的 today/overdue 一致（不因 UTC 偏移漏算）', () => {
  const localToday = new Date();
  const ymd = `${localToday.getFullYear()}-${String(localToday.getMonth() + 1).padStart(2, '0')}-${String(localToday.getDate()).padStart(2, '0')}`;
  assert.equal(today, ymd);
  saveTodosWithModule({ todos: [
    { id: 'd_today', module: 'qhr', text: '本地今天', status: 'todo', priority: 'P2', due: today, createdAt: new Date().toISOString() },
    { id: 'd_over', module: 'qhr', text: '本地昨天', status: 'todo', priority: 'P2', due: localYmd(-1), createdAt: new Date().toISOString() },
  ] });
  const t = queryTodoList({ module: 'qhr', businessScoped: true, view: 'today', page: 0, pageSize: 10 });
  assert.deepEqual(t.rows.map((x) => x.id), ['d_today']);
  const o = queryTodoList({ module: 'qhr', businessScoped: true, view: 'overdue', page: 0, pageSize: 10 });
  assert.deepEqual(o.rows.map((x) => x.id), ['d_over']);
});

test('晨报数据：汇总今日到期 / 逾期 / 沉睡 / 昨天完成；卡片含完成与推到明天按钮', () => {
  const now = Date.now();
  const todos = [
    { id: 'b_over', text: '逾期的报销单', module: 'qhr', status: 'todo', priority: 'P1', due: localYmd(-2, now), createdAt: new Date(now - 5 * 86400000).toISOString() },
    { id: 'b_today', text: '今天到期的权限申请', module: 'qhr', status: 'todo', priority: 'P2', due: localYmd(0, now), createdAt: new Date(now).toISOString() },
    { id: 'b_sleep', text: '沉睡的无日期待办', module: 'msg', status: 'todo', priority: 'P2', due: '', createdAt: new Date(now - 9 * 86400000).toISOString() },
    { id: 'b_done', text: '昨天完成的', module: 'qhr', status: 'done', done: true, due: '', completedAt: new Date(now - 86400000).toISOString(), createdAt: new Date(now - 3 * 86400000).toISOString() },
    { id: 'b_future', text: '下周才到期', module: 'qhr', status: 'todo', priority: 'P2', due: localYmd(5, now), createdAt: new Date(now).toISOString() },
    { id: 'b_cancel', text: '已取消无日期', module: 'qhr', status: 'cancelled', due: '', createdAt: new Date(now - 20 * 86400000).toISOString() },
  ];
  const brief = collectBrief(todos, now);
  assert.deepEqual(brief.counts, { overdue: 1, today: 1, sleeping: 1 });
  assert.deepEqual(brief.items.map((i) => i.todo.id), ['b_over', 'b_today', 'b_sleep']);
  assert.equal(brief.doneYesterday, 1);
  assert.equal(brief.empty, false);
  const card = buildBriefCard(brief, { now, moduleNames: { qhr: 'QHR', msg: '消息中台' } });
  assert.equal(card.schema, '2.0');
  const text = JSON.stringify(card);
  assert.ok(text.includes('逾期的报销单'));
  assert.ok(text.includes('今天到期的权限申请'));
  assert.ok(text.includes('沉睡的无日期待办'));
  assert.ok(!text.includes('下周才到期'));
  assert.ok(text.includes('brief-done') && text.includes('brief-snooze'));
  assert.ok(text.includes('逾期 2 天'));
  assert.ok(text.includes('昨日') === false && text.includes('昨天完成 1 件'));
  // 空数据也有卡片（不报错），且没有按钮
  const emptyCard = buildBriefCard(collectBrief([], now), { now });
  assert.ok(JSON.stringify(emptyCard).includes('今天没有'));
});

test('晨报调度判定：关闭 / 无通知群 / 到点前 / 当天已发 / 失败退避', () => {
  const base = { briefEnabled: true, notifyChat: 'oc_x', briefTime: '09:00', briefLastDay: '' };
  const at = (h, m = 0) => new Date(2026, 11, 16, h, m, 0).getTime();
  assert.equal(briefDue({ ...base, briefEnabled: false }, at(10)), 'disabled');
  assert.equal(briefDue({ ...base, notifyChat: '' }, at(10)), 'no-notify-chat');
  assert.equal(briefDue(base, at(8, 59)), 'not-yet');
  assert.equal(briefDue(base, at(9, 0)), '');
  assert.equal(briefDue({ ...base, briefLastDay: '2026-12-16' }, at(10)), 'already-sent');
  const state = { lastAttemptDay: '2026-12-16', lastAttemptAt: at(9, 1) };
  assert.equal(briefDue(base, at(9, 5), state), 'backoff');
  assert.equal(briefDue(base, at(9, 20), state), '', '10 分钟退避后允许重试');
  assert.equal(normalizeHm('9:5'), '09:00', '非法回落默认值');
  assert.equal(normalizeHm('8:30'), '08:30');
});

test('晨报卡片按钮回调：完成 / 推到明天 直接改待办；/modules/config 与 /brief/send 路由', async () => {
  const t1 = createTodo({ text: '晨报点完成的待办', priority: 'P1' });
  const t2 = createTodo({ text: '晨报推到明天的待办', priority: 'P1' });
  const r1 = await dispatchLoopCard({ action: 'brief-done', todoId: t1.todo.id });
  assert.equal(r1.ok, true);
  assert.equal(r1.todo.status, 'done');
  const r2 = await dispatchLoopCard({ action: 'brief-snooze', todoId: t2.todo.id, value: { days: 1 } });
  assert.equal(r2.ok, true);
  assert.equal(r2.todo.due, tomorrow);
  const missing = await dispatchLoopCard({ action: 'brief-done', todoId: 'nope' });
  assert.equal(missing.ok, false);

  // 配置保存：briefEnabled / briefTime 持久化
  const saved = await call('/modules/config', { briefEnabled: false, briefTime: '8:30' });
  assert.equal(saved.body.ok, true);
  assert.equal(saved.body.briefEnabled, false);
  assert.equal(saved.body.briefTime, '08:30');
  const reg = moduleStore.read();
  assert.equal(reg.briefEnabled, false);
  assert.equal(reg.briefTime, '08:30');
  await call('/modules/config', { briefEnabled: true, briefTime: '09:00' });

  // /brief/send：测试环境没有 dsh-feishu 通道 → 明确报错，不崩
  const sent = await call('/brief/send', {});
  assert.equal(sent.status, 200);
  assert.equal(sent.body.ok, false);
  assert.ok(/飞书/.test(sent.body.error));

  // 更新待办 due 后，未完成列表里它不再属于沉睡/逾期
  updateTodo({ id: t2.todo.id, due: localYmd(5) });
  const sleeping = queryTodoList({ module: 'qhr', businessScoped: true, view: 'sleeping', page: 0, pageSize: 50 }).rows.map((x) => x.id);
  assert.ok(!sleeping.includes(t2.todo.id));
});

test('推迟计数：截止日往后推才 +1（新建无日期→明天不计）；晨报徽标带推迟次数', async () => {
  const t = createTodo({ text: '反复推迟的待办', priority: 'P1' });
  const id = t.todo.id;
  // 新建待办时 snoozeCount 尚未初始化（缺省 0）：直接往后改一次截止日，应记为第 1 次
  assert.equal(t.todo.snoozeCount ?? 0, 0);
  updateTodo({ id, due: localYmd(2) });
  assert.equal(updateTodo({ id, note: 'x' }).todo.snoozeCount, 1);
  // 往前改/不变：不计
  assert.equal(updateTodo({ id, due: localYmd(1) }).todo.snoozeCount, 1);
  assert.equal(updateTodo({ id, due: localYmd(1) }).todo.snoozeCount, 1);
  assert.equal(updateTodo({ id, due: localYmd(5) }).todo.snoozeCount, 2);
  // 无日期老待办直接补到期：不是推迟，不计
  saveTodosWithModule({ todos: readTodos().todos.concat([{ id: 'legacy_nodue', text: '老悬空待办', status: 'todo', priority: 'P2', due: '', createdAt: new Date().toISOString() }]) });
  assert.equal(updateTodo({ id: 'legacy_nodue', due: localYmd(1) }).todo.snoozeCount ?? 0, 0);
  const legacy = readTodos().todos.find((x) => x.id === id);
  assert.ok(legacy);
  // 白名单持久化 snoozeCount：回写后再读回仍在
  assert.equal(legacy.snoozeCount, 2);

  // 晨报卡片：已推迟的逾期项徽标带「已推迟 ×N」
  const now = Date.now();
  const card = buildBriefCard(collectBrief([
    { id: 'z1', text: '推过两次的逾期项', status: 'todo', priority: 'P1', due: localYmd(-1, now), snoozeCount: 2, createdAt: new Date(now - 5 * 86400000).toISOString() },
    { id: 'z2', text: '未推迟的逾期项', status: 'todo', priority: 'P2', due: localYmd(-1, now), createdAt: new Date(now - 5 * 86400000).toISOString() },
  ], now), { now });
  const text = JSON.stringify(card);
  assert.ok(text.includes('逾期 1 天 · 已推迟 ×2'));
  assert.ok(!text.includes('未推迟的逾期项** · 已推迟'));
});
