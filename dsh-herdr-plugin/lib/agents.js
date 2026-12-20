// Shared agent-start helpers used by single dispatch, team workstations and the
// standalone `herdr-team` launcher.

import { randomBytes } from 'node:crypto';

// Herdr agent names: [a-z][a-z0-9_-]{0,31}, unique among live agents.
// left/right keep the short historical suffixes l/r; other layout slots get a
// deterministic sanitized suffix (e.g. top -> t, reviewer -> reviewer).
export function newAgentName(slot) {
  const tag = randomBytes(3).toString('hex');
  const s = String(slot || 'left').toLowerCase();
  const short = { left: 'l', right: 'r', top: 't', bottom: 'b' };
  let suffix = short[s] || s.replace(/[^a-z0-9_-]/g, '').slice(0, 8) || 'x';
  if (!/^[a-z0-9]/.test(suffix)) suffix = 's' + suffix.slice(1);
  return `ws-${tag}-${suffix}`;
}

const SHELL_NOT_READY = /shell|not an available|available shell/i;
const QWEN_READY = /输入您的消息|Type your message|Type a message|Send a message|Ask Qwen/i;
const CODEX_READY = /Ask Codex to do anything|Type a message|Send a message|输入.*消息/i;
// Qwen's TUI keeps the input box visible while a turn is running. These markers
// in the visible pane are the reliable "still busy" signal.
export const QWEN_BUSY_RE = /(?:^|\n)\s*[⠁-⣿]\s+(?:\([^\n]*esc to cancel\)|正在初始化|Initializing)/i;

// Codex blocks unattended startup on its "Hooks need review" dialog for a new
// folder. The hooks are the user's installed skills; pre-trusting the folder
// (ensureCodexTrust) handles the directory dialog and this flag skips the
// separate hook-review dialog. It is opt-in through the same autoTrust switch
// that already governs Claude's folder-trust pre-seed.
export function agentStartArgs(kind, { autoTrust = true } = {}) {
  if (String(kind || '').toLowerCase() === 'codex' && autoTrust) {
    return ['--dangerously-bypass-hook-trust'];
  }
  return [];
}

/**
 * Qwen 0.30's TUI does not reliably register through `herdr agent start` on
 * Windows (our probe stayed at a typed `& qwen` command and timed out). Launch
 * it through the pane-level `run` API instead, wait for its real input box,
 * then register the pane with Herdr's public lifecycle report so it is visible
 * in `agent list`. Prompt/send-keys/read are routed through the pane for qwen
 * in cli.js because the native agent commands reject this wrapper process group.
 */
export async function startQwenViaPane(cli, name, {
  pane, timeoutMs = 60000, sleep, logger,
} = {}) {
  const wait = typeof sleep === 'function'
    ? sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  if (typeof cli.paneRun !== 'function' || typeof cli.paneRead !== 'function') {
    throw new Error('Qwen 适配需要 Herdr pane 级接口（pane run/read）');
  }
  await cli.paneRun(pane, 'qwen');
  const deadline = Date.now() + timeoutMs;
  let screen = '';
  let lastErr = null;
  while (Date.now() < deadline) {
    await wait(500);
    try {
      screen = String(await cli.paneRead(pane, { source: 'visible', lines: 60 }) || '');
    } catch (e) {
      lastErr = e;
      continue;
    }
    if (QWEN_READY.test(screen)) {
      if (typeof cli.paneReportAgent === 'function') {
        try {
          await cli.paneReportAgent(pane, { agent: 'qwen', state: 'idle', source: 'herdr-plugin' });
        } catch (e) {
          if (logger?.warn) { try { logger.warn('[herdr] qwen lifecycle report failed: ' + ((e && e.message) || e)); } catch { /* ignore */ } }
        }
      }
      return { agent: { name, kind: 'qwen', pane_id: pane }, via: 'pane' };
    }
  }
  throw new Error('Qwen 启动超时：未出现输入界面' + (lastErr ? '：' + lastErr.message : ''));
}

/**
 * Start Codex through the pane's shell. On Windows `codex` is an npm `.cmd`
 * shim; Herdr 0.8's `agent start -- <args>` tries PowerShell Start-Process on
 * that shim and fails with "%1 is not a valid Win32 application". Running the
 * same command line inside the pane works, and Herdr still detects Codex (we
 * also report it through the public lifecycle API for a stable idle state).
 */
export async function startCodexViaPane(cli, name, {
  pane, args = ['--dangerously-bypass-hook-trust'], timeoutMs = 60000, sleep, logger,
} = {}) {
  const wait = typeof sleep === 'function'
    ? sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  if (typeof cli.paneRun !== 'function' || typeof cli.paneRead !== 'function') {
    throw new Error('Codex 适配需要 Herdr pane 级接口（pane run/read）');
  }
  // Only plugin-owned flags reach this command line; never caller prompt text.
  const flags = (Array.isArray(args) ? args : []).filter((a) => /^--[a-z0-9-]+$/i.test(String(a)));
  await cli.paneRun(pane, ['codex', ...flags].join(' '));
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    await wait(500);
    let screen = '';
    try {
      screen = String(await cli.paneRead(pane, { source: 'visible', lines: 60 }) || '');
    } catch (e) {
      lastErr = e;
      continue;
    }
    if (CODEX_READY.test(screen)) {
      if (typeof cli.paneReportAgent === 'function') {
        try {
          await cli.paneReportAgent(pane, { agent: 'codex', state: 'idle', source: 'herdr-plugin' });
        } catch (e) {
          if (logger?.warn) { try { logger.warn('[herdr] codex lifecycle report failed: ' + ((e && e.message) || e)); } catch { /* ignore */ } }
        }
      }
      return { agent: { name, kind: 'codex', pane_id: pane }, via: 'pane' };
    }
  }
  throw new Error('Codex 启动超时：未出现输入界面' + (lastErr ? '：' + lastErr.message : ''));
}

// A freshly created workspace root pane (and a freshly split pane) can take
// 1-3s to reach the shell prompt. Retry only the transient shell-not-ready
// error; all other errors (unsupported kind, auth, etc.) fail immediately.
export async function startAgentWithRetry(cli, name, {
  kind,
  pane,
  args,
  timeoutMs = 60000,
  attempts = 10,
  sleep,
  logger,
} = {}) {
  const wait = typeof sleep === 'function'
    ? sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const maxAttempts = Number.isFinite(attempts) && attempts > 0 ? Math.floor(attempts) : 10;
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      if (String(kind || '').toLowerCase() === 'qwen' && typeof cli.paneRun === 'function') {
        return await startQwenViaPane(cli, name, { pane, timeoutMs, sleep: wait, logger });
      }
      if (String(kind || '').toLowerCase() === 'codex'
        && Array.isArray(args) && args.length
        && typeof cli.paneRun === 'function' && typeof cli.paneRead === 'function') {
        return await startCodexViaPane(cli, name, { pane, args, timeoutMs, sleep: wait, logger });
      }
      const opts = { kind, pane, timeoutMs };
      if (Array.isArray(args) && args.length) opts.args = args;
      return await cli.startAgent(name, opts);
    } catch (e) {
      lastErr = e;
      const msg = (e && e.message) || '';
      if (!SHELL_NOT_READY.test(msg)) break;
      if (logger?.info) {
        try { logger.info(`[herdr] pane ${pane} shell not ready (attempt ${attempt + 1}), retrying: ${msg}`); } catch { /* ignore */ }
      }
      if (attempt < maxAttempts - 1) await wait(1000);
    }
  }
  throw lastErr || new Error(`agent ${name} failed to start`);
}
