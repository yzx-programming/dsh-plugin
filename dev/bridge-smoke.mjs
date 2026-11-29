/**
 * 对话桥一次性冒烟测试（不连飞书、不碰真实 ~/.dsh）。
 *
 * 跑法：node dev/bridge-smoke.mjs
 *
 * 用临时插件数据目录 + 假 channel + 假 ctx.agents/agentPresets，模拟
 * 群消息 @bot → 建会话 → followup → 流式事件 → 节流更新 → turn/end 定稿，
 * 以及同话题复用、预设 resolver、/new、/stop、忽略规则与权限卡片。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBridge, cleanRenderedText } from '../lib/bridge.js';
import { readBridgeConfig, writeBridgeConfig } from '../lib/credentials.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-bridge-'));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 假飞书通道 ────────────────────────────────────────────────────
/** 从卡片里取出 lark_md 正文（占位/回答/错误都用这种单元素卡片）。 */
function cardText(card) {
  const elements = Array.isArray(card?.elements) ? card.elements : [];
  return elements.map((row) => String(row?.text?.content || '')).filter(Boolean).join('\n');
}

function makeChannel() {
  return {
    messages: [],
    updates: [],
    cards: [],
    texts: [],
    messageSubs: new Set(),
    cardSubs: new Set(),
    counter: 0,
    async sendText(chatId, text, opts = {}) {
      const id = 'om_sent_' + ++this.counter;
      this.texts.push({ id, chatId, text, opts });
      this.messages.push({ id, chatId, text, opts });
      return id;
    },
    async sendCard(chatId, card, opts = {}) {
      const id = 'om_card_' + ++this.counter;
      this.cards.push({ id, chatId, card, opts });
      this.messages.push({ id, chatId, card, text: cardText(card), opts });
      return id;
    },
    async updateMessage(messageId, { text } = {}) {
      if (this.failUpdates) throw new Error('message type not updatable');
      this.updates.push({ messageId, text });
      return messageId;
    },
    async updateCard(messageId, card) {
      if (this.failUpdates) throw new Error('card patch failed');
      this.updates.push({ messageId, card, text: cardText(card) });
      return messageId;
    },
    onMessage(fn) {
      this.messageSubs.add(fn);
      return () => this.messageSubs.delete(fn);
    },
    onCardAction(fn) {
      this.cardSubs.add(fn);
      return () => this.cardSubs.delete(fn);
    },
    getBotOpenId() {
      return 'ou_bot';
    },
    getClient() {
      return null;
    },
    emitMessage(message) {
      for (const fn of [...this.messageSubs]) fn(message);
    },
    emitCard(action) {
      for (const fn of [...this.cardSubs]) fn(action);
    },
  };
}
const channel = makeChannel();

// ── 假宿主 ctx / agents / agentPresets ───────────────────────────
const listeners = new Map();
const ctx = {
  on(name, fn) {
    if (!listeners.has(name)) listeners.set(name, []);
    listeners.get(name).push(fn);
    return () => {
      const list = listeners.get(name) || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    };
  },
  emit(name, ...args) {
    for (const fn of [...(listeners.get(name) || [])]) fn(...args);
  },
  waterfall(name, ...rest) {
    const args = [...rest];
    let terminal = () => 'unavailable';
    if (typeof args[args.length - 1] !== 'function') {
      args.push(terminal);
    } else {
      terminal = args[args.length - 1];
    }
    const list = [...(listeners.get(name) || [])];
    const next = (index) => {
      if (index >= list.length) return terminal();
      return list[index](...args.slice(0, -1), () => next(index + 1));
    };
    return next(0);
  },
};

