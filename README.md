# dsh-feishu

DSH 的飞书专属通道插件：**整个宿主里唯一的一条飞书长连接**——收消息（`im.message.receive_v1`）、收卡片按钮回调（`card.action.trigger`）、发文本/卡片/更新消息，全部收在这一处，再以 cordis 服务 `ctx.feishuChannel` 暴露给 ai-workbench 等插件复用。

这样同一个飞书自建 app 只会有一条 WSClient，不会再出现「两个插件各起一条连接互相抢事件」。

## 安装

只装宿主半边（本包声明了 `dsh.bundle.patch`，浏览器半边是设置页插件）：

```jsonc
// ~/.dsh/profiles/<profile>/package.json
{
  "dependencies": { "dsh-feishu": "link:E:/Desktop/dsh-wallpapers/dsh-plugin/dsh-feishu" },
  "dsh": { "profile": { "bundles": [ /* … 原有 … */, "dsh-feishu" ] } }
}
```

然后在该 profile 里 `pnpm install`（或 `dsh plugin --profile <name> add <path>`），**重启宿主进程**。

## 凭证与设置页

落盘在 `~/.dsh/dsh-feishu/config.json`（`{ appId, appSecret }`，仅本机）。有三条路写入：

- 浏览器**设置 → 飞书通道**页（`client.js`，注册在宿主设置的 `settings.section` 槽位）：连接状态、凭证、默认预设/工作区/模型、以及 bot 已加入的每个群的独立覆盖；保存后自动生效；
- 本机接口 `POST http://127.0.0.1:<port>/dsh-feishu/api/credentials`，body `{ "appId": "...", "appSecret": "..." }`（只回状态，不回显 secret）；
- 直接编辑该 JSON。

设置页不需要重新打包：`dsh.client.platform = web`，`client.js` 是手写
`window.__ModuleLoader__.load` 的 CJS 包，样式只用 `--dsw-alias-*` 主题变量。

