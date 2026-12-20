# Herdr 协作（dsh-herdr-orchestrator）

在 DeepSeek Harness（DSH）里，让主 Agent 担任 Tech Lead，带一队由 **Herdr**（coding agent 终端复用器）管理的 coding agent 在同一个项目中分工协作：一键开出隔离的团队工位、共享目标与 brief、统一分派和追加任务、汇总收口，同时保留单 Agent 分派、任务账本、事件回注与人工确认门禁。

> **当前阶段定位（诚实标注）**：本插件是「多 Agent 协作开发团队运行时」。P1 团队板（契约、任务/依赖、文件所有权重叠、决策、证据、收尾）、P2 持久收件箱（outbox 自动路由、合并投递、重试/租约、确认与重投）和 P3 验收证据门禁（可豁免但留痕）均已落地，`herdr_board` / `herdr_inbox` 工具、独立 CLI 与面板入口可用，brief 随团队板变更自动刷新。仍未实现：强身份认证与强制文件锁（成员身份、写入范围仍是流程约束，不会阻止 agent 绕过团队板直接改文件）、可选的 actionCards blocked 审批卡与真实 blocked 长跑试跑；后续度量设计见[路线图](../../dsh-workspace/dsh插件开发/20261220/003-定位与路线图/Herdr插件路线图-v2.md)与[P2/P3 设计文档](../../dsh-workspace/dsh插件开发/20261220/006-团队板卡片与提醒方案/设计文档.md)。

> 对外名称：面板入口为「**Herdr 协作**」，主面板为「**Herdr 团队工作台**」。内部包名、路由、工具名和 `herdr-team` 命令保持不变，避免破坏现有安装与调用。
>
> 与已禁用的 `dsh-herdr`（github:kilbertert，PTY 终端嵌入）不同：本插件不做终端嵌入，而是做协作控制面——工位与调度 + 任务账本 + 事件回注 + 团队工作台面板 + `/herdr` 命令。

## 功能

