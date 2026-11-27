# 业务模块框架 + 飞书处理闭环 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use `executing-plans`（本会话内联执行）或按任务派发 subagent 实施。步骤用 `- [ ]` 复选框跟踪。每完成一个 Task 提交一次 git。

**Goal:** 把 ai-workbench 从「按业务线打标签」改造成「热插拔业务模块框架」：QHR 先行独立成模块，监听绑定群全部消息并提取事项/待办，每模块挂独立 agent 预设与会话分区，并打通「待办→飞书确认→DSH 处理→飞书审阅→发回原会话」闭环。

**Architecture:** 新增配置驱动的模块注册表 `modules.json`（热插拔：改配置即生效，无需重启/改代码），消息路由按「显式绑定 chat > 会话名关键词 > 私聊 AI 归类」三级解析；采集器对绑定群开启 watchAll 全量收集，复用现有事件聚合+分诊流水线产出事项与待办；agent-bridge 按模块路由预设并用 sessionId 前缀 `ai-workbench:<module>:` 做会话分区；新增 action-loop 状态机，经「专用通知群」发互动卡片、靠轮询捕获文本回复推进（im-connect 忽略群内不 @ 机器人的消息，不会抢答）。

**Tech Stack:** Node ≥22.19 ESM（宿主 lib/，node:test 做单测）、手写懒加载 CJS + React.createElement（client.js，无构建）、飞书开放平台 im/v1 REST（bot token）、DSH cordis 服务（webServer/agents/agentPresets/sessionQuery/userQuestions）。

---

## 0. 已锁定决策（实施时不再讨论）

| 决策 | 结论 | 依据 |
|---|---|---|
| 事项专区命名 | **「事项」** | 用户授权自定；与「待办」对仗 |
| 模块内分区 | 消息 / 事项 / 待办 / AI 对话 / 设置 五个子标签 | 需求 2/3/4 |
| 全局旧标签 | 保留（飞书消息/待办/概览/对话/笔记/保险箱/搜索），作为跨模块聚合视图 | 不破坏现有功能 |
| 热插拔语义 | 配置级：modules.json 每次读取即时生效；采集/分诊/导航全部动态读注册表 | 需求 4；代码级插件模块 YAGNI |
| 飞书确认通道 | **专用通知群**（owner+机器人，群里回复不 @ 机器人）；卡片按钮仅 open_url 跳工作台（桌面便捷路径），确认/审阅靠文本回复 | im-connect `card.action.trigger` 只认自己的 token 卡片（feishu.js:809-817）；群内未 @ 消息被 im-connect 忽略（README 行为表），workbench 轮询可独占捕获 |
| 澄清问题 relay | Phase 4b：agent 作用域注册 `user-questions/request` waterfall answerer，转发飞书、等回复；4a 先用「自动模式按假设继续」系统提示词兜底 | dsh-user-questions：agentless/无 answerer 时阻塞 ask 报 NO_PROVIDER；qhr-issue 预设强制澄清 |
| 私聊路由 | AI 分诊 biz → 模块；同 chat 最近 20 条 ≥60% 归同一模块时自动 sticky 绑定；手动绑定永远优先 | 需求 4「通过聊天历史或具体消息区分」 |
| watchAll 成本控制 | 按会话 10 分钟窗口聚合（不限发信人）成事件，一事件一次 AI；自己发的/已分析的跳过；模块级开关 | 复用 pendingEvents 机制，防 token 打爆 |
| 模块 id == biz key | qhr/msg/todo/qmi/lr700a/general 沿用，存量 triage/todo 数据零迁移 | feishuState 已按 bizAi 优先映射 |
| 版本安全 | Task 1 先 git init + 基线提交；每 Task 一提交 | 目录当前不是 git 仓库 |

**关键现状坐标**（实施前必读）：
- 群消息 @ 过滤：`lib/feishu.js:1097-1101`（watchAll 要 bypass 的就是这里）
- 业务线规则：`lib/feishu.js:56-90`（DEFAULT_BIZ_RULES / bizRules / bizOfChat）
- 有效 biz 映射：`lib/feishu.js:1423-1438`（feishuState messages.map，bizAi 优先）
- 事件聚合：`lib/triage.js:770-788`（pendingEvents，同会话同人 10 分钟）
- 分诊主流程：`lib/triage.js:361-432`（triageMessage）、`824+`（triageEvent）
- 自动流水线：`lib/triage.js:939-991`（runAutoTriageOnce，autoTodo 新鲜度门槛）
- 待办落库：`lib/triage.js:570-623`（commitTodo，相似合并/升优先级）
- 起会话：`lib/agent-bridge.js:114-218`（runAgentTask，sessionId `ai-workbench:tb_*`，setup 里 agentPresets.mount）
- 发卡片：`lib/feishu.js:1713-1766`（feishuPost / sendDraft，card schema 2.0）
- afterPoll 钩子：`lib/api.js:267-286`（setAfterPoll）
- 客户端导航：`client.js:7236-7296`（NAV_ORDER/NAV_ICONS/makeNavRows）、`959-967`（MODULES）
- 客户端 biz 筛选：`client.js:2737`（FeishuView sel.t==='biz'）、`5543`（TodosView bizF）
- 会话列表：`client.js:7139-7160`（RUNTIME.sessions.list → rows{id,title,displayTitle,cwd,updatedAt}）
- 现成宿主预设：`qhr-issue`（E:/Desktop/dsh-wallpapers/qhr/qhr-preset-bundle）、`quectel-platform`（E:/Desktop/dsh-wallpapers/feishu/quectel-platform-preset-bundle）、`workbench-analyst`（虚拟+真实双轨）
- 凭证：`~/.dsh/dsh-im-connect/channels.json` → feishu 通道 `config.{appId,appSecret,ownerOpenId}`；机器人 token 走 `getToken()`

---

## 1. 文件结构

**新建：**
| 文件 | 职责 |
|---|---|
| `lib/modules.js` | 模块注册表：读写 modules.json、种子迁移、三级路由解析、sticky 私聊绑定、watchAll 绑定查询。纯逻辑可注入 root，供 node:test |
| `lib/action-loop.js` | 闭环状态机：action 存储、卡片文案、回复解析（纯函数）、状态推进、飞书收发编排。存储可注入 root |
| `tests/modules.test.mjs` | 路由解析/种子迁移/sticky 绑定单测 |
| `tests/action-loop.test.mjs` | 回复解析/状态流转单测 |
| `docs/superpowers/plans/2026-11-27-business-modules.md` | 本计划 |

