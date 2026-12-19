# dsh-herdr-orchestrator

在 DeepSeek Harness（DSH）桌面端的会话窗口里，通过聊天把任务分派给 **Herdr**（coding agent 终端复用器）管理的其他 agent，跟踪状态、把事件回注原会话、并经用户确认批准它们的输入。

> 与已禁用的 `dsh-herdr`（github:kilbertert，PTY 终端嵌入）不同：本插件不做终端嵌入，而是做**编排**——聊天分派 + 任务账本 + 事件回注 + 控制台面板 + `/herdr` 命令。

## 功能

- **聊天分派**：`herdr_dispatch` 工具。不带 `target` 新建隔离 workspace（`--no-focus`，不抢用户焦点）并启动 agent；带 `target`（如 `wM:p3`）分派到现有 pane。**目录一致性**：新 agent 的工作目录默认取来源 DSH 会话的当前工作目录（`workingDirectory.get(session)`），可用 `cwd` 显式覆盖。
- **每次询问门禁**：所有副作用工具（dispatch / respond / server start·stop）先经用户确认。Web GUI 下插件根上下文的内置 `ask` 会被拒，此时工具返回 `needsConfirmation`，由调用 agent 用它自己的 `ask_user_question` 征得同意后以 `confirmed:true` 重调。
- **事件回注**：Watcher 轮询 `agent_status`（2.5s），状态变化（working/blocked/done/failed）以 `[herdr-event]` 消息 `followup` 回原会话。回注目标优先用分派时缓存的 agent，重载/重启后回退 `agents.get(sessionId)` 现取；事件带持久化 `delivered` 标记，未投递的终态/blocked 事件在启动与每 10s 重放补投（修复重载/重启丢回传）。
- **任务账本**：持久化到 `~/.dsh/herdr/tasks.json`，重启后恢复监控。
- **名册提示**：`systemPrompt.section` 注入 Herdr 编排说明，让模型知道可用工具。
- **`/herdr` 命令**（UI 侧入口）：`list | tasks [active] | dispatch <prompt> [--kind --cwd --title --target] | read <target> | server status|start|stop | help`。人类亲自输入命令即确认。
- **Herdr 控制台面板**：侧栏「Herdr 编排」入口 + 主面板（server 状态/一键启停、快捷分派表单、agent 名册、任务账本、输出预览、批准按钮）。
- **toolview 任务卡**：`tool.call.toolview` 按工具名渲染 herdr 工具调用为任务卡片。
- **server 安全**：只停止由本插件启动的 server（`selfStarted`），绝不杀用户自有 server。

## 架构