- **团队工位**：一句话或在面板里开出多角色布局——新建一个隔离 workspace，同一 tab 内用 `pane split` 拆出 **2–4 个 pane** 并各启动一个 agent。内置布局：左右双栏（`frontend-backend`）、实现×评审（`builder-reviewer`）、上下双栏（`top-bottom`）、左一右二三栏（`left-right-stack`）、**2×2 四宫格（`four-grid`，单页最多四个工位）**；也支持自定义多级模板（`~/.dsh/herdr/team-templates.json`）。面板「布局」下拉可直接选四宫格，四栏分别可设角色、引擎（如 claude / codex / qwen）、独立目录和首条任务；`herdr_workstation` 用 `layoutPreset:"four-grid"`，并用 `overrides` 的 `left-top` / `left-bottom` / `right-top` / `right-bottom` 逐栏设置。首条任务留空只开环境，填了则逐栏派发。创建失败自动回滚 workspace，首条任务失败保留已启动的 agent 并逐栏告警。
- **共同 brief 与团队调度**：带 `objective` 创建时在成员都能读到的位置生成共同 brief；随工位创建的团队板每次成功写入都会自动刷新 brief。`herdr_workstation` 支持 `message`（给指定栏追加指令）、`broadcast`（同发所有栏）、`summarize`（只读收集各栏最新输出供收口）、`close`、`list/templates`，`create` 还接受 `contract` 与 `tasks` 直接建团队板并写首版 brief。默认 `left/right` 对上下布局映射到上/下栏，也支持按实际 slot 的 `overrides`。
- **团队板 P1**：每个工位在同目录持久化一份结构化团队板（契约、任务、依赖、负责人/写入范围、决策与证据），支持 Tech Lead 验收/退回/收尾；文件所有权重叠会被检测并在面板/收尾材料中提示；`herdr-team` 的 `board/task/contract/decision/evidence` 子命令与 DSH 的 `herdr_board` 工具共用同一领域服务。成员身份是软约束。
- **持久收件箱 P2**：每次团队板写入提交后，outbox 事件自动按受众路由到 `inbox.json` 的收件人（成员栏位与 `lead`）；后台 worker 默认每 2 秒轮询，按约 2 秒窗口合并同一收件人的多条事件并投递一次：成员通过 `herdr prompt` 注入原 pane，Tech Lead 通过 `agent.followup` 回注来源 DSH 会话（工位创建时记录 `leadSessionId`）。每行状态 `pending → delivering → delivered/acked/failed`，失败指数退避最多 3 次，租约 15 秒后可回收；`ack` 永久压过迟到的成功/失败回调，`replay` 只复活 `failed` 且仅 Tech Lead 可执行；按 `(eventId, slot)` 幂等，投递带稳定 `deliveryId` 与可复制的回执命令。团队板关闭后停止继续投递；崩溃窗口中的漏路由由 worker 从 outbox 自动补齐。`herdr_inbox`（`list/ack/replay`）与 `herdr-team inbox` 可直接查看/确认/重投。
- **验收证据门禁 P3**：`pending_acceptance` 提交验收时评估证据。证据须声明确切的 `checks[].status`（`pass/fail/unknown`，省略按 `unknown`）；至少一项 `pass` 且不允许任何 `fail/unknown`，否则阻断；还检查无证据、无改动范围（files/commits 皆空）、files 超出任务 `owns`、与负责人不同的未完成任务写入范围重叠、未完成依赖、`unverified` 未关闭项。`owner` 明确的历史已验收任务按宽容规则回看。`testCommand` 缺失或证据记录时的契约版本旧于当前版本只告警，不阻断；`stale evidence` 需要补跑/追加证据。Lead 只有提供 `overrideReason` 才能越过阻断项，验收记录保留 `verified` 或 `waiver`（理由、操作者、时间、原阻断项以 `gate_waived` 事件留痕）；`gate_blocked` 事件通知负责人与 Lead，`accept` 后仍阻断原依赖的 `handoff_ready` 通知下游负责人。面板、收尾材料、CLI 与工具卡均显示同一门禁结果。
- **独立 `herdr-team` 命令**：不经过 DSH 也能 `herdr-team start [模板] --cwd <项目>` 开好工位；`templates`、`status`、`close <工位 id>` 同属一个脚本，状态记在 `~/.dsh/herdr/herdr-team.json`，只关闭自己开的 workspace。
- **聊天分派**：`herdr_dispatch` 工具。不带 `target` 新建隔离 workspace（`--no-focus`，不抢用户焦点）并启动 agent；带 `target`（如 `wM:p3`）分派到现有 pane。**目录一致性**：新 agent 的工作目录默认取来源 DSH 会话的当前工作目录（`workingDirectory.get(session)`），可用 `cwd` 显式覆盖。
- **每次询问门禁**：所有副作用工具（dispatch / respond / server start·stop / workstation create·close·message·broadcast / board 写操作）先经用户确认。Web GUI 下插件根上下文的内置 `ask` 会被拒，此时工具返回 `needsConfirmation`，由调用 agent 用它自己的 `ask_user_question` 征得同意后以 `confirmed:true` 重调。
- **事件回注**：Watcher 轮询 `agent_status`（2.5s），状态变化（working/blocked/done/failed）以 `[herdr-event]` 消息 `followup` 回原会话。回注目标优先用分派时缓存的 agent，重载/重启后回退 `agents.get(sessionId)` 现取；事件带持久化 `delivered` 标记，未投递的终态/blocked 事件在启动与每 10s 重放补投（修复重载/重启丢回传）。
- **任务账本**：持久化到 `~/.dsh/herdr/tasks.json`，重启后恢复监控。
- **Tech Lead 提示**：`systemPrompt.section` 注入「Herdr 协作」定位与工具说明，让主 Agent 知道如何组队、调度、读写团队板与收口；outbox 会写入持久收件箱并自动投递，但接口/决策变更仍需显式 `message`/`broadcast` 说明，不能假设成员只靠收件箱就完成了上下文同步。
- **`/herdr` 命令**（UI 侧入口）：`list | tasks [active] | dispatch <prompt> [--kind --cwd --title --target] | read <target> | server status|start|stop | help`。人类亲自输入命令即确认。
- **Herdr 团队工作台面板**：侧栏「Herdr 协作」入口 + 主面板。默认按「待我处理 → 工位 → 高级信息与工具（折叠）」重排：待办卡只汇总真实需要人动作的事项（阻塞、待验收、门禁阻断、执行失败）并把原因前置，证据按需展开；新建工位表单默认收起，工位卡自适应双列；读取/定位/补发/汇总/关闭等操作在工位卡内，服务控制、单 agent 分派、全局 agent 名册、任务账本与只读团队板诊断收进默认折叠的高级区。仍支持模板/布局选择、草稿记忆、输出预览、批准按钮和只读门禁/收件箱信息。
- **toolview 任务卡**：`tool.call.toolview` 按工具名渲染全部 9 个 herdr 工具调用为可读任务卡片（含工位创建/追加/汇总、`herdr_board` 的证据门禁/豁免提示与 `herdr_inbox` 收件箱回执）。
- **server 安全**：只停止由本插件启动的 server（`selfStarted`），绝不杀用户自有 server。

## 架构

```
lib/cli.js       HerdrCli      execFile 调 herdr.exe，解 {result}/{error} JSON 信封；PIPE_DENIED 映射 error 5
lib/server.js    ServerManager 三态生命周期 probe/ensureRunning/start/stop；仅停自启 server
lib/ledger.js    TaskLedger    任务账本（状态机 dispatching→working/blocked/done/failed/cancelled）
lib/watcher.js   Watcher       轮询 agent_status，状态变化 emit 回注
lib/dispatch.js  createDispatcher 分派核心（工具与面板共用）；新 target 用 workspaceCreate + startAgent（含 shell 竞态重试）；cwd 默认 resolveCwd(sid)=会话目录；claude 新目录先预信任
lib/agents.js    newAgentName / startAgentWithRetry 共享的 agent 启动与重试
lib/prompt.js    composePrompt / normalizePreamble 统一 standing instructions 前置
lib/layout.js    布局树 normalizeLayout / dualLayout / presetLayout / applySlotOverrides（递归 pane split，不用 socket）
lib/teams.js     内置/自定义团队模板、最近项目、共同 brief 构建与写入
lib/board-store.js  团队板存储：原子写、目录锁（防跨进程并发覆盖）、默认目录/环境变量
lib/board-format.js 团队板/brief/收尾材料的纯渲染
lib/board.js     BoardService：契约、任务 FSM、依赖与所有权重叠、决策、证据、收尾与 outbox
lib/gate.js      验收证据门禁纯函数：检查显式 pass/fail/unknown、范围/依赖/冲突/未验证项、豁免判定
lib/inbox.js     InboxStore/InboxService/投递通道：持久收件箱、受众路由、约 2s 合并窗口、重试/租约/确认/重投
lib/board-cli.js 团队板命令行渲染与参数解析
lib/workstation.js 工位领域服务：多栏创建/回滚、首条任务、追加消息、广播、汇总素材、关闭；建工位时同步创建并写入团队板
lib/team-cli.js  herdr-team 独立命令行实现（不依赖 DSH 服务）
bin/herdr-team.mjs  herdr-team 可执行入口
lib/trust.js     ensureClaudeTrust 预置 ~/.claude.json projects[cwd].hasTrustDialogAccepted，避免 TTY 信任对话框（默认 No,exit）导致 agent 退出
lib/tools.js     createTools   9 个聊天工具（agents/dispatch/read/respond/tasks/server/workstation/board/inbox）+ confirm 门禁 + origin 捕获
lib/command.js   registerHerdrCommand  /herdr 人类命令（commands 服务）
lib/api.js       registerHerdrApi      /herdr-orchestrator/api/* 本机 HTTP 路由（面板用，回环信任）；/sessions 仅读账本按会话汇总活跃任务
lib/index.js     apply         装配 board 服务、工位、工具与 API；inject=['webServer','agents','tools','commands','workingDirectory']；resolveCwd 读会话目录
client.js        浏览器半边     Herdr 团队工作台主面板（含只读团队板） + 侧栏「Herdr 协作」入口 + toolview 任务卡 + 会话行"herdr 在工作"标识（手写 CJS factory）
```

