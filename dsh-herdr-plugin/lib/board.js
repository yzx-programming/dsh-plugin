import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { slotLabel } from './teams.js';
import { atomicWriteText, BoardStore, defaultBoardsDir } from './board-store.js';
import { renderBoard, renderBrief, renderCloseout } from './board-format.js';
import { findConflicts, assessTaskGate, CHECK_STATUSES } from './gate.js';
export { findConflicts };

export class BoardError extends Error {
  constructor(code, message, details = {}) { super(message); this.name = 'BoardError'; this.code = code; this.details = details; }
}
const bad = (code, msg) => new BoardError(code, msg);
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const nowIso = (n) => new Date(n).toISOString();

function reqStr(v, field, max = 4000) {
  if (typeof v !== 'string' || !v.trim()) throw bad('INVALID_INPUT', `${field} 不能为空`);
  if (v.length > max) throw bad('INVALID_INPUT', `${field} 超过 ${max} 字符`);
  return v.trim();
}
function optStr(v, field, max = 4000) {
  if (v == null) return '';
  if (typeof v !== 'string') throw bad('INVALID_INPUT', `${field} 必须是字符串`);
  if (v.length > max) throw bad('INVALID_INPUT', `${field} 超过 ${max} 字符`);
  return v.trim();
}
function strList(v, field, { maxItems = 50, itemMax = 1000 } = {}) {
  if (v == null) return [];
  if (!Array.isArray(v)) throw bad('INVALID_INPUT', `${field} 必须是字符串数组`);
  if (v.length > maxItems) throw bad('INVALID_INPUT', `${field} 最多 ${maxItems} 项`);
  const out = [];
  for (const x of v) { const s = reqStr(x, field, itemMax); if (!out.includes(s)) out.push(s); }
  return out;
}
function normalizeOwnedPath(p) {
  let s = String(p ?? '').trim().replace(/\\/g, '/');
  if (!s) throw bad('INVALID_INPUT', '写入范围路径不能为空');
  if (/^[A-Za-z]:/.test(s) || s.startsWith('/')) throw bad('INVALID_INPUT', `写入范围必须是仓库相对路径：${p}`);
  s = s.replace(/^\.\/+/, '').replace(/\/+$/, '');
  if (!s || s.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) throw bad('INVALID_INPUT', `非法写入范围路径：${p}`);
  return s;
}
function normPaths(v) {
  const arr = strList(v, 'owns', { maxItems: 50, itemMax: 300 });
  return [...new Set(arr.map(normalizeOwnedPath))];
}
function normActor(actor) {
  if (isObj(actor) && actor.kind === 'lead') return { role: 'lead' };
  if (isObj(actor) && actor.kind === 'member' && typeof actor.slot === 'string' && actor.slot.trim()) return { role: 'member', slot: actor.slot.trim() };
  throw bad('INVALID_INPUT', '缺少合法的操作者（成员 slot 或 Tech Lead）');
}
function actorLabel(a) { return a.role === 'lead' ? 'lead' : a.slot; }
function eventAudience(board, raw, { allByDefault = false } = {}) {
  const members = (board.members || []).map((m) => m.slot);
  if (raw == null) {
    if (!allByDefault) throw bad('INVALID_INPUT', '缺少 audience');
    // Default team-wide broadcasts keep the Tech Lead in the loop too.
    return [...new Set([...members, 'lead'])];
  }
  if (!Array.isArray(raw)) throw bad('INVALID_INPUT', 'audience 必须是团队成员栏位名数组');
  const allowed = new Set([...members, 'lead']);
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) throw bad('INVALID_INPUT', 'audience 栏位名必须是非空字符串');
    const slot = item.trim();
    if (!allowed.has(slot)) throw bad('INVALID_INPUT', `audience 包含非团队成员栏位：${slot}`);
    if (!out.includes(slot)) out.push(slot);
  }
  // Explicit audiences always include the Tech Lead so contract/decision
  // changes affecting coordination are visible to the lead as well.
  if (!out.includes('lead')) out.push('lead');
  return out;
}
function assertLead(a) { if (a.role !== 'lead') throw bad('FORBIDDEN', '此操作仅 Tech Lead 可执行'); }
function assertActive(board) { if (board.status !== 'active') throw bad('BOARD_CLOSED', `团队板已关闭：${board.id}`); }
function assertMember(board, slot) { if (!board.members.some((m) => m.slot === slot)) throw bad('UNKNOWN_MEMBER', `不是团队成员：${slot}`); }
function assertOwner(board, owner) {
  if (owner == null || owner === '') return null;
  if (typeof owner !== 'string') throw bad('INVALID_INPUT', '负责人必须是栏位名或 null');
  assertMember(board, owner.trim()); return owner.trim();
}
function findTask(board, taskId) {
  const t = board.tasks.find((x) => x.id === taskId);
  if (!t) throw bad('TASK_NOT_FOUND', `任务不存在：${taskId}`); return t;
}
function assertRevision(board, expectedRevision) {
  if (expectedRevision != null && Number(expectedRevision) !== board.revision) throw new BoardError('STALE_REVISION', `团队板已更新：当前 revision=${board.revision}，你基于 ${expectedRevision}，请重新读取后再改`, { current: board.revision });
}
function assertDeps(board, t) {
  for (const dep of t.dependsOn || []) {
    const d = board.tasks.find((x) => x.id === dep);
    if (!d) throw bad('INVALID_DEPENDENCY', `${t.id} 依赖不存在的任务 ${dep}`);
    if (d.status !== 'done') throw bad('DEPENDENCIES_NOT_DONE', `${t.id} 依赖 ${dep} 尚未完成（${d.status}）`);
  }
}
function assertNoCycle(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const t of tasks) for (const dep of t.dependsOn || []) if (!byId.has(dep)) throw bad('INVALID_DEPENDENCY', `${t.id} 依赖不存在的任务 ${dep}`);
  const state = new Map();
  const visit = (id) => {
    if (state.get(id) === 2) return; if (state.get(id) === 1) throw bad('DEPENDENCY_CYCLE', `任务依赖成环：${id}`);
    state.set(id, 1); for (const d of byId.get(id).dependsOn || []) visit(d); state.set(id, 2);
  };
  for (const t of tasks) visit(t.id);
}
function normalizeContract(raw = {}) {
  if (!isObj(raw)) throw bad('INVALID_INPUT', 'contract 必须是对象');
  return { interfaces: strList(raw.interfaces, 'contract.interfaces', { itemMax: 2000 }), boundaries: strList(raw.boundaries, 'contract.boundaries', { itemMax: 2000 }), acceptance: strList(raw.acceptance, 'contract.acceptance', { itemMax: 2000 }), testCommand: optStr(raw.testCommand, 'contract.testCommand', 2000) };
}
function normalizeMembers(raw) {
  if (!Array.isArray(raw)) throw bad('INVALID_INPUT', 'members 必须是数组');
  const seen = new Set();
  return raw.map((m) => {
    if (!isObj(m)) throw bad('INVALID_INPUT', '成员必须是对象');
    const slot = reqStr(m.slot, 'member.slot', 32); if (seen.has(slot)) throw bad('INVALID_INPUT', `成员栏位重复：${slot}`); seen.add(slot);
    return { slot, role: optStr(m.role, 'member.role', 40) || slotLabel(slot), kind: optStr(m.kind, 'member.kind', 32) || 'claude',
      paneId: m.paneId == null ? null : String(m.paneId), agentName: m.agentName == null ? null : String(m.agentName), cwd: optStr(m.cwd, 'member.cwd', 500) };
  });
}
function normalizeInitialTasks(raw, members, counters, ts, leadLabel) {
  if (raw == null) return { tasks: [], counters };
  if (!Array.isArray(raw)) throw bad('INVALID_INPUT', 'tasks 必须是数组');
  const memberSet = new Set(members.map((m) => m.slot));
  const drafts = raw.map((x, i) => {
    if (!isObj(x)) throw bad('INVALID_INPUT', `tasks[${i}] 必须是对象`);
    const title = reqStr(x.title, `tasks[${i}].title`, 120);
    const key = x.key == null || x.key === '' ? null : reqStr(x.key, `tasks[${i}].key`, 48);
    const ownerSlot = x.ownerSlot == null || x.ownerSlot === '' ? null : reqStr(x.ownerSlot, `tasks[${i}].ownerSlot`, 32);
    if (ownerSlot && !memberSet.has(ownerSlot)) throw bad('UNKNOWN_MEMBER', `tasks[${i}] 负责人不是团队成员：${ownerSlot}`);
    return { key, title, description: optStr(x.description, 'description', 4000), ownerSlot, owns: normPaths(x.owns), acceptance: strList(x.acceptance, 'acceptance', { itemMax: 1000 }), dependsOnRaw: strList(x.dependsOn, 'dependsOn', { maxItems: 50, itemMax: 48 }), createdBy: leadLabel };
  });
  const nextCounter = { ...counters }; const idOfKey = new Map(); const ids = [];
  for (const d of drafts) { nextCounter.task += 1; const id = `T-${String(nextCounter.task).padStart(3, '0')}`; ids.push(id); if (d.key) { if (idOfKey.has(d.key)) throw bad('INVALID_INPUT', `任务 key 重复：${d.key}`); idOfKey.set(d.key, id); } }
  // 未显式给 key 的任务也用自动 id 作 key，初始依赖可写 key 或 T-xxx
  drafts.forEach((d, i) => { if (!idOfKey.has(ids[i])) idOfKey.set(ids[i], ids[i]); });
  const tasks = drafts.map((d, i) => {
    const dependsOn = d.dependsOnRaw.map((k) => { if (!idOfKey.has(k)) throw bad('INVALID_DEPENDENCY', `任务依赖不存在：${k}`); return idOfKey.get(k); });
    return { id: ids[i], title: d.title, description: d.description, owner: d.ownerSlot, status: 'todo', dependsOn, acceptance: d.acceptance, owns: d.owns, blockReason: '', reviewNote: '', createdAt: ts, updatedAt: ts, createdBy: d.createdBy, submittedAt: null, completedAt: null };
  });
  assertNoCycle(tasks);
  return { tasks, counters: nextCounter };
}
function buildCreateBoard(input, fallback = {}) {
  const id = reqStr(input.id ?? fallback.id, 'id', 64);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) throw bad('INVALID_INPUT', `非法团队 id：${id}`);
  const ts = fallback.now ?? 1000;
  const title = reqStr(input.title ?? fallback.title, 'title', 120);
  const cwd = optStr(input.cwd ?? fallback.cwd, 'cwd', 500);
  const members = normalizeMembers(input.members || []);
  const contract = normalizeContract(input.contract || {});
  const counters = { task: 0, decision: 0, evidence: 0, event: 0 };
  const init = normalizeInitialTasks(input.tasks, members, counters, ts, 'lead');
  return { schema: 1, id, revision: 0, title, cwd, objective: optStr(input.objective, 'objective', 20000), brief: input.brief == null ? null : optStr(input.brief, 'brief', 12000), briefPath: null,
    template: input.template ? String(input.template) : null, status: 'active', createdAt: ts, updatedAt: ts, createdBy: 'lead', members,
    leadSessionId: typeof input.leadSessionId === 'string' && input.leadSessionId.trim() ? input.leadSessionId.trim().slice(0, 200) : null,
    contract: { version: 1, updatedAt: ts, updatedBy: 'lead', ...contract }, tasks: init.tasks, decisions: [], evidence: [], outbox: [], counters: init.counters, closedAt: null, closeout: null, workspaceId: input.workspaceId || null };
}

