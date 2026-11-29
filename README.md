# AI 工作台（dsh-ai-workbench）

DSH 桌面端的个人工作台：把飞书里的消息按「业务模块」归好、盯出事项和待办，并让 AI 处理完直接答复回原会话；顺带还有会话记录摘要、笔记、保险箱和全局搜索。

## 一、业务模块（热插拔）

- 模块定义在 `~/.dsh/ai-workbench/modules.json`，**每次调用现读，改配置即生效**，不用重启、不用改代码。
- 消息路由三级：显式绑定会话（`chats`）> 会话名关键词（`match`）> 落到 `general`（通用，不出现在模块导航里）。
- 私聊另有 AI 归类：同一个私聊最近 20 条里 ≥60% 归到同一模块，就自动 sticky 绑定；手动绑定永远优先。
- 模块字段：`enabled` 启停、`watchAll` 对绑定群全量收集、`preset` 处理用 agent 预设、`triagePreset` 分析预设（空=用全局）、`provider/model/cwd` 覆盖、`autoTodo` 自动建待办、`items` 事项开关、`loop` 飞书闭环开关。
- 在导航底部「模块管理」里新建模块、绑会话、配通知群，也可以直接手改 `modules.json`。

## 二、双列导航

左侧第一列只放业务线：「业务线」分组下是 **全部** + 各启用模块（QHR/消息中台/…，带未读角标），分组下方是工具项 **搜索 / 笔记 / 保险箱 / 经验库**，底部「模块管理」。

- **全部**：不出第二列，直接显示**概览大屏仪表盘**——统计磁贴（未读/未完成待办/今日到期/P0/事项总数/闭环待处理）+ 业务模块卡片网格（点卡进模块）+ 重要事项面板 + 闭环待处理面板 + 最近会话。
- **具体业务线**：选中后出现第二列子菜单，内容按模块筛选：

| 子菜单 | 干什么 |
| --- | --- |
| 消息 | 只显示路由到本模块的飞书消息，按会话/分类筛选 |
| 事项 | 群里被分诊出的要点汇总（重要优先），可一键定位消息、转成待办 |
| 待办 | 本模块的待办列表 + 看板，卡片上可以直接发起/审阅飞书闭环 |
| AI 对话 | 只列 `ai-workbench:<module>:` 前缀的会话，点开看每一轮摘要 |
| 设置 | 绑定会话、匹配关键词、watchAll、预设、闭环等模块级配置 |

- **搜索 / 笔记 / 保险箱 / 经验库**：点第一列直接出对应内容，不出第二列。

## 三、watchAll 全量监听与事项专区

- 开了 `watchAll` 的绑定群，群里**不 @ 机器人**的消息也会被收：按「同会话 10 分钟窗口」聚合成一个事件，一次事件只让 AI 分析一次，自己发的、已分析过的跳过（控 token）。
- 分析结果里被标成重要的要点进「事项」专区；需要跟进的落成待办。
- 通知群也自动纳入全量采集——闭环的确认回复就靠它。

## 四、飞书通道（dsh-feishu）

- 飞书长连接（消息接收 `im.message.receive_v1` + 卡片回调 `card.action.trigger` + 发送）由 **dsh-feishu 插件**统一持有，全宿主只有一条；它通过 cordis 服务 `ctx.feishuChannel` 对外提供。
- 工作台在 apply 时用 `ctx.get('feishuChannel')` 取服务（**不写进 `inject`**：dsh-feishu 缺失时工作台仍要能加载）；取不到就监听 cordis 的 `internal/service` 事件 + 定时重试，服务晚到/重载后自动重订消息与卡片回调，退订在插件 disposer 里。
- 服务未装/未连接时全部降级：采集照常（REST 轮询本身不需要长连接），闭环发卡失败只记 `action.error`。
- 凭证在 `~/.dsh/dsh-feishu/config.json`（界面走 `/dsh-feishu/api/credentials`，状态走 `/dsh-feishu/api/state`）；`feishu.json` 里历史残留的 `notify` 字段会被忽略并在下次保存时清掉。
- 状态接口：`GET /ai-workbench/api/notify/state` 原样转发通道状态，dsh-feishu 缺失时返回 `{configured:false,connected:false,error:'feishu 插件（dsh-feishu）未安装或未启用'}`；`POST /notify/clear` / `/notify/restart` 经服务对象调用（dsh-feishu 的 HTTP 只有 state/credentials/restart）。

## 五、会话分区