**修改：**
| 文件 | 改动 |
|---|---|
| `lib/feishu.js` | pollOnce watchAll bypass + 消息打 `watch`/`module` 标；feishuState 输出 module 字段与 modules 清单；新增 `sendCardToChat`/`sendNotifyCard` 导出；notifyChat 全量收集 |
| `lib/triage.js` | preset/provider/model/cwd 按模块解析；watch 消息按会话聚合；`listItems(module)`；commitTodo 后触发 loop 通知；bizFromLabel 与模块 id 对齐 |
| `lib/agent-bridge.js` | runAgentTask 增加 `module` 入参 → sessionId 前缀 + meta.module；setup 可选注册澄清 answerer |
| `lib/api.js` | /modules/*、/items、/loop/* 路由；/state 带 modules；setAfterPoll 挂 loop.scanReplies |
| `client.js` | 动态模块导航、ModuleView（五子标签）、ModuleSettings、ItemsView、LoopPanel/todo 卡闭环按钮、FeishuView/TodosView/SessionsView 增加模块过滤 prop |
| `package.json` | version 0.9.0；scripts.test = `node --test tests/` |
| `.gitignore` | 新建（node_modules、*.log、_triage.json 等运行时产物） |

**数据文件（`~/.dsh/ai-workbench/`）：**
- `modules.json`（新）注册表
- `action-loop.json`（新）闭环动作
- 既有 feishu-messages.json / feishu-triage.json / todos.json / feishu-drafts.json 结构只增字段不破坏

### modules.json 契约

```json
{
  "version": 1,
  "notifyChat": "",
  "p2pRouting": "ai",
  "modules": [
    {
      "id": "qhr",
      "name": "QHR",
      "enabled": true,
      "order": 1,
      "match": ["qhr"],
      "chats": ["oc_xxx"],
      "watchAll": true,
      "preset": "qhr-issue",
      "triagePreset": "",
      "provider": "",
      "model": "",
      "cwd": "",
      "autoTodo": true,
      "items": true,
      "loop": false
    }
  ]
}
```

字段语义：`chats` 显式绑定（群/私聊皆可，手动绑定最高优先）；`watchAll` 对绑定群全量收集（私聊本来就全量）；`preset` 处理任务的 agent 预设；`triagePreset` 空=用全局 `config.triagePreset`；`provider/model/cwd` 空=用 assistantConfig/analyst 路由；`loop` 该模块待办是否走飞书闭环（还需全局 notifyChat 非空）。

### action-loop.json 契约

```json
{
  "actions": [
    {
      "id": "act_<8hex>",
      "todoId": "todo_xxx",
      "module": "qhr",
      "state": "notified",
      "messageId": "om_xxx",
      "chatId": "oc_notify",
      "cardMessageId": "om_card",
      "taskId": "",
      "draftId": "",
      "error": "",
      "createdAt": 0,
      "updatedAt": 0,
      "turns": 0
    }
  ]
}
```

状态机：`notified → running → reviewing → sent | dismissed | failed`；`running ⇄ clarifying`（4b）；`reviewing → running`（修改意见再跑一轮，turns+1，上限 3）。任何状态可 `dismissed`（用户回复 2/忽略）。

### 回复解析规则（纯函数 `parseDecision(text, state)`）

- 去空白、全角转半角、小写。
- `notified`：`1|确定|确认|做|开始|处理|好|yes|y` → `start`；`2|忽略|不用|不做|跳过|no|n` → `dismiss`；其余 → `null`（不推进，避免误触）。
- `reviewing`：`1|发送|发|确认|ok|yes` → `send`；`2|丢弃|不发|取消|no` → `dismiss`；`改|修改|调整` 开头或 `revise:` 前缀 → `{kind:'revise', note}`；其余非空文本 → `{kind:'revise', note:text}`（把补充意见当修改指令）。
- `clarifying`：数字序号（可逗号分隔多选）→ 选项映射；其余文本 → custom 答案。
- 匹配范围：通知群内 `parentId === cardMessageId || rootId === cardMessageId` 的回复优先；无引用时兜底「该群最近一条 owner 消息且时间在卡片之后 30 分钟内」。只认 owner（senderId === ownerOpenId()）。

---

## Phase 1 — 模块注册表 + QHR 拆分（需求 1/4 地基）

### Task 1: git 基线 + 测试脚手架

**Files:** Create `.gitignore`；Modify `package.json`

- [ ] **Step 1:** 在插件根目录 `git init`，写 `.gitignore`：

```
node_modules/
*.log
_triage.json
```

- [ ] **Step 2:** `package.json` 加 `"scripts": {"test": "node --test"}`（自动发现；Node 22.18 不支持 `--test tests/` 目录参数），version 改 `0.9.0`。
- [ ] **Step 3:** 基线提交 `git add -A && git commit -m "chore: baseline before business-module refactor"`。
- [ ] **Step 4:** 验证 `git log --oneline` 有基线；`npm test` 报 no test files（正常）。

### Task 2: lib/modules.js 注册表 + 路由解析（TDD）

**Files:** Create `lib/modules.js`, `tests/modules.test.mjs`

- [ ] **Step 1: 写失败测试** `tests/modules.test.mjs`：

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createModuleStore } from '../lib/modules.js';

function tmpStore(seed) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-mod-'));
  if (seed) fs.writeFileSync(path.join(root, 'modules.json'), JSON.stringify(seed));
  return { store: createModuleStore(root), root };
}

test('种子迁移：无文件时从内置业务线生成 qhr/msg 等模块', () => {
  const { store } = tmpStore();
  const reg = store.read();
  const qhr = reg.modules.find((m) => m.id === 'qhr');
  assert.ok(qhr);
  assert.equal(qhr.preset, 'qhr-issue');
  assert.equal(qhr.watchAll, true);
  const msg = reg.modules.find((m) => m.id === 'msg');
  assert.equal(msg.preset, 'quectel-platform');
});

test('路由：显式绑定 > 关键词 > general；停用模块不参与', () => {
  const { store } = tmpStore({ version: 1, notifyChat: '', p2pRouting: 'ai', modules: [
    { id: 'qhr', name: 'QHR', enabled: true, order: 1, match: ['qhr'], chats: ['oc_bind'], watchAll: true, preset: 'qhr-issue', triagePreset: '', provider: '', model: '', cwd: '', autoTodo: true, items: true, loop: false },
  ] });
  assert.equal(store.moduleOfChat('oc_bind', '随便什么名').id, 'qhr');
  assert.equal(store.moduleOfChat('oc_other', 'QHR问题群').id, 'qhr');
  assert.equal(store.moduleOfChat('oc_other', '闲聊群').id, 'general');
  store.saveModule({ id: 'qhr', enabled: false });
  assert.equal(store.moduleOfChat('oc_bind', 'QHR群').id, 'general');
});

test('watchAll 只对绑定群生效', () => {
  const { store } = tmpStore();
  store.save({ modules: [{ id: 'qhr', name: 'QHR', enabled: true, order: 1, match: ['qhr'], chats: ['oc_a'], watchAll: true, preset: '', triagePreset: '', provider: '', model: '', cwd: '', autoTodo: true, items: true, loop: false }] });
  assert.equal(store.isWatchAll('oc_a'), true);
  assert.equal(store.isWatchAll('oc_keyword_only'), false); // 仅关键词命中不 watchAll
});

test('sticky 私聊绑定：最近20条≥60%同模块则写入 chats', () => {
  const { store } = tmpStore();
  const votes = Array.from({ length: 20 }, (_, i) => (i < 13 ? 'qhr' : 'general'));
  const bound = store.maybeStickyBind('oc_dm', votes);
  assert.equal(bound, 'qhr');
  assert.ok(store.read().modules.find((m) => m.id === 'qhr').chats.includes('oc_dm'));
  assert.equal(store.maybeStickyBind('oc_dm2', ['qhr', 'general']), null); // 样本不足
});

test('save 校验：id 唯一、非法 id 拒绝、enabled 默认', () => {
  const { store } = tmpStore();
  assert.throws(() => store.saveModule({ id: '../x', name: 'bad' }));
  const saved = store.saveModule({ id: 'qhr', name: 'QHR新', chats: ['oc_1'] });
  assert.equal(saved.name, 'QHR新');
  assert.equal(store.read().modules.filter((m) => m.id === 'qhr').length, 1);
});
```

- [ ] **Step 2:** `npm test` → FAIL（模块不存在）。
- [ ] **Step 3: 实现** `lib/modules.js`（完整代码）：

```js
/**
 * 业务模块注册表（热插拔核心）。
 * 配置驱动：modules.json 每次调用现读，改配置即生效，无需重启。
 * 路由三级：显式 chats 绑定 > 会话名关键词 > general；私聊另有 AI biz + sticky 绑定。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_ROOT = path.join(os.homedir(), '.dsh', 'ai-workbench');
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

// 种子：与 feishu.js DEFAULT_BIZ_RULES 对齐；qhr/msg 挂现成宿主预设。
const SEED = [
  { id: 'qhr', name: 'QHR', match: ['qhr'], preset: 'qhr-issue', watchAll: true, loop: true },
  { id: 'msg', name: '消息中台', match: ['消息中台', '消息中心', '消息平台'], preset: 'quectel-platform', watchAll: false, loop: false },
  { id: 'todo', name: '待办中台', match: ['待办中台', '待办平台'], preset: 'quectel-platform', watchAll: false, loop: false },
  { id: 'qmi', name: 'Q蜜', match: ['q蜜', 'qmi'], preset: '', watchAll: false, loop: false },
  { id: 'lr700a', name: 'LR700A', match: ['lr700'], preset: '', watchAll: false, loop: false },
];

function blank(id, name, extra) {
  return {
    id, name, enabled: true, order: 0, match: [], chats: [],
    watchAll: false, preset: '', triagePreset: '', provider: '', model: '', cwd: '',
    autoTodo: true, items: true, loop: false, ...extra,
  };
}

function normalize(reg) {
  const modules = (Array.isArray(reg.modules) ? reg.modules : [])
    .filter((m) => m && ID_RE.test(String(m.id || '')))
    .map((m, i) => ({
      ...blank(m.id, String(m.name || m.id)),
      ...m,
      order: Number.isFinite(m.order) ? m.order : i + 1,
      match: (Array.isArray(m.match) ? m.match : []).map((s) => String(s).toLowerCase()).filter(Boolean),
      chats: [...new Set((Array.isArray(m.chats) ? m.chats : []).map(String).filter(Boolean))],
      enabled: m.enabled !== false,
    }));
  modules.sort((a, b) => a.order - b.order);
  return { version: 1, notifyChat: String(reg.notifyChat || ''), p2pRouting: reg.p2pRouting === 'keyword' ? 'keyword' : 'ai', modules };
}

export function createModuleStore(root = DEFAULT_ROOT) {
  const file = path.join(root, 'modules.json');
  function read() {
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 首次 */ }
    if (!raw || !Array.isArray(raw.modules)) {
      const seeded = normalize({ modules: SEED.map((s, i) => blank(s.id, s.name, { ...s, order: i + 1 })) });
      write(seeded);
      return seeded;
    }
    return normalize(raw);
  }
  function write(reg) {
    fs.mkdirSync(root, { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(normalize(reg), null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  }
  function save(reg) { write(reg); return read(); }
  function saveModule(input) {
    const id = String(input?.id || '');
    if (!ID_RE.test(id)) throw new Error('模块 id 只能是小写字母/数字/下划线/连字符');
    const reg = read();
    const idx = reg.modules.findIndex((m) => m.id === id);
    const merged = { ...(idx >= 0 ? reg.modules[idx] : blank(id, String(input.name || id))), ...input, id };
    if (idx >= 0) reg.modules[idx] = merged; else reg.modules.push(merged);
    write(reg);
    return read().modules.find((m) => m.id === id);
  }
  function removeModule(id) {
    const reg = read();
    reg.modules = reg.modules.filter((m) => m.id !== id);
    write(reg);
    return { ok: true };
  }
  function moduleOfChat(chatId, chatName) {
    const reg = read();
    const list = reg.modules.filter((m) => m.enabled);
    const byChat = list.find((m) => m.chats.includes(String(chatId)));
    if (byChat) return byChat;
    const text = String(chatName || '').toLowerCase();
    if (text) {
      const byName = list.find((m) => m.match.some((token) => text.includes(token)));
      if (byName) return byName;
    }
    return { id: 'general', name: '通用', enabled: true, match: [], chats: [], watchAll: false, preset: '', triagePreset: '', provider: '', model: '', cwd: '', autoTodo: true, items: false, loop: false };
  }
  function isWatchAll(chatId) {
    const reg = read();
    return reg.modules.some((m) => m.enabled && m.watchAll && m.chats.includes(String(chatId)));
  }
  function watchAllChats() {
    const reg = read();
    const out = new Set();
    for (const m of reg.modules) if (m.enabled && m.watchAll) for (const c of m.chats) out.add(c);
    if (reg.notifyChat) out.add(reg.notifyChat); // 通知群必须全量收，否则收不到确认回复
    return out;
  }
  /** 私聊 sticky：votes 为该 chat 最近已分诊消息的模块 id 序列（新→旧截20）。 */
  function maybeStickyBind(chatId, votes) {
    const sample = (votes || []).slice(0, 20);
    if (sample.length < 5) return null;
    const count = {};
    for (const v of sample) count[v] = (count[v] || 0) + 1;
    const [top, n] = Object.entries(count).sort((a, b) => b[1] - a[1])[0];
    if (top === 'general' || n / sample.length < 0.6) return null;
    const reg = read();
    const mod = reg.modules.find((m) => m.id === top && m.enabled);
    if (!mod || mod.chats.includes(String(chatId))) return mod ? top : null;
    mod.chats.push(String(chatId));
    write(reg);
    return top;
  }
  return { read, save, saveModule, removeModule, moduleOfChat, isWatchAll, watchAllChats, maybeStickyBind, file };
}

// 宿主单例（api/feishu/triage 共用）；测试用 createModuleStore(tmpRoot)。
export const moduleStore = createModuleStore();
```

- [ ] **Step 4:** `npm test` → PASS（5 个测试）。
- [ ] **Step 5:** 提交 `git add lib/modules.js tests/modules.test.mjs && git commit -m "feat: hot-pluggable business module registry with 3-level routing"`。

### Task 3: /modules API + /state 集成

**Files:** Modify `lib/api.js`, `lib/feishu.js`

- [ ] **Step 1:** `lib/api.js` 顶部 import：`import { moduleStore } from './modules.js';`
- [ ] **Step 2:** GET 区（`/db/stats` 路由后）加：

```js
if (method === 'GET' && route === '/modules') {
  const reg = moduleStore.read();
  send(res, 200, { ok: true, ...reg, chats: feishuState().chats, presets: await listPresets() });
  return;
}
```

- [ ] **Step 3:** POST 区（`/rules/remove` 后）加：

```js
if (route === '/modules/save') {
  try { send(res, 200, { ok: true, module: moduleStore.saveModule(body.module || body) }); }
  catch (error) { send(res, 200, { ok: false, error: String(error?.message || error) }); }
  return;
}
if (route === '/modules/delete') { send(res, 200, moduleStore.removeModule(String(body.id || ''))); return; }
if (route === '/modules/config') {
  const reg = moduleStore.read();
  if (typeof body.notifyChat === 'string') reg.notifyChat = body.notifyChat;
  if (body.p2pRouting) reg.p2pRouting = body.p2pRouting;
  send(res, 200, { ok: true, ...moduleStore.save(reg) });
  return;
}
```

- [ ] **Step 4:** `state()`（api.js:205-214）返回对象加 `modules: moduleStore.read()`。
- [ ] **Step 5:** `lib/feishu.js` feishuState() 的 messages.map（1423-1438）里，eff 计算后追加模块解析：

```js
// 文件顶部 import { moduleStore } from './modules.js';
const mod = moduleStore.moduleOfChat(row.chatId, chatName);
const effMod = row.bizAi && mod.id === 'general'
  ? (moduleStore.read().modules.find((m) => m.id === row.bizAi && m.enabled) || mod)
  : mod;
// return 对象追加：
module: effMod.id,
moduleName: effMod.name,
```

注意：显式绑定/关键词命中优先；只有落到 general 时才用 AI biz 提升（私聊场景）。`biz/bizLabel` 字段保留不动（旧筛选兼容）。
- [ ] **Step 6:** feishuState() 顶层 return 追加 `modules: moduleStore.read()`（与 /state 重复无害，飞书标签页独立刷新时用）。
- [ ] **Step 7:** 验证：重启 DSH（或 plugin_manager 重载 ai-workbench 行），`curl http://127.0.0.1:3080/ai-workbench/api/modules` 返回 qhr/msg 种子；`curl .../state` 的 messages 带 module 字段。
- [ ] **Step 8:** 提交。

### Task 4: 客户端动态导航 + ModuleView 骨架 + 模块设置

**Files:** Modify `client.js`

- [ ] **Step 1:** `/state` 已带 modules。WorkbenchHome（7086+）里 `var modules = (data.state.data && data.state.data.modules && data.state.data.modules.modules) || [];`（注意双层 modules：注册表对象.modules 数组）。
- [ ] **Step 2:** 导航改造（7236-7296）：NAV_ORDER 保留全局项；在 makeNavRows 输出后追加「业务模块」分组标题 + 每个 enabled 模块一行（icon 用 IconGrid 或首字母色块，badge=该模块未读消息数，从 `S.feishu.recent`/messages 按 `row.module===m.id` 计数；点击 `setTab('mod:' + m.id)`）。MODULES（959-967）不动，模块项动态拼。
- [ ] **Step 3:** body 分支（7343-7391）加：

```js
} else if (String(tab).indexOf('mod:') === 0) {
  var modId = tab.slice(4);
  var mod = null;
  modules.forEach(function (m) { if (m.id === modId) mod = m; });
  body = mod
    ? h(ModuleView, { module: mod, data: data.state.data, sessions: sessions, notify: notify, reload: data.reload, go: setTab, openSession: openSession, goFeishu: goFeishu, goTodo: goTodo, todoByMessage: todoByMessage })
    : h(DarkEmptyState, { title: '模块不存在', hint: '可能已被删除，刷新一下' });
}
```

- [ ] **Step 4:** 新组件 `ModuleView(props)`：顶部标题行（模块名 + preset 胶囊 + 「设置」按钮切 sub tab）+ 子标签栏 `消息/事项/待办/AI 对话/设置`（useState sub，默认 'messages'）。渲染：
  - messages → `h(FeishuView, {...原有 props, moduleFilter: props.module.id})`
  - items → Phase 2 接入，先占位 `h(DarkEmptyState, {title:'事项专区建设中'})`
  - todos → `h(TodosView, {...原有 props, moduleFilter: props.module.id})`
  - sessions → Phase 3 接入，先占位
  - settings → `h(ModuleSettings, { module: props.module, reload: props.reload, notify: props.notify })`
  布局复用 FeishuView 的全屏模式（tab 为 mod:* 时与 feishu/todos 同样隐藏左侧 300px 栏，见 7571/7581 的条件，把 `tab === 'feishu' || tab === 'todos'` 扩为 `|| String(tab).indexOf('mod:') === 0`）。
- [ ] **Step 5:** FeishuView 加 `moduleFilter` prop：在消息行过滤处（sel 判断 2737 附近）追加 `if (props.moduleFilter && (row.module || 'general') !== props.moduleFilter) return false;`；侧栏 biz 分组在模块视图下隐藏（传 moduleFilter 时不渲染 biz 选择器）。TodosView 同理：5543 的 bizF 过滤前追加 moduleFilter 过滤（`row.biz === moduleFilter`，general 模块匹配空 biz）。
- [ ] **Step 6:** 新组件 `ModuleSettings(props)`（表单，复用 TextInput/GhostButton/Pill/FeishuToggle 现有件）：
  - 字段：名称、匹配关键词（逗号分隔）、绑定会话（多选列表，数据源 `/modules` 返回的 chats，含搜索框 + 手动贴 chat_id 输入）、watchAll 开关、处理预设下拉（`/modules` 返回 presets）、分析预设下拉（空=全局）、autoTodo 开关、事项开关、闭环开关、cwd/provider/model 高级折叠。
  - 保存 → `api('/modules/save', {module: form})` → `props.reload()` + notify('已保存，即时生效')。
  - 删除按钮（二次确认用内联「再点一次确认删除」态，不用 window.confirm）→ `/modules/delete`。
  - 全局设置区（仅当 props.module 为空或单独入口）：notifyChat 下拉（已知群列表）+ p2pRouting 选择 → `/modules/config`。放一个「模块管理」入口在导航底部（⚙ 行），打开全局设置面板（新增/排序模块）。
- [ ] **Step 7:** 验证（浏览器，webapp-testing 或 ego-browser）：打开工作台 → 导航出现 QHR/消息中台 → 点 QHR → 消息子标签只显示 QHR 群/私聊消息 → 设置里改绑定会话保存 → 60 秒内/手动刷新后路由变化。截图留档。
- [ ] **Step 8:** 提交。

**Phase 1 验收：** QHR 群聊+已绑定私聊消息全部出现在 QHR 模块；新增模块纯配置完成、无需重启；旧全局视图不回归。

---

## Phase 2 — watchAll 全量监听 + 事项专区（需求 2）

### Task 5: 采集器 watchAll bypass（TDD 纯函数 + 集成）

**Files:** Modify `lib/feishu.js`；Modify `tests/modules.test.mjs`（追加）

- [ ] **Step 1:** pollOnce 的 @ 过滤（1097-1101）改为：

```js
const watchAll = watchSet.has(chatId); // pollOnce 开头：const watchSet = moduleStore.watchAllChats();
if (!isDm && !watchAll) {
  const ids = mentions.map((row) => row.id);
  const hit = (botOpenId && ids.includes(botOpenId)) || userOpenIds.some((id) => ids.includes(id));
  if (!hit && !isMeMsg) continue;
}
```

rec 对象（1111-1130）追加 `watch: watchAll && !isDm ? true : undefined`。
- [ ] **Step 2:** 通知群保障：pollOnce 会话队列过滤（1051-1057）处，`moduleStore.read().notifyChat` 若在 store.chats 中则强制 enabled（不受 config.chats[chatId].enabled=false 影响）；不在则尝试加入 manualChats（type group）。
- [ ] **Step 3:** 验证：把 QHR 模块 watchAll=true 并绑定一个真实 QHR 群 → `/feishu/refresh` → `/feishu/state` 里该群出现未 @ 我的消息（watch:true）。注意首轮回补上限 FIRST_BACKFILL_HOURS=24h。
- [ ] **Step 4:** 提交。

### Task 6: watch 消息按会话聚合 + 模块级分诊参数

**Files:** Modify `lib/triage.js`

- [ ] **Step 1:** pendingEvents（773-788）聚合条件改造：watch 消息按 `chatId` 聚合（不限 senderId），非 watch 保持原逻辑：

```js
const sameEvent = cur && cur.chatId === row.chatId && t - cur.last <= EVENT_GAP_MS
  && (row.watch ? cur.watch === true : (cur.senderId === row.senderId && !cur.watch));
```

cur 初始化带 `watch: !!row.watch`。事件内混入自己发的消息时剔除（pendingForAuto 已滤 senderId===me）。
- [ ] **Step 2:** triageMessage（376-387）与 triageEvent 的预设解析改为模块优先：

```js
const mod = moduleStore.moduleOfChat(row.chatId, row.chatName);
const preset = String(body.preset || mod.triagePreset || (feishuState().config || {}).triagePreset || ANALYST_PRESET_ID);
// provider/model/cwd：body > mod.provider/mod.model/mod.cwd > routing > base
```

runAutoTriageOnce（939+）的 `config.preset` 同样按事件首条消息的模块解析（每事件可能不同模块）。autoTodo 门槛追加模块开关：`mod.autoTodo !== false`。
- [ ] **Step 3:** watch 事件的 SCHEMA 增补一行（buildPromptMulti，796-821）：`这是全量监听的群消息片段，多数与我无关：只有确实需要我行动才给 todo；summary 概括这段讨论的要点。`（仅 ev.watch 时注入）。
- [ ] **Step 4:** 验证：观察自动分诊日志（/feishu/auto），QHR 群闲聊聚合为单事件、todo 为 null、不灌待办；真实求助产生待办。
- [ ] **Step 5:** 提交。

### Task 7: listItems + /items 路由 + ItemsView

**Files:** Modify `lib/triage.js`, `lib/api.js`, `client.js`

- [ ] **Step 1:** triage.js 新增导出（完整代码）：

```js
/** 事项专区：模块内已分诊消息/事件 → 要点卡片（重要优先）。 */
export function listItems(moduleId, limit = 200) {
  const state = feishuState();
  const byMessage = readTriage().byMessage || {};
  const seenEvent = new Set();
  const out = [];
  for (const row of (state.messages || []).slice().reverse()) {
    const mod = row.module || 'general';
    if (moduleId && mod !== moduleId) continue;
    const t = byMessage[row.id];
    if (!t) continue;
    const key = row.rootId || row.parentId || row.id; // 同话题折成一张卡
    if (seenEvent.has(key)) continue;
    seenEvent.add(key);
    out.push({
      messageId: row.id, chatId: row.chatId, chatName: row.chatName, chatType: row.chatType,
      time: Number(row.time || 0), link: row.link || '', senderName: row.senderName || '',
      summary: t.summary || '', category: t.category || 'other', categoryLabel: t.categoryLabel || '其他',
      urgency: t.urgency || 'P2', reason: t.reason || '', biz: t.biz || mod, bizLabel: t.bizLabel || '',
      scene: t.scene || '其他', todoId: row.todoId || '', watch: !!row.watch,
      important: t.urgency === 'P0' || t.urgency === 'P1' || ['bug', 'need', 'ask'].includes(t.category),
    });
    if (out.length >= limit) break;
  }
  return out.sort((a, b) => (b.important - a.important) || (b.time - a.time));
}
```

- [ ] **Step 2:** api.js GET 区加 `/items`：`send(res, 200, { ok: true, items: listItems(url.searchParams.get('module') || '', Number(url.searchParams.get('limit') || 200)) });`（import listItems）。
- [ ] **Step 3:** client.js 新组件 `ItemsView(props)`：props={moduleId, notify, goFeishu, goTodo}。自取数 `api('/items?module=' + moduleId)` + 60s 静默刷新（模式抄 useWorkbenchData 1028-1060）。顶部过滤胶囊：`重要 / 全部 / 已建待办`（默认重要）。卡片行：urgency 色点（P0 红/P1 橙/P2 灰，复用 CATEGORY_COLOR 思路）+ summary + chatName·senderName·clockOf(time) + categoryLabel 胶囊 + 「看原文」（goFeishu({messageId})）+「去待办」（todoId 时 goTodo）。空态 DarkEmptyState。样式全部走 DC.* 主题变量，卡片复用 Card/Pill 现有组件。
- [ ] **Step 4:** ModuleView items 子标签接 ItemsView（替换占位）。
- [ ] **Step 5:** 验证：QHR 模块事项页出现群讨论要点卡，重要过滤生效，点「看原文」跳飞书消息定位。
- [ ] **Step 6:** 提交。

**Phase 2 验收：** QHR 绑定群全量消息入库→聚合分诊→事项专区呈现要点，需要我做的进待办；token 消耗可控（一事件一次）。

---

## Phase 3 — 模块预设 + AI 会话分区（需求 3）

### Task 8: agent-bridge 模块入参 + sessionId 分区

**Files:** Modify `lib/agent-bridge.js`, `lib/api.js`

- [ ] **Step 1:** runAgentTask（114+）input 增加 `module`：

```js
const moduleId = String(input.module || '').trim();
const sessionId = 'ai-workbench:' + (moduleId ? moduleId + ':' : '') + id;
// meta: { cwd, agentPreset: preset, ...(moduleId ? { module: moduleId } : {}) }
```

task 记录与 getTask 输出追加 module 字段。
- [ ] **Step 2:** `/feishu/ask`（api.js:626-664）：target 消息解析模块 `const mod = moduleStore.moduleOfChat(target.chatId, target.chatName);`，preset 默认链 `body.preset || mod.preset || assistant.preset || 'standard'`；runAgentTask 传 `module: mod.id === 'general' ? '' : mod.id`，cwd/provider/model 同样模块优先。
- [ ] **Step 3:** 验证：QHR 模块消息点「交给 AI」→ 起会话 preset=qhr-issue → `/feishu/drafts` 的 task.sessionId 形如 `ai-workbench:qhr:tb_*`；DSH 会话列表出现该会话且预设正确。
- [ ] **Step 4:** 提交。

### Task 9: 模块「AI 对话」子标签

**Files:** Modify `client.js`

- [ ] **Step 1:** SessionsView（6215+）加 `sessionFilter` prop：shown 过滤链首行加 `if (props.sessionFilter && String(row.id).indexOf(props.sessionFilter) !== 0) return false;`；标题文案 props.sessionFilter 时显示「本模块的 AI 对话」。
- [ ] **Step 2:** ModuleView sessions 子标签：`h(SessionsView, { sessions: props.sessions, openSession: props.openSession, sessionFilter: 'ai-workbench:' + props.module.id + ':' })`。
- [ ] **Step 3:** 模块消息卡/待办卡上「交给 AI」入口传模块（FeishuRow 的 ask 调用带 preset=mod.preset；后端已兜底，前端仅展示预设名）。
- [ ] **Step 4:** 验证：QHR 模块 AI 对话页只列 `ai-workbench:qhr:*` 会话，点开右栏摘要正常（session-feed 走 sessionId 无关前缀）；全局对话页不受影响。
- [ ] **Step 5:** 提交。

**Phase 3 验收：** 每模块独立预设+独立会话分区；QHR 用 qhr-issue、消息中台用 quectel-platform 处理任务。

---

## Phase 4 — 飞书处理闭环（需求 5）

### Task 10: lib/action-loop.js 状态机 + 回复解析（TDD）

**Files:** Create `lib/action-loop.js`, `tests/action-loop.test.mjs`

- [ ] **Step 1: 失败测试** `tests/action-loop.test.mjs`：

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { parseDecision, createLoopStore } from '../lib/action-loop.js';

test('parseDecision notified', () => {
  assert.equal(parseDecision('1', 'notified').kind, 'start');
  assert.equal(parseDecision('确定', 'notified').kind, 'start');
  assert.equal(parseDecision('2', 'notified').kind, 'dismiss');
  assert.equal(parseDecision('忽略', 'notified').kind, 'dismiss');
  assert.equal(parseDecision('今天天气不错', 'notified'), null);
});
test('parseDecision reviewing', () => {
  assert.equal(parseDecision('1', 'reviewing').kind, 'send');
  assert.equal(parseDecision('发送', 'reviewing').kind, 'send');
  assert.equal(parseDecision('2', 'reviewing').kind, 'dismiss');
  assert.deepEqual(parseDecision('修改：语气再客气一点', 'reviewing'), { kind: 'revise', note: '语气再客气一点' });
  assert.deepEqual(parseDecision('把单号也带上', 'reviewing'), { kind: 'revise', note: '把单号也带上' });
});
test('状态机推进与非法转移', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-loop-'));
  const store = createLoopStore(root);
  const a = store.create({ todoId: 'todo_1', module: 'qhr', messageId: 'om_1', chatId: 'oc_n' });
  assert.equal(a.state, 'notified');
  assert.equal(store.transition(a.id, 'running').state, 'running');
  assert.equal(store.transition(a.id, 'reviewing').state, 'reviewing');
  assert.equal(store.transition(a.id, 'sent').state, 'sent');
  assert.throws(() => store.transition(a.id, 'running')); // 终态不可再转
  assert.equal(store.byCard('om_card_x'), null);
});
```

- [ ] **Step 2:** `npm test` → FAIL。
- [ ] **Step 3: 实现** `lib/action-loop.js`：

```js
/**
 * 飞书处理闭环状态机。
 * notified → running → reviewing → sent|dismissed|failed；reviewing→running 为修改重跑（≤3轮）。
 * 存储与飞书收发分离：本文件只管状态与解析，发送编排在 api.js 钩子里调 feishu.js。
 */
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto';

const DEFAULT_ROOT = path.join(os.homedir(), '.dsh', 'ai-workbench');
const LEGAL = {
  notified: ['running', 'dismissed', 'failed'],
  running: ['reviewing', 'clarifying', 'failed', 'dismissed'],
  clarifying: ['running', 'failed', 'dismissed'],
  reviewing: ['sent', 'running', 'dismissed', 'failed'],
  sent: [], dismissed: [], failed: ['running', 'dismissed'],
};
const START_WORDS = ['1', '确定', '确认', '做', '开始', '处理', '好', 'yes', 'y'];
const DISMISS_WORDS = ['2', '忽略', '不用', '不做', '跳过', 'no', 'n'];
const SEND_WORDS = ['1', '发送', '发', '确认', 'ok', 'yes', 'y'];

export function parseDecision(text, state) {
  const t = String(text || '').trim().toLowerCase().replace(/\s+/g, '');
  if (!t) return null;
  if (state === 'notified') {
    if (START_WORDS.includes(t)) return { kind: 'start' };
    if (DISMISS_WORDS.includes(t)) return { kind: 'dismiss' };
    return null;
  }
  if (state === 'reviewing') {
    if (SEND_WORDS.includes(t)) return { kind: 'send' };
    if (DISMISS_WORDS.includes(t)) return { kind: 'dismiss' };
    const raw = String(text || '').trim();
    const m = raw.match(/^(?:修改|改|调整)[:：]?\s*([\s\S]*)$/);
    if (m) return { kind: 'revise', note: m[1] || raw };
    return { kind: 'revise', note: raw };
  }
  return null;
}

export function createLoopStore(root = DEFAULT_ROOT) {
  const file = path.join(root, 'action-loop.json');
  function read() {
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return { actions: Array.isArray(j.actions) ? j.actions : [] }; }
    catch { return { actions: [] }; }
  }
  function write(data) {
    fs.mkdirSync(root, { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ actions: data.actions.slice(0, 500) }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  }
  function create(input) {
    const data = read();
    const existing = data.actions.find((a) => a.todoId === input.todoId && !['sent', 'dismissed'].includes(a.state));
    if (existing) return existing; // 同一待办不重复发起
    const action = { id: 'act_' + crypto.randomUUID().slice(0, 8), todoId: input.todoId, module: input.module || '', state: 'notified', messageId: input.messageId || '', chatId: input.chatId || '', cardMessageId: '', taskId: '', draftId: '', error: '', turns: 0, createdAt: Date.now(), updatedAt: Date.now() };
    data.actions.unshift(action); write(data); return action;
  }
  function get(id) { return read().actions.find((a) => a.id === id) || null; }
  function byCard(cardMessageId) { return read().actions.find((a) => a.cardMessageId && a.cardMessageId === cardMessageId) || null; }
  function byTodo(todoId) { return read().actions.find((a) => a.todoId === todoId) || null; }
  function list(moduleId) { return read().actions.filter((a) => !moduleId || a.module === moduleId); }
  function patch(id, fields) {
    const data = read(); const a = data.actions.find((x) => x.id === id);
    if (!a) return null; Object.assign(a, fields, { updatedAt: Date.now() }); write(data); return a;
  }
  function transition(id, next, fields) {
    const a = get(id); if (!a) throw new Error('动作不存在');
    if (!LEGAL[a.state].includes(next)) throw new Error(`非法状态转移 ${a.state} → ${next}`);
    if (next === 'running' && a.state === 'reviewing' && a.turns >= 3) throw new Error('修改重跑已达 3 轮上限');
    return patch(id, { ...fields, state: next, turns: next === 'running' && a.state === 'reviewing' ? a.turns + 1 : a.turns });
  }
  return { read, create, get, byCard, byTodo, list, patch, transition, file };
}
export const loopStore = createLoopStore();
```

- [ ] **Step 4:** `npm test` → PASS。
- [ ] **Step 5:** 提交。

### Task 11: 飞书通知卡片发送

**Files:** Modify `lib/feishu.js`

- [ ] **Step 1:** 新增导出（完整代码，复用 feishuPost/getToken）：

```js
/** 向指定会话发互动卡片，返回 message_id。闭环通知/澄清/结果都用它。 */
export async function sendCardToChat(chatId, card) {
  const data = await feishuPost('/im/v1/messages?receive_id_type=chat_id', {
    receive_id: chatId, msg_type: 'interactive', content: JSON.stringify(card),
  });
  return data.message_id || '';
}

export function todoNotifyCard(todo, mod, actionId) {
  const src = todo.source || {};
  return {
    schema: '2.0', config: { wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: `【${mod.name}】新待办` }, template: todo.priority === 'P0' ? 'red' : todo.priority === 'P1' ? 'orange' : 'blue' },
    body: { elements: [
      { tag: 'markdown', content: `**${todo.text}**\n优先级 ${todo.priority}${todo.due ? ' · 截止 ' + todo.due : ''}\n来自：${src.chatName || ''} ${src.senderName || ''}\n> ${String(src.quote || '').slice(0, 200)}` },
      { tag: 'markdown', content: '回复 **1** 交给 AI 处理 · 回复 **2** 忽略' },
      { tag: 'button', text: { tag: 'plain_text', content: '在工作台打开' }, type: 'default', behaviors: [{ type: 'open_url', default_url: 'http://127.0.0.1:3080/' }] },
    ] },
  };
}

