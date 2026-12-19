// tests/tier1-loop.test.mjs
// Tier 1 连贯性 + 地基热重载：等待他人状态、晚间收尾卡、完成即闭环钩子、
// 一次性事件自动过期、/revision 同步、热重载状态接口。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-tier1-'));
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

const { localYmd } = await import('../lib/dates.js');
const {
  createTodo, updateTodo, queryTodoList, stats,
  sweepExpiredEvents, recordUrge, saveTodosWithModule, isWaitingTodo,
} = await import('../lib/triage.js');
const { collectBrief, collectEod, buildEodCard, eodDue } = await import('../lib/brief.js');
const { loopStore } = await import('../lib/action-loop.js');
const { moduleStore } = await import('../lib/modules.js');
const { revision, readTodos } = await import('../lib/store.js');
const { registerWorkbenchApi, dispatchLoopCard } = await import('../lib/api.js');
const { hotReloadStatus, requestHotReload } = await import('../lib/hotreload.js');
const { getDb } = await import('../lib/db.js');

// 假通道：onReady 时注册；sendCard 记录卡片；无 updateCardRobust 时回落 updateCard
const sentCards = [];
const fakeChannel = {
  state: () => ({ configured: true, connected: true, error: '', botOpenId: 'ou_bot' }),
  onCardAction: () => () => {},
  onMessage: () => () => {},
  setPresetResolver: () => {},
  setExperienceResolver: () => {},
  setExperienceRecorder: () => {},
  sendCard: async (chatId, card) => { sentCards.push({ chatId, card }); return 'om_' + sentCards.length; },
  updateCardRobust: async (id, card) => { sentCards.push({ chatId: 'update:' + id, card }); return true; },
  updateCard: async (id, card) => { sentCards.push({ chatId: 'update:' + id, card }); return true; },
};
const ctx = {
  on() { return () => {}; },
  get(name) { return name === 'feishuChannel' ? fakeChannel : undefined; },
};
let handler;
const dispose = registerWorkbenchApi({ register(route) { handler = route.handler; return () => {}; } }, ctx);
async function call(route, input) {
  let status, body;
  await handler({ method: input ? 'POST' : 'GET', url: '/ai-workbench/api' + route, socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { if (input) yield Buffer.from(JSON.stringify(input)); },
  }, { writeHead(code) { status = code; }, end(raw) { body = JSON.parse(raw); } });
  return { status, body };
}
after(() => { dispose(); getDb()?.close(); fs.rmSync(home, { recursive: true, force: true }); });

const today = localYmd(0);
const tomorrow = localYmd(1);

test('等待他人：不计逾期/今日/沉睡/待办视图，单独 waiting 视图；进入记 waitingSince', () => {
  saveTodosWithModule({ todos: [] });
  const a = createTodo({ text: '等对方回复的权限申请', priority: 'P2', due: localYmd(-3), module: 'qhr' }); // 逾期 3 天
  const b = createTodo({ text: '普通待办', priority: 'P2', due: today, module: 'qhr' });
  updateTodo({ id: a.todo.id, status: 'waiting' });
  const saved = readTodos().todos.find((t) => t.id === a.todo.id);
  assert.equal(saved.status, 'waiting');
  assert.ok(saved.waitingSince, '进入等待他人记下起算时间');
  assert.equal(isWaitingTodo(saved), true);
  const st = stats();
  assert.equal(st.open, 1, '等待他人不计入 open（需要我行动的）');
  assert.equal(st.waiting, 1);
  assert.equal(st.overdue, 0, '等对方的事不算逾期');
  assert.equal(st.today, 1);
  // 视图：todo/today/overdue/sleeping 都不含等待项；waiting 只含等待项
  const q = (view) => queryTodoList({ module: 'qhr', businessScoped: true, view, page: 0, pageSize: 50 });
  assert.deepEqual(q('todo').rows.map((r) => r.id), [b.todo.id]);
  assert.deepEqual(q('waiting').rows.map((r) => r.id), [a.todo.id]);
  assert.deepEqual(q('overdue').rows.map((r) => r.id), []);
  assert.equal(q('waiting').viewCounts.waiting, 1);
  // 回到 todo 清掉 waitingSince；再进 waiting 重新记
  updateTodo({ id: a.todo.id, status: 'todo' });
  const back = readTodos().todos.find((t) => t.id === a.todo.id);
  assert.equal(back.waitingSince, '');
  assert.equal(stats().waiting, 0);
});

