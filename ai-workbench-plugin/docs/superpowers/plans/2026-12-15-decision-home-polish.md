# 决策工作台 + 全量体验打磨 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans`（本会话内联执行）或按任务派发 subagent 实施。步骤用 `- [ ]` 复选框跟踪。每完成一个 Task 提交一次 git。

**Goal:** 把 ai-workbench 的首页改成「今天待你决定」决策队列并在工作台内完成闭环验收；同时把主题跟随、无障碍、设计系统、反馈体系、经验库质量、错误日志、死代码、性能逐项修到「打开它没有一次犹豫、没有一次空点、没有一个假数字」。

**Architecture:** 宿主端 `lib/*.js`（Node ESM，node:test 单测）先修数据正确性（源消息查找窗口、僵尸闭环、归属回填），再加 `/workbench/decisions`、`/loop/reopen` 两个路由与经验/日志/DB 清理；浏览器端 `client.js`（手写 CJS + React.createElement，无构建）新增 `DecisionQueue` 组件替换 `BusinessHome` 渲染，在待办详情 AI tab 接 `/loop/send`，再做主题令牌化（`DC` 改读宿主 `--dsw-alias-*`）、无障碍与键盘、设计系统收敛、Toast/确认/引导。

**Tech Stack:** Node ≥22.19 ESM（`node:sqlite`、`node:test`）、飞书 REST / dsh-feishu `feishuChannel`、DSH cordis 服务、React 18（宿主提供，`useSyncExternalStore`）。

**依据 spec：** `docs/superpowers/specs/2026-12-15-decision-home-design.md`（已确认）。

**测试命令：** `node --test`（仓库根目录 `ai-workbench-plugin/`）。浏览器端沿用 `tests/pending-guard.test.mjs` 的 vm 桩模式。

**当前基线数据（2026-12-15）：** 59 条未完成待办中 50 条无 `module`；action-loop 146 条里 129 条 `notified`（120 条待办已 done）、5 条 `running` 停滞 11–17 天、`sent` 为 0；经验库 43 条含系统注入垃圾、两条召回 356/337 次（UI 浏览计次）；`workbench.db-wal` 76MB；`client-errors.log` 3MB 噪声；`/state` 响应 705KB；`client.js` 30 种字号、14 种圆角。

---

## 0. 已锁定决策

| 决策 | 结论 |
|---|---|
| 路线 | 决策队列先打穿（用户已选）；主题/无障碍/设计系统/反馈作为后续阶段同计划推进 |
| 验收方式 | 工作台内直接调用 `/loop/send`，与飞书卡片同语义（用户已选） |
| 晨报 | 规则拼接即时算，零 LLM（用户已选） |
| 不重写 client.js | 新组件新增，旧组件退役前不动；只删明确无调用的死代码 |
| 主题 | `DC` 令牌改读宿主 `--dsw-alias-*` CSS 变量（宿主浅/深主题自动跟随），移除写死的纯黑底 |
| 兼容 | 旧 `/workbench/overview` 路由与响应形状不动（测试在用） |

**文件责任：**
| 文件 | 改动 |
|---|---|
| `lib/triage.js` | `findMessageAny` 全量查找；`commitTodo`/`triageEvent`/`triageMessage`/`correctTriage` 切换；`updateTodo` 联动关 action；`backfillTodoSource` 回填；`backfillTodoBiz` 仍保留 |
| `lib/api.js` | 新增 `GET /workbench/decisions`、`POST /loop/reopen`；`buildModuleStats` loop 口径；`sweepLoop` 启动清扫；`/experience/related` 传 `record:false`；decisions 含 checklist |
| `lib/experience.js` | `sanitizeExperienceQuestion` 剥系统注入前缀；`relatedExperiences` 支持 `record:false`；`cleanupJunkExperiences` 一击清理脏数据 |
| `lib/db.js` | WAL checkpoint（启动 + 定时）；`syncStore` 增量 upsert |
| `client.js` | 新增 `DecisionQueue`、`ToastHost`、`OnboardingCard`；重写 `BusinessHome`；待办详情 AI tab 加发送/丢弃/重新处理；DC 令牌；可访问性；`.aiw-*` CSS；删除 DashboardView/ModuleTile；修密度与 useSessionFeed；reportClientError 过滤 |
| `tests/*.test.mjs` | 新增 `tests/decision-home.test.mjs`、`tests/loop-actions.test.mjs`、`tests/experience-hygiene.test.mjs`；扩展 `pending-guard.test.mjs` |

---

## 阶段 A · 数据正确性（先做，否则后面全是假数字）

### Task A1: findMessageAny 全量查找 + commitTodo/triageEvent 切换

**Files:**
- Modify: `lib/triage.js:433-436`（findMessage）、`:933`（commitTodo）、`:1232`（triageEvent）、`:508`（triageMessage）、`:133`（correctTriage）
- Test: `tests/backfill-source.test.mjs`（新建）

- [ ] **Step 1: 写失败测试**

```js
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
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/backfill-source.test.mjs`
Expected: FAIL（`todo.module` 为 `''`、`todo.source` 为 `null`）

- [ ] **Step 3: 实现**

在 `lib/triage.js` 的 `findMessage` 下方新增：

```js
/** 全量查消息（不截断最近 400 条）：写库路径（commitTodo/triageEvent 等）专用，AI 跑几分钟后源消息仍可命中。 */
function findMessageAny(id) {
  const want = String(id || '');
  if (!want) return null;
  const all = allMessages();
  for (let i = all.length - 1; i >= 0; i -= 1) {
    if (all[i] && all[i].id === want) return all[i];
  }
  return null;
}
```

`allMessages` 已在文件头 import（`import { allMessages, ... } from './feishu.js'`）。将以下调用改用 `findMessageAny`：
- `triage.js:933`（`commitTodo` 内 `const row = messageId ? findMessage(messageId) : null;` → `findMessageAny`）
- `triage.js:1232`（`triageEvent` 内 `const rows = ids.map(findMessage).filter(Boolean);` → `ids.map(findMessageAny)`）
- `triage.js:508`（`triageMessage` 内 `const row = findMessage(id);` → `findMessageAny(id)`）
- `triage.js:133`（`correctTriage` 内 `const row = findMessage(id);` → `findMessageAny(id)`）
- `triage.js:1048`（`deleteTodo` 清理回链 `const row = findMessage(mid);` → `findMessageAny(mid)`）

保留 `findMessage` 本身（其他展示/热路径仍可用它）。

- [ ] **Step 4: 运行通过**

Run: `node --test tests/backfill-source.test.mjs && node --test`
Expected: 新用例 PASS，全量不回归

- [ ] **Step 5: 提交**

```bash
git add lib/triage.js tests/backfill-source.test.mjs
git commit -m "fix: resolve source messages against full store in write paths"
```

---

### Task A2: 存量无来源待办回填（backfillTodoSource）

**Files:**
- Modify: `lib/triage.js`（新增 export 函数，放在 `backfillTodoBiz` 之后 `:1701` 附近）、`lib/api.js:489` 启动块（`backfillTodoBiz()` 后调用）
- Test: `tests/backfill-source.test.mjs` 追加用例

- [ ] **Step 1: 追加失败测试**

```js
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
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/backfill-source.test.mjs`
Expected: FAIL（`backfillTodoSource is not a function`）

- [ ] **Step 3: 实现**

在 `lib/triage.js` 的 `backfillTodoBiz` 之后新增：

```js
/**
 * 存量无来源待办回填：AI 分诊跑完时源消息可能已滑出最近 400 条窗口，
 * commitTodo 找不到 row → 待办丢失 source/module。用 triage.byMessage[].todo.title 与待办 text 做相似匹配补回。
 * 幂等：只处理 module 与 source 都为空的 aiExtracted 未完成待办。
 */
export function backfillTodoSource() {
  const { todos } = readTodos();
  const triage = readTriage();
  const byMessage = triage.byMessage || {};
  const candidates = [];
  for (const [mid, row] of Object.entries(byMessage)) {
    const title = String(row?.todo?.title || '').trim();
    if (title) candidates.push({ mid, title });
  }
  const all = allMessages();
  const msgById = new Map();
  for (const m of all) msgById.set(m.id, m);
  let changed = 0;
  for (const t of todos) {
    if (!t || t.status === 'done' || t.status === 'cancelled') continue;
    if (t.module || t.source) continue;
    if (!t.aiExtracted) continue;
    const hit = candidates.find((c) => isSameTodoTitle(c.title, t.text));
    if (!hit) continue;
    const row = msgById.get(hit.mid);
    const triageRow = byMessage[hit.mid] || {};
    let mod = { id: 'general' };
    if (row) mod = resolveTodoModule(row);
    else {
      const biz = String(triageRow.biz || '');
      const hitMod = moduleStore.read().modules.find((m) => m.id === biz && m.enabled !== false);
      if (hitMod) mod = hitMod;
    }
    if (row) t.source = sourceOfRow(row);
    t.module = mod && mod.id !== 'general' ? mod.id : '';
    t.biz = row ? String(row.bizAi || triageRow.biz || '') : String(triageRow.biz || '');
    t.bizLabel = row ? String(row.bizLabelAi || '') : String(triageRow.bizLabel || '');
    t.cat = t.cat || String(triageRow.category || '');
    t.updatedAt = new Date().toISOString();
    changed += 1;
  }
  if (changed) saveTodosWithModule(todos);
  return { ok: true, changed };
}
```

（`resolveTodoModule`、`isSameTodoTitle`、`sourceOfRow`、`moduleStore`、`allMessages` 均在 `lib/triage.js` 内已有或已 import。）

在 `lib/api.js` 启动块（`:489` 附近，`backfillTodoBiz()` 那一行之后）追加：

```js
  try {
    backfillTodoSource(); // 回填丢失来源/模块归属的存量待办
  } catch {
    /* 回填失败不影响启动 */
  }
```

并在 `lib/api.js` 的 triage import 列表（`:65-103`）加入 `backfillTodoSource`。

- [ ] **Step 4: 运行通过**

Run: `node --test`
Expected: 全部 PASS

- [ ] **Step 5: 真实数据验证（只读检查，写入在插件重启后自动发生）**

Run: `node -e "import('./lib/triage.js').then(m=>console.log(m.backfillTodoSource()))"`（在 `ai-workbench-plugin/` 目录、无宿主锁定 todos.json 时）
Expected: `{ ok: true, changed: ≥40 }`（实际条数取决于盘上数据）

- [ ] **Step 6: 提交**

```bash
git add lib/triage.js lib/api.js tests/backfill-source.test.mjs
git commit -m "feat: backfill source/module for orphan todos and run at startup"
```

---

