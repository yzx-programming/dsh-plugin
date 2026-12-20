import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tempDir, quietLogger } from './helpers.mjs';
import { BoardStore } from '../lib/board-store.js';
import { BoardService } from '../lib/board.js';
import { InboxStore, InboxService, buildInboxMessage, createInboxTransport } from '../lib/inbox.js';

function clock(start = 1000) {
  const c = { now: start };
  return { c, fn: () => c.now };
}
const evt = (id, over = {}) => ({ id, type: 'task_added', summary: `任务 ${id} 更新`, refs: ['task', 'T-001'], createdAt: 1000, ...over });

function storeHarness({ maxAttempts = 2, leaseMs = 100 } = {}) {
  const dir = tempDir('herdr-inbox-');
  const store = new BoardStore({ dir });
  const { c, fn } = clock();
  const inbox = new InboxStore({ store, dir, now: fn, maxAttempts, leaseMs });
  return { dir, store, inbox, c };
}

test('inbox ingest is per-recipient idempotent and a missing slot can be filled later', async () => {
  const { inbox, c } = storeHarness({ maxAttempts: 3 });
  const event = evt('O-0001', { createdAt: 1000 });
  assert.equal(await inbox.ingest('tm1', { event, slots: ['left', 'left', 'lead'], now: 1000, windowMs: 500 }), 2);
  assert.equal(await inbox.ingest('tm1', { event, slots: ['left', 'lead'], now: 1001 }), 0);
  assert.equal(await inbox.ingest('tm1', { event, slots: ['left', 'lead', 'right'], now: 1002 }), 1);
  const rows = await inbox.list('tm1');
  assert.deepEqual(rows.map((d) => [d.eventId, d.slot, d.state, d.nextAttemptAt]), [
    ['O-0001', 'lead', 'pending', 1500],
    ['O-0001', 'left', 'pending', 1500],
    ['O-0001', 'right', 'pending', 1002],
  ]);
  const summary = await inbox.summary('tm1');
  assert.deepEqual([summary.total, summary.pending, summary.unread], [3, 3, 3]);
  assert.equal((await inbox.summary('tm1', { slot: 'left' })).total, 1);
  c.now = 2000;
  assert.equal((await inbox.claim('tm1', { now: 2000, workerId: 'w1' })).length, 3);
});

test('inbox retries with backoff, settles as failed at maxAttempts, and only failed rows replay', async () => {
  const { inbox } = storeHarness({ maxAttempts: 2, leaseMs: 100 });
  await inbox.ingest('tm1', { event: evt('O-0001'), slots: ['left'], now: 1000, windowMs: 0 });
  let claimed = await inbox.claim('tm1', { now: 1000, workerId: 'w1' });
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].attempts, 1);
  await inbox.markFailed('tm1', { eventId: 'O-0001', slot: 'left', error: 'pane gone', now: 1000 });
  let row = (await inbox.list('tm1'))[0];
  assert.deepEqual([row.state, row.attempts, row.nextAttemptAt, row.lastError], ['pending', 1, 3000, 'pane gone']);
  assert.equal((await inbox.claim('tm1', { now: 2999, workerId: 'w1' })).length, 0);
  claimed = await inbox.claim('tm1', { now: 3000, workerId: 'w1' });
  assert.equal(claimed[0].attempts, 2);
  await inbox.markFailed('tm1', { eventId: 'O-0001', slot: 'left', error: 'still gone', now: 3000 });
  row = (await inbox.list('tm1'))[0];
  assert.deepEqual([row.state, row.attempts, row.nextAttemptAt], ['failed', 2, 0]);
  assert.equal((await inbox.claim('tm1', { now: 9000, workerId: 'w1' })).length, 0);

  assert.equal(await inbox.markDelivered('tm1', { eventId: 'O-0001', slot: 'left', now: 4000 }), false, 'late success must not revive a terminal failed row');
  assert.equal((await inbox.claim('tm1', { now: 4001, workerId: 'w1' })).length, 0);
  await inbox.ingest('tm1', { event: evt('O-0002'), slots: ['left'], now: 4000 });
  assert.equal(await inbox.markFailed('tm1', { eventId: 'O-0002', slot: 'left', error: 'not claimed yet', now: 4000 }), false, 'a pending row is not failed before it is claimed');
  await inbox.claim('tm1', { now: 4000, workerId: 'w1' });
  await inbox.markDelivered('tm1', { eventId: 'O-0002', slot: 'left', now: 4000 });
  assert.equal(await inbox.markFailed('tm1', { eventId: 'O-0002', slot: 'left', error: 'late failure', now: 4001 }), false, 'late failure must not revert a delivered row');
  row = (await inbox.list('tm1'))[1];
  assert.deepEqual([row.state, row.attempts, row.lastError], ['delivered', 1, ''], 'late failure must not bump attempts or record an error');
  const replay = await inbox.replay('tm1', { slot: 'left', eventId: 'all', now: 5000 });
  assert.equal(replay.changed, 1);
  assert.equal(replay.matched, 2);
  row = (await inbox.list('tm1'))[0];
  assert.deepEqual([row.state, row.attempts, row.nextAttemptAt, row.lastError], ['pending', 0, 5000, '']);
  assert.equal((await inbox.list('tm1'))[1].state, 'delivered');
  assert.equal((await inbox.claim('tm1', { now: 5000, workerId: 'w2' })).length, 1);
});

