import { createBoardService } from './board.js';
import { BoardError } from './board.js';

export const BOARD_USAGE = [
  'herdr-team board show <teamId> [--json]        # 只读查看团队板',
  'herdr-team board closeout <teamId> [--json]    # 只读收尾材料',
  'herdr-team task list <teamId> [--json]',
  'herdr-team task add <teamId> --as lead --title <t> [--description <d>] [--owner <slot>|--owner none] [--owns "a|b"] [--depends-on "T-001|T-002"] [--acceptance "a|b"] [--revision N]',
  'herdr-team task update <teamId> <taskId> --as lead [--title <t>] [--description <d>] [--owner <slot>|none] [--owns "a|b"] [--depends-on "T-001|T-002"] [--acceptance "a|b"] [--revision N]',
  'herdr-team task claim|block|resume|submit <teamId> <taskId> --as <slot> [--reason <r>] [--revision N]',
  'herdr-team task accept|reject|cancel <teamId> <taskId> --as lead [--reason <r>] [--revision N]',
  'herdr-team contract set <teamId> --as lead [--interfaces "a|b"] [--boundaries "a|b"] [--acceptance "a|b"] [--test-command <cmd>] [--revision N]',
  'herdr-team decision add <teamId> --as <slot|lead> --title <t> --conclusion <c> [--rationale <r>] [--impact "a|b"] [--revision N]',
  'herdr-team evidence add <teamId> --as <slot|lead> --task <T-id> [--files "a|b"] [--commits "c1|c2"] [--check "cmd => result"] [--unverified "a|b"] [--note <n>] [--revision N]',
].join('\n');

const splitList = (v) => (v == null ? undefined : String(v).split('|').map((s) => s.trim()).filter(Boolean));
const asActor = (flags, env = process.env) => {
  const raw = String(flags.as || env.HERDR_TEAM_SLOT || '').trim();
  if (!raw) throw new BoardError('INVALID_INPUT', '写操作需要 --as <slot|lead>（或设置 HERDR_TEAM_SLOT）');
  return raw === 'lead' ? { kind: 'lead' } : { kind: 'member', slot: raw };
};
function parseArgs(argv) {
  const pos = []; const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--json' || t === '--help' || t === '-h') { flags[t === '--json' ? 'json' : 'help'] = true; continue; }
    if (t.startsWith('--')) {
      const k = t.slice(2); const v = argv[i + 1];
      if (v == null || v.startsWith('--')) throw new BoardError('INVALID_INPUT', `${t} 需要一个值`);
      i++;
      if (k === 'check') (flags.checks ||= []).push(v); else flags[k] = v;
      continue;
    }
    pos.push(t);
  }
  return { pos, flags };
}
function checksOf(vals) {
  return (vals || []).map((raw) => {
    const at = raw.indexOf('=>'); if (at < 0) throw new BoardError('INVALID_INPUT', '--check 格式应为 "命令 => 结果"');
    return { command: raw.slice(0, at).trim(), result: raw.slice(at + 2).trim() };
  });
}
function rev(flags) {
  if (flags.revision == null) return undefined;
  const n = Number(flags.revision); if (!Number.isInteger(n) || n < 0) throw new BoardError('INVALID_INPUT', '--revision 必须是非负整数');
  return n;
}
function ownerArg(v) { return v == null ? undefined : (v === 'none' ? null : v); }