### Task A3: 待办完成联动关闭闭环动作 + buildModuleStats 口径 + sweepLoop

**Files:**
- Modify: `lib/triage.js:1001-1031`（updateTodo 尾部联动）、`lib/api.js:339-380`（buildModuleStats）、`lib/api.js` 启动块（调用 sweepLoop）
- Test: `tests/loop-actions.test.mjs`（新建）

- [ ] **Step 1: 写失败测试**

```js
// tests/loop-actions.test.mjs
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
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/loop-actions.test.mjs`
Expected: FAIL（action 仍为 `notified`；`moduleStats.qhr.loop` 为 2）

- [ ] **Step 3: 实现**

(a) `lib/triage.js` 顶部 import 增加：`import { loopStore } from './action-loop.js';`（action-loop 只依赖 node 内置，无循环）。在 `updateTodo` 的 `saveTodosWithModule(todos);` 之后、`if (body.syncMessage ...)` 之前插入：

```js
  // 待办完成 → 同待办的活跃闭环动作一并关闭（否则卡片动作永远停在 notified/running 撑高活跃计数）
  if (todo.status === 'done') {
    try {
      for (const a of loopStore.read().actions || []) {
        if (!a || a.todoId !== todo.id) continue;
        if (!['notified', 'opening', 'running', 'review'].includes(a.state)) continue;
        try {
          loopStore.transition(a.id, 'dismissed', { pendingOpen: null, closedBy: 'todo-done' });
        } catch {
          /* 单条转移失败不影响其余 */
        }
      }
    } catch {
      /* 联动失败不影响待办更新 */
    }
  }
```

(b) `lib/api.js` `buildModuleStats` 中替换循环计数段：

```js
  const openTodoIds = new Set((readTodos().todos || []).filter((t) => t && t.status !== 'done' && t.status !== 'cancelled' && !t.done).map((t) => t.id));
  for (const action of loopStore.read().actions || []) {
    if (!LOOP_ACTIVE_STATES.has(action.state) || action.state === 'notified') continue;
    if (action.todoId && !openTodoIds.has(action.todoId)) continue;
    ensure(action.module || 'general').loop += 1;
  }
```

并同步更新函数上方注释：`loop：活跃态动作数（opening/running/review；notified 只是卡片已发不算活跃；对应待办已完成的不算）`。

(c) 在 `lib/api.js` 顶部的 `registerWorkbenchApi` 内（`buildModuleStats` 函数定义之后、`registerWorkbenchApi` 函数体之外无所谓，可放在 `buildModuleStats` 下方）新增：

```js
/** 启动时幂等清扫僵尸闭环：running/opening 超 24h 且待办已完成或会话失联 → dismissed；review 超 7 天且待办已完成 → dismissed。 */
function sweepLoop() {
  const now = Date.now();
  const todos = readTodos().todos || [];
  const byId = new Map(todos.map((t) => [t.id, t]));
  let swept = 0;
  for (const a of loopStore.read().actions || []) {
    if (!a || !['opening', 'running', 'review'].includes(a.state)) continue;
    const age = now - Number(a.updatedAt || a.createdAt || 0);
    const todo = byId.get(a.todoId);
    const todoDone = !todo || todo.status === 'done' || todo.status === 'cancelled';
    const stale = (a.state !== 'review' && age > 24 * 3600 * 1000 && (todoDone || !a.sessionId))
      || (a.state === 'review' && age > 7 * 86400 * 1000 && todoDone);
    if (!stale) continue;
    try {
      loopStore.transition(a.id, 'dismissed', { pendingOpen: null, closedBy: 'stale' });
      swept += 1;
    } catch { /* 状态已变 */ }
  }
  return { ok: true, swept };
}
```

在启动块（`backfillTodoSource()` 之后）调用：

```js
  try {
    sweepLoop(); // 清理停滞的僵尸闭环动作
  } catch {
    /* 清扫失败不影响启动 */
  }
```

以及一次性清扫现存 129 条 `notified` 但待办已 done 的僵尸：在 `sweepLoop` 里加一条：

```js
    const notifiedDone = a.state === 'notified' && todoDone;
```

把该条件并入 `stale` 判断（`|| (a.state === 'notified' && todoDone)`）。

- [ ] **Step 4: 运行通过**

Run: `node --test`
Expected: 全部 PASS

- [ ] **Step 5: 提交**

```bash
git add lib/triage.js lib/api.js tests/loop-actions.test.mjs
git commit -m "fix: close loop actions on todo completion, fix loop stats, sweep stale actions"
```

---

### Task A4: 新增 GET /workbench/decisions 与 POST /loop/reopen

**Files:**
- Modify: `lib/api.js`：在 `/workbench/overview` 路由之后新增 `/workbench/decisions`（GET）；在 `/loop/dismiss` 之后新增 `/loop/reopen`（POST）；`/loop/reopen` 加入 `:1607` 的业务线归属校验列表
- Test: `tests/decision-home.test.mjs`（新建）

- [ ] **Step 1: 写失败测试**

```js
// tests/decision-home.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-dec-'));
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
const { registerWorkbenchApi } = await import('../lib/api.js');
const { loopStore } = await import('../lib/action-loop.js');
const { saveTodosWithModule, createTodo } = await import('../lib/triage.js');
let handler;
const dispose = registerWorkbenchApi({ register(route) { handler = route.handler; return () => {}; } }, { on() { return () => {}; } });
async function get(route, input) {
  let status, body;
  await handler({ method: input ? 'POST' : 'GET', url: '/ai-workbench/api' + route, socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { if (input) yield Buffer.from(JSON.stringify(input)); },
  }, { writeHead(code) { status = code; }, end(raw) { body = JSON.parse(raw); } });
  return { status, body };
}
test.after(() => { dispose(); fs.rmSync(home, { recursive: true, force: true }); });

const today = new Date().toISOString().slice(0, 10);
const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

function seed() {
  saveTodosWithModule({ todos: [
    { id: 't_review', module: 'qhr', text: '待确认答复', status: 'todo', priority: 'P1', createdAt: new Date().toISOString(), due: '' },
    { id: 't_overdue', module: 'qhr', text: '逾期待办', status: 'todo', priority: 'P2', createdAt: new Date().toISOString(), due: '2020-01-01' },
    { id: 't_today', module: 'qhr', text: '今日到期', status: 'todo', priority: 'P2', createdAt: new Date().toISOString(), due: today },
    { id: 't_done_y', module: 'qhr', text: '昨天完成', status: 'done', done: true, completedAt: yesterday + 'T10:00:00.000Z', createdAt: '2026-12-01T00:00:00.000Z' },
    { id: 't_general', module: '', text: '通用待办', status: 'todo', priority: 'P2', createdAt: new Date().toISOString(), due: '' },
  ] });
}

test('decisions 排序优先级 + 晨报数字一致 + general 边界 + 400', async () => {
  seed();
  const a = loopStore.create({ todoId: 't_review', module: 'qhr', messageId: 'm1', chatId: 'oc_notify' });
  loopStore.transition(a.id, 'opening', { pendingOpen: {} });
  loopStore.transition(a.id, 'running', { sessionId: 's1' });
  loopStore.transition(a.id, 'review', { answer: '这是 AI 答复正文' });
  const bad = await get('/workbench/decisions');
  assert.equal(bad.status, 400);
  const { status, body } = await get('/workbench/decisions?module=qhr');
  assert.equal(status, 200);
  const kinds = body.decisions.map((d) => d.kind);
  assert.equal(kinds[0], 'review');
  const review = body.decisions[0];
  assert.equal(review.actionId, a.id);
  assert.equal(review.action.answer, '这是 AI 答复正文');
  assert.ok(body.decisions.some((d) => d.kind === 'overdue' && d.todoId === 't_overdue'));
  assert.ok(body.decisions.some((d) => d.kind === 'due-today' && d.todoId === 't_today'));
  assert.ok(!body.decisions.some((d) => d.todoId === 't_general'), '不串线');
  assert.equal(body.greeting.decide, 1);
  assert.ok(body.greeting.due >= 2, '今日到期+逾期都算 due 口径');
  assert.ok(body.greeting.doneYesterday >= 1);
  const gen = await get('/workbench/decisions?module=general');
  assert.ok(gen.body.decisions.some((d) => d.todoId === 't_general'));
  assert.ok(!gen.body.decisions.some((d) => d.todoId === 't_review'));
});

test('POST /loop/reopen：review→opening 返回 pendingOpen；非 review 拒绝', async () => {
  const a = loopStore.list().find((x) => x.todoId === 't_review' && x.state === 'review');
  assert.ok(a, '前置：存在 review 动作');
  const r = await get('/loop/reopen', { actionId: a.id });
  assert.equal(r.body.ok, true);
  assert.equal(r.body.action.state, 'opening');
  assert.ok(r.body.pendingOpen && r.body.pendingOpen.actionId === a.id);
  const again = await get('/loop/reopen', { actionId: a.id });
  assert.equal(again.body.ok, false);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/decision-home.test.mjs`
Expected: FAIL（404 / `ok:false`）

- [ ] **Step 3: 实现 `GET /workbench/decisions`**

在 `lib/api.js` 的 `/workbench/overview` 块（`:1494-1545`）结束之后插入：