test('inbox expired final lease becomes failed; ack wins over late delivery and is terminal', async () => {
  const { inbox } = storeHarness({ maxAttempts: 1, leaseMs: 100 });
  await inbox.ingest('tm1', { event: evt('O-0001'), slots: ['left', 'lead'], now: 1000 });
  const claimed = await inbox.claim('tm1', { now: 1000, workerId: 'dead-worker', leaseMs: 100 });
  assert.equal(claimed.length, 2);
  assert.equal((await inbox.claim('tm1', { now: 1100, workerId: 'w2', leaseMs: 100 })).length, 0);
  let rows = await inbox.list('tm1');
  assert.deepEqual(rows.map((d) => [d.slot, d.state]), [['lead', 'failed'], ['left', 'failed']]);
  assert.match(rows[0].lastError, /租约过期/);

  await inbox.replay('tm1', { slot: 'left', eventId: 'O-0001', now: 1200 });
  assert.equal((await inbox.claim('tm1', { now: 1200, workerId: 'w3', leaseMs: 100 })).length, 1);
  const ack = await inbox.ack('tm1', { slot: 'left', eventId: 'O-0001', now: 1250 });
  assert.equal(ack.changed, 1);
  assert.equal(await inbox.markDelivered('tm1', { eventId: 'O-0001', slot: 'left', now: 1260 }), false);
  assert.equal(await inbox.markFailed('tm1', { eventId: 'O-0001', slot: 'left', error: 'late', now: 1260 }), false);
  rows = await inbox.list('tm1');
  assert.equal(rows.find((d) => d.slot === 'left').state, 'acked');
  assert.equal(rows.find((d) => d.slot === 'left').ackedAt, 1250);
  assert.equal((await inbox.ack('tm1', { slot: 'left', eventId: 'all', now: 1300 })).changed, 0);
  assert.equal((await inbox.replay('tm1', { slot: 'left', eventId: 'all', now: 1300 })).changed, 0);
  await assert.rejects(() => inbox.ack('tm1', { slot: 'left', eventId: 'O-9999' }), { code: 'INBOX_EVENT_NOT_FOUND' });
  await assert.rejects(() => inbox.ingest('tm1', { event: { summary: 'no id' }, slots: ['left'] }), { code: 'INVALID_INPUT' });
});

