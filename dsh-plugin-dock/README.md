# dsh-plugin-dock

把 DSH 左侧那排「插件 / 更多 (7)」入口整段搬进一颗像 dsh-synapse 那样的悬浮胶囊里：可拖动、可收起、可横竖切换、可拖拽排序。接入后左侧栏只剩工作区列表，插件入口（含「新会话」）全部集中在胶囊上；工作区里的会话按日期分组，长列表不再糊成一片。

## 功能

| 能力 | 说明 |
| --- | --- |
| 悬浮胶囊 | 收起态只显示「插件 N」，点开是横排 chips；整条可用左侧 ⠿ 拖动，双击复位，方向键微调 |
| 接管侧栏 | 开启后隐藏整条侧栏导航（`插件 / 更多 / 新会话 / 浏览更多插件 / 创建你的插件`），只留工作区列表；关掉即原样还原 |
| 新会话入口 | 展开态第一个 chip 就是「＋ 新会话」，等价于点侧栏那颗原生按钮（快捷键仍是 Ctrl+Alt+N） |
| 默认展示部分插件 | 常驻 3 / 4 / 5 个入口（默认 4，含「新会话」），其余插件收进「更多」下拉 |
| 全部展开 | 设置选「全部」，或从「更多插件」点「全部展开」；横向放不下就换行，竖向放不下就滚动入口列表 |
| 拖动排序 | 按住 chip 拖动重排（pointer 事件，不依赖 HTML5 drag）：「⠿」是整条拖动，chip 是排序；按指针落在目标的前半/后半决定插在前面还是后面 |
| 横向 / 竖向 | 设置里的「布局」切换；竖向菜单优先向右，右侧放不下就向左，收起态仍是横向胶囊 |
| 记住布局 | 收起状态、方向、常驻数量、顺序、位置、是否接管侧栏全部存在 localStorage |
| 工作区多选筛选 | 侧栏「工作区」标题变成下拉多选：默认「全部展示」，勾选后只留对应的工作区分组及其下的项目行，标题右侧显示已选数量 |
| 会话按日期分组 | 工作区文件夹展开后按最后活动日期切分，组头显示 `20261130`；点组头独立收起／展开 |
| 近 7 天窗口 | 默认只显示最近 7 个自然日的会话，更早的收在「加载更早的会话 · 还有 N 条」后面，点一次放一批；可在 `⋯` 里切成默认全展开 |
| 手风琴展开 | 分区默认收起，点开一个就自动收起其它；当前会话所在分区保留展开。收起的分区宿主压根不渲染会话行，所以这是最省的一条 |

入口来源是宿主自己的 `slots.entriesOfSlot('sidebar.panellist')`，所以装了什么插件就显示什么插件，不写死清单；徽章上的数字就是当前面板条数（本机是 8）。

![横向](docs/dock-horizontal.png)

![竖向](docs/dock-vertical.png)

![收起](docs/dock-collapsed.png)

## 工作区筛选

侧栏里「工作区」这一行（含搜索、视图选项、新建分区、添加工作区）来自宿主的工作区树；本插件只做两件不会和它的渲染打架的事：给标题加上 `dpd-ws-trigger` 这个 class／属性，以及给需要隐藏的分区打 `data-dpd-ws-hide`。

- 点标题 → 下拉：顶部「全部展示」，下面按侧栏当前的顺序列出所有工作区分组（QHR / 飞书 / Obsidian / 中台 / dsh插件 / 项目…），逐项勾选即可多选。
- 未选中的分组 = 隐藏该分组的标题行 **和它后面紧跟的所有项目行**（直到下一个分组标题）。全部取消勾选等同「全部展示」。
- 标题右侧会显示「N 个」，一眼看出当前是不是过滤状态。
- 选择存在 `localStorage['dsh-plugin-dock:ws-filter:v1']`，刷新后保留；插件禁用或卸载后筛选自动失效（隐藏属性只由本插件添加）。

分组标题和项目行在 DOM 里是平级兄弟节点（`div.dcu-ws-section` + 跟随的 `div.GAkraW_groupSection`），加行是宿主 React 渲染的，所以用 `MutationObserver` 盯着工作区树，重渲染后把标记补回去。