test('等待他人进晨报口径独立：不算 overdue/today/sleeping，但 waitingCount 单列', () => {
  const now = Date.now();
  const todos = [
    { id: 'w1', text: '等对方', module: 'qhr', status: 'waiting', priority: 'P2', due: localYmd(-5, now), waitingSince: new Date(now - 2 * 86400000).toISOString(), createdAt: new Date(now - 9 * 86400000).toISOString() },
    { id: 't1', text: '今日到期', module: 'qhr', status: 'todo', priority: 'P2', due: localYmd(0, now), createdAt: new Date(now).toISOString() },
  ];
  const brief = collectBrief(todos, now);
  assert.deepEqual(brief.counts, { overdue: 0, today: 1, sleeping: 0 });
  assert.equal(brief.waitingCount, 1);
  assert.deepEqual(brief.items.map((i) => i.todo.id), ['t1']);
});

test('催办计数：recordUrge 进入/保持 waiting，累加 urgeCount 与 lastUrgeAt', () => {
  saveTodosWithModule({ todos: [] });
  const t = createTodo({ text: '催办测试', priority: 'P2' });
  const r1 = recordUrge(t.todo.id, 1700000000000);
  assert.equal(r1.ok, true);
  assert.equal(r1.todo.status, 'waiting');
  assert.equal(r1.todo.urgeCount, 1);
  assert.equal(r1.todo.lastUrgeAt, 1700000000000);
  const r2 = recordUrge(t.todo.id, 1700000100000);
  assert.equal(r2.todo.urgeCount, 2);
  assert.equal(r2.todo.waitingSince, r1.todo.waitingSince, '重复催办不重置起算时间');
  // 已完成不可催
  updateTodo({ id: t.todo.id, status: 'done' });
  assert.equal(recordUrge(t.todo.id).ok, false);
});

test('晚间收尾数据与卡片：今日完成 / 未做完（逾期+今日到期+进行中），不含等待他人', () => {
  const now = Date.now();
  const todos = [
    { id: 'e_done', text: '今天做完的报表', module: 'qhr', status: 'done', done: true, completedAt: new Date(now).toISOString(), createdAt: new Date(now).toISOString() },
    { id: 'e_over', text: '逾期未做', module: 'qhr', status: 'todo', priority: 'P1', due: localYmd(-2, now), createdAt: new Date(now).toISOString() },
    { id: 'e_today', text: '今天到期的', module: 'qhr', status: 'todo', priority: 'P2', due: localYmd(0, now), createdAt: new Date(now).toISOString() },
    { id: 'e_doing', text: '进行中的', module: 'qhr', status: 'doing', priority: 'P2', due: localYmd(2, now), createdAt: new Date(now).toISOString() },
    { id: 'e_wait', text: '等对方的', module: 'qhr', status: 'waiting', priority: 'P2', due: localYmd(-1, now), createdAt: new Date(now).toISOString() },
    { id: 'e_future', text: '下周才到期', module: 'qhr', status: 'todo', priority: 'P2', due: localYmd(5, now), createdAt: new Date(now).toISOString() },
  ];
  const eod = collectEod(todos, now);
  assert.equal(eod.doneToday, 1);
  assert.deepEqual(eod.doneTodayItems.map((t) => t.id), ['e_done']);
  assert.equal(eod.pendingCount, 3);
  assert.deepEqual(eod.items.map((i) => i.todo.id), ['e_over', 'e_today', 'e_doing']);
  assert.equal(eod.waitingCount, 1);
  const card = buildEodCard(eod, { now, moduleNames: { qhr: 'QHR' } });
  const text = JSON.stringify(card);
  assert.equal(card.schema, '2.0');
  assert.ok(text.includes('今天完成 1 件'));
  assert.ok(text.includes('还没做完 3 件'));
  assert.ok(text.includes('今天做完的报表'));
  assert.ok(text.includes('逾期未做'));
  assert.ok(text.includes('eod-done') && text.includes('eod-snooze') && text.includes('eod-snooze-all'));
  assert.ok(!text.includes('e_future'));
  assert.ok(!text.includes('等对方的'));
  // 空收尾：没有按钮，显示收工
  const emptyCard = JSON.stringify(buildEodCard(collectEod([], now), { now }));
  assert.ok(emptyCard.includes('收工'));
});