```js
        if (method === 'GET' && route === '/workbench/decisions') {
          // 决策首页聚合：晨报（纯规则）+ 今天待你决定（按优先级排序）+ 候选区 + 首次配置 checklist。
          const moduleId = url.searchParams.get('module') || '';
          const reg = moduleStore.read();
          if (!moduleId || !reg.modules.some((m) => m.id === moduleId && m.enabled)) {
            send(res, 400, { ok: false, error: '请选择启用的业务线' });
            return;
          }
          const scoped = { module: moduleId, businessScoped: true };
          const openPayload = queryTodoList({ ...scoped, view: 'todo', page: 0, pageSize: 200 });
          const openRows = Array.isArray(openPayload.rows) ? openPayload.rows : [];
          const donePayload = queryTodoList({ ...scoped, view: 'done', page: 0, pageSize: 200 });
          const lastDoneAt = (row) => {
            const d = new Date(row.completedAt || row.updatedAt || 0);
            return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          };
          const localDay = (offsetDays) => {
            const d = new Date();
            d.setDate(d.getDate() + offsetDays);
            return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          };
          const today = localDay(0);
          const day2 = localDay(2);
          const yesterday = localDay(-1);
          const doneYesterday = (donePayload.rows || []).filter((r) => lastDoneAt(r) === yesterday).length;
          const actions = actionsForLine(moduleId);
          const actionByTodo = new Map();
          for (const a of actions) {
            const prev = actionByTodo.get(a.todoId);
            if (!prev || Number(a.updatedAt || 0) > Number(prev.updatedAt || 0)) actionByTodo.set(a.todoId, a);
          }
          const openById = new Map(openRows.map((r) => [r.id, r]));
          const now = Date.now();
          const packSource = (t) => {
            const s = t.source || {};
            return { chatName: s.chatName || '', senderName: s.senderName || '', quote: String(s.quote || '').slice(0, 200) };
          };
          const decisions = [];
          const seenTodo = new Set();
          for (const a of actions) {
            const todo = openById.get(a.todoId);
            if (!todo) continue;
            const ageMs = now - Number(a.updatedAt || a.createdAt || now);
            if (a.state === 'review') {
              const hasAnswer = String(a.answer || (a.report && a.report.conclusion) || '').trim().length > 0;
              decisions.push({
                key: 'review:' + a.id,
                kind: hasAnswer ? 'review' : 'review-empty',
                priority: hasAnswer ? 0 : 1,
                todoId: todo.id,
                actionId: a.id,
                todo: { id: todo.id, text: todo.text || '', due: todo.due || '', priority: todo.priority || '', cat: todo.cat || '', summary: todo.summary || '' },
                action: { id: a.id, state: a.state, answer: a.answer || '', report: a.report || null, sessionId: a.sessionId || '' },
                source: packSource(todo),
                ageMs,
                stale: ageMs > 3 * 86400 * 1000,
              });
              seenTodo.add(todo.id);
            } else if (a.state === 'opening' || a.state === 'running') {
              decisions.push({
                key: 'run:' + a.id,
                kind: 'running',
                priority: 2,
                todoId: todo.id,
                actionId: a.id,
                todo: { id: todo.id, text: todo.text || '', due: todo.due || '', priority: todo.priority || '', cat: todo.cat || '', summary: todo.summary || '' },
                action: { id: a.id, state: a.state, answer: '', report: null, sessionId: a.sessionId || '' },
                source: packSource(todo),
                ageMs,
                stale: ageMs > 24 * 3600 * 1000,
              });
              seenTodo.add(todo.id);
            }
          }
          for (const todo of openRows) {
            if (seenTodo.has(todo.id)) continue;
            if (!todo.due) continue;
            let kind = '';
            if (todo.due < today) kind = 'overdue';
            else if (todo.due === today) kind = 'due-today';
            else if (todo.due <= day2) kind = 'due-soon';
            if (!kind) continue;
            const act = actionByTodo.get(todo.id) || null;
            decisions.push({
              key: 'due:' + todo.id,
              kind,
              priority: kind === 'overdue' ? 3 : kind === 'due-today' ? 4 : 5,
              todoId: todo.id,
              actionId: act ? act.id : '',
              todo: { id: todo.id, text: todo.text || '', due: todo.due || '', priority: todo.priority || '', cat: todo.cat || '', summary: todo.summary || '' },
              action: act ? { id: act.id, state: act.state, answer: '', report: null, sessionId: act.sessionId || '' } : null,
              source: packSource(todo),
              ageMs: 0,
              stale: false,
            });
          }
          decisions.sort((a, b) => a.priority - b.priority || Number(b.ageMs || 0) - Number(a.ageMs || 0));
          const fresh = decisions.filter((d) => !d.stale).slice(0, 8);
          const staleDecisions = decisions.filter((d) => d.stale).slice(0, 8);
          const decTodoIds = new Set(decisions.map((d) => d.todoId));
          const candidates = openRows
            .filter((t) => !decTodoIds.has(t.id))
            .sort((a, b) => {
              const pa = ['P0', 'P1', 'P2'].indexOf(a.priority || 'P2');
              const pb = ['P0', 'P1', 'P2'].indexOf(b.priority || 'P2');
              return pa - pb || String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
            })
            .slice(0, 8)
            .map((t) => ({
              todoId: t.id,
              text: t.text || '',
              due: t.due || '',
              priority: t.priority || '',
              cat: t.cat || '',
              note: t.note || '',
              step: actionByTodo.get(t.id) && actionByTodo.get(t.id).state === 'notified' ? 'notified' : 'todo',
              ageMs: now - Date.parse(t.createdAt || 0) || 0,
            }));
          const freshDecide = fresh.filter((d) => d.kind === 'review' || d.kind === 'review-empty').length;
          const dueCount = openRows.filter((t) => t.due && t.due <= today).length;
          const runningCount = fresh.filter((d) => d.kind === 'running').length;
          const parts = [];
          if (freshDecide) parts.push(`${freshDecide} 条答复待确认`);
          if (dueCount) parts.push(`${dueCount} 条到期`);
          if (runningCount) parts.push(`${runningCount} 条处理中`);
          const line = parts.length
            ? `今天 ${parts.join('、')}${doneYesterday ? ` · 昨天完成 ${doneYesterday} 件` : ''}`
            : `今天没有待你决定的事${openRows.length ? `，${openRows.length} 条待办在候着` : ''}${doneYesterday ? ` · 昨天完成 ${doneYesterday} 件` : ''}`;
          const cfg = feishuState().config || {};
          const checklist = [
            { key: 'feishu', label: '开启飞书采集', done: !!cfg.enabled, action: 'settings' },
            { key: 'credentials', label: '保存飞书凭证', done: !!(feishuState().credentials), action: 'settings' },
            { key: 'notify', label: '配置通知群（闭环卡片）', done: !!reg.notifyChat, action: 'admin' },
            { key: 'classes', label: '给群聊分类归属业务线', done: Object.keys(groupClassStore.read().assign || {}).length > 0, action: 'classes' },
          ];
          send(res, 200, {
            ok: true,
            module: moduleId,
            greeting: { line, decide: freshDecide, due: dueCount, running: runningCount, doneYesterday, generatedAt: now },
            decisions: fresh,
            stale: staleDecisions,
            candidates,
            checklist: checklist.some((c) => !c.done) ? checklist : [],
          });
          return;
        }
```

- [ ] **Step 4: 实现 `POST /loop/reopen`**

在 `/loop/dismiss` 块（`:2085`）之后插入：

```js
        if (route === '/loop/reopen') {
          try {
            const action = loopStore.get(String(body.actionId ?? ''));
            if (!action) { send(res, 200, { ok: false, error: '动作不存在' }); return; }
            if (action.state !== 'review') { send(res, 200, { ok: false, error: '当前状态不可重新处理' }); return; }
            const next = reopenAction(action);
            send(res, 200, { ok: true, action: next, pendingOpen: next.pendingOpen });
          } catch (error) {
            send(res, 200, { ok: false, error: String((error && error.message) || error) });
          }
          return;
        }
```

并把 `:1607` 的校验列表由 `['/loop/track', '/loop/send', '/loop/dismiss']` 改为 `['/loop/track', '/loop/send', '/loop/dismiss', '/loop/reopen']`。

- [ ] **Step 5: 运行通过**

Run: `node --test`
Expected: 全部 PASS

- [ ] **Step 6: 提交**

```bash
git add lib/api.js tests/decision-home.test.mjs
git commit -m "feat: add /workbench/decisions queue endpoint and /loop/reopen route"
```

---

## 阶段 B · 决策首页前端

### Task B1: DecisionQueue 组件 + BusinessHome 重写

**Files:**
- Modify: `client.js`：`BusinessHome`（`:12303-12401` 重写）；新增 `DecisionQueue`（`BusinessHome` 前）；`WorkbenchHome` 调用处（`:13017`）补传 `openSession`、`notify`、`reloadShared`、`data`
- Test: 走查（无自动 UI 测试）；加 `__internal.DecisionQueue` 导出供 vm 冒烟

- [ ] **Step 1: 重写 BusinessHome 为决策首页容器**

把 `client.js:12303-12401` 的 `function BusinessHome(props)` 整体替换为：

```js
    /** 决策首页：顶部晨报 + 「今天待你决定」队列（左）+ 候选区（右），全部来自 /workbench/decisions。 */
    function BusinessHome(props) {
      var [snapshot, setSnapshot] = useState({ decisions: [], stale: [], candidates: [], checklist: [], loading: true });
      var [revision, retry] = useState(0);
      var [homeRef, homeWidth] = useMeasuredWidth();
      var homeNarrow = homeWidth > 0 && homeWidth < 860;
      useEffect(function () {
        var alive = true;
        setSnapshot(function (prev) { return Object.assign({}, prev, { loading: true, error: '' }); });
        api('/workbench/decisions?module=' + encodeURIComponent(props.moduleId))
          .then(function (payload) {
            if (!alive) return;
            if (!payload || payload.ok === false) { setSnapshot({ decisions: [], stale: [], candidates: [], checklist: [], loading: false, error: (payload && payload.error) || '读取失败' }); return; }
            setSnapshot({ decisions: payload.decisions || [], stale: payload.stale || [], candidates: payload.candidates || [], checklist: payload.checklist || [], greeting: payload.greeting || null, loading: false });
          })
          .catch(function (error) { if (alive) setSnapshot({ decisions: [], stale: [], candidates: [], checklist: [], loading: false, error: String(error.message || error) }); });
        return function () { alive = false; };
      }, [props.moduleId, revision]);
      if (snapshot.loading) return h(LoadingBlock, { label: '正在读取当前业务线…', rows: 4 });
      if (snapshot.error) return h(LoadErrorState, { title: props.moduleName + '读取失败', message: snapshot.error, onRetry: function () { retry(revision + 1); }, retryLabel: '重试' });
      var reload = function () { retry(revision + 1); if (props.reloadShared) props.reloadShared('loop'); };
      return h(
        'div',
        { ref: homeRef, style: { display: 'flex', flexDirection: 'column', gap: 12, flex: 1, minHeight: 0, minWidth: 0, overflowY: 'auto', paddingRight: 2 } },
        snapshot.greeting && snapshot.greeting.line
          ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', borderRadius: DC.radius, border: DC.edgeW + 'px solid ' + DC.cardEdge, background: DC.card, boxShadow: DC.shadow, flex: '0 0 auto' } },
              h(SIcon, { name: 'trend' }),
              h('span', { style: { fontSize: 13, fontWeight: 600, color: DC.text } }, snapshot.greeting.line))
          : null,
        snapshot.checklist && snapshot.checklist.length
          ? h(OnboardingCard, { items: snapshot.checklist, go: props.go })
          : null,
        h('div', { style: { display: 'flex', gap: 14, flex: 1, minHeight: 0, flexDirection: homeNarrow ? 'column' : 'row', alignItems: 'stretch' } },
          h('div', { style: { flex: '3 1 0', minWidth: 0, display: 'flex' } },
            h(DecisionQueue, {
              decisions: snapshot.decisions,
              stale: snapshot.stale,
              candidates: snapshot.candidates,
              moduleId: props.moduleId,
              notify: props.notify,
              openSession: props.openSession,
              openTodo: props.openTodo,
              onReload: reload,
            })),
          h('div', { style: { flex: '2 1 0', minWidth: 0, display: 'flex' } },
            h(CandidateList, { candidates: snapshot.candidates, openTodo: props.openTodo, onGoTab: props.onGoTab }))),
      );
    }
```