![工作区筛选](docs/workspace-filter.png)

## 会话按日期分组

工作区文件夹展开后，会话一多就是一长串。这里按「天」切开：每个自然日一个分组头，头上一律显示具体日期（`20261130` 这种）。要和「更早的会话收起来」分开看：分组只管切分，窗口只管默认露出多少（见下一节）。

- 按会话最后活动时间（`updatedAt`）和本地自然日分组，日期从新到旧；没有时间戳的会话仍可在「未知日期」下查看。
- 日期文件夹只改变展开后工作区内的展示，不创建磁盘目录，也不修改会话归属。codex-ui 外层分区和宿主会话行保持原样。
- 点组头只收起本工作区的这一天；同一页面内重新展开工作区仍记住折叠状态。
- 日期视图会自动把当前展开的工作区补到最多 60 条会话，够用就不再往上翻；不替你无限翻页，也不会出现原生末尾的「收起」按钮。
- 被折叠的会话如果还想看，分组末尾那行「加载更早的会话 · 还有 N 条」点一次放一批（30 条），按需往下要。
- 重算只针对「脏块」：原生行真的增删时才重排某个工作区，改个标题不会重建分组头；插件自己插入的组头也不会再触发一轮重算。
- 日期标题字号略大于会话标题；时间和会话操作保持原样。
- 胶囊 `⋯` → 「会话按日期分组」可以整体关掉；状态存在 `dsh-plugin-dock:v1` 的 `groupByDate` 字段里。

![会话按日期分组](docs/date-groups.png)

## 手风琴展开

宿主渲染分区是 `expanded ? sectionMembers(children) : null`——**收起的分区不渲染会话行**。所以「一次只开一个」不是审美偏好，是直接把常驻 DOM 砍到只剩一个分区：侧栏行数、我们的日期重排、codex-ui 改标题引起的重渲染，全都跟着一起降。

- 首屏把除「当前会话所在分区」以外的分区收起来；这个分区留着，免得一进来就找不到自己在哪。
- 点开一个分区 → 另外那些自动收起；再点它自己就是普通收起，不会顺手把别人打开。
- 只在你**手动点开**分区时触发，宿主自己展开（搜索跳转、reveal 当前会话）不会被我们收掉。
- `⋯` → 「手风琴展开（一次一个分区）」可以关掉，关掉后各分区互不影响。
- 认的是分区的 `data-row-key`，不是 DOM 节点：展开一个分区时宿主会整段重渲染，刚点的那一行已经换成新节点了，按节点比会把自己也收掉（之前的 bug 就是这个）。

## 近 7 天窗口

侧栏展开一个分区，动不动就是几十上百个会话——大部分是几周前翻都不会再翻的。默认只留最近 7 个自然日：

- 「近 7 天」= 今天 00:00 往前数 6 天的那个日期起（含当天），按本地自然日算，和分组头用的是同一套 `YYYYMMDD`。
- 更早的会话不删、只折叠，底部一行「加载更早的会话 · 还有 N 条」；点一次按新的日期批次放出来 30 条，loader 会跟着重新算「还有多少」。
- 7 天内的会话超过一批的量，还是走原生分页自动补齐（最多 60 条）；补完仍然不够再点 loader 才继续往更早翻。
- `⋯` → 「只显示近 7 天（更早按需展开）」就是「默认收起 / 默认展开」那一个开关，默认开（收起）。关掉之后一次性全展开，日期分组照旧。
- 状态存在 `dsh-plugin-dock:v1` 的 `recentOnly` 字段里，刷新后保持。

## 状态存储

localStorage 键 `dsh-plugin-dock:v1`：

```json
{ "pos": { "left": 276, "top": 12 }, "collapsed": true, "dir": "h",
  "limit": 4, "order": [], "hideNav": true, "groupByDate": true,
  "recentOnly": true, "accordion": true }
```

`pos: null` 表示「自动吸附」——每次渲染都贴到侧栏右边缘 + 12px，侧栏折叠、窗口缩放时会跟着走。`limit: 99` 等于「全部展开」。

工作区筛选另存一个键 `dsh-plugin-dock:ws-filter:v1`：

