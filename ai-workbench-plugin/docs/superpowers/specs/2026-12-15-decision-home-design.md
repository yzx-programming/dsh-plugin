# 决策工作台（Decision Home）· 设计

> 状态：待用户确认。目标：把工作台首页从「统计磁贴 + 两个列表」改成「今天待你决定」的决策队列，闭环在工作台内收尾，打开即知道下一步做什么。

## 一、问题与目标

现状首页（BusinessHome）的四个磁贴点哪个都只跳到待办列表；待办视图没有「待确认」筛选，闭环验收只能去飞书点卡片；`/loop/send` 服务端已实现但客户端从未调用，所以 `sent` 永远是 0，经验沉淀回路从未启动。数据侧还有 50/59 条未完成待办丢失业务线归属、129 条僵尸 `notified` 动作撑高「活跃」计数。

目标体验：**打开工作台，没有一次犹豫、没有一次空点、没有一个假数字。**

- 首页第一屏是一条排好序的「今天待你决定」队列，每条都能就地处理或一步到达处理处；
- 待确认的 AI 答复在工作台内看全文、可编辑、一键发回飞书（与卡片同语义），成功后自动沉淀经验；
- 顶部一句规则拼接的晨报（零 LLM 成本）；
- 队列里的任何数字点进去正好是那个数；
- 底层数据 bug 与僵尸状态一并修掉，否则队列内容不可信。

## 二、范围

**做（本轮）：**

1. 首页 `BusinessHome` 重写为「晨报 + 决策队列 + 候选区」。
2. 服务端新增 `GET /workbench/decisions?module=`：按优先级返回当前业务线的决策项与晨报数据，口径与列表/计数同源。
3. 前端新增 `DecisionQueue` 组件（`client.js` 内新函数，不改旧组件）；闭环验收动作在工作台内可用：改答复 → 发回飞书（`/loop/send`）、忽略（`/loop/dismiss`）、重新处理（新路由 `/loop/reopen`，内部复用 `reopenAction`）。
4. 数据正确性（阻塞项）：`commitTodo` 与 `triageEvent` 不再用只返回最近 400 条的 `feishuState().messages` 找源消息，改用全量 store；存量无来源待办按 `feishu-triage.json` 的 `byMessage.todo.title` 相似匹配回填 `module`/`biz`。
5. 僵尸闭环自愈：待办置 `done` 时同 `todoId` 的非终态 action 一并转 `dismissed`（`closedBy: 'todo-done'`）；`buildModuleStats` 的 `loop` 只统计对应待办仍未完成、且非 `notified` 的动作；`review`/`running` 超期的动作在决策接口里标注 `stale: true` 并由 UI 提供「忽略」。
6. 键盘流：决策队列支持 `j/k` 移动、`Enter` 展开、`e` 发回/完成、`x` 忽略、`Esc` 收起；`Cmd/Ctrl+K` 命令面板保留。

**不做（本轮）：**

- 不重写 13.5k 行 `client.js`，新页面用新组件，旧页面退役前不碰。
- 不改宿主外壳与 dsh-feishu 插件。
- 不做 LLM 生成晨报、不做服务端推送/定时任务、不做移动端。
- 不删除旧 `DashboardView` 等死代码（另开清理任务）。

## 三、服务端设计

### 3.1 新接口 `GET /ai-workbench/api/workbench/decisions?module=<id>&scope=business`

校验同 `/workbench/overview`：缺 `module` 或不是启用模块 → 400。

返回：