export function resultReviewCard(draft, mod) {
  return {
    schema: '2.0', config: { wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: `【${mod.name}】处理完成，待审阅` }, template: 'green' },
    body: { elements: [
      { tag: 'markdown', content: String(draft.text || '').slice(0, 2500) },
      { tag: 'markdown', content: '回复 **1** 发送到原会话 · **2** 丢弃 · 直接回复修改意见可重跑' },
      { tag: 'button', text: { tag: 'plain_text', content: '打开原消息' }, type: 'default', behaviors: [{ type: 'open_url', default_url: draft.link || 'https://app.feishu.cn' }] },
    ] },
  };
}

export function clarifyCard(questions, mod) {
  const lines = [];
  (questions || []).forEach((q, qi) => {
    lines.push(`**${qi + 1}. ${q.question}**`);
    (q.options || []).forEach((o, oi) => lines.push(`${oi + 1}) ${o.label}${o.description ? ' — ' + o.description : ''}`));
  });
  return {
    schema: '2.0', config: { wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: `【${mod.name}】AI 需要你确认` }, template: 'yellow' },
    body: { elements: [
      { tag: 'markdown', content: lines.join('\n').slice(0, 2500) },
      { tag: 'markdown', content: '回复选项序号（多选用逗号分隔），或直接回复文字' },
    ] },
  };
}
```

- [ ] **Step 2:** 验证（手动）：配置 notifyChat 后调 `sendCardToChat(notifyChat, todoNotifyCard(...))`（可经 Task 12 的 /loop/start 触发），飞书群收到卡片。
- [ ] **Step 3:** 提交。

### Task 12: 闭环编排 — 发起/确认/处理/审阅/发送

**Files:** Modify `lib/api.js`, `lib/triage.js`

- [ ] **Step 1:** triage.js commitTodo 新建分支（619-622 附近）成功后触发通知（import 循环注意：triage 不直接 import api，用回调注入）：

```js
// triage.js 顶部：let todoHook = null; export function setTodoHook(fn) { todoHook = fn; }
// commitTodo 新建成功后：
if (todoHook) { try { todoHook(todo, row); } catch { /* 闭环失败不影响待办 */ } }
```

- [ ] **Step 2:** api.js registerWorkbenchApi 内接线（完整编排代码）：

```js
import { loopStore, parseDecision } from './action-loop.js';
import { sendCardToChat, todoNotifyCard, resultReviewCard } from './feishu.js';
import { setTodoHook } from './triage.js';