```json
{ "labels": ["QHR", "项目"] }
```

空数组（或键不存在）= 全部展示。标签取的是侧栏标题文字本身，所以改名后旧标签自然失效、退回全部展示。

## 安装

包本身只声明 `dsh.bundle.patch` 和 `dsh.client`（platform `web`），不需要宿主端逻辑：

```jsonc
// ~/.dsh/profiles/<profile>/package.json
{
  "dependencies": { "dsh-plugin-dock": "link:E:/Desktop/dsh-wallpapers/dsh-plugin/dsh-plugin-dock" },
  "dsh": { "profile": { "bundles": [ /* … 原有 … */, "dsh-plugin-dock" ] } }
}
```

然后在该 profile 里 `pnpm install`（或者 `dsh plugin --profile <name> add <path>`）。

**首次安装必须重启宿主进程**：客户端插件列表是在启动时解析 bundle 决定的，刷新页面不会加载新插件（`/plugins/??…&rev=…` 这个合并请求的成员固定）；装好之后改 `client.js` 只要刷新页面就生效（profile 里是 `link:` 符号链接）。

## 本地验证台

```bash
node dev/serve.mjs 8791
# http://127.0.0.1:8791/dev/harness.html
```

`dev/harness.html` 用假的 `ctx`（`slots.entriesOfSlot('sidebar.panellist')`、`sessions.list`、`workspaces.list`、`layout.panelInfo`）加载**真实的** `client.js`，所以改完刷新就能看效果，不用重启宿主。页面里的侧栏按 2.x 的真实结构摆了一份（`wtg9ga_newSessionRow` + `GAkraW_*` 工作区树 + `data-row-key="session:…"` 的会话行），因此「接管侧栏」「工作区筛选」「日期分组」「近 7 天窗口」都能在验证台上直接点。页面里的「模拟拖动排序」按钮用合成 `PointerEvent` 覆盖 chip 排序那条路径。

独立的回归夹具（Chrome headless，断言写在 `body[data-test]`）：

```bash
CH="/c/Program Files/Google/Chrome/Application/chrome.exe"
for f in expand-fold accordion recent-window date-folders date-loader date-perf; do
  "$CH" --headless=new --disable-gpu --virtual-time-budget=16000 --window-size=560,900 \
    --dump-dom "file:///E:/Desktop/dsh-wallpapers/dsh-plugin/dsh-plugin-dock/dev/$f.test.html" \
    | grep -o 'data-test="[^"]*"\|data-error="[^"]*"'
done
# 插件坞布局那条要更宽的窗口（竖向坞在矮窗口下会滚动，断言依赖视口）
"$CH" --headless=new --disable-gpu --virtual-time-budget=12000 --window-size=850,450 \
  --dump-dom "file:///E:/Desktop/dsh-wallpapers/dsh-plugin/dsh-plugin-dock/dev/dock-layout.test.html" \
  | grep -o 'data-test="[^"]*"\|data-error="[^"]*"'
```

> 必须走 http，`file://` 打开会被 CORS 拦住模块脚本。

## 卸载 / 回退

把它从 profile 的 `bundles` 数组里删掉再重启即可；`data-dpd-hide-nav` 这个隐藏侧栏的标记只会由本插件加上，插件不加载就完全不生效。只想临时还原侧栏的话不用卸载：胶囊 `⋯` → 取消勾选「接管左侧插件区」。

## 目录

本仓库是「一个目录放多个插件」的结构：`E:\Desktop\dsh-wallpapers\dsh-plugin` 只是父目录，插件本体在各自的子文件夹里（当前是 `dsh-plugin-dock\`）。profile 的 `link:` 与 `dsh.profile.bundles` 都指向子文件夹，新增插件时再建一个同级目录即可。

```
client.js          浏览器端全部逻辑（纯 DOM，无 React）：插件坞 + 侧栏工作区筛选 + 会话日期分组
index.js           宿主端占位（空 apply）
cordis.patch.yml   插入 plugin-dock 条目
docs/*.png         三种形态 + 工作区筛选的截图
dev/harness.html   验证台
dev/serve.mjs      验证台的静态服务
```