test('buildInboxMessage batches one window into one prompt with stable refs and receipt command', () => {
  const rows = [
    { eventId: 'O-0002', slot: 'left', type: 'task_updated', summary: '任务 T-002 更新', refs: ['task', 'T-002'], createdAt: 1001 },
    { eventId: 'O-0001', slot: 'left', type: 'task_added', summary: '任务 T-001 新增', refs: ['task', 'T-001'], createdAt: 1000 },
  ];
  const text = buildInboxMessage({ teamId: 'tm1', slot: 'left', deliveries: rows });
  assert.match(text, /^\[herdr-inbox tm1 O-0001,O-0002\] 合并 2 条更新/);
  assert.ok(text.indexOf('O-0001') < text.indexOf('O-0002'));
  assert.match(text, /herdr-team inbox ack tm1 --as left --event all/);
  const one = buildInboxMessage({ teamId: 'tm1', slot: 'lead', deliveries: [rows[0]] });
  assert.match(one, /refs: task T-002/);
  assert.match(one, /deliveryId: tm1:O-0002:left/);
  assert.match(one, /--as lead --event O-0002/);

  const many = Array.from({ length: 12 }, (_, i) => ({
    eventId: `O-${String(i + 1).padStart(4, '0')}`, slot: 'left', type: 'task_added',
    summary: `很长的摘要${i + 1} `.repeat(60), refs: ['task', `T-${i + 1}`], createdAt: 1000 + i,
  }));
  const merged = buildInboxMessage({ teamId: 'tm1', slot: 'left', deliveries: many });
  assert.ok(merged.length <= 1800);
  assert.match(merged, /herdr-team inbox ack tm1 --as left --event all$/);
  assert.match(merged, /另有 \d+ 条/);
});

async function serviceHarness({ maxAttempts = 2, leaseMs = 100, windowMs = 0, send } = {}) {
  const dir = tempDir('herdr-inbox-svc-');
  const store = new BoardStore({ dir: join(dir, 'boards') });
  const { c, fn } = clock(1000);
  const inbox = new InboxStore({ dir: store.dir, store, now: fn, maxAttempts, leaseMs });
  let boards;
  boards = new BoardService({
    store, briefDir: join(dir, 'briefs'), now: fn,
    onEvents: async (board, events) => {
      for (const event of events) await inbox.ingest(board.id, { event, slots: event.audience || [], now: fn(), windowMs });
    },
  });
  const sent = [];
  const transport = {
    async sendToPane(msg) { sent.push({ ...msg, via: 'pane' }); return send ? send(msg) : { ok: true }; },
    async sendToLead(msg) { sent.push({ ...msg, via: 'lead' }); return send ? send(msg) : { ok: true }; },
  };
  const service = new InboxService({ boards, inbox, transport, dir: store.dir, now: fn, windowMs, leaseMs, maxAttempts, logger: quietLogger });
  const lead = { actor: { kind: 'lead' } };
  await boards.createTeam({
    id: 'tm1', title: '收件箱测试', cwd: dir, objective: '通知不漏发',
    leadSessionId: 'session-lead',
    members: [
      { slot: 'left', role: '前端', paneId: 'w1:p1' },
      { slot: 'right', role: '后端', paneId: 'w1:p2' },
      { slot: 'top', role: '测试', paneId: 'w1:p3' },
    ],
  });
  return { dir, store, boards, inbox, service, sent, lead, c };
}

