// P2 durable inbox + delivery worker.
//
// The board outbox stays the immutable audit log. Delivery state lives in
// <boards>/<team>/inbox.json under the same per-team lock, so acknowledging a
// notification never bumps the board revision. Each (eventId, slot) pair is
// delivered at most once per successful attempt; acknowledgements are durable
// and replayed events are explicitly requested by the Tech Lead.

import { BoardStore, defaultBoardsDir } from './board-store.js';

export class InboxError extends Error {
  constructor(code, message, details = {}) { super(message); this.name = 'InboxError'; this.code = code; this.details = details; }
}
const err = (code, message) => new InboxError(code, message);
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

function emptyInbox(teamId) {
  return { schema: 1, teamId, seq: 0, deliveries: [], updatedAt: 0 };
}
function cleanText(v, max = 600) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
}
function deliveryIdOf(teamId, d) {
  return d.deliveryId || `${teamId}:${d.eventId}:${d.slot}`;
}
function publicDelivery(d, teamId = '') {
  // Stable across retries, lease takeovers and outbox recovery: a receiver
  // can always recognise the same (team, event, slot) delivery.
  return { ...d, deliveryId: deliveryIdOf(teamId, d), refs: [...(d.refs || [])] };
}

export class InboxStore {
  constructor({ dir = defaultBoardsDir(), store = null, now = () => Date.now(), maxAttempts = 3, leaseMs = 15000 } = {}) {
    this.dir = dir;
    this.store = store || new BoardStore({ dir });
    this.now = now;
    this.maxAttempts = maxAttempts;
    this.leaseMs = leaseMs;
  }
  async read(teamId) {
    return this.store.auxRead(teamId, 'inbox', emptyInbox(teamId)) || emptyInbox(teamId);
  }
  async listTeamIds() {
    try {
      const { readdirSync, existsSync } = await import('node:fs');
      const { join } = await import('node:path');
      return readdirSync(this.dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && existsSync(join(this.dir, d.name, 'inbox.json')))
        .map((d) => d.name);
    } catch { return []; }
  }
  async ingest(teamId, { event, slots, windowMs = 0, now = this.now() } = {}) {
    if (!isObj(event) || !cleanText(event.id, 64)) throw err('INVALID_INPUT', 'ingest 需要带 id 的 outbox event');
    const audience = [...new Set((slots || event.audience || []).filter((s) => typeof s === 'string' && s))];
    if (!audience.length) return 0;
    const r = await this.store.auxMutate(teamId, 'inbox', emptyInbox(teamId), (draft) => {
      // Per-recipient idempotency: replaying ingest for the same event id
      // (process restart, worker retry, partial recovery) never duplicates a
      // (eventId, slot) pair, but can fill a missing recipient slot.
      let added = 0;
      for (const slot of audience) {
        if (draft.deliveries.some((d) => d.eventId === event.id && d.slot === slot)) continue;
        draft.deliveries.push({
          deliveryId: `${teamId}:${event.id}:${slot}`,
          eventId: String(event.id), slot, type: String(event.type || ''), summary: cleanText(event.summary, 600),
          refs: Array.isArray(event.refs) ? event.refs.map(String) : [], dedupeKey: String(event.dedupeKey || ''),
          createdAt: Number(event.createdAt) || now, state: 'pending', attempts: 0,
          nextAttemptAt: now + Math.max(0, Number(windowMs) || 0), leaseUntil: 0,
          workerId: null, deliveredAt: 0, ackedAt: 0, lastError: '',
        });
        added += 1;
      }
      draft.seq = (draft.seq || 0) + added;
      draft.updatedAt = now;
      return added;
    });
    return r.result;
  }
  async list(teamId, { slot = null } = {}) {
    const data = await this.read(teamId);
    const rows = (data.deliveries || []).filter((d) => !slot || d.slot === slot).map((d) => publicDelivery(d, teamId));
    rows.sort((a, b) => a.createdAt - b.createdAt || a.eventId.localeCompare(b.eventId) || a.slot.localeCompare(b.slot));
    return rows;
  }
  async summary(teamId, { slot = null } = {}) {
    const rows = await this.list(teamId, { slot });
    const counts = { pending: 0, delivering: 0, delivered: 0, failed: 0, acked: 0 };
    for (const d of rows) if (counts[d.state] != null) counts[d.state] += 1;
    return { teamId, total: rows.length, ...counts, unread: counts.pending + counts.delivering + counts.delivered + counts.failed };
  }
  async claim(teamId, { now = this.now(), workerId = `w-${process.pid}`, maxAttempts = this.maxAttempts, leaseMs = this.leaseMs, limit = 50 } = {}) {
    const r = await this.store.auxMutate(teamId, 'inbox', emptyInbox(teamId), (draft) => {
      // A crashed worker may leave its last attempt leased. When that attempt
      // was already the final one, settle the row as failed instead of
      // leaving it stuck in `delivering` forever; only an explicit replay can
      // bring it back.
      for (const d of draft.deliveries || []) {
        if (d.state === 'delivering' && d.leaseUntil <= now && d.attempts >= maxAttempts) {
          d.state = 'failed'; d.leaseUntil = 0; d.workerId = null;
          d.lastError = d.lastError || '租约过期且已达到最大重试次数';
          draft.updatedAt = now;
        }
      }
      const due = (draft.deliveries || []).filter((d) => {
        if (d.attempts >= maxAttempts) return false;
        if (d.state === 'pending') return d.nextAttemptAt <= now;
        if (d.state === 'delivering') return d.leaseUntil <= now; // crashed worker lease recovery
        return false;
      }).sort((a, b) => a.createdAt - b.createdAt || a.slot.localeCompare(b.slot) || a.eventId.localeCompare(b.eventId)).slice(0, limit);
      for (const d of due) {
        d.state = 'delivering'; d.attempts += 1; d.workerId = workerId;
        d.leaseUntil = now + leaseMs; d.lastAttemptAt = now;
      }
      draft.updatedAt = now;
      return due.map((d) => publicDelivery(d, teamId));
    });
    return r.result;
  }
  async markDelivered(teamId, { eventId, slot, now = this.now() } = {}) {
    const r = await this.store.auxMutate(teamId, 'inbox', emptyInbox(teamId), (draft) => {
      const d = draft.deliveries.find((x) => x.eventId === eventId && x.slot === slot);
      if (!d) return false;
      // An acknowledgement arriving while a send is in flight wins: do not
      // resurrect it as delivered/unread after the user has acknowledged it.
      // Only an explicit replay may revive a terminal failed row.
      if (d.state === 'acked' || d.state === 'failed') return false;
      d.state = 'delivered'; d.deliveredAt = now; d.leaseUntil = 0; d.lastError = ''; draft.updatedAt = now;
      return true;
    });
    return r.result;
  }
  async markFailed(teamId, { eventId, slot, error = '', now = this.now(), maxAttempts = this.maxAttempts } = {}) {
    const r = await this.store.auxMutate(teamId, 'inbox', emptyInbox(teamId), (draft) => {
      const d = draft.deliveries.find((x) => x.eventId === eventId && x.slot === slot);
      if (!d) return false;
      // Only the worker currently holding a live lease may record a failure.
      // Late callbacks from an expired attempt must not revert a row that has
      // since been delivered, acknowledged, replayed, or already settled.
      if (d.state !== 'delivering') return false;
      const attempts = Number(d.attempts) || 1;
      const cap = Math.max(1, Number(maxAttempts) || this.maxAttempts);
      d.leaseUntil = 0; d.workerId = null; d.lastError = cleanText(error, 500);
      if (attempts < cap) {
        // Retry with exponential backoff. It stays pending so the worker's
        // normal due-time scan picks it up again; it is not terminal yet.
        d.state = 'pending';
        d.nextAttemptAt = now + Math.min(300000, 2000 * (2 ** Math.max(0, attempts - 1)));
      } else {
        d.state = 'failed'; d.nextAttemptAt = 0;
      }
      draft.updatedAt = now;
      return true;
    });
    return r.result;
  }
  async ack(teamId, { slot, eventId = 'all', now = this.now() } = {}) {
    if (!slot) throw err('INVALID_INPUT', 'ack 需要收件人 slot');
    const r = await this.store.auxMutate(teamId, 'inbox', emptyInbox(teamId), (draft) => {
      const hits = draft.deliveries.filter((d) => d.slot === slot && (eventId === 'all' || d.eventId === eventId));
      if (eventId !== 'all' && !hits.length) throw err('INBOX_EVENT_NOT_FOUND', `收件箱中找不到 ${slot} 的事件 ${eventId}`);
      let changed = 0;
      for (const d of hits) {
        if (d.state === 'acked') continue;
        d.state = 'acked'; d.ackedAt = now; d.leaseUntil = 0; changed += 1;
      }
      draft.updatedAt = now;
      return { changed, matched: hits.length };
    });
    return r.result;
  }
  async replay(teamId, { slot = null, eventId = 'all', now = this.now() } = {}) {
    const r = await this.store.auxMutate(teamId, 'inbox', emptyInbox(teamId), (draft) => {
      const hits = draft.deliveries.filter((d) => (!slot || d.slot === slot) && (eventId === 'all' || d.eventId === eventId));
      if (eventId !== 'all' && !hits.length) throw err('INBOX_EVENT_NOT_FOUND', `收件箱中找不到事件 ${eventId}`);
      let changed = 0;
      for (const d of hits) {
        // Explicit replay is for terminal failures only. Delivered or acked
        // rows must never be resurrected into duplicate notifications.
        if (d.state !== 'failed') continue;
        d.state = 'pending'; d.attempts = 0; d.nextAttemptAt = now; d.leaseUntil = 0;
        d.workerId = null; d.lastError = '';
        changed += 1;
      }
      draft.updatedAt = now;
      return { changed, matched: hits.length };
    });
    return r.result;
  }
}

