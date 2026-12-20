import { slotLabel } from './teams.js';
import { assessTaskGate, evidenceOf } from './gate.js';
export { evidenceOf };

const line = (s) => String(s ?? '');
const list = (xs, empty = '（无）') => (Array.isArray(xs) && xs.length ? xs.map((x) => `- ${line(x)}`).join('\n') : empty);
const title = (s) => line(s).replace(/\s+/g, ' ').trim();
const iso = (ms) => (Number.isFinite(Number(ms)) && Number(ms) > 0 ? new Date(Number(ms)).toISOString() : '—');

export function acceptanceLabel(task, gate) {
  const rec = task.acceptanceRecord;
  if (rec?.kind === 'waiver') return '已豁免完成';
  if (task.status === 'done') return gate.ready || rec?.kind === 'verified' ? '有证据完成' : '已完成（历史记录，缺门禁证据）';
  if (task.status === 'pending_acceptance') return gate.ready ? '待验收 · 门禁就绪' : '待验收 · 待补证据/未就绪';
  if (task.status === 'cancelled') return '已取消';
  return gate.level === 'blocked' ? '进行中 · 门禁存在问题' : '进行中';
}

export function renderBrief(board) {
  const c = board.contract || {};
  const lines = [
    `# 团队协作 brief · ${title(board.title)}`,
    '',
    `- 团队板：${board.id}（创建时状态：${board.status}）`,
    `- 工作目录：${board.cwd || '—'}`,
    `- 模板：${board.template || '自定义'}`,
    `- 契约版本：v${c.version || 1}（更新于 ${c.updatedAt ? new Date(c.updatedAt).toISOString() : '—'}）`,
    '',
    '## 总体目标', '', board.objective || '（未填写）', '',
    '## 成员与职责', '',
  ];
  for (const m of board.members || []) {
    lines.push(`### ${slotLabel(m.slot)} · ${m.role || m.slot}（${m.kind || '—'}）`, `- 栏位：${m.slot}${m.agentName ? ` · agent ${m.agentName}` : ''}`, `- 目录：${m.cwd || board.cwd || '—'}`, '');
  }
  lines.push('## 团队契约', '', '### 接口与数据约定', '', list(c.interfaces), '', '### 职责与写入边界', '', list(c.boundaries), '', '### 验收标准', '', list(c.acceptance), '', '### 验证命令', '', c.testCommand ? '`' + c.testCommand + '`' : '（未填写）', '');
  lines.push('## 任务', '');
  if (!(board.tasks || []).length) lines.push('（暂无任务；由 Tech Lead 添加或成员用 `herdr-team task claim` 认领）');
  for (const t of board.tasks || []) {
    lines.push(`- [${t.status === 'done' ? 'x' : ' '}] ${t.id} ${title(t.title)} · 负责人：${t.owner || '待认领'} · 状态：${t.status}`);
    if (t.description) lines.push(`  - 说明：${t.description}`);
    if (t.dependsOn?.length) lines.push(`  - 依赖：${t.dependsOn.join(', ')}`);
    if (t.owns?.length) lines.push(`  - 写入范围：${t.owns.join(', ')}`);
    if (t.acceptance?.length) lines.push(`  - 验收：${t.acceptance.join('；')}`);
    if (t.blockReason) lines.push(`  - 阻塞原因：${t.blockReason}`);
    if (t.reviewNote) lines.push(`  - 退回意见：${t.reviewNote}`);
  }
  lines.push('', '## 已记录决策', '');
  if (!(board.decisions || []).length) lines.push('（暂无）');
  for (const d of board.decisions || []) lines.push(`- ${d.id} ${title(d.title)}：${d.conclusion}${d.rationale ? `（理由：${d.rationale}）` : ''}${d.impact?.length ? ` · 影响：${d.impact.join(' / ')}` : ''} · ${d.recordedBy} @ ${new Date(d.recordedAt).toISOString()}`);
  lines.push('', '## 证据摘要', '');
  if (!(board.evidence || []).length) lines.push('（暂无）');
  for (const e of board.evidence || []) {
    const parts = [];
    if (e.files?.length) parts.push('文件 ' + e.files.join(', '));
    if (e.commits?.length) parts.push('提交 ' + e.commits.join(', '));
    for (const ck of e.checks || []) parts.push('检查 `' + ck.command + '` => ' + ck.result + ' [' + (ck.status || 'unknown') + ']');
    if (e.unverified?.length) parts.push('未验证 ' + e.unverified.join(', '));
    if (e.note) parts.push(e.note);
    lines.push(`- ${e.id}（${e.taskId} · ${e.recordedBy}）：${parts.join('；') || '—'}`);
  }
  if (board.brief) lines.push('', '## 补充说明', '', board.brief);
  lines.push('', '## 协作约定', '',
    '- 只能写自己任务的 `owns` 范围或契约明确允许的文件；需要改接口/数据约定时，先记录决策，不要私自改。',
    '- 成员命令：`herdr-team task claim|block|resume|submit <teamId> <taskId> --as <slot>`；提交前先用 `herdr-team evidence add` 记录文件、提交与命令结果。',
    '- Tech Lead 负责 `task add / task update / task accept / task reject / contract set`；验收前先跑契约里的验证命令。',
    '- 本文件由团队板自动渲染；每次写入团队板都会刷新，不要手工改它。', '');
  return lines.join('\n');
}

