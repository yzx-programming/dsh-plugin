# dsh-feishu 设计提案 v2（飞书 ↔ 本地 DSH 打通，ACP bridge 模式）

> 状态：提案，待用户确认推进方式。取代 v1 纯传输设计——用户真实意图是打通飞书 CodeM 与本地 DSH（@智能体调用本地 DSH 实时对话）。

## 调研结论

- **lark-acp**（github.com/4t145/lark-acp，MIT，npm @4t145/lark-acp）：飞书自建 app + WSClient 长连接（im.message.receive_v1 + card.action.trigger），agent 侧命令 spawn（--agent claude 或自定义 {command,args,env}），任何 ACP agent 可接；会话按 chat 映射持久化；输出增量渲染进单卡片（im:message:update + cardkit，合并防轰炸，emoji 进度，取消按钮）；权限卡片选择。scope：im:message:send_as_bot、im:message:update、cardkit:card:write、im:resource。
- **DSH ACP**（dsh-acp/README.zh.md）：`dsh --profile acp` stdio ACP v1；session/new(cwd+mcpServers)、session/prompt、session/update（串行流式）、session/request_permission、session/cancel、set_config_option(model/reasoning)。**ACP 不暴露 agentPreset**。
- **CodeM**（codem.feishu.cn）：飞书托管原生研发智能体，未证实支持接本地自定义 ACP agent。接本地 DSH 走自建 bot+bridge（@bot 触发）。

## 推荐路径

仿 lark-acp 写 dsh-feishu 插件，agent 侧用 **DSH 宿主内进程**（in-process）而非 spawn 独立 ACP 进程：
- 直接用 ctx.agents.create + agentPresets.mount + agent.followup（ai-workbench agent-bridge 已验证），**能按业务模块选 agentPreset**（独立 ACP 进程做不到）。
- 流式 ctx.on('session/event',{global:true})（assistant/message、tool/call、turn/end）→ 飞书卡片增量更新。
- 与 ai-workbench **共用一条飞书长连接**（采集+待办闭环+对话桥统一 owning），根治同 app 多连接互抢。

快速验证原型：lark-acp + `dsh --profile acp`（config agents {command:"dsh",args:["--profile","acp"]}），半天跑通；但独立进程、无 preset、不集成 ai-workbench。正式方案用 in-process 插件。

## 插件架构（E:\Desktop\dsh-wallpapers\dsh-plugin\dsh-feishu）

```
package.json / cordis.patch.yml   # insert id dsh-feishu
index.js          # inject ['webServer','credentials','agents','agentPresets','sessionQuery']；provide ctx.feishuChannel
lib/channel.js    # 唯一 WSClient：im.message.receive_v1 + card.action.trigger；sendText/sendCard/updateCard
lib/bridge.js     # chat/thread→DSH session 映射 + 预设路由 + agent.followup + session/event 流式→卡片
lib/credentials.js# ctx.credentials vault
client.js         # 设置页：凭证/连接状态/群→业务预设映射/权限自检
```

## 完整链路（@智能体→DSH→实时卡片）

1. 飞书群 @bot → im.message.receive_v1 → channel 拍平消息。
2. bridge 按 chatId 查/建 DSH session（映射持久化 ~/.dsh/dsh-feishu/sessions.json）；按群→业务模块映射选 agentPreset（复用 ai-workbench group-classes/moduleOfChat）；agents.create({sessionId,meta:{cwd,agentPreset}}) + agentPresets.mount + agent.followup。
3. session/event 流式（thought/工具/正文）→ 节流增量 updateCard（单卡片合并防轰炸，emoji 进度，取消按钮）；turn/end 定稿。
4. session/request_permission / userQuestions → 卡片按钮选择 → card.action.trigger 回传 → 答 permission/继续。
5. 取消按钮 → agent.cancel。

## 对外服务 ctx.feishuChannel（供 ai-workbench 复用）

sendText/sendCard/updateCard/onMessage/onCardAction/getToken/state/setCredentials。ai-workbench 删 notify-bot.js，采集订阅 onMessage、闭环订阅 onCardAction，不再自起 WSClient。

## 凭证/权限/部署

- 飞书自建 app（独立于 im-connect，或卸 im-connect 后用其 app）；scope：im:message:send_as_bot、im:message:update、cardkit:card:write、im:resource、im:chat:readonly、contact:user.base:readonly；事件 im.message.receive_v1（群消息需「接收群聊所有消息」）+ card.action.trigger；长连接模式。
- 凭证 ctx.credentials vault；profile link dsh-feishu + bundles，pnpm install，重启宿主。
- 卸载 im-connect（原子切换：停 im-connect→起 dsh-feishu，同 app 仅一条长连接）。

## 与 ai-workbench 关系

dsh-feishu 取代 notify-bot.js + 吸收 feishu.js 长连接/发送层；ai-workbench 保留分诊/待办/事项/模块/分类，改订阅 feishuChannel。对话桥（bridge）新增：飞书直接驱动 DSH 会话（带预设、流式卡片），与待办闭环共用 session/event 捕获。

## 风险

- 流式→卡片频率：im:message:update 有限流，节流 500ms~1s 合并增量（参考 lark-acp 单卡片合并）。
- preset 路由：in-process 才能按业务选预设。
- CodeM 托管接本地 agent 未证实，走自建 bot+bridge。
- 同 app 单连接：im-connect 必须停/卸，迁移原子。
- lark-acp pre-1.0 字段可能变，仿其模式而非强依赖其库。

## 来源

- lark-acp: https://github.com/4t145/lark-acp
- CodeM: https://project.feishu.cn/home/news/feishu-codem
- Claude Code/Codex 接飞书: https://www.feishu.cn/content/article/7647408304896953549
- 飞书 CLI: https://www.feishu.cn/feishu-cli
- Kiro+ACP: https://aws.amazon.com/cn/blogs/china/using-kiro-cli-agent-client-protocol-build-ai-chat/
- DSH ACP: 本地 dsh-acp/README.zh.md