- [ ] **Step 2: 新增 DecisionQueue（就地展开、验收、键盘流）**

在 `BusinessHome` 前插入三个新组件（`DecisionQueue`、`CandidateList`、`OnboardingCard`）。完整代码：

```js
    /** 决策卡片队列：review 就地看答复/改/发回飞书；due 项开始处理/标记完成；j/k/Enter/e/x 键盘流。 */
    function DecisionQueue(props) {
      var [focusIdx, setFocusIdx] = useState(0);
      var [openKey, setOpenKey] = useState('');
      var [edits, setEdits] = useState({});
      var [confirmKey, setConfirmKey] = useState('');
      var [busy, setBusy] = useState('');
      var [doneKeys, setDoneKeys] = useState({});
      var [showStale, setShowStale] = useState(false);
      var [err, setErr] = useState('');
      var decisions = (props.decisions || []).filter(function (d) { return !doneKeys[d.key]; });
      var stale = (props.stale || []).filter(function (d) { return !doneKeys[d.key]; });
      var all = decisions.concat(showStale ? stale : []);
      var notify = props.notify || function () {};
      var finish = function (key, message) {
        setDoneKeys(function (prev) { var next = Object.assign({}, prev); next[key] = true; return next; });
        setOpenKey('');
        setConfirmKey('');
        setErr('');
        if (message) notify(message);
        props.onReload();
      };
      var sendBack = function (d) {
        var key = d.key;
        if (busy) return;
        if (confirmKey !== key) { setConfirmKey(key); return; }
        setBusy(key);
        var text = edits[key] !== undefined ? edits[key] : (d.action && d.action.answer) || '';
        api('/loop/send' + businessQuery(props.moduleId), { actionId: d.actionId, text: text })
          .then(function (result) {
            setBusy('');
            if (!result || result.ok === false) { setErr((result && result.error) || '发送失败'); return; }
            finish(key, '已发回飞书');
          })
          .catch(function (error) { setBusy(''); setErr(String(error.message || error)); });
      };
      var reopen = function (d) {
        if (busy) return;
        setBusy(d.key);
        api('/loop/reopen' + businessQuery(props.moduleId), { actionId: d.actionId })
          .then(function (result) {
            setBusy('');
            if (!result || result.ok === false) { setErr((result && result.error) || '重新处理失败'); return; }
            finish(d.key, '已重新发起处理，工作台会自动开会话');
          })
          .catch(function (error) { setBusy(''); setErr(String(error.message || error)); });
      };
      var dismiss = function (d) {
        if (busy || !d.actionId) return;
        setBusy(d.key);
        api('/loop/dismiss' + businessQuery(props.moduleId), { actionId: d.actionId })
          .then(function (result) {
            setBusy('');
            if (!result || result.ok === false) { setErr((result && result.error) || '忽略失败'); return; }
            finish(d.key, '已忽略');
          })
          .catch(function (error) { setBusy(''); setErr(String(error.message || error)); });
      };
      var startLoop = function (d) {
        if (busy) return;
        setBusy(d.key);
        api('/loop/start?source=workbench' + businessQuery(props.moduleId), { todoId: d.todoId })
          .then(function (result) {
            setBusy('');
            if (!result || result.ok === false) { setErr((result && result.error) || '发起失败'); return; }
            finish(d.key, '已发起处理，工作台会自动开会话并预填提示词');
          })
          .catch(function (error) { setBusy(''); setErr(String(error.message || error)); });
      };
      var markDone = function (d) {
        if (busy) return;
        setBusy(d.key);
        api('/todos/update', { id: d.todoId, status: 'done' })
          .then(function (result) {
            setBusy('');
            if (!result || result.ok === false) { setErr((result && result.error) || '标记失败'); return; }
            finish(d.key, '已完成');
          })
          .catch(function (error) { setBusy(''); setErr(String(error.message || error)); });
      };
      var primary = function (d) {
        if (d.kind === 'review') return sendBack(d);
        if (d.kind === 'review-empty') return reopen(d);
        if (d.kind === 'running') return d.action && d.action.sessionId && props.openSession ? props.openSession(d.action.sessionId) : reopen(d);
        if (d.actionId && d.action && (d.action.state === 'notified')) return startLoop(d);
        if (d.actionId) return startLoop(d);
        return markDone(d);
      };
      useEffect(function () {
        var onKey = function (e) {
          var tag = (e.target && e.target.tagName || '').toLowerCase();
          if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
          if (e.ctrlKey || e.metaKey || e.altKey) return;
          if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); setFocusIdx(function (i) { return Math.min(Math.max(0, all.length - 1), i + 1); }); }
          else if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); setFocusIdx(function (i) { return Math.max(0, i - 1); }); }
          else if (e.key === 'Enter') {
            var d = all[focusIdx];
            if (!d) return;
            e.preventDefault();
            setOpenKey(function (cur) { return cur === d.key ? '' : d.key; });
          } else if (e.key === 'e') {
            var cur = all[focusIdx];
            if (cur) { e.preventDefault(); primary(cur); }
          } else if (e.key === 'x') {
            var x = all[focusIdx];
            if (x && x.actionId && (x.kind === 'review' || x.kind === 'review-empty' || x.kind === 'running')) { e.preventDefault(); dismiss(x); }
          } else if (e.key === 'Escape') {
            setOpenKey(''); setConfirmKey('');
          }
        };
        window.addEventListener('keydown', onKey);
        return function () { window.removeEventListener('keydown', onKey); };
      }, [all, focusIdx, busy, confirmKey, edits]);
      var kindMeta = {
        review: ['待确认', DC.warn],
        'review-empty': ['待重跑', DC.dimmer],
        running: ['处理中', DC.accent],
        overdue: ['逾期', DC.error],
        'due-today': ['今日到期', DC.warn],
        'due-soon': ['即将到期', DC.dim],
      };
      var renderRow = function (d, idx) {
        var meta = kindMeta[d.kind] || ['待办', DC.dim];
        var focused = idx === focusIdx;
        var expanded = openKey === d.key && d.kind === 'review';
        var confirming = confirmKey === d.key;
        return h('div', { key: d.key, className: 'aiw-dec-row', role: 'listitem',
          style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '10px 14px 10px 17px', borderTop: '1px solid ' + DC.rowLine, position: 'relative', '--c': meta[1], outline: focused ? '2px solid ' + colorMix(DC.accent, 60) : 'none', outlineOffset: -2 } },
          h('button', { type: 'button', onClick: function () { setFocusIdx(idx); setOpenKey(expanded ? '' : d.key); },
            style: { display: 'flex', alignItems: 'flex-start', gap: 8, width: '100%', textAlign: 'left', background: 'transparent', border: 0, padding: 0, cursor: 'pointer', color: DC.text, fontFamily: 'inherit' } },
            h(Pill, { text: meta[0], color: meta[1], size: 10 }),
            h('span', { style: { flex: 1, minWidth: 0, fontSize: 12.6, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, d.todo.text || '（无标题）'),
            d.todo.priority ? h(Pill, { text: d.todo.priority, color: d.todo.priority === 'P0' ? DC.error : DC.warn, size: 10 }) : null),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 10.5, color: DC.dimmer } },
            d.source && d.source.chatName ? h('span', null, d.source.chatName) : null,
            d.source && d.source.senderName ? h('span', null, '· ' + d.source.senderName) : null,
            d.ageMs ? h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, '· ' + clockOf(Date.now() - d.ageMs)) : null,
            d.todo.due ? h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, '· 截止 ' + d.todo.due) : null),
          expanded
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                h('textarea', { 'aria-label': '答复正文（可编辑后发回飞书）', value: edits[d.key] !== undefined ? edits[d.key] : (d.action && d.action.answer) || '', onChange: function (e) { setEdits(function (prev) { var next = Object.assign({}, prev); next[d.key] = e.target.value; return next; }); },
                  rows: 6, style: { width: '100%', boxSizing: 'border-box', fontSize: 12.2, color: DC.text, background: DC.card2, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: 8, padding: '8px 10px', resize: 'vertical', lineHeight: 1.7, fontFamily: 'inherit' } }),
                d.action && d.action.report && d.action.report.questions && d.action.report.questions.length
                  ? h('div', { style: { fontSize: 11, color: DC.warn } }, '待确认：' + d.action.report.questions.map(function (q) { return q.question; }).join('；'))
                  : null,
                h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                  h(GhostButton, { active: true, disabled: !!busy, onClick: function () { sendBack(d); } },
                    confirming ? '确认发送到「' + ((d.source && d.source.chatName) || '原会话') + '」？' : (busy === d.key ? '发送中…' : '发回飞书')),
                  confirming ? h(GhostButton, { onClick: function () { setConfirmKey(''); } }, '取消') : null,
                  h(GhostButton, { disabled: !!busy, onClick: function () { reopen(d); } }, '重新处理'),
                  h(GhostButton, { disabled: !!busy, onClick: function () { dismiss(d); } }, '忽略')))
            : h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                d.kind === 'review'
                  ? h(GhostButton, { active: true, onClick: function () { setFocusIdx(idx); setOpenKey(d.key); } }, '查看答复')
                  : null,
                d.kind === 'review-empty'
                  ? h(GhostButton, { active: true, disabled: !!busy, onClick: function () { reopen(d); } }, '重新处理')
                  : null,
                d.kind === 'running'
                  ? h(GhostButton, { active: true, disabled: !!busy, onClick: function () { primary(d); } }, d.action && d.action.sessionId ? '打开会话' : '等待中…')
                  : null,
                (d.kind === 'overdue' || d.kind === 'due-today' || d.kind === 'due-soon')
                  ? [
                      h(GhostButton, { key: 'go', active: true, disabled: !!busy, onClick: function () { startLoop(d); } }, '开始处理'),
                      h(GhostButton, { key: 'done', disabled: !!busy, onClick: function () { markDone(d); } }, '标记完成'),
                    ]
                  : null,
                (d.kind === 'review' || d.kind === 'review-empty') ? h(GhostButton, { disabled: !!busy, onClick: function () { dismiss(d); } }, '忽略') : null),
        );
      };
      return h('div', { className: 'aiw-card', role: 'list', 'aria-label': '今天待你决定', style: { flex: '1 1 auto', border: DC.edgeW + 'px solid ' + DC.cardEdge, background: DC.card, borderRadius: DC.radius, boxShadow: DC.shadow, display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '12px 14px', borderBottom: '1px solid ' + DC.rowLine, flex: '0 0 auto' } },
          h('span', { style: { fontSize: 13.5, fontWeight: 650, flex: 1 } }, '今天待你决定'),
          h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, decisions.length ? decisions.length + ' 条' : '')),
        err ? h('div', { role: 'alert', style: { margin: '8px 14px 0', padding: '6px 10px', borderRadius: 8, fontSize: 11.5, color: DC.error, background: colorMix(DC.error, 8), border: '1px solid ' + colorMix(DC.error, 30) } }, err) : null,
        h('div', { className: 'aiw-stagger', role: 'list', style: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column' } },
          decisions.length
            ? decisions.map(function (d, i) { return renderRow(d, i); })
            : h('div', { style: { padding: '18px 14px', fontSize: 12, color: DC.dimmer } }, '今天没有待你决定的事'),
          stale.length
            ? h('button', { type: 'button', onClick: function () { setShowStale(function (v) { return !v; }); }, style: { border: 0, borderTop: '1px solid ' + DC.rowLine, background: 'transparent', color: DC.dimmer, fontSize: 11, padding: '8px 14px', textAlign: 'left', cursor: 'pointer' } }, showStale ? '收起陈旧项' : '陈旧项 ' + stale.length + ' 条（已停滞，点开处理）')
            : null,
          showStale ? stale.map(function (d, i) { return renderRow(d, decisions.length + i); }) : null,
        ));
    }

    /** 候选区：未到期的未完成待办，点一条跳到待办详情。 */
    function CandidateList(props) {
      return h('div', { className: 'aiw-card', style: { flex: '1 1 auto', border: DC.edgeW + 'px solid ' + DC.cardEdge, background: DC.card, borderRadius: DC.radius, boxShadow: DC.shadow, display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '12px 14px', borderBottom: '1px solid ' + DC.rowLine, flex: '0 0 auto' } },
          h('span', { style: { fontSize: 13.5, fontWeight: 650, flex: 1 } }, '候选'),
          props.candidates.length ? h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, props.candidates.length + ' 条待办') : null),
        h('div', { className: 'aiw-stagger', style: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column' } },
          props.candidates.length
            ? props.candidates.map(function (c) {
                return h('button', { key: c.todoId, type: 'button', onClick: function () { props.openTodo(c.todoId); },
                  style: { display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', background: 'transparent', border: 0, borderTop: '1px solid ' + DC.rowLine, padding: '8px 14px', cursor: 'pointer', color: DC.text, fontFamily: 'inherit', fontSize: 12.2 } },
                  h(Pill, { text: c.step === 'notified' ? '已通知' : (c.cat ? categoryLabel(c.cat) : '待办'), color: c.step === 'notified' ? DC.accent : catColor(c.cat || 'other'), size: 10 }),
                  h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, c.text || '（无标题）'),
                  c.due ? h('span', { style: { fontSize: 10.5, color: DC.dimmer, flex: '0 0 auto', fontVariantNumeric: 'tabular-nums' } }, c.due.slice(5)) : null);
              })
            : h('div', { style: { padding: '18px 14px', display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start' } },
                h('span', { style: { fontSize: 12, color: DC.dimmer } }, '没有候着的待办了'),
                props.onGoTab ? h(GhostButton, { onClick: function () { props.onGoTab('todos'); } }, '去看全部待办') : null)));
    }

    /** 首次配置引导：未完成的配置项逐条给入口。 */
    function OnboardingCard(props) {
      var routeOf = function (action) {
        if (action === 'classes') return { kind: 'util', id: 'classes' };
        return { kind: 'util', id: 'admin' };
      };
      return h('div', { className: 'aiw-card', style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '12px 14px', border: DC.edgeW + 'px solid ' + DC.cardEdge, background: DC.card, borderRadius: DC.radius, boxShadow: DC.shadow, flex: '0 0 auto' } },
        h('div', { style: { fontSize: 12.5, fontWeight: 650 } }, '先把工作台配齐（还差 ' + props.items.filter(function (i) { return !i.done; }).length + ' 项）'),
        props.items.map(function (it) {
          return h('div', { key: it.key, style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: it.done ? DC.dimmer : DC.text } },
            h('span', { 'aria-hidden': true, style: { color: it.done ? DC.ok : DC.dimmer } }, it.done ? '✓' : '○'),
            h('span', { style: { flex: 1, textDecoration: it.done ? 'line-through' : 'none' } }, it.label),
            !it.done && props.go ? h(GhostButton, { onClick: function () { props.go(routeOf(it.action).kind, routeOf(it.action).id); } }, '去配置') : null);
        }));
    }
```