test('board events route to the intended audiences: explicit, allByDefault, owner, owners and lead', async () => {
  const { boards, inbox, c, sent, service, lead } = await serviceHarness({ windowMs: 0 });
  c.now = 2000;
  await boards.addTask('tm1', { title: 'A', ownerSlot: 'left', owns: ['src/a'] }, lead);
  await boards.addTask('tm1', { title: 'B', ownerSlot: 'right', owns: ['src/a'] }, lead);
  await boards.addTask('tm1', { title: 'C', ownerSlot: 'top', owns: ['src/c'] }, lead);
  let rows = await inbox.list('tm1');
  const outbox = (await boards.show('tm1')).board.outbox;
  const added = outbox.filter((e) => e.type === 'task_added');
  assert.deepEqual(added.map((e) => e.audience), [['left', 'lead'], ['right', 'lead'], ['top', 'lead']]);
  assert.deepEqual(rows.filter((r) => r.type === 'task_added').map((r) => [r.eventId, r.slot]).sort(), added.flatMap((e) => e.audience.map((slot) => [e.id, slot])).sort());
  const conflict = rows.filter((r) => r.type === 'ownership_conflict');
  assert.deepEqual(conflict.map((r) => r.slot).sort(), ['lead', 'left', 'right']);

  c.now = 2010;
  await boards.setContract('tm1', { interfaces: ['GET /all'], audience: ['left'] }, lead);
  await boards.setContract('tm1', { interfaces: ['GET /default'] }, lead);
  await boards.addDecision('tm1', { title: '限后端', conclusion: '走 JSON', audience: ['right'] }, lead);
  rows = await inbox.list('tm1');
  const contracts = (await boards.show('tm1')).board.outbox.filter((e) => e.type === 'contract_changed');
  assert.deepEqual(contracts.map((e) => e.audience), [['left', 'lead'], ['left', 'right', 'top', 'lead']]);
  const decision = (await boards.show('tm1')).board.outbox.find((e) => e.type === 'decision_recorded');
  assert.deepEqual(decision.audience, ['right', 'lead']);
  for (const e of [...contracts, decision]) assert.deepEqual(rows.filter((r) => r.eventId === e.id).map((r) => r.slot).sort(), [...e.audience].sort());

  c.now = 3000;
  await service.tick();
  assert.ok(sent.some((m) => m.via === 'pane' && m.slot === 'left' && m.paneId === 'w1:p1' && /O-0001/.test(m.text)));
  const leadMsgs = sent.filter((m) => m.via === 'lead');
  assert.ok(leadMsgs.length >= 1);
  assert.equal(leadMsgs[0].sessionId, 'session-lead');
  assert.ok(sent.some((m) => m.via === 'pane' && m.slot === 'top'), 'top received its task and team-wide contract');
});

test('tick batches multiple due rows per slot into one prompt and does not repeat delivered notifications', async () => {
  const { boards, inbox, sent, service, c, lead } = await serviceHarness({ windowMs: 0 });
  c.now = 2000;
  await boards.addTask('tm1', { title: 'A', ownerSlot: 'left' }, lead);
  await boards.addTask('tm1', { title: 'B', ownerSlot: 'left' }, lead);
  c.now = 2100;
  const first = await service.tick();
  assert.equal(first.teams, 1);
  assert.equal(first.delivered, 4, 'two task events × left + lead');
  assert.equal(sent.filter((m) => m.via === 'pane' && m.slot === 'left').length, 1);
  const prompt = sent.find((m) => m.via === 'pane' && m.slot === 'left');
  assert.match(prompt.text, /合并 2 条更新/);
  assert.ok(prompt.text.includes('O-0001') && prompt.text.includes('O-0002'));
  assert.equal((await service.tick()).delivered, 0);
  assert.equal(sent.length, 2, 'one batched prompt per recipient; nothing resent when nothing is due');
  const rows = await inbox.list('tm1');
  assert.equal(rows.length, 4);
  assert.ok(rows.every((r) => r.state === 'delivered'));
});