## 本机 API（仅 127.0.0.1）

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/dsh-feishu/api/state` | `{ ok, configured, connected, error, botOpenId }` |
| GET | `/dsh-feishu/api/meta` | `{ ok, presets, workspaces, models, defaultSelection, bridgeConfig }`（设置页首屏数据） |
| GET | `/dsh-feishu/api/chats` | `{ ok, chats: [{ chatId, name, memberCount }] }`，bot 已加入的群（`im/v1/chats` 分页） |
| POST | `/dsh-feishu/api/credentials` | 校验并落盘凭证 → 重启连接 → `{ ok, state }` |
| POST | `/dsh-feishu/api/restart` | 用当前凭证重启连接 → `{ ok, state }` |
| POST | `/dsh-feishu/api/bridge` | `{ chats?, defaults? }` 合并写入 bridge 段并热重载 → `{ ok, bridgeConfig }` |

`/meta` 各项独立降级：`agentPresets.list()` 拿不到就空预设；工作区来自宿主
`workspaceRegistry.list()`（没有则空）；`models` 来自 `llm.listProviders()/listModels()`
（单个 provider 目录失败时保留名字、模型留空），另附 `agentDefaultModel.currentSelection()`
作为宿主默认模型。`/bridge` 的 `chats` 按 chatId 合并（`null` 删除该群覆盖，
`workspace` 是 `cwd` 的别名，空字符串清除字段），校验失败返回 400 且不落盘。
写接口都做本机回环校验，响应不回显 secret。

## 对外服务 `ctx.feishuChannel`

| 成员 | 说明 |
| --- | --- |
| `sendText(chatId, text, opts?)` | 发文本；`opts.replyToMessageId` 回复某条消息，`opts.thread` 回复到话题 |
| `sendCard(chatId, card, opts?)` | 发交互卡片（`card` 是卡片 JSON 对象），opts 同上 |
| `sendFile(chatId, { buffer, name }, opts?)` | 上传并发**文件**消息：`file_type` 按扩展名映射（pdf/doc/xls/ppt/mp4/opus，其余一律 `stream`，md/txt/csv 走这条）；空文件 / >30MB 抛错；返回 messageId |
| `sendImage(chatId, { buffer, name }, opts?)` | 上传并发**图片**消息（`im.image.create` + `msg_type:'image'`）；空图 / >10MB 抛错；返回 messageId |
| `fileTypeOf(name)` | 扩展名 → `im.file.create` 的 `file_type` 映射（导出给调用方预判） |
| `sendMarkdownDoc(title, markdown, opts?)` | md → 飞书云文档：`docx.document.create` → `document.convert` → `documentBlockChildren.create`（创建块，普通块首选；表格等容器块或创建块失败时用 `documentBlockDescendant.create`），返回 `{ documentId, url }`；失败抛错（错误带 code/log_id/请求摘要，调用方降级发文件） |
| `supportsDocx()` | 当前 SDK 是否带云文档接口 |
| `docUrl(documentId, domain?)` | 云文档链接（企业域名取 `tenant.query`，拿不到用 `open.feishu.cn`） |
| `updateMessage(messageId, { text })` | 更新已发送的文本消息 |
| `updateCard(messageId, card)` | 更新已发送的卡片（`im.message.patch`，整卡替换，也是流式失败时的降级路径） |
| `updateCardRobust(messageId, card, opts?)` | 交互卡片更新：先 patch，失败自动降级 `cardkit.card.idConvert` + `card.update`（1.0 → 2.0 包装）；两条都失败抛错 |
| `createStreamCard(chatId, cardJson, opts?)` | 创建 CardKit 卡片实体并发消息，返回 `{ messageId, cardId }`；cardJson 须为卡片 JSON 2.0 |
| `streamCardText(cardId, elementId, text, sequence)` | 流式写全量文本（打字机效果），`sequence` 每卡严格递增 |
| `updateStreamCard(cardId, cardJson, sequence)` | 整卡刷新卡片实体（收尾换 header 颜色用） |
| `closeStreamCard(cardId, sequence, summary?)` | 结束流式（`streaming_mode:false`），必须调用 |
| `supportsStreamCard()` | 当前 SDK 是否支持 CardKit 流式（版本过旧为 false） |
| `onMessage(fn)` | 订阅消息（拍平后的稳定形状），返回取消订阅函数 |
| `onCardAction(fn)` | 订阅卡片按钮回调，返回取消订阅函数 |
| `downloadResource(messageId, fileKey, type)` | 下载消息里的图片/文件，返回 `{ buffer, contentType }`；`type` 为 `'image'` / `'file'` |
| `getMessage(messageId)` | 读一条消息（含原始 content JSON 与 media、parent/root/thread），用于取被引用消息的附件 |
| `listMessages(chatId, { limit?, startTime?, endTime? })` | 读会话最近消息（`im.message.list` 按时间倒序，结果升序返回），群聊上下文用 |
| `getClient()` | 底层 SDK Client（未连接为 null） |
| `getBotOpenId()` | bot 自己的 open_id（识别 @机器人） |
| `state()` | `{ configured, connected, error, botOpenId }` |
| `restart()` | 用已落盘凭证重启连接 |
| `setCredentials({ appId, appSecret })` | 校验并落盘凭证 → 重启连接 |
| `clearCredentials()` | 清除凭证并断开连接 |
| `setPresetResolver(fn)` | 对话桥的预设/工作目录/模型路由（见下文） |
| `setExperienceResolver(fn)` | 历史经验召回：@bot 对话前 `fn({ text, chatId, chatName, module, limit })` → 经验数组（见下文） |
| `setExperienceRecorder(fn)` | 经验沉淀：回答定稿后 `fn({ chatId, chatName, sessionKey, sessionId, question, answer, module, preset })`（见下文） |
| `bridgeStatus()` | 对话桥运行状态 |

群名来源：飞书消息事件不带群名，bridge 只从 `listChats()` 成功后缓存的群里取（也可调用 `bridge.rememberChatName(chatId, name)` 主动登记）；
拿不到时 `chatName` 为空串，由工作台按 `chatId` 映射业务模块。

消息回调形状：

```js
{ messageId, chatId, chatType: 'group' | 'p2p',
  sender: { id, open_id, sender_type },
  text, msgType, mentions, parentId, rootId, threadId, time,
  content,  // 原始 content JSON（对象）
  media }   // [{ kind: 'image'|'file', key, name, messageId }]（post 富文本会展开）
