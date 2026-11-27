# 飞书交互卡片闭环重设计（v0.10）

> 状态：实施中。用户已确认：独立通知 bot + 点按钮即验收发回。
> 取代旧「自动处理 + 文本回复 1/2」闭环（该链路失败且卡片无交互）。

## 目标流程

1. 待办生成 → 独立通知 bot 发**交互卡片**到待办群（按钮：去完成 / 忽略）。
2. 点「去完成」→ bot 长连接收 card.action.trigger → 宿主按 todo.module 取预设（qhr-issue / quectel-platform）→ 生成待开请求（含 AI 提示词）。
3. workbench 客户端取待开请求 → `sessions.create` 在对应业务工作区开新会话 → `agentPresets.select(sessionId, preset)` 挂预设 → `uiWorkspace.openSession` 打开 → `conversation.input.for(ctx).setDraft(提示词)` + `focus()` 预填聚焦 → 用户在 DSH UI 确认发送。
4. 宿主全局 `session/event` 监听该会话 turn/end → 发**完成卡片**（按钮：已处理 / 使用AI回答 / 重新处理 / 忽略）。
5. 点「已处理」（问题类）→ 验收通过 → 发回原群 **@原人** / 私聊发原人 → 待办标 done。
   点「使用AI回答」（询问类）→ 发 AI 回答给原用户/群 → 待办标 done。
   **点按钮即验收发回，不点不发。**

## 关键技术结论（已验证）

- 开会话：`RUNTIME.sessions.create({workspaceId,cwd,sessionId})→{sessionId}`（无 preset 参数）。
- 挂预设：客户端 RPC `ctx.remote.agentPresets.select(sessionId, presetId)`。
- 预填：`RUNTIME.uiConversation.binding(sessionId)` 取 session ctx → `ctx.conversation.input.for(ctx).setDraft(text)` + `.focus()`；自动发用 `.submit()`/`conversation.send`。需注入 `conversation` 服务。
- 卡片回调：**必须独立 bot app**（im-connect 不暴露服务、同 app 多 WSClient 互抢事件）。workbench 用 config.credentials 的独立 appId/appSecret 跑 `sdk.WSClient` + `EventDispatcher.register({'card.action.trigger'})`。
- 完成通知：`ctx.on('session/event',…,{global:true})` turn/end，按闭环 tracked sessionId 匹配。
- SDK：@larksuiteoapi/node-sdk@1.77.0，插件需自装依赖（symlink realpath 解析不到 profile）。

## 状态机

`notified → opening → running → review → sent | dismissed`
- notified：卡片已发，等去完成/忽略。
- opening：去完成已点，待客户端开会话预填（pendingOpen）。
- running：客户端已 track sessionId，等用户在 UI 发送并跑完（turn/end）。
- review：完成卡片已发，等已处理/使用AI回答/重新处理/忽略。
- sent：验收发回成功，todo done。dismissed：忽略。

## 文件与任务

- **N1 通知 bot 基础设施**：新建 lib/notify-bot.js（独立 WSClient + 卡片发送 + card.action.trigger 分发 + 生命周期）；package.json 加 @larksuiteoapi/node-sdk 依赖并安装；config 加 notifyAppId/notifyAppSecret（独立 bot 凭证）+ 配置 UI；api.js 接线启动/停用。
- **N2 宿主闭环重写**：action-loop.js 新状态机；api.js 替换旧 notifyTodo/startAction/finishAction/scanLoopReplies 为卡片回调驱动（notifyTodo 发交互卡、/loop/pending 待开请求、/loop/track、global turn/end 完成卡片、/loop 回调推进、send-back @人）；移除旧文本回复扫描。
- **N3 客户端开会话**：client.js 注入 conversation/uiSession；轮询 /loop/pending → sessions.create + agentPresets.select + openSession + 等 binding ready + setDraft + focus → /loop/track；闭环 UI 状态胶囊适配新状态。

## 风险与约束

- 独立 bot 需用户新建飞书 app + 配 credentials（一次性）；未配则闭环不发卡（降级提示）。
- setDraft 需 binding 物化（openSession 后等 ready）。
- 预设 select 在 create 之后；客户端创建避免与宿主双重建会话。
- @原人：send-back 用 im/v1/messages text 含 `<at user_id=...>` 或 reply mentions；私聊 receive_id_type=open_id。
- 性能：bot 长连接常驻（unref）；/loop/pending 短轮询仅面板打开时；卡片回调即时推进。