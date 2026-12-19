// 确定性验证 dispatch 的 shell 就绪重试修复 + watcher + emit（独立账本，避免干扰 GUI 测试）。
import { HerdrCli } from './lib/cli.js';
import { ServerManager } from './lib/server.js';
import { TaskLedger } from './lib/ledger.js';
import { Watcher } from './lib/watcher.js';
import { createDispatcher } from './lib/dispatch.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const logger = { info: () => {}, warn: console.warn, error: console.error, log: () => {} };
const cli = new HerdrCli({ logger });
const server = new ServerManager(cli, { logger });
const ledger = new TaskLedger({ file: join(tmpdir(), 'herdr-test-tasks-' + Date.now() + '.json'), logger });
const events = [];
function emit(task, event) {
  ledger.appendEvent(task.id, { type: event.type, reason: event.reason });
  events.push({ taskId: task.id, type: event.type, reason: event.reason || '', output: (event.output || '').slice(0, 160) });
  console.log('[EMIT]', task.id, event.type, event.reason || '');
}
const watcher = new Watcher({ cli, ledger, emit, intervalMs: 2000, logger });
const dispatch = createDispatcher({ cli, server, ledger, watcher, logger });

console.log('server:', await server.probe());
const t0 = Date.now();
const res = await dispatch({ prompt: '只回复：收到，herdr 编排链路正常', kind: 'claude', title: 'retry-fix-test' }, { sid: 'test-session' });
console.log('DISPATCH (' + (Date.now() - t0) + 'ms):', JSON.stringify(res));
if (!res.dispatched) { console.log('RESULT: FAILED'); watcher.stop(); process.exit(1); }

const deadline = Date.now() + 90000;
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 2000));
  if (events.some((e) => ['done', 'failed', 'blocked'].includes(e.type))) break;
}
console.log('EVENTS:', JSON.stringify(events, null, 2));
try {
  const out = await cli.readAgent(res.target, { source: 'recent', lines: 30 });
  console.log('OUTPUT:\n' + String(out).slice(-800));
} catch (e) { console.log('read failed:', e.message); }
const task = ledger.get(res.taskId);
if (task && task.workspaceId) { try { await cli.workspaceClose(task.workspaceId); console.log('closed workspace', task.workspaceId); } catch (e) { console.log('close failed:', e.message); } }
watcher.stop();
const terminal = events.find((e) => ['done', 'failed', 'blocked'].includes(e.type));
console.log('RESULT:', terminal && terminal.type === 'done' ? 'PASS (done + emit)' : 'CHECK (' + (terminal ? terminal.type : 'no terminal event') + ')');
process.exit(0);