export async function runBoardCli(argv = [], deps = {}) {
  const out = typeof deps.out === 'function' ? deps.out : (s) => console.log(s);
  const err = typeof deps.err === 'function' ? deps.err : (s) => console.error(s);
  const boards = deps.boards || createBoardService();
  const [cmd, sub, ...rest] = argv;
  try {
    const { pos, flags } = parseArgs(rest);
    if (!cmd || flags.help || cmd === 'help') { out(BOARD_USAGE); return 0; }
    const print = (value, text) => { if (flags.json) out(JSON.stringify(value, null, 2)); else out(text); };
    if (cmd === 'board' && sub === 'show') {
      const id = pos[0]; if (!id) throw new BoardError('INVALID_INPUT', '需要 teamId');
      const r = await boards.show(id); print({ board: r.board, conflicts: r.conflicts }, r.text); return 0;
    }
    if (cmd === 'board' && sub === 'closeout') {
      const id = pos[0]; if (!id) throw new BoardError('INVALID_INPUT', '需要 teamId');
      const r = await boards.summarize(id); print({ board: r.board, conflicts: r.conflicts, text: r.text }, r.text); return 0;
    }
    if (cmd === 'task' && sub === 'list') {
      const id = pos[0]; if (!id) throw new BoardError('INVALID_INPUT', '需要 teamId');
      const r = await boards.show(id); print({ tasks: r.board.tasks, conflicts: r.conflicts }, r.board.tasks.length ? r.board.tasks.map((t) => `${t.id} [${t.status}] ${t.title} · owner ${t.owner || '—'}${t.blockReason ? ' · ' + t.blockReason : ''}`).join('\n') : '（暂无任务）'); return 0;
    }
    const teamId = pos[0];
    if (cmd === 'task' && sub === 'add') {
      if (!teamId || !flags.title) throw new BoardError('INVALID_INPUT', '用法：task add <teamId> --as lead --title <t> ...');
      const r = await boards.addTask(teamId, { title: flags.title, description: flags.description, ownerSlot: ownerArg(flags.owner) ?? null, owns: splitList(flags.owns) || [], dependsOn: splitList(flags['depends-on']) || [], acceptance: splitList(flags.acceptance) || [] }, { actor: asActor(flags, deps.env), expectedRevision: rev(flags) });
      print(r, `已添加 ${r.task.id} ${r.task.title}`); return 0;
    }
    if (cmd === 'task' && sub === 'update') {
      const taskId = pos[1]; if (!teamId || !taskId) throw new BoardError('INVALID_INPUT', '用法：task update <teamId> <taskId> --as lead ...');
      const patch = {};
      if (flags.title !== undefined) patch.title = flags.title;
      if (flags.description !== undefined) patch.description = flags.description;
      const ow = ownerArg(flags.owner); if (ow !== undefined) patch.ownerSlot = ow;
      if (flags.owns !== undefined) patch.owns = splitList(flags.owns) || [];
      if (flags['depends-on'] !== undefined) patch.dependsOn = splitList(flags['depends-on']) || [];
      if (flags.acceptance !== undefined) patch.acceptance = splitList(flags.acceptance) || [];
      const r = await boards.updateTask(teamId, taskId, patch, { actor: asActor(flags, deps.env), expectedRevision: rev(flags) });
      print(r, `已更新 ${r.task.id} ${r.task.title}`); return 0;
    }
    if (cmd === 'task' && ['claim', 'block', 'resume', 'submit', 'accept', 'reject', 'cancel'].includes(sub)) {
      const taskId = pos[1]; if (!teamId || !taskId) throw new BoardError('INVALID_INPUT', `用法：task ${sub} <teamId> <taskId> --as <slot|lead>`);
      const r = await boards.transitionTask(teamId, taskId, sub, { actor: asActor(flags, deps.env), reason: flags.reason, expectedRevision: rev(flags) });
      print(r, `${r.task.id} → ${r.task.status}（负责人：${r.task.owner || '—'}）`); return 0;
    }
    if (cmd === 'contract' && sub === 'set') {
      if (!teamId) throw new BoardError('INVALID_INPUT', '用法：contract set <teamId> --as lead ...');
      const input = {};
      for (const [flag, key] of [['interfaces', 'interfaces'], ['boundaries', 'boundaries'], ['acceptance', 'acceptance']]) if (flags[flag] !== undefined) input[key] = splitList(flags[flag]) || [];
      if (flags['test-command'] !== undefined) input.testCommand = flags['test-command'];
      const r = await boards.setContract(teamId, input, { actor: asActor(flags, deps.env), expectedRevision: rev(flags) });
      print(r, `契约已更新到 v${r.contract.version}`); return 0;
    }
    if (cmd === 'decision' && sub === 'add') {
      if (!teamId || !flags.title || !flags.conclusion) throw new BoardError('INVALID_INPUT', '用法：decision add <teamId> --title <t> --conclusion <c> ...');
      const r = await boards.addDecision(teamId, { title: flags.title, conclusion: flags.conclusion, rationale: flags.rationale || '', impact: splitList(flags.impact) || [] }, { actor: asActor(flags, deps.env), expectedRevision: rev(flags) });
      print(r, `已记录决策 ${r.decision.id}：${r.decision.title}`); return 0;
    }
    if (cmd === 'evidence' && sub === 'add') {
      if (!teamId || !flags.task) throw new BoardError('INVALID_INPUT', '用法：evidence add <teamId> --task <T-id> ...');
      const r = await boards.addEvidence(teamId, { taskId: flags.task, files: splitList(flags.files) || [], commits: splitList(flags.commits) || [], checks: checksOf(flags.checks), unverified: splitList(flags.unverified) || [], note: flags.note || '' }, { actor: asActor(flags, deps.env), expectedRevision: rev(flags) });
      print(r, `已记录证据 ${r.evidence.id}（任务 ${r.evidence.taskId}）`); return 0;
    }
    err('未知团队板命令：' + argv.join(' ') + '\n\n' + BOARD_USAGE); return 2;
  } catch (e) {
    if (e instanceof BoardError) { err(`错误 [${e.code}] ${e.message}`); return 1; }
    throw e;
  }
}
