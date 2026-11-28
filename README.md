# dsh-feishu

DSH 的飞书专属通道插件：**整个宿主里唯一的一条飞书长连接**——收消息（`im.message.receive_v1`）、收卡片按钮回调（`card.action.trigger`）、发文本/卡片/更新消息，全部收在这一处，再以 cordis 服务 `ctx.feishuChannel` 暴露给 ai-workbench 等插件复用。

这样同一个飞书自建 app 只会有一条 WSClient，不会再出现「两个插件各起一条连接互相抢事件」。

## 安装

只装宿主半边（本包声明了 `dsh.bundle.patch`，`dsh.client` 先留空清单）：

```jsonc
// ~/.dsh/profiles/<profile>/package.json
{
  "dependencies": { "dsh-feishu": "link:E:/Desktop/dsh-wallpapers/dsh-plugin/dsh-feishu" },
  "dsh": { "profile": { "bundles": [ /* … 原有 … */, "dsh-feishu" ] } }
}
```

然后在该 profile 里 `pnpm install`（或 `dsh plugin --profile <name> add <path>`），**重启宿主进程**。

## 凭证

落盘在 `~/.dsh/dsh-feishu/config.json`（`{ appId, appSecret }`，仅本机）。有三条路写入：

- 本机接口 `POST http://127.0.0.1:<port>/dsh-feishu/api/credentials`，body `{ "appId": "...", "appSecret": "..." }`（只回状态，不回显 secret）；
- 直接编辑该 JSON；
- 暂未提供设置页（`client.js` 目前是占位）。

## 本机 API（仅 127.0.0.1）

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/dsh-feishu/api/state` | `{ ok, configured, connected, error, botOpenId }` |
| POST | `/dsh-feishu/api/credentials` | 校验并落盘凭证 → 重启连接 → `{ ok, state }` |
| POST | `/dsh-feishu/api/restart` | 用当前凭证重启连接 → `{ ok, state }` |

## 对外服务 `ctx.feishuChannel`

| 成员 | 说明 |
| --- | --- |
| `sendText(chatId, text, opts?)` | 发文本；`opts.replyToMessageId` 回复某条消息，`opts.thread` 回复到话题 |
| `sendCard(chatId, card, opts?)` | 发交互卡片（`card` 是卡片 JSON 对象），opts 同上 |
| `updateMessage(messageId, { text })` | 更新已发送的文本消息（流式输出用） |
| `onMessage(fn)` | 订阅消息（拍平后的稳定形状），返回取消订阅函数 |
| `onCardAction(fn)` | 订阅卡片按钮回调，返回取消订阅函数 |
| `getClient()` | 底层 SDK Client（未连接为 null） |
| `getBotOpenId()` | bot 自己的 open_id（识别 @机器人） |
| `state()` | `{ configured, connected, error, botOpenId }` |
| `restart()` | 用已落盘凭证重启连接 |
| `setCredentials({ appId, appSecret })` | 校验并落盘凭证 → 重启连接 |
| `clearCredentials()` | 清除凭证并断开连接 |

消息回调形状：

```js
{ messageId, chatId, chatType: 'group' | 'p2p',
  sender: { id, open_id, sender_type },
  text, msgType, mentions, parentId, rootId, threadId, time }
```

卡片回调形状：

```js
{ action, actionId, value, operator, chatId, messageId }
```

`sendText` / `sendCard` / `updateMessage` 在未连接时**直接抛错**，由调用方自己兜（例如记状态、跳过本次发送）。

## 飞书 app 需要的配置

权限（scope）：

- `im:message`（读消息）
- `im:message:group_msg`（读群消息，群聊需在开发者后台勾选「接收群聊中所有消息」）
- `im:message.p2p_msg:readonly`（读私聊消息）
- `im:message:send_as_bot`（以机器人身份发消息）
- `im:message:update`（更新已发消息，流式卡片/文本用）
- `im:resource`（读写消息里的图片/文件资源）
- `im:chat:readonly`（读群信息）
- `cardkit:card:write`（卡片实体与流式更新）
- `contact:user.base:readonly`（读用户基础信息，发信人名字）

事件订阅（**使用长连接**接收）：

- `im.message.receive_v1`（消息接收）
- `card.action.trigger`（卡片按钮回调）

## 目录

```
index.js           宿主入口：ctx.feishuChannel 服务 + /dsh-feishu/api 本机路由
lib/channel.js     长连接核心：唯一 WSClient、事件拍平、发送、订阅、状态
lib/credentials.js ~/.dsh/dsh-feishu/config.json 的读写（原子写）
client.js          浏览器端占位（设置页留给后续任务）
cordis.patch.yml   bundle patch
```

## 后续

对话桥（chat ↔ DSH session 映射、流式卡片）在 `lib/bridge.js` 中新增，本层只提供通道与服务。