test('晚间收尾调度：默认 21:30；关闭/无通知群/未到点/已发 四种跳过', () => {
  const at = (h, m = 0) => new Date(2026, 11, 17, h, m, 0).getTime();
  const base = { eodEnabled: true, notifyChat: 'oc_x', eodTime: '21:30', eodLastDay: '' };
  assert.equal(eodDue({ ...base, eodEnabled: false }, at(22)), 'disabled');
  assert.equal(eodDue({ ...base, notifyChat: '' }, at(22)), 'no-notify-chat');
  assert.equal(eodDue(base, at(21, 29)), 'not-yet');
  assert.equal(eodDue(base, at(21, 30)), '');
  assert.equal(eodDue({ ...base, eodLastDay: '2026-12-17' }, at(22)), 'already-sent');
});

test('收尾卡按钮回调：eod-done 完成 / eod-snooze 推明天 / eod-snooze-all 批量推到明天并刷新卡片', async () => {
  saveTodosWithModule({ todos: [] });
  const a = createTodo({ text: '收尾卡完成项', priority: 'P1' });
  const b = createTodo({ text: '收尾卡推到明天项', priority: 'P1' });
  const beforeCards = sentCards.length;
  const r1 = await dispatchLoopCard({ action: 'eod-done', todoId: a.todo.id });
  assert.equal(r1.ok, true);
  assert.equal(r1.todo.status, 'done');
  const r2 = await dispatchLoopCard({ action: 'eod-snooze', todoId: b.todo.id, value: { days: 1 } });
  assert.equal(r2.ok, true);
  assert.equal(r2.todo.due, tomorrow);
  // eod-snooze-all：把当前收尾口径下的未完成项全部推到明天
  const c = createTodo({ text: '批量推到明天 A', priority: 'P2', due: today });
  const d = createTodo({ text: '批量推到明天 B', priority: 'P2', due: localYmd(-1) });
  const r3 = await dispatchLoopCard({ action: 'eod-snooze-all' });
  assert.equal(r3.ok, true);
  assert.ok(r3.moved >= 2);
  const after = readTodos().todos;
  assert.equal(after.find((t) => t.id === c.todo.id).due, tomorrow);
  assert.equal(after.find((t) => t.id === d.todo.id).due, tomorrow);
  // 回调刷新了原卡片（有 messageId 时走 updateCardRobust）
  const upd = await dispatchLoopCard({ action: 'eod-snooze', todoId: c.todo.id, messageId: 'om_eod_card' });
  assert.equal(upd.ok, true);
  assert.ok(sentCards.length > beforeCards, '回调应刷新卡片');
});

test('/modules/config 持久化 eod 字段；/eod/send 无通知群/通道时返回错误不崩', async () => {
  const saved = await call('/modules/config', { eodEnabled: false, eodTime: '22:15' });
  assert.equal(saved.body.ok, true);
  assert.equal(saved.body.eodEnabled, false);
  assert.equal(saved.body.eodTime, '22:15');
  const reg = moduleStore.read();
  assert.equal(reg.eodEnabled, false);
  assert.equal(reg.eodTime, '22:15');
  await call('/modules/config', { eodEnabled: true, eodTime: '21:30' });
  // 有假通道与通知群：能发出去并回卡 id、记幂等日
  const sent = await call('/eod/send', {});
  assert.equal(sent.status, 200);
  assert.equal(sent.body.ok, true);
  assert.ok(sent.body.cardId);
  assert.ok(moduleStore.read().eodLastDay);
  const brief = await call('/brief/send', {});
  assert.equal(brief.body.ok, true);
  assert.ok(brief.body.cardId);
});

test('完成即闭环：待办标完成时，挂着的带答复 review 动作会尝试发回并记错误（无外网发送失败）', async () => {
  saveTodosWithModule({ todos: [] });
  const t = createTodo({ text: '完成即闭环测试', priority: 'P1' });
  const a = loopStore.create({ todoId: t.todo.id, module: 'qhr', messageId: 'm_x', chatId: 'oc_notify' });
  loopStore.transition(a.id, 'opening', { pendingOpen: {} });
  loopStore.transition(a.id, 'running', { sessionId: 's_1' });
  loopStore.transition(a.id, 'review', { answer: '答复正文' });
  const res = updateTodo({ id: t.todo.id, status: 'done' });
  assert.equal(res.ok, true);
  assert.equal(res.todo.status, 'done');
  // 发回是异步的（sendBack 尝试走 feishu API 会失败）——等一拍看 action 仍 review 且 error 有记录
  await new Promise((r) => setTimeout(r, 50));
  const after = loopStore.get(a.id);
  assert.equal(after.state, 'review', '发送失败不改状态（留待重试）');
  assert.ok(after.error, '发送失败原因记在 action.error');
  // 无答复的 review 动作仍直接 dismissed，不触发钩子
  const t2 = createTodo({ text: '无答复完成', priority: 'P2' });
  const a2 = loopStore.create({ todoId: t2.todo.id, module: 'qhr', messageId: 'm_y', chatId: 'oc_notify' });
  loopStore.transition(a2.id, 'opening', { pendingOpen: {} });
  loopStore.transition(a2.id, 'running', { sessionId: 's_2' });
  loopStore.transition(a2.id, 'review', { answer: '' });
  updateTodo({ id: t2.todo.id, status: 'done' });
  assert.equal(loopStore.get(a2.id).state, 'dismissed');
  assert.equal(loopStore.get(a2.id).closedBy, 'todo-done');
});