```

卡片回调形状：

```js
{ action, actionId, value, operator, chatId, messageId }
```

`sendText` / `sendCard` / `updateMessage` / `updateCard` / `updateCardRobust` 在未连接时**直接抛错**，由调用方自己兜（例如记状态、跳过本次发送）。流式卡片四个接口同理。

### 被 ai-workbench 复用（集成说明）

ai-workbench 不再自带通知 bot，改为消费本服务：

- 它**不**把 `feishuChannel` 写进 `exports.inject`（否则没装本插件时整个工作台不加载）；而是在 apply 时用 `ctx.get('feishuChannel')` 取，取不到就监听 `internal/service` 事件 + 定时重试。服务晚到/被替换时它会退掉旧订阅再重订。
- 工作台用它 `onMessage` 把推送消息即时入库（REST 轮询仍保留作补漏），用 `onCardAction` 推进交互卡片闭环，用 `sendCard` 发待办/完成卡片。
- 未装/未连接时工作台全部降级：采集照常，发卡失败只记 `action.error`。
- 它还会通过 `setPresetResolver` 注入业务模块路由：`moduleOfChat(chatId, chatId)` → `{preset, cwd}`，让飞书 @bot 对话按工作台模块选预设；插件停用时注入的 resolver 会被置回 null。
- 同时通过 `setExperienceResolver` 注入历史经验召回：每轮 @bot 对话在提问正文前注入一段
  `【历史经验（仅供参考，可能过时；与当前证据冲突时以当前证据为准）】\n1) [模块/分类] 标题 → 根因：…；解法：…`
  （最多 3 条、约 600 token 封顶、按整条裁剪）；resolver 是同步函数，bridge 侧 `Promise.resolve` 包一层并加
  **500ms 超时**，未注入 / 超时 / 抛错 / `bridge.experience:false` 时一律不注入、不影响本轮。停用时同样置回 null。
  **契约**：`experienceResolver({ text, chatId, chatName, module, limit })` —— `chatId`/`chatName` 供工作台把群映射到
  业务模块（群名来自 `rememberChatName` 登记或 `listChats` 缓存，拿不到是空串）；`module` 是该群显式覆盖
  `bridge.chats[key].experienceModule`（话题条目优先于群条目），未配为空串，由工作台 `moduleOfChat` 自己解析。
- 通过 `setExperienceRecorder` 注入经验沉淀：一轮回答定稿（`turn/end` 后 400ms 稳定、正文非空且 ≥80 字）后回调
  `experienceRecorder({ chatId, chatName, sessionKey, sessionId, question, answer, module, preset })`；
  `question` 是清洗后的原始提问（不含注入的群上下文/历史经验），`answer` 是本轮最终正文。异步、不阻塞、失败静默，
  同一轮只回调一次；`bridge.experienceRecord:false` 或 recorder 未注入时不回调。工作台把它写成
  `source='feishu-bridge'` 的经验，写失败绝不影响对话。停用时同样置回 null。

对应的工作台接口：`GET /ai-workbench/api/notify/state` 转发本服务的 `state()`；`POST /notify/clear` / `POST /notify/restart` 经服务对象调用 `clearCredentials()` / `restart()`（本插件的 HTTP 另有 state/meta/chats/credentials/restart/bridge）。

## 飞书 app 需要的配置

权限（scope）：

- `im:message`（读消息）
- `im:message:group_msg`（读群消息，群聊需在开发者后台勾选「接收群聊中所有消息」）
- `im:message.p2p_msg:readonly`（读私聊消息）
- `im:message:send_as_bot`（以机器人身份发消息）
- `im:message:update`（更新已发消息，流式渲染用；卡片 patch 也走这一权限）
- `im:resource`（读写消息里的图片/文件资源；**上传并发文件/图片消息也用它**，无需额外权限）
- `im:chat:readonly`（读群信息）
- `cardkit:card:write`（卡片实体与流式更新）
- `contact:user.base:readonly`（读用户基础信息，发信人名字）
- `docx:document`（**可选**：把 md 转成飞书云文档时用；创建文档/转换/写块都要它；不开则云文档转换失败、自动降级发 md 文件）

事件订阅（**使用长连接**接收）：

- `im.message.receive_v1`（消息接收）
- `card.action.trigger`（卡片按钮回调）

## 目录

```
index.js           宿主入口：ctx.feishuChannel 服务 + /dsh-feishu/api 本机路由
lib/channel.js     长连接核心：唯一 WSClient、事件拍平、发送、订阅、状态
lib/credentials.js ~/.dsh/dsh-feishu/config.json 的读写（原子写），含 bridge 配置段
lib/sessions.js    ~/.dsh/dsh-feishu/sessions.json：话题 → DSH 会话映射
lib/bridge.js      对话桥：话题/会话映射、串行队列、流式节流、/stop /new、权限卡片
client.js          浏览器设置页（settings.section 槽位：状态/凭证/默认/逐群覆盖）
cordis.patch.yml   bundle patch
dev/bridge-smoke.mjs  对话桥离线冒烟测试（假 channel + 假 ctx，不连飞书）
dev/workspace-attach-smoke.mjs  工作区解析/挂载离线冒烟测试（假 workspaceRegistry）
dev/channel-file-check.mjs  文件/图片发送与 md→云文档的离线校验（假 docx Client）
dev/docx-write-check.mjs    云文档写块契约校验（创建块成功 / 1770001 回退嵌套块 / 都失败 / 图片改写 / 白名单清洗）
dev/attachment-question-check.mjs  附件入会话 + 问答卡片离线校验
dev/quote-context-card-check.mjs  引用/群上下文/交互卡片离线校验
```

## 飞书 @bot 对话

群聊里 @机器人（或私聊直接发消息）即可在宿主进程内起一个真实 DSH 会话，
回答**流式**渲染在话题里（飞书 CardKit 原生打字机效果，对标 CodeM）。

- **群聊**：只有 @bot 才响应；首条回复用 `reply_in_thread` 自动开话题，
  话题根记为 `threadId`（没有则用触发消息的 `messageId`）。
  同一话题里后续消息**无需再 @**，会接进同一个 DSH 会话。
- **私聊**：直接响应，会话按 `chatId`。
- **会话键**：群聊 `chatId + '|' + 话题根`，私聊 `chatId`；
  映射落在 `~/.dsh/dsh-feishu/sessions.json`，重启后优先 `agents.resume`
  恢复同一会话（失败再按同一 id 新建）。
- **流式（CardKit 打字机）**：每轮先 `cardkit.v1.card.create` 创建卡片实体
  （卡片 JSON **2.0**，`config.streaming_mode:true`，markdown 元素 `element_id:'md'`，
  header 标题取 bot 名称、生成中为蓝色），再发消息引用 `card_id`；之后
  `agent/assistant-stream` 的文本增量 + `session/event` 的 `assistant/message`
  累积成**全量文本**，**每 400ms 最多 `cardElement.content` 一次**（平台按前缀差异
  自动做打字机输出）。`turn/end` 时先补最后一次全量文本，再 `card.settings`
  关闭流式（header 换默认色；出错换红色），`sequence` 每卡严格递增、settings 永远最后。
  Markdown 走 markdown 组件的 `lark_md` 能力（`**加粗**`、列表、代码块等由飞书自渲染），
  超长截断并标注。渲染前会去掉开头的「建议会话名称：…」机器标记行（QHR 等预设会输出）。
- **降级链**：`bridge.streaming:false` → 整卡 patch；创建流式卡片失败 → 普通卡片 + 整卡 patch；
  `cardElement.content` 某次失败 → 同一轮剩余更新回退 `updateCard`；patch 再失败 → 补发新卡片。
  降级只记 warn/error，用户无感。
- **工作区**：会话 cwd 命中宿主已有工作区（`workspaceRegistry`）时直接复用，
  否则注册一个（标题取目录名）；会话建/恢复成功后 `attachSession` 挂进去，
  于是出现在 DSH 侧边栏的工作区文件夹里。attach 失败只记 warn 不阻断。
- **并发**：同一话题的消息串行排队，前一轮 `turn/end` 后才投下一条，
  不会让 `followup` 交错；不同话题/会话互不串台（事件严格按 sessionId 过滤）。

### 命令

| 命令 | 作用 |
| --- | --- |
| `/stop` | 取消当前轮（`agent.cancel({ kind: 'user' })`），并丢掉该话题排队中的消息；回复「已停止」 |
| `/new` | 丢弃该话题的会话映射（停掉当前轮、释放旧会话），下一条消息开新会话 |

群聊里发命令也要 @bot（或直接在已有话题里发）。

### 预设 / 工作目录 / 模型路由

`~/.dsh/dsh-feishu/config.json` 增加可选 `bridge` 段（设置页就是写这一段）：

```jsonc
{
  "appId": "...",
  "appSecret": "...",
  "bridge": {
    "defaultPreset": "standard",
    "defaultCwd": "",
    "defaultProvider": "",
    "defaultModel": "",
    "defaultReasoningEffort": "",
    "defaultAsDoc": false,      // 默认是否把 .md 先转成飞书云文档（默认关）
    "defaultDocFolder": "",     // 云文档默认文件夹（folder_token；空 = 机器人空间根目录）
    "chats": {
      "oc_xxx": {
        "preset": "quectel-platform", "cwd": "E:/work", "provider": "deepseek", "model": "deepseek-chat",
        "asDoc": true, "docFolder": "fldcnxxxxx",  // 该群转云文档 + 指定文件夹（留空 = 默认/根目录）
        "experienceModule": "qhr"                  // 该群固定按 qhr 经验库召回/沉淀（覆盖工作台 moduleOfChat）
      },
      "oc_yyy": { "asDoc": false },                // 显式关掉：即使全局开启也不转
      "oc_xxx|om_topicRoot": { "preset": "workbench-analyst" }
    },
    "streaming": true,       // CardKit 原生流式卡片（打字机效果，默认开；false 走整卡 patch）
    "streamDeltas": true,    // 逐字流式（false 则只用 durable assistant/message）
    "showToolStatus": false, // 工具活动时追加「🔧 执行 …」状态行（默认关）
    "approval": true,        // 权限请求发飞书卡片（默认开）
    "questions": true,       // ask_user_question 转发到话题、卡片/文本回答（默认开）
    "sendDeliverables": true, // 是否给飞书桥会话注册 feishu_send_file 工具（按需发文件，默认开）
    "experience": true,      // @bot 对话前召回历史经验注入 prompt（默认开；工作台注入 resolver 后才生效）
    "experienceRecord": true, // @bot 回答定稿后沉淀进经验库（默认开；≥80 字才记，注入 recorder 后才生效）
    "mdAsDoc": false,        // 旧字段：feishu_send_file 的默认 as_doc（仍兼容，defaultAsDoc 优先）
    "maxImages": 4           // 同一消息最多入会话的图片数（默认 4，超出只给文本提示）
  }
}
```

- 预设 / 工作目录：`setPresetResolver` 注入的函数（ai-workbench 可用来按业务模块路由）
  → `chats[sessionKey]` → `chats[chatId]` → `defaultPreset`。
- 模型（provider + model 必须成对）：
  resolver 返回的 `{ provider, model, reasoningEffort }` → 话题条目 → 群条目 →
  `bridge.defaultProvider/defaultModel/defaultReasoningEffort` →
  宿主 `ctx.agentDefaultModel.currentSelection()`。全部拿不到时不会静默建会话，
  而是在话题里回一条「未配置模型：请在 dsh-feishu 配置页选择模型，或在工作台宿主设置默认模型」。

`agents.create` / `agents.resume` 都会带 `agentOptions: { provider, model, reasoningEffort? }`
（重启后恢复旧会话同样需要，否则宿主会报 `has no provider/model`）。
resolver 返回 `{ preset, cwd, provider, model }`（字段可只给其一）或 `null`；为 null 时回落到配置。

```js
ctx.feishuChannel.setPresetResolver(({ chatId, chatType, sessionKey }) =>
  chatType === 'group' ? { preset: 'quoted-module-preset', cwd: 'E:/repo' } : null,
);
```

### 图片 / 文件入会话

飞书里的图片、文件、富文本（post）消息不再丢弃：bridge 下载后写入宿主附件服务
（`ctx.attachments`），以 `{type:'text'}` / `{type:'image', attachment}` /
`{type:'file', attachment}` 内容块投进 DSH 会话（参考 dsh-acp 的批量准入做法）。

- 图片按 `content-type` 映射 png/jpeg/webp/gif 后**批量** `saveImages`（不支持的类型跳过，
  并在正文加一行提示）；批次失败回退逐张 `saveImage`；文件逐个 `saveFile`。
- 飞书把小图识别成 `file` 消息（例如 2.5KB 的 png）时，按 content-type / 扩展名 / 文件头探测，
  是 png/jpeg/webp/gif 就走 `saveImages`（图片块），否则仍按文件块。
- 「引用回复」会拉取被引用消息（`im.message.get`）：其附件一并入会话，正文作为
  「引用：…」一行加在提问前。判定规则：`parentId` 存在且 ≠ 本条 messageId，且 ≠ 本会话
  已知话题根（sessionKey 里 `|` 后面那段）——**等于话题根才算话题续聊**（不拉引用），
  其余都按引用拉取；被引用消息既无附件也无正文时静默跳过。每次判定会打一行
  `[dsh-feishu] 引用判定 messageId=… parentId=… threadId=… rootId=… → quote|topic-continuation|…`
  便于按飞书侧实际字段排查（同一 messageId 只打一次）。
- 下载 / 存储失败、类型不支持、超过 `maxImages`：都不阻断，降级为正文里一行文本提示。
- 需要权限 `im:resource`；同一条消息内图片最多 `maxImages` 张（默认 4，控制 token 成本）。

### AI 生成文件按需发飞书（feishu_send_file）

**不自动发送**：AI 写完 md / 生成报告后不会自己往群里丢文件。只有**用户明确要求**
（「把它发到群里」「发到这个话题」）时，模型才会调用本插件注册的工具 `feishu_send_file`。

- 工具注册在**飞书桥会话的 agent 作用域**（`makeSetup` 里 `agentCtx.tools.register`），
  只对 @bot 开出来的会话可见；DSH 本地会话看不到它，长连接与本地工具集都不受影响。
- 参数：`path`（必填，相对路径按会话工作目录解析；绝对路径必须在该目录内）、
  `message`（可选说明）、`as_doc`（可选，仅 .md 生效；省略时按当前群的配置决定）。
- 行为：图片（png/jpg/jpeg/webp/gif）→ `sendImage`；其余 → `sendFile`；两者都 reply 到
  当前话题（没有进行中的轮次时按该会话的话题根回复，私聊直接发 chatId）。
- **安全校验**（不满足直接抛中文错误，模型据此重试）：必须是普通文件（拒绝目录/符号链接）、
  文件非空、≤30MB、realpath 必须落在该会话 cwd / 已挂载工作区之内。
- **md 转云文档**（可选）：`document.create` → `document.convert`（平台解析 Markdown，支持
  标题/列表/代码块/引用）→ 按文档顺序分段写块：普通块用 `documentBlockChildren.create`
  （创建块，每批 ≤50），表格等容器块用 `documentBlockDescendant.create`（创建嵌套块，
  临时 block_id + children）；创建块失败时剩余段落整体回退嵌套块。成功回一条
  「📄 已生成云文档 + 链接」文本；失败（含未开通 `docx:document`）自动降级为发 md 文件，
  降级结果带 `docError`（code + log_id，便于追查）。
  - convert 返回的是「查询形状」块，写前必须白名单清洗：只留 `block_type` + 该类型的
    业务负载（text/style/elements 等），删掉 `block_id/parent_id/children/comment_ids/
    style.sequence` 等只读字段，表格 `property.merge_info` 与 `table.cells` 也删——
    这些混进去会报 `1770001 invalid param`。
  - 图片在 convert 前被改写成纯文本链接 `[图片：alt](url)`：飞书 Image 块插入后还要
    `drive.media.upload_all` + patch `replace_image`，缺 drive 权限会拖垮整篇写入。
  - 链接域名取 `tenant.query` 的企业域名，拿不到时用 `https://open.feishu.cn/docx/<id>` 兜底。