注意：`OnboardingCard` 里 `props.go` 需在 WorkbenchHome 调用处传入 `go: function (kind, id) { navigate({ kind: kind, id: id }); }`。`routeOf` 对 `settings` 项也去 `util/admin`（全局设置页含采集配置）即可。

- [ ] **Step 3: WorkbenchHome 调用处补 props**

`client.js:13017` 的 `BusinessHome` 调用改为：

```js
          content = h(BusinessHome, { key: 'home:' + mod.id, moduleId: mod.id, moduleName: mod.name || mod.id, openTodo: goTodo, openMessage: function (id) { goFeishu({ messageId: id }); }, openExperience: goExperience, openItem: function (id) { setItemInit(id); navigate({ kind: 'util', id: 'points' }, null, { keepInit: true }); },
            onTile: function (key) {
              if (key === 'today') { setTodoInit(null); navigate({ kind: 'line', id: mod.id }, 'todos'); }
              else navigate({ kind: 'line', id: mod.id }, 'todos');
            },
            onGoTab: function (tab) { navigate({ kind: 'line', id: mod.id }, tab); },
            openSession: openSession,
            notify: notify,
            reloadShared: reloadShared,
            go: function (kind, id) { navigate({ kind: kind, id: id }); },
          });
```

并在 `exports.__internal` 增加 `DecisionQueue: DecisionQueue`（测试冒烟）。

- [ ] **Step 4: 语法校验 + 冒烟**

Run: `node -e "new Function(require('fs').readFileSync('client.js','utf8'))"`（应无语法错误）
Run: `node --test`
Expected: 全部 PASS（`pending-guard` 的 WorkbenchHome 渲染桩不触碰新组件，因为首页是业务线子页）

- [ ] **Step 5: 提交**

```bash
git add client.js
git commit -m "feat: decision-queue home with in-place review/edit/send, candidates, onboarding"
```

---

## 阶段 C · 待办详情内闭环验收 + 经验质量 + 日志/死代码

### Task C1: 待办详情 AI tab 加「发送答复 / 丢弃 / 重新处理」按钮

**Files:**
- Modify: `client.js:7528-7562`（`aiBody` 的 action 按钮区）

- [ ] **Step 1: 在 `aiBody` 的 action 按钮行追加按钮**

在 `aiBody` 内 `!== null` 结束的 `action ? h('div', ...)` 按钮行（`client.js:7549` 起）中，把「生成回复草稿」按钮后追加（同一个数组）：

```js
                    action.state === 'review'
                      ? h(GhostButton, {
                          active: true,
                          disabled: loopBusy === 'send:' + item.id,
                          title: '与飞书卡片「已处理 / 使用AI回答」同语义：把答复发回原会话，待办标完成',
                          onClick: function () {
                            if (loopBusy) return;
                            if (!window.confirm('确认把这条答复发回原会话？')) return;
                            setLoopBusy('send:' + item.id);
                            api('/loop/send' + businessQuery(props.moduleFilter), { actionId: action.id })
                              .then(function (result) {
                                setLoopBusy('');
                                if (!result || result.ok === false) { if (props.notify) props.notify((result && result.error) || '发送失败'); return; }
                                if (props.notify) props.notify('已发回原会话');
                                loopData.reloadLoop();
                                if (props.reloadShared) props.reloadShared('loop');
                                if (props.reload) props.reload();
                              })
                              .catch(function (error) { setLoopBusy(''); if (props.notify) props.notify(String((error && error.message) || error)); });
                          },
                        }, loopBusy === 'send:' + item.id ? '发送中…' : '发送答复')
                      : null,
```

- [ ] **Step 2: 语法校验 + 测试**

Run: `node -e "new Function(require('fs').readFileSync('client.js','utf8'))"` 与 `node --test`
Expected: 无语法错误、测试通过

- [ ] **Step 3: 提交**

```bash
git add client.js
git commit -m "feat: accept AI answer from todo detail via /loop/send"
```

---

### Task C2: 经验库质量（去系统注入 + 浏览不计召回 + 清理脏数据）

**Files:**
- Modify: `lib/experience.js`（`addBridgeExperience` 前置清洗、`relatedExperiences`/`searchExperiences` 增加 `record` 开关、新增 `cleanupJunkExperiences`）；`lib/api.js:1092`（`/experience/related` 传 `record: false`）、启动块调用 cleanup；`lib/triage.js:365`（保持记录召回）
- Test: `tests/experience-hygiene.test.mjs`（新建）

- [ ] **Step 1: 写失败测试**

```js
// tests/experience-hygiene.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-exphyg-'));
process.env.USERPROFILE = process.env.HOME = home;
const root = path.join(home, '.dsh', 'ai-workbench');
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(path.join(root, 'experience-config.json'), JSON.stringify({ root: path.join(home, 'knowledge') }));
const { experienceStore } = await import('../lib/experience.js');

test('addBridgeExperience 剥掉系统注入前缀；纯系统内容不落盘', () => {
  const a = experienceStore.addBridgeExperience({ sessionId: 's1', question: '<system-reminder>internal stuff</system-reminder>\n招聘负责人是谁', answer: '是张三，负责招聘需求审批。这是一个足够长的回答用于通过最小长度限制。' });
  assert.equal(a.ok, true);
  assert.ok(!String(a.experience?.title || '').includes('system-reminder'));
  const b = experienceStore.addBridgeExperience({ sessionId: 's2', question: 'MNEMON RUNTIME MEMORY SNAPSHOT', answer: '这是一段足够长的系统快照回答文本用于测试过滤逻辑，应该被拒绝落盘。' });
  assert.equal(b.ok, false);
});

test('relatedExperiences(record:false) 不增加 recall_count', () => {
  const exp = experienceStore.addExperience({ module: 'qhr', category: 'bug', title: '入职流程审批节点报错', solution: '检查 hr-plugin 接口返回的错误码并重试' });
  assert.equal(exp.ok, true);
  const id = exp.experience?.id || exp.id;
  const before = experienceStore.listExperiences({ module: 'qhr' }).rows.find((r) => r.id === id).recall_count;
  experienceStore.relatedExperiences({ text: '入职流程审批节点报错', module: 'qhr', limit: 3, record: false });
  const mid = experienceStore.listExperiences({ module: 'qhr' }).rows.find((r) => r.id === id).recall_count;
  assert.equal(mid, before, '浏览不应计召回');
  experienceStore.relatedExperiences({ text: '入职流程审批节点报错', module: 'qhr', limit: 3 });
  const after = experienceStore.listExperiences({ module: 'qhr' }).rows.find((r) => r.id === id).recall_count;
  assert.equal(after, before + 1, '默认仍计召回');
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/experience-hygiene.test.mjs`
Expected: FAIL（标题含 `system-reminder`；`recall_count` 在浏览后增长）