const live = new Map();
const creates = [];
const mounts = [];
const followups = [];
function makeAgent(sessionId) {
  const agent = {
    session: { id: sessionId },
    followups: [],
    cancels: [],
    followup(input) {
      agent.followups.push(input);
      followups.push({ sessionId, input });
    },
    cancel(cause) {
      agent.cancels.push(cause);
    },
  };
  return agent;
}
const agents = {
  async create({ sessionId, meta, agentOptions, setup }) {
    if (live.has(sessionId)) throw new Error(`session "${sessionId}" already exists`);
    const agent = makeAgent(sessionId);
    if (typeof setup === 'function') await setup({ agent });
    live.set(sessionId, agent);
    creates.push({ sessionId, meta, agentOptions });
    return {
      agent,
      async dispose() {
        live.delete(sessionId);
      },
    };
  },
  async resume({ resumeSessionId, agentOptions, setup }) {
    if (live.has(resumeSessionId)) throw new Error(`session "${resumeSessionId}" already exists`);
    const agent = makeAgent(resumeSessionId);
    if (typeof setup === 'function') await setup({ agent });
    live.set(resumeSessionId, agent);
    creates.push({ sessionId: resumeSessionId, meta: { resumed: true }, agentOptions });
    return {
      agent,
      async dispose() {
        live.delete(resumeSessionId);
      },
    };
  },
  get(id) {
    return live.get(id) || null;
  },
};
ctx.agents = agents;
// 宿主默认模型（agentDefaultModel 服务）：配置里没写模型时回退到它。
const defaultSelection = { provider: 'host-provider', model: 'host-model', reasoningEffort: 'medium' };
ctx.agentDefaultModel = {
  currentSelection() {
    return { ...defaultSelection };
  },
};
const agentPresets = {
  async mount(agentCtx, preset) {
    mounts.push({ sessionId: agentCtx?.agent?.session?.id, preset });
    return { id: preset };
  },
  async list() {
    return [];
  },
};
ctx.agentPresets = agentPresets;

// ── 配置 ─────────────────────────────────────────────────────────
fs.writeFileSync(
  path.join(root, 'config.json'),
  JSON.stringify(
    {
      appId: 'app',
      appSecret: 'secret',
      bridge: {
        defaultPreset: 'standard',
        chats: {
          oc_chat: { preset: 'cfg-chat', provider: 'chat-provider', model: 'chat-model', reasoningEffort: 'high' },
          'oc_chat|om_topic_resolver': { preset: 'cfg-topic', provider: 'topic-provider', model: 'topic-model' },
        },
      },
    },
    null,
    2,
  ),
);

const bridge = createBridge({ channel, ctx, root });
assert.equal(bridge.status().enabled, true);

const msg = (overrides) => ({
  messageId: '',
  chatId: 'oc_chat',
  chatType: 'group',
  sender: { id: 'ou_u', open_id: 'ou_u', sender_type: 'user' },
  text: '@_user_1 你好',
  msgType: 'text',
  mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'bot' }],
  parentId: '',
  rootId: '',
  threadId: '',
  time: Date.now(),
  ...overrides,
});

const lastUpdate = () => channel.updates[channel.updates.length - 1];
const findUpdate = (id) => [...channel.updates].reverse().find((row) => row.messageId === id);
const sessionIdOfLatestCreate = () => creates[creates.length - 1]?.sessionId;
/** 某张卡片是否是 markdownCard 形状的单 lark_md 卡片。 */
const isMarkdownCard = (card) =>
  card?.config?.wide_screen_mode === true &&
  Array.isArray(card.elements) &&
  card.elements.length === 1 &&
  card.elements[0]?.tag === 'div' &&
  card.elements[0]?.text?.tag === 'lark_md';
const markdownCardOf = (row) => row?.card;

// ── 1. 群消息 @bot → 建会话 → 流式节流 → turn/end 定稿 ────────────
const m1 = msg({ messageId: 'om_user_1' });
channel.emitMessage(m1);
await wait(150);
assert.equal(channel.messages.length, 1, '首条回复占位消息');
assert.equal(channel.messages[0].text, '思考中…');
assert.deepEqual(channel.messages[0].opts, { replyToMessageId: 'om_user_1', thread: true });
assert.ok(isMarkdownCard(channel.cards[0].card), '占位消息是一张 markdown 卡片');
assert.equal(channel.cards[0].card.elements[0].text.content, '思考中…');
assert.equal(channel.texts.length, 0, '占位不再走 sendText');
assert.equal(creates.length, 1, '建一个 DSH 会话');
assert.equal(mounts[0]?.preset, 'cfg-chat', '配置里 chatId 精确匹配的预设');
assert.deepEqual(
  creates[0].agentOptions,
  { provider: 'chat-provider', model: 'chat-model', reasoningEffort: 'high' },
  'per-chat 模型配置传给 agents.create 的 agentOptions',
);
assert.ok(followups.length === 1, '投递一轮 followup');
assert.equal(followups[0].input.content[0].text, '你好', '清洗掉 @ 占位');

