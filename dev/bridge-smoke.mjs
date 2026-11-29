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
/**
 * 从卡片里取出正文：兼容卡片 1.0（elements[].text.content）与
 * 卡片 2.0 流式结构（body.elements[].content，markdown 元素）。
 */
function cardText(card) {
  const elements = Array.isArray(card?.body?.elements)
    ? card.body.elements
    : Array.isArray(card?.elements)
      ? card.elements
      : [];
  return elements
    .map((row) => String(row?.content ?? row?.text?.content ?? ''))
    .filter(Boolean)
    .join('\n');
}

function makeChannel() {
  return {
    messages: [],
    updates: [],
    cards: [],
    texts: [],
    streamCards: [], // createStreamCard 调用记录
    streamUpdates: [], // streamCardText 调用记录
    streamCardUpdates: [], // updateStreamCard 调用记录
    streamCloses: [], // closeStreamCard 调用记录
    streamOps: [], // 三类流式调用的全局有序记录（校验 sequence 顺序）
    messageSubs: new Set(),
    cardSubs: new Set(),
    counter: 0,
    failStream: false, // createStreamCard 失败
    failStreamText: false, // streamCardText / updateStreamCard 失败
    failStreamClose: false, // closeStreamCard 失败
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
    async createStreamCard(chatId, cardJson, opts = {}) {
      if (this.failStream) throw new Error('cardkit card.create failed');
      const n = ++this.counter;
      const messageId = 'om_stream_' + n;
      const cardId = 'card_' + n;
      this.streamCards.push({ messageId, cardId, chatId, card: cardJson, opts });
      this.cards.push({ id: messageId, chatId, card: cardJson, opts, stream: true });
      this.messages.push({ id: messageId, chatId, card: cardJson, text: cardText(cardJson), opts, stream: true });
      return { messageId, cardId };
    },
    async streamCardText(cardId, elementId, text, sequence) {
      if (this.failStreamText) throw new Error('cardkit cardElement.content failed');
      this.streamUpdates.push({ cardId, elementId, text, sequence });
      this.streamOps.push({ kind: 'content', cardId, sequence });
      return true;
    },
    async updateStreamCard(cardId, cardJson, sequence) {
      if (this.failStreamText) throw new Error('cardkit card.update failed');
      this.streamCardUpdates.push({ cardId, card: cardJson, sequence });
      this.streamOps.push({ kind: 'update', cardId, sequence });
      return true;
    },
    async closeStreamCard(cardId, sequence, summary) {
      this.streamCloses.push({ cardId, sequence, summary });
      this.streamOps.push({ kind: 'settings', cardId, sequence });
      if (this.failStreamClose) throw new Error('cardkit card.settings failed');
      return true;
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
    messageIdOfCard(cardId) {
      const row = this.streamCards.find((item) => item.cardId === cardId);
      return row ? row.messageId : '';
    },
    streamUpdatesOf(messageId) {
      const card = this.streamCards.find((item) => item.messageId === messageId);
      if (!card) return [];
      return this.streamUpdates.filter((row) => row.cardId === card.cardId);
    },
    streamTextOf(messageId) {
      const rows = this.streamUpdatesOf(messageId);
      return rows.length ? rows[rows.length - 1].text : '';
    },
    closeOf(messageId) {
      const card = this.streamCards.find((item) => item.messageId === messageId);
      if (!card) return null;
      return this.streamCloses.find((row) => row.cardId === card.cardId) || null;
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
        // 主测试块保持整卡 patch 路径（覆盖降级语义）；流式路径在第 17 节单独开。
        streaming: false,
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

// 13b. 布尔开关：streaming 默认开；toggles 落盘/清除；非法类型拒绝
const toggleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-toggle-'));
fs.writeFileSync(path.join(toggleRoot, 'config.json'), JSON.stringify({ appId: 'app' }));
assert.equal(readBridgeConfig(toggleRoot).streaming, true, 'streaming 缺省为 true');
const offCfg = writeBridgeConfig({ toggles: { streaming: false } }, toggleRoot);
assert.equal(offCfg.streaming, false, 'toggles.streaming=false 落盘');
const toggleFile = JSON.parse(fs.readFileSync(path.join(toggleRoot, 'config.json'), 'utf8'));
assert.equal(toggleFile.bridge.streaming, false, '写进 config.json 的 bridge 段');
assert.equal(toggleFile.appId, 'app', '写 toggles 不丢凭证');
writeBridgeConfig({ toggles: { streaming: null } }, toggleRoot);
assert.equal(readBridgeConfig(toggleRoot).streaming, true, 'null 清除开关，回默认 true');
assert.throws(() => writeBridgeConfig({ toggles: { streaming: 'yes' } }, toggleRoot), /布尔/, '非布尔值拒绝');
fs.rmSync(toggleRoot, { recursive: true, force: true });

// ── 14. 无模型来源 → 明确的中文错误（不静默建一个不可用会话）─────
const noModelRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-nomodel-'));
fs.writeFileSync(
  path.join(noModelRoot, 'config.json'),
  JSON.stringify({ bridge: { defaultPreset: 'standard', streaming: false } }),
);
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

// ── 17. CardKit 原生流式卡片（打字机）────────────────────────────
// 独立数据目录 + 独立 channel，避免与上面 patch 路径的计数混在一起。
const streamRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-stream-'));
fs.writeFileSync(
  path.join(streamRoot, 'config.json'),
  JSON.stringify({ appId: 'app', appSecret: 'secret', bridge: { defaultPreset: 'standard', streaming: true } }),
);
const streamChannel = makeChannel();
const bridgeS = createBridge({ channel: streamChannel, ctx, root: streamRoot });

streamChannel.emitMessage(msg({ messageId: 'om_st_stream_root', chatId: 'oc_stream', text: '@_user_1 流式' }));
await wait(250);
assert.equal(streamChannel.streamCards.length, 1, '每轮创建一张流式卡片实体');
const streamCardRow = streamChannel.streamCards[0];
assert.equal(streamCardRow.chatId, 'oc_stream');
assert.deepEqual(streamCardRow.opts, { replyToMessageId: 'om_st_stream_root', thread: true }, '流式卡片回复到话题');
const streamSpec = streamCardRow.card;
assert.equal(streamSpec.schema, '2.0', '卡片 JSON 2.0 结构');
assert.equal(streamSpec.config?.streaming_mode, true, '开启流式模式');
assert.ok(streamSpec.config?.streaming_config?.print_strategy === 'fast', '打字机输出策略');
assert.equal(streamSpec.header?.title?.content, 'DSH', 'header 标题（无 bot 名称时的兜底）');
assert.equal(streamSpec.header?.template, 'blue', '生成中 header 为蓝色');
const mdElement = streamSpec.body?.elements?.[0];
assert.equal(mdElement?.tag, 'markdown');
assert.equal(mdElement?.element_id, 'md', 'markdown 元素带全局唯一 element_id');
assert.equal(mdElement?.content, '思考中…', '占位文案在 markdown 元素里');

const streamSession = sessionIdOfLatestCreate();
const streamRoundId = streamCardRow.messageId;
ctx.emit('agent/assistant-stream', {
  agent: { session: { id: streamSession } },
  frame: { type: 'start', attemptId: 's1', revision: 1, turn: 1, step: 1 },
});
ctx.emit('agent/assistant-stream', {
  agent: { session: { id: streamSession } },
  frame: { type: 'chunk', attemptId: 's1', revision: 2, index: 0, time: Date.now(), chunk: { type: 'text-delta', index: 0, text: '流式' } },
});
await wait(600);
assert.ok(streamChannel.streamUpdatesOf(streamRoundId).length >= 1, '流式内容已写入（400ms 节流）');
assert.ok(streamChannel.streamTextOf(streamRoundId).includes('流式'), '写入的是全量文本');
const partialSeq = streamChannel.streamUpdatesOf(streamRoundId).map((row) => row.sequence);
assert.deepEqual(partialSeq, [...partialSeq].sort((a, b) => a - b), '流式 content 的 sequence 递增');

ctx.emit(
  'session/event',
  { id: streamSession },
  { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '流式回答完成。' }] } } },
);
ctx.emit('session/event', { id: streamSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(650);
assert.equal(streamChannel.streamTextOf(streamRoundId), '流式回答完成。', '最终内容以全量文本写入');
const ops = streamChannel.streamOps.filter((row) => row.cardId === streamCardRow.cardId);
assert.ok(ops.length >= 2, 'content + settings 至少两次调用');
assert.equal(ops[ops.length - 1].kind, 'settings', 'settings（关流式）必须是最后一次调用');
const seqs = ops.map((row) => row.sequence);
assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), '同一卡片 sequence 严格递增');
assert.equal(new Set(seqs).size, seqs.length, '同一卡片 sequence 不重复');
const closeRow = streamChannel.closeOf(streamRoundId);
assert.ok(closeRow, '结束后必须关闭流式卡片');
assert.ok(closeRow.sequence === Math.max(...seqs), 'settings 用最大 sequence');
const finalSpec = streamChannel.streamCardUpdates[streamChannel.streamCardUpdates.length - 1];
assert.equal(finalSpec?.card?.header?.template, 'default', '完成时 header 换默认色');
assert.ok(String(finalSpec?.card?.body?.elements?.[0]?.content || '').includes('流式回答完成。'), '收尾全量刷新带最新正文');
assert.equal(streamChannel.cards.filter((row) => row.id === streamRoundId).length, 1, '没有重复发消息');
assert.equal(streamChannel.updates.filter((row) => row.messageId === streamRoundId).length, 0, '流式成功时不走 patch');