test('一次性事件自动过期：过期未完成的会议/培训自动 cancelled+autoExpired；普通待办/未来/等待他人不动', () => {
  saveTodosWithModule({ todos: [
    { id: 'ev_meeting', module: 'qhr', text: '立即前往会议室参加上会', status: 'todo', priority: 'P0', due: localYmd(-2), createdAt: new Date().toISOString() },
    { id: 'ev_training', module: 'qhr', text: '参加新人培训', status: 'todo', priority: 'P2', due: localYmd(-1), createdAt: new Date().toISOString() },
    { id: 'ev_normal', module: 'qhr', text: '修复登录报错', status: 'todo', priority: 'P1', due: localYmd(-2), createdAt: new Date().toISOString() },
    { id: 'ev_future', module: 'qhr', text: '下周一开评审会', status: 'todo', priority: 'P2', due: localYmd(3), createdAt: new Date().toISOString() },
    { id: 'ev_waiting', module: 'qhr', text: '等讲师发培训材料', status: 'waiting', priority: 'P2', due: localYmd(-2), createdAt: new Date().toISOString() },
  ] });
  const r = sweepExpiredEvents();
  assert.equal(r.ok, true);
  assert.equal(r.expired, 2);
  const byId = Object.fromEntries(readTodos().todos.map((t) => [t.id, t]));
  assert.equal(byId.ev_meeting.status, 'cancelled');
  assert.equal(byId.ev_meeting.autoExpired, true);
  assert.equal(byId.ev_training.status, 'cancelled');
  assert.equal(byId.ev_normal.status, 'todo', '普通待办不自动关');
  assert.equal(byId.ev_future.status, 'todo', '未过期不关');
  assert.equal(byId.ev_waiting.status, 'waiting', '等待他人不动');
  // 幂等：再扫一次不重复计数
  assert.equal(sweepExpiredEvents().expired, 0);
  // 已过期的自动关闭项不算进逾期视图
  const overdue = queryTodoList({ module: 'qhr', businessScoped: true, view: 'overdue', page: 0, pageSize: 50 }).rows.map((x) => x.id);
  assert.deepEqual(overdue, ['ev_normal']);
});

test('/revision 与热重载状态接口：写盘后计数变化；/dev/hmr 回状态形状', async () => {
  const before = (await call('/revision')).body;
  assert.equal(before.ok, true);
  assert.ok(before.rev && typeof before.rev.todos === 'number');
  createTodo({ text: 'revision 观测', priority: 'P2' });
  const afterTodo = (await call('/revision')).body;
  assert.ok(afterTodo.rev.todos > before.rev.todos, '待办写盘让 todos 计数 +1');
  // 闭环写盘让 loop 计数变化
  const l0 = afterTodo.rev.loop;
  const t = readTodos().todos[0];
  loopStore.create({ todoId: t.id, module: 'qhr', messageId: '', chatId: '' });
  const afterLoop = (await call('/revision')).body;
  assert.ok(afterLoop.rev.loop > l0);
  // /dev/hmr 返回状态对象（测试环境无 hmr 服务时 available=false，不抛错）
  const hmr = await call('/dev/hmr');
  assert.equal(hmr.body.ok, true);
  assert.equal(typeof hmr.body.available, 'boolean');
  assert.equal(typeof hmr.body.active, 'boolean');
  // 直接调 requestHotReload 只置标记，安全可调用
  const man = requestHotReload();
  assert.equal(man.ok, true);
  assert.equal(typeof hotReloadStatus().watching, 'number');
});
