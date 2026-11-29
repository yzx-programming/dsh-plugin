/**
 * 一次性校验（不连飞书、不碰真实 ~/.dsh、不重启 DSH）：
 * - channel.normalizeMessage 的 media/content 拍平（image / file / post）；
 * - bridge 附件 content 组装 + 引用消息附件 + 下载失败降级；
 * - 直接调用问答 waterfall handler，断言 answers 形状（按钮 / 超时）。
 *
 * 跑法：node dev/attachment-question-check.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBridge } from '../lib/bridge.js';
import { normalizeMessage, collectMedia, updateCardRobust } from '../lib/channel.js';

// 临时 HOME：任何 dataRoot() 调用都落在这里（bridge 显式传 root，双保险）。
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-home-'));
process.env.USERPROFILE = process.env.HOME;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-root-'));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 1) normalizeMessage：image / file / post ─────────────────────
const img = normalizeMessage({
  sender: { sender_id: { open_id: 'ou_u' }, sender_type: 'user' },
  message: {
    message_id: 'm1',
    chat_id: 'oc_1',
    chat_type: 'group',
    message_type: 'image',
    content: JSON.stringify({ image_key: 'k1' }),
  },
});
assert.deepEqual(img.media, [{ kind: 'image', key: 'k1', name: '', messageId: 'm1' }]);
assert.equal(img.content.image_key, 'k1');
const file = normalizeMessage({
  message: {
    message_id: 'm2',
    chat_id: 'oc_1',
    message_type: 'file',
    content: JSON.stringify({ file_key: 'f1', file_name: 'a.pdf' }),
  },
});
assert.deepEqual(file.media, [{ kind: 'file', key: 'f1', name: 'a.pdf', messageId: 'm2' }]);
const post = normalizeMessage({
  message: {
    message_id: 'm3',
    chat_id: 'oc_1',
    message_type: 'post',
    content: JSON.stringify({
      title: '标题',
      content: [
        [{ tag: 'text', text: '看图' }, { tag: 'img', image_key: 'pk' }],
        [{ tag: 'file', file_key: 'pf', file_name: 'b.txt' }],
      ],
    }),
  },
});
assert.equal(post.text, '标题\n看图');
assert.deepEqual(post.media.map((row) => row.kind + ':' + row.key), ['image:pk', 'file:pf']);
assert.deepEqual(
  collectMedia('post', { zh_cn: { content: [[{ tag: 'img', image_key: 'z' }]] } }, 'm4'),
  [{ kind: 'image', key: 'z', name: '', messageId: 'm4' }],
  '语言包形式也认',
);
// parent_id/root_id/thread_id 既可能拍在 message 里，也可能在同一事件上层。
const relationA = normalizeMessage({
  message: {
    message_id: 'm5',
    chat_id: 'oc_1',
    message_type: 'text',
    content: JSON.stringify({ text: 'hi' }),
    parent_id: 'pa',
    root_id: 'ro',
    thread_id: 'th',
  },
});
assert.equal(relationA.parentId, 'pa');
assert.equal(relationA.rootId, 'ro');
assert.equal(relationA.threadId, 'th');
const relationB = normalizeMessage({
  parent_id: 'pa2',
  root_id: 'ro2',
  thread_id: 'th2',
  message: { message_id: 'm6', chat_id: 'oc_1', message_type: 'text', content: JSON.stringify({ text: 'hi' }) },
});
assert.equal(relationB.parentId, 'pa2', '事件上层的 parent_id 也认');
assert.equal(relationB.rootId, 'ro2');
assert.equal(relationB.threadId, 'th2');
// content 是对象（而不是 JSON 字符串）时也能解析出 media。
const objectContent = normalizeMessage({
  message: { message_id: 'm7', chat_id: 'oc_1', message_type: 'image', content: { image_key: 'ok' } },
});
assert.deepEqual(objectContent.media, [{ kind: 'image', key: 'ok', name: '', messageId: 'm7' }], 'content 直接是对象也认');
console.log('ok: normalizeMessage / collectMedia');

// ── 2) 假宿主 ───────────────────────────────────────────────────
const followups = [];
const live = new Map();
function makeAgent(id) {
  const agent = {
    session: { id },
    handlers: [],
    on(name, fn, options) {
      const entry = { fn, options: options || {} };
      if (entry.options.prepend) agent.handlers.unshift(entry);
      else agent.handlers.push(entry);
      return () => {};
    },
    followup(input) {
      followups.push({ id, input });
    },
    cancel() {},
  };
  return agent;
}
// 附件服务：默认全成功；failBatch 时 saveImages 抛错（验证逐张兜底）。
const attachments = { images: [], saveImageCalls: [], files: [], failBatch: false, failFile: false };
attachments.saveImages = async (rows) => {
  attachments.images.push(rows);
  if (attachments.failBatch) throw new Error('image admission failed');
  return rows.map((row, index) => ({
    attachmentId: 'i' + index,
    mediaType: row.mediaType,
    bytes: row.data.length,
    width: 1,
    height: 1,
  }));
};
attachments.saveImage = async (row) => {
  attachments.saveImageCalls.push(row);
  return { attachmentId: 'i_single', mediaType: row.mediaType, bytes: row.data.length, width: 1, height: 1 };
};
attachments.saveFile = async (row) => {
  attachments.files.push(row);
  if (attachments.failFile) throw new Error('file storage failed');
  return { attachmentId: 'f', name: row.name, bytes: row.data.length };
};
const ctx = {
  on() {
    return () => {};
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
fs.writeFileSync(
  path.join(root, 'config.json'),
  JSON.stringify({
    appId: 'a',
    appSecret: 'b',
    bridge: { defaultPreset: 'standard', streaming: false, defaultProvider: 'p', defaultModel: 'm' },
  }),
);

const channel = {
  messages: [],
  cards: [],
  updates: [],
  texts: [],
  messageSubs: new Set(),
  cardSubs: new Set(),
  counter: 0,
  media: {
    qimg: { buffer: Buffer.from([1, 2]), contentType: 'image/png' },
    qfile: { buffer: Buffer.from('x'), contentType: 'application/octet-stream' },
    bad: 'fail',
  },
  quoted: {
    om_q: {
      messageId: 'om_q',
      msgType: 'post',
      text: '原消息正文',
      media: [
        { kind: 'image', key: 'qimg', name: '', messageId: 'om_q' },
        { kind: 'file', key: 'qfile', name: '原名.dat', messageId: 'om_q' },
      ],
    },
  },
  downloads: [],
  async sendText(chatId, text, opts) {
    const id = 't' + ++this.counter;
    this.texts.push({ id, chatId, text, opts });
    return id;
  },
  async sendCard(chatId, card, opts) {
    const id = 'c' + ++this.counter;
    this.cards.push({ id, chatId, card, opts });
    return id;
  },
  async updateCard(messageId, card) {
    this.updates.push({ messageId, card });
    return messageId;
  },
  async downloadResource(messageId, fileKey, type) {
    this.downloads.push({ messageId, fileKey, type });
    const row = this.media[fileKey];
    if (!row || row === 'fail') throw new Error('download failed');
    return { buffer: row.buffer, contentType: row.contentType };
  },
  async getMessage(id) {
    const row = this.quoted[id];
    if (!row) throw new Error('message not found');
    return row;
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
const bridge = createBridge({ channel, ctx, root, questionTimeoutMs: 500 });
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
  ...overrides,
});

// ── 3) 引用消息附件 + 图片/文件组装 ─────────────────────────────
channel.emit(base({ messageId: 'om_1', text: '@_user_1 看看', parentId: 'om_q', media: [] }));
await wait(150);
const content = followups[0].input.content;
assert.equal(content[0].type, 'text');
assert.ok(content[0].text.includes('看看') && content[0].text.includes('引用：原消息正文'));
assert.deepEqual(content.map((block) => block.type), ['text', 'image', 'file']);
assert.equal(content[2].attachment.name, '原名.dat');
assert.ok(
  channel.downloads.some((row) => row.messageId === 'om_q' && row.fileKey === 'qimg' && row.type === 'image'),
  '引用图片按被引用消息下载',
);
console.log('ok: attachment content');

// ── 4) 问答 handler 直接调用（按钮逐题 + 兜底）───────────────────
const sessionId = live.keys().next().value;
const agent = live.get(sessionId);
assert.equal(agent.handlers.length, 1);
assert.equal(agent.handlers[0].options.prepend, true, 'prepend');
const ask = (request) => agent.handlers[0].fn(request, () => Promise.reject(new Error('next')));
const pending = ask({
  questions: [
    { id: 'a', question: 'Q1', options: [{ label: 'L1' }, { label: 'L2' }] },
    { id: 'b', question: 'Q2' },
  ],
});
await wait(80);
const card = channel.cards.find((row) => row.card?.header?.title?.content === '需要你确认');
assert.ok(card, '问答卡片');
const buttons = card.card.elements.flatMap((row) => (row.tag === 'action' ? row.actions : []));
const first = buttons.find((row) => row.value.label === 'L1');
channel.emitCard({ value: first.value, chatId: 'oc_x' });
await wait(50);
const refreshed = [...channel.updates].pop();
const skipSecond = refreshed.card.elements
  .flatMap((row) => (row.tag === 'action' ? row.actions : []))
  .find((row) => row.value.questionId === 'b' && row.value.skip);
channel.emitCard({ value: skipSecond.value, chatId: 'oc_x' });
const answer = await pending;
assert.equal(answer.answers.length, 2);
assert.deepEqual(answer.answers[0], { id: 'a', selected: ['L1'] });
assert.deepEqual(answer.answers[1], { id: 'b', selected: [] }, '显式跳过：空 selected、无 custom');
assert.ok(channel.updates.some((row) => JSON.stringify(row.card).includes('已回答')), '已回答标记');
assert.equal(bridge.status().pendingQuestions, 0, 'requestId 已清理');
console.log('ok: question waterfall');

// ── 5) 超时兜底（不回答）───────────────────────────────────────
const timed = ask({ questions: [{ id: 't', question: 'timeout', options: [{ label: 'X' }] }] });
await wait(700);
const timeoutAnswer = await timed;
assert.ok(timeoutAnswer.answers[0].custom.includes('用户未回复'));
assert.equal(bridge.status().pendingQuestions, 0);
console.log('ok: timeout fallback');

// ── 6) 下载失败 + 批量保存失败 → 文本降级 / 逐张兜底 ─────────────
channel.media.good = { buffer: Buffer.from([9]), contentType: 'image/gif' };
channel.media.bad2 = 'fail';
attachments.failBatch = true;
channel.emit(base({ messageId: 'om_2', chatId: 'oc_y', text: '两张', media: [
  { kind: 'image', key: 'good', name: '', messageId: 'om_2' },
  { kind: 'image', key: 'bad2', name: '坏图.png', messageId: 'om_2' },
] }));
await wait(150);
const degrade = followups[followups.length - 1].input.content;
assert.equal(degrade[0].type, 'text');
assert.ok(degrade[0].text.includes('下载失败'), '下载失败降级为文本');
assert.ok(degrade.some((block) => block.type === 'image'), '批量失败后逐张保存成功');
assert.equal(attachments.saveImageCalls.length, 1);
attachments.failBatch = false;
console.log('ok: download/save fallback');

// ── 7) updateCardRobust：patch 失败 → idConvert + card.update 降级 ─────
function makeCardClient({ patchFails = true, cardUpdateFails = false } = {}) {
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
            return { code: 0, data: { card_id: 'card_from_msg' } };
          },
          async update(payload) {
            calls.update.push(payload);
            if (cardUpdateFails) throw new Error('card update rejected');
            return { code: 0, data: {} };
          },
        },
      },
    },
  };
}
const cardJson = { config: { wide_screen_mode: true, update_multi: true }, elements: [{ tag: 'div', text: { tag: 'lark_md', content: 'hi' } }] };

// 7a. patch 成功 → 返回 'patch'，不走 cardkit
{
  const client = makeCardClient({ patchFails: false });
  const via = await updateCardRobust('om_c1', cardJson, { client });
  assert.equal(via, 'patch');
  assert.equal(client.calls.convert.length, 0, 'patch 成功不转 card_id');
}
// 7b. patch 失败 → idConvert + card.update（2.0 包装）
{
  const client = makeCardClient({ patchFails: true });
  const via = await updateCardRobust('om_c2', cardJson, { client });
  assert.equal(via, 'cardkit', 'patch 失败降级 cardkit');
  assert.deepEqual(client.calls.convert[0], { data: { message_id: 'om_c2' } }, 'idConvert 用 message_id');
  const update = client.calls.update[0];
  assert.equal(update.path.card_id, 'card_from_msg', 'card.update 用转换出的 card_id');
  const spec = JSON.parse(update.data.card.data);
  assert.equal(spec.schema, '2.0', '1.0 卡片被包装成 2.0');
  assert.equal(spec.body.elements.length, cardJson.elements.length, '元素数量不变');
  assert.deepEqual(spec.body.elements[0], { tag: 'markdown', content: 'hi' }, 'div + lark_md → 2.0 markdown');
  assert.equal(spec.config.update_multi, true, '2.0 也带 update_multi');
  assert.ok(update.data.sequence >= 1, '带递增 sequence');
}
// 7c. 已知 cardId 时跳过 idConvert；两条路都失败 → 抛错并带上两条链路
{
  const client = makeCardClient({ patchFails: true });
  await updateCardRobust('om_c3', cardJson, { client, cardId: 'known_card', sequence: 5 });
  assert.equal(client.calls.convert.length, 0, '已知 cardId 不再 idConvert');
  assert.equal(client.calls.update[0].data.sequence, 5);
}
{
  const client = makeCardClient({ patchFails: true, cardUpdateFails: true });
  await assert.rejects(
    () => updateCardRobust('om_c4', cardJson, { client }),
    /patch \+ cardkit 均失败.*card update rejected.*patch: patch rejected/,
    '两条路都失败时错误信息含完整链路',
  );
}
console.log('ok: updateCardRobust fallback');

bridge.dispose();
console.log('one-off check: all assertions passed');
