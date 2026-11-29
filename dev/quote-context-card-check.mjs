/**
 * 一次性校验（不连飞书、不碰真实 ~/.dsh、不重启 DSH）：
 * 1) 引用判定：话题续聊（parentId == 话题根）不拉引用；普通回复拉引用；空引用静默跳过。
 * 2) 飞书把 png 识别成 file 消息 → 按 content-type / 文件头走图片通道；真文件仍走 file 块。
 * 3) 群聊上下文：新话题注入一次、续聊不注入、显式指令强制 20 条、拉取失败静默。
 * 4) 交互卡片：问答/权限点击后走 updateCardRobust 并置灰；更新失败不影响回答。
 * 5) updateCardRobust：patch 失败 → idConvert + card.update（1.0 → 2.0 包装）。
 *
 * 跑法：node dev/quote-context-card-check.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 临时 HOME：任何 dataRoot() 调用都落在这里（bridge 显式传 root，双保险）。
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-home-'));
process.env.USERPROFILE = process.env.HOME;

import { createBridge } from '../lib/bridge.js';
import { updateCardRobust } from '../lib/channel.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-qcc-'));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
fs.writeFileSync(
  path.join(root, 'config.json'),
  JSON.stringify({
    appId: 'a',
    appSecret: 'b',
    bridge: { defaultPreset: 'standard', streaming: false, defaultProvider: 'p', defaultModel: 'm' },
  }),
);

// ── 假宿主 ───────────────────────────────────────────────────────
const followups = [];
const live = new Map();
function makeAgent(id) {
  const agent = {
    session: { id },
    handlers: [],
    on(name, fn, options) {
      if (name !== 'user-questions/request') return () => {};
      const entry = { fn, options: options || {} };
      if (entry.options.prepend) agent.handlers.unshift(entry);
      else agent.handlers.push(entry);
      return () => {
        const index = agent.handlers.indexOf(entry);
        if (index >= 0) agent.handlers.splice(index, 1);
      };
    },
    followup(input) {
      followups.push({ id, input });
    },
    cancel() {},
  };
  return agent;
}
const attachments = {
  images: [],
  saveImageCalls: [],
  files: [],
  async saveImages(rows) {
    this.images.push(rows);
    return rows.map((row, index) => ({ attachmentId: 'i' + index, mediaType: row.mediaType, bytes: row.data.length }));
  },
  async saveImage(row) {
    this.saveImageCalls.push(row);
    return { attachmentId: 'i_single', mediaType: row.mediaType, bytes: row.data.length };
  },
  async saveFile(row) {
    this.files.push(row);
    return { attachmentId: 'f', name: row.name, bytes: row.data.length };
  },
};
// ctx.on 监听器（bridge 用全局订阅：approval/request 等）——保存下来供 waterfall 调用。
const listeners = new Map();
function waterfall(name, ...rest) {
  const args = [...rest];
  const terminal = typeof args[args.length - 1] === 'function' ? args.pop() : () => 'unavailable';
  const list = [...(listeners.get(name) || [])];
  const step = (index) => (index >= list.length ? terminal() : list[index](...args, () => step(index + 1)));
  return step(0);
}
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
  // 模拟宿主全局事件分发（bridge 通过 ctx.on 订阅 session/event、approval/request 等）。
  emit(name, ...args) {
    for (const fn of [...(listeners.get(name) || [])]) fn(...args);
  },
  get(name) {
    return name === 'attachments' ? attachments : undefined;
  },
  agents: {
    async create({ sessionId, setup }) {
      const agent = makeAgent(sessionId);
      if (setup) await setup({ agent, on: agent.on });
      live.set(sessionId, agent);
      return { agent, dispose: async () => live.delete(sessionId) };
    },
    get(id) {
      return live.get(id) || null;
    },
  },
  agentPresets: { async mount() {} },
};

// ── 假通道 ───────────────────────────────────────────────────────
const channel = {
  messages: [],
  cards: [],
  updates: [],
  texts: [],
  robust: [], // updateCardRobust 记录
  downloads: [],
  getCalls: [],
  listCalls: [],
  messageSubs: new Set(),
  cardSubs: new Set(),
  counter: 0,
  failRobust: false,
  media: {
    pngAsFile: { buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]), contentType: '' },
    realFile: { buffer: Buffer.from('pdf-bytes'), contentType: 'application/pdf' },
    quotedImg: { buffer: Buffer.from([1, 2]), contentType: 'image/png' },
  },
  quoted: {
    om_with_img: {
      messageId: 'om_with_img',
      msgType: 'image',
      text: '[图片]',
      media: [{ kind: 'image', key: 'quotedImg', name: '', messageId: 'om_with_img' }],
    },
    om_text_only: { messageId: 'om_text_only', msgType: 'text', text: '被引用的文本', media: [] },
    om_empty: { messageId: 'om_empty', msgType: 'text', text: '', media: [] },
  },
  contextRows: [],
  async sendText(chatId, text, opts = {}) {
    const id = 't' + ++this.counter;
    this.texts.push({ id, chatId, text, opts });
    this.messages.push({ id, chatId, text, opts });
    return id;
  },
  async sendCard(chatId, card, opts = {}) {
    const id = 'c' + ++this.counter;
    this.cards.push({ id, chatId, card, opts });
    this.messages.push({ id, chatId, card, opts });
    return id;
  },
  async updateCard(messageId, card) {
    if (this.failRobust) throw new Error('patch failed');
    this.updates.push({ messageId, card });
    return messageId;
  },
  async updateCardRobust(messageId, card, opts = {}) {
    this.robust.push({ messageId, card, opts });
    if (this.failRobust) throw new Error('patch + cardkit failed');
    this.updates.push({ messageId, card, robust: true });
    return 'patch';
  },
  async downloadResource(messageId, fileKey, type) {
    this.downloads.push({ messageId, fileKey, type });
    const row = this.media[fileKey];
    if (!row) throw new Error('download failed');
    return { buffer: row.buffer, contentType: row.contentType };
  },
  async getMessage(id) {
    this.getCalls.push(id);
    const row = this.quoted[id];
    if (!row) throw new Error('message not found');
    return row;
  },
  listMessages(chatId, { limit = 10 } = {}) {
    this.listCalls.push({ chatId, limit });
    return Promise.resolve(this.contextRows.slice(-limit).reverse());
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
  emit(message) {
    for (const fn of [...this.messageSubs]) fn(message);
  },
  emitCard(action) {
    for (const fn of [...this.cardSubs]) fn(action);
  },
};

const bridge = createBridge({ channel, ctx, root, questionTimeoutMs: 600 });
const base = (overrides) => ({
  messageId: '',
  chatId: 'oc_x',
  chatType: 'group',
  sender: { sender_type: 'user', open_id: 'ou_u' },
  text: '',
  msgType: 'text',
  mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
  parentId: '',
  rootId: '',
  threadId: '',
  time: Date.now(),
  ...overrides,
});
const lastFollow = () => followups[followups.length - 1];
const endTurn = async (delay = 550) => {
  const sessionId = [...live.keys()].pop();
  ctx.emit('session/event', { id: sessionId }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await wait(delay);
};

// ── 1) 引用判定分支 ──────────────────────────────────────────────
// 1a. 新话题根（om_root）：parentId 指向别处 → quote，拉引用（带图）
channel.emit(base({ messageId: 'om_root', text: '@_user_1 看图', parentId: 'om_with_img', media: [] }));
await wait(200);
assert.ok(channel.getCalls.includes('om_with_img'), '（parentId ≠ 话题根）按引用拉取');
assert.deepEqual(lastFollow().input.content.map((b) => b.type), ['text', 'image'], '被引用图片入会话');
assert.ok(String(lastFollow().input.content[0].text).includes('看图'));
await endTurn();

// 1b. 同话题续聊：parentId == 话题根 → topic-continuation，不拉引用
const getBefore = channel.getCalls.length;
channel.emit(
  base({ messageId: 'om_reply', chatId: 'oc_x', threadId: 'om_root', parentId: 'om_root', text: '继续', mentions: [] }),
);
await wait(200);
assert.equal(channel.getCalls.length, getBefore, 'parentId == 话题根：不拉引用');
assert.deepEqual(lastFollow().input.content.map((b) => b.type), ['text'], '续聊只有文本块');
await endTurn();

// 1c. 空引用（无 media 无正文）：静默跳过
channel.emit(
  base({
    messageId: 'om_empty_reply',
    chatId: 'oc_x',
    threadId: 'om_root',
    parentId: 'om_empty',
    text: '引用了空消息',
    mentions: [],
  }),
);
await wait(200);
assert.ok(channel.getCalls.includes('om_empty'), '空引用被拉取过');
assert.ok(!String(lastFollow().input.content[0].text).includes('引用：'), '空引用不写「引用：」');
await endTurn();

// 1d. 引用纯文本：正文进「引用：」行
channel.emit(
  base({ messageId: 'om_text_reply', chatId: 'oc_x', threadId: 'om_root', parentId: 'om_text_only', text: '看看这个', mentions: [] }),
);
await wait(200);
assert.ok(String(lastFollow().input.content[0].text).includes('引用：被引用的文本'));
await endTurn();

// ── 2) file 类型 png 走图片通道 ─────────────────────────────────
channel.emit(
  base({
    messageId: 'om_png_file',
    chatId: 'oc_media',
    text: '@_user_1 [文件]',
    msgType: 'file',
    content: { file_key: 'pngAsFile', file_name: '小图.png' },
    media: [{ kind: 'file', key: 'pngAsFile', name: '小图.png', messageId: 'om_png_file' }],
  }),
);
await wait(200);
assert.deepEqual(lastFollow().input.content.map((b) => b.type), ['image'], 'file 消息里的 png 变成图片块');
assert.equal(lastFollow().input.content[0].attachment.mediaType, 'image/png');
assert.equal(attachments.files.filter((f) => f.name === '小图.png').length, 0, '未走文件块');
await endTurn();

// 2b. 真文件（pdf）仍走 file 块
channel.emit(
  base({
    messageId: 'om_pdf_file',
    chatId: 'oc_media',
    threadId: 'om_png_file',
    text: '[文件]',
    msgType: 'file',
    mentions: [],
    content: { file_key: 'realFile', file_name: '报告.pdf' },
    media: [{ kind: 'file', key: 'realFile', name: '报告.pdf', messageId: 'om_pdf_file' }],
  }),
);
await wait(200);
assert.deepEqual(lastFollow().input.content.map((b) => b.type), ['file'], '非图片文件仍走 file 块');
assert.equal(lastFollow().input.content[0].attachment.name, '报告.pdf');
await endTurn();

// ── 3) 群聊上下文 ────────────────────────────────────────────────
const now = Date.now();
channel.contextRows = [
  { messageId: 'om_ctx_old', msgType: 'text', text: '两小时前', senderName: '甲', time: now - 2 * 60 * 60 * 1000 },
  { messageId: 'om_ctx_a', msgType: 'text', text: '刚发的文件', senderName: '乙', time: now - 20 * 60 * 1000 },
  { messageId: 'om_ctx_b', msgType: 'post', text: '第三段有问题', senderName: '丙', time: now - 10 * 60 * 1000 },
  { messageId: 'om_ctx_card', msgType: 'interactive', text: '[卡片]', senderName: 'bot', time: now - 5 * 60 * 1000 },
];
// 3a. 新话题首条注入一次（60 分钟内、跳过卡片）
const listBefore = channel.listCalls.length;
channel.emit(base({ messageId: 'om_ctx_root', chatId: 'oc_ctx', text: '@_user_1 分析一下这个文件', time: now }));
await wait(250);
assert.equal(channel.listCalls.length, listBefore + 1, '新话题拉一次上下文');
const ctxText = String(lastFollow().input.content[0].text);
assert.ok(ctxText.startsWith('【群聊上下文'), '上下文在正文前');
assert.ok(ctxText.includes('乙：刚发的文件') && ctxText.includes('丙：第三段有问题'), '格式「时间 发送人：内容」');
assert.ok(!ctxText.includes('两小时前'), '60 分钟外的消息不注入');
assert.ok(!ctxText.includes('[卡片]'), '卡片消息被剔除');
assert.ok(ctxText.endsWith('分析一下这个文件'), '原提问保留');
assert.equal(channel.listCalls[channel.listCalls.length - 1].limit, 15, '自动模式请求 10+5 条');
await endTurn();

// 3b. 续聊不重复
const listAfterFirst = channel.listCalls.length;
channel.emit(
  base({ messageId: 'om_ctx_cont', chatId: 'oc_ctx', threadId: 'om_ctx_root', text: '继续', mentions: [], time: now }),
);
await wait(250);
assert.equal(channel.listCalls.length, listAfterFirst, '续聊不再拉上下文');
assert.ok(!String(lastFollow().input.content[0].text).includes('【群聊上下文'));
await endTurn();

// 3c. 显式指令强制 20 条（不受时间窗限制）
channel.emit(
  base({ messageId: 'om_ctx_force', chatId: 'oc_ctx', threadId: 'om_ctx_root', text: '读取群消息上下文', mentions: [], time: now }),
);
await wait(250);
assert.equal(channel.listCalls.length, listAfterFirst + 1, '显式指令强制拉取');
assert.equal(channel.listCalls[channel.listCalls.length - 1].limit, 25, '强制模式请求 20+5 条');
const forceText = String(lastFollow().input.content[0].text);
assert.ok(forceText.includes('两小时前'), '显式指令不受 60 分钟窗口限制');
await endTurn();

// 3d. 拉取失败静默
channel.listMessages = () => Promise.reject(new Error('list down'));
channel.emit(base({ messageId: 'om_ctx_fail', chatId: 'oc_ctx2', text: '@_user_1 还是要答', time: now }));
await wait(250);
assert.equal(String(lastFollow().input.content[0].text), '还是要答', '上下文失败只保留正文');
await endTurn();

// ── 4) 交互卡片：点击后有反馈 ───────────────────────────────────
// 4a. 问答卡片：点击 → updateCardRobust 先「处理中」再「已完成」
channel.emit(base({ messageId: 'om_q_root', chatId: 'oc_q', text: '@_user_1 问我' }));
await wait(250);
const questionSession = [...live.keys()].pop();
const agent = live.get(questionSession);
assert.ok(agent.handlers.length >= 1, '问答 handler 已注册');
const ask = (request) => agent.handlers[0].fn(request, () => Promise.reject(new Error('next')));
const robustBefore = channel.robust.length;
const pendingAnswer = ask({
  questions: [{ id: 'k1', question: '选哪个', options: [{ label: '甲' }, { label: '乙' }] }],
  agent: { session: { id: questionSession } },
  signal: new AbortController().signal,
});
await wait(100);
const qCard = channel.cards.filter((row) => row.card?.header?.title?.content === '需要你确认').pop();
assert.ok(qCard, '问答卡片已发出');
assert.equal(qCard.card.config.update_multi, true, '问答卡片带 update_multi');
const qButton = qCard.card.elements
  .flatMap((row) => (row.tag === 'action' ? row.actions : []))
  .find((row) => row.value.label === '甲');
channel.emitCard({ value: qButton.value, chatId: 'oc_q', messageId: qCard.id });
const answered = await pendingAnswer;
assert.deepEqual(answered.answers, [{ id: 'k1', selected: ['甲'] }]);
await wait(100);
const qRobust = channel.robust.slice(robustBefore).filter((row) => row.messageId === qCard.id);
assert.ok(qRobust.length >= 1, '问答卡片点击走 updateCardRobust');
assert.ok(qRobust.some((row) => JSON.stringify(row.card).includes('处理中')), '立刻显示处理中');
const qDone = qRobust[qRobust.length - 1];
assert.ok(JSON.stringify(qDone.card).includes('已完成'), '定稿显示已完成');
assert.equal(qDone.card.header.template, 'green');
const qDoneButtons = qDone.card.elements.flatMap((row) => (row.tag === 'action' ? row.actions : []));
assert.equal(qDoneButtons.length, 0, '已完成卡片没有按钮');
await endTurn();

// 4b. 权限卡片：点击 → updateCardRobust + 按钮置灰
channel.emit(base({ messageId: 'om_ap_root', chatId: 'oc_ap', text: '@_user_1 要许可' }));
await wait(250);
const apSession = [...live.keys()].pop();
const apDecision = waterfall('approval/request', {
  agent: { session: { id: apSession } },
  toolName: 'bash',
  reason: '执行命令',
  signal: new AbortController().signal,
});
await wait(150);
const apCard = channel.cards.filter((row) => row.card?.header?.title?.content === '需要授权：bash').pop();
assert.ok(apCard, '权限卡片已发出');
assert.ok(apCard.card.config.update_multi, '权限卡片带 update_multi');
const apAllow = apCard.card.elements[1].actions[0].value;
channel.emitCard({ value: apAllow, chatId: 'oc_ap', messageId: apCard.id });
assert.equal(await apDecision, 'allowed-once');
await wait(100);
const apRobust = [...channel.robust].reverse().find((row) => row.messageId === apCard.id);
assert.ok(apRobust, '权限卡片点击走 updateCardRobust');
assert.ok(JSON.stringify(apRobust.card).includes('已允许'), '权限卡片更新为已允许');
assert.equal(apRobust.card.header.template, 'green');
assert.ok(apRobust.card.elements[1].actions.every((row) => row.disabled === true), '按钮全部 disabled');
await endTurn();

// 4c. updateCardRobust 两条路都失败 → bridge 只记 warn，不影响回答
channel.failRobust = true;
channel.emit(base({ messageId: 'om_q_fail', chatId: 'oc_qf', text: '@_user_1 再问' }));
await wait(250);
const failSession = [...live.keys()].pop();
const failAgent = live.get(failSession);
const failAsk = (request) => failAgent.handlers[0].fn(request, () => Promise.reject(new Error('next')));
const failPromise = failAsk({
  questions: [{ id: 'f1', question: '会失败', options: [{ label: 'X' }] }],
  agent: { session: { id: failSession } },
  signal: new AbortController().signal,
});
await wait(100);
const failCard = channel.cards.filter((row) => row.card?.header?.title?.content === '需要你确认').pop();
const failButton = failCard.card.elements
  .flatMap((row) => (row.tag === 'action' ? row.actions : []))
  .find((row) => row.value.label === 'X');
channel.emitCard({ value: failButton.value, chatId: 'oc_qf', messageId: failCard.id });
const failAnswer = await failPromise;
assert.deepEqual(failAnswer.answers, [{ id: 'f1', selected: ['X'] }], '卡片更新失败不影响回答');
channel.failRobust = false;
await endTurn();

// ── 5) updateCardRobust：patch 失败 → idConvert + card.update ────
function fakeClient({ patchFails = true, updateFails = false } = {}) {
  const calls = { patch: [], convert: [], update: [] };
  return {
    calls,
    async request(payload) {
      calls.patch.push(payload);
      if (patchFails) throw new Error('patch rejected');
      return { code: 0 };
    },
    cardkit: {
      v1: {
        card: {
          async idConvert(payload) {
            calls.convert.push(payload);
            return { code: 0, data: { card_id: 'card_x' } };
          },
          async update(payload) {
            calls.update.push(payload);
            if (updateFails) throw new Error('card update rejected');
            return { code: 0, data: {} };
          },
        },
      },
    },
  };
}
const cardJson = {
  config: { wide_screen_mode: true, update_multi: true },
  elements: [{ tag: 'div', text: { tag: 'lark_md', content: 'x' } }],
};
{
  const client = fakeClient({ patchFails: true });
  assert.equal(await updateCardRobust('om_rb1', cardJson, { client }), 'cardkit', 'patch 失败降级 cardkit');
  assert.deepEqual(client.calls.convert[0], { data: { message_id: 'om_rb1' } });
  const spec = JSON.parse(client.calls.update[0].data.card.data);
  assert.equal(spec.schema, '2.0', '1.0 → 2.0 包装');
  assert.deepEqual(spec.body.elements, [{ tag: 'markdown', content: 'x' }], 'div → markdown 元素');
  assert.equal(spec.config.update_multi, true);
}
{
  const client = fakeClient({ patchFails: true, updateFails: true });
  await assert.rejects(() => updateCardRobust('om_rb2', cardJson, { client }), /patch \+ cardkit 均失败/);
}
console.log('ok: updateCardRobust fallback');

bridge.dispose();
try {
  fs.rmSync(root, { recursive: true, force: true });
} catch {
  /* ignore */
}
console.log('quote/context/card check: all assertions passed');
