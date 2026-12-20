// Standalone `herdr-team` launcher: open the same role-based team layout in
// Herdr without going through DSH or saving DSH tasks. State lives separately
// in ~/.dsh/herdr/herdr-team.json; it only closes workspaces it launched itself.

import {
  mkdirSync, readFileSync, renameSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve as resolvePath } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ensureAgentTrust } from './trust.js';
import { agentStartArgs, newAgentName, startAgentWithRetry } from './agents.js';
import { firstLeaf, isInternal } from './layout.js';
import { loadTeamTemplates, slotLabel, teamTemplatesPath } from './teams.js';
import { runBoardCli } from './board-cli.js';
import { createBoardService } from './board.js';

const str = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));

export function teamCliFile() {
  return process.env.HERDR_TEAM_FILE || join(homedir(), '.dsh', 'herdr', 'herdr-team.json');
}

const USAGE = [
  'herdr-team — 在 Herdr 里按角色快速开一个多栏 agent 工位',
  '',
  '用法：',
  '  herdr-team start [模板] --cwd <项目目录> [--title <标题>] [--focus]',
  '  herdr-team status',
  '  herdr-team close <工位 id>',
  '  herdr-team templates',
  '  herdr-team board show|closeout <团队 id> [--json]',
  '  herdr-team task list|add|update|claim|block|resume|submit|accept|reject|cancel ...',
  '  herdr-team contract set <团队 id> --as lead ...',
  '  herdr-team decision add <团队 id> --as <slot|lead> ...',
  '  herdr-team evidence add <团队 id> --as <slot|lead> ...',
  '  herdr-team inbox [list] <团队 id> [--as <slot>] [--unread]',
  '  herdr-team inbox ack <团队 id> --as <slot> --event <E-id|all>',
  '  herdr-team inbox replay <团队 id> --as lead [--slot <slot>] --event <E-id|all>',
  '',
  '模板：内置 frontend-backend（左右前端×后端）、builder-reviewer（实现×评审）、',
  '      top-bottom（上下前端×后端）、left-right-stack（左前端 / 右上后端 / 右下测试）；',
  '     自定义模板写在 ~/.dsh/herdr/team-templates.json（{ "templates": [ ... ] }）。',
  'start 只新建隔离 workspace 并启动各栏 agent；不会替你发送任务，',
  '切到 Herdr 后直接说话即可。--focus 会在 Herdr 内切到新工位（不抢系统前台）。',
].join('\n');

function loadTeams(file) {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    const rows = Array.isArray(j) ? j : (j && Array.isArray(j.teams) ? j.teams : []);
    return rows.filter((t) => t && t.id && t.workspaceId);
  } catch {
    return [];
  }
}

function saveTeams(file, teams) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify({ version: 1, teams }, null, 2));
  renameSync(tmp, file);
}

function extractWorkspace(result) {
  const rootPaneId = result?.root_pane?.pane_id ?? result?.root_pane?.id ?? result?.pane_id ?? result?.root_pane?.paneId ?? null;
  const workspaceId = result?.workspace?.workspace_id ?? result?.workspace?.id ?? result?.workspace_id ?? null;
  const tabId = result?.tab?.tab_id ?? result?.tab?.id ?? result?.tab_id ?? null;
  return { rootPaneId, workspaceId, tabId };
}

function isDirectory(dir) {
  try { return statSync(dir).isDirectory(); } catch { return false; }
}

function parseStart(rest) {
  const opts = { template: 'frontend-backend', title: '', cwd: '', focus: false, help: false };
  let templateSeen = false;
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok === '--help' || tok === '-h') { opts.help = true; continue; }
    if (tok === '--focus') { opts.focus = true; continue; }
    if (tok === '--cwd' || tok === '--title' || tok === '--template' || tok === '-C') {
      const value = rest[i + 1];
      if (value == null || value.startsWith('--')) throw new Error(`${tok} 需要一个值`);
      i++;
      if (tok === '--cwd' || tok === '-C') opts.cwd = value;
      else if (tok === '--title') opts.title = value;
      else { opts.template = value; templateSeen = true; }
      continue;
    }
    if (tok.startsWith('-')) throw new Error(`未知选项：${tok}`);
    if (!templateSeen) { opts.template = tok; templateSeen = true; continue; }
    throw new Error(`多余的参数：${tok}`);
  }
  return opts;
}

