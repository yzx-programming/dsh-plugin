import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentStartArgs, startAgentWithRetry } from '../lib/agents.js';
import { HerdrCli, HerdrError } from '../lib/cli.js';
import { TaskLedger } from '../lib/ledger.js';
import { ensureAgentTrust, ensureCodexTrust } from '../lib/trust.js';
import { Watcher } from '../lib/watcher.js';
import { tempDir, quietLogger } from './helpers.mjs';

test('Codex folder trust: append, update and idempotent TOML edits', () => {
  const dir = tempDir('herdr-codex-');
  const file = join(dir, 'config.toml');
  const original = [
    'model = "gpt-5"',
    '',
    '[projects."C:\\Old\\Done"]',
    'trust_level = "trusted"',
    '',
    '[projects.\'C:\\Other\']',
    'trust_level = "untrusted"',
    'model = "keep-me"',
    '',
    '[mcp_servers.keep]',
    'command = "node"',
    '',
  ].join('\n');
  writeFileSync(file, original);

  const cwd = 'C:\\Work\\Mixed Case';
  const first = ensureCodexTrust(cwd, { file });
  assert.equal(first.trusted, true);
  assert.equal(first.key, 'c:\\work\\mixed case');
  const after = readFileSync(file, 'utf8');
  assert.match(after, /\[projects\."C:\\Old\\Done"\]\r?\ntrust_level = "trusted"/);
  assert.match(after, /\[mcp_servers\.keep\]\r?\ncommand = "node"/);
  assert.match(after, /\[projects\.'c:\\work\\mixed case'\]\r?\ntrust_level = "trusted"/);

  const again = ensureCodexTrust(cwd, { file });
  assert.equal(again.already, true);
  assert.equal(readFileSync(file, 'utf8'), after);

  const other = ensureCodexTrust('C:/Other', { file });
  assert.equal(other.trusted, true);
  const updated = readFileSync(file, 'utf8');
  assert.match(updated, /\[projects\.'C:\\Other'\]\r?\ntrust_level = "trusted"\r?\nmodel = "keep-me"/);
  assert.match(updated, /\[projects\.'c:\\work\\mixed case'\]\r?\ntrust_level = "trusted"/);
  assert.equal(ensureAgentTrust(cwd, { kind: 'qwen' }).skipped, true);
});

test('specialist start arguments and retry forwarding', async () => {
  assert.deepEqual(agentStartArgs('codex'), ['--dangerously-bypass-hook-trust']);
  assert.deepEqual(agentStartArgs('codex', { autoTrust: false }), []);
  assert.deepEqual(agentStartArgs('claude'), []);
  assert.deepEqual(agentStartArgs('qwen'), []);

  const seen = [];
  const cli = {
    async startAgent(name, opts) {
      seen.push([name, opts]);
      return { ok: true };
    },
  };
  await startAgentWithRetry(cli, 'ws-codex', {
    kind: 'codex', pane: 'pane-1', args: ['--dangerously-bypass-hook-trust'], sleep: async () => {},
  });
  assert.deepEqual(seen, [
    ['ws-codex', { kind: 'codex', pane: 'pane-1', timeoutMs: 60000, args: ['--dangerously-bypass-hook-trust'] }],
  ]);
});

test('Qwen startup uses pane run/read, reports lifecycle and never calls native startAgent', async () => {
  const calls = [];
  const cli = {
    async paneRun(pane, cmd) { calls.push(['run', pane, cmd]); },
    async paneRead(pane, opts) {
      calls.push(['read', pane, opts]);
      return '欢迎\n> 输入您的消息或 @ 文件路径\n➜ project · deepseek-flash\n';
    },
    async paneReportAgent(pane, opts) { calls.push(['report', pane, opts]); },
    async startAgent() { calls.push(['native-start']); throw new Error('must not run'); },
  };
  const started = await startAgentWithRetry(cli, 'ws-qwen', {
    kind: 'qwen', pane: 'pane-q', sleep: async () => {}, attempts: 2,
  });
  assert.deepEqual(started, { agent: { name: 'ws-qwen', kind: 'qwen', pane_id: 'pane-q' }, via: 'pane' });
  assert.deepEqual(calls.map((c) => c[0]), ['run', 'read', 'report']);
  assert.deepEqual(calls[0], ['run', 'pane-q', 'qwen']);
  assert.equal(calls[1][2].source, 'visible');
  assert.equal(calls[2][2].agent, 'qwen');
  assert.equal(calls[2][2].state, 'idle');
});