```json
{
  "ok": true,
  "module": "qhr",
  "greeting": {
    "line": "今天 3 件要你决定：2 条答复待确认、1 条今日到期",
    "decide": 2, "due": 1, "running": 0, "doneYesterday": 5, "generatedAt": 1797325000000
  },
  "decisions": [
    {
      "key": "review:act_xxx",
      "kind": "review",
      "priority": 0,
      "todoId": "todo_xxx",
      "actionId": "act_xxx",
      "todo": { "id": "...", "text": "...", "due": "", "priority": "P1", "cat": "bug", "summary": "..." },
      "action": { "id": "...", "state": "review", "answer": "...", "report": { "conclusion": "...", "evidence": [], "questions": [] }, "sessionId": "..." },
      "source": { "chatName": "", "senderName": "", "quote": "" },
      "ageMs": 123456,
      "stale": false
    }
  ],
  "candidates": [
    { "todoId": "todo_yyy", "text": "...", "due": "2026-12-15", "priority": "P1", "cat": "ask", "note": "答问题", "step": "todo", "ageMs": 0 }
  ]
}
```

**决策项优先级（排好序，最多 8 条）：**

| priority | kind | 条件 | 主操作 |
| --- | --- | --- | --- |
| 0 | `review` | 本线 action `state === 'review'`，回答非空 | 看答复 → 「发回飞书」/「忽略」/「重新处理」 |
| 1 | `review-empty` | `state === 'review'` 但 `answer` 为空（或 `failed`） | 「重新处理」/「忽略」 |
| 2 | `running` | `state` 为 `opening` 或 `running` | 「打开会话」 |
| 3 | `overdue` | 未完成待办 `due < today` 且无待验收动作 | 「开始处理」/「标记完成」 |
| 4 | `due-today` | 未完成待办 `due === today` | 同上 |
| 5 | `due-soon` | 未完成待办 `today < due <= today+2d` | 同上 |

`stale` 判定：`review` 超过 3 天、`running`/`opening` 超过 24 小时未更新 → `stale: true`。`stale` 项仍然展示，但 UI 默认折叠在「陈旧」分组里，提供「忽略」按钮。

**候选区 `candidates`：** 本线未完成待办，排除已在 `decisions` 中的，按 `P0 > P1 > P2`、`createdAt` 倒序，最多 8 条。每条 `step` 取 `todo`（普通待办）或 `notified`（已有卡片待处理）。

**晨报 `greeting.line`（纯规则拼接，零 LLM）：**

- `decide` = 决策队列中 `kind in ('review','review-empty')` 且 `stale === false` 的条数；
- `due` = 未完成待办中 `due <= today` 的条数；
- `running` = `opening`/`running` 的条数；
- `doneYesterday` = 本线待办 `completedAt` 落在昨天（本地日界）的条数；
- 句子拼装：按非零项依次拼「N 条答复待确认」「N 条今日到期」「M 条处理中」；全零时输出「今天没有待你决定的事，N 条待办在候着」；昨天完成数附在句尾「· 昨天完成 K 件」。

**数据同源：** 决策接口复用 `queryTodoList({ module, businessScoped: true, ... })`、`loopStore.list()`、`listTodos()`、`triageSummaryMap()`，不另写一套计数口径。`module` 为 `general` 时只取 `todoEffectiveModule === 'general'` 的待办与 `actionModuleOf(action.module) === 'general'` 的动作。

### 3.2 新增路由 `POST /loop/reopen`

`{ actionId }` → 复用 `reopenAction(action)`（`lib/api.js:914`），把 `review` 转回 `opening` 并重建 `pendingOpen`。业务线校验同 `/loop/send`、`/loop/dismiss`（`businessModule` 存在时核对归属）。返回 `{ ok, action, pendingOpen }`。客户端沿用现有 `/loop/pending` 轮询消费 `opening`，与卡片「重新处理」同一条链路。

### 3.3 数据正确性修复

