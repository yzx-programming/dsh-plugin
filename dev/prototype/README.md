# 原型：lark-acp + DSH ACP（飞书 @bot → 本地 DSH 实时对话）

验证「飞书群里 @智能体 → 调用本地 DSH → 流式卡片回传」链路。验证通过后再写正式的 dsh-feishu 插件（in-process + 预设路由 + 与 ai-workbench 共用长连接）。

## 已验证

- `dsh --profile acp` 是可用 ACP v1 agent（initialize 握手返回 protocolVersion 1 + session 能力）。
- lark-acp 0.1.2 已装在本目录 node_modules。

## 准备一个飞书 app（原型专用）

im-connect 还占着现有 app（cli_aa10…）的长连接，**同 app 只能一条长连接**，所以原型用**另一个自建 app**（或临时停 im-connect 飞书接收）。

1. 飞书开放平台 → 创建自建应用 → 拿 App ID / App Secret。
2. 权限管理 → 批量导入：
```json
{"scopes":{"tenant":["im:message","im:message.group_msg","im:message.p2p_msg:readonly","im:message:readonly","im:message:send_as_bot","im:message:update","im:message.reactions:write_only","im:resource","im:chat:readonly","cardkit:card:write","contact:user.base:readonly"],"user":[]}}
```
3. 事件与回调 → 订阅方式选**长连接（WebSocket）**；订阅 `im.message.receive_v1`（接收消息，群消息需开「接收群聊所有消息」）；卡片回调加 `card.action.trigger`。
4. 机器人能力开启；版本管理与发布 → 创建版本 → 设可见范围 → 发布。
5. 把 bot 拉进一个测试群。

## 配置 + 运行

```bash
cd E:/Desktop/dsh-wallpapers/dsh-plugin/dsh-feishu/dev/prototype
# 复制模板填凭证
cp config.template.json config.json   # 编辑 appId/appSecret
# 启动（用本目录 config）
node_modules/.bin/lark-acp --config ./config.json --cwd E:/Desktop/herdr-workspace proxy --agent dsh
```

或免配置直接跑：
```bash
LARK_ACP_APP_ID=cli_xxx LARK_ACP_APP_SECRET=xxx node_modules/.bin/lark-acp proxy -- dsh --profile acp
```

飞书群里 @bot 发「帮我看看当前目录有什么」→ 应看到 DSH 跑起来、流式卡片回传过程结果。

## 离线冒烟（不连飞书）

`node_modules/.bin/lark-acp-mock` 可本地模拟验证 agent 桥接（无需飞书凭证）。

## 验证要点

- @bot 触发 DSH 会话、流式卡片增量更新、取消按钮、权限卡片选择。
- 确认体验后 → 写 dsh-feishu 正式插件（见 ../docs/design.md v2），原子切换 im-connect。

## 注意

- 原型是独立 ACP 进程，**无业务预设路由**（qhr-issue 等）、不与 ai-workbench 集成——这些正式插件才做。
- permissionMode=alwaysAsk：工具执行会弹卡片确认。