- 模块里起的 AI 会话，sessionId 前缀是 `ai-workbench:<module>:tb_*`；模块的「AI 对话」只匹配这个前缀，全局「对话」照常看全部。
- 处理用的预设按模块取（如 QHR 用 `qhr-issue`），没配就回落到全局设置。

## 六、飞书处理闭环（交互卡片驱动）

1. 新待办产生 → 复用 **dsh-feishu 插件的飞书长连接**把**交互卡片**发到待办群：标题「【模块】新待办」+ 待办正文 + 出处，按钮 **去完成 / 忽略**。
2. 点「去完成」→ 卡片回调把动作推进到 `opening` 并生成待开请求（模块预设 `qhr-issue` / `quectel-platform`、工作目录、预填提示词）；工作台客户端轮询 `/loop/pending` 取到后自己开 DSH 会话、挂预设、预填并聚焦，建好会话回报 `/loop/track`，动作转 `running`。
3. 会话跑完（宿主全局 `session/event` 的 `turn/end`）→ 定稿 AI 正文，发**完成卡片**到待办群：**已处理 / 使用AI回答 / 重新处理 / 忽略**。
4. **点按钮即验收**：点「已处理」或「使用AI回答」才会把答复发回原会话（群聊回复源消息并 @ 原发信人，私聊直接发原人），发送成功才把待办标 done、动作转 `sent`；不点不发。
   - 「重新处理」回 `opening` 重新开一轮；「忽略」转 `dismissed`。
5. 工作台里仍能看到状态胶囊与按钮（`/loop/state` 返回新状态：待确认 / 待开会话 / 处理中 / 待验收 / 已发送 / 已忽略）。
6. 模块标题下面有一条状态条：本模块活跃 action 数、最近一条的状态；`loop` 开着但没配通知群时会红字提示去模块管理配置。

**通知群怎么建**：把飞书机器人拉进去（长连接由 **dsh-feishu 插件**统一持有，全宿主只有一条；凭证在 `~/.dsh/dsh-feishu/config.json`）。待办卡片与按钮回调都走 `ctx.feishuChannel` 服务；dsh-feishu 没装/未连接时闭环不发卡、降级为工作台手动发起，采集与其余功能照常（采集走 REST 轮询，不依赖长连接）。

**飞书 @bot 对话**：dsh-feishu 自带对话桥，在飞书里 @机器人 即可开一个 DSH 会话并流式回写。工作台在启动时注入预设路由：会话 → 业务模块（`moduleOfChat`），命中模块就用它的 `preset`/`cwd`；群名查不到按 chatId 兜底，都不命中交回 dsh-feishu 的 `bridge.defaultPreset`。

## 七、经验记忆（MVP）

闭环验收（review → sent）成功后自动沉淀一条经验，供以后同类问题召回；**文件是真身，SQLite 只是索引**。

- **落盘**：`<经验库根目录>/<业务模块>/<问题类型>/<YYYY-MM-DD>/exp_<12hex>.md`，根目录默认 `E:/knowledge`，配置在 `~/.dsh/ai-workbench/experience-config.json`（`{ root }`，在「经验库」页可改，改完自动重建索引）。
- **md 结构**：YAML front-matter（id/title/module/category/date/tags/todo_id/action_id/outcome/recur_count/source/files/created）+ 正文 `## 现象 / ## 根因 / ## 解法 / ## 命令 / ## 涉及文件 / ## 标签`。可以手改、进 git、同步到别的机器。
- **索引**：`workbench.db` 的 `experiences` + `experiences_fts`（trigram，中文免分词；≥3 字走 MATCH，<3 字 LIKE 兜底）。启动时按 mtime 增量重建一次，也可在页面点「重建索引」。`experiences.source` 记来源（`loop`=闭环 / `feishu-bridge`=飞书对话），旧库启动时 `PRAGMA table_info` 检查后 `ALTER TABLE` 补列。
- **提炼（纯规则，不调 AI）**：解法=`action.answer`；命令=抽 ```` ``` ```` 代码块；标签=单号（NO.04782）/表名/错误码/模块/分类/文件名；文件=会话轨迹里写/改类工具的路径；根因留空（阶段 2 再上 AI 归纳）。
- **幂等**：同 `todo_id + action_id` 再沉淀只更新解法、`recur_count + 1`，md 末尾追加 `## 复发 #N` 段。
- **飞书对话沉淀**（`source='feishu-bridge'`）：dsh-feishu 一轮回答定稿（正文 ≥80 字）后经 `feishuChannel.setExperienceRecorder(fn)` 回调，工作台 `addBridgeExperience` 落盘：
  - 模块 = `fn` 的 `module`（每群 `experienceModule` 覆盖）> `moduleOfChat(chatId, chatName)`（general 照存 general 库）；解析失败静默回退 general；
  - 分类 = 规则 `categorise(question)`（bug/ask/need/notice/other）；title=question 首行截断 60 字；symptom=question；solution=answer（截断 4000 字）；
  - 幂等：同 `sessionId + question` 只记一次；同模块 + 标题相似（`isSameTodoTitle`）视为复发 → 更新原文件解法、`recur_count + 1`、追加 `## 复发 #N（飞书对话）`（不换原来源）。