export async function runTeamCli(argv = [], deps = {}) {
  const out = typeof deps.out === 'function' ? deps.out : (s) => console.log(s);
  const err = typeof deps.err === 'function' ? deps.err : (s) => console.error(s);
  const cmd = argv[0];
  const rest = argv.slice(1);

  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    out(USAGE);
    return 0;
  }
  if (cmd === 'templates' || cmd === 'template') {
    const templates = Array.isArray(deps.templates)
      ? deps.templates
      : loadTeamTemplates({ file: deps.templatesFile || teamTemplatesPath() });
    const lines = templates.map((t) => {
      const panes = (t.panes || []).map((p) => `${slotLabel(p.slot)} ${p.role}（${p.kind}）`).join(' | ');
      return `- ${t.id} · ${t.title}${t.description ? '\n  ' + t.description : ''}\n  ${panes}`;
    });
    out(lines.join('\n') || '（暂无模板）');
    return 0;
  }

  if (['board', 'task', 'contract', 'decision', 'evidence', 'inbox'].includes(cmd)) {
    return runBoardCli(argv, {
      boards: deps.boards || createBoardService(),
      inbox: deps.inbox, out, err, env: deps.env || process.env, now: deps.now,
    });
  }

  const file = deps.file || teamCliFile();
  const { cli, server } = deps;
  const makeName = deps.makeName || newAgentName;
  const startAgent = deps.startAgent || startAgentWithRetry;
  const trust = deps.trust || ensureAgentTrust;

  if (cmd === 'status' || cmd === 'list') {
    const teams = loadTeams(file);
    if (!teams.length) { out('还没有由 herdr-team 打开的工位。'); return 0; }
    let agents = null;
    let rosterError = null;
    try {
      if (!cli) throw new Error('herdr CLI 不可用');
      agents = await cli.listAgents();
      if (!Array.isArray(agents)) agents = [];
    } catch (e) {
      rosterError = (e && e.message) || String(e);
    }
    const lines = [];
    for (const team of teams) {
      lines.push(`${team.id} · ${team.title} · workspace ${team.workspaceId} · ${team.cwd}`);
      for (const p of team.panes || []) {
        let status = '未知';
        if (agents) {
          const a = agents.find((x) => x && x.pane_id === p.paneId);
          status = a ? (a.agent_status || 'unknown') : '未找到';
        }
        lines.push(`  ${slotLabel(p.slot)} · ${p.role}（${p.kind}）· ${p.agentName} · pane ${p.paneId} · [${status}]`);
      }
    }
    if (rosterError) lines.push(`（Herdr 名册读取失败：${rosterError}；以上状态可能过期）`);
    out(lines.join('\n'));
    return 0;
  }

  if (cmd === 'close') {
    const wanted = String(rest[0] || '').trim();
    if (!wanted) { err('用法：herdr-team close <工位 id>'); return 2; }
    const teams = loadTeams(file);
    const matches = teams.filter((t) => t.id === wanted || t.id.startsWith(wanted));
    if (!matches.length) { err(`未找到工位：${wanted}`); return 1; }
    if (matches.length > 1) { err(`id 前缀不唯一：${wanted}`); return 1; }
    const team = matches[0];
    if (!server || !cli) { err('herdr 环境不可用'); return 1; }
    const s = await server.ensureRunning({ autoStart: false });
    if (!s || !s.ok) {
      err('Herdr server 未运行，无法关闭 workspace；请先在 Herdr 中启动它。');
      return 1;
    }
    try {
      await cli.workspaceClose(team.workspaceId);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      if (!/not.?found|unknown workspace|no such|does not exist|doesn'?t exist|不存在/i.test(msg)) {
        err('关闭 workspace 失败：' + msg);
        return 1;
      }
    }
    saveTeams(file, teams.filter((t) => t.id !== team.id));
    if (deps.boards) {
      try {
        await deps.boards.closeTeam(team.id, { actor: { kind: 'lead' } });
      } catch (e) {
        if (e && e.code !== 'BOARD_NOT_FOUND') {
          err('关闭团队板警告：' + ((e && e.message) || String(e)));
        }
      }
    }
    out(`已关闭工位 ${team.id}「${team.title}」（workspace ${team.workspaceId}）`);
    return 0;
  }

  if (cmd === 'start') {
    let opts;
    try { opts = parseStart(rest); } catch (e) { err(e.message + '\n\n' + USAGE); return 2; }
    if (opts.help) { out(USAGE); return 0; }
    if (!opts.cwd) { err('start 需要 --cwd <项目目录>'); return 2; }
    const baseCwd = resolvePath(opts.cwd);
    if (!isDirectory(baseCwd)) { err(`项目目录不存在或不是目录：${baseCwd}`); return 1; }
    if (!cli || !server) { err('herdr 环境不可用'); return 1; }

    const templates = Array.isArray(deps.templates)
      ? deps.templates
      : loadTeamTemplates({ file: deps.templatesFile || teamTemplatesPath() });
    const template = templates.find((t) => t.id === opts.template);
    if (!template) {
      err(`未知模板：${opts.template}\n可用模板：${templates.map((t) => t.id).join(', ')}`);
      return 1;
    }
    const title = str(opts.title, 80) || template.title || opts.template;

    const leaves = [];
    for (const leaf of template.panes || []) {
      const raw = leaf.cwd == null ? '' : String(leaf.cwd).trim();
      const cwd = !raw ? baseCwd : (isAbsolute(raw) ? raw : resolvePath(baseCwd, raw));
      if (!isDirectory(cwd)) {
        err(`栏位 ${slotLabel(leaf.slot)} · ${leaf.role} 的工作目录不存在：${cwd}`);
        return 1;
      }
      leaves.push({ slot: leaf.slot, role: leaf.role, kind: leaf.kind || 'claude', cwd });
    }
    if (leaves.length < 2) { err('模板至少需要 2 个 pane'); return 1; }

    const ensured = await server.ensureRunning({ autoStart: true });
    if (!ensured || !ensured.ok) {
      err('Herdr server 不可用：' + ((ensured && (ensured.error || ensured.state)) || '未知原因'));
      return 1;
    }

    // Manual launch still pre-trusts Claude dirs so no trust dialog appears in the panes.
    try {
      const seen = new Set();
      for (const leaf of leaves) {
        if (!['claude', 'codex'].includes(String(leaf.kind || '').toLowerCase())) continue;
        const key = leaf.cwd.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        try { trust(leaf.cwd, { kind: leaf.kind }); } catch { /* non-fatal */ }
      }
    } catch { /* non-fatal */ }

    let wsResult;
    try {
      wsResult = await cli.workspaceCreate({
        cwd: baseCwd, label: title.slice(0, 40), focus: opts.focus,
      });
    } catch (e) {
      err('创建 workspace 失败：' + ((e && e.message) || String(e)));
      return 1;
    }
    const { rootPaneId, workspaceId, tabId } = extractWorkspace(wsResult);
    if (!rootPaneId || !workspaceId) {
      if (workspaceId) { try { await cli.workspaceClose(workspaceId); } catch { /* ignore */ } }
      err('workspace create 返回不完整：' + JSON.stringify(wsResult));
      return 1;
    }

    const rollback = async (message) => {
      try { await cli.workspaceClose(workspaceId); } catch (e) {
        err(`回滚 workspace 失败：${(e && e.message) || e}`);
      }
      err(message);
      return 1;
    };

    const firstLeafOf = (n) => {
      let cur = n;
      while (isInternal(cur)) cur = cur.first;
      const leaf = leaves.find((p) => p.slot === cur.slot);
      return leaf || leaves[0];
    };
    const realize = async (node, paneId) => {
      if (!isInternal(node)) {
        const leaf = leaves.find((p) => p.slot === node.slot);
        if (!leaf) throw new Error('布局引用了未知栏位：' + node.slot);
        return [{ ...leaf, paneId }];
      }
      const split = await cli.paneSplit({
        pane: paneId,
        direction: node.direction,
        ratio: node.ratio,
        cwd: firstLeafOf(node.second).cwd,
        focus: false,
      });
      const newPaneId = split?.pane?.pane_id ?? split?.pane?.id ?? split?.pane_id ?? null;
      if (!newPaneId) throw new Error('pane split 未返回新 pane：' + JSON.stringify(split));
      return [
        ...(await realize(node.first, paneId)),
        ...(await realize(node.second, newPaneId)),
      ];
    };
    let splitPanes;
    try {
      splitPanes = await realize(template.layout, rootPaneId);
    } catch (e) {
      return rollback('布局创建失败：' + ((e && e.message) || String(e)));
    }

    const panes = [];
    for (const p of splitPanes) {
      const agentName = makeName(p.slot);
      try {
        await startAgent(cli, agentName, {
          kind: p.kind, pane: p.paneId, timeoutMs: 60000, sleep: deps.sleep, logger: deps.logger,
          args: agentStartArgs(p.kind),
        });
      } catch (e) {
        return rollback(`agent 启动失败（${slotLabel(p.slot)} · ${p.role}）：${((e && e.message) || String(e))}`);
      }
      panes.push({
        slot: p.slot, role: p.role, kind: p.kind, cwd: p.cwd,
        paneId: p.paneId, agentName,
      });
    }

    const id = 'tm' + Date.now().toString(36) + randomBytes(3).toString('hex');
    if (deps.boards) {
      try {
        await deps.boards.createTeam({
          id, title, cwd: baseCwd, objective: title, template: template.id, workspaceId,
          members: panes.map((p) => ({
            slot: p.slot, role: p.role, kind: p.kind, cwd: p.cwd,
            paneId: p.paneId, agentName: p.agentName,
          })),
        });
      } catch (e) {
        return rollback('创建团队板失败：' + ((e && e.message) || String(e)));
      }
    }
    const record = {
      id, title, template: template.id, cwd: baseCwd, workspaceId, tabId,
      panes, createdAt: Date.now(),
    };
    try {
      const prev = loadTeams(file);
      saveTeams(file, [record, ...prev]);
    } catch (e) {
      return rollback('保存工位记录失败：' + ((e && e.message) || String(e)));
    }

    const lines = [
      `已开工位 ${id}「${title}」`,
      `模板：${template.id} · workspace ${workspaceId}${tabId ? ' · tab ' + tabId : ''} · 目录 ${baseCwd}${opts.focus ? ' · 已切到该 workspace' : ''}`,
    ];
    for (const p of panes) {
      lines.push(`  ${slotLabel(p.slot)} · ${p.role}（${p.kind}）· agent ${p.agentName} · pane ${p.paneId}`);
    }
    if (deps.boards) lines.push(`团队板：herdr-team board show ${id}`);
    lines.push(`查看：herdr-team status    关闭：herdr-team close ${id}`);
    out(lines.join('\n'));
    return 0;
  }

  err(`未知子命令：${cmd}\n\n${USAGE}`);
  return 2;
}
