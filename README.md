# AI 工作台（dsh-ai-workbench）

DSH 桌面端的个人工作台：把飞书里的消息按「业务模块」归好、盯出事项和待办，并让 AI 处理完直接答复回原会话；顺带还有会话记录摘要、笔记、保险箱和全局搜索。

## 一、业务模块（热插拔）

- 模块定义在 `~/.dsh/ai-workbench/modules.json`，**每次调用现读，改配置即生效**，不用重启、不用改代码。
- 消息路由三级：显式绑定会话（`chats`）> 会话名关键词（`match`）> 落到 `general`（通用，不出现在模块导航里）。
- 私聊另有 AI 归类：同一个私聊最近 20 条里 ≥60% 归到同一模块，就自动 sticky 绑定；手动绑定永远优先。
- 模块字段：`enabled` 启停、`watchAll` 对绑定群全量收集、`preset` 处理用 agent 预设、`triagePreset` 分析预设（空=用全局）、`provider/model/cwd` 覆盖、`autoTodo` 自动建待办、`items` 事项开关、`loop` 飞书闭环开关。
- 在导航底部「模块管理」里新建模块、绑会话、配通知群，也可以直接手改 `modules.json`。

## 二、模块内五个子标签

| 子标签 | 干什么 |
| --- | --- |
| 消息 | 只显示路由到本模块的飞书消息，左侧按会话/分类筛选 |
| 事项 | 群里被分诊出的要点汇总（重要优先），可一键定位消息、转成待办 |
| 待办 | 本模块的待办列表 + 看板，卡片上可以直接发起/审阅飞书闭环 |
| AI 对话 | 只列 `ai-workbench:<module>:` 前缀的会话，点开看每一轮摘要 |
| 设置 | 绑定会话、匹配关键词、watchAll、预设、闭环等模块级配置 |

全局标签（飞书消息 / 待办 / 概览 / 对话 / 笔记 / 保险箱 / 搜索）保留，是跨模块的聚合视图。

## 三、watchAll 全量监听与事项专区

- 开了 `watchAll` 的绑定群，群里**不 @ 机器人**的消息也会被收：按「同会话 10 分钟窗口」聚合成一个事件，一次事件只让 AI 分析一次，自己发的、已分析过的跳过（控 token）。
- 分析结果里被标成重要的要点进「事项」专区；需要跟进的落成待办。
- 通知群也自动纳入全量采集——闭环的确认回复就靠它。

## 四、会话分区

- 模块里起的 AI 会话，sessionId 前缀是 `ai-workbench:<module>:tb_*`；模块的「AI 对话」只匹配这个前缀，全局「对话」照常看全部。
- 处理用的预设按模块取（如 QHR 用 `qhr-issue`），没配就回落到全局设置。

## 五、飞书处理闭环

1. 新待办产生（或手动点「发起处理」）→ 通知群收到确认卡；在群里回复 `1` 就是开始、`2` 忽略。
2. 开始后起 DSH 会话处理；AI 需要澄清时，问题转发到通知群，回复序号或自由文本即可。
3. 处理完把答复发到通知群审阅：回复 `1` 发送回原会话（待办自动完成），回复 `2` 丢弃，回一段修改意见则重跑，最多 3 轮。
4. 工作台里不用等飞书：待办卡片直接显示状态胶囊（待确认 / 处理中 / 待澄清 / 待审阅 / 已发送 / 失败），并提供「发起处理」「发送」「丢弃」「重试」按钮；失败时悬停胶囊能看到原因。
5. 模块标题下面有一条状态条：本模块活跃 action 数、最近一条的状态；`loop` 开着但没配通知群时会红字提示去模块管理配置。

**通知群怎么建**：只拉自己和机器人进去，回复时不要 @ 机器人（@ 了会被 im-connect 抢答，两边都动）。在「模块管理 → 通知与私聊路由」里选这个群，它的消息会全量采集。

## 六、数据文件（`~/.dsh/ai-workbench/`）

| 文件 | 内容 |
| --- | --- |
| `modules.json` | 模块注册表（热插拔配置）、通知群、私聊路由方式 |
| `action-loop.json` | 闭环动作状态机（每待办一条 action） |
| `feishu-messages.json` / `feishu-triage.json` | 采集到的飞书消息与分析结果 |
| `feishu-drafts.json` | AI 回复草稿（闭环审阅也走这里） |
| `todos.json` / `notes/<名字>.md` / `vault.json` | 待办、笔记、保险箱 |
| `workbench.db` | 搜索用的 SQLite 索引 |
| `client-errors.log` | 浏览器端报错现场（黑屏排查用） |

## 七、其他

- 网址导航的界面已经下线（`links.json` 和接口还在，磁贴图标代理 `/ai-workbench/api/icon?u=<网址>` 仍在：宿主先抓站点的 favicon，抓不到退到 DuckDuckGo / Google，再不行按首字母生成；按站点缓存 6 小时，失败缓存 30 分钟）。
- 图标必须走宿主代理：浏览器直连别人家的 favicon 会被 ORB 拦掉，内网系统 302 到登录页还会返回一张 HTML。
- 会话摘要（概览的最近对话、对话页右栏）只讲做了什么功能、不列文件名；临时脚本（`_xxx.mjs`）和被删掉的文件不计入「动过的文件」。

## 八、装 / 卸与开发循环

```bash
# 插件已 link 进 profile：改 client.js 刷新页面即可；改 lib/*.js 需重载插件行
# plugin_manager: set_plugin target=include:ai-workbench enabled=false → true
node --test   # 宿主端单测（tests/*.test.mjs）；npm test 同效
```

- 浏览器端 `client.js` 是手写的 `window.__ModuleLoader__.load` 单文件，用 `React.createElement`（`var h`），没有构建步骤；样式内联 + `DC.*` 主题变量，切浅色/深色自动跟随。
- 宿主端 `lib/index.js` 挂 `lib/api.js`，提供 `webServer` 的 `/ai-workbench/api` 前缀路由（只收 127.0.0.1）；模块注册表在 `lib/modules.js`，闭环状态机在 `lib/action-loop.js`。
- 卸载：`plugin_manager` 里移除 `dsh-ai-workbench` bundle 即可，数据留在 `~/.dsh/ai-workbench/`。