- **召回**：`GET /ai-workbench/api/experience/search|related`。三个入口：
  - 飞书 @bot（dsh-feishu 侧）：经 `feishuChannel.setExperienceResolver(fn)` 注入，`fn({ text, chatId, chatName, module, limit })` 同步返回 top-3，注入块 ≤600 token（resolver 抛错/500ms 超时/`bridge.experience:false` 都不注入）；模块解析：显式 `module` > `moduleOfChat(chatId, chatName)` > 全局；
  - 分诊 prompt（工作台侧）：`buildPrompt` / `buildPromptMulti` 在 SCHEMA 前注入 top-2（≤300 token），召回首条 id 记进 triage 的 `knownIssue`；
  - 待办详情：按 summary 调 `/experience/related?text=&limit=3` 列「相似历史经验」，点一条跳到经验库并打开该条。
- **经验库页**：列表带「来源」列（飞书对话 / 闭环），可检索、标记过时、删除、改根目录。
- **降级**：SQLite/FTS5 不可用时照写文件，检索与列表返回空，闭环不受影响。

## 八、数据文件（`~/.dsh/ai-workbench/`）

| 文件 | 内容 |
| --- | --- |
| `modules.json` | 模块注册表（热插拔配置）、通知群、私聊路由方式 |
| `action-loop.json` | 闭环动作状态机（每待办一条 action） |
| `feishu-messages.json` / `feishu-triage.json` | 采集到的飞书消息与分析结果 |
| `feishu-drafts.json` | AI 回复草稿（「交给 AI」的人工审阅链路走这里；交互卡片闭环的正文存在 action.answer） |
| `todos.json` / `notes/<名字>.md` / `vault.json` | 待办、笔记、保险箱 |
| `workbench.db` | 搜索用的 SQLite 索引（含经验库 `experiences` / `experiences_fts`） |
| `experience-config.json` | 经验库根目录（默认 `E:/knowledge`） |
| `client-errors.log` | 浏览器端报错现场（黑屏排查用） |

## 九、其他

- 网址导航的界面已经下线（`links.json` 和接口还在，磁贴图标代理 `/ai-workbench/api/icon?u=<网址>` 仍在：宿主先抓站点的 favicon，抓不到退到 DuckDuckGo / Google，再不行按首字母生成；按站点缓存 6 小时，失败缓存 30 分钟）。
- 图标必须走宿主代理：浏览器直连别人家的 favicon 会被 ORB 拦掉，内网系统 302 到登录页还会返回一张 HTML。
- 会话摘要（概览的最近对话、对话页右栏）只讲做了什么功能、不列文件名；临时脚本（`_xxx.mjs`）和被删掉的文件不计入「动过的文件」。

## 十、装 / 卸与开发循环

```bash
# 插件已 link 进 profile：改 client.js 刷新页面即可；改 lib/*.js 需重载插件行
# plugin_manager: set_plugin target=include:ai-workbench enabled=false → true
node --test   # 宿主端单测（tests/*.test.mjs）；npm test 同效
```

- 浏览器端 `client.js` 是手写的 `window.__ModuleLoader__.load` 单文件，用 `React.createElement`（`var h`），没有构建步骤；样式内联 + `DC.*` 主题变量，切浅色/深色自动跟随。
- 宿主端 `lib/index.js` 挂 `lib/api.js`，提供 `webServer` 的 `/ai-workbench/api` 前缀路由（只收 127.0.0.1）；模块注册表在 `lib/modules.js`，闭环状态机在 `lib/action-loop.js`。
- 卸载：`plugin_manager` 里移除 `dsh-ai-workbench` bundle 即可，数据留在 `~/.dsh/ai-workbench/`。
