# AI 工作台体验优化方案（v0.9 → v0.10）

> 状态：提案，待用户确认后实施。依据：2026-11-27 全应用只读审计。
> 已完成/在途：T21 待办计数/日期/分类筛选一致性、T22 去重硬删除（本方案不重复，仅衔接）。

## 一、现状诊断：四个系统性根因

当前 bug 多、体验乱，根因不是孤立缺陷，而是四处结构性问题：

1. **计数口径漂移**：侧栏角标、大屏磁贴、待办视图标签、分类下拉各自独立计算「待办数/事项数」，基准不一（有的含已完成、有的只算未完成），导致「预览数字 ≠ 列表实际条数」。
2. **数据层碎片化**：WorkbenchHome / DashboardView / FeishuView / TodosView / ItemsView 各自轮询 /state、/items、/loop/state、/feishu/auto，重复请求、状态不同步、加载慢。
3. **闭环模块归属断链**：commitTodo 只存 AI 标签 biz，不存解析出的模块；闭环发起时重新按群名解析，QHR 模块未绑定群（chats=[]）且群名不含关键词时落 general → 用 standard 预设而非 qhr-issue → AI 处理失败「没有产出正文」。文本捕获也只取单条 assistant/message 覆盖，预设先输出会话名/加载技能/澄清时易丢正文。
4. **反馈与导航状态散落**：弹窗内操作的 toast 渲染在遮罩背后看不见；导航 setSub/setSel 散落各处、切线无记忆、跨模块跳转兜底语义模糊。

## 二、优化目标

- 同一指标全局唯一口径，任何预览数字 = 对应列表实际条数。
- 闭环可靠：待办带模块归属、用对预设、正文稳定捕获、失败可重试。
- 反馈即时可见、导航流畅有记忆、加载快、窄屏不溢出。
- 建立回归自检，防止口径再次漂移。

## 三、分阶段方案

### 阶段一 · P0 稳定与数据正确（先做）

| # | 问题 | 修法 | 位置 |
|---|---|---|---|
| 1.1 | 闭环用错预设 | commitTodo 把 triage 解析的模块落到 `todo.module`；notifyTodo/手动发起/重试全程读 `todo.module`，不再二次 moduleOfChat | lib/triage.js:665、lib/api.js:314,1030 |
| 1.2 | AI「没有产出正文」 | agent-bridge 累积所有 assistant 文本（非覆盖）；turn/end 无文本时回读 session 末条 assistant/present 交付物；澄清未答走假设不判失败 | lib/agent-bridge.js:217-224 |
| 1.3 | 计数唯一权威源 | 宿主 /state 直接产出各模块 `{open,done,items,loop}` 权威计数；客户端角标/磁贴/下拉/视图标签全部只读它，删除各处自算 | lib/feishu.js feishuSummary、client.js 各计数点 |
| 1.4 | 删除待办悬挂引用 | deleteTodo 清理/repoint 源消息 todoId；事项「去待办」跳已删 todo 时给提示 | lib/triage.js deleteTodo |
| 1.5 | 衔接 T21 | 待办视图标签计数=实际显示行数、分类下拉随当前视图、日期今天/逾期/本周不重叠、默认待处理视图 | client.js TodosView（T21 在途） |

### 阶段二 · P1 体验流畅

| # | 问题 | 修法 | 位置 |
|---|---|---|---|
| 2.1 | 通知群无回显 | 列表上方常驻「当前通知群：<名/chatId> + 清除」，与是否在列表无关；选中行滚出视口也可见 | client.js:8298 ModuleAdmin |
| 2.2 | 反馈被遮罩挡 | 抽 inlineFeedback 组件，弹窗内操作（模块设置保存/删除/通知群等）一律就地回显；全局 toast 仅用于非遮罩场景 | client.js 各弹窗 |
| 2.3 | 数据层碎片化 | 顶层 useWorkbenchData 扩成共享 store（state/items/loop/auto），单一轮询，组件订阅；消除重复请求 | client.js:1049,1687,2951,5434,8373 |
| 2.4 | feishuState O(chats×messages) | 先按 chatId 一次分组聚合再 map，避免百群×2万条嵌套过滤 | lib/feishu.js:1504 |
| 2.5 | 加载/空/错误态 | 各视图补齐骨架加载态、空态引导、错误重试按钮 | client.js 各视图 |

### 阶段三 · P2 打磨

| # | 问题 | 修法 | 位置 |
|---|---|---|---|
| 3.1 | 子菜单无记忆 | navigate 维护 line→sub 记忆 map，回切恢复 | client.js navigate |
| 3.2 | 跨模块跳转兜底模糊 | goFeishu/goTodo 按消息/待办真实 module 跳，去掉「挑最多未读模块」兜底 | client.js goById/goFeishu/goTodo |
| 3.3 | feishuSummary 多趟全量循环 | 4 趟 2 万条合并为单趟聚合 | lib/feishu.js:1348-1380 |
| 3.4 | 视觉一致性 | DC.* 用色/按钮胶囊风格/组件复用统一；窄屏 grid minmax 不溢出 | client.js 全局 |
| 3.5 | 导航状态机收敛 | sel/sub/记忆/跳转集中一个 navigate reducer，减少散落 setSub/setSel | client.js WorkbenchHome |

## 四、结构性加固（贯穿）

- **统一计数 selector**（1.3）：口径漂移的根治手段，宿主单一权威源。
- **统一数据层 + 单轮询**（2.3）：性能与一致性的根治手段。
- **闭环可靠性加固**（1.1/1.2）：模块归属持久化 + 正文累积捕获 + 失败保留预设重试。
- **统一反馈机制**（2.2）：inlineFeedback 组件。
- **回归自检**：每阶段末跑 vm 桩渲染断言（计数同源、筛选一致、闭环状态机）+ npm test，防止回归。

## 五、实施节奏建议

- 阶段一（P0）优先，解决「数据错/闭环挂」——用户最痛。约 5 个任务。
- 阶段二（P1）次之，解决「看不见的反馈/慢/乱」——体验主体。约 5 个任务。
- 阶段三（P2）打磨，可与前两阶段穿插。
- 每任务一提交、可回滚；宿主改动需重载插件、客户端改动刷新页面生效。

## 六、待用户确认

1. 是否按此三阶段推进？还是先只做阶段一 P0？
2. 统一数据层（2.3）改动较大，是否纳入本轮，还是先做轻量轮询去重？
3. 闭环失败的历史动作（module=''）是否要批量修正归属并重试？