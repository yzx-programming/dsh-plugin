// TaskLedger — durable JSON record of dispatched herdr tasks.
//
// Each task ties a herdr agent pane to the DSH session that dispatched it, so
// the watcher can route state-change events back to the right conversation.
// Persisted atomically to ~/.dsh/herdr/tasks.json.
//
// status machine:
//   dispatching -> working | blocked | done | failed | cancelled
//   working     -> blocked | done | failed | cancelled
//   blocked     -> working | done | failed | cancelled
//   done/failed/cancelled are terminal.
//
// herdr AgentStatus has no "failed"; the watcher maps unknown/error to failed.

import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';

const DEFAULT_FILE = join(homedir(), '.dsh', 'herdr', 'tasks.json');

export const ACTIVE_STATUSES = new Set(['dispatching', 'working', 'blocked']);
const TERMINAL = new Set(['done', 'failed', 'cancelled']);
// 值得在重载/重启后重放投递的事件类型（终态 + 等待输入）。
const REPLAY_TYPES = new Set(['done', 'failed', 'cancelled', 'blocked']);
const LEGAL = {
  dispatching: ['working', 'blocked', 'done', 'failed', 'cancelled'],
  working: ['blocked', 'done', 'failed', 'cancelled'],
  blocked: ['working', 'done', 'failed', 'cancelled'],
  done: [],
  failed: [],
  cancelled: [],
};

const now = () => Date.now();

export class TaskLedger {
  constructor({ file = DEFAULT_FILE, logger } = {}) {
    this.file = file;
    this.logger = logger || null;
    this.tasks = new Map();
    this._load();
  }

  _load() {
    try {
      const j = JSON.parse(readFileSync(this.file, 'utf8'));
      for (const t of j.tasks || []) {
        if (t && t.id) this.tasks.set(t.id, t);
      }
    } catch {
      /* first run or corrupt file: start empty */
    }
  }

  _save() {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      writeFileSync(tmp, JSON.stringify({ version: 1, tasks: [...this.tasks.values()] }, null, 1));
      renameSync(tmp, this.file);
    } catch (e) {
      if (this.logger?.warn) this.logger.warn('[herdr] ledger save failed: ' + e.message);
    }
  }

  create({ sessionId, target, paneId, workspaceId, kind, title, prompt, cwd }) {
    const id = 't' + now().toString(36) + randomBytes(3).toString('hex');
    const t = {
      id,
      sessionId: sessionId || null,
      target: target || null,
      paneId: paneId || null,
      workspaceId: workspaceId || null,
      kind: kind || 'claude',
      title: title || (prompt || '').slice(0, 60),
      prompt: prompt || '',
      cwd: cwd || null,
      status: 'dispatching',
      createdAt: now(),
      updatedAt: now(),
      lastAgentStatus: null,
      output: '',
      error: null,
      approvals: 0,
      events: [],
    };
    this.tasks.set(id, t);
    this._save();
    return t;
  }

  get(id) {
    return this.tasks.get(id) || null;
  }

  findByTarget(target) {
    for (const t of this.tasks.values()) if (t.target === target) return t;
    return null;
  }

  transition(id, status, patch = {}) {
    const t = this.tasks.get(id);
    if (!t) return null;
    const allowed = LEGAL[t.status] || [];
    if (t.status !== status && !allowed.includes(status)) {
      // Illegal jump: record but do not corrupt the machine; keep prior status.
      if (this.logger?.warn) this.logger.warn(`[herdr] illegal transition ${t.status}->${status} for ${id}`);
    }
    if (!TERMINAL.has(t.status) || t.status === status) {
      t.status = status;
    }
    t.updatedAt = now();
    Object.assign(t, patch);
    this._save();
    return t;
  }

  appendEvent(id, event) {
    const t = this.tasks.get(id);
    if (!t) return null;
    t.events = t.events || [];
    const ev = { at: now(), delivered: false, ...event };
    t.events.push(ev);
    if (t.events.length > 50) t.events = t.events.slice(-50);
    t.updatedAt = now();
    this._save();
    return ev;
  }

  // 回注成功后标记，供重启/重载后重放未投递事件（防丢回传）。
  markEventDelivered(id, at) {
    const t = this.tasks.get(id);
    if (!t) return false;
    const ev = (t.events || []).find((e) => e.at === at);
    if (!ev || ev.delivered) return false;
    ev.delivered = true;
    this._save();
    return true;
  }

  // 未投递且值得回注的事件（终态 + blocked），按任务创建序。
  undeliveredEvents() {
    const out = [];
    for (const t of this.tasks.values()) {
      for (const ev of t.events || []) {
        if (ev.delivered) continue;
        if (!REPLAY_TYPES.has(ev.type)) continue;
        out.push({ task: t, event: ev });
      }
    }
    return out.sort((a, b) => a.event.at - b.event.at);
  }

  list({ sessionId, activeOnly } = {}) {
    let arr = [...this.tasks.values()];
    if (sessionId) arr = arr.filter((t) => t.sessionId === sessionId);
    if (activeOnly) arr = arr.filter((t) => ACTIVE_STATUSES.has(t.status));
    return arr.sort((a, b) => b.createdAt - a.createdAt);
  }

  activeTasks() {
    return [...this.tasks.values()].filter((t) => ACTIVE_STATUSES.has(t.status));
  }
}
