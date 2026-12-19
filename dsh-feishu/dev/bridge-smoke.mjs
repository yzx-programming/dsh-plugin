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

import { createBridge, cleanRenderedText, formatExperienceBlock } from '../lib/bridge.js';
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
    downloads: [], // downloadResource 调用记录
    media: {}, // file_key → { buffer, contentType } 或 'fail'
    quoted: {}, // message_id → getMessage 结果
    quotedCalls: [], // getMessage 调用记录
    contextRows: [], // listMessages 返回的群消息（时间升序）
    contextCalls: [], // listMessages 调用记录
    cardRobust: [], // updateCardRobust 调用记录（交互卡片）
    files: [], // sendFile 调用记录（按需发文件工具）
    images: [], // sendImage 调用记录
    docs: [], // sendMarkdownDoc 调用记录（云文档）
    docAttempts: [], // sendMarkdownDoc 全部尝试（含失败，验证 folder 重试次数）
    failDoc: false, // 云文档失败（验证降级发文件）
    failDocFolder: false, // 云文档以「文件夹类」错误失败（验证重试后仍失败 → 降级发文件）
    failFolders: new Set(), // 这些 folderToken 触发失败（验证 folder 降级重试）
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
    // 交互卡片更新：先记 robustness 调用；failRobust=true 时抛错（验证 bridge 不影响主流程）。
    async updateCardRobust(messageId, card, opts = {}) {
      this.cardRobust.push({ messageId, card, text: cardText(card), opts, via: 'patch' });
      if (this.failRobust) throw new Error('patch + cardkit failed');
      this.updates.push({ messageId, card, text: cardText(card), robust: true });
      return 'patch';
    },
    // 按需发文件：记录 buffer 字节数与文件名，返回可断言的 messageId。
    async sendFile(chatId, { buffer, name } = {}, opts = {}) {
      const id = 'om_file_' + ++this.counter;
      this.files.push({ id, chatId, name, bytes: buffer ? buffer.length : 0, text: buffer ? buffer.toString('utf8') : '', opts });
      return id;
    },
    async sendImage(chatId, { buffer, name } = {}, opts = {}) {
      const id = 'om_image_' + ++this.counter;
      this.images.push({ id, chatId, name, bytes: buffer ? buffer.length : 0, opts });
      return id;
    },
    // 云文档：返回固定链接；failDoc=true 时抛错（验证降级）；folderToken 在 failFolders 里时抛错（验证文件夹降级）。
    async sendMarkdownDoc(title, markdown, opts = {}) {
      const folderToken = String(opts?.folderToken || '');
      this.docAttempts.push({ title, folderToken });
      if (this.failDoc) throw new Error('docx convert failed');
      if (this.failDocFolder) throw new Error('folder forbidden: 无权限');
      if (folderToken && this.failFolders.has(folderToken)) throw new Error('folder_token invalid: ' + folderToken);
      const documentId = 'doxcn_' + title.replace(/[^\w一-龥-]/g, '_') + '_' + this.docs.length;
      this.docs.push({ title, markdown, documentId, folderToken });
      return { documentId, url: 'https://example.feishu.cn/docx/' + documentId };
    },
    // 群消息上下文：按 chat_id 返回最近 rows（倒序，模拟飞书接口）。
    listMessages(chatId, { limit = 10 } = {}) {
      this.contextCalls.push({ chatId, limit });
      const rows = this.contextRows.filter((row) => !row.chatId || row.chatId === chatId);
      return Promise.resolve(rows.slice(-limit).reverse());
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
    // 群列表（feishu_send_message 工具用）：smoke.chatsForTool 可覆写返回。
    async listChats() {
      return this.chatsForTool || [
        { chatId: 'oc_msg_team', name: '消息中台问题群' },
        { chatId: 'oc_hr_team', name: 'HR 系统对接群' },
        { chatId: 'oc_two_a', name: 'QHR 讨论 A 群' },
        { chatId: 'oc_two_b', name: 'QHR 讨论 B 群' },
      ];
    },
    getClient() {
      return null;
    },
    // 附件下载：media[key] 为 'fail' 时抛错；否则返回 buffer + contentType（headers 大小写混合验证解析）。
    downloadResource(messageId, fileKey, type) {
      this.downloads.push({ messageId, fileKey, type });
      const row = this.media[fileKey];
      if (!row || row === 'fail') return Promise.reject(new Error('download failed: ' + fileKey));
      return Promise.resolve({ buffer: row.buffer, contentType: row.contentType });
    },
    // 引用消息：按 messageId 取预设的原始消息；没有就拒绝。
    getMessage(messageId) {
      this.quotedCalls.push(messageId);
      const row = this.quoted[messageId];
      if (!row) return Promise.reject(new Error('message not found: ' + messageId));
      return Promise.resolve(row);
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
// 宿主附件服务（ctx.attachments）：图片批量/单张、文件逐个，返回可断言的 ref。
const attachments = {
  imageCalls: [],
  saveImageCalls: [],
  fileCalls: [],
  failImages: false,
  failBatchOnly: false,
  failFiles: false,
  async saveImages(inputs) {
    attachments.imageCalls.push(inputs);
    if (attachments.failImages || attachments.failBatchOnly) throw new Error('image admission failed');
    return inputs.map((row, index) => ({
      attachmentId: 'att_img_' + index,
      mediaType: row.mediaType,
      bytes: row.data.length,
      width: 10,
      height: 10,
      name: row.name,
    }));
  },
  async saveImage(input) {
    attachments.saveImageCalls.push(input);
    if (attachments.failImages) throw new Error('image admission failed');
    return { attachmentId: 'att_img_single', mediaType: input.mediaType, bytes: input.data.length, width: 10, height: 10 };
  },
  async saveFile(input) {
    attachments.fileCalls.push(input);
    if (attachments.failFiles) throw new Error('file storage failed');
    return { attachmentId: 'att_file', name: input.name || 'unnamed', bytes: input.data.length };
  },
};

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
const toolRegistrations = []; // agentCtx.tools.register 调用记录（feishu_send_file）
function makeAgent(sessionId) {
  const agent = {
    session: { id: sessionId, header: {} },
    followups: [],
    cancels: [],
    // agent 作用域的 tools 服务（注册按需发文件工具用）。
    tools: {
      register(definition) {
        toolRegistrations.push({ sessionId, name: definition?.name, definition });
        return () => {};
      },
    },
    // agent 作用域的瀑布监听（user-questions/request）；bridge 的 setup 往这里注册。
    questionHandlers: [],
    on(name, fn, options) {
      if (name !== 'user-questions/request') return () => {};
      const entry = { fn, options: options && typeof options === 'object' ? options : {} };
      if (entry.options.prepend) agent.questionHandlers.unshift(entry);
      else agent.questionHandlers.push(entry);
      return () => {
        const index = agent.questionHandlers.indexOf(entry);
        if (index >= 0) agent.questionHandlers.splice(index, 1);
      };
    },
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
/** 模拟 agent 作用域的 user-questions/request 瀑布：依次调用该 agent 的监听者。 */
function askUser(sessionId, request) {
  const agent = live.get(sessionId);
  const list = agent ? agent.questionHandlers.map((entry) => entry.fn) : [];
  const terminal = () => Promise.reject(new Error('no user-questions answerer accepted the request'));
  const next = (index) => (index >= list.length ? terminal() : list[index](request, () => next(index + 1)));
  return next(0);
}
const agents = {
  async create({ sessionId, meta, agentOptions, setup }) {
    if (live.has(sessionId)) throw new Error(`session "${sessionId}" already exists`);
    const agent = makeAgent(sessionId);
    if (typeof setup === 'function') await setup({ agent, on: agent.on, tools: agent.tools });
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
    if (typeof setup === 'function') await setup({ agent, on: agent.on, tools: agent.tools });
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
// 宿主附件服务：bridge 通过 ctx.get('attachments') 取。
ctx.get = (name) => (name === 'attachments' ? attachments : undefined);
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
  card.elements.length >= 1 &&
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
await wait(150);const approvalSession = sessionIdOfLatestCreate();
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
// 点击后卡片必须立刻被更新为「已允许」状态（updateCardRobust），按钮置灰。
const approvalUpdate = [...channel.cardRobust].reverse().find((row) => row.messageId === approvalCards()[0].id);
assert.ok(approvalUpdate, '权限卡片点击后调用 updateCardRobust');
assert.ok(String(approvalUpdate.text).includes('已允许'), '权限卡片更新为已允许：' + approvalUpdate.text);
assert.equal(approvalUpdate.card.header.template, 'green', '已允许 header 绿色');
assert.ok(
  approvalUpdate.card.elements[1].actions.every((row) => row.disabled === true),
  '已允许后按钮全部 disabled',
);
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

// ── 18. 附件入会话：图片 / 文件 / 引用消息 / 下载失败降级 ──────────
const mediaRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-media-'));
fs.writeFileSync(
  path.join(mediaRoot, 'config.json'),
  JSON.stringify({ appId: 'app', appSecret: 'secret', bridge: { defaultPreset: 'standard', streaming: false } }),
);
const mediaChannel = makeChannel();
mediaChannel.media = {
  img_a: { buffer: Buffer.from([1, 2, 3]), contentType: 'image/png' },
  img_b: { buffer: Buffer.from([4, 5]), contentType: 'IMAGE/JPEG; charset=binary' },
  img_c: { buffer: Buffer.from([6]), contentType: 'image/webp' },
  img_bad: { buffer: Buffer.from([7]), contentType: 'image/svg+xml' },
  file_a: { buffer: Buffer.from('hello'), contentType: 'application/pdf' },
};
mediaChannel.quoted = {
  om_quoted: {
    messageId: 'om_quoted',
    msgType: 'post',
    content: { content: [[{ tag: 'text', text: '原消息正文' }, { tag: 'img', image_key: 'img_b' }]] },
    text: '原消息正文',
    media: [{ kind: 'image', key: 'img_b', name: '', messageId: 'om_quoted' }],
  },
};
const bridgeM = createBridge({ channel: mediaChannel, ctx, root: mediaRoot });

// 18a. 纯图片消息（@bot，无正文）→ followup content 含 image 块，且文本块不含占位「[图片]」
const imageMsg = msg({
  messageId: 'om_image_root',
  chatId: 'oc_media',
  text: '[图片]',
  msgType: 'image',
  content: { image_key: 'img_a' },
  media: [{ kind: 'image', key: 'img_a', name: '', messageId: 'om_image_root' }],
});
mediaChannel.emitMessage(imageMsg);
await wait(200);
const imageFollow = followups[followups.length - 1];
assert.ok(imageFollow, '纯图片消息也投递一轮');
assert.equal(imageFollow.input.content[0].type, 'image', '纯图片消息 content 首个块是 image');
assert.equal(imageFollow.input.content[0].attachment.attachmentId, 'att_img_0');
assert.equal(attachments.imageCalls[attachments.imageCalls.length - 1][0].mediaType, 'image/png');
assert.deepEqual(mediaChannel.downloads[mediaChannel.downloads.length - 1], {
  messageId: 'om_image_root',
  fileKey: 'img_a',
  type: 'image',
});
assert.ok(!imageFollow.input.content.some((block) => block.type === 'text' && block.text.includes('[图片]')), '占位文案不入会话');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// 18b. 图片 + 文件 + 正文同一消息（引用也有图）→ [text, image, image, file]，引用正文进文本块
const beforeGather = attachments.imageCalls.length;
const mixed = msg({
  messageId: 'om_mixed',
  chatId: 'oc_media',
  threadId: 'om_image_root',
  text: '看下这张图',
  mentions: [],
  parentId: 'om_quoted',
  media: [
    { kind: 'image', key: 'img_c', name: '', messageId: 'om_mixed' },
    { kind: 'file', key: 'file_a', name: '报告.pdf', messageId: 'om_mixed' },
  ],
});
mediaChannel.emitMessage(mixed);
await wait(200);
const mixedFollow = followups[followups.length - 1];
const mixedContent = mixedFollow.input.content;
assert.equal(mixedContent[0].type, 'text', '正文在前');
assert.ok(mixedContent[0].text.includes('看下这张图'), '保留用户正文');
assert.ok(mixedContent[0].text.includes('引用：'), '被引用消息的文本作为「引用：…」上下文');
assert.equal(mixedContent.filter((block) => block.type === 'image').length, 2, '本体图片 + 被引用图片都进会话');
assert.equal(mixedContent.filter((block) => block.type === 'file').length, 1, '文件块入会话');
assert.equal(mixedContent.filter((block) => block.type === 'file')[0].attachment.name, '报告.pdf');
assert.equal(attachments.imageCalls.length, beforeGather + 1, '图片一次批量保存');
assert.equal(attachments.imageCalls[attachments.imageCalls.length - 1].length, 2, '两张图同一批次');
assert.equal(attachments.fileCalls[attachments.fileCalls.length - 1].name, '报告.pdf');
const quotedDownload = mediaChannel.downloads.find((row) => row.fileKey === 'img_b');
assert.equal(quotedDownload?.messageId, 'om_quoted', '被引用图片用被引用消息的 id 下载');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// 18b2. 纯文件消息（无正文）→ 只有 file 块；文件名保留
mediaChannel.emitMessage(
  msg({
    messageId: 'om_file_only',
    chatId: 'oc_media',
    threadId: 'om_image_root',
    text: '[文件]',
    msgType: 'file',
    content: { file_key: 'file_a', file_name: '报告.pdf' },
    mentions: [],
    media: [{ kind: 'file', key: 'file_a', name: '报告.pdf', messageId: 'om_file_only' }],
  }),
);
await wait(200);
const fileOnlyFollow = followups[followups.length - 1];
assert.deepEqual(fileOnlyFollow.input.content.map((block) => block.type), ['file'], '纯文件消息只有 file 块');
assert.equal(fileOnlyFollow.input.content[0].attachment.name, '报告.pdf');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// 18c. 下载失败 / 类型不支持：降级为文本提示，不阻断
mediaChannel.media.img_fail = 'fail';
const degrade = msg({
  messageId: 'om_degrade',
  chatId: 'oc_media',
  threadId: 'om_image_root',
  text: '这两张图',
  mentions: [],
  media: [
    { kind: 'image', key: 'img_fail', name: '坏图.png', messageId: 'om_degrade' },
    { kind: 'image', key: 'img_bad', name: '', messageId: 'om_degrade' },
  ],
});
mediaChannel.emitMessage(degrade);
await wait(200);
const degradeFollow = followups[followups.length - 1];
assert.equal(degradeFollow.input.content.length, 1, '全部降级后只有文本块');
assert.equal(degradeFollow.input.content[0].type, 'text');
assert.ok(degradeFollow.input.content[0].text.includes('下载失败'), '下载失败有文本提示：' + degradeFollow.input.content[0].text);
assert.ok(degradeFollow.input.content[0].text.includes('类型不支持'), '不支持的类型有文本提示');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// 18d. 图片超过 maxImages：只入前 N 张 + 一行超限提示
const manyMedia = [];
for (let i = 0; i < 6; i += 1) {
  const key = 'img_many_' + i;
  mediaChannel.media[key] = { buffer: Buffer.from([i]), contentType: 'image/gif' };
  manyMedia.push({ kind: 'image', key, name: '', messageId: 'om_many' });
}
mediaChannel.emitMessage(
  msg({ messageId: 'om_many', chatId: 'oc_media', threadId: 'om_image_root', text: '六张', mentions: [], media: manyMedia }),
);
await wait(200);
const manyFollow = followups[followups.length - 1];
assert.equal(manyFollow.input.content.filter((block) => block.type === 'image').length, 4, '默认最多 4 张图入会话');
assert.ok(String(manyFollow.input.content[0].text).includes('图片过多'), '超限有提示');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// 18e. 图片批次保存失败 → 单张 saveImage 兜底；文件保存失败 → 文本提示且不阻断
attachments.failBatchOnly = true;
mediaChannel.media.img_single = { buffer: Buffer.from([9]), contentType: 'image/png' };
mediaChannel.emitMessage(
  msg({
    messageId: 'om_single',
    chatId: 'oc_media',
    threadId: 'om_image_root',
    text: '单张兜底',
    mentions: [],
    media: [{ kind: 'image', key: 'img_single', name: '', messageId: 'om_single' }],
  }),
);
await wait(200);
const singleFollow = followups[followups.length - 1];
assert.ok(singleFollow.input.content.some((block) => block.type === 'image'), '批量失败后单张保存成功');
attachments.failBatchOnly = false;
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(650);

attachments.failFiles = true;
mediaChannel.emitMessage(
  msg({
    messageId: 'om_file_fail',
    chatId: 'oc_media',
    threadId: 'om_image_root',
    text: '文件坏了',
    mentions: [],
    media: [{ kind: 'file', key: 'file_a', name: '坏文件.bin', messageId: 'om_file_fail' }],
  }),
);
await wait(200);
const fileFailFollow = followups[followups.length - 1];
assert.equal(fileFailFollow.input.content.filter((block) => block.type === 'file').length, 0, '文件失败不入会话');
assert.ok(String(fileFailFollow.input.content[0].text).includes('存储失败'), '文件存储失败有提示');
attachments.failFiles = false;
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// 18f. 话题续聊（parentId == 话题根）不拉引用；引用回复拉取；空引用静默跳过
const quotedCallsBefore = mediaChannel.quotedCalls.length;
mediaChannel.emitMessage(
  msg({
    messageId: 'om_topic_cont',
    chatId: 'oc_media',
    threadId: 'om_image_root',
    parentId: 'om_image_root', // 话题内回复：parentId 就是话题根
    text: '话题里继续聊',
    mentions: [],
  }),
);
await wait(200);
assert.equal(mediaChannel.quotedCalls.length, quotedCallsBefore, '话题续聊不拉被引用消息');
const topicFollow = followups[followups.length - 1];
assert.equal(topicFollow.input.content.length, 1, '话题续聊只有文本块');
assert.ok(!String(topicFollow.input.content[0].text).includes('引用：'), '话题续聊不抄根消息');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// 普通群回复某条消息（parentId ≠ 话题根）：拉引用。
mediaChannel.quoted.om_plain_quote = {
  messageId: 'om_plain_quote',
  msgType: 'text',
  text: '被引用的普通消息',
  media: [],
};
mediaChannel.emitMessage(
  msg({
    messageId: 'om_reply_root',
    chatId: 'oc_quote',
    text: '@_user_1 回复这条消息',
    parentId: 'om_plain_quote',
  }),
);
await wait(200);
const replyFollow = followups[followups.length - 1];
assert.ok(String(replyFollow.input.content[0].text).includes('引用：被引用的普通消息'), '引用正文进入会话');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// 被引用消息没有 media 也没有正文：静默跳过（不写「引用：」空行，也不报错）。
mediaChannel.quoted.om_empty_quote = { messageId: 'om_empty_quote', msgType: 'text', text: '', media: [] };
mediaChannel.emitMessage(
  msg({
    messageId: 'om_empty_quote_reply',
    chatId: 'oc_quote',
    threadId: 'om_reply_root',
    text: '引用了空消息',
    mentions: [],
    parentId: 'om_empty_quote',
  }),
);
await wait(200);
const emptyQuoteFollow = followups[followups.length - 1];
assert.equal(emptyQuoteFollow.input.content.length, 1, '空引用只有文本块');
assert.ok(!String(emptyQuoteFollow.input.content[0].text).includes('引用：'), '空引用不产生「引用：」行');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// 18g. 飞书把 2.5KB png 识别成 file 消息：按 content-type/文件头走图片通道
mediaChannel.media.file_png = { buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), contentType: '' };
mediaChannel.emitMessage(
  msg({
    messageId: 'om_png_as_file',
    chatId: 'oc_media',
    threadId: 'om_image_root',
    text: '[文件]',
    msgType: 'file',
    mentions: [],
    content: { file_key: 'file_png', file_name: '截图.png' },
    media: [{ kind: 'file', key: 'file_png', name: '截图.png', messageId: 'om_png_as_file' }],
  }),
);
await wait(200);
const pngFollow = followups[followups.length - 1];
assert.equal(pngFollow.input.content[0].type, 'image', 'file 类型的 png 走图片块');
assert.equal(pngFollow.input.content[0].attachment.mediaType, 'image/png');
assert.equal(attachments.imageCalls[attachments.imageCalls.length - 1][0].mediaType, 'image/png');
assert.equal(attachments.fileCalls.filter((row) => row.name === '截图.png').length, 0, '不再走文件块');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);
bridgeM.dispose();
fs.rmSync(mediaRoot, { recursive: true, force: true });

// ── 19. ask_user_question 转发：卡片按钮 / 文本 / 超时 / 多题兜底 ──
const questionRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-question-'));
fs.writeFileSync(
  path.join(questionRoot, 'config.json'),
  JSON.stringify({ appId: 'app', appSecret: 'secret', bridge: { defaultPreset: 'standard', streaming: false } }),
);
const questionChannel = makeChannel();
// 超时设短一点，验证 8 分钟缺省逻辑之外的超时兜底（默认值由 QUESTION_TIMEOUT_MS 保证）。
const bridgeQ = createBridge({ channel: questionChannel, ctx, root: questionRoot, questionTimeoutMs: 1200 });

questionChannel.emitMessage(msg({ messageId: 'om_q_root2', chatId: 'oc_questions', text: '@_user_1 问我' }));
await wait(200);
const questionSession = sessionIdOfLatestCreate();
const liveAgent = live.get(questionSession);
assert.ok(liveAgent.questionHandlers.length >= 1, 'setup 注册了 user-questions answerer');
assert.equal(liveAgent.questionHandlers[0].options.prepend, true, 'answerer 必须 prepend');

// 19a. 单题 + 选项按钮
const q1 = {
  questions: [
    {
      id: 'q1',
      question: '用哪个分支？',
      header: '分支',
      options: [{ label: 'main' }, { label: 'feature', description: '新功能' }],
    },
  ],
  agent: { session: { id: questionSession } },
  signal: new AbortController().signal,
};
const cardsBeforeQ = questionChannel.cards.filter((row) => row.card?.header?.title?.content).length;
const robustBeforeQ = questionChannel.cardRobust.length;
const answerPromise = askUser(questionSession, q1);
await wait(120);
const qCards = questionChannel.cards.filter((row) => row.card?.header?.title?.content);
assert.equal(qCards.length, cardsBeforeQ + 1, '问答卡片已发出');
const qCardRow = qCards[qCards.length - 1];
assert.equal(qCardRow.card.header.title.content, '需要你确认');
assert.equal(qCardRow.card.config.update_multi, true, '问答卡片带 update_multi（可被 patch 更新）');
assert.deepEqual(qCardRow.opts, { replyToMessageId: 'om_q_root2', thread: true }, '问答卡片回复到话题');
const buttons = qCardRow.card.elements.flatMap((row) => (row.tag === 'action' ? row.actions : []));
const mainButton = buttons.find((row) => row.value.label === 'main');
assert.ok(mainButton, '选项按钮带 label');
assert.equal(mainButton.value.action, 'feishu-answer');
assert.ok(mainButton.value.requestId.startsWith('fq_'), 'requestId 前缀');
questionChannel.emitCard({ value: mainButton.value, chatId: 'oc_questions', messageId: qCardRow.id });
const answer1 = await answerPromise;
assert.deepEqual(answer1, { answers: [{ id: 'q1', selected: ['main'] }] }, '按钮回答形状正确');
await wait(80);
// 点击后必须走 updateCardRobust：先「处理中…」再「已完成」，且按钮收掉。
const robustRows = questionChannel.cardRobust.slice(robustBeforeQ).filter((row) => row.messageId === qCardRow.id);
assert.ok(robustRows.length >= 1, '点击后调用 updateCardRobust（不是裸 updateCard）');
assert.ok(
  robustRows.some((row) => String(row.text).includes('处理中')),
  '点击立刻显示「处理中…」：' + robustRows.map((row) => row.text).join(' | '),
);
assert.ok(
  questionChannel.updates.some((row) => row.messageId === qCardRow.id && String(row.text).includes('已回答')),
  '回答后卡片标记已回答',
);
const lastRobust = robustRows[robustRows.length - 1];
assert.ok(String(lastRobust.text).includes('已完成'), '定稿后卡片显示「已完成」');
assert.equal(lastRobust.card.header.template, 'green', '已完成 header 绿色');
const doneButtons = lastRobust.card.elements.flatMap((row) => (row.tag === 'action' ? row.actions : []));
assert.ok(
  !doneButtons.some((row) => row.value.label === 'main'),
  '已完成卡片不再有选项按钮',
);
assert.equal(bridgeQ.status().pendingQuestions, 0, 'requestId 已清理');

// 19b. 同话题文本回答（序号）+ 不触发新一轮
const followBeforeText = followups.length;
const q2 = { questions: [{ id: 'q2', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }] };
const answerPromise2 = askUser(questionSession, q2);
await wait(120);
questionChannel.emitMessage(
  msg({ messageId: 'om_text_answer', chatId: 'oc_questions', threadId: 'om_q_root2', text: '2', mentions: [] }),
);
const answer2 = await answerPromise2;
assert.deepEqual(answer2, { answers: [{ id: 'q2', selected: ['B'] }] }, '文本序号解析为选项 B');
await wait(100);
assert.equal(followups.length, followBeforeText, '回答文本不当作新 prompt');

// 19c. 多题文本回答「1=A；2=自定义文本」+ 缺题兜底
const q3 = {
  questions: [
    { id: 'qa', question: '第一题', options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'qb', question: '第二题', options: [{ label: 'X' }, { label: 'Y' }] },
  ],
};
const answerPromise3 = askUser(questionSession, q3);
await wait(120);
questionChannel.emitMessage(
  msg({
    messageId: 'om_multi_answer',
    chatId: 'oc_questions',
    threadId: 'om_q_root2',
    text: '1=A；2=随便写点什么',
    mentions: [],
  }),
);
const answer3 = await answerPromise3;
assert.deepEqual(
  answer3.answers,
  [
    { id: 'qa', selected: ['A'] },
    { id: 'qb', selected: [], custom: '随便写点什么' },
  ],
  '多题文本回答按序号分段',
);

// 19d. 多题默认兜底：只回第一题文本 → 其余题给兜底 custom
const answerPromise4 = askUser(questionSession, q3);
await wait(120);
questionChannel.emitMessage(
  msg({ messageId: 'om_partial_answer', chatId: 'oc_questions', threadId: 'om_q_root2', text: '1=B', mentions: [] }),
);
const answer4 = await answerPromise4;
assert.equal(answer4.answers[0].selected[0], 'B');
assert.ok(answer4.answers[1].custom.includes('用户未回复'), '未答的题给兜底 custom');

// 19e. 多题逐题按钮：第一题点完还有第二轮卡片刷新，第二题点完才返回
const q4 = {
  questions: [
    { id: 'm1', question: '多选一', options: [{ label: 'P' }] },
    { id: 'm2', question: '多选二', options: [{ label: 'Q' }] },
  ],
};
const answerPromise5 = askUser(questionSession, q4);
await wait(120);
const q4Row = questionChannel.cards.filter((row) => row.card?.header?.title?.content).pop();
const q4Buttons = q4Row.card.elements.flatMap((row) => (row.tag === 'action' ? row.actions : []));
questionChannel.emitCard({ value: q4Buttons.find((row) => row.value.label === 'P').value, chatId: 'oc_questions' });
await wait(80);
const refreshed = [...questionChannel.updates].reverse().find((row) => row.messageId === q4Row.id);
assert.ok(refreshed?.card, '逐题进度刷新卡片');
const refreshedButtons = refreshed.card.elements.flatMap((row) => (row.tag === 'action' ? row.actions : []));
assert.ok(!refreshedButtons.some((row) => row.value.label === 'P'), '已答题的按钮收掉');
questionChannel.emitCard({ value: refreshedButtons.find((row) => row.value.label === 'Q').value, chatId: 'oc_questions' });
const answer5 = await answerPromise5;
assert.deepEqual(
  answer5.answers,
  [
    { id: 'm1', selected: ['P'] },
    { id: 'm2', selected: ['Q'] },
  ],
  '多题逐题点按钮',
);

// 19f. 超时兜底（questionTimeoutMs=1200）
const answerPromise6 = askUser(questionSession, {
  questions: [{ id: 'slow', question: '等不到', options: [{ label: 'Z' }] }],
});
// 兜底定时器是 unref 的：用普通 wait 保住事件循环，等它到点。
await wait(1500);
const answer6 = await answerPromise6;
assert.equal(answer6.answers.length, 1);
assert.ok(answer6.answers[0].custom.includes('用户未回复'), '超时返回兜底 custom');
assert.equal(bridgeQ.status().pendingQuestions, 0, '超时后 requestId 清理');

// 19g. signal abort → 立即兜底并清理
const abortController = new AbortController();
const answerPromise7 = askUser(questionSession, {
  questions: [{ id: 'ab', question: '会被取消', options: [{ label: 'Z' }] }],
  signal: abortController.signal,
});
await wait(120);
abortController.abort();
const answer7 = await answerPromise7;
assert.ok(answer7.answers[0].custom.includes('用户未回复'), 'abort 也返回兜底答案');
assert.equal(bridgeQ.status().pendingQuestions, 0, 'abort 后 requestId 清理');

// 19h. config.questions=false → 不注册 answerer
const noQRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-noq-'));
fs.writeFileSync(
  path.join(noQRoot, 'config.json'),
  JSON.stringify({ appId: 'app', bridge: { defaultPreset: 'standard', streaming: false, questions: false } }),
);
const noQChannel = makeChannel();
const bridgeNoQ = createBridge({ channel: noQChannel, ctx, root: noQRoot });
noQChannel.emitMessage(msg({ messageId: 'om_noq_root', chatId: 'oc_noq', text: '@_user_1 不转发' }));
await wait(200);
const noQAgent = live.get(sessionIdOfLatestCreate());
assert.equal(noQAgent.questionHandlers.length, 0, 'questions:false 不注册 answerer');
bridgeNoQ.dispose();
fs.rmSync(noQRoot, { recursive: true, force: true });

questionChannel.emitMessage(msg({ messageId: 'om_q_end', chatId: 'oc_questions', threadId: 'om_q_root2', text: '/stop', mentions: [] }));
await wait(100);
bridgeQ.dispose();
fs.rmSync(questionRoot, { recursive: true, force: true });

// ── 20. 群聊上下文：默认不注入 / 显式指令才拉取（最多 30 条、不限时间窗）──
const contextRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-context-'));
fs.writeFileSync(
  path.join(contextRoot, 'config.json'),
  JSON.stringify({ appId: 'app', appSecret: 'secret', bridge: { defaultPreset: 'standard', streaming: false } }),
);
const contextChannel = makeChannel();
const bridgeCtx = createBridge({ channel: contextChannel, ctx, root: contextRoot });
const now = Date.now();
contextChannel.contextRows = [
  { messageId: 'om_ctx_old', chatId: 'oc_ctx', msgType: 'text', text: '两小时前的老消息', senderName: '张三', time: now - 2 * 60 * 60 * 1000 },
  { messageId: 'om_ctx_1', chatId: 'oc_ctx', msgType: 'text', text: '刚上传了报告.pdf', senderName: '李四', time: now - 10 * 60 * 1000 },
  { messageId: 'om_ctx_2', chatId: 'oc_ctx', msgType: 'text', text: '这个文件里第三段有问题', senderName: '王五', time: now - 5 * 60 * 1000 },
  { messageId: 'om_ctx_card', chatId: 'oc_ctx', msgType: 'interactive', text: '[卡片]', senderName: 'bot', time: now - 3 * 60 * 1000 },
];

// 20a. 新话题首条：默认【不】拉群上下文
const ctxCallsBefore = contextChannel.contextCalls.length;
contextChannel.emitMessage(msg({ messageId: 'om_ctx_root', chatId: 'oc_ctx', text: '@_user_1 分析一下这个文件' }));
await wait(250);
assert.equal(contextChannel.contextCalls.length, ctxCallsBefore, '默认不拉群上下文');
const ctxFollow = followups[followups.length - 1];
const ctxText = String(ctxFollow.input.content[0].text);
assert.ok(!ctxText.includes('【群聊上下文'), '默认不带上下文节：' + ctxText);
assert.ok(ctxText.includes('分析一下这个文件'), '原提问保留');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// 20b. 显式指令：拉取最近 30 条（含 60 分钟以前的），跳过卡片/current
const callsAfterFirst = contextChannel.contextCalls.length;
contextChannel.emitMessage(
  msg({
    messageId: 'om_ctx_force',
    chatId: 'oc_ctx',
    threadId: 'om_ctx_root',
    text: '读取群消息上下文',
    mentions: [],
    time: now,
  }),
);
await wait(250);
const forceCall = contextChannel.contextCalls[contextChannel.contextCalls.length - 1];
assert.equal(contextChannel.contextCalls.length, callsAfterFirst + 1, '显式指令才拉上下文');
assert.equal(forceCall.limit, 35, '按 30 条拉取（+5 过滤余量）：' + forceCall.limit);
const forceFollow = followups[followups.length - 1];
const forceText = String(forceFollow.input.content[0].text);
assert.ok(forceText.includes('【群聊上下文'), '显式指令注入上下文');
assert.ok(forceText.includes('两小时前的老消息'), '不受时间窗限制');
assert.ok(forceText.includes('李四：') && forceText.includes('王五：'), '格式：时间 发送人：内容');
assert.ok(!forceText.includes('[卡片]'), '卡片消息不作为上下文');
assert.ok(forceText.includes('读取群消息上下文'), '原提问保留在上下文之后');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// 20c. 续聊普通消息：仍然不注入
const callsAfterForce = contextChannel.contextCalls.length;
contextChannel.emitMessage(
  msg({
    messageId: 'om_ctx_reply',
    chatId: 'oc_ctx',
    threadId: 'om_ctx_root',
    text: '继续',
    mentions: [],
    time: now,
  }),
);
await wait(250);
assert.equal(contextChannel.contextCalls.length, callsAfterForce, '续聊不拉上下文');
const ctxReplyFollow = followups[followups.length - 1];
assert.ok(!String(ctxReplyFollow.input.content[0].text).includes('【群聊上下文'), '续聊不带上下文节');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// 20d. 拉取失败：静默，不阻断本轮
contextChannel.listMessages = () => Promise.reject(new Error('list api down'));
contextChannel.emitMessage(
  msg({
    messageId: 'om_ctx_fail',
    chatId: 'oc_ctx2',
    text: '@_user_1 读取群消息上下文 即使失败也要回答',
    time: now,
  }),
);
await wait(250);
const failCtxFollow = followups[followups.length - 1];
const failText = String(failCtxFollow.input.content[0].text);
assert.ok(!failText.includes('【群聊上下文'), '上下文拉取失败时只保留正文');
assert.ok(failText.includes('即使失败也要回答'), '失败时正文仍在');
bridgeCtx.dispose();
fs.rmSync(contextRoot, { recursive: true, force: true });

// ── 21. 按需发文件：feishu_send_file 工具（present 不再自动发送）──────
const deliverRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-sendfile-'));
fs.writeFileSync(
  path.join(deliverRoot, 'config.json'),
  JSON.stringify({ appId: 'app', appSecret: 'secret', bridge: { defaultPreset: 'standard', streaming: false } }),
);
// 会话工作区（真目录：realpath / 越界校验都要求存在）。
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-work-'));
const workCwd = fs.realpathSync.native(workDir);
fs.writeFileSync(path.join(workDir, '对接文档.md'), '# 对接说明\n\n- 第一项\n');
fs.writeFileSync(path.join(workDir, '截图.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
fs.writeFileSync(path.join(workDir, '空文件.txt'), '');
// 越界文件：工作区外的兄弟目录（相对路径逃逸与绝对路径越界各测一次）。
const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-outside-'));
const outsideFile = path.join(outsideDir, '秘密.md');
fs.writeFileSync(outsideFile, 'secret');
const outsideRelative = path.join('..', path.basename(outsideDir), '秘密.md');
// 超过 30MB：稀疏文件（写一个小文件再 truncate，避免真占 30MB 内存）。
const bigFile = path.join(workDir, 'big.bin');
fs.writeFileSync(bigFile, 'x');
fs.truncateSync(bigFile, 30 * 1024 * 1024 + 1);

const deliverChannel = makeChannel();
const deliverCtx = {
  on() {
    return () => {};
  },
  get(name) {
    return name === 'attachments' ? attachments : undefined;
  },
  agents: {
    async create({ sessionId, meta, setup }) {
      const agent = makeAgent(sessionId);
      // 会话 header.cwd 决定工具里相对路径的基准与安全边界。
      agent.session.header = { cwd: meta?.cwd };
      if (typeof setup === 'function') await setup({ agent, on: agent.on, tools: agent.tools });
      live.set(sessionId, agent);
      creates.push({ sessionId, meta });
      return { agent, async dispose() { live.delete(sessionId); } };
    },
    async resume({ resumeSessionId, setup }) {
      const agent = makeAgent(resumeSessionId);
      if (typeof setup === 'function') await setup({ agent, on: agent.on, tools: agent.tools });
      live.set(resumeSessionId, agent);
      return { agent, async dispose() { live.delete(resumeSessionId); } };
    },
    get(id) {
      return live.get(id) || null;
    },
  },
  agentDefaultModel: { currentSelection: () => ({ ...defaultSelection }) },
  agentPresets: { async mount() {}, async list() { return []; } },
};
const deliverBridge = createBridge({ channel: deliverChannel, ctx: deliverCtx, root: deliverRoot });
// 该群 cwd 指向真工作区（会话 header.cwd 也用它）。
writeBridgeConfig({ chats: { oc_files: { cwd: workCwd } } }, deliverRoot);
deliverBridge.reloadConfig();

const toolRegistrationsBefore = toolRegistrations.length;
deliverChannel.emitMessage(
  msg({ messageId: 'om_files_root', chatId: 'oc_files', text: '@_user_1 写个对接文档' }),
);
await wait(300);
const filesSession = sessionIdOfLatestCreate();
const filesAgent = live.get(filesSession);
assert.ok(filesAgent, '按需发文件会话已建立');
const fileToolReg = toolRegistrations.slice(toolRegistrationsBefore).find((row) => row.sessionId === filesSession);
assert.equal(fileToolReg?.name, 'feishu_send_file', 'agentCtx.tools.register 被调用且工具名正确');
const fileTool = fileToolReg.definition;
assert.equal(typeof fileTool.execute, 'function', '工具带 execute');
assert.ok(String(fileTool.description).includes('仅在用户明确要求'), '描述强调按需调用');
assert.equal(fileTool.parameters?.required?.[0], 'path', 'path 是必填参数');
assert.equal(fileTool.parameters?.properties?.path?.type, 'string');
assert.equal(fileTool.parameters?.properties?.as_doc?.type, 'boolean');

// 21a. presented 事件不再触发自动发送
const filesBeforePresented = deliverChannel.files.length;
ctx.emit(
  'session/event',
  { id: filesSession },
  { type: 'deliverables/presented', data: { turn: 1, callId: 'call_1', files: [{ path: '对接文档.md' }] } },
);
await wait(200);
assert.equal(deliverChannel.files.length, filesBeforePresented, 'presented 事件不自动发送（按需才发）');

// 21b. 模型调用工具：相对路径解析 → sendFile，reply 到当前话题
const sent = await fileTool.execute({ path: '对接文档.md', message: '对接说明' }, { agent: filesAgent, signal: new AbortController().signal });
const sentFile = deliverChannel.files[deliverChannel.files.length - 1];
assert.equal(sent.sent, true);
assert.equal(sent.name, '对接文档.md');
assert.equal(sentFile.name, '对接文档.md', 'sendFile 收到文件名');
assert.ok(sentFile.bytes > 0, 'sendFile 收到文件内容');
assert.deepEqual(sentFile.opts, { replyToMessageId: 'om_files_root', thread: true }, '回复到当前话题');
assert.equal(sent.messageId, sentFile.id, '返回 messageId');
assert.equal(sent.documentUrl, undefined, '默认不发云文档');
assert.equal(deliverChannel.docAttempts.length, 0, '群未配置云文档时不尝试 sendMarkdownDoc');

// 21c. 图片走 sendImage
const imageSent = await fileTool.execute({ path: '截图.png' }, { agent: filesAgent });
const sentImage = deliverChannel.images[deliverChannel.images.length - 1];
assert.equal(imageSent.sent, true);
assert.equal(sentImage.name, '截图.png', '图片走 sendImage');
assert.deepEqual(sentImage.opts, { replyToMessageId: 'om_files_root', thread: true }, '图片也回复到话题');
assert.equal(deliverChannel.files.filter((row) => row.name === '截图.png').length, 0, '图片不走 sendFile');

// 21d. 越界 / 不存在 / 超限 / 空文件 → 抛清晰中文错误
const expectRejects = async (args, pattern, label) => {
  let message = '';
  try {
    await fileTool.execute(args, { agent: filesAgent });
  } catch (error) {
    message = String((error && error.message) || error);
  }
  assert.match(message, pattern, label + '：' + message);
};
await expectRejects({ path: outsideFile }, /越界/, '工作区外绝对路径');
await expectRejects({ path: outsideRelative }, /越界/, '相对路径逃逸');
await expectRejects({ path: '不存在.md' }, /不存在/, '不存在的文件');
await expectRejects({ path: 'big.bin' }, /30MB/, '超过 30MB');
await expectRejects({ path: '空文件.txt' }, /为空/, '空文件');
await expectRejects({ path: '' }, /不能为空/, '空 path');
// 目录也不是普通文件
fs.mkdirSync(path.join(workDir, '子目录'));
await expectRejects({ path: '子目录' }, /不是普通文件/, '目录');

// 21e. md + mdAsDoc 配置（legacy）：先云文档、失败降级发文件
writeBridgeConfig({ toggles: { mdAsDoc: true } }, deliverRoot);
deliverBridge.reloadConfig();
const docsBefore21e = deliverChannel.docs.length;
const docSent = await fileTool.execute({ path: '对接文档.md', message: '云文档版' }, { agent: filesAgent });
assert.ok(docSent.documentUrl, 'mdAsDoc 开启时返回云文档链接');
assert.equal(deliverChannel.docs.length, docsBefore21e + 1, '调用一次 sendMarkdownDoc');
assert.equal(deliverChannel.docs[deliverChannel.docs.length - 1].title, '对接文档', '标题=文件名去扩展名');
assert.ok(String(deliverChannel.docs[deliverChannel.docs.length - 1].markdown).includes('# 对接说明'), '正文是 md 内容');
const linkRow = deliverChannel.texts[deliverChannel.texts.length - 1];
assert.ok(String(linkRow.text).includes(docSent.documentUrl), '话题里回了云文档链接');
assert.deepEqual(linkRow.opts, { replyToMessageId: 'om_files_root', thread: true }, '链接回复到话题');
const filesBeforeFallback = deliverChannel.files.length;

// 云文档失败 → 降级发 md 文件
deliverChannel.failDoc = true;
const fallback = await fileTool.execute({ path: '对接文档.md' }, { agent: filesAgent });
assert.equal(fallback.documentUrl, undefined, '云文档失败时不返回链接');
assert.equal(deliverChannel.files.length, filesBeforeFallback + 1, '云文档失败降级发文件');
assert.equal(deliverChannel.files[deliverChannel.files.length - 1].name, '对接文档.md');
deliverChannel.failDoc = false;
// 本次 as_doc:false 显式关掉云文档
const noDoc = await fileTool.execute({ path: '对接文档.md', as_doc: false }, { agent: filesAgent });
assert.equal(noDoc.documentUrl, undefined, 'as_doc:false 直接发文件');
writeBridgeConfig({ toggles: { mdAsDoc: null, defaultAsDoc: null } }, deliverRoot);
deliverBridge.reloadConfig();

// 21h. 按群控制云文档：群 A 开 + 文件夹；群 B 关（全局开也不转）
writeBridgeConfig(
  {
    toggles: { defaultAsDoc: true, mdAsDoc: null },
    chats: {
      oc_files: { cwd: workCwd, asDoc: true, docFolder: 'fldA' },
      // 群 B：显式关闭，即使全局 defaultAsDoc=true 也不转云文档
      oc_files_b: { cwd: workCwd, asDoc: false },
    },
  },
  deliverRoot,
);
deliverBridge.reloadConfig();
const settingsBeforeB = deliverChannel.docAttempts.length;
deliverChannel.emitMessage(msg({ messageId: 'om_files_b', chatId: 'oc_files_b', text: '@_user_1 写个文档 B' }));
await wait(300);
const sessionB = sessionIdOfLatestCreate();
const toolB = toolRegistrations.find((row) => row.sessionId === sessionB).definition;
const sentB = await toolB.execute({ path: '对接文档.md' }, { agent: live.get(sessionB) });
assert.equal(sentB.documentUrl, undefined, '群 B asDoc=false：不转云文档');
assert.equal(deliverChannel.docAttempts.length, settingsBeforeB, '群 B 覆盖 false 时不调用 sendMarkdownDoc');

// 群 A：省略 as_doc → 按群配置走云文档，且使用群文件夹 fldA
const sentA = await fileTool.execute({ path: '对接文档.md' }, { agent: filesAgent });
assert.ok(sentA.documentUrl, '群 A 省略 as_doc 时按群配置转云文档');
const docA = deliverChannel.docs[deliverChannel.docs.length - 1];
assert.equal(docA.folderToken, 'fldA', '群 A 云文档使用配置的 folder_token');
assert.equal(sentA.folderFallback, undefined, '文件夹有效时不标记降级');

// 显式 as_doc=true 覆盖群 B 的 false；显式 false 覆盖群 A 的 true
writeBridgeConfig({ chats: { oc_files_b: { cwd: workCwd, asDoc: false, docFolder: 'fldB' } } }, deliverRoot);
deliverBridge.reloadConfig();
const forcedB = await toolB.execute({ path: '对接文档.md', as_doc: true }, { agent: live.get(sessionB) });
assert.ok(forcedB.documentUrl, 'as_doc:true 覆盖群 B 的 false');
assert.equal(deliverChannel.docs[deliverChannel.docs.length - 1].folderToken, 'fldB', '显式 true 仍使用群 B 文件夹');
const forcedAOff = await fileTool.execute({ path: '对接文档.md', as_doc: false }, { agent: filesAgent });
assert.equal(forcedAOff.documentUrl, undefined, 'as_doc:false 覆盖群 A 的 true');

// 非文件夹类错误不触发重试（避免多建一份文档），降级结果带 code/log_id 诊断
deliverChannel.failDoc = true;
const attemptsBeforeOther = deliverChannel.docAttempts.length;
const otherFail = await fileTool.execute({ path: '对接文档.md' }, { agent: filesAgent });
assert.equal(otherFail.documentUrl, undefined, '其它云文档错误仍降级发文件');
assert.equal(deliverChannel.docAttempts.length - attemptsBeforeOther, 1, '非 folder 错误只尝试一次');
assert.match(String(otherFail.docError || ''), /log_id=/, '降级结果带 log_id 方便追查');
deliverChannel.failDoc = false;

// folder 无效 → 重试不带 folder → 成功且 folderFallback=true
deliverChannel.failFolders.add('fldA');
const retried = await fileTool.execute({ path: '对接文档.md' }, { agent: filesAgent });
assert.ok(retried.documentUrl, '文件夹无效时重试根目录成功');
assert.equal(retried.folderFallback, true, '降级时返回 folderFallback:true');
assert.equal(deliverChannel.docAttempts[deliverChannel.docAttempts.length - 2].folderToken, 'fldA', '第一次带 fldA');
assert.equal(deliverChannel.docAttempts[deliverChannel.docAttempts.length - 1].folderToken, '', '重试不带 folder');
// 两次都失败 → 降级发 md 文件（folder 类错误：第一次 + 重试都失败）
const filesBeforeDoubleFail = deliverChannel.files.length;
deliverChannel.failDocFolder = true;
const doubleFail = await fileTool.execute({ path: '对接文档.md' }, { agent: filesAgent });
assert.equal(doubleFail.documentUrl, undefined, '两次都失败时不返回链接');
assert.equal(doubleFail.folderFallback, undefined, '彻底失败时不标记 folderFallback');
assert.equal(deliverChannel.files.length, filesBeforeDoubleFail + 1, '两次都失败降级 sendFile');
deliverChannel.failFolders.clear();
deliverChannel.failDoc = false;
deliverChannel.failDocFolder = false;
writeBridgeConfig({ toggles: { defaultAsDoc: null }, chats: { oc_files: { cwd: workCwd } } }, deliverRoot);
deliverBridge.reloadConfig();

// 21f. 没有进行中的 round 时用记录里的话题根构造 replyOpts
ctx.emit('session/event', { id: filesSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(650);
const afterRoundSent = await fileTool.execute({ path: '对接文档.md' }, { agent: filesAgent });
const afterRoundFile = deliverChannel.files[deliverChannel.files.length - 1];
assert.equal(afterRoundSent.sent, true);
assert.ok(afterRoundFile.id.startsWith('om_file_'));
assert.equal(afterRoundSent.messageId, afterRoundFile.id, '返回的 messageId 就是文件消息 id');
assert.deepEqual(afterRoundFile.opts, { replyToMessageId: 'om_files_root', thread: true }, '轮次结束后按会话话题根回复');

// 21g. sendDeliverables:false → 不注册 feishu_send_file（feishu_send_message 不受该开关影响）
writeBridgeConfig({ toggles: { sendDeliverables: false } }, deliverRoot);
const offSendChannel = makeChannel();
const offSendBridge = createBridge({ channel: offSendChannel, ctx: deliverCtx, root: deliverRoot });
const regsBeforeOff = toolRegistrations.length;
offSendChannel.emitMessage(msg({ messageId: 'om_files_off', chatId: 'oc_files2', text: '@_user_1 不发' }));
await wait(300);
const offRegs = toolRegistrations.slice(regsBeforeOff);
assert.equal(offRegs.filter((row) => row.name === 'feishu_send_file').length, 0, 'sendDeliverables:false 不注册 feishu_send_file');
assert.equal(offRegs.filter((row) => row.name === 'feishu_send_message').length, 1, 'feishu_send_message 始终注册');
offSendBridge.dispose();
writeBridgeConfig({ toggles: { sendDeliverables: null } }, deliverRoot);

// 21h. 按群名发消息：feishu_send_message（缺省发当前群）
const msgToolReg = toolRegistrations.find((row) => row.sessionId === filesSession && row.name === 'feishu_send_message');
assert.ok(msgToolReg, 'feishu_send_message 已注册');
const msgTool = msgToolReg.definition;
assert.equal(msgTool.parameters?.required?.[0], 'text', 'text 是必填参数');
const textsBefore = deliverChannel.texts.length;
// 缺省目标：发到当前对话的群（oc_files），不再反问用户
const defaultSent = await msgTool.execute({ text: '发群里' });
assert.equal(defaultSent.chatId, 'oc_files', '缺省发到当前对话的群');
const msgSent = await msgTool.execute({ chat_name: '消息中台问题群', text: '帮我把状态枚举报错发群里' });
const msgText = deliverChannel.texts[deliverChannel.texts.length - 1];
assert.equal(msgSent.sent, true);
assert.equal(msgSent.chatId, 'oc_msg_team', '按群名解析到 chatId');
assert.equal(msgSent.chatName, '消息中台问题群');
assert.equal(deliverChannel.texts.length, textsBefore + 2, '缺省发当前群 + 指定群各发一条');
assert.equal(msgText.text, '帮我把状态枚举报错发群里', '正文原样发送');
// 唯一包含匹配 / 多个匹配报错列出候选 / 显式 chat_id / 空文本
const fuzzy = await msgTool.execute({ chat_name: 'HR 系统', text: '模糊匹配' });
assert.equal(fuzzy.chatId, 'oc_hr_team', '唯一包含匹配可用');
const expectMsgRejects = async (args, pattern, label) => {
  let message = '';
  try {
    await msgTool.execute(args);
  } catch (error) {
    message = String((error && error.message) || error);
  }
  assert.match(message, pattern, label + '：' + message);
};
await expectMsgRejects({ chat_name: 'QHR 讨论', text: 'x' }, /多个/, '多群匹配要求更具体');
await expectMsgRejects({ chat_name: '不存在的群', text: 'x' }, /没有找到群/, '群不存在');
await expectMsgRejects({ chat_id: 'oc_msg_team', text: '' }, /不能为空/, '空正文');
const byId = await msgTool.execute({ chat_id: 'oc_hr_team', text: '按 id 发' });
assert.equal(byId.chatId, 'oc_hr_team');
// 读不到群列表时给明确提示
deliverChannel.chatsForTool = [];
await expectMsgRejects({ chat_name: '消息中台问题群', text: 'x' }, /拉进目标群/, '无群列表提示');
deliverChannel.chatsForTool = null;

deliverBridge.dispose();
fs.rmSync(deliverRoot, { recursive: true, force: true });
fs.rmSync(workDir, { recursive: true, force: true });
fs.rmSync(outsideDir, { recursive: true, force: true });

// ── 22. 历史经验召回：resolver 注入 → @bot 正文前注入提示块 ─────────
const expRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-exp-'));
fs.writeFileSync(
  path.join(expRoot, 'config.json'),
  JSON.stringify({ appId: 'app', appSecret: 'secret', bridge: { defaultPreset: 'standard', streaming: false } }),
);
const expChannel = makeChannel();
const expBridge = createBridge({ channel: expChannel, ctx, root: expRoot });
/** 取最近一次投进 agent 的文本（experience 注入断言都以它为准）。 */
const lastFollowText = () => String(followups[followups.length - 1]?.input?.content?.[0]?.text || '');

// 22a. 未注入 resolver：不召回、不报错，正文原样
followups.length = 0;
expChannel.emitMessage(msg({ messageId: 'om_exp_none', chatId: 'oc_exp', text: '@_user_1 没有经验也要回答' }));
await wait(200);
assert.equal(followups.length, 1, '未注入 resolver 照常投递');
assert.ok(!lastFollowText().includes('【历史经验'), '未注入 resolver 不注入提示块');
assert.ok(lastFollowText().includes('没有经验也要回答'), '正文原样保留');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// 22b. 注入 resolver：返回 2 条 → 提示块出现在正文前、格式正确
const expCalls = [];
expBridge.setExperienceResolver((input) => {
  expCalls.push(input || {});
  return [
    { id: 'exp_1', title: '请假余额不扣减', module: 'qhr', category: 'bug', root_cause: '审批流回写失败', solution: '重跑余额同步任务' },
    { id: 'exp_2', title: '审批人配错', module: 'qhr', category: 'bug', root_cause: '岗位映射过期', solution: '更新组织岗位映射' },
  ];
});
followups.length = 0;
expChannel.emitMessage(msg({ messageId: 'om_exp_hit', chatId: 'oc_exp2', text: '@_user_1 请假余额又没有扣' }));
await wait(200);
const hitText = lastFollowText();
assert.equal(expCalls.length, 1, '每轮只调用一次 resolver');
assert.equal(expCalls[0].limit, 3, '默认召回上限 3');
assert.equal(expCalls[0].text, '请假余额又没有扣', 'resolver 收到清洗后的提问正文');
assert.ok(hitText.startsWith('【历史经验（仅供参考，可能过时；与当前证据冲突时以当前证据为准）】'), '提示块在正文前');
assert.ok(hitText.includes('1) [qhr/bug] 请假余额不扣减 → 根因：审批流回写失败；解法：重跑余额同步任务'), '条目格式：序号 [模块/分类] 标题 → 根因；解法');
assert.ok(hitText.includes('2) [qhr/bug] 审批人配错'), '第二条也注入');
assert.ok(hitText.indexOf('请假余额又没有扣') > hitText.indexOf('【历史经验'), '提问正文在提示块之后');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);
// 清掉 resolver：下一轮不再注入（null 清除，与 setPresetResolver 一致）
expBridge.setExperienceResolver(null);
followups.length = 0;
expChannel.emitMessage(msg({ messageId: 'om_exp_cleared', chatId: 'oc_exp3', text: '@_user_1 清除后还有经验吗' }));
await wait(200);
assert.ok(!lastFollowText().includes('【历史经验'), 'setExperienceResolver(null) 后不再注入');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);

// 22c. resolver 抛错 / 超时 → 不注入、不阻断本轮
expBridge.setExperienceResolver(() => {
  throw new Error('experience db down');
});
followups.length = 0;
expChannel.emitMessage(msg({ messageId: 'om_exp_throw', chatId: 'oc_exp4', text: '@_user_1 抛错也要回答' }));
await wait(250);
assert.ok(!lastFollowText().includes('【历史经验'), 'resolver 抛错不注入');
assert.ok(lastFollowText().includes('抛错也要回答'), '抛错时正文仍在（不阻断）');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);
// 同步 resolver 若意外返回 Promise（慢查询），500ms 超时后放行；这里用 800ms 的假慢查询
expBridge.setExperienceResolver(
  () => new Promise((resolve) => setTimeout(() => resolve([
    { title: '迟到的经验', module: 'qhr', category: 'bug', solution: '不该出现' },
  ]), 800)),
);
followups.length = 0;
const slowStarted = Date.now();
expChannel.emitMessage(msg({ messageId: 'om_exp_slow', chatId: 'oc_exp5', text: '@_user_1 慢 resolver' }));
await wait(700);
assert.ok(Date.now() - slowStarted < 2000, '慢 resolver 不拖垮本轮');
assert.ok(!lastFollowText().includes('迟到的经验'), '超时后不注入迟到的经验');
assert.ok(lastFollowText().includes('慢 resolver'), '超时后正文仍在');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(700); // 让迟到的 Promise 落定，避免残留计时器干扰后续断言

// 22d. experience:false → 不调用 resolver
writeBridgeConfig({ toggles: { experience: false } }, expRoot);
expBridge.reloadConfig();
let offCalls = 0;
expBridge.setExperienceResolver(() => {
  offCalls += 1;
  return [{ title: '关掉的', module: 'qhr', category: 'bug', solution: '不该出现' }];
});
followups.length = 0;
expChannel.emitMessage(msg({ messageId: 'om_exp_off', chatId: 'oc_exp6', text: '@_user_1 关掉经验召回' }));
await wait(200);
assert.equal(offCalls, 0, 'experience:false 不调用 resolver');
assert.ok(!lastFollowText().includes('【历史经验'), 'experience:false 不注入');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);
writeBridgeConfig({ toggles: { experience: null } }, expRoot);
expBridge.reloadConfig();

// 22e. 超长 solution 被截断且总量受控（formatExperienceBlock 纯函数断言）
const longSolution = '长'.repeat(1000);
const block = formatExperienceBlock([
  { title: '标题'.repeat(40), module: 'qhr', category: 'bug', root_cause: '根因'.repeat(100), solution: longSolution },
  { title: '第二条', module: 'qhr', category: 'bug', solution: '第二条解法' },
  { title: '第三条', module: 'qhr', category: 'bug', solution: '第三条解法' },
  { title: '第四条', module: 'qhr', category: 'bug', solution: '第四条解法' },
]);
const blockLines = block.split('\n');
assert.equal(blockLines[0], '【历史经验（仅供参考，可能过时；与当前证据冲突时以当前证据为准）】');
assert.ok(blockLines.length >= 2 && blockLines.length <= 5, '条数受正文和上限约束（不会无限追加）');
assert.ok(!block.includes(longSolution), '超长 solution 被截断');
assert.ok(blockLines.slice(1).every((line) => line.length < 400), '每条都压在一行内且长度受控');
assert.ok(block.length <= 900, '整块不超过字符预算（≈600 token）：' + block.length);
// 空输入 → 空串（调用方据此不注入）
assert.equal(formatExperienceBlock([]), '');
assert.equal(formatExperienceBlock(null), '');

// 22f. 空正文（纯附件消息）不触发召回
let emptyCalls = 0;
expBridge.setExperienceResolver(() => {
  emptyCalls += 1;
  return [];
});
expChannel.emitMessage(msg({ messageId: 'om_exp_media', chatId: 'oc_exp7', text: '[图片]', msgType: 'image', media: [] }));
await wait(200);
assert.equal(emptyCalls, 0, '没有提问正文时不召回经验');

// 22g. resolver 契约补全：chatId / chatName 传下去；配置 experienceModule 时以显式模块覆盖
expBridge.rememberChatName('oc_exp8', 'QHR问题群');
writeBridgeConfig({ chats: { oc_exp8: { experienceModule: 'qhr' } } }, expRoot);
expBridge.reloadConfig();
const mappedCalls = [];
expBridge.setExperienceResolver((input) => {
  mappedCalls.push(input || {});
  return [];
});
followups.length = 0;
expChannel.emitMessage(msg({ messageId: 'om_exp_mod', chatId: 'oc_exp8', text: '@_user_1 请假余额没扣' }));
await wait(200);
assert.equal(mappedCalls.length, 1, '按群覆盖配置后仍只召回一次');
assert.equal(mappedCalls[0].chatId, 'oc_exp8', 'resolver 收到 chatId');
assert.equal(mappedCalls[0].chatName, 'QHR问题群', 'resolver 收到 chatName（登记过的群名）');
assert.equal(mappedCalls[0].module, 'qhr', 'chats[key].experienceModule 覆盖模块');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(600);
// 未配置 experienceModule 的群：module 传空串（交工作台 moduleOfChat 解析）
const plainCalls = [];
expBridge.setExperienceResolver((input) => {
  plainCalls.push(input || {});
  return [];
});
followups.length = 0;
expChannel.emitMessage(msg({ messageId: 'om_exp_nomod', chatId: 'oc_exp9', text: '@_user_1 没配模块' }));
await wait(200);
assert.equal(plainCalls[0].chatId, 'oc_exp9');
assert.equal(plainCalls[0].chatName, '', '没登记群名时 chatName 是空串');
assert.equal(plainCalls[0].module, '', '未配置覆盖时 module 为空串');
ctx.emit('session/event', { id: sessionIdOfLatestCreate() }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(600);
writeBridgeConfig({ chats: { oc_exp8: null } }, expRoot);
expBridge.reloadConfig();

// 22h. 经验沉淀：定稿后 recorder 收到完整参数，同一轮只回调一次
const recordCalls = [];
expBridge.setExperienceResolver(null); // 沉淀断言只看 recorder，关掉召回噪声
expBridge.setExperienceRecorder((input) => {
  recordCalls.push(input || {});
});
const longAnswer = '这是本轮沉淀用的回答正文。'.repeat(10); // > 80 字
followups.length = 0;
expChannel.emitMessage(msg({ messageId: 'om_rec_hit', chatId: 'oc_rec1', text: '@_user_1 帮我看下审批流为什么没回写' }));
await wait(200);
const recSession = sessionIdOfLatestCreate();
ctx.emit('session/event', { id: recSession }, {
  type: 'assistant/message',
  data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: longAnswer }] } },
});
ctx.emit('session/event', { id: recSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(600);
assert.equal(recordCalls.length, 1, '定稿后回调一次 recorder');
assert.equal(recordCalls[0].chatId, 'oc_rec1', 'recorder 收到 chatId');
assert.equal(recordCalls[0].sessionId, recSession, 'recorder 收到 sessionId');
assert.ok(recordCalls[0].sessionKey.includes('oc_rec1'), 'recorder 收到 sessionKey');
assert.equal(recordCalls[0].question, '帮我看下审批流为什么没回写', 'question 是清洗后的提问正文');
assert.ok(recordCalls[0].answer.includes('这是本轮沉淀用的回答正文'), 'answer 是定稿正文');
assert.ok(recordCalls[0].answer.length > 80, 'answer 超阈值');
assert.equal(typeof recordCalls[0].chatName, 'string', 'chatName 字段存在（拿不到就是空串）');
assert.equal(typeof recordCalls[0].module, 'string', 'module 字段存在（未配就是空串）');
// 同一轮再发一次 turn/end（重复到达）：仍只记一次
ctx.emit('session/event', { id: recSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(550);
assert.equal(recordCalls.length, 1, '同轮重复定稿不重复沉淀');

// 22i. 短回答（< 80 字）不沉淀
followups.length = 0;
expChannel.emitMessage(msg({ messageId: 'om_rec_short', chatId: 'oc_rec2', text: '@_user_1 随便问一句' }));
await wait(200);
const shortSession = sessionIdOfLatestCreate();
ctx.emit('session/event', { id: shortSession }, {
  type: 'assistant/message',
  data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: '好的，收到。' }] } },
});
ctx.emit('session/event', { id: shortSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(600);
assert.equal(recordCalls.length, 1, '短回答不沉淀');

// 22j. recorder 抛错/返回 rejected Promise：不阻断本轮（卡片照常定稿）
let throwingCalls = 0;
expBridge.setExperienceRecorder(() => {
  throwingCalls += 1;
  throw new Error('experience store down');
});
followups.length = 0;
expChannel.emitMessage(msg({ messageId: 'om_rec_throw', chatId: 'oc_rec3', text: '@_user_1 沉淀抛错也别断' }));
await wait(200);
const throwSession = sessionIdOfLatestCreate();
ctx.emit('session/event', { id: throwSession }, {
  type: 'assistant/message',
  data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: longAnswer }] } },
});
ctx.emit('session/event', { id: throwSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(600);
assert.equal(throwingCalls, 1, 'recorder 确实被调用（抛错前）');
const roundCard = [...expChannel.updates].reverse().find((row) => String(row.text || '').includes('这是本轮沉淀用的回答正文'));

assert.ok(roundCard && roundCard.text.includes('这是本轮沉淀用的回答正文'), 'recorder 抛错时定稿照常');

// 22k. experienceRecord:false → 不回调 recorder
writeBridgeConfig({ toggles: { experienceRecord: false } }, expRoot);
expBridge.reloadConfig();
const offRecordCalls = [];
expBridge.setExperienceRecorder((input) => {
  offRecordCalls.push(input || {});
});
followups.length = 0;
expChannel.emitMessage(msg({ messageId: 'om_rec_off', chatId: 'oc_rec4', text: '@_user_1 关掉沉淀' }));
await wait(200);
const recordOffSession = sessionIdOfLatestCreate();
ctx.emit('session/event', { id: recordOffSession }, {
  type: 'assistant/message',
  data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: longAnswer }] } },
});
ctx.emit('session/event', { id: recordOffSession }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
await wait(600);
assert.equal(offRecordCalls.length, 0, 'experienceRecord:false 不回调 recorder');
writeBridgeConfig({ toggles: { experienceRecord: null } }, expRoot);
expBridge.reloadConfig();

expBridge.dispose();
fs.rmSync(expRoot, { recursive: true, force: true });

// 清理临时目录
try {
  fs.rmSync(root, { recursive: true, force: true });
} catch {
  /* ignore */
}

console.log('bridge smoke: all assertions passed');