// registerWorkbenchApi 内：
const modOf = (chatId, name) => moduleStore.moduleOfChat(chatId, name);
async function notifyTodo(todo, row) {
  const reg = moduleStore.read();
  if (!reg.notifyChat) return;
  const mod = modOf(row?.chatId || todo.source?.chatId, row?.chatName || todo.source?.chatName);
  if (!mod.loop || mod.id === 'general') return;
  const action = loopStore.create({ todoId: todo.id, module: mod.id, messageId: todo.source?.messageId || '', chatId: reg.notifyChat });
  if (action.cardMessageId) return; // 已通知过
  const cardId = await sendCardToChat(reg.notifyChat, todoNotifyCard(todo, mod, action.id));
  loopStore.patch(action.id, { cardMessageId: cardId });
}
setTodoHook((todo, row) => { notifyTodo(todo, row).catch(() => {}); });

async function startAction(action) {
  const reg = moduleStore.read();
  const mod = moduleStore.read().modules.find((m) => m.id === action.module) || {};
  const drafts = readDrafts();
  const src = (feishuState().messages || []).find((m) => m.id === action.messageId);
  const todo = listTodos().find((t) => t.id === action.todoId);
  const prompt = src ? buildPrompt(src, `待办：${todo?.text || ''}。请处理并给出可直接回复对方的最终答复。`) : `待办：${todo?.text || ''}\n出处：${todo?.source?.quote || ''}`;
  const task = await runAgentTask({
    prompt, module: action.module,
    preset: mod.preset || 'standard',
    cwd: mod.cwd || assistantConfig().cwd,
    provider: mod.provider || undefined, model: mod.model || undefined,
    title: String(todo?.text || '').slice(0, 80),
    systemPrompt: '本次为飞书自动处理模式：无法向用户提问时按最可能假设继续，并在答复开头列出假设与待确认点。', // 4b 落地后移除
  });
  loopStore.transition(action.id, 'running', { taskId: task.id });
}

