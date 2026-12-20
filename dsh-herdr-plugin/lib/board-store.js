import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export class BoardStoreError extends Error {
  constructor(code, message, details = {}) { super(message); this.name = 'BoardStoreError'; this.code = code; this.details = details; }
}

export function defaultBoardsDir() {
  return process.env.HERDR_BOARD_DIR || join(homedir(), '.dsh', 'herdr', 'boards');
}

export function atomicWriteText(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

export class BoardStore {
  constructor({ dir = defaultBoardsDir(), lockTimeoutMs = 8000, lockStaleMs = 30000 } = {}) {
    this.dir = dir; this.lockTimeoutMs = lockTimeoutMs; this.lockStaleMs = lockStaleMs;
  }
  _dir(id) {
    if (!ID_RE.test(String(id || ''))) throw new BoardStoreError('INVALID_TEAM_ID', `非法团队 id：${id}`);
    return join(this.dir, id);
  }
  _file(id) { return join(this._dir(id), 'board.json'); }
  async listIds() {
    try {
      return readdirSync(this.dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && existsSync(join(this.dir, d.name, 'board.json')))
        .map((d) => d.name);
    } catch { return []; }
  }
  async read(id) {
    try { return JSON.parse(readFileSync(this._file(id), 'utf8')); }
    catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) throw new BoardStoreError('BOARD_NOT_FOUND', `团队板不存在：${id}`);
      throw e;
    }
  }
  async _withLock(id, fn) {
    const teamDir = this._dir(id);
    mkdirSync(teamDir, { recursive: true });
    const lock = join(teamDir, '.lock');
    const token = randomBytes(8).toString('hex');
    const owner = { pid: process.pid, token, createdAt: Date.now() };
    const deadline = Date.now() + this.lockTimeoutMs;
    let held = false;
    while (!held) {
      try {
        mkdirSync(lock);
        writeFileSync(join(lock, 'owner.json'), JSON.stringify(owner));
        held = true;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        try {
          const st = statSync(lock);
          if (Date.now() - st.mtimeMs > this.lockStaleMs) {
            const stale = `${lock}.stale.${token}`;
            try { renameSync(lock, stale); rmSync(stale, { recursive: true, force: true }); } catch { /* another waiter won */ }
            continue;
          }
        } catch { continue; /* lock vanished */ }
        if (Date.now() >= deadline) throw new BoardStoreError('LOCK_TIMEOUT', `等待团队板锁超时：${id}`);
        await sleep(15 + Math.floor(Math.random() * 25));
      }
    }
    try { return await fn(); }
    finally {
      try {
        const raw = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8'));
        if (raw.token === token) rmSync(lock, { recursive: true, force: true });
      } catch { /* never remove someone else's lock */ }
    }
  }
  async create(id, initial) {
    return this._withLock(id, async () => {
      if (existsSync(this._file(id))) throw new BoardStoreError('BOARD_EXISTS', `团队板已存在：${id}`);
      const board = { ...initial, schema: 1, id, revision: 0 };
      atomicWriteText(this._file(id), JSON.stringify(board, null, 2));
      return board;
    });
  }
  async mutate(id, mutator) {
    return this._withLock(id, async () => {
      let current;
      try { current = JSON.parse(readFileSync(this._file(id), 'utf8')); }
      catch (e) { if (e.code === 'ENOENT') throw new BoardStoreError('BOARD_NOT_FOUND', `团队板不存在：${id}`); throw e; }
      const draft = structuredClone(current);
      const result = await mutator(draft);
      draft.revision = current.revision + 1;
      draft.updatedAt = Date.now();
      atomicWriteText(this._file(id), JSON.stringify(draft, null, 2));
      return { board: draft, result };
    });
  }

  // Auxiliary per-team state (for example the durable P2 inbox). It shares
  // the team's lock directory, so board writes and inbox delivery state never
  // race, but it is a separate file and never advances the board revision.
  _auxFile(id, name) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(String(name || ''))) throw new BoardStoreError('INVALID_AUX_NAME', `非法附属状态名：${name}`);
    return join(this._dir(id), `${name}.json`);
  }
  async auxRead(id, name, initial = null) {
    try { return JSON.parse(readFileSync(this._auxFile(id, name), 'utf8')); }
    catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return initial == null ? null : structuredClone(initial);
      throw e;
    }
  }
  async auxMutate(id, name, initial, mutator) {
    return this._withLock(id, async () => {
      let current;
      try { current = JSON.parse(readFileSync(this._auxFile(id, name), 'utf8')); }
      catch (e) {
        if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) current = structuredClone(initial);
        else throw e;
      }
      const draft = structuredClone(current);
      const result = await mutator(draft);
      atomicWriteText(this._auxFile(id, name), JSON.stringify(draft, null, 2));
      return { state: draft, result };
    });
  }
}
