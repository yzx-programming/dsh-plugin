// Pre-trust the dispatch working directory for Claude Code so the interactive
// "Do you trust the files in this folder?" dialog never appears in a herdr pane.
// Claude Code records per-directory trust in ~/.claude.json under
// projects[<forward-slash-path>].hasTrustDialogAccepted. In a TTY (herdr pane) an
// untrusted directory shows the dialog whose default is "No, exit"; an unattended
// dispatch would then select No and the agent exits -> dispatch fails. Seeding the
// flag before `agent start` removes the dialog deterministically.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const claudeJsonPath = () => path.join(os.homedir(), '.claude.json');
// Claude Code stores project keys with forward slashes on Windows.
const normalizeKey = (cwd) => String(cwd).replace(/\\/g, '/');

/**
 * Ensure ~/.claude.json marks `cwd` as trusted. Read-modify-write preserving all
 * other fields; never throws (a failure is reported and dispatch continues).
 * @returns {{already?:boolean, trusted?:boolean, skipped?:boolean, key?:string, reason?:string}}
 */
export function ensureClaudeTrust(cwd, { logger } = {}) {
  const log = (level, msg) => { if (logger?.[level]) { try { logger[level](msg); } catch { /* ignore */ } } };
  if (!cwd) return { skipped: true, reason: 'no cwd' };
  const key = normalizeKey(cwd);
  const file = claudeJsonPath();
  let json;
  try {
    json = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    // Missing or unreadable config: create a minimal one so trust can be recorded.
    if (e && e.code === 'ENOENT') json = {};
    else { log('warn', '[herdr] trust: cannot read ~/.claude.json: ' + e.message); return { skipped: true, reason: e.message }; }
  }
  if (!json || typeof json !== 'object') json = {};
  if (!json.projects || typeof json.projects !== 'object') json.projects = {};
  const entry = json.projects[key];
  if (entry && entry.hasTrustDialogAccepted === true) return { already: true, key };
  json.projects[key] = { ...(entry || {}), hasTrustDialogAccepted: true };
  try {
    const tmp = file + '.herdr-tmp';
    fs.writeFileSync(tmp, JSON.stringify(json, null, 2));
    fs.renameSync(tmp, file);
  } catch (e) {
    log('warn', '[herdr] trust: cannot write ~/.claude.json: ' + e.message);
    return { skipped: true, reason: e.message };
  }
  log('info', '[herdr] trust: pre-trusted ' + key);
  return { trusted: true, key };
}