const sessionId1 = sessionIdOfLatestCreate();
const placeholderId = channel.messages[0].id;
ctx.emit('agent/assistant-stream', {
  agent: { session: { id: sessionId1 } },
  frame: { type: 'start', attemptId: 'a1', revision: 1, turn: 1, step: 1 },
});
ctx.emit('agent/assistant-stream', {
  agent: { session: { id: sessionId1 } },
  frame: { type: 'chunk', attemptId: 'a1', revision: 2, index: 0, time: Date.now(), chunk: { type: 'text-delta', index: 0, text: '你好，' } },
});
await wait(950);
assert.ok(channel.updates.length >= 1, '节流器触发了流式更新');
assert.ok(lastUpdate().text.includes('你好，'), '流式文本出现在话题消息里');
assert.ok(isMarkdownCard(markdownCardOf(lastUpdate())), '流式更新走卡片 patch');

ctx.emit(
  'session/event',
  { id: sessionId1 },
  {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '你好，我是 DSH。' }] } },
  },
);
ctx.emit('session/event', { id: sessionId1 }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);
const final1 = findUpdate(placeholderId);
assert.ok(final1, '最终定稿更新');
assert.equal(final1.text, '你好，我是 DSH。', '最终答复是完整纯文本');
assert.ok(isMarkdownCard(markdownCardOf(final1)), '最终答复仍是 markdown 卡片');
assert.equal(channel.messages.filter((row) => row.text === '思考中…').length, 1, '仍只有一条占位消息');
assert.equal(bridge.status().active, 0, '轮次已收尾');

// 其他会话的事件不能串台
ctx.emit(
  'session/event',
  { id: 'feishu:someone-else' },
  { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '串台' }] } } },
);
await wait(120);
assert.ok(!channel.updates.some((row) => String(row.text).includes('串台')), '严格按 sessionId 过滤');