export function buildInboxMessage({ teamId, slot, deliveries }) {
  const items = deliveries.slice().sort((a, b) => a.createdAt - b.createdAt || a.eventId.localeCompare(b.eventId));
  const ids = items.map((d) => d.eventId);
  const prefix = `[herdr-inbox ${teamId} ${ids.join(',')}]`;
  const lines = [];
  const receipt = `回执：herdr-team inbox ack ${teamId} --as ${slot} --event ${items.length === 1 ? ids[0] : 'all'}`;
  if (items.length === 1) {
    const d = items[0];
    lines.push(`${prefix} ${d.type}：${cleanText(d.summary, 600)}`);
    if (d.refs?.length) lines.push(`refs: ${d.refs.map((x) => cleanText(x, 80)).join(' ').slice(0, 400)}`);
    lines.push(`deliveryId: ${deliveryIdOf(teamId, d)}`);
    lines.push(receipt);
  } else {
    lines.push(`${prefix} 合并 ${items.length} 条更新（窗口摘要）：`);
    // Keep the receipt (and therefore the ack command) inside the hard
    // length budget even when a full batch of long summaries is merged.
    const footerReserve = receipt.length + 80;
    let budget = Math.max(120, 1800 - lines[0].length - footerReserve);
    let shown = 0;
    for (const d of items) {
      const body = `- [${d.eventId}] ${cleanText(d.type, 48)}：${cleanText(d.summary, 280)}${d.refs?.length ? `（refs: ${d.refs.map((x) => cleanText(x, 60)).join(' ').slice(0, 160)}）` : ''}（deliveryId: ${cleanText(deliveryIdOf(teamId, d), 120)}）`;
      if (budget < 90) break;
      lines.push(body.length > Math.min(500, budget) ? body.slice(0, Math.min(500, budget) - 1) + '…' : body);
      budget -= Math.min(body.length, Math.min(500, budget)) + 1;
      shown += 1;
    }
    if (shown < items.length) lines.push(`- …另有 ${items.length - shown} 条，详见 herdr-team inbox ${teamId}`);
    lines.push(receipt);
  }
  return lines.join('\n').slice(0, 1800);
}

