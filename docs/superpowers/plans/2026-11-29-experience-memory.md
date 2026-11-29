# 可进化经验记忆系统 · 计划

> 状态：方案待确认。目标：每处理完一个待办，把「问题→根因→解法」沉淀成经验；下次遇到同类问题，毫秒级召回并自动注入到 AI 上下文。

## 一、调研结论（决定技术选型）

| 候选 | 结论 |
|---|---|
| **dsh-mnemon**（已装） | **不能作为底座**。宿主侧只暴露 `mnemonMemory`（只给记忆源插件贡献用）和 `mnemonRemote`（只挂浏览器 webContext 的 RPC）；**没有可编程写入/检索的宿主 API**。检索走 CLI 子进程（`mnemon recall`），本机未安装该命令，每次 spawn，延迟不可控。适合「人机对话按需回忆」，不适合工作台自动写入。 |
| **workbench.db + FTS5 trigram**（现有） | **推荐**。实测 1 万条经验：单短语 0.07–0.62ms、三词 OR 2.6ms、LIKE 兜底 0.2ms、插 1 万条 90ms。中文按 3-gram 切分无需分词器；项目已有 `messages_fts/todos_fts` 先例与 `ftsQuery` 逻辑可复用。零新依赖。 |

**取舍**：不做向量检索（本机无 embedding 服务，mnemon 默认也关），预留 embedding 列与开关，将来接本地模型再补。

## 二、经验卡片数据结构（workbench.db）

```sql
CREATE TABLE experiences (
  id TEXT PRIMARY KEY,          -- exp_<12hex>
  module TEXT,                  -- qhr/msg/todo/qmi/lr700a/general（复用 todo.module）
  biz TEXT, bizLabel TEXT,
  category TEXT,                -- bug/ask/need/notice/other（复用 triage.category）
  scene TEXT, urgency TEXT,
  title TEXT,                   -- 待办标题（祈使句）
  symptom TEXT,                 -- 现象：待办 summary + 来源原文截断
  root_cause TEXT,              -- 根因（AI 归纳，可空）
  solution TEXT,                -- 解法：闭环终稿答复（action.answer）
  commands TEXT,                -- 抽取的 SQL/命令/代码片段
  files TEXT,                   -- 涉及文件（JSON 数组，来自会话轨迹）
  tags TEXT,                    -- 关键词：单号/表名/错误码/模块/分类
  todo_id TEXT, action_id TEXT, session_id TEXT,
  outcome TEXT,                 -- sent（采纳）/ dismissed
  elapsed_ms INTEGER, turns INTEGER,
  created_at INTEGER, updated_at INTEGER,
  stale INTEGER DEFAULT 0       -- 人工标记「已过时」
);
CREATE VIRTUAL TABLE experiences_fts USING fts5(
  title, symptom, root_cause, solution, tags, id UNINDEXED, tokenize='trigram'
);
```

**分类复用**：不新建分类体系——沿用用户已维护的 `module`（群分类映射）+ `category` 两轴，天然按业务线聚合。

**目录可指定**：`workbench.db` 位置由 `~/.dsh/ai-workbench/` 决定；模块「设置」里增加「经验库目录」配置项（默认同上），支持指向任意路径。

## 三、经验如何产生（自动提炼）