export class BoardService {
  constructor({ store = new BoardStore({ dir: defaultBoardsDir() }), briefDir = null, now = () => Date.now(), onEvents = null } = {}) {
    this.store = store; this.briefDir = briefDir ?? inputBriefDir(store.dir); this.now = now; this.onEvents = onEvents;
  }
  validateDraft(input = {}) {
    buildCreateBoard({ ...input, id: 'draft', title: input.title || 'draft', cwd: input.cwd || '.', brief: null }, { now: this.now(), id: 'draft', title: 'draft', cwd: '.' });
    return { ok: true };
  }
  async createTeam(input = {}) {
    const ts = this.now();
    const board = buildCreateBoard({ ...input, brief: input.brief == null ? null : input.brief }, { now: ts, id: input.id, title: input.title, cwd: input.cwd });
    if (this.briefDir) {
      const file = join(this.briefDir, `team-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}.md`);
      atomicWriteText(file, renderBrief(board)); board.briefPath = file;
    }
    const saved = await this.store.create(board.id, board);
    return { board: saved, conflicts: findConflicts(saved) };
  }
  async show(id) { const board = await this.store.read(id); const conflicts = findConflicts(board); return { board, conflicts, text: renderBoard({ board, conflicts }) }; }
  async _mutate(id, fn, { actor, expectedRevision } = {}) {
    const a = normActor(actor);
    let created = [];
    const r = await this.store.mutate(id, async (draft) => {
      assertActive(draft); assertRevision(draft, expectedRevision);
      if (a.role === 'member') assertMember(draft, a.slot);
      const before = draft.outbox.length;
      const result = await fn(draft, a);
      created = draft.outbox.slice(before);
      if (draft.briefPath) atomicWriteText(draft.briefPath, renderBrief(draft));
      return result;
    });
    // Routing is an after-commit side effect: a notification problem must
    // never turn a committed board write into an apparent failure.
    if (this.onEvents && created.length) {
      try { await this.onEvents(r.board, created.map((e) => ({ ...e, refs: [...(e.refs || [])], audience: [...(e.audience || [])] }))); } catch { /* inbox is retried from durable delivery state */ }
    }
    return { board: r.board, ...(r.result || {}) };
  }
  _enqueue(board, { type, audience = [], summary, refs = [] }) {
    const dedupeKey = `${type}|${refs.join(',')}`;
    if (board.outbox.some((e) => e.dedupeKey === dedupeKey)) return null;
    board.counters.event += 1;
    const event = { id: `O-${String(board.counters.event).padStart(4, '0')}`, type, audience, summary, refs, dedupeKey, status: 'pending', createdAt: this.now() };
    board.outbox.push(event);
    return event;
  }
  _pushConflicts(board, conflicts) {
    for (const f of conflicts) this._enqueue(board, { type: 'ownership_conflict', audience: [...new Set([...f.owners, 'lead'])], summary: `写入范围重叠：${f.tasks.join(' ↔ ')}（${f.paths.join(' ↔ ')}）`, refs: ['ownership_conflict', f.tasks.join(','), ...f.paths] });
  }
  async setContract(id, input = {}, opts = {}) {
    return this._mutate(id, (d, a) => {
      assertLead(a); if (!isObj(input)) throw bad('INVALID_INPUT', '契约参数必须是对象');
      const pick = ['interfaces', 'boundaries', 'acceptance', 'testCommand'].filter((k) => has(input, k));
      if (!pick.length) throw bad('INVALID_INPUT', '至少提供一个契约字段');
      const next = { ...d.contract }; if (has(input, 'interfaces')) next.interfaces = strList(input.interfaces, 'interfaces', { itemMax: 2000 }); if (has(input, 'boundaries')) next.boundaries = strList(input.boundaries, 'boundaries', { itemMax: 2000 }); if (has(input, 'acceptance')) next.acceptance = strList(input.acceptance, 'acceptance', { itemMax: 2000 }); if (has(input, 'testCommand')) next.testCommand = optStr(input.testCommand, 'testCommand', 2000);
      if (JSON.stringify({ interfaces: next.interfaces, boundaries: next.boundaries, acceptance: next.acceptance, testCommand: next.testCommand }) === JSON.stringify({ interfaces: d.contract.interfaces, boundaries: d.contract.boundaries, acceptance: d.contract.acceptance, testCommand: d.contract.testCommand })) throw bad('NO_CHANGES', '契约没有变化');
      d.contract = { ...next, version: d.contract.version + 1, updatedAt: this.now(), updatedBy: actorLabel(a) };
      const audience = eventAudience(d, has(input, 'audience') ? input.audience : opts.audience, { allByDefault: true });
      this._enqueue(d, { type: 'contract_changed', audience, summary: `契约更新到 v${d.contract.version}`, refs: ['contract', `v${d.contract.version}`] });
      return { contract: d.contract };
    }, opts);
  }
  async addTask(id, input = {}, opts = {}) {
    return this._mutate(id, (d, a) => {
      assertLead(a); if (!isObj(input)) throw bad('INVALID_INPUT', '任务参数必须是对象');
      const title = reqStr(input.title, 'title', 120); const ts = this.now();
      d.counters.task += 1; const task = { id: `T-${String(d.counters.task).padStart(3, '0')}`, title, description: optStr(input.description, 'description', 4000), owner: optStr(input.ownerSlot, 'ownerSlot', 32) || null, status: 'todo', dependsOn: strList(input.dependsOn, 'dependsOn', { itemMax: 48 }), acceptance: strList(input.acceptance, 'acceptance', { itemMax: 1000 }), owns: normPaths(input.owns), blockReason: '', reviewNote: '', createdAt: ts, updatedAt: ts, createdBy: actorLabel(a), submittedAt: null, completedAt: null };
      if (task.owner) assertOwner(d, task.owner);
      d.tasks.push(task); assertNoCycle(d.tasks);
      const conflicts = findConflicts(d);
      this._enqueue(d, { type: 'task_added', audience: [...new Set([task.owner, 'lead'].filter(Boolean))], summary: `新增任务 ${task.id} ${task.title}`, refs: ['task', task.id, 'added'] });
      this._pushConflicts(d, conflicts);
      return { task, conflicts };
    }, opts);
  }
  async updateTask(id, taskId, input = {}, opts = {}) {
    return this._mutate(id, (d, a) => {
      assertLead(a); if (!isObj(input)) throw bad('INVALID_INPUT', '任务参数必须是对象');
      const task = findTask(d, taskId); if (['done', 'cancelled'].includes(task.status)) throw bad('INVALID_TRANSITION', `终态任务不可修改：${task.id}（${task.status}）`);
      const allowed = ['title', 'description', 'ownerSlot', 'owns', 'acceptance', 'dependsOn']; if (!allowed.some((k) => has(input, k))) throw bad('INVALID_INPUT', '没有可更新的字段');
      if (has(input, 'title')) task.title = reqStr(input.title, 'title', 120);
      if (has(input, 'description')) task.description = optStr(input.description, 'description', 4000);
      if (has(input, 'ownerSlot')) task.owner = assertOwner(d, input.ownerSlot);
      if (has(input, 'owns')) task.owns = normPaths(input.owns);
      if (has(input, 'acceptance')) task.acceptance = strList(input.acceptance, 'acceptance', { itemMax: 1000 });
      if (has(input, 'dependsOn')) { task.dependsOn = strList(input.dependsOn, 'dependsOn', { itemMax: 48 }); assertNoCycle(d.tasks); }
      task.updatedAt = this.now();
      const conflicts = findConflicts(d);
      this._enqueue(d, { type: 'task_updated', audience: [...new Set([task.owner, 'lead'].filter(Boolean))], summary: `任务 ${task.id} 已更新`, refs: ['task', task.id, 'updated', String(task.updatedAt)] });
      this._pushConflicts(d, conflicts);
      return { task, conflicts };
    }, opts);
  }
  async transitionTask(id, taskId, action, opts = {}) {
    const FLOW = {
      claim: { from: ['todo'], to: 'in_progress', role: 'member' }, block: { from: ['in_progress'], to: 'blocked', role: 'member', reason: true },
      resume: { from: ['blocked'], to: 'in_progress', role: 'member' }, submit: { from: ['in_progress'], to: 'pending_acceptance', role: 'member' },
      accept: { from: ['pending_acceptance'], to: 'done', role: 'lead' }, reject: { from: ['pending_acceptance'], to: 'in_progress', role: 'lead', reason: true },
      cancel: { from: ['todo', 'in_progress', 'blocked', 'pending_acceptance'], to: 'cancelled', role: 'lead' },
    };
    const r = await this._mutate(id, (d, a) => {
      const rule = FLOW[action]; if (!rule) throw bad('INVALID_INPUT', `未知任务动作：${action}`);
      if (rule.role === 'lead') assertLead(a); else if (a.role !== 'member') throw bad('FORBIDDEN', `动作 ${action} 只能由负责成员执行`);
      const task = findTask(d, taskId);
      if (!rule.from.includes(task.status)) throw bad('INVALID_TRANSITION', `${task.id} 当前为 ${task.status}，不能执行 ${action}（允许：${rule.from.join('/')}）`);
      if (rule.role === 'member') {
        if (task.owner && task.owner !== a.slot) throw bad('NOT_TASK_OWNER', `${task.id} 的负责人是 ${task.owner}，不是 ${a.slot}`);
        if (action === 'claim') { assertDeps(d, task); if (!task.owner) task.owner = a.slot; }
      }
      const reason = optStr(opts.reason, 'reason', 2000);
      if (rule.reason && !reason) throw bad('REASON_REQUIRED', `${action} 需要非空 reason`);
      let gate = null;
      let overrideReason = '';
      if (action === 'accept') {
        gate = assessTaskGate(d, task);
        overrideReason = optStr(opts.overrideReason, 'overrideReason', 1000) || '';
        if (gate.blockers.length && !overrideReason) {
          // Do not throw inside the mutation: the gate_blocked notification
          // must commit to the outbox first so the worker can route it. The
          // task itself stays pending_acceptance; the caller gets
          // GATE_BLOCKED after this mutation settles.
          const recipients = [...new Set([task.owner, 'lead'].filter(Boolean))];
          this._enqueue(d, {
            type: 'gate_blocked', audience: recipients,
            summary: `任务 ${task.id} 验收被门禁阻断：${gate.blockers.slice(0, 3).join('；')}`,
            refs: ['gate_blocked', task.id, ...gate.evidenceIds],
          });
          return { task, conflicts: findConflicts(d), gate, gateBlocked: true };
        }
      }
      const ts = this.now(); task.status = rule.to; task.updatedAt = ts;
      if (action === 'block') task.blockReason = reason;
      if (action === 'resume') task.blockReason = '';
      if (action === 'submit') { task.submittedAt = ts; task.reviewNote = ''; }
      if (action === 'reject') { task.reviewNote = reason; task.submittedAt = null; task.acceptanceRecord = null; }
      if (action === 'cancel') { task.blockReason = ''; task.reviewNote = ''; }
      if (action === 'submit') gate = assessTaskGate(d, task);
      if (action === 'accept') {
        const waived = !!overrideReason && gate.blockers.length > 0;
        task.completedAt = ts; task.reviewNote = '';
        task.acceptanceRecord = waived
          ? { kind: 'waiver', reason: overrideReason, by: actorLabel(a), at: ts }
          : { kind: 'verified', by: actorLabel(a), at: ts, contractVersion: d.contract?.version || 1, evidenceIds: gate ? [...gate.evidenceIds] : [] };
        for (const down of d.tasks || []) {
          if (down.id === task.id || !(down.dependsOn || []).includes(task.id) || ['done', 'cancelled'].includes(down.status)) continue;
          this._enqueue(d, { type: 'handoff_ready', audience: [...new Set([down.owner, 'lead'].filter(Boolean))], summary: `上游 ${task.id} 已完成，${down.id} 前置依赖就绪`, refs: ['handoff', task.id, down.id] });
        }
        if (waived) {
          const blockers = gate && gate.blockers.length ? `（原门禁问题：${gate.blockers.slice(0, 2).join('；')}）` : '';
          this._enqueue(d, { type: 'gate_waived', audience: [...new Set([task.owner, 'lead'].filter(Boolean))], summary: `任务 ${task.id} 已豁免验收：${overrideReason}${blockers}`, refs: ['task', task.id, 'waived', String(ts)] });
        }
      }
      const conflicts = findConflicts(d);
      const waivedNow = action === 'accept' && task.acceptanceRecord?.kind === 'waiver';
      if (!waivedNow) this._enqueue(d, { type: `task_${action}`, audience: [task.owner, 'lead'].filter(Boolean), summary: `任务 ${task.id} ${task.status}`, refs: ['task', task.id, rule.to] });
      this._pushConflicts(d, conflicts);
      return { task, conflicts, ...(gate ? { gate } : {}) };
    }, { ...opts, actor: opts.actor });
    if (r.gateBlocked) {
      throw new BoardError('GATE_BLOCKED', `验收门禁未通过：${r.gate.blockers.join('；')}`, { blockers: [...r.gate.blockers], gate: r.gate });
    }
    return r;
  }