export class InboxService {
  constructor({ boards, inbox = null, transport = null, dir = null, now = () => Date.now(), windowMs = 2000, leaseMs = 15000, maxAttempts = 3, batchSize = 50, logger = null } = {}) {
    this.boards = boards;
    this.dir = dir || boards?.store?.dir || defaultBoardsDir();
    this.inbox = inbox || new InboxStore({ dir: this.dir, store: boards?.store || null, now, maxAttempts, leaseMs });
    this.transport = transport;
    this.now = now; this.windowMs = windowMs; this.leaseMs = leaseMs; this.maxAttempts = maxAttempts; this.batchSize = batchSize;
    this.logger = logger; this._timer = null; this._busy = false;
  }
  log(level, msg) { try { if (this.logger && typeof this.logger[level] === 'function') this.logger[level](msg); } catch { /* ignore */ } }
  async route(board, event) {
    if (!board || !event) return 0;
    return this.inbox.ingest(board.id, { event, slots: event.audience || [], now: this.now(), windowMs: this.windowMs });
  }
  async deliverOne(board, delivery) {
    if (!this.transport) throw err('UNTRANSPORTABLE', '未配置收件箱投递通道');
    const items = [delivery];
    const text = buildInboxMessage({ teamId: board.id, slot: delivery.slot, deliveries: items });
    if (delivery.slot === 'lead') {
      if (typeof this.transport.sendToLead !== 'function') throw err('UNTRANSPORTABLE', '投递通道不支持 Tech Lead');
      const res = await this.transport.sendToLead({ teamId: board.id, slot: 'lead', sessionId: board.leadSessionId || null, text, delivery });
      if (res === false || res?.ok === false) throw err('DELIVERY_REJECTED', res?.reason || 'Tech Lead 通道拒绝投递');
    } else {
      const member = (board.members || []).find((m) => m.slot === delivery.slot);
      if (!member) throw err('UNKNOWN_MEMBER', `不是团队成员：${delivery.slot}`);
      if (!member.paneId) throw err('NO_PANE', `成员 ${delivery.slot} 没有 paneId`);
      if (typeof this.transport.sendToPane !== 'function') throw err('UNTRANSPORTABLE', '投递通道不支持成员 pane');
      const res = await this.transport.sendToPane({ teamId: board.id, slot: delivery.slot, paneId: member.paneId, text, deliveries: items, delivery });
      if (res === false || res?.ok === false) throw err('DELIVERY_REJECTED', res?.reason || `pane ${member.paneId} 拒绝投递`);
    }
  }
  async tick({ teamId = null } = {}) {
    if (this._busy) return { skipped: true };
    this._busy = true;
    const out = { teams: 0, claimed: 0, delivered: 0, failed: 0, batches: 0 };
    try {
      let ids;
      if (teamId) ids = [teamId];
      else if (this.boards?.store?.listIds) ids = await this.boards.store.listIds();
      else ids = await this.inbox.listTeamIds();
      for (const id of ids) {
        let board;
        try { board = await this.boards.store.read(id); } catch { continue; }
        // Once a team is closed its panes are gone; stop delivering new
        // notifications rather than infinitely retrying against dead targets.
        if (board.status !== 'active') continue;
        out.teams += 1;
        // Recover events that were committed to the board outbox but whose
        // inbox row is missing (crash between board commit and routing, or a
        // deleted inbox file). Ingest is idempotent per (event, slot).
        await this.syncBoard(board);
        const claimed = await this.inbox.claim(id, { now: this.now(), workerId: `inbox-${process.pid}`, maxAttempts: this.maxAttempts, leaseMs: this.leaseMs, limit: this.batchSize });
        out.claimed += claimed.length;
        const groups = new Map();
        for (const d of claimed) {
          if (!groups.has(d.slot)) groups.set(d.slot, []);
          groups.get(d.slot).push(d);
        }
        for (const [slot, items] of groups) {
          const text = buildInboxMessage({ teamId: id, slot, deliveries: items });
          let failure = null;
          try {
            if (!this.transport) throw err('UNTRANSPORTABLE', '未配置收件箱投递通道');
            if (slot === 'lead') {
              if (typeof this.transport.sendToLead !== 'function') throw err('UNTRANSPORTABLE', '投递通道不支持 Tech Lead');
              const res = await this.transport.sendToLead({ teamId: id, slot: 'lead', sessionId: board.leadSessionId || null, text, deliveries: items });
              if (res === false || res?.ok === false) throw err('DELIVERY_REJECTED', res?.reason || 'Tech Lead 通道拒绝投递');
            } else {
              const member = (board.members || []).find((m) => m.slot === slot);
              if (!member) throw err('UNKNOWN_MEMBER', `不是团队成员：${slot}`);
              if (!member.paneId) throw err('NO_PANE', `成员 ${slot} 没有 paneId`);
              if (typeof this.transport.sendToPane !== 'function') throw err('UNTRANSPORTABLE', '投递通道不支持成员 pane');
              const res = await this.transport.sendToPane({ teamId: id, slot, paneId: member.paneId, text, deliveries: items });
              if (res === false || res?.ok === false) throw err('DELIVERY_REJECTED', res?.reason || `pane ${member.paneId} 拒绝投递`);
            }
          } catch (e) { failure = e; }
          out.batches += 1;
          for (const d of items) {
            if (failure) {
              out.failed += 1;
              await this.inbox.markFailed(id, { eventId: d.eventId, slot, error: failure.message || String(failure), now: this.now(), maxAttempts: this.maxAttempts });
              this.log('warn', `[herdr] inbox ${id} ${d.eventId} → ${slot} 失败：${failure.message || failure}`);
            } else {
              out.delivered += 1;
              await this.inbox.markDelivered(id, { eventId: d.eventId, slot, now: this.now() });
            }
          }
        }
      }
    } finally { this._busy = false; }
    return out;
  }
  async syncBoard(board) {
    const data = await this.inbox.read(board.id);
    const have = new Set((data.deliveries || []).map((d) => `${d.eventId}|${d.slot}`));
    for (const event of board.outbox || []) {
      const missing = (event.audience || []).some((slot) => !have.has(`${event.id}|${slot}`));
      if (!missing) continue;
      try { await this.inbox.ingest(board.id, { event, slots: event.audience || [], now: this.now(), windowMs: this.windowMs }); }
      catch (e) { this.log('warn', `[herdr] inbox ${board.id} 补建 ${event.id} 失败：${e.message}`); }
    }
  }
  start(intervalMs = 2000) {
    if (this._timer) return;
    this._timer = setInterval(() => { this.tick().catch((e) => this.log('warn', '[herdr] inbox tick 失败：' + (e && e.message))); }, Math.max(100, intervalMs));
    if (typeof this._timer.unref === 'function') this._timer.unref();
    this.tick().catch((e) => this.log('warn', '[herdr] inbox 初次 tick 失败：' + (e && e.message)));
  }
  stop() { if (this._timer) { clearInterval(this._timer); this._timer = null; } }
}