宿主服务契约（经 cordis_inspect 服务目录 + app.asar 源码核实）：
- `commands.register({name, description, input:{hint}, handler(invocation)})`，`invocation={agent, rawInput, attachments}`，handler 返回 `{kind:'success'|'error', text}`。
- `tools.register(def)`、`agents.currentInitiator()/get(id)`、`agent.followup({id,role,content,source})`、`systemPrompt.section({name,order,text})`、`webServer.register(route)`、`userQuestions.ask(request)`。

## 安装

本地 link bundle（已安装启用）：

```
plugin_manager install_bundle  target="link:E:/Desktop/Shared AI/dsh-plugin/dsh-herdr-plugin"
```

`cordis.patch.yml` 插入行 `id: herdr-orchestrator / name: dsh-herdr-orchestrator`。

**改插件代码后重载**：`plugin_manager set_plugin target="include:herdr-orchestrator" enabled=false` 再 `enabled=true`，然后刷新 DSH Web GUI。已实测服务端（工具/命令/API/收件箱 worker）与本插件 `client.js`（面板/工具卡）随重载与刷新生效，无需重跑 DSH 本体的 Web 构建；只有改 DSH 宿主自己的客户端源码时才需要 `pnpm run dev:web` watcher 或重建 Web artifacts。

本机当前是 `link:E:/Desktop/Shared AI/dsh-plugin/dsh-herdr-plugin`，改完源码重载插件即可；独立命令在本目录执行 `npm link` 一次后可直接用 `herdr-team`（或 `node bin/herdr-team.mjs`）。单测：`npm test`（`node --test test/*.test.mjs`）。

## 团队板 P1（契约、任务、决策、证据与收尾）

每个团队工位对应一份持久化团队板，随工位创建自动建立；也可用 `herdr-team start` 建工位时一起建立。它解决的是「多角色协作时口头约定易丢、谁改了哪些文件不清楚、收口没有证据」：

- **契约**：`interfaces`（对外接口/形状）、`boundaries`（职责边界）、`acceptance`（验收口径）、`testCommand`（建议的测试命令）。用 `contract set` 更新所提供的字段并递增版本；未提供的字段保留。
- **任务**：稳定的 `T-001` 编号、状态机 `todo → in_progress → pending_acceptance → done`（`blocked` 可恢复，`cancelled` 为终态；退回回 `in_progress`）、负责人 `ownerSlot`、写入范围 `owns`、验收项 `acceptance`、依赖 `dependsOn`。依赖未完成时 `claim` 会被拒绝；`submit` 进入待验收后只能由 Lead `accept`（done）或 `reject`（回 `in_progress`，需原因）。
- **文件所有权重叠**：未完成（非 done/cancelled）且负责人不同的任务之间，`owns` 路径相同或存在目录前缀包含关系时，新增/修改任务与任务流转的结果会带 `conflicts` 列表，面板与 `board closeout` 也会显示，并记录 `ownership_conflict` outbox。**P1 只告警、不阻断写入**；同负责人任务之间不报，且它不会自动阻止 agent 直接改磁盘——检查只覆盖登记到团队板的写入范围。
- **决策与证据**：决策记录标题、结论、理由、影响面；证据必须绑定一个任务，至少提供文件、提交、验证命令结果、未验证项、备注之一。成员可写决策、给自己负责的任务补证据、claim/block/resume/submit 自己的任务；Lead 负责契约、建/改任务、验收/退回、收尾。
- **收尾**：`board closeout` 汇总团队板、任务、冲突、未完成任务与 outbox。`herdr_workstation close` 在 workspace 关闭成功后收口团队板并写入关闭事件；若 workspace 关闭失败（已不存在的幂等情形除外）则提前返回，不会误把团队板标成已收尾。
- **存储与并发**：默认 `~/.dsh/herdr/boards/<teamId>/board.json`，每团队目录一把锁（`~/.dsh/herdr/boards/<teamId>/.lock`），写操作为原子替换并带 `revision`。`HERDR_BOARD_DIR` 可改团队板根目录；brief 仍在 `~/.dsh/herdr/briefs/`。多个进程并发写同一团队板会串行化而不是静默覆盖。
- **brief 与 outbox**：每次团队板成功写入都会以最新板内容重写该工位的 brief（成员读到的共同上下文随契约/任务/决策/证据更新；收口后团队板只读，brief 停留在最终快照）。每次写操作同时追加 outbox 事件；P1 负责可靠记录，P2 起由收件箱 worker 按受众自动投递。通知只是提醒和摘要，接口/决策变更仍建议由 Lead 用 `broadcast`/`message` 显式说明。`herdr_workstation summarize` 只读收集各栏输出并附带团队板收尾材料，不代替 `herdr_workstation close`。

