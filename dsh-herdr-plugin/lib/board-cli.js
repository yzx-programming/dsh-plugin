import { createBoardService } from './board.js';
import { BoardError } from './board.js';
import { InboxStore } from './inbox.js';
import { assessTaskGate, CHECK_STATUSES } from './gate.js';
import { acceptanceLabel } from './board-format.js';

export const BOARD_USAGE = [
  'herdr-team board show <teamId> [--json]        # 只读查看团队板',
  'herdr-team board closeout <teamId> [--json]    # 只读收尾材料',
  'herdr-team task list <teamId> [--json]',
  'herdr-team task add <teamId> --as lead --title <t> [--description <d>] [--owner <slot>|--owner none] [--owns "a|b"] [--depends-on "T-001|T-002"] [--acceptance "a|b"] [--revision N]',
  'herdr-team task update <teamId> <taskId> --as lead [--title <t>] [--description <d>] [--owner <slot>|none] [--owns "a|b"] [--depends-on "T-001|T-002"] [--acceptance "a|b"] [--revision N]',
  'herdr-team task claim|block|resume|submit <teamId> <taskId> --as <slot> [--reason <r>] [--revision N]',
  'herdr-team task accept <teamId> <taskId> --as lead [--reason <r>] [--override-reason <why>] [--revision N]   # 门禁未过时需显式豁免理由',
  'herdr-team task reject|cancel <teamId> <taskId> --as lead [--reason <r>] [--revision N]',
  'herdr-team contract set <teamId> --as lead [--interfaces "a|b"] [--boundaries "a|b"] [--acceptance "a|b"] [--test-command <cmd>] [--audience "left|right"] [--revision N]',
  'herdr-team decision add <teamId> --as <slot|lead> --title <t> --conclusion <c> [--rationale <r>] [--impact "a|b"] [--audience "left|right"] [--revision N]',
  'herdr-team evidence add <teamId> --as <slot|lead> --task <T-id> [--files "a|b"] [--commits "c1|c2"] [--check "cmd => result [=> pass|fail|unknown]"] [--unverified "a|b"] [--note <n>] [--revision N]',
  'herdr-team inbox [list] <teamId> [--as <slot>] [--unread] [--json]',
  'herdr-team inbox ack <teamId> --as <slot> [--event <E-id|all>]',
  'herdr-team inbox replay <teamId> --as lead [--slot <slot>] [--event <E-id|all>]',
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
    const parts = raw.split('=>').map((s) => s.trim());
    if (parts.length < 2 || parts.length > 3 || !parts[0] || !parts[1]) throw new BoardError('INVALID_INPUT', '--check 格式应为 "命令 => 结果 [=> pass|fail|unknown]"');
    if (parts.length === 2) return { command: parts[0], result: parts[1], status: 'unknown' };
    const status = parts[2].toLowerCase();
    if (!CHECK_STATUSES.includes(status)) throw new BoardError('INVALID_INPUT', '--check 状态只能是 pass / fail / unknown');
    return { command: parts[0], result: parts[1], status };
  });
}
function audienceOf(flags) {
  if (flags.audience === undefined) return undefined;
  const slots = splitList(flags.audience) || [];
  if (!slots.length) throw new BoardError('INVALID_INPUT', '--audience 需要至少一个成员栏位名（用 | 分隔）');
  return slots;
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
  const inboxStore = deps.inbox?.inbox || deps.inbox || new InboxStore({ dir: boards.store.dir, store: boards.store, now: deps.now });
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
      const r = await boards.show(id);
      const tasks = r.board.tasks.map((t) => ({ ...t, gate: assessTaskGate(r.board, t) }));
      print({ tasks, conflicts: r.conflicts }, tasks.length ? tasks.map((t) => `${t.id} [${t.status} · 门禁 ${acceptanceLabel(t, t.gate)}] ${t.title} · owner ${t.owner || '—'}${t.blockReason ? ' · ' + t.blockReason : ''}`).join('\n') : '（暂无任务）'); return 0;
    }
    if (cmd === 'inbox') {
      const action = ['list', 'ack', 'replay'].includes(sub) ? sub : 'list';
      const teamId = ['list', 'ack', 'replay'].includes(sub) ? pos[0] : sub;
      if (!teamId) throw new BoardError('INVALID_INPUT', '用法：inbox [list] <teamId> [--as <slot>] [--unread]；inbox ack|replay ...');
      let board;
      try { board = await boards.store.read(teamId); } catch { throw new BoardError('BOARD_NOT_FOUND', `团队 ${teamId} 不存在`); }
      const known = new Set([...(board.members || []).map((m) => m.slot), 'lead']);
      const actorSlot = flags.as ? String(flags.as).trim() : null;
      if (actorSlot && !known.has(actorSlot)) throw new BoardError('INVALID_INPUT', `--as ${actorSlot} 不是该团队成员或 lead`);
      const eventId = String(flags.event || 'all').trim() || 'all';
      if (action === 'list') {
        let rows = await inboxStore.list(teamId, { slot: actorSlot });
        if (flags.unread) rows = rows.filter((d) => d.state !== 'acked');
        const summary = await inboxStore.summary(teamId, { slot: actorSlot });
        const visibleSummary = flags.unread ? { ...summary, visible: rows.length } : summary;
        print({ teamId, filter: { slot: actorSlot, unread: !!flags.unread }, summary: visibleSummary, deliveries: rows }, [
          `收件箱 ${teamId}${actorSlot ? ` · ${actorSlot}` : ''}${flags.unread ? ' · 未读' : ''}：${rows.length} 条（待投递 ${summary.pending} / 投递中 ${summary.delivering} / 已投递 ${summary.delivered} / 失败 ${summary.failed} / 已读 ${summary.acked}）`,
          ...rows.map((d) => `- ${d.eventId} · ${d.slot} · ${d.state} · ${d.type}：${d.summary}${d.lastError ? `（错误：${d.lastError}）` : ''}`),
        ].join('\n'));
        return 0;
      }
      if (action === 'ack') {
        if (!actorSlot) throw new BoardError('INVALID_INPUT', 'inbox ack 需要 --as <slot>');
        const r = await inboxStore.ack(teamId, { slot: actorSlot, eventId, now: deps.now ? deps.now() : Date.now() });
        print(r, `已读：匹配 ${r.matched} 条，更新 ${r.changed} 条（团队 ${teamId}，${actorSlot}）`); return 0;
      }
      const actor = asActor(flags, deps.env);
      if (actor.kind !== 'lead') throw new BoardError('FORBIDDEN', 'inbox replay 只能由 Tech Lead 执行');
      const slot = flags.slot ? String(flags.slot).trim() : null;
      if (slot && !known.has(slot)) throw new BoardError('INVALID_INPUT', `--slot ${slot} 不是该团队成员`);
      const r = await inboxStore.replay(teamId, { slot, eventId, now: deps.now ? deps.now() : Date.now() });
      print(r, `重投：匹配 ${r.matched} 条，重置 ${r.changed} 条（团队 ${teamId}${slot ? `，${slot}` : ''}）`); return 0;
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
      const r = await boards.transitionTask(teamId, taskId, sub, { actor: asActor(flags, deps.env), reason: flags.reason, overrideReason: flags['override-reason'], expectedRevision: rev(flags) });
      const gateNote = r.task.status === 'done' ? ` · ${r.task.acceptanceRecord?.kind === 'waiver' ? '已豁免完成' : '证据通过'}` : (sub === 'submit' && r.gate ? ` · 门禁 ${acceptanceLabel(r.task, r.gate)}` : '');
      print(r, `${r.task.id} → ${r.task.status}（负责人：${r.task.owner || '—'}）${gateNote}`); return 0;
    }
    if (cmd === 'contract' && sub === 'set') {
      if (!teamId) throw new BoardError('INVALID_INPUT', '用法：contract set <teamId> --as lead ...');
      const input = {};
      for (const [flag, key] of [['interfaces', 'interfaces'], ['boundaries', 'boundaries'], ['acceptance', 'acceptance']]) if (flags[flag] !== undefined) input[key] = splitList(flags[flag]) || [];
      if (flags['test-command'] !== undefined) input.testCommand = flags['test-command'];
      const audience = audienceOf(flags); if (audience !== undefined) input.audience = audience;
      const r = await boards.setContract(teamId, input, { actor: asActor(flags, deps.env), expectedRevision: rev(flags) });
      print(r, `契约已更新到 v${r.contract.version}`); return 0;
    }
    if (cmd === 'decision' && sub === 'add') {
      if (!teamId || !flags.title || !flags.conclusion) throw new BoardError('INVALID_INPUT', '用法：decision add <teamId> --title <t> --conclusion <c> ...');
      const audience = audienceOf(flags);
      const r = await boards.addDecision(teamId, { title: flags.title, conclusion: flags.conclusion, rationale: flags.rationale || '', impact: splitList(flags.impact) || [], ...(audience !== undefined ? { audience } : {}) }, { actor: asActor(flags, deps.env), expectedRevision: rev(flags) });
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