```
lib/cli.js       HerdrCli      execFile 调 herdr.exe，解 {result}/{error} JSON 信封；PIPE_DENIED 映射 error 5
lib/server.js    ServerManager 三态生命周期 probe/ensureRunning/start/stop；仅停自启 server
lib/ledger.js    TaskLedger    任务账本（状态机 dispatching→working/blocked/done/failed/cancelled）
lib/watcher.js   Watcher       轮询 agent_status，状态变化 emit 回注
lib/dispatch.js  createDispatcher 分派核心（工具与面板共用）；新 target 用 workspaceCreate + startAgent（含 shell 竞态重试）；cwd 默认 resolveCwd(sid)=会话目录；claude 新目录先预信任
lib/trust.js     ensureClaudeTrust 预置 ~/.claude.json projects[cwd].hasTrustDialogAccepted，避免 TTY 信任对话框（默认 No,exit）导致 agent 退出
lib/tools.js     createTools   6 个聊天工具 + confirm 门禁 + origin 捕获
lib/command.js   registerHerdrCommand  /herdr 人类命令（commands 服务）
lib/api.js       registerHerdrApi      /herdr-orchestrator/api/* 本机 HTTP 路由（面板用，回环信任）；/sessions 仅读账本按会话汇总活跃任务
lib/index.js     apply         装配；inject=['webServer','agents','tools','commands','workingDirectory']；resolveCwd 读会话目录
client.js        浏览器半边     Herdr 控制台主面板 + 侧栏入口 + toolview 任务卡 + 会话行"herdr 在工作"标识（手写 CJS factory）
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

**改宿主代码后重载**：`plugin_manager set_plugin target="include:herdr-orchestrator" enabled=false` 再 `enabled=true`。cordis 重新 import 会加载新代码（已验证 `/herdr` 命令注册生效）。客户端面板改动需 `pnpm run dev:web` watcher 或重建 Web artifacts 后刷新 GUI。

## 关键约束

- **沙箱权限**：herdr 命名管道在 DSH workspace 沙箱下被拒（Windows error 5）。所有 herdr 调用需会话以 **danger-full-access** 运行。插件不自行提权，管道不可达时给出明确错误。
- **shell 竞态**：`workspace create` 后 root pane 的 shell 需 1–3s 才就绪，`agent start` 过早会报 `not an available shell`。dispatch 对此退避重试最多 10×1s，失败则清理 workspace。
- **agent kinds**：`claude/codex/gemini/qwen/pi/...`（herdr `agent start --kind`，无 shell）。
- **Claude 信任对话框**：Claude Code 在 TTY（herdr pane）对未信任目录弹「是否信任此文件夹」且默认 **No, exit**；无人应答的分派会选 No 而退出→失败。修复：分派前 `ensureClaudeTrust(cwd)` 预置 `~/.claude.json` 的 `projects[<正斜杠cwd>].hasTrustDialogAccepted=true`（读改写保留其余字段、原子写、不抛错）。仅 kind=claude 且新建 workspace 时执行；`config.autoTrustWorkspace=false` 可关闭。

## 验证证据

> 插件源码已迁移到 `E:\Desktop\Shared AI\dsh-plugin\dsh-herdr-plugin`；下列历史验证文档留在旧工作区 `E:\Desktop\Shared AI\dsh-workspace\dsh插件开发\`，文中的相对路径以该工作区根目录为准。

- **M0 连通性**：见 `../M0-连通性验证.md`。
- **M1 确定性冒烟**（真实 server）：workspaceCreate→startAgent(claude)→prompt「只回复收到」→claude 回「收到」→watcher working→done→emit→ledger 持久化→workspaceClose。`RESULT: PASS`。
- **shell 竞态修复后端到端**：dispatch 13.6s（含重试）→`wZ:p1`→emit done→claude 回「收到，herdr 编排链路正常」→close。`RESULT: PASS (done + emit)`。
- **目录一致性**：单元测试 `../003-agent目录一致/test-cwd.mjs` 5/5（默认=会话 cwd、显式 cwd 优先、降级 undefined）。真实分派验证：本会话（cwd=`E:\Desktop\Shared AI\dsh-plugin`）分派→`w11:p1`，`herdr pane get w11:p1` 返回 `cwd:"E:\Desktop\Shared AI\dsh-plugin"`，与会话一致；验证后 close w11。
- **真实 GUI 聊天分派**：`herdr_dispatch`（confirmed:true）→新建隔离 workspace→claude 执行→`[herdr-event]` done 回注本会话（事件在回合结束后投递，属正常时机）。
- **`/herdr` 命令**：GUI 输入 `/herdr` 自动补全显示「指令 herdr」；`/herdr list` 经 command-feedback 返回「herdr agent 名册（3）：wM:p3 [done] claude …」。
- **`/herdr` handler 隔离测试**：`../test-command.mjs` 11/11 子命令路由正确（含引号 prompt 解析、origin 捕获、server stop 安全）。
- **面板**：侧栏「Herdr 编排」入口 + 主面板渲染（server 状态、名册、账本、快捷分派）截图核实。
- **会话行工作标识（v2）**：`sidebar.session.row.leading`（行首状态色点）+ `sidebar.session.row.trailing`（状态文字）双 slot + `/sessions`（仅账本，含最近 200 条全状态）。文字含 `herdr代理中/待批准/已完成/失败/已取消`，终态保留不消失。宿主 leading 格固定 16px 只放色点，可读文字置于行尾状态位。见 `../006-会话工作标识/会话工作标识.md`。
- **约定注入**：单元 `../004-约定注入/test-preamble.mjs` 8/8；真实分派 `w12:p1` 创建文件落在 `20261217/005-hello-herdr/hello-herdr.txt`（遵守两层编排，NNN=005=最大+1），agent 明确回复"按 DSH 的两层结构放进任务文件夹"。见 `../004-约定注入/约定注入验证.md`；验证后 close w12 并清理。
- **信任对话框修复**：单元 `../005-信任对话框修复/test-trust.mjs` 9/9（临时 HOME，不触真实配置）。真实分派到**未信任新目录** `20261217/005-信任对话框修复`→`w15:p1`，claude 无信任弹窗、回「收到，信任修复验证」done；核对 `~/.claude.json` 该目录键 `hasTrustDialogAccepted:true`；验证后 close w15。见 `../005-信任对话框修复/信任对话框修复.md`。
- **回注丢失修复**：跨夜任务 done 事件因宿主重启丢回传；改为 live `agents.get` 优先 + 持久化 `delivered` 标记 + 启动/每 10s 重放未投递事件。重载后账本 `delivered:true`，漏投事件补投进来源会话。见 `../../20261218/001-回注丢失修复/回注丢失修复.md`。
- **优化修复（2026-12-18）**：单元 `../../20261218/002-优化修复/test-optimizations.mjs` 17/17。覆盖 compose 真换行（去字面 `\n`）、prompt 失败回收孤儿 workspace、现有 pane 不新建 workspace、账本投递标记/重放过滤（working 不重放）、watcher server 宕机退避计数。另：回注 live 优先+失败清缓存、重放 24h 过期（`config.replayMaxAgeMs`）、trust 覆盖现有 pane。见 `../../20261218/002-优化修复/优化修复.md`。

## 设计决策

- **blocked 审批走工具而非 actionCards UI 卡**（用户已确认接受此方案收尾 M2）：`actionCards` 服务属 `@deepseek-ai/dsh-personalized-recommendations` bundle，本 profile **未安装/未启用**；且其卡片与 `propose_action` 工具调用生命周期深绑定（`callId: ToolCallId`），不适合 Watcher 异步检测 blocked 的场景。blocked 审批已由 `[herdr-event] blocked` 回注 + `herdr_respond`（confirm 门禁）+ 面板批准按钮实现，功能等价且更契合事件驱动模型。故 actionCards UI 卡列为**可选后续**，不强行接入。
- **workspace 隔离优于 pane split**：`pane split` 会切割用户当前聚焦 pane（侵入）；`workspace create --no-focus` 干净隔离、不抢焦点。
- **配置经 `apply(ctx, config)` 第二参**：cordis 的 `ctx.config` 受 inject 门禁且宿主无 `config` 服务（inject 'config' 会 pending），故用函数插件第二参接收配置。`config.standingInstructions` 覆盖每次分派前置的 DSH 约定（省略=内置默认，空串=关闭）；`config.autoTrustWorkspace`（默认 true）控制 claude 新目录预信任；`herdrPath/timeoutMs` 同理由第二参读取。
- **约定注入（standing instructions）**：每次分派在 prompt 前自动前置 DSH 工作区约定摘要（两层 yyyymmdd/NNN-简述 文件夹编排、遵守 CLAUDE.md/仓库约定、完成汇报+副作用先询问），使 herdr agent 遵守 DSH 习惯。单咽喉在 `createDispatcher` 的 `compose()`，工具/命令/面板共用；账本存原始 prompt。

## 待办（可选增强）

- 若未来 profile 启用 actionCards，可评估为 blocked 增加 UI 审批卡（需 propose_action 工具调用支撑）。
- live blocked 触发测试（需一个真实会阻塞等待批准的 agent）。