### 在 DSH 里使用

`herdr_workstation` 的 `create` 可直接带 `contract` 与 `tasks`（`tasks` 的 `key` 用于 `dependsOn` 引用，返回的 `T-xxx` 是正式编号；`ownerSlot` 必须使用当前布局的真实栏位名，如 `row` 用 left/right、`column` 用 top/bottom、`left-right-stack` 用 left/right/top/bottom、`four-grid` 用 left-top/left-bottom/right-top/right-bottom；不传 `tasks` 时每个带首条 prompt 的栏位自动生成一个任务，传 `tasks: []` 则不自动生成）：

```json
{
  "action": "create",
  "title": "待办应用",
  "cwd": "D:/repo",
  "layoutPreset": "row",
  "objective": "交付可验收的待办应用",
  "contract": {
    "interfaces": ["GET /api/todos"],
    "boundaries": ["前端只改 src/ui/", "后端只改 src/api/"],
    "acceptance": ["npm test 通过", "页面可新增与完成待办"],
    "testCommand": "npm test"
  },
  "tasks": [
    { "key": "ui", "title": "待办页面", "ownerSlot": "left", "owns": ["src/ui/"], "acceptance": ["可新增与勾选完成"] },
    { "key": "api", "title": "待办接口", "ownerSlot": "right", "owns": ["src/api/"], "acceptance": ["接口测试通过"] },
    { "key": "e2e", "title": "联调验收", "ownerSlot": "right", "dependsOn": ["ui", "api"], "acceptance": ["浏览器端到端通过"] }
  ],
  "confirmed": true
}
```

创建/修改工位的副作用仍需先经用户确认（或由 Human 在面板操作）。Tech Lead 也可用 `herdr_board`（`workstationId` 必填）：

- 只读：`show`、`closeout`。
- 写（需先询问用户，带 `confirmed:true`）：`contract_set`、`task_add`、`task_update`（可改标题/描述/负责人/写入范围/依赖/验收，不改状态）、`task_accept`（验收证据门禁通过才放行；被阻断时仅可带明确 `overrideReason` 豁免）、`task_reject`（需 `reason`）、`decision_add`、`evidence_add`（至少一项 files/commits/checks/note；`checks` 每项带 `status: pass|fail|unknown`）。传 `expectedRevision` 可在版本不一致时安全失败。
- 面板里的团队板是只读展示（任务、负责人、证据数、重叠提示、每个任务的门禁状态/阻断项，以及收件箱统计和最近投递失败）；写操作走工具或 CLI。

### 独立命令行 `herdr-team`

不启动 DSH 也能读写同一份团队板；`--as` 区分成员/Lead（也可设 `HERDR_TEAM_SLOT`），可加 `--revision N` 做乐观并发校验：

```bash
# 示例假设团队板刚由上面的 create 建好（revision 0），已有 T-001（left）/T-002（right）/T-003
herdr-team board show tm_xxx --json
herdr-team task list tm_xxx
herdr-team contract set tm_xxx --as lead --interfaces "GET /api/todos" --boundaries "前端 src/ui|后端 src/api" --acceptance "npm test 通过" --test-command "npm test"
herdr-team task add tm_xxx --as lead --title "冒烟回归" --owner right --owns "tests/smoke" --depends-on "T-001|T-002|T-003" --acceptance "冒烟通过" --revision 1
herdr-team task claim tm_xxx T-002 --as right --revision 2
herdr-team task block tm_xxx T-002 --as right --reason "等待接口字段确认" --revision 3
herdr-team task resume tm_xxx T-002 --as right --revision 4
herdr-team decision add tm_xxx --as left --title "分页方式" --conclusion "服务端分页" --rationale "数据量增长" --impact "GET /api/todos 增加 page/size"
herdr-team evidence add tm_xxx --as right --task T-002 --files "src/api/todos.js" --commits "abc1234" --check "npm test => 12 passed => pass" --note "接口测试日志已归档"
herdr-team task submit tm_xxx T-002 --as right --revision 7
# 验收通过（证据门禁阻断时 Lead 需补证，或带 --override-reason "..." 显式豁免并留痕；也可改用 task reject ... --reason "..." --revision 8 退回）
herdr-team task accept tm_xxx T-002 --as lead --revision 8
herdr-team board closeout tm_xxx
```

注意：上面示例从新建团队板（revision 0）开始按顺序执行，每步 `--revision` 传的是**执行前**的版本号；实际使用时请以 `board show --json` 或上一步返回的 `revision` 为准。`--owns`、`--acceptance`、`--depends-on`、`--interfaces`、`--boundaries`、`--impact`、`--files`、`--commits` 均用 `|` 分隔列表；`--check` 可重复，格式是 `"命令 => 结果 [=> pass|fail|unknown]"`，省略状态按 `unknown`。`herdr-team status`/`close` 仍管理 `herdr-team start` 开的工位；若工位由独立 CLI 创建，团队板也会同步创建。

