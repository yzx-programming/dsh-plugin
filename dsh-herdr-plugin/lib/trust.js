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

const codexConfigPath = () => path.join(os.homedir(), '.codex', 'config.toml');
// Codex stores project keys as lowercase Windows paths with backslashes.
const normalizeCodexKey = (cwd) => String(cwd).trim().replace(/\//g, '\\').toLowerCase();
const codexProjectHeader = (line) => {
  const m = /^\s*\[projects\.(['"])(.*?)\1\]\s*(?:#.*)?$/.exec(line);
  return m ? m[2] : null;
};
const tomlProjectKey = (key) => (key.includes("'") ? JSON.stringify(key) : `'${key}'`);

/**
 * Ensure the Codex config trusts `cwd`. Codex records this as
 * [projects.'<lowercase windows path>'] trust_level = "trusted". Edit only the
 * matching table and write atomically; never throws (failures are logged).
 * @returns {{already?:boolean, trusted?:boolean, skipped?:boolean, key?:string, reason?:string}}
 */
export function ensureCodexTrust(cwd, { logger, file = codexConfigPath() } = {}) {
  const log = (level, msg) => { if (logger?.[level]) { try { logger[level](msg); } catch { /* ignore */ } } };
  if (!cwd) return { skipped: true, reason: 'no cwd' };
  const key = normalizeCodexKey(cwd);
  if (!key || /[\r\n]/.test(key)) return { skipped: true, reason: 'invalid cwd' };
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (!e || e.code !== 'ENOENT') {
      log('warn', '[herdr] trust: cannot read ~/.codex/config.toml: ' + e.message);
      return { skipped: true, reason: e.message };
    }
  }
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw ? raw.split(/\r?\n/) : [];
  const idx = lines.findIndex((line) => {
    const k = codexProjectHeader(line);
    return k != null && k.toLowerCase() === key.toLowerCase();
  });
  if (idx >= 0) {
    let end = idx + 1;
    while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
    let valueIdx = -1;
    let trusted = false;
    for (let i = idx + 1; i < end; i++) {
      if (/^\s*trust_level\s*=/.test(lines[i])) {
        valueIdx = i;
        trusted = /^\s*trust_level\s*=\s*["']trusted["']\s*(?:#.*)?$/.test(lines[i]);
        break;
      }
    }
    if (trusted) return { already: true, key };
    if (valueIdx >= 0) lines[valueIdx] = 'trust_level = "trusted"';
    else {
      // Insert before trailing blank separators so the next table stays separated.
      let insert = end;
      while (insert > idx + 1 && lines[insert - 1].trim() === '') insert--;
      lines.splice(insert, 0, 'trust_level = "trusted"');
    }
  } else {
    if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
    lines.push(`[projects.${tomlProjectKey(key)}]`, 'trust_level = "trusted"', '');
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.herdr-tmp';
    fs.writeFileSync(tmp, lines.join(eol));
    fs.renameSync(tmp, file);
  } catch (e) {
    log('warn', '[herdr] trust: cannot write ~/.codex/config.toml: ' + e.message);
    return { skipped: true, reason: e.message };
  }
  log('info', '[herdr] trust: pre-trusted codex ' + key);
  return { trusted: true, key };
}

/**
 * Pre-trust a working directory for an agent kind that supports folder trust.
 * Claude: ~/.claude.json; Codex: ~/.codex/config.toml; others: no-op.
 */
export function ensureAgentTrust(cwd, { kind = 'claude', logger } = {}) {
  const k = String(kind || '').toLowerCase();
  if (k === 'claude') return ensureClaudeTrust(cwd, { logger });
  if (k === 'codex') return ensureCodexTrust(cwd, { logger });
  return { skipped: true, reason: `kind ${k || 'unknown'} has no folder trust` };
}