test('Codex startup uses pane transport on Windows and submits only internal trust flags', async () => {
  const calls = [];
  const cli = {
    async paneRun(pane, cmd) { calls.push(['run', pane, cmd]); },
    async paneRead(pane, opts) {
      calls.push(['read', pane, opts]);
      return 'OpenAI Codex (v0.179.0)\n› Ask Codex to do anything\n';
    },
    async paneReportAgent(pane, opts) { calls.push(['report', pane, opts]); },
    async startAgent() { calls.push(['native-start']); throw new Error('must not run'); },
  };
  const started = await startAgentWithRetry(cli, 'ws-codex', {
    kind: 'codex', pane: 'pane-c', attempts: 2, sleep: async () => {},
    args: ['--dangerously-bypass-hook-trust', 'not-a-flag; echo injected'],
  });
  assert.deepEqual(started, { agent: { name: 'ws-codex', kind: 'codex', pane_id: 'pane-c' }, via: 'pane' });
  assert.deepEqual(calls.map((c) => c[0]), ['run', 'read', 'report']);
  assert.deepEqual(calls[0], ['run', 'pane-c', 'codex --dangerously-bypass-hook-trust']);
  assert.equal(calls[1][2].source, 'visible');
  assert.deepEqual(calls[2][2], { agent: 'codex', state: 'idle', source: 'herdr-plugin' });
});

test('Qwen watcher: spinner means working, visible idle screen completes and emits output', async () => {
  const dir = tempDir('herdr-qwen-');
  const ledger = new TaskLedger({ file: join(dir, 'tasks.json'), logger: quietLogger });
  const task = ledger.create({ sessionId: 's', target: 'pane-q', kind: 'qwen', title: 'q', prompt: 'do it' });
  ledger.transition(task.id, 'working', { lastAgentStatus: 'working' });
  const frames = [
    '⠸ (1s · esc to cancel)\n正在工作',
    '完成结果 QWEN_OK\n> 输入您的消息或 @ 文件路径',
  ];
  const emitted = [];
  const cli = {
    async listAgents() { return []; },
    async paneRead() { return frames.shift() || ''; },
  };
  const watcher = new Watcher({ cli, ledger, emit: (t, event) => emitted.push([t.id, event]) });

  await watcher._poll();
  assert.equal(ledger.get(task.id).status, 'working');
  assert.equal(ledger.get(task.id).lastAgentStatus, 'working');

  await watcher._poll();
  const done = ledger.get(task.id);
  assert.equal(done.status, 'done');
  assert.equal(done.lastAgentStatus, 'idle');
  assert.match(done.output, /QWEN_OK/);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0][0], task.id);
  assert.equal(emitted[0][1].type, 'done');
});

test('HerdrCli: pane transport fallback for Qwen prompt/send-keys/read', async () => {
  const cli = Object.create(HerdrCli.prototype);
  const calls = [];
  let readCount = 0;
  cli.run = async (args) => {
    calls.push(args);
    if (args[0] === 'agent' && args[1] === 'get') return { agent: { agent: 'qwen', pane_id: 'pane-q' } };
    if (args[0] === 'agent' && (args[1] === 'prompt' || args[1] === 'send-keys' || args[1] === 'read')) {
      throw new HerdrError('agent_not_ready', 'agent pane-q is no longer the pane foreground process');
    }
    if (args[0] === 'pane' && args[1] === 'read') {
      readCount += 1;
      return '一声 ok\n⠸ (1s · esc to cancel)\n';
    }
    return { ok: true };
  };

  assert.deepEqual(await cli.prompt('pane-q', 'hello world'), { ok: true, transport: 'pane' });
  assert.equal(readCount, 1);
  assert.ok(calls.some((a) => a.join(' ') === 'pane send-text pane-q hello world'));
  assert.ok(calls.some((a) => a.join(' ') === 'pane send-keys pane-q Enter'));

  assert.deepEqual(await cli.sendKeys('pane-q', ['Enter']), { ok: true });
  assert.equal(await cli.readAgent('pane-q', { source: 'visible', lines: 30 }), '一声 ok\n⠸ (1s · esc to cancel)\n');
  assert.ok(calls.filter((a) => a[0] === 'pane' && a[1] === 'send-keys').length >= 2);
});

test('HerdrCli: Codex prompt is submitted with Enter after native agent prompt', async () => {
  const cli = Object.create(HerdrCli.prototype);
  const calls = [];
  cli.run = async (args) => {
    calls.push(args);
    if (args[0] === 'agent' && args[1] === 'prompt') return { type: 'agent_prompted' };
    if (args[0] === 'agent' && args[1] === 'get') return { agent: { agent: 'codex', agent_status: 'idle' } };
    if (args[0] === 'agent' && args[1] === 'send-keys') return { ok: true };
    throw new Error('unexpected call ' + args.join(' '));
  };
  const out = await cli.prompt('pane-c', 'do the task');
  assert.deepEqual(out, { type: 'agent_prompted' });
  assert.deepEqual(calls[0], ['agent', 'prompt', 'pane-c', 'do the task']);
  assert.deepEqual(calls[1], ['agent', 'get', 'pane-c']);
  assert.deepEqual(calls[2], ['agent', 'send-keys', 'pane-c', 'Enter']);
});