- **触发点**：ai-workbench 闭环 `action: review → sent`（发回成功处，`lib/api.js` 约 700-720 行）。`dismissed` 只记 outcome，不进检索索引。
- **输入**：`action.answer`（终稿）、todo（title/summary/reason/category/biz/module）、来源消息原文、session 轨迹（`analyzeSession` 已能产 summary/requests/outcome）。
- **提炼策略（分期）**：
  - MVP：纯 heuristic，不调 AI —— 正则从 answer 抽 ```` ``` ```` 代码块→commands、单号/表名/错误码→tags、会话轨迹文件路径→files；root_cause 留空。
  - 阶段 2：answer > 400 字或 heuristic 缺根因时，调一次 AI（复用 `runAgentTask` + analyst 预设）补「根因/解法各一句话」。开关可关；失败只存原文，不阻塞闭环。
- **写入**：幂等（同 todo_id+session_id 不重复），写库后同步插 FTS。

## 四、召回接入（两处，都要便宜 + 可降级）

1. **飞书 @bot 对话（最重要）**：`dsh-feishu` 的 `lib/bridge.js` 组装 prompt 时（`runJob` 里 `job.text` 之后）调用一次检索，注入 top-3：
   ```
   【历史经验（仅供参考，可能过时；与当前证据冲突时以当前证据为准）】
   1) [QHR/bug] 请假余额未扣减 → 根因…；解法…
   ```
   总量 ≤600 token；500ms 超时；任何失败静默跳过。
2. **分诊 prompt**：`lib/triage.js` 的 `buildPrompt/buildPromptMulti` 在 SCHEMA 前附 top-2，帮助判断「是否老问题复发」；分诊结果加 `knownIssue: exp_xxx`，事项卡显示「曾出现过」角标。
3. **工作台 UI**：事项/待办详情页加「相似历史经验」区块（`/api/experience/related?id=`）。

**插件解耦**：bridge 不直接读 workbench.db，而是通过 `feishuChannel.setExperienceResolver(fn)`（与现有 `setPresetResolver` 同模式）由 workbench 注入检索函数。dsh-feishu 单独安装时无此能力则自动跳过。

## 五、检索实现

- 查询预处理：抽取关键词（>2 字），长度 ≥3 走 `experiences_fts MATCH`，不足退 `LIKE`（trigram 限制：2 字以下无法 MATCH）。
- 排序：`bm25` 加事后加权 —— 同 module +2、同 category +1、outcome=sent +1、近 90 天 +1，取 top-K。
- 索引维护：写时同步；`stale=1` 的直接排除；支持手动删除。

## 六、分阶段落地

### 阶段 1 · MVP（1–2 天）
- `lib/experience.js`：表初始化（`db.js` 扩展）、`addExperience`（heuristic 提炼）、`searchExperiences`、`relatedExperiences`、`markStale`。
- 闭环 `sent` 钩子写经验。
- `/ai-workbench/api/experience/search|related|stale`。
- `dsh-feishu` 加 `setExperienceResolver` + bridge prompt 注入 top-3。
- workbench 注入 resolver（按 module + 文本检索）。
- 冒烟：写入→检索命中、注入内容格式、超时/失败降级、插件未注入时跳过。

### 阶段 2 · 增强（1 天）
- AI 补根因/解法（开关）；分诊 prompt 召回 + 「曾出现过」角标。
- 工作台「经验库」页：列表、搜索、删除、标记过时。

### 阶段 3 · 可选
- 飞书群 `/exp 关键词` 查询经验。
- 经验导出为 mnemon Document（长文归档，可被 mnemon 的语义检索复用）。
- 预留向量检索（embeddings 列 + 开关）。

## 七、风险

| 风险 | 缓解 |
|---|---|
| 经验过时/错误污染判断 | prompt 明示「仅供参考、以当前证据为准」；人工标记 stale；可整条删除 |
| 自动提炼增加模型调用 | 默认 heuristic；AI 提炼仅在长答复触发、有开关 |
| 隐私（存群消息原文片段） | 与现有 feishu-messages.json 同目录同权限，不外发；`/api` 只回环 |
| 插件耦合 | bridge 只调注入的 resolver，不 import workbench 代码 |
| 中文短词检索失效 | ≥3 字 MATCH，<3 字 LIKE 兜底 |

## 八、待确认

1. 经验库目录用默认（`~/.dsh/ai-workbench/workbench.db`）还是单独指定（如 `E:/knowledge/experience.db`）？
2. 自动提炼是否默认开启 AI 补根因（阶段 2）？
3. 召回注入条数 top-3 / token 上限 600 是否合适？
4. 是否要「经验库」独立页面（阶段 2）还是先只做注入？