  async addDecision(id, input = {}, opts = {}) {
    return this._mutate(id, (d, a) => {
      if (!isObj(input)) throw bad('INVALID_INPUT', '决策参数必须是对象');
      const title = reqStr(input.title, 'title', 120), conclusion = reqStr(input.conclusion, 'conclusion', 4000);
      const decision = { id: `D-${String(d.counters.decision + 1).padStart(3, '0')}`, title, conclusion, rationale: optStr(input.rationale, 'rationale', 4000), impact: strList(input.impact, 'impact', { itemMax: 300 }), recordedBy: actorLabel(a), recordedAt: this.now() };
      d.counters.decision += 1; d.decisions.push(decision);
      const audience = eventAudience(d, has(input, 'audience') ? input.audience : opts.audience, { allByDefault: true });
      this._enqueue(d, { type: 'decision_recorded', audience, summary: `决策 ${decision.id}：${title} → ${conclusion}`, refs: ['decision', decision.id] });
      return { decision };
    }, opts);
  }
  async addEvidence(id, input = {}, opts = {}) {
    return this._mutate(id, (d, a) => {
      if (!isObj(input)) throw bad('INVALID_INPUT', '证据参数必须是对象');
      const task = findTask(d, reqStr(input.taskId, 'taskId', 48));
      if (a.role === 'member' && task.owner !== a.slot) throw bad('NOT_TASK_OWNER', `只能给自己的任务记录证据：${task.id} 属于 ${task.owner || '未指派'}`);
      if (input.checks != null && !Array.isArray(input.checks)) throw bad('INVALID_INPUT', 'checks 必须是数组');
      const checks = (input.checks || []).map((c, i) => {
        if (!isObj(c)) throw bad('INVALID_INPUT', `checks[${i}] 必须是对象`);
        const status = c.status == null || c.status === '' ? 'unknown' : String(c.status).toLowerCase();
        if (!CHECK_STATUSES.includes(status)) throw bad('INVALID_INPUT', `checks[${i}].status 只能是 pass / fail / unknown`);
        return { command: reqStr(c.command, `checks[${i}].command`, 1000), result: reqStr(c.result, `checks[${i}].result`, 1000), status };
      });
      const evidence = { id: `E-${String(d.counters.evidence + 1).padStart(3, '0')}`, taskId: task.id, files: strList(input.files, 'files', { itemMax: 500 }), commits: strList(input.commits, 'commits', { itemMax: 100 }), checks, unverified: strList(input.unverified, 'unverified', { itemMax: 1000 }), note: optStr(input.note, 'note', 4000), contractVersion: d.contract?.version || 1, recordedBy: actorLabel(a), recordedAt: this.now() };
      if (!evidence.files.length && !evidence.commits.length && !evidence.checks.length && !evidence.note) throw bad('INVALID_INPUT', '证据至少需要 files、commits、checks、note 之一');
      d.counters.evidence += 1; d.evidence.push(evidence);
      this._enqueue(d, { type: 'evidence_added', audience: ['lead'], summary: `任务 ${task.id} 新增证据 ${evidence.id}`, refs: ['evidence', evidence.id] });
      return { evidence };
    }, opts);
  }
  async listSummaries({ includeClosed = false } = {}) {
    const ids = await this.store.listIds(); const out = [];
    for (const id of ids) {
      let board; try { board = await this.store.read(id); } catch { continue; }
      if (!includeClosed && board.status !== 'active') continue;
      out.push({ id: board.id, title: board.title, status: board.status, objective: board.objective || '', revision: board.revision, updatedAt: board.updatedAt, contractVersion: board.contract?.version || 1, closedAt: board.closedAt || null,
        tasks: (board.tasks || []).map((t) => ({ id: t.id, title: t.title, owner: t.owner || null, status: t.status, blockReason: t.blockReason || '', evidenceCount: (board.evidence || []).filter((e) => e.taskId === t.id).length, owns: t.owns || [], gate: assessTaskGate(board, t) })),
        conflicts: findConflicts(board) });
    }
    out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)); return out;
  }
  async closeTeam(id, { actor = { kind: 'lead' } } = {}) {
    const a = normActor(actor); assertLead(a);
    const current = await this.store.read(id);
    if (current.status === 'closed') return { board: current, conflicts: findConflicts(current) };
    const shown0 = { board: current, conflicts: findConflicts(current) };
    return this._mutate(id, (d) => {
      d.status = 'closed'; d.closedAt = this.now();
      const conflicts = findConflicts(d);
      d.closeout = { closedAt: d.closedAt, closedBy: actorLabel(a), text: renderCloseout({ board: d, conflicts }) };
      this._enqueue(d, { type: 'team_closed', audience: d.members.map((m) => m.slot), summary: `团队关闭：${d.title}`, refs: ['team', d.id] });
      return { conflicts, closeout: d.closeout };
    }, { actor });
  }
  async summarize(id) {
    const shown = await this.show(id);
    return { ...shown, text: shown.board.closeout?.text || renderCloseout(shown) };
  }
}

function inputBriefDir(storeDir) {
  // 默认放在 boards 同级；测试总显式传 briefDir，不会写用户目录
  return storeDir ? join(storeDir, '..', 'briefs') : null;
}

import { briefsDir } from './teams.js';
export function createBoardService({ dir = defaultBoardsDir(), briefDir = briefsDir(), now, onEvents, store } = {}) {
  return new BoardService({ store: store || new BoardStore({ dir }), briefDir, now, onEvents });
}