- `lib/triage.js` `findMessage` 保持「最后一次 400 条」语义只给展示用；新增 `findMessageAny(id)` 读全量 store（`allMessages()`，带 mtime 缓存，find 命中即返回）。`commitTodo`、`triageEvent`、`triageMessage`、`correctTriage` 改用它。
- 新增 `backfillTodoSource()`：对 `module` 为空且 `source` 为空的 `aiExtracted` 未完成待办，用 `feishu-triage.json` 的 `byMessage` 中 `todo.title` 与待办 `text` 做相似匹配（`isSameTodoTitle`），命中则回填 `module`/`biz`/`bizLabel`；同时从 `byMessage[messageId]` 对应消息回填 `source`。启动时跑一次（同 `backfillTodoBiz` 的位置），幂等、失败静默。
- `lib/triage.js` `updateTodo`：当 `status === 'done'`（或 `done === true`）时，找到同 `todoId` 且 `state` 在 `LOOP_ACTIVE_STATES` 的 action，转 `dismissed`，字段 `closedBy: 'todo-done'`。注意 `action-loop.js` 的 `LEGAL` 转移表不允许 `review → dismissed`？当前允许（`review: ['sent','opening','dismissed']`），`opening`/`running` 也允许 `dismissed`，`notified` 允许 `dismissed`——全部可达。
- `buildModuleStats`（`lib/api.js:339`）：`loop` 计数条件改为 `LOOP_ACTIVE_STATES.has(a.state) && a.state !== 'notified'`，且该 `todoId` 对应待办仍未完成（用一次 `listTodos()` 建 Map）。`notified` 只是「卡片已发」不算活跃处理。
- 启动时做一次幂等的僵尸清扫 `sweepLoop()`：`running`/`opening` 超 24h 且对应待办已 `done` 或会话失联 → `dismissed`（`closedBy: 'stale'`）；`review` 超 7 天且对应待办已 `done` → `dismissed`。清理结果写日志一行。

### 3.4 兼容

- 旧 `/workbench/overview` 保留不动（其他入口与测试在用）。
- 新接口在 `businessScoped` 缺省时用查询参数 `module` 校验，不要求 `scope=business`（首页调用保持简单）；但只返回该 `module` 的数据，不泄漏其他线。

## 四、前端设计

### 4.1 首页结构（替换 `BusinessHome` 渲染）

```
┌──────────────────────────────────────────────────────────────┐
│ 晨报：今天 3 件要你决定：2 条答复待确认、1 条今日到期 · 昨天完成 5 件 │
├──────────────────────────────────────────┬───────────────────┤
│ 今天待你决定                                  │ 候   选            │
│ ┌──────────────────────────────────────┐ │ ┌───────────────┐ │
│ │ ● 待确认  答复李妍：告知节点已调整…     │ │ │ ○ 跟进王天慧…   │ │
│ │   来源：QHR 需求群 · 李妍 · 2 小时前    │ │ │   P1 · 今天到期 │ │
│ │   [展开答复 ▾]   [ 发回飞书 ] [忽略]    │ │ └───────────────┘ │
│ └──────────────────────────────────────┘ │                   │
│ ┌──────────────────────────────────────┐ │                   │
│ │ ● 今日到期  替换转正申请打分模板…       │ │                   │
│ │   [开始处理] [标记完成]                 │ │                   │
│ └──────────────────────────────────────┘ │                   │
│ ── 陈旧（stale ×2，已停 11 天）[展开]      │                   │
└──────────────────────────────────────────┴───────────────────┘
```

- 决策卡片默认为折叠态，显示：状态胶囊、待办标题、来源（会话名 · 发信人 · 相对时间）、主操作按钮。
- 点击「展开答复」或按 `Enter`：就地展开 `action.answer`（或 `report.conclusion` + 证据 + 待确认问题）到可编辑 `textarea`；按钮变成 `[ 发回飞书 ]` `[ 重新处理 ]` `[ 忽略 ]`。
- 「发回飞书」二次确认（内联，不弹窗）：显示「将发送到：<会话名>」+ `[确认发送]` `[取消]`；调用 `POST /loop/send`（带编辑后的 `text`）→ 成功后卡片标绿「已发送」并从队列淡出，刷新队列与共享 loop 快照。
- 「重新处理」调用 `POST /loop/reopen`，卡片转为「正在准备会话」，随后沿用现有 `/loop/pending` 机制自动开会话（现有 `consumePending` 链路），无需新代码。
- 「打开会话」用 `props.openSession`（现有）。
- 「开始处理」用 `POST /loop/start`（现有），走同一 pending 链路。
- 「标记完成」用 `PATCH /todos/update`（现有 `updateField` 逻辑）。
- 为空态：晨报「今天没有待你决定的事」+ 候选区仍展示；候选区也为空时给「去看全部待办」按钮。
- 顶部磁贴条删除（晨报取代）；`onTile`/`onGoTab` 回调保留兼容但不再渲染磁贴。
- 全部操作 100ms 内给 pressed 反馈（按钮 active 样式 + 乐观状态）；失败用现有 `notify` 吐司并恢复状态。

