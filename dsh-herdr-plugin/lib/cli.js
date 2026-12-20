// CliTransport — short-lived request/response calls to the herdr CLI.
//
// herdr exposes a socket API; the CLI is a thin client over it. Each call here
// spawns `herdr <args>`, captures stdout, and unwraps the JSON envelope
// `{id, result}` / `{id, error:{code,message}}`. Text commands (agent read)
// return raw stdout. No long-lived process is held open by this module.
//
// NOTE: herdr's named-pipe/socket access is denied under the DSH workspace
// sandbox (Windows error 5). These calls therefore require the session to run
// with danger-full-access (verified in M0). The plugin does not escalate on its
// own; it surfaces a clear error if the pipe is unreachable.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const execFileAsync = promisify(execFile);

export class HerdrError extends Error {
  constructor(code, message, args) {
    super(message);
    this.name = 'HerdrError';
    this.code = code;
    this.args = args;
  }
}

function tryParse(text) {
  if (typeof text !== 'string') return undefined;
  const t = text.trim();
  if (!t || (t[0] !== '{' && t[0] !== '[')) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

function defaultExePath() {
  const local = process.env.LOCALAPPDATA;
  if (local) return join(local, 'Programs', 'Herdr', 'bin', 'herdr.exe');
  return 'herdr';
}

export class HerdrCli {
  constructor({ exePath, timeoutMs = 30000, logger } = {}) {
    this._exePath = exePath || null;
    this.timeoutMs = timeoutMs;
    this.logger = logger || null;
    this._resolved = null;
  }

  async resolveExe() {
    if (this._resolved) return this._resolved;
    const candidates = [];
    if (this._exePath) candidates.push(this._exePath);
    if (process.env.HERDR_EXE) candidates.push(process.env.HERDR_EXE);
    candidates.push(defaultExePath());
    for (const c of candidates) {
      if (c && c !== 'herdr' && existsSync(c)) {
        this._resolved = c;
        return c;
      }
    }
    // Fall back to PATH resolution (execFile resolves `herdr` via PATH).
    this._resolved = 'herdr';
    return this._resolved;
  }

  _log(level, msg) {
    if (this.logger && typeof this.logger[level] === 'function') {
      try { this.logger[level](msg); } catch { /* ignore */ }
    }
  }

  async run(args, opts = {}) {
    const timeoutMs = opts.timeoutMs || this.timeoutMs;
    const raw = opts.raw === true;
    const exe = await this.resolveExe();
    let stdout = '';
    let stderr = '';
    try {
      const r = await execFileAsync(exe, args, {
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      });
      stdout = r.stdout || '';
      stderr = r.stderr || '';
    } catch (e) {
      stdout = e.stdout || '';
      stderr = e.stderr || '';
      // herdr 失败时把 JSON 错误信封写到 stderr（成功结果走 stdout），两边都要解析，
      // 否则上层拿不到 agent_not_ready 等稳定错误码。
      const env = tryParse(stdout) || tryParse(stderr);
      if (env && env.error) {
        throw new HerdrError(env.error.code || 'CLI_ERROR', env.error.message || 'herdr error', args);
      }
      if (e.killed || e.signal === 'SIGTERM') {
        throw new HerdrError('TIMEOUT', `herdr ${args.join(' ')} timed out after ${timeoutMs}ms`, args);
      }
      if (e.code === 'ENOENT') {
        throw new HerdrError('NO_EXE', `herdr executable not found: ${exe}`, args);
      }
      const detail = (stderr || stdout || e.message || '').toString().trim().slice(0, 600);
      // Windows error 5 on the named pipe == sandbox confinement.
      if (/access is denied|拒绝访问|error 5|os error 5/i.test(detail)) {
        throw new HerdrError('PIPE_DENIED',
          'herdr socket access denied. The DSH session must run with danger-full-access for herdr control. ' + detail, args);
      }
      throw new HerdrError('CLI_ERROR', detail || `herdr ${args.join(' ')} failed`, args);
    }
    if (raw) return stdout;
    const parsed = tryParse(stdout);
    if (parsed === undefined) return stdout.trim();
    if (parsed && parsed.error) {
      throw new HerdrError(parsed.error.code || 'CLI_ERROR', parsed.error.message || 'herdr error', args);
    }
    if (parsed && Object.prototype.hasOwnProperty.call(parsed, 'result')) return parsed.result;
    return parsed;
  }

  // --- server / status ---
  statusServer() {
    return this.run(['status', 'server', '--json'], { timeoutMs: 12000 });
  }

  // Returns the unwrapped result: { snapshot: { agents, layouts, focused_* } }.
  snapshot() {
    return this.run(['api', 'snapshot'], { timeoutMs: 15000 });
  }

  // --- agents ---
  async listAgents() {
    const r = await this.run(['agent', 'list']);
    if (Array.isArray(r)) return r;
    if (r && Array.isArray(r.agents)) return r.agents;
    return [];
  }

  getAgent(target) {
    return this.run(['agent', 'get', target]);
  }

  async readAgent(target, { source, lines, format } = {}) {
    const args = ['agent', 'read', target];
    if (source) args.push('--source', source);
    if (lines != null) args.push('--lines', String(lines));
    if (format) args.push('--format', format);
    try {
      return await this.run(args, { raw: true, timeoutMs: 20000 });
    } catch (e) {
      if (await this._isQwenPane(target)) {
        return this.paneRead(target, { source: source || 'visible', lines: lines ?? 80 });
      }
      throw e;
    }
  }

  async _agentKind(target) {
    try {
      const r = await this.getAgent(target);
      const kind = r?.agent?.agent ?? r?.agent;
      return String(kind || '').toLowerCase();
    } catch {
      return '';
    }
  }

  async _isQwenPane(target) {
    return (await this._agentKind(target)) === 'qwen';
  }

  async prompt(target, text, { wait, until, timeoutMs } = {}) {
    const args = ['agent', 'prompt', target, text];
    if (wait) args.push('--wait');
    if (until) args.push('--until', until);
    if (timeoutMs != null) args.push('--timeout', String(timeoutMs));
    // A --wait prompt can block for a long time; give the CLI headroom.
    try {
      const out = await this.run(args, { timeoutMs: wait ? Math.max(timeoutMs || 0, 600000) + 5000 : 30000 });
      // Herdr 0.8 types the prompt into Codex but does not submit it. Press
      // Enter once (an empty Enter on an already-submitted input is inert).
      if (await this._agentKind(target) === 'codex') {
        await this.sendKeys(target, ['Enter']);
      }
      return out;
    } catch (e) {
      // Qwen is a reported pane agent whose TUI runs in a child process group;
      // Herdr's native prompt rejects it as "no longer foreground". Deliver via
      // the pane's own input instead (verified against Qwen 0.30.8).
      if (e?.code === 'agent_not_ready' && /foreground process|not an active named/i.test(e.message || '')
        && await this._isQwenPane(target)) {
        await this.paneSendText(target, text);
        await this.paneSendKeys(target, ['Enter']);
        // Give the TUI a moment to paint its spinner before callers start the
        // watcher, otherwise a fast first poll could mistake idle for done.
        const busy = /(?:^|\n)\s*[⠁-⣿]\s+(?:\([^\n]*esc to cancel\)|正在初始化|Initializing)/i;
        for (let i = 0; i < 20; i++) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          try {
            if (busy.test(await this.paneRead(target, { source: 'visible', lines: 60 }))) break;
          } catch { /* screen may repaint */ }
        }
        return { ok: true, transport: 'pane' };
      }
      throw e;
    }
  }

  waitAgent(target, { until, timeoutMs } = {}) {
    const args = ['agent', 'wait', target];
    if (until) args.push('--until', until);
    if (timeoutMs != null) args.push('--timeout', String(timeoutMs));
    return this.run(args, { timeoutMs: (timeoutMs || 600000) + 5000 });
  }

  async sendKeys(target, keys) {
    const list = Array.isArray(keys) ? keys : [keys];
    try {
      return await this.run(['agent', 'send-keys', target, ...list]);
    } catch (e) {
      if (e?.code === 'agent_not_ready' && /foreground process|not an active named/i.test(e.message || '')
        && await this._isQwenPane(target)) {
        return this.paneSendKeys(target, list);
      }
      throw e;
    }
  }

  startAgent(name, { kind, pane, timeoutMs, args } = {}) {
    const a = ['agent', 'start', name, '--kind', kind, '--pane', pane];
    if (timeoutMs != null) a.push('--timeout', String(timeoutMs));
    if (Array.isArray(args) && args.length) a.push('--', ...args);
    return this.run(a, { timeoutMs: (timeoutMs || 30000) + 10000 });
  }

  renameAgent(target, name) {
    return this.run(['agent', 'rename', target, name]);
  }

  // Focus a live agent inside Herdr (does not force the OS window foreground).
  agentFocus(target) {
    return this.run(['agent', 'focus', target]);
  }

  // --- panes ---
  paneSplit({ pane, direction, ratio, cwd, env, focus = false } = {}) {
    const args = ['pane', 'split'];
    if (pane) args.push('--pane', pane);
    if (direction) args.push('--direction', direction);
    if (ratio != null) args.push('--ratio', String(ratio));
    if (cwd) args.push('--cwd', cwd);
    if (env) for (const [k, v] of Object.entries(env)) args.push('--env', `${k}=${v}`);
    // 显式传焦点标志：工位与调度是后台开摊，默认不抢用户焦点。
    args.push(focus === true ? '--focus' : '--no-focus');
    return this.run(args);
  }

  // --- workspaces (preferred isolation: a dedicated workspace per task) ---
  // Returns { root_pane:{pane_id,...}, workspace:{workspace_id,label,...}, tab, type }.
  workspaceCreate({ cwd, label, env, focus } = {}) {
    const args = ['workspace', 'create'];
    if (cwd) args.push('--cwd', cwd);
    if (label) args.push('--label', label);
    if (env) for (const [k, v] of Object.entries(env)) args.push('--env', `${k}=${v}`);
    args.push(focus ? '--focus' : '--no-focus');
    return this.run(args);
  }

  workspaceClose(workspaceId) {
    return this.run(['workspace', 'close', workspaceId]);
  }

  workspaceList() {
    return this.run(['workspace', 'list']);
  }

  paneRun(pane, cmd) {
    return this.run(['pane', 'run', pane, cmd]);
  }

  paneRead(pane, { source = 'visible', lines = 60, format = 'text' } = {}) {
    const args = ['pane', 'read', pane, '--source', source, '--lines', String(lines)];
    if (format) args.push('--format', format);
    return this.run(args, { raw: true, timeoutMs: 15000 });
  }

  paneSendText(pane, text) {
    return this.run(['pane', 'send-text', pane, String(text)], { timeoutMs: 20000 });
  }

  paneSendKeys(pane, keys) {
    const list = Array.isArray(keys) ? keys : [keys];
    return this.run(['pane', 'send-keys', pane, ...list], { timeoutMs: 15000 });
  }

  paneReportAgent(pane, {
    agent = 'qwen', state = 'idle', source = 'herdr-plugin', message,
  } = {}) {
    const args = ['pane', 'report-agent', pane, '--source', source, '--agent', agent, '--state', state];
    if (message) args.push('--message', String(message));
    return this.run(args, { timeoutMs: 15000 });
  }

  paneClose(pane) {
    return this.run(['pane', 'close', pane]);
  }
}