// ── 2. 同话题第二条消息复用会话 ───────────────────────────────────
const before = creates.length;
const m2 = msg({ messageId: 'om_user_2', threadId: 'om_user_1', parentId: 'om_user_1', text: '继续', mentions: [] });
channel.emitMessage(m2);
await wait(150);
assert.equal(creates.length, before, '同话题复用会话，不新建');
assert.equal(followups.length, 2, '第二轮 followup');
assert.equal(followups[1].sessionId, sessionId1);
const round2Id = channel.messages[channel.messages.length - 1].id;
ctx.emit(
  'session/event',
  { id: sessionId1 },
  { type: 'assistant/message', data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: '第二次回答。' }] } } },
);
ctx.emit('session/event', { id: sessionId1 }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
await wait(550);
assert.equal(findUpdate(round2Id)?.text, '第二次回答。');

// ── 3. 忽略规则：app 自己 / 群里没 @bot ───────────────────────────
const beforeIgnore = { creates: creates.length, followups: followups.length, messages: channel.messages.length };
channel.emitMessage(msg({ messageId: 'om_app', sender: { sender_type: 'app', open_id: 'ou_bot' } }));
channel.emitMessage(msg({ messageId: 'om_plain', text: '没 at 机器人', mentions: [] }));
await wait(200);
assert.equal(creates.length, beforeIgnore.creates, '机器人自己/未 @ 消息不建会话');
assert.equal(followups.length, beforeIgnore.followups);
assert.equal(channel.messages.length, beforeIgnore.messages);

// ── 4. 预设 resolver 优先于配置 ──────────────────────────────────
bridge.setPresetResolver(({ chatId }) =>
  chatId === 'oc_chat_other'
    ? { preset: 'resolver-p', cwd: 'E:/tmp', provider: 'resolver-provider', model: 'resolver-model' }
    : null,
);
channel.emitMessage(msg({ messageId: 'om_user_3', chatId: 'oc_chat_other', text: '@_user_1 用 resolver' }));
await wait(150);
assert.equal(mounts[mounts.length - 1].preset, 'resolver-p', 'resolver 返回非 null 时优先');
assert.equal(creates[creates.length - 1].meta.cwd, 'E:/tmp');
assert.deepEqual(
  creates[creates.length - 1].agentOptions,
  { provider: 'resolver-provider', model: 'resolver-model' },
  'resolver 的模型路由优先于配置与宿主默认',
);
const resolverSession = sessionIdOfLatestCreate();
ctx.emit('session/event', { id: resolverSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

bridge.setPresetResolver(() => null);
channel.emitMessage(msg({ messageId: 'om_user_4', chatId: 'oc_chat_other2', text: '@_user_1 回配置' }));
await wait(150);
assert.equal(mounts[mounts.length - 1].preset, 'standard', 'resolver 返回 null 走配置默认');
assert.deepEqual(
  creates[creates.length - 1].agentOptions,
  { provider: 'host-provider', model: 'host-model', reasoningEffort: 'medium' },
  '无配置时回退宿主 agentDefaultModel.currentSelection()',
);
const cfgSession = sessionIdOfLatestCreate();
ctx.emit('session/event', { id: cfgSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// 4b. bridge 默认模型：配置了 defaultProvider/defaultModel 时优先于宿主默认
writeBridgeConfig({ defaults: { defaultProvider: 'bridge-provider', defaultModel: 'bridge-model' } }, root);
bridge.reloadConfig();
channel.emitMessage(msg({ messageId: 'om_user_5', chatId: 'oc_chat_other3', text: '@_user_1 用 bridge 默认' }));
await wait(150);
assert.deepEqual(
  creates[creates.length - 1].agentOptions,
  { provider: 'bridge-provider', model: 'bridge-model' },
  'bridge 默认模型优先于宿主 agentDefaultModel',
);
const defaultSession = sessionIdOfLatestCreate();
ctx.emit('session/event', { id: defaultSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// ── 5. /stop ─────────────────────────────────────────────────────
const stopMsg = msg({ messageId: 'om_stop_root', chatId: 'oc_stop', text: '@_user_1 跑个长任务' });
channel.emitMessage(stopMsg);
await wait(150);
const stopRoundId = channel.messages[channel.messages.length - 1].id;
const stopSession = sessionIdOfLatestCreate();
channel.emitMessage(
  msg({ messageId: 'om_stop_cmd', chatId: 'oc_stop', threadId: 'om_stop_root', text: '@_user_1 /stop' }),
);
await wait(150);
assert.ok(channel.messages.some((row) => row.text === '已停止当前回答。'), '回复已停止');
const stoppedAgent = live.get(stopSession);
assert.ok(stoppedAgent.cancels.some((cause) => cause.kind === 'user'), 'agent.cancel({kind:user})');
ctx.emit('session/event', { id: stopSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } });
await wait(550);
assert.equal(findUpdate(stopRoundId)?.text, '⏹ 已停止', '停止后定稿为已停止');

// ── 6. /new 重置映射 ─────────────────────────────────────────────
const beforeNew = creates.length;
channel.emitMessage(msg({ messageId: 'om_new_cmd', chatId: 'oc_stop', threadId: 'om_stop_root', text: '@_user_1 /new' }));
await wait(150);
assert.ok(channel.messages.some((row) => String(row.text).includes('已开启新会话')), '回复已开启新会话');
channel.emitMessage(msg({ messageId: 'om_after_new', chatId: 'oc_stop', threadId: 'om_stop_root', text: '@_user_1 新话题' }));
await wait(200);
assert.equal(creates.length, beforeNew + 1, '/new 之后下一条消息建新会话');
assert.ok(
  sessionIdOfLatestCreate() !== stopSession,
  '/new 不复用被丢弃的会话 id（即使它还在内存里）',
);
const newAgent = live.get(sessionIdOfLatestCreate());
assert.ok(newAgent && followups[followups.length - 1].sessionId === newAgent.session.id);
ctx.emit('session/event', { id: newAgent.session.id }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// ── 7. 权限请求 → 卡片按钮 → 回传结果 ─────────────────────────────
channel.emitMessage(msg({ messageId: 'om_approval', chatId: 'oc_approval', text: '@_user_1 需要许可' }));
await wait(150);
const approvalSession = sessionIdOfLatestCreate();
const approvalPromise = ctx.waterfall('approval/request', {
  agent: { session: { id: approvalSession } },
  toolName: 'bash',
  reason: '执行命令',
  signal: new AbortController().signal,
});
await wait(150);
// 占位消息现在也是卡片：权限卡片靠 header 标题区分。
const approvalCards = () => channel.cards.filter((row) => row.card?.header?.title?.content);
assert.equal(approvalCards().length, 1, '权限卡片已发出');
const card = approvalCards()[0].card;
const allowValue = card.elements[1].actions[0].value;
channel.emitCard({ value: allowValue, chatId: 'oc_approval', messageId: approvalCards()[0].id });
const decision = await approvalPromise;
assert.equal(decision, 'allowed-once', '卡片允许回传 allowed-once');
await wait(100);
assert.ok(channel.messages.some((row) => row.text === '✅ 已允许一次'));
ctx.emit('session/event', { id: approvalSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// ── 8. 流式节流：密集 chunk 不逐条更新 ───────────────────────────
channel.emitMessage(msg({ messageId: 'om_throttle', chatId: 'oc_throttle', text: '@_user_1 数数' }));
await wait(150);
const throttleSession = sessionIdOfLatestCreate();
const throttleRoundId = channel.messages[channel.messages.length - 1].id;
const updatesBefore = channel.updates.filter((row) => row.messageId === throttleRoundId).length;
ctx.emit('agent/assistant-stream', {
  agent: { session: { id: throttleSession } },
  frame: { type: 'start', attemptId: 'a2', revision: 1, turn: 1, step: 1 },
});
for (let i = 0; i < 30; i += 1) {
  ctx.emit('agent/assistant-stream', {
    agent: { session: { id: throttleSession } },
    frame: { type: 'chunk', attemptId: 'a2', revision: i + 2, index: i, time: Date.now(), chunk: { type: 'text-delta', index: 0, text: String(i % 10) } },
  });
}
await wait(950);
const throttleUpdates = channel.updates.filter((row) => row.messageId === throttleRoundId).length - updatesBefore;
assert.ok(throttleUpdates <= 2, `800ms 节流：30 个 chunk 只更新 ${throttleUpdates} 次`);
ctx.emit('session/event', { id: throttleSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);
assert.equal(findUpdate(throttleRoundId)?.text, '012345678901234567890123456789');

// ── 9. 同话题并发串行 + /stop 丢弃排队 ──────────────────────────
channel.emitMessage(msg({ messageId: 'om_q_root', chatId: 'oc_queue', text: '@_user_1 第一问' }));
await wait(250);
const queueSession = sessionIdOfLatestCreate();
const followupsBeforeQueue = followups.length;
channel.emitMessage(msg({ messageId: 'om_q_2', chatId: 'oc_queue', threadId: 'om_q_root', text: '第二问', mentions: [] }));
channel.emitMessage(msg({ messageId: 'om_q_3', chatId: 'oc_queue', threadId: 'om_q_root', text: '第三问', mentions: [] }));
await wait(250);
assert.equal(followups.length, followupsBeforeQueue, '前一轮未结束，后续消息排队不 followup');
ctx.emit('session/event', { id: queueSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(700);
assert.equal(followups.length, followupsBeforeQueue + 1, '第一轮结束后投递第二条');
ctx.emit('session/event', { id: queueSession }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
await wait(700);
assert.equal(followups.length, followupsBeforeQueue + 2, '接着投递第三条');
channel.emitMessage(msg({ messageId: 'om_q_stop', chatId: 'oc_queue', threadId: 'om_q_root', text: '/stop', mentions: [] }));
await wait(200);
assert.equal(followups.length, followupsBeforeQueue + 2, '/stop 后不再投递');
ctx.emit('session/event', { id: queueSession }, { type: 'turn/end', data: { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } } });
await wait(650);

// ── 10. 私聊直接响应，key 用 chatId ───────────────────────────────
channel.emitMessage(
  msg({ messageId: 'om_p2p', chatId: 'oc_p2p', chatType: 'p2p', text: '你好', mentions: [] }),
);
await wait(150);
assert.equal(creates[creates.length - 1].meta.agentPreset, 'standard', '私聊走默认预设');
assert.deepEqual(channel.messages[channel.messages.length - 1].opts, {}, '私聊不回复到话题');
const p2pSession = sessionIdOfLatestCreate();
ctx.emit('session/event', { id: p2pSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// ── 11. 卡片更新失败 → 回退发新卡片；轮次出错 → ❌ 卡片 ───────────
channel.failUpdates = true;
channel.emitMessage(msg({ messageId: 'om_fail_root', chatId: 'oc_fail', text: '@_user_1 会失败' }));
await wait(150);
const failSession = sessionIdOfLatestCreate();
ctx.emit('agent/assistant-stream', {
  agent: { session: { id: failSession } },
  frame: { type: 'start', attemptId: 'a3', revision: 1, turn: 1, step: 1 },
});
ctx.emit('agent/assistant-stream', {
  agent: { session: { id: failSession } },
  frame: { type: 'chunk', attemptId: 'a3', revision: 2, index: 0, time: Date.now(), chunk: { type: 'text-delta', index: 0, text: '部分输出' } },
});
await wait(950);
const messagesBeforeFinal = channel.messages.length;
const cardsBeforeFinal = channel.cards.length;
ctx.emit(
  'session/event',
  { id: failSession },
  { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: '模型炸了', code: 'X' } } } },
);
await wait(550);
assert.equal(channel.messages.length, messagesBeforeFinal + 1, '更新失败时最终答复发新消息');
assert.equal(channel.cards.length, cardsBeforeFinal + 1, '回退也发卡片（不是纯文本）');
const errorRow = channel.messages[channel.messages.length - 1];
assert.equal(errorRow.text, '❌ 出错：X: 模型炸了');
assert.ok(isMarkdownCard(errorRow.card), '错误提示是 markdown 卡片');
channel.failUpdates = false;

// ── 12. 持久化映射 + 重启恢复 ────────────────────────────────────
const saved = JSON.parse(fs.readFileSync(path.join(root, 'sessions.json'), 'utf8'));
assert.ok(Object.keys(saved).length >= 1, 'sessions.json 落盘');
assert.ok(String(saved['oc_chat|om_user_1']?.sessionId || '').startsWith('feishu:'), 'sessionKey → sessionId');
const savedSessionId = saved['oc_chat|om_user_1'].sessionId;

bridge.dispose();
assert.equal(bridge.status().enabled, false);
await wait(100);

// 新实例：从 sessions.json 恢复映射，resume 同一 sessionId，不新建。
for (const id of [...live.keys()]) live.delete(id);
// 恢复也要带模型：先去掉群级配置，验证回退到宿主默认 selection。
const bridge2 = createBridge({ channel: channel, ctx, root });
channel.emitMessage(msg({ messageId: 'om_resume', threadId: 'om_user_1', text: '恢复', mentions: [] }));
await wait(200);
const resumed = creates[creates.length - 1];
assert.equal(resumed.sessionId, savedSessionId, '重启后复用持久化的 sessionId');
assert.equal(resumed.meta.resumed, true, '优先走 agents.resume');
assert.deepEqual(
  resumed.agentOptions,
  // oc_chat 的群级配置仍是 chat-provider/chat-model（resume 优先本群配置）
  { provider: 'chat-provider', model: 'chat-model', reasoningEffort: 'high' },
  '重启恢复 resume 也带 agentOptions',
);
assert.equal(followups[followups.length - 1].sessionId, savedSessionId);
ctx.emit('session/event', { id: savedSessionId }, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } });
await wait(550);
bridge2.dispose();

// ── 13. reloadConfig：写配置后热更新，不需要重启桥 ─────────────────
const bridge3 = createBridge({ channel: makeChannel(), ctx, root });
assert.equal(bridge3.currentConfig().chats.oc_chat?.model, 'chat-model');
const savedConfig = writeBridgeConfig(
  { defaults: { defaultPreset: 'reloaded', defaultProvider: 'new-provider', defaultModel: 'new-model' }, chats: { oc_chat: { preset: 'hot', cwd: 'E:/hot' } } },
  root,
);
assert.equal(savedConfig.defaultPreset, 'reloaded');
assert.equal(savedConfig.chats.oc_chat.preset, 'hot', '写配置覆盖该群');
assert.equal(savedConfig.chats.oc_chat.model, undefined, '写 cwd/preset 时同群的模型字段被整体替换（空即清除）');
assert.equal(savedConfig.chats['oc_chat|om_topic_resolver']?.model, 'topic-model', '没提到的群保持原样');
assert.equal(bridge3.currentConfig().defaultPreset, 'standard', 'reload 前内存还是旧配置');
bridge3.reloadConfig();
assert.equal(bridge3.currentConfig().defaultPreset, 'reloaded', 'reloadConfig 后内存配置更新');
assert.deepEqual(bridge3.currentConfig().chats.oc_chat, { preset: 'hot', cwd: 'E:/hot' });
const savedFile = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
assert.equal(savedFile.appId, 'app', '写 bridge 不丢凭证');
assert.equal(savedFile.appSecret, 'secret');
bridge3.dispose();

// ── 14. 无模型来源 → 明确的中文错误（不静默建一个不可用会话）─────
const noModelRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-nomodel-'));
fs.writeFileSync(path.join(noModelRoot, 'config.json'), JSON.stringify({ bridge: { defaultPreset: 'standard' } }));
const noModelCtx = {
  on() {
    return () => {};
  },
  agents,
};
const noModelChannel = makeChannel();
const bridge4 = createBridge({ channel: noModelChannel, ctx: noModelCtx, root: noModelRoot });
const createsBefore = creates.length;
noModelChannel.emitMessage(msg({ messageId: 'om_nomodel', chatId: 'oc_nomodel', text: '@_user_1 没模型' }));
await wait(250);
assert.equal(creates.length, createsBefore, '没有模型来源时不建会话');
const noModelText = [
  ...noModelChannel.messages.map((row) => String(row.text)),
  ...noModelChannel.updates.map((row) => String(row.text)),
].join('\n');
assert.ok(noModelText.includes('未配置模型'), '给出清晰中文错误：' + noModelText);
assert.ok(noModelText.includes('配置页') && noModelText.includes('默认模型'), '错误提示两条出路');
bridge4.dispose();
fs.rmSync(noModelRoot, { recursive: true, force: true });

// ── 15. 渲染清洗：去掉「建议会话名称：…」机器标记行与开头空行 ──────
assert.equal(
  cleanRenderedText('\n\n建议会话名称：登录问题排查\n\n**加粗**正文'),
  '**加粗**正文',
  '开头空行与建议会话名称行被去掉',
);
assert.equal(
  cleanRenderedText('建议会话名称: 英文冒号也认\n正文'),
  '正文',
  '中英文冒号都匹配',
);
assert.equal(
  cleanRenderedText('第一段\n建议会话名称：不应删除'),
  '第一段\n建议会话名称：不应删除',
  '正文中间的同样字样保留',
);
assert.equal(cleanRenderedText('建议会话名称：\n\n正文'), '正文', '仅有标记行时只剩正文');
assert.equal(cleanRenderedText(''), '', '空文本清洗后仍为空');

// 端到端：预设在回答开头输出标记行，定稿卡片里不应出现。
// 前面的 bridge 实例已 dispose，这里用同一 channel 重新建一个。
const bridge5 = createBridge({ channel, ctx, root });
channel.emitMessage(msg({ messageId: 'om_clean_root', chatId: 'oc_clean', text: '@_user_1 清洗' }));
await wait(250);
const cleanSession = sessionIdOfLatestCreate();
const cleanRoundId = channel.messages[channel.messages.length - 1].id;
ctx.emit(
  'session/event',
  { id: cleanSession },
  {
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: {
        content: [{ type: 'text', text: '\n建议会话名称：清洗测试\n\n**结论**：可以用 Markdown 了。' }],
      },
    },
  },
);
ctx.emit('session/event', { id: cleanSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);
const cleanFinal = findUpdate(cleanRoundId);
assert.equal(cleanFinal?.text, '**结论**：可以用 Markdown 了。', '定稿卡片去掉机器标记行，保留 Markdown 源文');
assert.ok(
  String(cleanFinal?.card?.elements?.[0]?.text?.content || '').includes('**结论**'),
  '卡片正文按 lark_md 原样承载 Markdown',
);

// ── 16. 超长正文截断（lark_md 内容上限）────────────────────────────
channel.emitMessage(msg({ messageId: 'om_long_root', chatId: 'oc_long', text: '@_user_1 超长' }));
await wait(150);
const longSession = sessionIdOfLatestCreate();
const longRoundId = channel.messages[channel.messages.length - 1].id;
ctx.emit(
  'session/event',
  { id: longSession },
  {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'x'.repeat(20000) }] } },
  },
);
ctx.emit('session/event', { id: longSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);
const longContent = String(findUpdate(longRoundId)?.card?.elements?.[0]?.text?.content || '');
assert.ok(longContent.length <= 12000, `卡片正文截到上限内（实际 ${longContent.length}）`);
assert.ok(longContent.endsWith('…（已截断）'), '截断有明确标注');
bridge5.dispose();

// 清理临时目录
try {
  fs.rmSync(root, { recursive: true, force: true });
} catch {
  /* ignore */
}

console.log('bridge smoke: all assertions passed');