### 4.2 键盘流

`DecisionQueue` 持有 `focusIndex`，`useEffect` 监听 `keydown`（仅当工作台可见且无输入框聚焦）：

- `j` / `↓` 下一项，`k` / `↑` 上一项（焦点项有左缘高亮条）；
- `Enter` 展开/收起当前项；
- `e` 主操作（review 项 = 发回飞书需再按一次确认；todo 项 = 标记完成）；
- `x` 忽略（review/running）或删除确认；
- `Esc` 收起当前展开项 / 清除焦点。

帮助浮层（`HelpOverlay`）补一行「j/k 选择 · Enter 展开 · e 执行 · x 忽略（决策队列）」。

### 4.3 复用边界

- 新写 `DecisionQueue`（约 400 行）与 `decisionApi` 调用放在 `client.js` 新函数区，不修改 `TodosView`/`FeishuView` 内部逻辑。
- 状态胶囊、`Pill`、`GhostButton`、`DarkEmptyState`、`LoadingBlock`、`LoadErrorState` 复用现有组件。
- `notify`、`openSession`、`data.reload`、`reloadShared('loop')` 由 `WorkbenchHome` 传入。

## 五、错误处理

- 决策接口失败：首页显示 `LoadErrorState` + 重试（现有模式）。
- `/loop/send` 失败（会话被删、答复为空、发送异常）：内联红字展示 `result.error`，卡片保持展开和原状态，可重试。
- `/loop/reopen` 失败：同上，不改变状态。
- 乐观更新：发回/忽略成功先本地标记，服务端失败回滚（沿用 `TodosView` 的 `localPatch` 模式但简化在组件内）。
- 旧请求晚到（切换业务线）：用 `alive` 标志丢弃（沿用现有 `BusinessHome` 的 effect 模式）。

## 六、测试

宿主端（`node --test`，沿用 `tests/*.test.mjs` 的临时 HOME + 假 handler 模式）：

1. `decisions` 接口：按优先级排序、`stale` 判定、`general` 边界、缺/未知 module 返回 400、`greeting` 数字与队列/待办一致。
2. `commitTodo` 在全量 store 中找到窗口外源消息，落盘 `source`/`module`/`biz`。
3. `backfillTodoSource`：有 `byMessage.todo.title` 匹配时回填，重复执行幂等。
4. `updateTodo(status: done)` 联动 `loopStore` 把 `notified`/`review` 动作转 `dismissed` 且写 `closedBy`。
5. `buildModuleStats` 不再把 `notified` 计入 `loop`。
6. `/loop/reopen`：review → opening 且返回 `pendingOpen`；非 review 拒绝。
7. `sweepLoop` 只清超期且待办已完成/会话失联的动作。

前端：无自动测试框架，用现有 `webapp-testing`/手动走查覆盖：空态、发回成功/失败、重新处理、键盘流、切业务线旧请求丢弃。

## 七、实施顺序

1. 服务端数据正确性（`findMessageAny`、`commitTodo`/`triageEvent`/`triageMessage`/`correctTriage` 切换、`backfillTodoSource`、`updateTodo` 联动、`buildModuleStats` 修正、`sweepLoop`）+ 单测。
2. 服务端 `/workbench/decisions` 与新路由 `/loop/reopen` + 单测。
3. 前端 `DecisionQueue` + `BusinessHome` 重写 + 键盘流 + 帮助更新。
4. 用真实数据走查（`general` 线、QHR 线、空线）并修正 `greeting` 文案与排序细节。
