// Watcher — polls the herdr agent roster while tasks are active and emits
// state-change events back to the dispatching DSH session.
//
// herdr's CLI has no streaming `events` command (events.subscribe is RPC-only),
// so we poll `agent list`. Polling is cheap and was verified in M0. The emit
// callback is wired by index.js to agent.followup() on the origin session, so
// the origin LLM continues orchestration (surfacing approvals, reporting done).
//
// AgentStatus mapping (herdr has no "failed"):
//   working -> task working
//   blocked -> task blocked + emit (needs approval/input)
//   done    -> task done + emit
//   idle    -> task done + emit ONLY if the task was already working/blocked
//   unknown -> transient; after 3 consecutive misses the pane is treated lost

import { QWEN_BUSY_RE } from './agents.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Watcher {
  constructor({ cli, ledger, emit, intervalMs = 2500, logger } = {}) {
    this.cli = cli;
    this.ledger = ledger;
    this.emit = emit || (() => {});
    this.intervalMs = intervalMs;
    this.logger = logger || null;
    this._running = false;
    this._timer = null;
    this._misses = new Map();
    this._polling = false;
    this._fails = 0; // 连续 listAgents 失败次数（server 宕机退避用）
  }

  _log(level, msg) {
    if (this.logger && typeof this.logger[level] === 'function') {
      try { this.logger[level](msg); } catch { /* ignore */ }
    }
  }

  start() {
    if (this._running) return;
    this._running = true;
    this._tick();
  }

  stop() {
    this._running = false;
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
  }

  async _tick() {
    if (!this._running) return;
    if (!this._polling) {
      this._polling = true;
      try {
        await this._poll();
      } catch (e) {
        this._log('warn', '[herdr] watcher poll error: ' + (e && e.message));
      } finally {
        this._polling = false;
      }
    }
    if (!this._running) return;
    const active = this.ledger.activeTasks().length;
    // server 连续不可达时退避（×4），避免宕机期间高频空 poll。
    const backoff = this._fails >= 3 ? 4 : 1;
    const delay = (active ? this.intervalMs : this.intervalMs * 4) * backoff;
    this._timer = setTimeout(() => this._tick(), delay);
    if (this._timer.unref) this._timer.unref();
  }

  async _read(t) {
    try {
      const out = await this.cli.readAgent(t.target, { source: 'recent-unwrapped', lines: 80 });
      return String(out || '').slice(-4000);
    } catch {
      return '';
    }
  }

  async _poll() {
    const active = this.ledger.activeTasks();
    if (!active.length) return;
    let agents;
    try {
      agents = await this.cli.listAgents();
      this._fails = 0;
    } catch (e) {
      // Server unreachable: do not flip tasks; back off via _fails in _tick.
      this._fails++;
      this._log('warn', '[herdr] watcher cannot list agents: ' + (e && e.code));
      return;
    }
    const byTarget = new Map();
    for (const a of agents) if (a && a.pane_id) byTarget.set(a.pane_id, a);

    for (const t of active) {
      if (t.kind === 'qwen') {
        // Qwen runs through the pane transport and Herdr only knows the idle
        // state registered at startup. Read its TUI spinner directly: while it
        // is visible the turn is running; once it disappears the turn is done.
        let screen = '';
        if (typeof this.cli.paneRead !== 'function') continue;
        try {
          screen = String(await this.cli.paneRead(t.target, { source: 'visible', lines: 80 }) || '');
        } catch (e) {
          this._log('warn', '[herdr] watcher cannot read qwen pane: ' + ((e && e.message) || e));
          continue;
        }
        if (QWEN_BUSY_RE.test(screen)) {
          if (t.lastAgentStatus !== 'working') {
            this.ledger.transition(t.id, 'working', { lastAgentStatus: 'working' });
          }
        } else if (t.lastAgentStatus === 'working') {
          const output = screen.slice(-6000);
          this.ledger.transition(t.id, 'done', { lastAgentStatus: 'idle' });
          this.ledger.transition(t.id, 'done', { output });
          this.emit(t, { type: 'done', output });
        }
        continue;
      }
      const a = byTarget.get(t.target);
      if (!a) {
        const n = (this._misses.get(t.id) || 0) + 1;
        this._misses.set(t.id, n);
        if (n >= 3) {
          this._misses.delete(t.id);
          this.ledger.transition(t.id, 'failed', { error: 'agent pane disappeared from herdr' });
          this.emit(t, { type: 'failed', reason: 'agent pane disappeared from herdr' });
        }
        continue;
      }
      this._misses.set(t.id, 0);
      const st = a.agent_status;
      const prev = t.lastAgentStatus;
      if (st === prev) continue;

      if (st === 'working') {
        this.ledger.transition(t.id, 'working', { lastAgentStatus: st });
      } else if (st === 'blocked') {
        this.ledger.transition(t.id, 'blocked', { lastAgentStatus: st });
        const output = await this._read(t);
        this.ledger.transition(t.id, 'blocked', { output });
        this.emit(t, { type: 'blocked', output });
      } else if (st === 'done') {
        this.ledger.transition(t.id, 'done', { lastAgentStatus: st });
        const output = await this._read(t);
        this.ledger.transition(t.id, 'done', { output });
        this.emit(t, { type: 'done', output });
      } else if (st === 'idle') {
        // idle == finished its turn, but only conclude if it had been active.
        if (t.status === 'working' || t.status === 'blocked' || prev === 'working' || prev === 'blocked') {
          this.ledger.transition(t.id, 'done', { lastAgentStatus: st });
          const output = await this._read(t);
          this.ledger.transition(t.id, 'done', { output });
          this.emit(t, { type: 'done', output });
        } else {
          this.ledger.transition(t.id, t.status, { lastAgentStatus: st });
        }
      } else if (st === 'unknown') {
        this.ledger.transition(t.id, t.status, { lastAgentStatus: st });
      }
    }
  }
}