- [ ] **Step 3: 实现**

(a) `lib/experience.js` 顶部（`addBridgeExperience` 前）新增纯函数并导出：

```js
const JUNK_QUESTION_RE = /^(mnemon runtime memory snapshot|time sampled while preparing|\s*<system-reminder>|\[model changed:)/i;
const SYSTEM_TAG_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;
/** 剥掉系统注入片段（CLI 注入的 reminder / 记忆快照 / 模型切换提示），清完为空或仍是纯垃圾返回 ''。 */
export function sanitizeExperienceQuestion(raw) {
  let text = String(raw || '').replace(SYSTEM_TAG_RE, ' ');
  text = text.split(/\r?\n/).filter((line) => !JUNK_QUESTION_RE.test(line.trim()) && !/^\[model changed:/i.test(line.trim())).join('\n').trim();
  if (!text || JUNK_QUESTION_RE.test(text) || text.length < 2) return '';
  return text;
}
```

在 `addBridgeExperience` 里把 `const question = String(input.question || '').trim();` 之后加：

```js
      const cleaned = sanitizeExperienceQuestion(question);
      if (!cleaned) return { ok: false, error: '系统注入内容不记经验' };
```

并把后续所有用 `question` 作为标题/症状的位置改用 `cleaned`（`const question` 改成 `const question = cleaned;` 即可：直接在原始赋值后重赋值，注意 `const` 改成 `let` 或新变量名）。最稳妥写法：

```js
      const rawQuestion = String(input.question || '').trim();
      const question = sanitizeExperienceQuestion(rawQuestion);
      const answer = String(input.answer || '').trim();
      if (!question || !answer) return { ok: false, error: '缺少提问或回答' };
```

(b) `relatedExperiences`（`lib/experience.js:1090`）末尾：

```js
    if (hits.length) {
      if (input.record !== false) recordRecall(hits.map((row) => row.id));
      return hits;
    }
```

`lib/api.js:1092` `/experience/related` 路由改为：

```js
          rows: relatedExperiences({ text, module: moduleId, strictModule: !!businessModule, category: param('category'), limit: param('limit') || 3, excludeId: id || '', record: false }),
```

(c) 在 `createExperienceStore` 的返回对象里新增（放在 `deleteExperience` 附近）：

```js
  /** 一次性清理系统注入脏经验（标题命中系统前缀）；幂等，返回删除条数。 */
  function cleanupJunkExperiences() {
    const handle = db();
    if (!handle) return { ok: true, removed: 0 };
    let removed = 0;
    try {
      const rows = handle.prepare('SELECT id, title FROM experiences').all();
      for (const row of rows) {
        if (!JUNK_QUESTION_RE.test(String(row.title || '').trim())) continue;
        try { deleteExperience(row.id); removed += 1; } catch { /* 单条失败继续 */ }
      }
    } catch { /* 索引不可用 */ }
    return { ok: true, removed };
  }
```

加入 return 对象并导出 `export const cleanupJunkExperiences = () => experienceStore.cleanupJunkExperiences();`。`lib/api.js` 启动块（`reindexAll()` 的 setTimeout 之后）加：

```js
  try {
    cleanupJunkExperiences(); // 清掉系统注入的脏经验（幂等）
  } catch {
    /* 清理失败不影响启动 */
  }
```

并在 api.js 的 experience import 列表加 `cleanupJunkExperiences`。

- [ ] **Step 4: 运行通过**

Run: `node --test`
Expected: 全部 PASS

- [ ] **Step 5: 提交**

```bash
git add lib/experience.js lib/api.js tests/experience-hygiene.test.mjs
git commit -m "fix: sanitize experience questions, stop counting UI browse as recall, clean junk rows"
```

---

### Task C3: 客户端错误日志过滤 + useSessionFeed 渲染期副作用修复

**Files:**
- Modify: `client.js:13440-13470`（console.error 劫持）、`client.js:8107-8145`（useSessionFeed）、`exports.__internal`
- Test: `tests/pending-guard.test.mjs` 追加断言

- [ ] **Step 1: 写失败测试**（追加到 `tests/pending-guard.test.mjs` 末尾；文件已有 `loadClient` 助手）

```js
test('shouldReportClientError：只转发本插件堆栈，宿主 Session reference 噪音过滤', () => {
  const client = loadClient();
  const should = client.exp.__internal.shouldReportClientError;
  assert.equal(should('render error', 'Error: x\n    at Foo (dsh-ai-workbench/client.js:1:1)'), true);
  assert.equal(should('Session reference "session-x" is released', 'Error: Session reference "session-x" is released\n    at ClientSessionReference.release (dsh-app://app/plugins/??other/client.js:95440:69613)'), false);
  assert.equal(should('uiConversation.binding: unknown session "session-x"', ''), false);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/pending-guard.test.mjs`
Expected: FAIL（`shouldReportClientError` undefined）

- [ ] **Step 3: 实现**

在 `client.js` 的 `reportClientError` 函数上方新增：

```js
    // 宿主 console.error 噪音（会话引用释放 / 外壳 binding 报错）不进 client-errors.log，避免淹没本插件真实报错
    var CLIENT_ERROR_NOISE = /Session reference .*is released|uiConversation\.binding: unknown session|dynamicCordisRunner\/syncInspectManifest failed/;
    function shouldReportClientError(message, stack) {
      var text = String(message || '');
      if (CLIENT_ERROR_NOISE.test(text)) return false;
      if (String(stack || '').indexOf('dsh-ai-workbench') >= 0) return true;
      return false;
    }
```

把 `console.error` 劫持中的 `reportClientError(err, 'console');` 改为：

```js
            if (!shouldReportClientError(err.message || text, err.stack || '')) return;
            reportClientError(err, 'console');
```

`exports.__internal` 增加 `shouldReportClientError: shouldReportClientError`。

`useSessionFeed` 改为渲染期不调 `sessions.binding`（改为 effect 内解析 + state 保存）：

```js
    /** 对话事件源：用外壳 uiConversation 绑定拿对话快照；绑定解析放到 effect（不阻塞渲染、避免渲染期抛错）。 */
    function useSessionFeed(sessionId) {
      var [feed, setFeed] = useState({ source: SILENT, status: 'empty' });
      useEffect(function () {
        var resolved = { source: SILENT, status: 'empty' };
        try {
          var sessions = RUNTIME && RUNTIME.sessions;
          var uiConversation = RUNTIME && RUNTIME.uiConversation;
          if (sessionId && sessions && typeof sessions.binding === 'function' && uiConversation && typeof uiConversation.binding === 'function') {
            var binding = sessions.binding(sessionId);
            var conversation = binding ? uiConversation.binding(binding) : null;
            var snapshot = conversation && conversation.snapshot;
            if (snapshot && typeof snapshot.subscribe === 'function' && typeof snapshot.getSnapshot === 'function') {
              var cached;
              resolved = {
                source: {
                  subscribe: function (listener) {
                    return snapshot.subscribe(function () { cached = undefined; listener(); });
                  },
                  getSnapshot: function () {
                    if (cached === undefined) cached = snapshot.getSnapshot();
                    return cached;
                  },
                },
                status: 'ok',
              };
            }
          }
        } catch (error) {
          resolved = { source: SILENT, status: 'empty' };
        }
        setFeed(resolved);
      }, [sessionId]);
      return feed;
    }
```

- [ ] **Step 4: 运行通过**

Run: `node --test`
Expected: 全部 PASS

- [ ] **Step 5: 提交**

```bash
git add client.js tests/pending-guard.test.mjs
git commit -m "fix: filter host console noise from client error log; resolve session feed in effect"
```

---

### Task C4: 删死代码 DashboardView/ModuleTile + 修密度按钮 + 主题/反馈细节

**Files:**
- Modify: `client.js`：删除 `:1743-1910`（DASH_LOOP_STATES、StatTile、ModuleTile，保留 `moduleIdOfItem`）与 `:1911-2493`（DashboardView）；删除 `exports.__internal.DashboardView`；`:13265-13270` 密度按钮；`:13262`「深空」字面量
- Test: `tests/pending-guard.test.mjs`（Project 无引用检查）

- [ ] **Step 1: 先跑引用检查确认删除范围**

Run: `grep -n "DashboardView\|ModuleTile\|DASH_LOOP_STATES" client.js`
Expected: 仅定义处 + `__internal` 导出处（`moduleIdOfItem` 在 1885-1910，必须保留它的定义，只删到 1884）

- [ ] **Step 2: 删除**

用编辑工具删除 `client.js` 中 `// ========================================================== 概览大屏（全部）`（`1743`）到 `function moduleIdOfItem` 定义之前（即 `DASH_LOOP_STATES` + `StatTile(1753)` + `ModuleTile(1803)`），保留 `moduleIdOfItem`；再删除 `function DashboardView(props) { ... }`（`1911` 起到 `FeishuToggle` 定义前的空白结束处，即 `2494` 前）。删 `exports.__internal` 里的 `DashboardView: DashboardView,`。

- [ ] **Step 3: 修密度按钮和「深空」字面量**

`client.js:13262-13270` 替换为：

```js
              h(GhostButton, {
                onClick: function () {
                  try { localStorage.setItem('aiw.dense', isDense() ? '0' : '1'); } catch (e) {}
                  setDenseTick(function (n) { return n + 1; }); // 触发重渲染以应用新密度
                },
                title: '切换列表密度（紧凑 / 舒适）',
              }, isDense() ? '紧凑' : '舒适'),
```

在 `WorkbenchHome` 顶部 state 区加 `var [denseTick, setDenseTick] = useState(0);`；删除固定的 `'深空'` span（`client.js:13262`）。

- [ ] **Step 4: 语法校验 + 测试**

Run: `node -e "new Function(require('fs').readFileSync('client.js','utf8'))"` 与 `node --test`
Expected: 通过、无引用报错

- [ ] **Step 5: 提交**

```bash
git add client.js
git commit -m "chore: remove dead DashboardView/ModuleTile, fix density toggle, drop static theme label"
```