async function finishAction(action) {
  const task = getTask(action.taskId);
  if (!task || task.status === 'running') return;
  if (task.status === 'error') {
    loopStore.transition(action.id, 'failed', { error: task.error || '处理失败' });
    await sendCardToChat(action.chatId, { schema: '2.0', header: { title: { tag: 'plain_text', content: '处理失败' }, template: 'red' }, body: { elements: [{ tag: 'markdown', content: `${task.error || ''}\n回复 **1** 重试 · **2** 放弃` }] } }).then((cid) => loopStore.patch(action.id, { cardMessageId: cid }));
    return;
  }
  const draft = upsertDraft({ id: 'draft_' + action.taskId, taskId: action.taskId, messageId: action.messageId, chatId: action.chatId === moduleStore.read().notifyChat ? (listTodos().find((t) => t.id === action.todoId)?.source?.chatId || '') : action.chatId, title: String(task.title || 'AI 答复'), text: task.text || '', preset: task.preset, status: 'pending', link: listTodos().find((t) => t.id === action.todoId)?.source?.link || '', createdAt: Date.now() });
  const mod = moduleStore.read().modules.find((m) => m.id === action.module) || { name: action.module };
  const cid = await sendCardToChat(action.chatId, resultReviewCard(draft, mod));
  loopStore.transition(action.id, 'reviewing', { draftId: draft.id, cardMessageId: cid });
}