export function renderBoard({ board, conflicts = [] }) {
  const c = board.contract || {};
  const lines = [
    `# 团队板 ${board.id} · ${title(board.title)}`,
    `状态：${board.status} · revision r${board.revision} · 契约 v${c.version || 1} · 更新 ${iso(board.updatedAt)}`,
    `目标：${board.objective || '（未填写）'}`,
    '', '## 契约', '',
    `- 接口与数据约定：\n${list(c.interfaces)}`,
    `- 职责与写入边界：\n${list(c.boundaries)}`,
    `- 验收标准：\n${list(c.acceptance)}`,
    `- 验证命令：${c.testCommand ? '`' + c.testCommand + '`' : '（未填写）'}`,
    '', '## 任务', '',
  ];
  if (!(board.tasks || []).length) lines.push('（暂无任务）');
  for (const t of board.tasks || []) {
    const ev = evidenceOf(board, t.id);
    const gate = assessTaskGate(board, t);
    lines.push(`- ${t.id} [${t.status}] ${title(t.title)} · 负责人 ${t.owner || '—'} · 证据 ${ev.length} 条 · 验收：${acceptanceLabel(t, gate)}`);
    if (t.description) lines.push(`  说明：${t.description}`);
    if (t.dependsOn?.length) lines.push(`  依赖：${t.dependsOn.join(', ')}`);
    if (t.owns?.length) lines.push(`  写入范围：${t.owns.join(', ')}`);
    if (t.acceptance?.length) lines.push(`  验收：${t.acceptance.join('；')}`);
    if (t.blockReason) lines.push(`  阻塞原因：${t.blockReason}`);
    if (t.reviewNote) lines.push(`  退回意见：${t.reviewNote}`);
    if (t.acceptanceRecord?.kind === 'waiver') lines.push(`  豁免原因：${t.acceptanceRecord.reason || '—'}（${t.acceptanceRecord.by}）`);
    if (gate.blockers.length) lines.push(`  门禁问题：${gate.blockers.join('；')}`);
    if (gate.warnings.length) lines.push(`  门禁提示：${gate.warnings.join('；')}`);
    for (const e of ev) lines.push(`  证据 ${e.id}：${e.files?.join(', ') || '—'}${e.checks?.length ? ' · ' + e.checks.map((x) => `${x.command} => ${x.result} [${x.status || 'unknown'}]`).join('；') : ''}`);
  }
  lines.push('', '## 写入重叠', '');
  if (!conflicts.length) lines.push('（无）');
  for (const f of conflicts) lines.push(`- ⚠ ${f.tasks.join(' ↔ ')}（${f.owners.join(' / ')}）：\`${f.paths[0]}\` ↔ \`${f.paths[1]}\``);
  lines.push('', '## 决策', '');
  if (!(board.decisions || []).length) lines.push('（暂无）');
  for (const d of board.decisions || []) lines.push(`- ${d.id} ${title(d.title)}：${d.conclusion}${d.rationale ? `（${d.rationale}）` : ''} · 影响 ${d.impact?.join(' / ') || '—'} · ${d.recordedBy}`);
  lines.push('', '## 证据', '');
  if (!(board.evidence || []).length) lines.push('（暂无）');
  for (const e of board.evidence || []) {
    const checks = (e.checks || []).map((x) => `${x.command} => ${x.result} [${x.status || 'unknown'}]`).join('；');
    lines.push(`- ${e.id} · ${e.taskId} · ${e.recordedBy}：文件 ${e.files?.join(', ') || '—'} · 提交 ${e.commits?.join(', ') || '—'}${checks ? ' · 检查 ' + checks : ''}${e.unverified?.length ? ' · 未验证 ' + e.unverified.join(', ') : ''}${e.note ? ' · ' + e.note : ''}`);
  }
  lines.push('', '## 事件收件箱（审计日志）', '', `事件 ${(board.outbox || []).length} 条；投递状态与回执见 \`herdr-team inbox ${board.id}\``);
  if (board.closeout) lines.push('', board.closeout.text || '');
  return lines.join('\n');
}

