// Workstation domain service — 双栏/多栏工位。
//
// One create() call opens a NEW isolated Herdr workspace, shapes its pane tree
// with `pane split` (default: one split to the right), starts one agent per
// pane, persists the workstation in the ledger, then optionally sends each
// pane's first task. Any failure before the ledger write rolls the workspace
// back; first-task failures keep the live agents and are reported as warnings.

import { isAbsolute, resolve as resolvePath } from 'node:path';
import { ACTIVE_STATUSES } from './ledger.js';
import { ensureAgentTrust } from './trust.js';
import { agentStartArgs, newAgentName, startAgentWithRetry } from './agents.js';
import { composePrompt, normalizePreamble } from './prompt.js';
import {
  applySlotOverrides, dualLayout, firstLeaf, isInternal, normalizeLayout, presetLayout,
} from './layout.js';
import {
  briefsDir, buildTeamBrief, getTeamTemplate, rememberRecentProject, slotLabel,
  writeBriefFile,
} from './teams.js';

const str = (v, max = 20000) => (v == null ? '' : String(v).trim().slice(0, max));

export function createWorkstationService(deps = {}) {
  const {
    cli, server, ledger, watcher, logger, resolveCwd, boards = null,
    autoTrust = true,
    preamble = '',
    getTemplate = (id) => getTeamTemplate(id),
    draftBrief = (data) => buildTeamBrief(data),
    writeBrief = writeBriefFile,
    briefDir = briefsDir(),
    rememberProject = rememberRecentProject,
    makeName = newAgentName,
    startAgent = startAgentWithRetry,
    trust = ensureAgentTrust,
    sleep,
  } = deps;

  const log = (level, msg) => {
    if (logger?.[level]) { try { logger[level](msg); } catch { /* ignore */ } }
  };
  const prefix = normalizePreamble(preamble);

  function serverFailure(r) {
    if (r?.state === 'denied') return 'herdr socket access denied by DSH sandbox; run with danger-full-access.';
    if (r?.state === 'missing') return 'herdr executable not found.';
    if (r?.state === 'stopped') return 'herdr server is not running.';
    return r?.error || 'server unavailable';
  }

  async function ensureServer(autoStart) {
    const r = await server.ensureRunning({ autoStart });
    return r && r.ok ? { ok: true } : { ok: false, reason: serverFailure(r) };
  }

  function prepareLayout(args) {
    let layout;
    let template = null;
    let preset = false;
    if (args.layout) {
      layout = args.layout;
    } else if (args.template) {
      const id = str(args.template, 48);
      template = typeof getTemplate === 'function' ? getTemplate(id) : null;
      if (!template) throw new Error(`未知工位模板：${id}`);
      layout = template.layout;
    } else if (args.layoutPreset) {
      layout = presetLayout(args.layoutPreset).layout;
      preset = true;
    } else {
      layout = dualLayout(args.left || {}, args.right || {});
    }
    let normalized = normalizeLayout(layout);
    const ov = {};
    if (template) {
      // Templates overrides keep the original slot-keyed contract (left/right).
      if (args.left != null) ov.left = args.left;
      if (args.right != null) ov.right = args.right;
    } else if (preset) {
      // Layout presets: left/right target the first/second pane whatever their
      // slot names are (top/bottom for vertical), so tools work across layouts.
      if (args.left != null) ov[normalized.leaves[0].slot] = args.left;
      if (args.right != null) ov[normalized.leaves[1].slot] = args.right;
    }
    if (args.overrides != null) {
      if (typeof args.overrides !== 'object' || Array.isArray(args.overrides)) throw new Error('overrides 必须是按栏位名索引的对象');
      const known = new Set(normalized.leaves.map((l) => l.slot));
      for (const [slot, patch] of Object.entries(args.overrides)) {
        if (!known.has(slot)) throw new Error(`overrides 包含未知栏位：${slot}`);
        if (patch == null) continue;
        if (typeof patch !== 'object' || Array.isArray(patch)) throw new Error(`overrides.${slot} 必须是对象`);
        ov[slot] = { ...(ov[slot] || {}), ...patch };
      }
    }
    if (Object.keys(ov).length) {
      normalized = normalizeLayout(applySlotOverrides(normalized.layout, ov));
    }
    return { ...normalized, template };
  }

  async function create(args = {}, { sid } = {}) {
    const warnings = [];
    const fail = (reason) => ({ created: false, reason, warnings });

    let prepared;
    try {
      prepared = prepareLayout(args);
    } catch (e) {
      return fail(e.message);
    }
    const { template, layout } = prepared;

    const baseCwd = str(args.cwd, 500)
      || (typeof resolveCwd === 'function' ? (resolveCwd(sid) || '') : '')
      || str(firstLeaf(layout).cwd, 500);
    if (!baseCwd) return fail('工作目录不能为空：请填写工位目录（或从有目录的 DSH 会话发起）');

    // Resolve pane cwds: empty inherits base; relative paths are relative to base.
    const leaves = [];
    for (const leaf of prepared.leaves) {
      const rawCwd = leaf.cwd == null ? '' : String(leaf.cwd).trim();
      leaves.push({
        slot: leaf.slot,
        role: str(leaf.role, 40),
        kind: str(leaf.kind, 32) || 'claude',
        cwd: !rawCwd ? baseCwd : (isAbsolute(rawCwd) ? rawCwd : resolvePath(baseCwd, rawCwd)),
        prompt: str(leaf.prompt, 8000),
      });
    }
    // The normalized tree still holds the unexpanded leaf cwds; resolve them
    // once here and use the resolved values both for split cwd and records.
    const resolvedCwd = new Map(leaves.map((l) => [l.slot, l.cwd]));
    const title = str(args.title, 80)
      || leaves.map((l) => l.role).join(' × ');
    const objective = str(args.objective, 20000);
    const templateId = template?.id || str(args.template, 48) || null;
    const focus = args.focus === true;

    const autoBoardTasks = (list) => list.filter((l) => String(l.prompt || '').trim()).map((l) => {
      const first = String(l.prompt).trim().split(/\r?\n/)[0].slice(0, 80);
      return { key: `slot-${l.slot}`, title: `${l.role || slotLabel(l.slot)} · ${first}`.slice(0, 120), description: String(l.prompt).trim(), ownerSlot: l.slot, owns: [], acceptance: [], dependsOn: [] };
    });
    const isPlainObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
    const boardOptions = boards ? {
      contract: isPlainObject(args.contract) ? args.contract : {},
      tasks: Array.isArray(args.tasks) ? args.tasks : autoBoardTasks(leaves),
    } : null;
    if (boards) {
      // Invalid board drafts are programmer/caller mistakes: reject before any
      // Herdr workspace exists, preserving the coded error for tool/API callers.
      boards.validateDraft({ title, cwd: baseCwd, objective, members: leaves, contract: boardOptions.contract, tasks: boardOptions.tasks });
    }

    const ensured = await ensureServer(true);
    if (!ensured.ok) return fail(ensured.reason);

    if (autoTrust) {
      const seen = new Set();
      for (const pane of leaves) {
        if (!['claude', 'codex'].includes(String(pane.kind || '').toLowerCase()) || !pane.cwd) continue;
        const key = pane.cwd.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        try {
          const t = trust(pane.cwd, { logger, kind: pane.kind });
          log('info', '[herdr] trust: ' + JSON.stringify(t));
        } catch (e) {
          log('warn', '[herdr] trust failed: ' + (e && e.message));
        }
      }
    }

    let wsResult;
    try {
      wsResult = await cli.workspaceCreate({
        cwd: baseCwd, label: title.slice(0, 40), focus,
      });
    } catch (e) {
      return fail('创建 workspace 失败：' + ((e && e.message) || String(e)));
    }
    log('info', '[herdr] workstation workspaceCreate: ' + JSON.stringify(wsResult));
    const rootPaneId = wsResult?.root_pane?.pane_id
      ?? wsResult?.root_pane?.id
      ?? wsResult?.pane_id
      ?? wsResult?.root_pane?.paneId
      ?? null;
    const workspaceId = wsResult?.workspace?.workspace_id
      ?? wsResult?.workspace?.id
      ?? wsResult?.workspace_id
      ?? null;
    const tabId = wsResult?.tab?.tab_id ?? wsResult?.tab?.id ?? wsResult?.tab_id ?? null;

    const rollback = async (reason) => {
      if (workspaceId) {
        try { await cli.workspaceClose(workspaceId); } catch (e) {
          warnings.push('回滚 workspace 失败：' + ((e && e.message) || String(e)));
        }
      }
      return fail(reason);
    };

    if (!rootPaneId) return rollback('workspace create 未返回 root pane：' + JSON.stringify(wsResult));
    if (!workspaceId) return rollback('workspace create 未返回 workspace id：' + JSON.stringify(wsResult));

    // Materialize the layout tree. At each internal node the original pane
    // region stays `first`; the new pane from pane split owns `second`.
    async function realize(node, paneId) {
      if (!isInternal(node)) {
        return [{ ...node, cwd: resolvedCwd.get(node.slot) ?? node.cwd, paneId }];
      }
      const secondFirst = firstLeaf(node.second);
      const splitCwd = resolvedCwd.get(secondFirst.slot) || secondFirst.cwd || baseCwd;
      const split = await cli.paneSplit({
        pane: paneId,
        direction: node.direction,
        ratio: node.ratio,
        cwd: splitCwd,
        focus: false,
      });
      const newPaneId = split?.pane?.pane_id ?? split?.pane?.id ?? split?.pane_id ?? null;
      if (!newPaneId) throw new Error('pane split 未返回新 pane：' + JSON.stringify(split));
      const firstPanes = await realize(node.first, paneId);
      const secondPanes = await realize(node.second, newPaneId);
      return [...firstPanes, ...secondPanes];
    }

    let realized;
    try {
      realized = await realize(layout, rootPaneId);
    } catch (e) {
      return rollback('布局创建失败：' + ((e && e.message) || String(e)));
    }
    if (realized.length < 2) return rollback('布局创建结果少于 2 个 pane');

    const recordPanes = realized.map((p) => ({
      slot: p.slot,
      role: p.role,
      kind: p.kind,
      cwd: p.cwd,
      paneId: p.paneId,
      agentName: null,
      taskId: null,
      prompt: p.prompt || '',
      prompted: false,
      promptError: null,
    }));

    // Start every agent only after all splits: each pane is then at a clean
    // shell prompt, independent of whether an agent tolerates live splitting.
    for (const pane of recordPanes) {
      pane.agentName = makeName(pane.slot);
      try {
        const started = await startAgent(cli, pane.agentName, {
          kind: pane.kind, pane: pane.paneId, timeoutMs: 60000, sleep, logger,
          args: agentStartArgs(pane.kind, { autoTrust }),
        });
        log('info', `[herdr] workstation start ${pane.agentName}: ` + JSON.stringify(started));
      } catch (e) {
        return rollback(`agent start 失败（${slotLabel(pane.slot)} · ${pane.role}）：` + ((e && e.message) || String(e)));
      }
    }

    // Shared brief: with a board the brief is rendered by BoardService; without
    // one keep the existing standalone draft/write path for backward compatibility.
    let briefPath = null;
    const customBrief = typeof args.brief === 'string' && args.brief.trim() ? args.brief : null;
    if (!boards) {
      try {
        const briefContent = customBrief || draftBrief({
          title,
          objective,
          cwd: baseCwd,
          template: templateId || '',
          panes: recordPanes.map((p) => ({
            slot: p.slot, role: p.role, kind: p.kind, cwd: p.cwd, prompt: p.prompt,
          })),
          createdAt: Date.now(),
        });
        briefPath = await writeBrief(briefContent, { dir: briefDir, prefix: 'team' });
      } catch (e) {
        briefPath = null;
        warnings.push('写入共同 brief 失败：' + ((e && e.message) || String(e)));
      }
    }

    const station = ledger.createWorkstation({
      sessionId: sid || null,
      title,
      cwd: baseCwd,
      workspaceId,
      tabId,
      panes: recordPanes.map((p) => ({
        slot: p.slot, role: p.role, kind: p.kind, cwd: p.cwd,
        paneId: p.paneId, agentName: p.agentName, taskId: null,
        prompted: false, promptError: null,
      })),
      template: templateId,
      layout: prepared.layout,
      briefPath,
      objective,
    });
    if (boards) {
      try {
        const createdBoard = await boards.createTeam({
          id: station.id, title, cwd: baseCwd, objective, template: templateId, workspaceId, tabId,
          leadSessionId: sid || null,
          members: recordPanes.map((p) => ({
            slot: p.slot, role: p.role, kind: p.kind, cwd: p.cwd, paneId: p.paneId, agentName: p.agentName,
          })),
          brief: customBrief || undefined,
          ...boardOptions,
        });
        briefPath = createdBoard.board.briefPath;
        ledger.updateWorkstation(station.id, { briefPath });
      } catch (e) {
        warnings.push('创建团队板失败');
        try { ledger.closeWorkstation(station.id); } catch { /* best effort */ }
        return rollback('创建团队板失败：' + ((e && e.message) || String(e)));
      }
    }
    // Keep prompt text working-local only (persisted tasks already hold it);
    // pane records in the workstation stay compact.
    const panes = station.panes;

    const briefNote = () => (briefPath
      ? `团队协作 brief：${briefPath}\n开工前请先阅读该文件，遵守其中的角色分工、边界与共同约定。\n\n`
      : '');
    const boardForPrompt = boards ? (await boards.show(station.id)).board : null;
    const boardPromptNote = (pane) => {
      if (!boardForPrompt) return '';
      const mine = (boardForPrompt.tasks || []).filter((t) => t.owner === pane.slot);
      const taskLines = mine.length ? mine.map((t) => `- ${t.id} ${t.title}（${t.status}）`).join('\n') + '\n' : '';
      return `团队板：${station.id}\n你是 ${slotLabel(pane.slot)}（${pane.role}，负责人栏位名 --as ${pane.slot}）。\n${taskLines}先读团队 brief 和契约，用 herdr-team task claim ${station.id} <taskId> --as ${pane.slot} 认领你的任务；提交前用 herdr-team evidence add 记录证据。\n\n`;
    };

    let anyPrompted = false;
    for (let i = 0; i < recordPanes.length; i++) {
      const source = recordPanes[i];
      const pane = panes[i];
      if (!source.prompt) continue;
      const task = ledger.create({
        sessionId: sid || null,
        target: pane.paneId,
        paneId: pane.paneId,
        workspaceId,
        kind: pane.kind,
        title: `${title} · ${pane.role}`,
        prompt: source.prompt,
        cwd: pane.cwd,
        workstationId: station.id,
        slot: pane.slot,
        role: pane.role,
      });
      pane.taskId = task.id;
      ledger.updateWorkstation(station.id, { panes });
      try {
        await cli.prompt(pane.paneId, composePrompt(prefix, (boards ? boardPromptNote(pane) : '') + briefNote() + source.prompt));
        ledger.transition(task.id, 'working', { lastAgentStatus: pane.kind === 'qwen' ? 'working' : null });
        pane.prompted = true;
        pane.promptError = null;
        anyPrompted = true;
      } catch (e) {
        const reason = (e && e.message) || String(e);
        ledger.transition(task.id, 'failed', { error: reason });
        pane.prompted = false;
        pane.promptError = reason;
        warnings.push(`${slotLabel(pane.slot)} · ${pane.role} 首条任务发送失败：${reason}`);
      }
      ledger.updateWorkstation(station.id, { panes });
    }
    if (anyPrompted) watcher.start();

    try {
      if (typeof rememberProject === 'function') {
        rememberProject({ cwd: baseCwd, template: templateId || '', title });
      }
    } catch { /* recent projects is best-effort */ }

    return {
      created: true,
      workstationId: station.id,
      workspaceId,
      tabId,
      title,
      template: templateId,
      cwd: baseCwd,
      briefPath,
      panes: panes.map((p) => ({
        slot: p.slot,
        role: p.role,
        kind: p.kind,
        cwd: p.cwd,
        paneId: p.paneId,
        agentName: p.agentName,
        taskId: p.taskId || null,
        prompted: p.prompted === true,
        promptError: p.promptError || null,
      })),
      warnings,
    };
  }

  function list({ sid, sessionId, includeClosed = false } = {}) {
    return ledger.listWorkstations({
      sessionId: sid || sessionId || undefined,
      includeClosed,
    });
  }

  function findStation(args) {
    const id = typeof args === 'string'
      ? args
      : String(args?.workstationId || args?.id || '').trim();
    if (!id) return { error: '缺少工位 id' };
    const ws = ledger.getWorkstation(id);
    if (!ws) return { error: `工位不存在：${id}` };
    return { ws };
  }

  function findPane(ws, slot) {
    const wanted = String(slot || '').trim();
    if (!wanted) return { error: '缺少槽位 slot' };
    const pane = (ws.panes || []).find((p) => p.slot === wanted);
    if (!pane) return { error: `工位 ${ws.id} 没有槽位「${wanted}」` };
    return { pane };
  }

  function followupPrompt(ws, text) {
    const note = ws.briefPath
      ? `团队协作 brief：${ws.briefPath}（若尚未阅读，请先阅读并遵守角色与边界约定。）\n\n`
      : '';
    return composePrompt(prefix, note + text);
  }

  async function sendToPane(ws, pane, text, { sid } = {}) {
    const base = { slot: pane.slot, paneId: pane.paneId, role: pane.role };
    const existing = pane.taskId ? ledger.get(pane.taskId) : null;
    const activeTask = existing && ACTIVE_STATUSES.has(existing.status) ? existing : null;
    let task = activeTask;
    if (!task) {
      task = ledger.create({
        sessionId: ws.sessionId || sid || null,
        target: pane.paneId,
        paneId: pane.paneId,
        workspaceId: ws.workspaceId,
        kind: pane.kind,
        title: `${ws.title} · ${pane.role}（追加）`,
        prompt: text,
        cwd: pane.cwd,
        workstationId: ws.id,
        slot: pane.slot,
        role: pane.role,
      });
      pane.taskId = task.id;
      ledger.updateWorkstation(ws.id, { panes: ws.panes });
    }
    try {
      await cli.prompt(pane.paneId, followupPrompt(ws, text));
    } catch (e) {
      const reason = (e && e.message) || String(e);
      if (!activeTask) {
        ledger.transition(task.id, 'failed', { error: reason });
        pane.promptError = reason;
        ledger.updateWorkstation(ws.id, { panes: ws.panes });
      }
      return { ...base, sent: false, taskId: task.id, reason };
    }
    // A new follow-up after the previous task ended becomes a fresh working task.
    if (!activeTask) {
      ledger.transition(task.id, 'working', { lastAgentStatus: null });
      pane.promptError = null;
      ledger.updateWorkstation(ws.id, { panes: ws.panes });
    } else {
      ledger.transition(task.id, 'working', { lastAgentStatus: null });
      ledger.appendEvent(task.id, { type: 'followup', text: text.slice(0, 2000) });
      pane.promptError = null;
      ledger.updateWorkstation(ws.id, { panes: ws.panes });
    }
    watcher.start();
    return { ...base, sent: true, taskId: task.id };
  }

  async function message(args = {}, { sid } = {}) {
    const found = findStation(args);
    if (found.error) return { sent: false, reason: found.error };
    const { ws } = found;
    const text = str(args.text, 8000);
    if (!text) return { sent: false, reason: '消息内容不能为空' };
    const fp = findPane(ws, args.slot);
    if (fp.error) return { sent: false, reason: fp.error };
    const ensured = await ensureServer(false);
    if (!ensured.ok) return { sent: false, reason: ensured.reason };
    const r = await sendToPane(ws, fp.pane, text, { sid });
    return { ...r, workstationId: ws.id };
  }

  async function broadcast(args = {}, { sid } = {}) {
    const found = findStation(args);
    if (found.error) return { sent: false, reason: found.error };
    const { ws } = found;
    const text = str(args.text, 8000);
    if (!text) return { sent: false, reason: '消息内容不能为空' };
    if (!Array.isArray(ws.panes) || !ws.panes.length) {
      return { sent: false, reason: `工位 ${ws.id} 没有可用 pane` };
    }
    const ensured = await ensureServer(false);
    if (!ensured.ok) return { sent: false, reason: ensured.reason };
    const results = [];
    for (const pane of [...ws.panes]) {
      results.push(await sendToPane(ws, pane, text, { sid }));
    }
    const okCount = results.filter((r) => r.sent).length;
    return {
      sent: okCount === results.length,
      partial: okCount > 0 && okCount < results.length,
      workstationId: ws.id,
      sentCount: okCount,
      results,
      warnings: results.filter((r) => !r.sent).map((r) => `${slotLabel(r.slot)} · ${r.role} 发送失败：${r.reason}`),
    };
  }

  function formatSummaryText({ ws, panes, tasks }) {
    const lines = [
      `# 工位收口素材 · ${ws.title || ws.id}`,
      '',
      `- 工位 ID：${ws.id}`,
      `- workspace：${ws.workspaceId || '（未知）'}${ws.tabId ? ' · tab ' + ws.tabId : ''}`,
      `- 项目目录：${ws.cwd || '（未指定）'}`,
      `- 共同 brief：${ws.briefPath || '（无）'}`,
      `- 共同目标：${ws.objective || '（未填写，按工位标题与各栏任务理解）'}`,
      '',
      '## 各栏状态与最近输出',
    ];
    for (const p of panes) {
      lines.push(
        '',
        `### ${p.label} · ${p.role}（${p.kind}）`,
        `- 状态：${p.status} · agent ${p.agentName || '（未知）'} · pane ${p.paneId || '（未知）'}`,
        `- 目录：${p.cwd || '（未指定）'}`,
        `- 当前任务：${p.task ? `${p.task.id} [${p.task.status}] ${p.task.title || ''}` : '（无）'}`,
      );
      if (p.task?.error) lines.push(`- 任务错误：${p.task.error}`);
      lines.push('- 最近输出：', '```text', p.output || '（未读取到输出）', '```');
    }
    lines.push('', '## 任务记录');
    if (!tasks.length) lines.push('- （暂无任务）');
    for (const t of tasks) {
      lines.push(`- ${t.id} [${t.status}] ${t.title || ''}${t.error ? ' · ' + t.error : ''}`);
    }
    lines.push('', '> 这是只读汇总素材；请由 DSH 代理结合任务原始需求写成简洁收口，并保留未验证/风险项。', '');
    return lines.join('\n');
  }

  async function summarize(args = {}) {
    const found = findStation(args);
    if (found.error) return { ok: false, reason: found.error };
    const { ws } = found;
    let agents = [];
    let listError = null;
    try {
      agents = await cli.listAgents();
      if (!Array.isArray(agents)) agents = [];
    } catch (e) {
      listError = (e && e.message) || String(e);
    }
    const panes = [];
    for (const p of ws.panes || []) {
      const agent = agents.find((a) => a && a.pane_id === p.paneId) || null;
      const task = p.taskId ? ledger.get(p.taskId) : null;
      let output = '';
      let readError = null;
      if (p.paneId) {
        try {
          output = String(await cli.readAgent(p.paneId, { source: 'recent-unwrapped', lines: 120 }) || '').slice(-6000);
        } catch (e) {
          readError = (e && e.message) || String(e);
          output = String(task?.output || '').slice(-6000);
        }
      }
      panes.push({
        slot: p.slot,
        label: slotLabel(p.slot),
        role: p.role,
        kind: p.kind,
        cwd: p.cwd,
        paneId: p.paneId,
        agentName: p.agentName,
        status: agent?.agent_status || 'missing',
        task: task ? {
          id: task.id, status: task.status, title: task.title,
          error: task.error || null, updatedAt: task.updatedAt,
        } : null,
        output,
        readError,
      });
    }
    const tasks = ledger.list({})
      .filter((t) => t.workstationId === ws.id)
      .map((t) => ({
        id: t.id, status: t.status, title: t.title, slot: t.slot, role: t.role,
        error: t.error || null, updatedAt: t.updatedAt,
      }));
    const material = {
      ok: true,
      workstationId: ws.id,
      title: ws.title,
      workspaceId: ws.workspaceId,
      cwd: ws.cwd,
      briefPath: ws.briefPath || null,
      objective: ws.objective || '',
      closedAt: ws.closedAt || null,
      generatedAt: Date.now(),
      listError,
      panes,
      tasks,
    };
    let text = formatSummaryText({ ws, panes, tasks });
    if (boards) {
      try {
        const teamSummary = await boards.summarize(ws.id);
        if (teamSummary?.text) text += '\n\n---\n\n' + teamSummary.text;
      } catch (e) {
        if (!e || e.code !== 'BOARD_NOT_FOUND') log('warn', '[herdr] board summarize failed: ' + ((e && e.message) || e));
      }
    }
    return { ...material, text };
  }

  async function close(args = {}, { sid } = {}) {
    const found = findStation(args);
    if (found.error) return { closed: false, reason: found.error };
    const { ws } = found;
    if (ws.closedAt) return { closed: false, reason: `工位已关闭：${ws.id}` };
    if (sid && ws.sessionId && sid !== ws.sessionId) {
      return { closed: false, reason: '只能关闭当前会话创建的工位' };
    }
    if (!ws.workspaceId) return { closed: false, reason: '工位记录缺少 workspaceId，无法关闭' };
    const ensured = await ensureServer(false);
    if (!ensured.ok) return { closed: false, reason: ensured.reason };
    try {
      await cli.workspaceClose(ws.workspaceId);
    } catch (e) {
      const msg = (e && e.message) || String(e);
      // Already gone (e.g. closed by hand in Herdr): finish local state below.
      if (!/not.?found|unknown workspace|no such|does not exist|doesn'?t exist|不存在/i.test(msg)) {
        return { closed: false, reason: '关闭 workspace 失败：' + msg };
      }
    }
    for (const t of ledger.list({})) {
      if (t.workstationId === ws.id && ACTIVE_STATUSES.has(t.status)) {
        ledger.transition(t.id, 'cancelled', { error: 'workstation closed' });
      }
    }
    ledger.closeWorkstation(ws.id);
    const warnings = [];
    if (boards) {
      try { await boards.closeTeam(ws.id, { actor: { kind: 'lead' } }); }
      catch (e) { if (e.code !== 'BOARD_NOT_FOUND') warnings.push('关闭团队板警告：' + ((e && e.message) || String(e))); }
    }
    return { closed: true, workstationId: ws.id, workspaceId: ws.workspaceId, ...(warnings.length ? { warnings } : {}) };
  }

  return { create, list, close, message, broadcast, summarize };
}