/** afterPoll 钩子：扫通知群新回复，推进所有活跃 action。 */
async function scanLoopReplies() {
  const reg = moduleStore.read();
  if (!reg.notifyChat) return;
  const active = loopStore.list().filter((a) => ['notified', 'reviewing', 'failed'].includes(a.state));
  if (!active.length) return;
  const msgs = (feishuState().messages || []).filter((m) => m.chatId === reg.notifyChat);
  const meId = feishuState().me.openId;
  for (const action of active) {
    const replies = msgs.filter((m) => m.senderId === meId && Number(m.time) > action.updatedAt - 60000 &&
      (m.parentId === action.cardMessageId || m.rootId === action.cardMessageId ||
        (!m.parentId && !m.rootId && Number(m.time) > action.createdAt && Number(m.time) - action.createdAt < 30 * 60000)));
    for (const reply of replies.slice(-1)) {
      const state = action.state === 'failed' ? 'notified' : action.state;
      const decision = parseDecision(reply.text, state);
      if (!decision) continue;
      if (decision.kind === 'dismiss') { loopStore.transition(action.id, 'dismissed'); if (action.draftId) discardDraft(action.draftId); continue; }
      if (decision.kind === 'start' && (action.state === 'notified' || action.state === 'failed')) { await startAction(action); continue; }
      if (decision.kind === 'send' && action.state === 'reviewing') { await sendDraft(action.draftId); loopStore.transition(action.id, 'sent'); updateTodo({ id: action.todoId, status: 'done' }); continue; }
      if (decision.kind === 'revise' && action.state === 'reviewing') {
        const draft = readDrafts().find((d) => d.id === action.draftId);
        const task = await runAgentTask({ prompt: `上一版答复：\n${draft?.text || ''}\n\n修改意见：${decision.note}\n\n请输出修改后的最终答复正文。`, module: action.module, preset: (moduleStore.read().modules.find((m) => m.id === action.module) || {}).preset || 'standard', title: '修改重跑' });
        loopStore.transition(action.id, 'running', { taskId: task.id });
      }
    }
  }
  // running 任务收尾
  for (const action of loopStore.list().filter((a) => a.state === 'running')) await finishAction(action);
}
```

注意：`startAction` 里 draft.chatId 必须是**原消息所在会话**（sendDraft 按 messageId reply，chatId 仅展示用），上面写法以 todo.source 为准；实施时统一从 todo.source 取 chatId/chatName/link，避免绕。
- [ ] **Step 3:** setAfterPoll（api.js:267-286）追加 `try { scanLoopReplies().catch(() => {}); } catch {}`；`/feishu/refresh` 成功分支也 kick 一次。
- [ ] **Step 4:** running 收尾时机：afterPoll 每轮（pollMinutes 分钟）才扫一次太慢——加 12s 轻量定时器只跑 `finishAction` 部分（复用 autoTriage 的定时器模式，在 registerWorkbenchApi 里 setInterval(() => scanLoopRunning().catch(()=>{}), 12000).unref()，dispose 时 clear）。scanLoopReplies 拆出 scanLoopRunning 供其调用。
- [ ] **Step 5:** POST 路由（手动兜底，工作台 UI 用）：

```js
if (route === '/loop/start') { /* body.todoId → 找/建 action → startAction */ }
if (route === '/loop/send') { /* body.actionId → sendDraft + transition sent + updateTodo done */ }
if (route === '/loop/dismiss') { /* body.actionId → transition dismissed + discardDraft */ }
if (route === '/loop/state') { /* GET 已加在 GET 区：loopStore.list(module) + getTask 实时态 */ }
```

（GET /loop/state 放 GET 区，返回 actions 合并 liveText/liveStatus，模式抄 withTasks。）
- [ ] **Step 6:** 端到端验证（真实飞书）：配置 notifyChat（建一个只有我和机器人的群，设置里绑定）→ QHR 群发一条测试求助 → 自动待办 → 通知群收卡片 → 回复 1 → DSH 起 qhr-issue 会话 → 处理完收审阅卡 → 回复 1 → 原群收到答复 → 待办自动完成。每步截图/记录 message_id。
- [ ] **Step 7:** 提交。

### Task 13 (4b): 澄清问题 relay

**Files:** Modify `lib/agent-bridge.js`, `lib/action-loop.js`, `lib/api.js`

- [ ] **Step 1:** 先验证 seam：读 `E:/IDE/nodejs/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-user-questions/lib/types/types.d.ts` 确认 `AskUserQuestionRequestEvent` 字段（questions/callId/signal）与 waterfall 事件名 `user-questions/request`；确认 setup(agentCtx) 的 agentCtx.on 能接到 agent 作用域 waterfall（写一个最小探针任务验证，不行则改用 ctx.userQuestions 的本地 answerer 注册方式或放弃 4b 保留假设模式）。
- [ ] **Step 2:** runAgentTask input 增加 `onQuestion` 回调；setup 内：

```js
if (typeof input.onQuestion === 'function' && agentCtx?.on) {
  agentCtx.on('user-questions/request', async (request, next) => {
    try {
      const answers = await input.onQuestion(request.questions || [], request.signal);
      if (answers) return { answers };
    } catch { /* 回落 next */ }
    return next();
  });
}
```

- [ ] **Step 3:** api.js startAction 传 onQuestion：发 clarifyCard 到通知群 → loopStore.transition(action.id,'clarifying',{cardMessageId}) → 轮询等待 owner 回复（scanLoopReplies 增加 clarifying 分支：序号→selected 标签映射，文本→custom；超时 30 分钟→custom='用户未回复，按最可能假设继续并列出假设'）→ resolve answers → transition running。等待实现用 Promise + 12s 定时器查 loopStore 上的 pendingAnswer 字段（patch 写入），不阻塞采集。
- [ ] **Step 4:** 移除 4a 的「自动模式按假设继续」systemPrompt（保留为超时兜底文案）。
- [ ] **Step 5:** 验证：QHR 模糊问题触发 ask_user_question → 通知群收澄清卡 → 回复序号 → 会话继续 → 最终审阅卡。
- [ ] **Step 6:** 提交。

### Task 14: 闭环 UI + 模块管理收尾

**Files:** Modify `client.js`

- [ ] **Step 1:** TodosView 待办卡：有 loop action 时显示状态胶囊（待确认/处理中/待审阅/已发送/失败，轮询 /loop/state 12s）+ 按钮「发起处理」（无 action 时，POST /loop/start）/「发送」/「丢弃」（reviewing 时）。数据经 props 传入或组件内自取（抄 autoShell 模式 7110-7120）。
- [ ] **Step 2:** ModuleView 顶部状态条：该模块活跃 action 数 + 最近一条状态；设置页 loop 开关旁显示全局 notifyChat 未配置警告 + 跳转全局设置。
- [ ] **Step 3:** 全局设置面板（Task 4 Step 6 的模块管理）补：notifyChat 群下拉（已知 chats 过滤 type=group）+「如何建通知群」说明文案（建群只拉自己和机器人，回复不要 @ 机器人）。
- [ ] **Step 4:** 验证：浏览器走一遍手动闭环（不等飞书回复，用 UI 按钮）；飞书自动闭环回归。
- [ ] **Step 5:** 提交；README 重写对齐 v0.9（模块框架/事项/闭环/热插拔说明）。

**Phase 4 验收：** 需求 5 全链路真实飞书跑通；失败/超时/误回复有兜底；同一待办不重复通知。

---

## 2. 风险与回滚

| 风险 | 缓解 |
|---|---|
| watchAll 群消息量大烧 token | 会话级聚合 + 模块开关 + autoTriage 全局开关；事项只存摘要不存全文 |
| 通知群回复被 im-connect 抢答 | 已验证其忽略未 @ 群消息；文档明示「回复不要 @ 机器人」；若用户 @ 了则两边都动——卡片文案强调不 @ |
| userQuestions waterfall 接不到（4b） | Step 1 先探针验证；失败保留 4a 假设模式，闭环不受阻 |
| client.js 单文件 7700 行继续膨胀 | 新组件集中追加在 SessionsView 之后、注册区之前；每 Task 浏览器回归防黑屏（client-error 日志已有） |
| 改坏存量数据 | modules.json/action-loop.json 为新文件；存量 JSON 只增字段；git 每 Task 提交可回滚 |
| 飞书限流 | 通知卡片每待办一张；轮询沿用 MAX_CHATS_PER_POLL 批次；sendCardToChat 失败记 action.error 不崩轮询 |

## 3. 自查记录

- 需求覆盖：1→Task 2-4；2→Task 5-7；3→Task 8-9；4→Task 2/4/6（配置热插拔+私聊 sticky）；5→Task 10-14。无缺口。
- 类型一致性：moduleOfChat/isWatchAll/watchAllChats/maybeStickyBind/saveModule 签名在 Task 2 定义、Task 3/5/6/12 引用一致；parseDecision(text,state) 与 loopStore.transition(id,next,fields) 在 Task 10 定义、Task 12/13 引用一致；sessionId 前缀 `ai-workbench:<module>:tb_*` 在 Task 8 定义、Task 9 过滤一致。
- 已知实施时须现场核对的点（非占位，是外部接口核验步骤）：Task 13 Step 1 的 waterfall 事件 payload；Task 12 draft.chatId 统一取 todo.source（文中已给规则）。