// 17b. /stop：流式卡片也必须被关闭
streamChannel.emitMessage(msg({ messageId: 'om_st_stop_root', chatId: 'oc_stream_stop', text: '@_user_1 长任务' }));
await wait(250);
const stopStreamRow = streamChannel.streamCards[streamChannel.streamCards.length - 1];
const stopStreamSession = sessionIdOfLatestCreate();
ctx.emit('agent/assistant-stream', {
  agent: { session: { id: stopStreamSession } },
  frame: { type: 'chunk', attemptId: 's2', revision: 1, index: 0, time: Date.now(), chunk: { type: 'text-delta', index: 0, text: '半截' } },
});
await wait(500);
streamChannel.emitMessage(
  msg({ messageId: 'om_st_stop_cmd', chatId: 'oc_stream_stop', threadId: 'om_st_stop_root', text: '/stop', mentions: [] }),
);
await wait(200);
ctx.emit('session/event', { id: stopStreamSession }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted', reason: { kind: 'user' } } } });
await wait(650);
const stopClose = streamChannel.closeOf(stopStreamRow.messageId);
assert.ok(stopClose, '/stop 后流式卡片被关闭');
assert.equal(streamChannel.streamTextOf(stopStreamRow.messageId), '半截\n\n⏹ 已停止', '停止后写入完整终态');

// 17c. 出错：最终卡片 header 换红
streamChannel.emitMessage(msg({ messageId: 'om_st_err_root', chatId: 'oc_stream_err', text: '@_user_1 出错' }));
await wait(250);
const errStreamRow = streamChannel.streamCards[streamChannel.streamCards.length - 1];
const errStreamSession = sessionIdOfLatestCreate();
ctx.emit(
  'session/event',
  { id: errStreamSession },
  { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: '流式炸了' } } } },
);
await wait(650);
const errUpdate = [...streamChannel.streamCardUpdates].reverse().find((row) => row.cardId === errStreamRow.cardId);
assert.equal(errUpdate?.card?.header?.template, 'red', '出错时 header 红色');
assert.ok(streamChannel.closeOf(errStreamRow.messageId), '出错也关闭流式卡片');