---

## 阶段 D · 主题令牌化 + 设计系统 + 无障碍

### Task D1: DC 改读宿主主题变量（支持浅/深）

**Files:**
- Modify: `client.js:1103-1126`（DC）、`:1128-1154`（注入 CSS 中的硬编码色）
- 这是面最大的一步；改完逐屏目检（浅色 + 深色）

- [ ] **Step 1: 替换 DC 对象**

把 `client.js:1103` 起到 `var DC = { ... };` 整块替换为：

```js
    // 主题：全部走宿主设计令牌 --dsw-alias-*（浅/深色主题自动跟随），不再写死深空十六进制。
    var MONO_FONT = 'ui-monospace, SFMono-Regular, Consolas, monospace';
    var DC = {
      ok: 'var(--dsw-alias-state-success-primary, #22a06b)',
      error: 'var(--dsw-alias-state-error-primary, #d64545)',
      running: 'var(--dsw-alias-state-business-primary, #2f7dd1)',
      warn: 'var(--dsw-alias-state-warn-primary, #c98a12)',
      text: 'var(--dsw-alias-label-primary, #1f2329)',
      dim: 'var(--dsw-alias-label-secondary, #4e5969)',
      dimmer: 'var(--dsw-alias-label-tertiary, #6b7488)',
      border: 'var(--dsw-alias-border-l2, rgba(127,127,127,0.22))',
      soft: 'var(--dsw-alias-border-l1, rgba(127,127,127,0.14))',
      edge: 'var(--dsw-alias-border-l3, rgba(127,127,127,0.34))',
      card: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.05))',
      card2: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.08))',
      mono: 'var(--dsw-alias-markdown-code-block, rgba(127,127,127,0.10))',
      link: 'var(--dsw-alias-link, #2f7dd1)',
      hover: 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.10))',
      accent: 'var(--dsw-alias-state-business-primary, #2f7dd1)',
      accentSoft: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #2f7dd1) 12%, transparent)',
      aiBg: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #2f7dd1) 10%, transparent)',
      page: 'var(--dsw-alias-bg-base, transparent)',
      pageImage: 'none',
      cardEdge: 'var(--dsw-alias-border-l1, rgba(127,127,127,0.14))',
      edgeW: 1,
      radius: 12, radiusSm: 8,
      shadow: 'none',
      glow: 'none',
      glass: 'none',
      grad: 'linear-gradient(90deg, var(--dsw-alias-state-business-primary, #2f7dd1), color-mix(in srgb, var(--dsw-alias-state-business-primary, #2f7dd1) 65%, #000))',
      monoFont: MONO_FONT,
      topbarBg: 'var(--dsw-alias-bg-base, transparent)',
      topbarBlur: 'none',
      digitFont: MONO_FONT, digitWeight: 700, digitGlow: 'none',
      displayFont: 'inherit',
      pillMode: 'soft', navMode: 'underline',
      topbarText: null, topbarActive: null, btnBorder: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.22))', btnText: null,
      searchRadius: 999, ink: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.16))', onInk: 'var(--dsw-alias-label-primary, #1f2329)', hi: 'var(--dsw-alias-state-business-primary, #2f7dd1)',
      rowLine: 'var(--dsw-alias-border-l1, rgba(127,127,127,0.14))',
      inkBg: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.08))',
      catBug: 'var(--dsw-alias-state-error-primary, #d64545)',
      catAsk: 'var(--dsw-alias-state-warn-primary, #c98a12)',
      catNeed: 'var(--dsw-alias-state-business-primary, #2f7dd1)',
      catNotice: 'var(--dsw-alias-state-success-primary, #22a06b)',
    };
```

并在 `ensureDeepspaceStyles()` 里删除/暂停辉光光条（`aiw-tile::before`、`aiw-tile:hover` 的 rgba(159,198,255) 光晕、`aiw-ai::after` 扫光、`aiw-row::before` 的 box-shadow），保留 `aiw-stagger` 进场与 `prefers-reduced-motion`。替换后 CSS 字符串为：

```js
        '@keyframes aiwPulse{0%,100%{opacity:1}50%{opacity:.55}}' +
        '@keyframes aiwRowIn{from{opacity:0;transform:translateX(-8px)}to{opacity:1;transform:none}}' +
        '@keyframes aiwSecIn{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}' +
        '.aiw-live{animation:aiwPulse 2s ease-in-out infinite}' +
        '.aiw-stagger>*{animation:aiwRowIn .38s ease backwards}' +
        '.aiw-stagger>*:nth-child(1){animation-delay:0ms}.aiw-stagger>*:nth-child(2){animation-delay:45ms}.aiw-stagger>*:nth-child(3){animation-delay:90ms}.aiw-stagger>*:nth-child(4){animation-delay:135ms}.aiw-stagger>*:nth-child(5){animation-delay:180ms}.aiw-stagger>*:nth-child(6){animation-delay:225ms}.aiw-stagger>*:nth-child(7){animation-delay:270ms}.aiw-stagger>*:nth-child(8){animation-delay:315ms}.aiw-stagger>*:nth-child(9){animation-delay:360ms}.aiw-stagger>*:nth-child(10){animation-delay:405ms}.aiw-stagger>*:nth-child(11){animation-delay:450ms}.aiw-stagger>*:nth-child(12){animation-delay:495ms}' +
        '.aiw-row{position:relative;transition:background .15s}' +
        '.aiw-row::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;border-radius:2px;background:var(--c,transparent);opacity:.55;transition:opacity .15s}' +
        '.aiw-row:hover::before{opacity:1}' +
        '.aiw-dec-row::before{content:"";position:absolute;left:6px;top:8px;bottom:8px;width:3px;border-radius:2px;background:var(--c,transparent);opacity:.55}' +
        '.aiw-tile{position:relative;overflow:hidden;transition:border-color .18s}' +
        '.aiw-tile:hover{border-color:var(--dsw-alias-border-l3, rgba(127,127,127,0.34))}' +
        '.aiw-card{transition:border-color .18s}' +
        '.aiw-card:hover{border-color:var(--dsw-alias-border-l2, rgba(127,127,127,0.22))}' +
        '.aiw-sec{animation:aiwSecIn .4s ease backwards}' +
        '.aiw-dec-row{transition:background .15s}' +
        '.aiw-dec-row:hover{background:var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.08))}' +
        '@media (prefers-reduced-motion: reduce){.aiw-live,.aiw-stagger>*,.aiw-sec{animation:none}.aiw-tile,.aiw-card,.aiw-row,.aiw-dec-row{transition:none}}';
```

- [ ] **Step 2: 语法校验 + 测试**

Run: `node -e "new Function(require('fs').readFileSync('client.js','utf8'))"` 与 `node --test`
Expected: 通过

- [ ] **Step 3: 目检**

刷新页面，检查浅色/深色：文字对比度、卡片边界、搜索框、导航激活态、经验库/待办/消息三页。

- [ ] **Step 4: 提交**

```bash
git add client.js
git commit -m "feat: theme tokens follow host light/dark via --dsw-alias-*"
```

---

### Task D2: 可访问性与键盘（焦点环、按钮语义、弹层 Esc/焦点陷阱、命令面板方向键、aria-live）

**Files:**
- Modify: `client.js`（注入 CSS 加焦点环与滚动条；`HelpOverlay`、`SaveExperienceDialog`、`NotificationBell` 加 Esc/外点关闭；`CommandPalette` 加 up/down/active 高亮；`TextInput` 去掉裸 `outline:none`；`TodoLine` 加 `role="button"` + `tabIndex` + Enter 触发；toast 加 `aria-live`）

- [ ] **Step 1: 注入 CSS 增加焦点环 + 滚动条（`ensureDeepspaceStyles` 字符串内追加）**

```js
        '.aiw-root :focus-visible{outline:2px solid var(--dsw-alias-state-business-primary, #2f7dd1);outline-offset:2px;border-radius:6px}' +
        '.aiw-root ::-webkit-scrollbar{width:8px;height:8px}' +
        '.aiw-root ::-webkit-scrollbar-thumb{background:var(--dsw-alias-border-l3, rgba(127,127,127,0.34));border-radius:4px}' +
        '.aiw-root ::-webkit-scrollbar-track{background:transparent}' +
```

并给 `WorkbenchHome` 根容器 `div`（`client.js:13121` 附近）加 `className: 'aiw-root'`。

- [ ] **Step 2: 弹层 Esc 与点击外关闭**

(a) `HelpOverlay`（`:6013`）加 effect：

```js
      useEffect(function () {
        if (!props.open) return undefined;
        var onKey = function (e) { if (e.key === 'Escape') props.onClose(); };
        window.addEventListener('keydown', onKey, true);
        return function () { window.removeEventListener('keydown', onKey, true); };
      }, [props.open]);
```

放在 `if (!props.open) return null;` 之前（React hook 规则：所有 hook 必须在条件返回之前）。

(b) `SaveExperienceDialog`（`:6144`）：现有根 overlay 是 `onClick: props.close`；加同款 effect（`key: Escape → props.close`）放在 return 前（组件是函数组件，需要在顶层无条件调用）。component 内部已有 state，加在 `var submit = ...` 之后即可。

(c) `NotificationBell`（`:6036`）：组件根为 `div relative`；加 `onBlur` 太复杂，改为在 `open` 时挂 document 点击监听：

```js
      var rootRef = useRef(null);
      useEffect(function () {
        if (!open) return undefined;
        var onDoc = function (e) {
          if (rootRef.current && rootRef.current.contains && rootRef.current.contains(e.target)) return;
          setOpen(false);
        };
        document.addEventListener('mousedown', onDoc);
        return function () { document.removeEventListener('mousedown', onDoc); };
      }, [open]);
```

根 div 加 `ref: rootRef`；下拉面板 `aria-haspopup="true" aria-expanded={open}` 加在铃铛按钮上。

- [ ] **Step 3: CommandPalette 方向键 + 选中高亮**

`CommandPalette`（`:6061`）：把 `var [q, setQ] = useState('');` 之后加 `var [activeIdx, setActiveIdx] = useState(0);`；`onKeyDown` 处理：

```js
            onKeyDown: function (e) {
              if (e.key === 'Escape') { props.onClose(); return; }
              if (e.key === 'ArrowDown') { e.preventDefault(); setActiveIdx(function (i) { return Math.min(Math.max(0, list.length - 1), i + 1); }); return; }
              if (e.key === 'ArrowUp') { e.preventDefault(); setActiveIdx(function (i) { return Math.max(0, i - 1); }); return; }
              var chosen = list[activeIdx] || list[0];
              if (e.key === 'Enter' && chosen) { e.preventDefault(); run(chosen); }
            },
```

