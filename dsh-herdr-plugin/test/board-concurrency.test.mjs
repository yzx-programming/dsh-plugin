import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { BoardStore } from '../lib/board-store.js';
import { BoardService } from '../lib/board.js';

const here = dirname(fileURLToPath(import.meta.url));
const worker = join(here, 'fixtures', 'board-worker.mjs');

test('four processes appending decisions keep all writes and unique ids', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-board-conc-'));
  const svc = new BoardService({ store: new BoardStore({ dir }), briefDir: '' });
  await svc.createTeam({ id: 'tm1', title: '并发', cwd: dir, members: [{ slot: 'left', role: '前端' }] });
  const run = (prefix) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [worker, dir, prefix, '5'], { stdio: 'inherit' });
    p.on('exit', (code) => code === 0 ? resolve() : reject(new Error(`${prefix} exit ${code}`)));
    p.on('error', reject);
  });
  await Promise.all(['a', 'b', 'c', 'd'].map(run));
  const board = await svc.store.read('tm1');
  assert.equal(board.decisions.length, 20); assert.equal(board.revision, 20);
  assert.equal(new Set(board.decisions.map((d) => d.id)).size, 20);
  assert.equal(new Set(board.decisions.map((d) => d.title)).size, 20);
});
