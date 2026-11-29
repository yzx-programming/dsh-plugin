/**
 * 工作区挂载一次性冒烟（不连飞书、不碰真实 ~/.dsh）。
 *
 * 跑法：node dev/workspace-attach-smoke.mjs
 *
 * 假 ctx.workspaceRegistry（list/create/attachSession 打点）+ 临时插件目录，
 * 验证：cwd 命中已有工作区 → 不 create、attach 正常；cwd 未命中 → create(cwd)
 * 并用返回的 path；无 registry → 会话照常；attach 抛错 → 会话可用只记 warn；
 * 空 cwd → 不 attach。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBridge } from '../lib/bridge.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-ws-'));
// 真目录：realpath 需要路径存在；两个不同目录模拟两个工作区。
const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-wsa-'));
const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-feishu-wsb-'));
const realA = fs.realpathSync.native(dirA);
const realB = fs.realpathSync.native(dirB);
const basenameOf = (p) => path.basename(p);

fs.writeFileSync(
  path.join(root, 'config.json'),
  JSON.stringify(
    {
      bridge: {
        defaultPreset: 'standard',
        defaultProvider: 'p',
        defaultModel: 'm',
        chats: {
          oc_hit: { cwd: realA },
          oc_miss: { cwd: realB },
          oc_none: { cwd: realA },
          oc_broken: { cwd: realA },
          oc_empty: {},
        },
      },
    },
    null,
    2,
  ),
);

// ── 假宿主 ───────────────────────────────────────────────────────
const log = { creates: [], attaches: [], attachCalls: [] };
const live = new Map();
const makeAgent = (sessionId) => ({
  session: { id: sessionId },
  followup() {},
  cancel() {},
});

function makeCtx({ withRegistry = true } = {}) {
  const workspaceA = {
    id: 'ws_a',
    path: realA,
    title: basenameOf(realA),
    sessionIds: [],
    async attachSession(sessionId) {
      log.attachCalls.push({ workspace: 'ws_a', sessionId });
      this.sessionIds.push(sessionId);
    },
  };
  const registry = {
    list() {
      return [workspaceA];
    },
    async create(p, title) {
      log.creates.push({ path: p, title });
      // 真实 create 会 realpath 规范化：这里把 B 的输入规范成 realB。
      const canonical = fs.realpathSync.native(p);
      return {
        id: 'ws_created',
        path: canonical,
        title,
        sessionIds: [],
        async attachSession(sessionId) {
          log.attachCalls.push({ workspace: 'ws_created', sessionId });
          this.sessionIds.push(sessionId);
        },
      };
    },
  };
  const listeners = new Map();
  const ctx = {
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
      return () => {};
    },
    get(name) {
      if (name === 'workspaceRegistry') return withRegistry ? registry : null;
      if (name === 'agents') return agents;
      return null;
    },
  };
  return ctx;
}

const agents = {
  async create({ sessionId, meta }) {
    const agent = makeAgent(sessionId);
    live.set(sessionId, agent);
    log.created = { sessionId, meta };
    return { agent, async dispose() {} };
  },
  get(id) {
    return live.get(id) || null;
  },
};

function makeChannel() {
  return {
    messageSubs: new Set(),
    cardSubs: new Set(),
    async sendText() {
      return '';
    },
    async sendCard() {
      return 'om_card_1';
    },
    async updateMessage() {
      return '';
    },
    async updateCard() {
      return '';
    },
    onMessage(fn) {
      this.messageSubs.add(fn);
      return () => {};
    },
    onCardAction(fn) {
      this.cardSubs.add(fn);
      return () => {};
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
  };
}

const msg = (chatId, messageId) => ({
  messageId,
  chatId,
  chatType: 'p2p',
  sender: { sender_type: 'user', open_id: 'ou_u' },
  text: '你好',
  msgType: 'text',
  mentions: [],
});

// ── 1. cwd 命中已有工作区：不 create、cwd 用工作区规范路径、attach 调用 ──
{
  const channel = makeChannel();
  const bridge = createBridge({ channel, ctx: makeCtx(), root });
  channel.emit(msg('oc_hit', 'm_hit'));
  await wait(250);
  assert.equal(log.creates.length, 0, '命中已有工作区时不调用 create');
  assert.equal(log.created.meta.cwd, realA, '会话 cwd 用工作区的规范路径');
  assert.equal(log.attachCalls.length, 1, 'attachSession 被调用一次');
  assert.equal(log.attachCalls[0].workspace, 'ws_a');
  assert.equal(log.attachCalls[0].sessionId, log.created.sessionId, 'attach 的 sessionId 与会话一致');
  bridge.dispose();
  await wait(50);
}

// ── 2. cwd 未命中：create(cwd) 被调用，并用返回的 path ────────────
{
  log.creates.length = 0;
  log.attachCalls.length = 0;
  const channel = makeChannel();
  const bridge = createBridge({ channel, ctx: makeCtx(), root });
  channel.emit(msg('oc_miss', 'm_miss'));
  await wait(250);
  assert.equal(log.creates.length, 1, '未命中时 create 一次');
  assert.equal(fs.realpathSync.native(log.creates[0].path), realB, 'create 传入配置 cwd');
  assert.equal(log.creates[0].title, basenameOf(realB), '标题取目录名');
  assert.equal(log.created.meta.cwd, realB, '会话 cwd 用 create 返回的规范 path');
  assert.equal(log.attachCalls[0].workspace, 'ws_created', '新工作区也要 attach');
  bridge.dispose();
  await wait(50);
}

// ── 3. 无 workspaceRegistry：不影响建会话 ─────────────────────────
{
  log.creates.length = 0;
  log.attachCalls.length = 0;
  const channel = makeChannel();
  const bridge = createBridge({ channel, ctx: makeCtx({ withRegistry: false }), root });
  channel.emit(msg('oc_none', 'm_none'));
  await wait(250);
  assert.equal(log.created.meta.cwd, realA, '无 registry 时沿用配置 cwd');
  assert.equal(log.attachCalls.length, 0, '无 registry 不 attach');
  assert.ok(live.has(log.created.sessionId), '会话照常创建');
  bridge.dispose();
  await wait(50);
}

// ── 4. attach 抛错：会话照常可用 ────────────────────────────────
{
  log.creates.length = 0;
  log.attachCalls.length = 0;
  let attachAttempts = 0;
  const ctx = makeCtx();
  const registry = ctx.get('workspaceRegistry');
  registry.list = () => [
    {
      id: 'ws_broken',
      path: realA,
      title: basenameOf(realA),
      sessionIds: [],
      async attachSession() {
        attachAttempts += 1;
        throw new Error('cwd 不匹配');
      },
    },
  ];
  const channel = makeChannel();
  const bridge = createBridge({ channel, ctx, root });
  channel.emit(msg('oc_broken', 'm_broken'));
  await wait(250);
  assert.equal(attachAttempts, 1, 'attach 确实被调用并抛错');
  assert.ok(live.has(log.created.sessionId), 'attach 失败不影响会话');
  assert.equal(bridge.status().sessions >= 1, true, '桥仍登记会话');
  bridge.dispose();
  await wait(50);
}

// ── 5. cwd 为空：不 attach ───────────────────────────────────────
{
  log.creates.length = 0;
  log.attachCalls.length = 0;
  const channel = makeChannel();
  const bridge = createBridge({ channel, ctx: makeCtx(), root });
  channel.emit(msg('oc_empty', 'm_empty'));
  await wait(250);
  assert.equal(log.created.meta.cwd, undefined, '空 cwd 不写 meta.cwd');
  assert.equal(log.attachCalls.length, 0, '空 cwd 不 attach');
  bridge.dispose();
  await wait(50);
}

for (const dir of [root, dirA, dirB]) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

console.log('workspace attach smoke: all assertions passed');