并在 `onChange` 里 `setQ(e.target.value); setActiveIdx(0);`；渲染项时 `background: i === activeIdx ? DC.hover : 'transparent'`，鼠标 `onMouseEnter` 设 `setActiveIdx(i)`。注意 `activeIdx` 越界时列表渲染前 clamp：`var safeIdx = Math.min(activeIdx, Math.max(0, list.length - 1));` 渲染用 `safeIdx`。

- [ ] **Step 4: TextInput 焦点环 + TodoLine 语义**

`TextInput`（`:1422`）的 `outline: 'none'` 保留但加 `onFocus` 换边框？更简单：全局 `:focus-visible` 已兜底，无需改 TextInput 结构；但为了键盘焦点可见，给 `TextInput` 的 style 追加 `boxShadow: 'none'` 不动，接受 `:focus-visible` 兜底。

`TodoLine`（`:6436`）根 div：加 `role: 'button'`, `tabIndex: 0`, `'aria-current': props.selected ? 'true' : undefined`, and `onKeyDown: function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); if (props.onSelect) props.onSelect(); } }`。

- [ ] **Step 5: 全局 toast 与 WorkbenchHome toast 加 aria-live**

`client.js:13261` 的 `toast ? h('span', ...)` 加 `role: 'status', 'aria-live': 'polite'`。`InlineFeedback`（`:2701`）已带 `role: 'status'/'alert'` 无需改。

- [ ] **Step 6: 帮助浮层补键盘行**

`HelpOverlay` 的 `rows` 增加：`['j / k', '决策队列上下选择'], ['Enter', '展开 / 收起决策项'], ['e', '执行主操作（发回 / 开始处理）'], ['x', '忽略决策项']`。

- [ ] **Step 7: 语法校验 + 测试 + 提交**

Run: `node -e "new Function(require('fs').readFileSync('client.js','utf8'))"` 与 `node --test`
```bash
git add client.js
git commit -m "feat: a11y and keyboard pass — focus ring, scrollbar, modal esc, palette arrows, aria-live"
```

---

### Task D3: 设计系统收敛（字号/圆角/等宽数字）+ Toast 体系（queue/undo）+ 危险操作确认

**Files:**
- Modify: `client.js`

- [ ] **Step 1: 字号归一到 TYPE scale（只动「非整数档」）**

Run 批量替换（脚本化，改完 `node -e "new Function(...)"` + 目检）：

```bash
node -e "
const fs=require('fs');
let s=fs.readFileSync('client.js','utf8');
const map={'9.4':'9.5','9.6':'10','9.8':'10','10.2':'10.5','10.4':'10.5','10.6':'10.5','10.8':'11','11.4':'11.5','11.6':'11.5','11.8':'12','12.2':'12','12.4':'12.5','12.6':'12.5','13.6':'13.5'};
for(const [k,v] of Object.entries(map)){ s=s.split('fontSize: '+k).join('fontSize: '+v); }
fs.writeFileSync('client.js',s);
"
```

- [ ] **Step 2: 统一圆角档位**

```bash
node -e "
const fs=require('fs');
let s=fs.readFileSync('client.js','utf8');
const map={'borderRadius: 2':'borderRadius: 4','borderRadius: 3':'borderRadius: 4','borderRadius: 5':'borderRadius: 6','borderRadius: 7':'borderRadius: 8','borderRadius: 9':'borderRadius: 8','borderRadius: 10':'borderRadius: 8','borderRadius: 11':'borderRadius: 12','borderRadius: 99,':'borderRadius: 999,'};
for(const [k,v] of Object.entries(map)){ s=s.split(k).join(v); }
fs.writeFileSync('client.js',s);
"
```

- [ ] **Step 3: 等宽数字补齐**：给所有 `clockOf(` 渲染的 `span` 与 `dateText/dueLabel` 附近加上 `fontVariantNumeric: 'tabular-nums'`（至少 `clockOf(row.time)` 出现的列表项与统计数字 `StatTile` 已含）；执行：

```bash
grep -n "clockOf(" client.js | head
```
对每处已有样式对象补 `fontVariantNumeric: 'tabular-nums'`（如 `style: { fontSize: 10.5, color: DC.dimmer }` 变 `style: { fontSize: 10.5, color: DC.dimmer, fontVariantNumeric: 'tabular-nums' }`）。

- [ ] **Step 4: 危险操作确认**：`TodosView` 详情的「删除待办」按钮（`:7526`）改为二次确认模式：

```js
          h(GhostButton, { tone: 'danger', onClick: function () {
            if (confirmDelTodo) { remove(item); setSelTodo(''); setConfirmDelTodo(false); }
            else { setConfirmDelTodo(true); setTimeout(function () { setConfirmDelTodo(false); }, 3000); }
          }, title: '删除这条待办' }, confirmDelTodo ? '再点一次确认删除' : '删除待办'),
```

在 `TodosView` 顶部加 `var [confirmDelTodo, setConfirmDelTodo] = useState(false);`，并在 `selTodo` 变化时重置（放入现有 `useEffect(function () { setDetailTab('overview'); }, [selTodo])`：改成同时 `setConfirmDelTodo(false)`）。

- [ ] **Step 5: 语法校验 + 测试 + 提交**

```bash
node -e "new Function(require('fs').readFileSync('client.js','utf8'))" && node --test
git add client.js
git commit -m "style: normalize type scale and radii, tabular numerals, destructive delete confirm"
```

---

## 阶段 E · 性能（DB 层）

### Task E1: WAL checkpoint + syncStore 增量 upsert

**Files:**
- Modify: `lib/db.js:78-80`（open 内加 checkpoint + 定时）、`:131-152`（syncStore 增量）
- Test: `tests/experience.test.mjs` 同款需要 sqlite 的用例风格，新建 `tests/db-sync.test.mjs`

- [ ] **Step 1: 写失败测试**

```js
// tests/db-sync.test.mjs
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
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/db-sync.test.mjs`（Node ≥22 环境跑真断言；Node 20 会 skip，改在宿主同版本 Node 验证）
Expected: 当前实现下重复同步虽也能过计数，但删除后 FTS MATCH 用例会暴露全删全插正常——所以本测试先作为回归锁；实现增量后必须仍 PASS

- [ ] **Step 3: 实现**

(a) `lib/db.js` `open()` 中 `db.exec('PRAGMA journal_mode = WAL;');` 之后加：

```js
    db.exec('PRAGMA synchronous = NORMAL;');
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* 首次打开无 WAL */ }
    if (!openCheckpointTimer) {
      openCheckpointTimer = setInterval(() => {
        try { db?.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* noop */ }
      }, 10 * 60 * 1000);
      openCheckpointTimer.unref?.();
    }
```

在模块级 `let failed = false;` 附近加 `let openCheckpointTimer = null;`。

(b) 把 `syncStore` 改为增量：

```js
export function syncStore(store) {
  if (!open()) return { ok: false, skipped: true };
  try {
    const messages = (store && store.messages) || [];
    db.exec('BEGIN');
    const existing = new Set(db.prepare('SELECT id FROM messages').all().map((r) => r.id));
    const present = new Set();
    const up = db.prepare('INSERT INTO messages(id, chatId, chatName, time, senderName, text, doc) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET chatId=excluded.chatId, chatName=excluded.chatName, time=excluded.time, senderName=excluded.senderName, text=excluded.text, doc=excluded.doc');
    for (const m of messages) {
      const id = String(m.id || '');
      if (!id) continue;
      present.add(id);
      up.run(id, String(m.chatId || ''), String(m.chatName || ''), Number(m.time || 0), String(m.senderName || ''), String(m.text || ''), JSON.stringify(m));
    }
    const del = db.prepare('DELETE FROM messages WHERE id=?');
    const delFts = db.prepare('DELETE FROM messages_fts WHERE rowid = (SELECT rowid FROM messages WHERE id=?)');
    for (const id of existing) {
      if (present.has(id)) continue;
      delFts.run(id);
      del.run(id);
    }
    // FTS：只补没有索引行的消息（增量），再清理没有主表的悬挂索引行
    db.prepare('INSERT INTO messages_fts(rowid, id, text, senderName, chatName) SELECT m.rowid, m.id, m.text, m.senderName, m.chatName FROM messages m WHERE NOT EXISTS (SELECT 1 FROM messages_fts f WHERE f.rowid = m.rowid)').run();
    db.prepare('DELETE FROM messages_fts WHERE rowid NOT IN (SELECT rowid FROM messages)').run();
    const meta = Object.assign({}, store);
    delete meta.messages;
    setKv('storeMeta', meta);
    db.exec('COMMIT');
    return { ok: true, messages: messages.length };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* noop */ }
    return { ok: false, error: String((error && error.message) || error) };
  }
}
```

- [ ] **Step 4: 运行通过**

Run: `node --test`
Expected: 全部 PASS（注意：FTS MATCH 查询语法按测试里的写法）

- [ ] **Step 5: 提交**

```bash
git add lib/db.js tests/db-sync.test.mjs
git commit -m "perf: incremental SQLite sync and WAL checkpointing"
```

---

## 收尾验证（所有阶段完成后）

- [ ] `node --test` 全绿
- [ ] `node -e "new Function(require('fs').readFileSync('client.js','utf8'))"` 无语法错误
- [ ] 重启插件（plugin_manager: ai-workbench disable → enable，或宿主重载插件行）让 `lib/*.js` 生效，确认启动日志无异常、`backfillTodoSource`/`sweepLoop`/`cleanupJunkExperiences` 已执行
- [ ] 刷新页面走查：首页决策队列（review 展开→改→发回；due 项开始处理/完成；键盘 j/k/Enter/e/x；陈旧折叠）、待办详情 AI tab 发送答复、经验库无垃圾条目、浅色主题、错误日志不再刷 `Session reference`
- [ ] 检查磁盘：`workbench.db-wal` 启动后显著回落；`client-errors.log` 新条目仅本插件相关

## 与 spec 的对照（覆盖自查）

- [x] 决策首页 /workbench/decisions（A4、B1）
- [x] 工作台内验收：决策队列 + 待办详情 AI tab（B1、C1）
- [x] 重新处理路由 /loop/reopen（A4、B1）
- [x] 晨报规则拼接（A4、B1）
- [x] 键盘流与帮助浮层（B1、D2）
- [x] 数据正确性：全量源消息查找、回填、完成联动、loop 统计、僵尸清扫（A1–A3）
- [x] 经验库质量（C2）
- [x] 错误日志与 useSessionFeed（C3）
- [x] 死代码与密度按钮（C4）
- [x] 主题跟随、无障碍、设计系统、反馈/确认、性能（D1–D3、E1）
