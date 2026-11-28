import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFeishuChannelBridge } from '../lib/feishu-channel.js';

/** 假 channel：记录订阅/退订与发送调用，状态可控。 */
function fakeChannel(overrides = {}) {
  const calls = { cardSubs: 0, msgSubs: 0, unsub: 0, sent: [], restarted: 0, cleared: 0, resolver: undefined };
  const cardFns = new Set();
  const msgFns = new Set();
  const channel = {
    state: () => ({ configured: true, connected: true, error: '', botOpenId: 'ou_bot' }),
    sendCard: (chatId, card, opts) => {
      calls.sent.push({ chatId, card, opts });
      return 'om_card_1';
    },
    onCardAction(fn) {
      calls.cardSubs += 1;
      cardFns.add(fn);
      return () => {
        calls.unsub += 1;
        cardFns.delete(fn);
      };
    },
    onMessage(fn) {
      calls.msgSubs += 1;
      msgFns.add(fn);
      return () => {
        calls.unsub += 1;
        msgFns.delete(fn);
      };
    },
    setPresetResolver(fn) {
      calls.resolver = fn;
    },
    async restart() {
      calls.restarted += 1;
      return channel.state();
    },
    async clearCredentials() {
      calls.cleared += 1;
      return { configured: false, connected: false, error: '', botOpenId: '' };
    },
    ...overrides,
  };
  return { channel, calls, cardFns, msgFns };
}

/** 最小 cordis 上下文：get 命中服务表，on 模拟 internal/service 事件。 */
function fakeCtx() {
  const services = new Map();
  const listeners = new Set();
  return {
    services,
    listeners,
    get(name) {
      return services.get(name);
    },
    on(event, fn) {
      if (event !== 'internal/service') return () => {};
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emitService(name, value) {
      for (const fn of [...listeners]) fn(name, value);
    },
  };
}

test('通道存在：订阅 onCardAction/onMessage，事件转发，dispose 退订', async () => {
  const ctx = fakeCtx();
  const { channel, calls, cardFns, msgFns } = fakeChannel();
  ctx.services.set('feishuChannel', channel);
  const cards = [];
  const msgs = [];
  const bridge = createFeishuChannelBridge(ctx, {
    onCard: (payload) => cards.push(payload),
    onMessage: (message) => msgs.push(message),
    retryMs: 0,
  });
  assert.equal(calls.cardSubs, 1);
  assert.equal(calls.msgSubs, 1);
  assert.equal(bridge.state().connected, true);

  for (const fn of cardFns) await fn({ action: 'go', actionId: 'a1' });
  for (const fn of msgFns) await fn({ messageId: 'om_1', chatId: 'oc_1', text: 'hi' });
  assert.deepEqual(cards, [{ action: 'go', actionId: 'a1' }]);
  assert.deepEqual(msgs, [{ messageId: 'om_1', chatId: 'oc_1', text: 'hi' }]);

  await bridge.sendCard('oc_1', { schema: '2.0' });
  assert.equal(calls.sent.length, 1);
  assert.equal(calls.sent[0].chatId, 'oc_1');
  assert.equal(bridge.state().botOpenId, 'ou_bot');

  bridge.dispose();
  assert.equal(calls.unsub, 2);
  assert.equal(cardFns.size, 0);
  assert.equal(msgFns.size, 0);
  // 停用后发送必须降级成抛错，而不是静默丢
  await assert.rejects(() => bridge.sendCard('oc_1', {}), /feishu 插件/);
});

test('通道不存在：降级状态、sendCard 抛错、不订阅也不抛', async () => {
  const ctx = fakeCtx();
  const bridge = createFeishuChannelBridge(ctx, { onCard: () => {}, onMessage: () => {}, retryMs: 0 });
  const state = bridge.state();
  assert.equal(state.configured, false);
  assert.equal(state.connected, false);
  assert.match(state.error, /dsh-feishu|feishu 插件/);
  await assert.rejects(() => bridge.sendCard('oc_1', {}), /feishu 插件/);
  await assert.rejects(() => bridge.restart(), /feishu 插件/);
  await assert.rejects(() => bridge.clearCredentials(), /feishu 插件/);
  bridge.dispose();
});

test('服务晚到：internal/service 事件到达后自动接上；卸下（空值）后退订并降级', async () => {
  const ctx = fakeCtx();
  const { channel, calls, cardFns } = fakeChannel();
  const seen = [];
  const bridge = createFeishuChannelBridge(ctx, {
    onCard: (p) => seen.push(p),
    onMessage: () => {},
    retryMs: 0,
  });
  assert.equal(calls.cardSubs, 0);
  ctx.emitService('feishuChannel', channel);
  assert.equal(calls.cardSubs, 1);
  for (const fn of cardFns) await fn({ action: 'dismiss' });
  assert.deepEqual(seen, [{ action: 'dismiss' }]);

  ctx.emitService('feishuChannel', undefined);
  assert.equal(calls.unsub, 2);
  assert.equal(bridge.state().configured, false);

  // 重新挂上：再次订阅，旧退订不重复
  ctx.emitService('feishuChannel', channel);
  assert.equal(calls.cardSubs, 2);
  bridge.dispose();
});

test('服务被替换：旧订阅退订、预设路由清空、新服务重新订阅', () => {
  const ctx = fakeCtx();
  const first = fakeChannel();
  const second = fakeChannel();
  ctx.services.set('feishuChannel', first.channel);
  const bridge = createFeishuChannelBridge(ctx, { onCard: () => {}, onMessage: () => {}, retryMs: 0 });
  assert.equal(first.calls.resolver === undefined, true); // 没有 onReady 时不碰 resolver
  ctx.emitService('feishuChannel', second.channel);
  assert.equal(first.calls.unsub, 2);
  assert.equal(second.calls.cardSubs, 1);
  assert.equal(bridge.get(), second.channel);
  bridge.dispose();
});

test('onReady 注入预设路由；dispose 时清掉', async () => {
  const ctx = fakeCtx();
  const { channel, calls } = fakeChannel();
  ctx.services.set('feishuChannel', channel);
  const bridge = createFeishuChannelBridge(ctx, {
    onCard: () => {},
    onMessage: () => {},
    onReady: (svc) => svc.setPresetResolver(({ chatId }) => ({ preset: 'qhr-issue', cwd: '' + chatId })),
    retryMs: 0,
  });
  assert.equal(typeof calls.resolver, 'function');
  assert.deepEqual(calls.resolver({ chatId: 'oc_qhr' }), { preset: 'qhr-issue', cwd: 'oc_qhr' });
  bridge.dispose();
  assert.equal(calls.resolver, null);
});