export function createInboxTransport({ cli, resolveAgent, logger = null } = {}) {
  const log = (level, msg) => { try { if (logger && typeof logger[level] === 'function') logger[level](msg); } catch { /* ignore */ } };
  return {
    async sendToPane({ paneId, text }) {
      if (!cli || typeof cli.prompt !== 'function') throw err('UNTRANSPORTABLE', 'herdr CLI 不可用');
      if (!paneId) throw err('NO_PANE', '缺少 paneId');
      await cli.prompt(paneId, text);
      return { ok: true };
    },
    async sendToLead({ teamId, sessionId, text }) {
      if (!sessionId) throw err('NO_LEAD_SESSION', '该团队未记录来源 DSH 会话，无法回注 Tech Lead；可用 CLI inbox 查看');
      const agent = typeof resolveAgent === 'function' ? resolveAgent(sessionId) : null;
      if (!agent || typeof agent.followup !== 'function') throw err('NO_LEAD_SESSION', '来源 DSH 会话当前不可用，稍后重试');
      const rid = `herdr_inbox_${teamId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      try {
        // followup 可能是同步返回，也可能返回 Promise；等待它才能避免把
        // 异步失败误记为已投递，并让 worker 正常进入重试/终态流程。
        await Promise.resolve(agent.followup({ id: rid, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } }));
      } catch (e) {
        log('warn', '[herdr] inbox followup 回注失败：' + (e && e.message));
        throw err('LEAD_FOLLOWUP_FAILED', (e && e.message) || 'followup 失败');
      }
      return { ok: true };
    },
  };
}

export function createInboxService({ boards, dir = null, transport = null, now, windowMs, leaseMs, maxAttempts, batchSize, logger } = {}) {
  return new InboxService({ boards, dir, transport, now, windowMs, leaseMs, maxAttempts, batchSize, logger });
}