- **按群控制是否转云文档**：每个群单独开关 + 云文档生成到哪个文件夹（`folder_token`）。
  - 开关：`chats[key].asDoc`（true/false）→ `bridge.defaultAsDoc` → 旧字段 `bridge.mdAsDoc`；
    话题条目（`sessionKey`）优先于群条目，私聊自然只有群条目。
  - 文件夹：`chats[key].docFolder`（话题条目优先）→ `bridge.defaultDocFolder`；空 = 机器人空间根目录。
  - 工具参数 `as_doc` 三态：显式 `true`/`false` 优先；省略时按上面解析出的 asDoc 决定。
  - 文件夹无效/无权限时**重试一次不带 folder_token**（建到根目录），成功则结果里带
    `folderFallback: true` 并在话题里注明；两次都失败才降级为发 md 文件。
  - `folder_token` 取自飞书云空间文件夹链接（`docs/drive` 目录 URL 的 folder 参数）或知识库节点；
    需要应用具备 `docx:document` 权限。配置页「默认设置 → 转云文档」与每个群行的
    「转云文档（跟随默认/开启/关闭）+ 文件夹 token」就是写这几个字段。
- `bridge.sendDeliverables:false` 不注册该工具；`ctx.feishuChannel.sendFile/sendImage`
  仍对外暴露，供工作台等其它插件**手动**发文件。

