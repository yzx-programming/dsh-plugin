// ServerManager — three-state lifecycle for the herdr server.
//
// states: unknown -> (probe) -> running | stopped | denied | missing
//         stopped -> (start) -> starting -> running | stopped
//
// Safety: the plugin only stops a server IT started (selfStarted). A server the
// user already runs is never killed. `denied` means the DSH sandbox blocks the
// herdr socket (needs danger-full-access); `missing` means no herdr executable.

import { spawn } from 'node:child_process';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ServerManager {
  constructor(cli, { logger } = {}) {
    this.cli = cli;
    this.logger = logger || null;
    this.state = 'unknown';
    this.info = null;
    this.error = null;
    this.selfStarted = false;
    this._starting = null;
  }

  _log(level, msg) {
    if (this.logger && typeof this.logger[level] === 'function') {
      try { this.logger[level](msg); } catch { /* ignore */ }
    }
  }

  async probe() {
    try {
      const s = await this.cli.statusServer();
      this.info = s;
      this.error = null;
      this.state = s && s.running ? 'running' : 'stopped';
    } catch (e) {
      this.info = null;
      this.error = e.message;
      if (e.code === 'PIPE_DENIED') this.state = 'denied';
      else if (e.code === 'NO_EXE') this.state = 'missing';
      else this.state = 'stopped';
    }
    return this.state;
  }

  async ensureRunning({ autoStart = false } = {}) {
    const st = await this.probe();
    if (st === 'running') return { ok: true, state: 'running', info: this.info, selfStarted: this.selfStarted };
    if (st === 'denied') return { ok: false, state: 'denied', error: this.error };
    if (st === 'missing') return { ok: false, state: 'missing', error: 'herdr executable not found' };
    if (!autoStart) return { ok: false, state: 'stopped' };
    return this.start();
  }

  async start() {
    if (this._starting) return this._starting;
    this._starting = (async () => {
      const st = await this.probe();
      if (st === 'running') return { ok: true, state: 'running', info: this.info, selfStarted: this.selfStarted };
      if (st === 'denied' || st === 'missing') return { ok: false, state: st, error: this.error };
      this.state = 'starting';
      this._log('info', '[herdr] starting server (detached)');
      try {
        const exe = await this.cli.resolveExe();
        const child = spawn(exe, ['server'], { detached: true, stdio: 'ignore', windowsHide: true });
        child.unref();
        this.selfStarted = true;
      } catch (e) {
        this.state = 'stopped';
        this.error = e.message;
        return { ok: false, state: 'stopped', error: e.message };
      }
      for (let i = 0; i < 40; i++) {
        await sleep(500);
        const s = await this.probe();
        if (s === 'running') {
          this._log('info', '[herdr] server running');
          return { ok: true, state: 'running', info: this.info, selfStarted: true };
        }
        if (s === 'denied') return { ok: false, state: 'denied', error: this.error };
      }
      this.state = 'stopped';
      this.error = 'server did not come up within 20s';
      return { ok: false, state: 'stopped', error: this.error };
    })();
    try {
      return await this._starting;
    } finally {
      this._starting = null;
    }
  }

  async stop() {
    if (!this.selfStarted) {
      return { ok: false, error: 'server was not started by the plugin; refusing to stop a user-owned server' };
    }
    try {
      await this.cli.run(['server', 'stop'], { timeoutMs: 15000 });
    } catch (e) {
      return { ok: false, error: e.message };
    }
    this.selfStarted = false;
    this.state = 'stopped';
    this.info = null;
    return { ok: true, state: 'stopped' };
  }

  snapshotState() {
    return { state: this.state, info: this.info, error: this.error, selfStarted: this.selfStarted };
  }
}
