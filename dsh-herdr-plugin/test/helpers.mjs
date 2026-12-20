import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function tempDir(prefix = 'herdr-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export class FakeCli {
  constructor() {
    this.calls = [];
    this.seq = 0;
    this.splitSeq = 0;
    this.agents = [];
    this.outputs = {};
    this.fail = {};
    this.failStartAt = 0;
    this.failPromptAt = 0;
    this.failPromptTargets = new Map();
  }

  async workspaceCreate(args) {
    this.calls.push(['workspaceCreate', args]);
    if (this.fail.workspaceCreate) throw new Error(this.fail.workspaceCreate);
    this.seq += 1;
    const paneId = `pane-root-${this.seq}`;
    const workspaceId = `workspace-${this.seq}`;
    return {
      root_pane: { pane_id: paneId },
      workspace: { workspace_id: workspaceId },
      tab: { tab_id: `tab-${this.seq}` },
    };
  }

  async paneSplit(args) {
    this.calls.push(['paneSplit', args]);
    if (this.fail.paneSplit) throw new Error(this.fail.paneSplit);
    this.splitSeq += 1;
    return { pane: { pane_id: `pane-split-${this.splitSeq}` } };
  }

  async startAgent(name, args) {
    this.calls.push(['startAgent', { name, ...args }]);
    const n = this.calls.filter((c) => c[0] === 'startAgent').length;
    if (this.failStartAt && n === this.failStartAt) throw new Error('start failed at ' + n);
    if (this.fail.startAgent) throw new Error(this.fail.startAgent);
    return { agent: { name } };
  }

  async prompt(target, text) {
    this.calls.push(['prompt', { target, text }]);
    const n = this.calls.filter((c) => c[0] === 'prompt').length;
    if (this.failPromptAt && n === this.failPromptAt) throw new Error('prompt failed at ' + n);
    if (this.failPromptTargets.has(target)) throw new Error(this.failPromptTargets.get(target));
    return { ok: true };
  }

  async workspaceClose(id) {
    this.calls.push(['workspaceClose', { id }]);
    if (this.fail.workspaceClose) throw new Error(this.fail.workspaceClose);
    return { ok: true };
  }

  async listAgents() {
    this.calls.push(['listAgents']);
    if (this.fail.listAgents) throw new Error(this.fail.listAgents);
    return this.agents;
  }

  async readAgent(target, opts) {
    this.calls.push(['readAgent', { target, opts }]);
    if (this.fail.readAgent) throw new Error(this.fail.readAgent);
    return this.outputs[target] ?? `output for ${target}`;
  }

  count(name) {
    return this.calls.filter((c) => c[0] === name).length;
  }

  named(name) {
    return this.calls.filter((c) => c[0] === name).map((c) => c[1]);
  }
}

export class FakeServer {
  constructor(state = 'running') {
    this.state = state;
    this.calls = [];
  }

  async ensureRunning(opts = {}) {
    this.calls.push(opts);
    if (this.state === 'running') return { ok: true, state: 'running' };
    return { ok: false, state: this.state, error: this.state === 'denied' ? 'access is denied' : '' };
  }

  async probe() {
    return this.state;
  }

  snapshotState() {
    return { state: this.state, selfStarted: false, info: null };
  }
}

export function makeWatcher() {
  return {
    starts: 0,
    stops: 0,
    start() { this.starts += 1; },
    stop() { this.stops += 1; },
  };
}

export const quietLogger = {
  info() {}, warn() {}, error() {}, log() {}, debug() {},
};