### 群聊上下文（按需注入）

默认**不带**群上下文——只有消息里明确要求时才拉取：

- **显式指令**：消息文本包含「群消息上下文 / 群聊上下文 / 群上下文 / 读取群消息 /
  看下群消息 / group context / chat context」等关键词时，用 `im.message.list`
  （按 chat_id，时间倒序）拉该群**最近 30 条**，格式化成
  「【群聊上下文（最近 N 条…）】」一节（每行「HH:MM 发送人：内容」）拼在提问前；
  总长超约 6000 字时丢最早的整行。拉取失败静默跳过，不影响本轮。
- 显式请求不设时间窗（用户就是要看历史）。
- 普通提问、新话题首条、续聊都**不会**自动带上上下文。
- 卡片 / 系统消息与当前消息本身会被剔除。
- 需要权限 `im:message`（读历史消息）。

### ask_user_question 转发

宿主里 agent 调 `ask_user_question` 时，bridge 在该会话（`user-questions/request` 瀑布）
注册 answerer（**`prepend: true`**，否则会被其它插件的全局转发桥抢先），把问题发成
话题里的「需要你确认」卡片：

- 每题一组按钮（选项 ≤5 个时）；已答题的按钮收掉并标「✅ 已回答」；多选逐个累积后按
  「完成此题」；底部「按默认继续」把未答题按兜底 custom 收尾。