### 一次双人协作示例

1. **Lead 建场**：用上面的 `herdr_workstation create` 开出前端（left）与后端（right）工位，写入契约与三项任务。首版 brief 生成，两个成员在首条 prompt 中看到共同目标。
2. **成员认领并实现**：后端执行 `herdr-team task claim tm_xxx T-002 --as right`，前端认领 `T-001`。编号任务和依赖在 `board show` / 面板里可见。
3. **中途接口变更**：前端发现返回结构要改，先 `herdr-team decision add tm_xxx --as left --title "接口字段" --conclusion "列表返回 items 与 nextCursor" ...` 记录决策；Lead 评估后 `herdr-team contract set tm_xxx --as lead --interfaces "..."` 把契约升到 v2。决策和契约事件会自动进入成员收件箱并由 worker 提醒，但 Lead 仍应 `broadcast`/`message` 说清变更要点，避免成员只看到事件摘要而漏掉上下文。
4. **提交证据**：后端完成代码与测试后 `herdr-team evidence add tm_xxx --as right --task T-002 --files "src/api/todos.js" --check "npm test => 12 passed => pass"`，再 `herdr-team task submit tm_xxx T-002 --as right`。前端也提交自己的任务与证据；提交后成员可在收件箱收到提醒，没空时也可 `inbox ack` 确认已读。
5. **Lead 验收**：Lead 在 `herdr-team task list tm_xxx` / 面板查看证据数和门禁结果后 `herdr-team task accept tm_xxx T-002 --as lead`。证据不足时门禁会阻断（通知负责人补证），只有带 `--override-reason` 才可豁免并留痕；或 `task reject ... --reason "..."` 退回 `in_progress`。依赖 `T-001`/`T-002` 的联调任务 `T-003` 在两者都为 `done` 前无法 `claim`，done 后 `handoff_ready` 会提醒下游负责人。
6. **收尾**：Lead 用 `herdr-team board closeout tm_xxx` 或 `herdr_workstation summarize` 查看收尾材料（任务、冲突提示、决策、证据、outbox），最后 `herdr_workstation close`（或 `herdr-team close <工位 id>`）关闭 workspace 并收口团队板。团队板关闭后只读，`board show`/`closeout` 仍可查。

整个过程中所有写入带 `revision` 递增；两个成员并发写不会互相覆盖。但它仍是**流程与记录约束**：成员身份由 `--as` 声明，P1 不验证真实身份，也不会阻止 agent 绕过团队板直接改文件。

## 团队板 P2/P3（收件箱、自动提醒与验收门禁）

**P2 持久收件箱**默认存放在 `~/.dsh/herdr/boards/<teamId>/inbox.json`，与团队板共用目录和锁但使用独立原子写，确认/重投不会增加团队板 `revision`：

- outbox 每次写入成功后触发 `onEvents`，将事件按受众（`slot` 与 `lead`）路由到收件人行；`inboxEventId` 与事件一一对应，worker 启动/重连时会从 outbox 扫描补齐漏路由。团队板关闭后 `tick` 会跳过该板，停止继续投递（历史投递/确认记录保留，仍可查看）。
- 投递合并窗口默认约 2 秒（`config.inboxWindowMs`）且每批最多 50 条；同一收件人的多条待投递事件合并成一条提示，不逐条刷屏。成员通过 `herdr prompt` 注入原 pane，Lead 通过 `agent.followup` 回注来源 DSH 会话（创建工位时记录 `leadSessionId`）。
- 状态 `pending → delivering → delivered/acked/failed`。失败按指数退避重试，默认最多 3 次（`config.inboxMaxAttempts`），投递租约默认 15 秒（`config.inboxLeaseMs`），过期可回收；后台轮询默认 2 秒（`config.inboxPollMs`）。租约更新只允许当前持有者写终态，`ack` 一旦确认即永久压过迟到的成功/失败回调，`replay` 只允许 Tech Lead 复活 `failed` 行，且按 `(eventId, slot)` 幂等。投递文本包含稳定的 `deliveryId` 和可复制回执命令。
- 查看/确认/重投：

```bash
herdr-team inbox list tm_xxx --as right --unread --json
herdr-team inbox list tm_xxx --as lead --json
herdr-team inbox ack tm_xxx --as right --event E-xxxx
herdr-team inbox replay tm_xxx --as lead --slot right --event E-xxxx
```

DSH 内也可用 `herdr_inbox`（`list` 只读；`ack`/`replay` 需确认）。面板显示未读/待投递/投递中/已投递/失败/已读计数与最近投递失败原因；`herdr_workstation summarize` 与收尾材料也会带收件箱摘要。注意：投递是「有进度的提醒」，失败不会回滚团队板写入；若一行因目标无 `paneId` 或 Lead 未记录来源会话而失败，需要恢复真实目标/来源后再 `replay`，或直接查看收件箱/团队板。

**P3 验收证据门禁**在 `pending_acceptance → done` 时由 `lib/gate.js` 纯函数评估，规则对所有入口（`herdr_board`、`herdr-team` CLI、`herdr_workstation` 汇总）一致：