export function renderCloseout({ board, conflicts = [] }) {
  const ev = board.evidence || [];
  const open = (board.tasks || []).filter((t) => !['done', 'cancelled'].includes(t.status));
  const unverified = ev.flatMap((e) => (e.unverified || []).map((u) => `${e.taskId} / ${e.id}：${u}`));
  const missingEvidence = (board.tasks || []).filter((t) => ['done', 'pending_acceptance'].includes(t.status) && !evidenceOf(board, t.id).length);
  const gates = (board.tasks || []).map((t) => ({ t, gate: assessTaskGate(board, t) }));
  const completedEvidence = gates.filter(({ t, gate }) => t.status === 'done' && gate.ready && t.acceptanceRecord?.kind !== 'waiver');
  const waived = gates.filter(({ t }) => t.acceptanceRecord?.kind === 'waiver');
  const pendingGates = gates.filter(({ t }) => t.status === 'pending_acceptance');
  const failedChecks = gates.flatMap(({ t, gate }) => gate.checks.fail || gate.checks.unknown ? [`${t.id}：${gate.blockers.filter((b) => b.includes('验证结果') || b.includes('pass')).join('；')}`] : []);
  const questions = gates.flatMap(({ t, gate }) => t.acceptanceRecord?.kind === 'waiver' || !['pending_acceptance', 'done'].includes(t.status) ? [] : gate.blockers.map((b) => `${t.id}：${b}`));
  const warningCount = gates.reduce((n, { gate }) => n + gate.issues.filter((i) => i.severity === 'warning').length, 0);
  const lines = [
    `# 收尾材料 · ${title(board.title)}（${board.id}）`,
    '', renderBoard({ board, conflicts }),
    '', '## 收尾清单', '',
    '### 未完成 / 阻塞任务', '', open.length ? open.map((t) => `- ${t.id} [${t.status}] ${title(t.title)} · ${t.owner || '—'}${t.blockReason ? ' · ' + t.blockReason : ''}`).join('\n') : '（无）',
    '', '### 已完成任务', '', (board.tasks || []).filter((t) => t.status === 'done').map((t) => `- ${t.id} ${title(t.title)} · ${t.owner || '—'}`).join('\n') || '（无）',
    '', '### 质量门禁', '',
    `- 有证据完成：${completedEvidence.length ? completedEvidence.map(({ t }) => t.id).join('、') : '（无）'}`,
    `- 豁免完成：${waived.length ? waived.map(({ t }) => `${t.id}（原因：${t.acceptanceRecord.reason || '—'}，by ${t.acceptanceRecord.by || '—'}）`).join('；') : '（无）'}`,
    `- 待验收（门禁就绪）：${pendingGates.filter((x) => x.gate.ready).map(({ t }) => t.id).join('、') || '（无）'}`,
    `- 待验收（待补证据/未就绪）：${pendingGates.filter((x) => !x.gate.ready).map(({ t, gate }) => `${t.id}（${gate.level}）`).join('、') || '（无）'}`,
    `- 失败/未知检查：${failedChecks.length ? failedChecks.join('；') : '（无）'}`,
    `- 待处理门禁问题：${questions.length ? questions.map((q) => `  - ${q}`).join('\n') : '（无）'}`,
    `- 门禁警告：${warningCount} 条`,
    '', '### 缺证据的待验收/已完成任务', '', missingEvidence.length ? missingEvidence.map((t) => `- ${t.id} [${t.status}] ${title(t.title)}`).join('\n') : '（无）',
    '', '### 未验证项', '', unverified.length ? unverified.map((u) => `- ${u}`).join('\n') : '（无）',
    '', '### 决策清单', '', (board.decisions || []).map((d) => `- ${d.id} ${title(d.title)}：${d.conclusion}`).join('\n') || '（无）',
    '', '### 证据清单', '', ev.map((e) => `- ${e.id} · ${e.taskId} · 文件 ${e.files?.join(', ') || '—'} · 检查 ${(e.checks || []).map((x) => `${x.command}=>${x.result}`).join('；') || '—'}`).join('\n') || '（无）',
    '', `### 写入重叠`, '', conflicts.length ? conflicts.map((f) => `- ${f.tasks.join(' ↔ ')}：${f.paths.join(' ↔ ')}`).join('\n') : '（无）', '',
  ];
  return lines.join('\n');
}