- 也可在**同话题直接回复序号/文字**：单题回序号或选项文字，多题用「1=选项A；2=自定义文本」；
  该话题有待答题时，文本优先当回答，不再作为新 prompt。
- 8 分钟未回复 / `signal` 中止 / 卡片发不出去：返回兜底答案
  `custom: '用户未回复，请按最可能假设继续并在结论中列出假设'`，每题都有条目。
- 点击有即时反馈：点选项先刷成「⏳ 已选择：…（处理中…）」并收掉按钮，定稿后整卡刷成
  「✅ 已回答 / ✅ 已完成」（header 转绿）。更新走 `updateCardRobust`：`im.message.patch`
  失败时自动降级 `cardkit.card.idConvert` + `card.update`；两路都失败只记 warn，不影响回答。
- 卡片 JSON 都带 `config.update_multi: true`（飞书要求非独享卡片才允许更新）。
  `bridge.questions=false` 可关闭。

### 权限请求

检测到 `approval/request`（宿主挂载 `@deepseek-ai/dsh-user-approval` 时）且
该会话有进行中的轮次，会发一张「允许一次 / 拒绝」卡片回话题；按钮回调经
`card.action.trigger` 回传 `allowed-once` / `rejected`。点击后卡片立刻换成
「✅ 已允许 / ❌ 已拒绝」（header 换色 + 按钮全部 disabled），同样走 `updateCardRobust`。
卡片发送失败或请求信号中止时回退为 `unavailable`，以框架默认策略为准（默认权限策略仍由
host profile 决定，本插件不修改它）。

### 其他接口

`ctx.feishuChannel.bridgeStatus()` 返回
`{ enabled, sessions, active, pendingApprovals, pendingQuestions, defaultPreset, defaultProvider, defaultModel, sendDeliverables, mdAsDoc, routing, stats }`，
便于排查当前桥接状态（`stats` 是累计轮次/回退/异常/按需发文件计数，含 `filesSent/filesFailed`）。