- 必须至少有一条证据并有明确的检查结论：`checks[].status` 只能是 `pass`/`fail`/`unknown`，省略按 `unknown`；至少一项 `pass`，且任何 `fail`/`unknown` 都会阻断。仅有 `files`/`commits`/`note` 而没有可验证的通过检查，不算通过。
- 还需通过完整性检查：证据不能没有文件/提交/检查/备注；证据的 `files` 不能超出任务 `owns`；存在负责人不同、尚未完成的其他任务且写入范围重叠时阻断；依赖未完成时阻断；证据里未关闭的 `unverified` 项阻断。`testCommand` 缺失或证据记录的契约版本旧于当前版本只产生告警，不阻断；`stale evidence` 建议重跑并追加证据。
- `task_accept` 默认必须门禁通过；只有 Tech Lead 明确给出 `overrideReason`（CLI `task accept ... --override-reason "..."`，工具/CLI 调用按需带 `confirmed`/适合的审批确认）才允许豁免阻断项，并在任务上保留 `acceptanceRecord`（`kind:"waiver"`，含理由、操作者、时间）与 `gate_waived` 事件（事件摘要记录原阻断项，供收尾审计）；未豁免的通过记录为 `kind:"verified"`（含证据编号与契约版本）。另有 `gate_blocked` 事件通知负责人/Lead。`handoff_ready` 仅在下游依赖全部 done 后发出，且被验收阻断的依赖不会触发。面板任务卡、`board show`/`closeout`、CLI 输出与工具卡都会显示门禁结果（`ready`/`blocked`/`waived`/`missing_evidence`；`incomplete` 表示尚未提交验收）。
- 这些机制仍是软约束与可审计证据：它们不会阻止 agent 绕过团队板直接改文件，也不验证 `--as`/`slot` 的真实身份；真正的文件锁、强认证和度量是后续路线图。

## 关键约束

- **沙箱权限**：herdr 命名管道在 DSH workspace 沙箱下被拒（Windows error 5）。所有 herdr 调用需会话以 **danger-full-access** 运行。插件不自行提权，管道不可达时给出明确错误。
- **shell 竞态**：`workspace create` 后 root pane 的 shell 需 1–3s 才就绪，`agent start` 过早会报 `not an available shell`。dispatch 对此退避重试最多 10×1s，失败则清理 workspace。
- **agent kinds**：`claude/codex/gemini/qwen/pi/...`（herdr `agent start --kind`，无 shell）。
- **Claude 信任对话框**：Claude Code 在 TTY（herdr pane）对未信任目录弹「是否信任此文件夹」且默认 **No, exit**；无人应答的分派会选 No 而退出→失败。修复：分派前 `ensureClaudeTrust(cwd)` 预置 `~/.claude.json` 的 `projects[<正斜杠cwd>].hasTrustDialogAccepted=true`（读改写保留其余字段、原子写、不抛错）。仅 kind=claude 且新建 workspace 时执行；`config.autoTrustWorkspace=false` 可关闭。
- **Codex 适配（Windows / Herdr 0.8，实测 Codex CLI 0.179.0）**：新目录先写入 `~/.codex/config.toml` 的 `projects["<小写目录>"].trust_level = "trusted"`（`ensureCodexTrust`，保留其它段与键、幂等）；`autoTrustWorkspace` 默认开时启动参数带 `--dangerously-bypass-hook-trust`，跳过本机用户已装 hooks/技能的首启确认。Herdr 0.8 对 `agent start -- <args>` 在 Windows 上调用 PowerShell `Start-Process` 指向 npm `.cmd` 会失败，故插件经 `pane run` 在该栏 shell 启动 `codex --dangerously-bypass-hook-trust`，等 TUI 出现输入框后 `pane report-agent --agent codex --state idle`。Herdr 原生命令会把文本打进 Codex 却不提交，`HerdrCli.prompt` 对 Codex 在 `agent prompt` 后自动补一次 `Enter`。已真实验证新工位启动→首答与长任务 working→idle 完成信号。
- **Qwen 适配（Windows，实测 Qwen CLI 0.30.8）**：`qwen` 首启可能因检查/更新较慢，`startAgentWithRetry(kind:"qwen")` 经 `pane run qwen`、轮询输入框并上报 idle，超时默认 60s。Qwen TUI 中 Herdr 原生命令会报 `agent_not_ready`（pane 前台进程不是它）；`prompt`/`send-keys`/`read` 自动走 pane 级 `send-text` / `send-keys` / `read`，发送后短暂等 spinner 出现，Watcher 用 spinner 判定 working 并以真实回答后空闲为 done。`herdr` 错误信封在 stderr 时 CLI 也会解析。

## 验证证据

