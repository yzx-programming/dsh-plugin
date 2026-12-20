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

// A freshly created workspace root pane (and a freshly split pane) can take
// 1-3s to reach the shell prompt. Retry only the transient shell-not-ready
// error; all other errors (unsupported kind, auth, etc.) fail immediately.
export async function startAgentWithRetry(cli, name, {
  kind,
  pane,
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
      return await cli.startAgent(name, { kind, pane, timeoutMs });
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