// 17d. 流式调用失败 → 回退整卡 patch，且仍关闭流式
streamChannel.failStreamText = true;
streamChannel.emitMessage(msg({ messageId: 'om_st_fail_root', chatId: 'oc_stream_fail', text: '@_user_1 降级' }));
await wait(250);
const failStreamRow = streamChannel.streamCards[streamChannel.streamCards.length - 1];
const failStreamSession = sessionIdOfLatestCreate();
ctx.emit('agent/assistant-stream', {
  agent: { session: { id: failStreamSession } },
  frame: { type: 'start', attemptId: 's3', revision: 1, turn: 1, step: 1 },
});
ctx.emit('agent/assistant-stream', {
  agent: { session: { id: failStreamSession } },
  frame: { type: 'chunk', attemptId: 's3', revision: 2, index: 0, time: Date.now(), chunk: { type: 'text-delta', index: 0, text: '降级输出' } },
});
await wait(600);
ctx.emit('session/event', { id: failStreamSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(650);
const failPatch = [...streamChannel.updates].reverse().find((row) => row.messageId === failStreamRow.messageId);
assert.ok(failPatch, '流式失败时回退整卡 patch');
assert.equal(failPatch?.text, '降级输出', 'patch 路径承载完整正文');
assert.equal(failPatch?.card?.elements?.[0]?.text?.tag, 'lark_md', '降级卡片仍是 lark_md 1.0 结构');
assert.ok(streamChannel.closeOf(failStreamRow.messageId), '降级后仍关闭流式卡片');
streamChannel.failStreamText = false;

// 17e. 创建流式卡片失败 → 回退普通 sendCard（整卡 patch 路径）
streamChannel.failStream = true;
streamChannel.emitMessage(msg({ messageId: 'om_st_create_fail', chatId: 'oc_stream_cfail', text: '@_user_1 建卡失败' }));
await wait(250);
const cFailSession = sessionIdOfLatestCreate();
const cFailMessage = streamChannel.messages[streamChannel.messages.length - 1];
assert.ok(cFailMessage.id.startsWith('om_card_'), '创建失败时回退普通卡片消息');
assert.ok(isMarkdownCard(cFailMessage.card), '回退消息是 1.0 markdown 卡片');
ctx.emit('session/event', { id: cFailSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(650);
assert.equal(
  [...streamChannel.updates].reverse().find((row) => row.messageId === cFailMessage.id)?.text,
  '（本轮没有产出正文）',
  '回退后走整卡 patch',
);
streamChannel.failStream = false;

// 17f. closeStreamCard 失败不影响定稿（只记 warn）
streamChannel.failStreamClose = true;
streamChannel.emitMessage(msg({ messageId: 'om_st_close_fail', chatId: 'oc_stream_closefail', text: '@_user_1 关流失败' }));
await wait(250);
const cCloseSession = sessionIdOfLatestCreate();
const cCloseRow = streamChannel.streamCards[streamChannel.streamCards.length - 1];
ctx.emit('session/event', { id: cCloseSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(650);
assert.ok(streamChannel.closeOf(cCloseRow.messageId), '关闭流式的调用发生过');
assert.equal(bridgeS.status().active, 0, '关闭失败也不阻塞轮次收尾');
streamChannel.failStreamClose = false;

// 17h. 并发安全：密集 chunk + 定稿同时压下来，同一张卡的 sequence 仍严格递增
// （flush 全部串在 round.flushChain 上；settings 一定最后）。
streamChannel.emitMessage(msg({ messageId: 'om_st_race_root', chatId: 'oc_stream_race', text: '@_user_1 并发' }));
await wait(250);
const raceRow = streamChannel.streamCards[streamChannel.streamCards.length - 1];
const raceSession = sessionIdOfLatestCreate();
ctx.emit('agent/assistant-stream', {
  agent: { session: { id: raceSession } },
  frame: { type: 'start', attemptId: 's4', revision: 1, turn: 1, step: 1 },
});
for (let i = 0; i < 40; i += 1) {
  ctx.emit('agent/assistant-stream', {
    agent: { session: { id: raceSession } },
    frame: { type: 'chunk', attemptId: 's4', revision: i + 2, index: i, time: Date.now(), chunk: { type: 'text-delta', index: 0, text: String(i % 10) } },
  });
}
// 节流定时器还在飞时立刻定稿：flushChain 必须把定稿排在在途 content 之后。
ctx.emit('session/event', { id: raceSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(800);
const raceOps = streamChannel.streamOps.filter((row) => row.cardId === raceRow.cardId);
assert.ok(raceOps.length >= 2, '并发流式有多次调用');
const raceSeqs = raceOps.map((row) => row.sequence);
assert.deepEqual(raceSeqs, [...raceSeqs].sort((a, b) => a - b), '并发下 sequence 严格递增');
assert.equal(new Set(raceSeqs).size, raceSeqs.length, '并发下 sequence 不重复');
assert.equal(raceOps[raceOps.length - 1].kind, 'settings', '并发下 settings 仍是最后一次调用');
assert.equal(streamChannel.streamTextOf(raceRow.messageId), '0123456789012345678901234567890123456789', '定稿文本完整');
assert.ok(
  streamChannel.streamUpdates.every((row) => Number.isInteger(row.sequence) && row.sequence > 0),
  '每个 sequence 都是正整数',
);
assert.ok(
  streamChannel.streamUpdates.every((row) => row.text.length <= 12000),
  '流式写入也遵守 MARKDOWN_MAX 截断',
);

// 17h2. 流式正文超长 → 截断后写入（单元素超限平台会拒绝）
streamChannel.emitMessage(msg({ messageId: 'om_st_long_root', chatId: 'oc_stream_long', text: '@_user_1 超长流式' }));
await wait(250);
const longStreamRow = streamChannel.streamCards[streamChannel.streamCards.length - 1];
const longStreamSession = sessionIdOfLatestCreate();
ctx.emit(
  'session/event',
  { id: longStreamSession },
  {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'y'.repeat(20000) }] } },
  },
);
ctx.emit('session/event', { id: longStreamSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(650);
const longStreamText = streamChannel.streamTextOf(longStreamRow.messageId);
assert.ok(longStreamText.length <= 12000, `流式正文截到上限内（实际 ${longStreamText.length}）`);
assert.ok(longStreamText.endsWith('…（已截断）'), '流式截断有标注');

// 17g. 配置 streaming:false → 完全不走 CardKit
const streamOffRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-streamoff-'));
fs.writeFileSync(
  path.join(streamOffRoot, 'config.json'),
  JSON.stringify({ appId: 'app', appSecret: 'secret', bridge: { defaultPreset: 'standard', streaming: false } }),
);
const offChannel = makeChannel();
const bridgeOff = createBridge({ channel: offChannel, ctx, root: streamOffRoot });
offChannel.emitMessage(msg({ messageId: 'om_off_root', chatId: 'oc_off', text: '@_user_1 关闭流式' }));
await wait(250);
assert.equal(offChannel.streamCards.length, 0, 'streaming:false 不创建卡片实体');
assert.ok(offChannel.messages.length === 1 && isMarkdownCard(offChannel.messages[0].card), '走普通卡片消息');
const offSession = sessionIdOfLatestCreate();
ctx.emit('session/event', { id: offSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(650);
assert.ok(offChannel.updates.length >= 1, 'streaming:false 走整卡 patch');
bridgeOff.dispose();
bridgeS.dispose();
fs.rmSync(streamOffRoot, { recursive: true, force: true });
fs.rmSync(streamRoot, { recursive: true, force: true });

// 清理临时目录
try {
  fs.rmSync(root, { recursive: true, force: true });
} catch {
  /* ignore */
}

console.log('bridge smoke: all assertions passed');

