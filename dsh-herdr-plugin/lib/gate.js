// P3 quality gate. Pure functions shared by BoardService.accept, text
// renderers, CLI output and the web UI. Nothing here mutates a board.

export const CHECK_STATUSES = Object.freeze(['pass', 'fail', 'unknown']);

function normPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
}
function pathsOverlap(a, b) {
  const x = normPath(a), y = normPath(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(y + '/') || y.startsWith(x + '/');
}
export function findConflicts(board) {
  const open = (board.tasks || []).filter((t) => !['done', 'cancelled'].includes(t.status) && t.owner);
  const out = [];
  for (let i = 0; i < open.length; i++) for (let j = i + 1; j < open.length; j++) {
    const a = open[i], b = open[j]; if (a.owner === b.owner) continue;
    let hit = null;
    for (const pa of a.owns || []) for (const pb of b.owns || []) if (!hit && pathsOverlap(pa, pb)) hit = [pa, pb];
    if (hit) out.push({ tasks: [a.id, b.id], owners: [a.owner, b.owner], paths: hit });
  }
  return out;
}

export function normalizeCheckStatus(status) {
  if (status == null || status === '') return 'unknown';
  const s = String(status).toLowerCase();
  if (!CHECK_STATUSES.includes(s)) throw new Error(`checks.status 只能是 pass / fail / unknown，收到：${status}`);
  return s;
}

export function evidenceOf(board, taskId) {
  return (board.evidence || []).filter((e) => e.taskId === taskId);
}

function isCovered(file, owns) {
  const f = normPath(file);
  for (const o of owns || []) {
    const x = normPath(o);
    if (!x) continue;
    if (f === x || f.startsWith(x + '/')) return true;
  }
  return false;
}

// Evaluate whether an acceptance decision is supported by evidence.
// blockers are hard gates (accept refuses unless explicitly waived);
// warnings are advisory and do not block.
export function assessTaskGate(board, task, { now = Date.now() } = {}) {
  const ev = evidenceOf(board, task.id);
  const owns = Array.isArray(task.owns) ? task.owns : [];
  const lenient = typeof task.id === 'string' && (task.status === 'done' || task.status === 'cancelled');
  let files = [], commits = [], checks = [], unverified = [], evidenceIds = [], minContract = null, outside = [];
  const currentContract = Number(board.contract?.version) || 1;
  for (const e of ev) {
    evidenceIds.push(e.id);
    for (const f of e.files || []) {
      files.push(f);
      if (!isCovered(f, owns)) outside.push({ evidenceId: e.id, file: f });
    }
    for (const c of e.commits || []) commits.push(c);
    for (const c of e.checks || []) checks.push({ ...c, status: CHECK_STATUSES.includes(c.status) ? c.status : 'unknown' });
    for (const u of e.unverified || []) unverified.push(u);
    const cv = Number(e.contractVersion) || null;
    if (cv != null) minContract = minContract == null ? cv : Math.min(minContract, cv);
  }
  const counts = { pass: 0, fail: 0, unknown: 0 };
  for (const c of checks) counts[c.status] += 1;
  const conflicts = findConflicts(board).filter((f) => f.tasks.includes(task.id));
  const blockers = [];
  const warnings = [];
  const issues = [];
  const issue = (code, severity, message) => { issues.push({ code, severity, message }); };
  const blocker = (code, message) => { blockers.push(message); issue(code, 'error', message); };
  const warning = (code, message) => { warnings.push(message); issue(code, 'warning', message); };
  const failedNames = checks.filter((c) => c.status !== 'pass').map((c) => `${c.command}=${c.status}`);

  if (!ev.length) {
    blocker('NO_EVIDENCE', '缺少证据：先提交 files / commits / checks（含 pass/fail/unknown 状态）');
  } else {
    if (!files.length && !commits.length) blocker('NO_CHANGE_SCOPE', '证据缺少改动范围：files 与 commits 均为空');
    if (outside.length) blocker('OUT_OF_SCOPE', `证据超出任务 owns 写入范围：${[...new Set(outside.map((x) => x.file))].slice(0, 5).join('、')}${outside.length > 5 ? ` 等 ${outside.length} 个文件` : ''}`);
    if (!checks.length) blocker('NO_CHECKS', '缺少验证结果：至少记录一项 status=pass 的 checks');
    else if (!counts.pass) blocker('NO_PASSING_CHECK', '没有状态为 pass 的验证结果');
    if (counts.fail || counts.unknown) {
      const details = [];
      if (counts.fail) details.push(`${counts.fail} 项 fail`);
      if (counts.unknown) details.push(`${counts.unknown} 项 unknown`);
      blocker('CHECKS_NOT_PASSED', `验证结果未全部通过（${details.join('，')}）：${[...new Set(failedNames)].slice(0, 5).join('、')}`);
    }
    if (unverified.length) blocker('UNVERIFIED', `存在未验证项（${unverified.length} 项）：${unverified.slice(0, 3).join('；')}`);
  }
  // Conflicts and unfinished dependencies are independent of whether the task
  // has evidence yet; they always block a green acceptance.
  for (const f of conflicts) blocker('OWNERSHIP_CONFLICT', `写入范围与 ${f.tasks.find((id) => id !== task.id) || '其他任务'} 重叠未解决：${f.paths.join(' ↔ ')}`);
  for (const dep of task.dependsOn || []) {
    const d = (board.tasks || []).find((x) => x.id === dep);
    if (d && d.status !== 'done') blocker('DEPENDENCY_NOT_DONE', `依赖 ${dep} 未完成（当前 ${d.status}）`);
  }
  if (minContract != null && minContract < currentContract) warning('STALE_EVIDENCE', `证据基于契约 v${minContract}，当前已是 v${currentContract}；建议补跑验证并追加证据`);
  if (!board.contract?.testCommand) warning('MISSING_TEST_COMMAND', '契约未填写 testCommand，验证命令由成员自行选择');

  let level;
  const waiver = task.acceptanceRecord?.kind === 'waiver' ? task.acceptanceRecord : null;
  if (waiver) {
    level = 'waived';
    issue('ACCEPTANCE_WAIVED', 'warning', `验收已豁免：${waiver.reason || '（未记录理由）'}（操作者 ${waiver.by || 'lead'}）`);
  }
  else if (!ev.length) level = 'missing_evidence';
  else if (!blockers.length) level = 'ready';
  else if (blockers.some((b) => b.startsWith('写入范围与') || b.startsWith('依赖 ') || b.startsWith('验证结果未全部通过') || b.startsWith('没有状态为 pass'))) level = 'blocked';
  else level = 'incomplete';

  return {
    taskId: task.id, taskStatus: task.status, level,
    ready: blockers.length === 0,
    blockers, warnings, issues, checkedAt: Number.isFinite(now) ? now : Date.now(),
    evidenceIds, evidenceCount: ev.length,
    contractVersion: currentContract, evidenceContractVersion: minContract,
    checks: { total: checks.length, ...counts },
    files, commits, unverifiedCount: unverified.length,
    outsideScope: outside, conflicts,
  };
}

export function gateNotes(gate) {
  return { blockers: [...gate.blockers], warnings: [...gate.warnings] };
}