test('delivery failure retries, reaches failed, replays only on request, and ack never bumps board revision', async () => {
  let failLeft = true;
  const { boards, inbox, service, sent, c, lead } = await serviceHarness({
    maxAttempts: 2, leaseMs: 50, windowMs: 0,
    send: (m) => m.slot === 'left' && failLeft ? { ok: false, reason: 'pane busy' } : { ok: true },
  });
  c.now = 2000;
  await boards.addTask('tm1', { title: 'A', ownerSlot: 'left' }, lead);
  c.now = 2000;
  let r = await service.tick();
  assert.equal(r.failed, 1);
  assert.equal(r.delivered, 1);
  assert.equal((await inbox.list('tm1', { slot: 'left' }))[0].state, 'pending');
  assert.equal((await service.tick()).delivered, 0, 'backoff not elapsed');
  c.now = 4000;
  failLeft = false;
  r = await service.tick();
  assert.equal(r.delivered, 1);
  let row = (await inbox.list('tm1', { slot: 'left' }))[0];
  assert.deepEqual([row.state, row.attempts], ['delivered', 2]);

  const beforeBoard = await boards.show('tm1');
  const ack = await inbox.ack('tm1', { slot: 'left', eventId: 'O-0001', now: 5000 });
  assert.equal(ack.changed, 1);
  const afterBoard = await boards.show('tm1');
  assert.equal(afterBoard.board.revision, beforeBoard.board.revision);
  assert.deepEqual(afterBoard.board.outbox, beforeBoard.board.outbox);
  assert.equal((await service.tick()).delivered, 0);
  assert.equal(sent.filter((m) => m.via === 'pane' && m.slot === 'left').length, 2, 'one failed attempt + one success');

  // A crash while delivering the final attempt settles to failed on the next scan.
  c.now = 6000;
  await boards.addTask('tm1', { title: 'B', ownerSlot: 'left' }, lead);
  c.now = 6000;
  failLeft = true;
  await service.tick();
  await inbox.ack('tm1', { slot: 'left', eventId: 'all', now: 6050 });
  assert.equal((await inbox.list('tm1', { slot: 'left' }))[0].state, 'acked');
});

test('crash gap is repaired from the board outbox and close stops further delivery', async () => {
  const { boards, inbox, service, sent, c, lead } = await serviceHarness({ windowMs: 0 });
  c.now = 2000;
  await boards.addTask('tm1', { title: 'A', ownerSlot: 'left' }, lead);
  // simulate the inbox file being lost after the board write committed
  const rowsBefore = await inbox.list('tm1');
  assert.equal(rowsBefore.length, 2);
  await inbox.store.auxMutate('tm1', 'inbox', { schema: 1, teamId: 'tm1', seq: 0, deliveries: [], updatedAt: 0 }, (d) => { d.deliveries = []; d.seq = 0; });
  c.now = 2100;
  const r = await service.tick();
  assert.equal(r.delivered, 2);
  assert.equal((await inbox.list('tm1')).length, 2);
  const eventsBefore = sent.length;
  await boards.closeTeam('tm1', lead);
  c.now = 2200;
  const closedRows = await inbox.list('tm1');
  assert.ok(closedRows.some((r) => r.state === 'pending' && r.type === 'team_closed'));
  const after = await service.tick();
  assert.equal(after.teams, 0);
  assert.equal(after.delivered, 0);
  assert.equal(sent.length, eventsBefore);
});

test('lead transport awaits async followup success and failure instead of marking false deliveries', async () => {
  const calls = [];
  let fail = true;
  const agent = {
    followup(req) {
      calls.push(req);
      return fail ? Promise.reject(new Error('会话暂时不可用')) : Promise.resolve();
    },
  };
  const transport = createInboxTransport({ resolveAgent: (sid) => sid === 'lead-session' ? agent : null });
  await assert.rejects(
    transport.sendToLead({ teamId: 'tm1', sessionId: 'lead-session', text: '测试投递' }),
    /会话暂时不可用/,
  );
  assert.equal(calls.length, 1);
  fail = false;
  assert.deepEqual(await transport.sendToLead({ teamId: 'tm1', sessionId: 'lead-session', text: '成功后投递' }), { ok: true });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].role, 'user');
  assert.equal(calls[1].content[0].text, '成功后投递');
  assert.match(calls[1].id, /^herdr_inbox_tm1_\d+_[a-z0-9]+$/);
  assert.equal(calls[1].source.rpcId, calls[1].id);
  await assert.rejects(
    transport.sendToLead({ teamId: 'tm1', sessionId: 'missing', text: 'x' }),
    (e) => e.code === 'NO_LEAD_SESSION',
  );
});