> 插件源码已迁移到 `E:\Desktop\Shared AI\dsh-plugin\dsh-herdr-plugin`；下列历史验证文档留在旧工作区 `E:\Desktop\Shared AI\dsh-workspace\dsh插件开发\`，文中的相对路径以该工作区根目录为准。

- **M0 连通性**：见 `../M0-连通性验证.md`。
- **M1 确定性冒烟**（真实 server）：workspaceCreate→startAgent(claude)→prompt「只回复收到」→claude 回「收到」→watcher working→done→emit→ledger 持久化→workspaceClose。`RESULT: PASS`。
- **shell 竞态修复后端到端**：dispatch 13.6s（含重试）→`wZ:p1`→emit done→claude 回「收到，herdr 编排链路正常」→close。`RESULT: PASS (done + emit)`。
- **目录一致性**：单元测试 `../003-agent目录一致/test-cwd.mjs` 5/5（默认=会话 cwd、显式 cwd 优先、降级 undefined）。真实分派验证：本会话（cwd=`E:\Desktop\Shared AI\dsh-plugin`）分派→`w11:p1`，`herdr pane get w11:p1` 返回 `cwd:"E:\Desktop\Shared AI\dsh-plugin"`，与会话一致；验证后 close w11。
- **真实 GUI 聊天分派**：`herdr_dispatch`（confirmed:true）→新建隔离 workspace→claude 执行→`[herdr-event]` done 回注本会话（事件在回合结束后投递，属正常时机）。
- **`/herdr` 命令**：GUI 输入 `/herdr` 自动补全显示「指令 herdr」；`/herdr list` 经 command-feedback 返回「herdr agent 名册（3）：wM:p3 [done] claude …」。
- **`/herdr` handler 隔离测试**：`../test-command.mjs` 11/11 子命令路由正确（含引号 prompt 解析、origin 捕获、server stop 安全）。
- **面板**：侧栏「Herdr 协作」入口 + 「Herdr 团队工作台」主面板渲染（server 状态、名册、账本、快捷分派）截图核实。
- **会话行工作标识（v2）**：`sidebar.session.row.leading`（行首状态色点）+ `sidebar.session.row.trailing`（状态文字）双 slot + `/sessions`（仅账本，含最近 200 条全状态）。文字含 `herdr代理中/待批准/已完成/失败/已取消`，终态保留不消失。宿主 leading 格固定 16px 只放色点，可读文字置于行尾状态位。见 `../006-会话工作标识/会话工作标识.md`。
- **约定注入**：单元 `../004-约定注入/test-preamble.mjs` 8/8；真实分派 `w12:p1` 创建文件落在 `20261217/005-hello-herdr/hello-herdr.txt`（遵守两层编排，NNN=005=最大+1），agent 明确回复"按 DSH 的两层结构放进任务文件夹"。见 `../004-约定注入/约定注入验证.md`；验证后 close w12 并清理。
- **信任对话框修复**：单元 `../005-信任对话框修复/test-trust.mjs` 9/9（临时 HOME，不触真实配置）。真实分派到**未信任新目录** `20261217/005-信任对话框修复`→`w15:p1`，claude 无信任弹窗、回「收到，信任修复验证」done；核对 `~/.claude.json` 该目录键 `hasTrustDialogAccepted:true`；验证后 close w15。见 `../005-信任对话框修复/信任对话框修复.md`。
- **回注丢失修复**：跨夜任务 done 事件因宿主重启丢回传；改为 live `agents.get` 优先 + 持久化 `delivered` 标记 + 启动/每 10s 重放未投递事件。重载后账本 `delivered:true`，漏投事件补投进来源会话。见 `../../20261218/001-回注丢失修复/回注丢失修复.md`。
- **优化修复（2026-12-18）**：单元 `../../20261218/002-优化修复/test-optimizations.mjs` 17/17。覆盖 compose 真换行（去字面 `\n`）、prompt 失败回收孤儿 workspace、现有 pane 不新建 workspace、账本投递标记/重放过滤（working 不重放）、watcher server 宕机退避计数。另：回注 live 优先+失败清缓存、重放 24h 过期（`config.replayMaxAgeMs`）、trust 覆盖现有 pane。见 `../../20261218/002-优化修复/优化修复.md`。
- **团队工位与 CLI（2026-12-20）**：单测 `node --test test/*.test.mjs` 31/31 通过（布局预设、模板、账本 v2、API、`herdr_workstation`、`herdr-team`、多栏工位创建/回滚/追加/汇总）。新增 `top-bottom` 与 `left-right-stack` 内置模板；布局预设按栏位顺序覆盖 left/right，`overrides` 按真实 slot 覆盖；自定义模板保持原 slot 语义以兼容。真实安装重载、面板多栏交互冒烟与边界说明见任务记录 `E:\Desktop\Shared AI\dsh-workspace\dsh插件开发\20261220\002-herdr工位施工\`。
- **团队板 P1（2026-12-20）**：`npm test` 全量 **55/55** 通过，覆盖团队板领域（契约校验、任务依赖/状态机、角色权限、决策与证据、冲突检测、brief/收尾渲染、存储锁与原子写）、`herdr-team` 原生团队板 CLI、DSH 侧 `herdr_workstation`/`herdr_board` 工具与装配、工位创建→团队板→关闭联动、HTTP API 与面板数据；并发用例用 4 个独立进程各对同一团队板写 5 次 `decision_add`，结果为 20 条决策、revision=20、编号连续无丢失。实现与验证记录见任务目录 `E:\Desktop\Shared AI\dsh-workspace\dsh插件开发\20261220\004-P1实施计划\`。
- **团队板 P2/P3（2026-12-20）**：`npm test` 全量 **85/85** 通过（约 22s），覆盖收件箱状态机/租约/确认/重投/幂等/合并窗口/close 后停投、证据门禁各阻断项与显式豁免、`herdr_inbox` 工具与 CLI、API/面板数据与 toolview 卡片渲染。真实面板冒烟用临时只读夹具（不建 workspace、不启 agent）在 `127.0.0.1:55649` 实测「Herdr 团队工作台」显示收件箱统计（临时板无真实 pane/Lead 来源，17+ 次投递均按预期进入失败重试并保留原因）以及 `ready/waived/blocked/missing_evidence` 四种门禁状态；冒烟后临时板已 close 并删除，脚本和记录在 `E:\Desktop\Shared AI\dsh-workspace\dsh插件开发\20261220\006-团队板卡片与提醒方案\smoke-fixture.mjs`。本轮只做确定性/冒烟验证，未进行真实 blocked 长跑，也未触发 mock 之外的副作用。
- **四宫格与 Codex/Qwen 适配（2026-12-20，晚）**：`npm test` 全量 **92/92** 通过（约 27s），新增 `four-grid` 布局、`overrides` 与 Codex 项目信任/启动参数、Pane 启动回退和 Codex 自动 Enter 的确定性测试。真实冒烟：Qwen 新工位 `startAgentWithRetry` 42.4s 就绪→`cli.prompt` pane 回退→spinner→`QWEN_START_OK`；Codex 新工位 `startAgentWithRetry` 13.8s 就绪→自动提交→`CODEX_ADAPTER_OK`；Codex 长任务观察 Herdr 状态 working 约 23s 后 idle 并出现 `CODEX_LONG_OK`。探测用工作区均已关闭，脚本与日志留在 `E:\Desktop\Shared AI\dsh-workspace\dsh插件开发\20261220\008-协作体验共创\`（`.qwen-*`、`.codex-*`）。**未做到**：没有用真实四个 agent 同时长跑四宫格；Codex/Qwen 的 TUI 首启提示文案随版本可能变化，若超时应看该 pane 实际屏幕。
- **协作页可读性与操作区优化（2026-12-21）**：`npm test` 全量 **99/99** 通过；新增分组重排、待办卡、证据按需展开、可读标题与顶部避让的实现与测试。真实 DSH GUI（Chromium 1280×800，`127.0.0.1:55649`）重载后验证：页头位于 y58–85，避让 `dsh-plugin-dock` 顶栏；待我处理 4 张门禁阻断卡前置，旧脏数据标题显示为 `T-001 · 红队挑刺者` 且悬浮可看完整原文；工位卡双列（两列各 469px），高级区默认折叠，新建工位表单默认仅 2 个输入；点「查看证据」后按需出现证据、再点可收起。脚本、截图与 JSON 记录在 `E:\Desktop\Shared AI\dsh-workspace\dsh插件开发\20261220\009-工位可读性与操作区优化\`。本轮为只读展示与页面交互验证，未创建/关闭工位或发送消息。

## 设计决策

- **blocked 审批走工具而非 actionCards UI 卡**（用户已确认接受此方案收尾 M2）：`actionCards` 服务属 `@deepseek-ai/dsh-personalized-recommendations` bundle，本 profile **未安装/未启用**；且其卡片与 `propose_action` 工具调用生命周期深绑定（`callId: ToolCallId`），不适合 Watcher 异步检测 blocked 的场景。blocked 审批已由 `[herdr-event] blocked` 回注 + `herdr_respond`（confirm 门禁）+ 面板批准按钮实现，功能等价且更契合事件驱动模型。故 actionCards UI 卡列为**可选后续**，不强行接入。
- **workspace 隔离优于 pane split**：`pane split` 会切割用户当前聚焦 pane（侵入）；`workspace create --no-focus` 干净隔离、不抢焦点。
- **配置经 `apply(ctx, config)` 第二参**：cordis 的 `ctx.config` 受 inject 门禁且宿主无 `config` 服务（inject 'config' 会 pending），故用函数插件第二参接收配置。`config.standingInstructions` 覆盖每次分派前置的 DSH 约定（省略=内置默认，空串=关闭）；`config.autoTrustWorkspace`（默认 true）控制 claude 新目录预信任；`herdrPath/timeoutMs` 同理由第二参读取。
- **约定注入（standing instructions）**：每次分派在 prompt 前自动前置 DSH 工作区约定摘要（两层 yyyymmdd/NNN-简述 文件夹编排、遵守 CLAUDE.md/仓库约定、完成汇报+副作用先询问），使 herdr agent 遵守 DSH 习惯。单咽喉在 `createDispatcher` 的 `compose()`，工具/命令/面板共用；账本存原始 prompt。
- **P2 收件箱独立于团队板 revision**：`inbox.json` 与 `board.json` 同目录但独立文件，共用每团队锁；投递/确认/重投不改变团队板 `revision`，避免后台 worker 造成乐观并发冲突。事件在团队板写成功后提交，投递失败只重试并保留原因，不回滚已提交的团队板写入。
- **P2 提醒文案与幂等**：合并窗口按收件人聚合，文案带稳定 `deliveryId` 与可复制回执；`(eventId, slot)` 唯一，ack 为终态、重试有租约保护。Herdr 无真实 `paneId`/Lead 来源会话时明确失败并保留在收件箱，不假设一定能唤醒。
- **P3 门禁保守且可审计**：没有明确 `pass` 等同于未通过；`fail`/`unknown` 阻断；只有 `overrideReason` 能豁免并写入 `kind:"waiver"` 验收记录和 `gate_waived` 事件；证据陈旧只告警不阻断，避免正常演进被历史契约版本卡死。仍未实现自动文件锁与成员强认证。

## 待办（可选增强）

- 若未来 profile 启用 actionCards，可评估为 blocked 增加 UI 审批卡（需 propose_action 工具调用支撑）。
- live blocked 触发测试（需一个真实会阻塞等待批准的 agent）与真实多 agent 的 P2/P3 长跑验收；目前已做的是确定性单测与临时只读面板冒烟。
- 后续路线图里的质量度量/试点、按栏位动态布局、成员强认证与强制文件锁；P1–P3 已落地，但成员身份与写入范围仍是流程约束，不能阻止绕过团队板直接改文件。
