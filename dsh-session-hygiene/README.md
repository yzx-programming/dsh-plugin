# dsh-session-hygiene

宿主层会话整洁插件，对所有会话生效（不绑预设）：

1. **全局指令注入**（`ctx.systemPrompt.section`）：每件事先建两层任务文件夹 `yyyymmdd/NNN-简述`（日期文件夹已存在则复用），不在工作区根目录散落文件；首条回复输出 `建议会话名称：简述` 标记。
2. **自动改名**（监听 `session/event`）：解析标记里的简述，按 `yyyymmdd-简述-HHMM`（会话创建时间）调 `ctx.sessionTitle.rename` 改写会话名。

## 命名规则

- 会话名：`20261204-招聘流程-1633`（日期-简述-创建时间）
- 文件夹结构：`20261204/001-招聘流程`（日期文件夹/序号-简述；日期文件夹已存在则复用，agent 建任务文件夹时按当天已有子文件夹取最大序号 +1）

## 安装

profile `package.json` 加 `"dsh-session-hygiene": "link:<本目录>"`，`dsh.profile.bundles` 加 `"dsh-session-hygiene"`，`pnpm install`（或建 junction）。

## 与 QHR/中台预设

本插件 universal 注入命名 + 改名后，QHR 预设的 persona 命名段与 `title/index.js` 冗余可去掉（标记行幂等，留着也兼容）。

## 实现要点

改名必须 `setTimeout(0)` 延迟（`session/event` 回调时 Session 持 append 锁，直接 rename 抛重入错）；标题按 UTF-8 字节截断；全程 try/catch，不让事件总线收到 rejected promise。