// Tool definitions exposed to the DSH agent (the LLM orchestrating herdr).
//
// Confirmation gate: every side-effecting tool asks the user through
// ctx.userQuestions.ask BEFORE acting (the same service behind the native
// ask_user_question tool). The request shape mirrors that tool exactly:
//   { questions: [{ id, question, header?, options?:[{label,description?}], multi_select? }] }
// The answer echoes each question id with `selected` (empty == skipped) and
// `custom`. choiceFrom() parses defensively; M1 logs the raw answer.
//
// Origin routing: at dispatch time we capture the calling agent via
// ctx.agents.currentInitiator() and keep it in originAgents (sessionId->agent)
// so the watcher can followup() state-change events back into that session.

import { loadTeamTemplates, slotLabel } from './teams.js';

const str = (maxLength) => ({ type: 'string', maxLength });
const obj = (properties, required) => ({ type: 'object', additionalProperties: false, properties, required });

function sessionIdOf(agent) {
  if (!agent) return null;
  return agent.session?.id ?? agent.sessionId ?? agent.session?.sessionId ?? agent.id ?? null;
}

// Extract the chosen label/custom text for a question id from an ask answer.
function choiceFrom(answer, qid) {
  if (!answer) return null;
  const items = answer.answers ?? answer.results ?? answer.questions ?? (Array.isArray(answer) ? answer : []);
  if (!Array.isArray(items)) return null;
  const item = items.find((x) => x && (x.id === qid || x.questionId === qid)) ?? items[0];
  if (!item) return null;
  let sel = item.selected;
  if (Array.isArray(sel)) sel = sel[0];
  if (typeof sel === 'string' && sel.trim()) return sel.trim();
  if (item.custom != null && String(item.custom).trim()) return String(item.custom).trim();
  if (item.value != null) return String(item.value);
  if (item.label != null) return String(item.label);
  return null;
}

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

export function createTools({
  ctx, cli, server, ledger, watcher, originAgents, dispatcher, workstations, boards, inbox, resolveCwd, logger,
}) {
  const log = (level, msg) => { if (logger?.[level]) { try { logger[level](msg); } catch { /* ignore */ } } };

  async function confirm(question, header, options) {
    const uq = ctx.get?.('userQuestions') ?? ctx.userQuestions;
    if (!uq || typeof uq.ask !== 'function') {
      // No question service: fail closed for side effects.
      return { ok: false, reason: 'userQuestions service unavailable; cannot confirm side effect' };
    }
    const qid = 'herdr_confirm';
    let answer;
    try {
      answer = await uq.ask({ questions: [{ id: qid, question, header, options, multi_select: false }] });
    } catch (e) {
      const msg = (e && e.message) || String(e);
      // Web GUI 的应答器只接受绑定到当前会话的提问；插件根上下文发起的 ask 会被拒
      // （"no user-questions answerer accepted the request"）。此时改由调用 agent 用它
      // 自己的 ask_user_question 征得用户同意，再以 confirmed:true 重调本工具。
      if (/answerer|no user-questions/i.test(msg)) return { ok: false, needsConfirmation: true, reason: msg };
      return { ok: false, reason: 'confirm failed: ' + msg };
    }
    log('info', '[herdr] confirm answer: ' + JSON.stringify(answer));
    const choice = choiceFrom(answer, qid);
    const yes = options[0] && options[0].label;
    return { ok: choice === yes, choice, answer };
  }

  // 确认门禁：confirmed:true 表示调用 agent 已用它自己的 ask_user_question 征得用户同意，
  // 直接放行；否则尝试内置 ask，若 Web GUI 拒绝（needsConfirmation）则要求 agent 先问用户。
  async function gate(args, question, header, options) {
    if (args && args.confirmed === true) return { ok: true };
    return confirm(question, header, options);
  }
  const CONFIRM_HINT = '需要用户确认：本工具内置确认通道在 Web GUI 不可用。请先用 ask_user_question 向用户展示下列确认内容并征得明确同意，再以 confirmed:true 重新调用本工具（未经用户同意不得置 confirmed:true）：\n';

  async function ensureServer(autoStart) {
    const r = await server.ensureRunning({ autoStart });
    if (!r.ok) {
      const hint = r.state === 'denied'
        ? 'herdr socket access is denied by the DSH sandbox. Run this session with danger-full-access.'
        : r.state === 'missing' ? 'herdr executable not found.'
        : r.state === 'stopped' ? 'herdr server is not running. Use herdr_server action=start.'
        : (r.error || 'server unavailable');
      throw new Error(hint);
    }
    return r;
  }

  function captureOrigin(execAgent) {
    let agent = execAgent || null;
    if (!agent) { try { agent = ctx.agents?.currentInitiator?.() ?? null; } catch { /* ignore */ } }
    const sid = sessionIdOf(agent);
    if (agent && sid) originAgents.set(sid, agent);
    log('info', `[herdr] origin agent sid=${sid}`);
    return { agent, sid };
  }

  const agentsTool = {
    name: 'herdr_agents',
    description: 'List the coding agents currently managed by herdr (read-only). Returns each agent pane target (workspace:pane), kind, status (idle/working/blocked/done/unknown), cwd and title. Use this to find a target before dispatching or reading.',
    parameters: obj({}, []),
    output: { schema: obj({ agents: { type: 'array' } }, ['agents']), render: (args, value) => [{ type: 'text', text: `${(value.agents || []).length} agent(s)` }] },
    async execute() {
      await ensureServer(false);
      const agents = await cli.listAgents();
      const rows = agents.map((a) => ({
        target: a.pane_id, kind: a.agent, status: a.agent_status, cwd: a.cwd,
        title: a.terminal_title_stripped || a.name || '', focused: a.focused,
      }));
      return { agents: rows };
    },
  };

  const dispatchTool = {
    name: 'herdr_dispatch',
    description: 'Dispatch a task to a herdr coding agent. With `target` (an existing agent pane like wM:p3) it prompts that agent; without target it creates a NEW isolated workspace (no-focus), starts an agent of `kind` there, and prompts it. The new agent working directory defaults to the CURRENT DSH SESSION working directory (override with `cwd`). Requires explicit user confirmation: FIRST ask the user via ask_user_question, then call again with confirmed:true only after they approve. The task is tracked in the ledger and state changes are reported back to this conversation automatically.',
    parameters: obj({
      prompt: str(8000),
      target: str(64),
      kind: str(32),
      title: str(120),
      cwd: { type: 'string', maxLength: 500, description: 'Working directory for the new agent. Omit to use the current DSH session working directory.' },
      confirmed: { type: 'boolean' },
    }, ['prompt']),
    output: {
      schema: obj({ dispatched: { type: 'boolean' }, taskId: { type: 'string' }, target: { type: 'string' }, reason: { type: 'string' } }, ['dispatched']),
      render: (args, value) => [{ type: 'text', text: value.dispatched ? `dispatched ${value.taskId} -> ${value.target}` : `not dispatched: ${value.reason || ''}` }],
    },
    async execute(args, exec) {
      const prompt = String(args.prompt || '').trim();
      if (!prompt) return { dispatched: false, reason: 'empty prompt' };
      const kind = String(args.kind || 'claude');
      const title = String(args.title || prompt.slice(0, 60));
      const targetArg = args.target ? String(args.target) : null;
      // 先捕获来源会话，便于在确认卡里展示将使用的默认目录（= 会话 cwd）。
      const { sid } = captureOrigin(exec?.agent);
      const cwd = args.cwd ? String(args.cwd)
        : (typeof resolveCwd === 'function' ? (resolveCwd(sid) || undefined) : undefined);

      const c = await gate(args, 
        `分派任务给 herdr agent？\n\n标题：${title}\n类型：${kind}\n目标：${targetArg || '新建隔离 workspace'}\n目录：${cwd || '（会话默认）'}\n内容：\n${prompt.slice(0, 1200)}`,
        '确认分派',
        [{ label: '确认分派', description: '在 herdr 中执行该任务' }, { label: '取消', description: '不执行' }],
      );
      if (c.needsConfirmation) return { dispatched: false, taskId: '', target: '', reason: CONFIRM_HINT + '本次 herdr_dispatch 分派（prompt/kind/title/target/cwd 见调用参数）' };
      if (!c.ok) return { dispatched: false, taskId: '', target: '', reason: c.choice ? 'cancelled by user' : (c.reason || 'skipped') };

      const res = await dispatcher({ prompt, target: targetArg, kind, title, cwd }, { sid });
      // 归一化：DSH schema 不支持 type 数组/null，统一为字符串（缺省空串），丢弃额外字段。
      return { dispatched: !!res.dispatched, taskId: res.taskId || '', target: res.target || '', reason: res.reason || '' };
    },
  };

  const readTool = {
    name: 'herdr_read',
    description: 'Read recent terminal output of a herdr agent pane (read-only). target is the agent pane id (workspace:pane). source: visible|recent|recent-unwrapped|detection.',
    parameters: obj({ target: str(64), source: str(32), lines: { type: 'integer' } }, ['target']),
    output: { schema: obj({ text: { type: 'string' } }, ['text']), render: (args, value) => [{ type: 'text', text: String(value.text || '').slice(0, 400) }] },
    async execute(args) {
      await ensureServer(false);
      const text = await cli.readAgent(String(args.target), { source: args.source, lines: args.lines });
      return { text: String(text || '') };
    },
  };

  const respondTool = {
    name: 'herdr_respond',
    description: 'Respond to a herdr agent that is blocked/waiting (e.g. approve a permission prompt). Sends key presses such as ["y","Enter"] or ["1","Enter"], or submits text. Requires explicit user confirmation: FIRST ask via ask_user_question, then call again with confirmed:true only after approval. Use after a blocked event is reported back.',
    parameters: obj({
      target: str(64),
      keys: { type: 'array', items: { type: 'string' } },
      text: str(4000),
      confirmed: { type: 'boolean' },
    }, ['target']),
    output: { schema: obj({ sent: { type: 'boolean' }, reason: { type: 'string' } }, ['sent']), render: (args, value) => [{ type: 'text', text: value.sent ? 'responded' : `not sent: ${value.reason || ''}` }] },
    async execute(args) {
      const target = String(args.target);
      const keys = Array.isArray(args.keys) ? args.keys.map(String) : null;
      const text = args.text != null ? String(args.text) : null;
      if (!keys && text == null) return { sent: false, reason: 'provide keys or text' };
      const desc = keys ? `按键 ${JSON.stringify(keys)}` : `文本 ${text.slice(0, 400)}`;
      const c = await gate(args, `向 herdr agent ${target} 发送响应？\n\n${desc}`, '确认响应',
        [{ label: '确认发送', description: '发送该响应' }, { label: '取消', description: '不发送' }]);
      if (c.needsConfirmation) return { sent: false, reason: CONFIRM_HINT + `向 herdr agent ${target} 发送响应（${desc}）` };
      if (!c.ok) return { sent: false, reason: c.choice ? 'cancelled by user' : (c.reason || 'skipped') };
      await ensureServer(false);
      if (keys) await cli.sendKeys(target, keys);
      else await cli.prompt(target, text);
      const t = ledger.findByTarget(target);
      if (t) { ledger.transition(t.id, 'working', { approvals: (t.approvals || 0) + 1 }); ledger.appendEvent(t.id, { type: 'responded', keys, text }); }
      watcher.start();
      return { sent: true };
    },
  };

  const tasksTool = {
    name: 'herdr_tasks',
    description: 'List dispatched herdr tasks tracked by this plugin (read-only). Shows status, target, title and last output. activeOnly=true filters to running/blocked tasks.',
    parameters: obj({ activeOnly: { type: 'boolean' } }, []),
    output: { schema: obj({ tasks: { type: 'array' } }, ['tasks']), render: (args, value) => [{ type: 'text', text: `${(value.tasks || []).length} task(s)` }] },
    async execute(args) {
      const tasks = ledger.list({ activeOnly: args.activeOnly === true }).map((t) => ({
        id: t.id, title: t.title, target: t.target, status: t.status, kind: t.kind,
        updatedAt: t.updatedAt, error: t.error, output: (t.output || '').slice(-600),
      }));
      return { tasks };
    },
  };

  const serverTool = {
    name: 'herdr_server',
    description: 'Manage the herdr server lifecycle. action=status probes (read-only); action=start launches a detached server (confirmed); action=stop stops ONLY a server this plugin started (confirmed). A user-owned running server is never stopped.',
    parameters: obj({ action: { type: 'string', enum: ['status', 'start', 'stop'] }, confirmed: { type: 'boolean' } }, ['action']),
    output: { schema: obj({ state: { type: 'string' }, ok: { type: 'boolean' }, error: { type: 'string' } }, ['state']), render: (args, value) => [{ type: 'text', text: `server ${value.state}${value.error ? ': ' + value.error : ''}` }] },
    async execute(args) {
      const action = String(args.action);
      if (action === 'status') {
        const state = await server.probe();
        return { state, ok: state === 'running', error: server.error || '' };
      }
      if (action === 'start') {
        const c = await gate(args, '启动 herdr 服务（detached 后台进程）？', '确认启动',
          [{ label: '确认启动', description: '启动 herdr server' }, { label: '取消', description: '不启动' }]);
        if (c.needsConfirmation) return { state: server.state, ok: false, error: CONFIRM_HINT + `herdr_server action=${action}` };
        if (!c.ok) return { state: server.state, ok: false, error: c.choice ? 'cancelled' : (c.reason || 'skipped') };
        const r = await server.start();
        return { state: r.state || server.state || 'unknown', ok: !!r.ok, error: r.error || '' };
      }
      if (action === 'stop') {
        const c = await gate(args, '停止由本插件启动的 herdr 服务？（用户自有的服务不会被停止）', '确认停止',
          [{ label: '确认停止', description: '停止插件启动的服务' }, { label: '取消', description: '不停止' }]);
        if (c.needsConfirmation) return { state: server.state, ok: false, error: CONFIRM_HINT + `herdr_server action=${action}` };
        if (!c.ok) return { state: server.state, ok: false, error: c.choice ? 'cancelled' : (c.reason || 'skipped') };
        const r = await server.stop();
        return { state: r.state ?? server.state ?? 'unknown', ok: !!r.ok, error: r.error || '' };
      }
      return { state: server.state, ok: false, error: 'unknown action' };
    },
  };

  // P1 团队板：随工位创建的结构化契约与任务；P1 的 outbox 只落盘，不自动推送。
  const boardContractSchema = { type: 'object', additionalProperties: false, properties: {
    interfaces: { type: 'array', items: { type: 'string' } }, boundaries: { type: 'array', items: { type: 'string' } },
    acceptance: { type: 'array', items: { type: 'string' } }, testCommand: { type: 'string' },
  } };
  const boardTaskSchema = { type: 'array', items: { type: 'object', additionalProperties: false, required: ['title'], properties: {
    key: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }, ownerSlot: { type: 'string' },
    owns: { type: 'array', items: { type: 'string' } }, acceptance: { type: 'array', items: { type: 'string' } }, dependsOn: { type: 'array', items: { type: 'string' } },
  } } };

  const workstationTool = {
    name: 'herdr_workstation',
    description: 'Open and manage a Herdr team workstation: an isolated workspace with one agent per pane (default one pane split to the right: left 前端/claude, right 后端/claude). create supports title, cwd (defaults to current DSH session directory), template (frontend-backend | builder-reviewer | top-bottom | left-right-stack | custom), layoutPreset (row = 左右双栏, column = 上下双栏, left-right-stack = 左一右二三栏, four-grid = 2×2 四宫格最多四工位), objective (shared goal written into a team brief), optional custom brief, focus, and per-pane overrides leftRole/leftKind/leftCwd/leftPrompt, rightRole/rightKind/rightCwd/rightPrompt (for named layouts left/right target the first/second pane). Optional contract (团队契约) and tasks (初始任务，key 可被 dependsOn 引用；未给 tasks 时每个带 prompt 的栏位自动生成任务) attach to a persistent team board. Empty prompts just open the environment; filled prompts are sent as first tasks and tracked. create/close/message/broadcast are side effects and require explicit user confirmation: FIRST ask via ask_user_question, then call with confirmed:true. list/templates/summarize are read-only. summarize returns read-only material for you to synthesize the final closeout report; it does not close the team. Use message to add a follow-up for one pane (slot like left/right/top/bottom), broadcast to send the same text to every pane.',
    parameters: obj({
      action: { type: 'string', enum: ['create', 'list', 'templates', 'close', 'message', 'broadcast', 'summarize'] },
      title: str(120),
      cwd: { type: 'string', maxLength: 500 },
      template: str(48),
      layoutPreset: { type: 'string', enum: ['row', 'column', 'left-right-stack', 'four-grid'] },
      objective: str(4000),
      contract: boardContractSchema,
      tasks: boardTaskSchema,
      brief: str(12000),
      focus: { type: 'boolean' },
      leftRole: str(40), leftKind: str(32), leftCwd: { type: 'string', maxLength: 500 }, leftPrompt: str(8000),
      rightRole: str(40), rightKind: str(32), rightCwd: { type: 'string', maxLength: 500 }, rightPrompt: str(8000),
      overrides: {
        type: 'object',
        description: '按栏位名覆盖角色/引擎/目录/首条任务；four-grid 的栏位为 left-top / left-bottom / right-top / right-bottom。',
        additionalProperties: {
          type: 'object',
          properties: { role: str(40), kind: str(32), cwd: str(500), prompt: str(8000) },
        },
      },
      workstationId: str(64),
      slot: str(32),
      text: str(8000),
      confirmed: { type: 'boolean' },
    }, ['action']),
    output: {
      schema: obj({
        ok: { type: 'boolean' },
        created: { type: 'boolean' },
        closed: { type: 'boolean' },
        text: { type: 'string' },
      }, ['ok', 'created', 'closed', 'text']),
      render: (args, value) => [{ type: 'text', text: String(value.text || '').slice(0, 300) }],
    },
    async execute(args, exec) {
      const action = String(args.action || '');
      const reply = (ok, text, extra = {}) => ({
        ok: !!ok, created: false, closed: false, text: String(text || ''), ...extra,
      });
      const wsId = String(args.workstationId || '').trim();

      if (action === 'templates') {
        const templates = typeof workstations.templates === 'function'
          ? workstations.templates()
          : loadTeamTemplates();
        const text = templates.length
          ? templates.map((t) => `- ${t.id} · ${t.title}${t.description ? '：' + t.description : ''}`).join('\n')
          : '（暂无工位模板）';
        return reply(true, text);
      }
      if (action === 'list') {
        const list = workstations.list({});
        if (!list.length) return reply(true, '暂无进行中的工位。');
        const lines = [];
        for (const ws of list) {
          lines.push(`${ws.id} · ${ws.title} · workspace ${ws.workspaceId} · ${ws.cwd || ''}`);
          for (const p of ws.panes || []) {
            lines.push(`  ${slotLabel(p.slot)} · ${p.role}（${p.kind}）· ${p.agentName} · pane ${p.paneId}${p.taskId ? ' · task ' + p.taskId : ''}`);
          }
          if (ws.briefPath) lines.push(`  brief: ${ws.briefPath}`);
        }
        return reply(true, lines.join('\n'));
      }
      if (action === 'summarize') {
        if (!wsId) return reply(false, 'summarize 需要 workstationId');
        const r = await workstations.summarize({ workstationId: wsId });
        if (!r.ok) return reply(false, '汇总失败：' + (r.reason || '未知原因'));
        return reply(true, r.text);
      }
      if (action === 'create') {
        const { sid } = captureOrigin(exec?.agent);
        const template = String(args.template || '').trim();
        const layoutPreset = String(args.layoutPreset || '').trim();
        const layoutLabel = { row: '左右双栏', column: '上下双栏', 'left-right-stack': '左一右二三栏', 'four-grid': '四宫格（最多四工位）' }[layoutPreset] || layoutPreset;
        const leftDefault = template ? '（按模板）' : '前端';
        const rightDefault = template ? '（按模板）' : '后端';
        const leftRole = args.leftRole || leftDefault;
        const rightRole = args.rightRole || rightDefault;
        const cwd = args.cwd || (typeof resolveCwd === 'function' ? (resolveCwd(sid) || '') : '');
        const q = [
          '创建 Herdr 团队工位？',
          '',
          `标题：${args.title || `${leftRole} × ${rightRole}`}`,
          template ? `模板：${template}` : `角色：左 ${leftRole}（${args.leftKind || 'claude'}） / 右 ${rightRole}（${args.rightKind || 'claude'}）`,
          !template && layoutPreset ? `布局：${layoutLabel}` : null,
          `目录：${cwd || '（未指定）'}`,
          `共同目标：${args.objective ? String(args.objective).slice(0, 500) : '（未填写）'}`,
          `契约字段：${Object.keys(args.contract || {}).length ? '已填' : '空'}；初始任务：${Array.isArray(args.tasks) ? args.tasks.length + ' 项' : '自动按 prompt 生成'}`,
          args.leftPrompt || args.rightPrompt ? `首条任务：左「${String(args.leftPrompt || '').slice(0, 180)}」 右「${String(args.rightPrompt || '').slice(0, 180)}」` : '首条任务：不发送（只开环境）',
          '',
          '将新建隔离 workspace 并启动各栏 agent；只关闭由本插件创建的这个 workspace。',
        ].filter(Boolean).join('\n');
        const c = await gate(args, q, '确认创建工位', [
          { label: '确认创建', description: '在 Herdr 新建隔离工位并启动 agent' },
          { label: '取消', description: '不创建' },
        ]);
        if (c.needsConfirmation) return reply(false, CONFIRM_HINT + q);
        if (!c.ok) return reply(false, c.choice ? '用户已取消创建工位' : (c.reason || 'skipped'));

        const createArgs = {
          title: args.title, cwd: args.cwd || undefined, focus: args.focus === true,
          template: template || undefined, objective: args.objective || undefined, brief: args.brief || undefined,
          contract: args.contract, tasks: args.tasks,
          layoutPreset: !template && layoutPreset ? layoutPreset : undefined,
          overrides: args.overrides,
        };
        const left = {};
        for (const [k, v] of [['role', args.leftRole], ['kind', args.leftKind], ['cwd', args.leftCwd], ['prompt', args.leftPrompt]]) {
          if (v != null && v !== '') left[k] = v;
        }
        const right = {};
        for (const [k, v] of [['role', args.rightRole], ['kind', args.rightKind], ['cwd', args.rightCwd], ['prompt', args.rightPrompt]]) {
          if (v != null && v !== '') right[k] = v;
        }
        if (Object.keys(left).length) createArgs.left = left;
        if (Object.keys(right).length) createArgs.right = right;

        let r;
        try {
          r = await workstations.create(createArgs, { sid });
        } catch (e) {
          return reply(false, '创建工位失败：' + ((e && e.message) || String(e)));
        }
        if (!r.created) return reply(false, '创建工位失败：' + (r.reason || '未知原因'));
        const lines = [
          `已创建工位 ${r.workstationId}「${r.title}」· workspace ${r.workspaceId}`,
          `目录：${r.cwd}${r.briefPath ? ' · brief: ' + r.briefPath : ''}`,
        ];
        for (const p of r.panes) {
          lines.push(`${slotLabel(p.slot)} · ${p.role}（${p.kind}）· ${p.agentName} · pane ${p.paneId} · ${p.prompted ? '首条任务已发送 ' + (p.taskId || '') : '待命（未发任务）'}${p.promptError ? ' · 发送失败：' + p.promptError : ''}`);
        }
        if (r.warnings && r.warnings.length) lines.push('注意：' + r.warnings.join('；'));
        return reply(true, lines.join('\n'), { created: true });
      }
      if (action === 'close') {
        if (!wsId) return reply(false, 'close 需要 workstationId');
        const { sid } = captureOrigin(exec?.agent);
        const c = await gate(args, `关闭团队工位 ${wsId} 的 workspace？\n\n只关闭由本插件创建的这个 workspace；其未完成任务会标为 cancelled，其他 workspace 不受影响。`, '确认关闭工位', [
          { label: '确认关闭', description: '关闭该工位的 Herdr workspace' },
          { label: '取消', description: '保留工位' },
        ]);
        if (c.needsConfirmation) return reply(false, CONFIRM_HINT + `关闭工位 ${wsId}`);
        if (!c.ok) return reply(false, c.choice ? '用户已取消关闭工位' : (c.reason || 'skipped'));
        const r = await workstations.close({ workstationId: wsId }, { sid });
        if (!r.closed) return reply(false, '关闭工位失败：' + (r.reason || '未知原因'));
        return reply(true, `已关闭工位 ${wsId}（workspace ${r.workspaceId || ''}）`, { closed: true });
      }
      if (action === 'message') {
        if (!wsId) return reply(false, 'message 需要 workstationId');
        const text = String(args.text || '').trim();
        if (!text) return reply(false, 'message 需要 text');
        const { sid } = captureOrigin(exec?.agent);
        const c = await gate(args, `向工位 ${wsId} 的 ${slotLabel(args.slot)} 追加消息？\n\n内容：\n${text.slice(0, 1200)}`, '确认发送消息', [
          { label: '确认发送', description: '发送该追加消息' },
          { label: '取消', description: '不发送' },
        ]);
        if (c.needsConfirmation) return reply(false, CONFIRM_HINT + `向工位 ${wsId} 的 ${slotLabel(args.slot)} 发送追加消息：${text.slice(0, 500)}`);
        if (!c.ok) return reply(false, c.choice ? '用户已取消发送' : (c.reason || 'skipped'));
        const r = await workstations.message({ workstationId: wsId, slot: args.slot, text }, { sid });
        if (!r.sent) return reply(false, '消息发送失败：' + (r.reason || '未知原因'));
        return reply(true, `已发送给工位 ${wsId} · ${slotLabel(r.slot)} · ${r.role}（task ${r.taskId || ''}）`);
      }
      if (action === 'broadcast') {
        if (!wsId) return reply(false, 'broadcast 需要 workstationId');
        const text = String(args.text || '').trim();
        if (!text) return reply(false, 'broadcast 需要 text');
        const { sid } = captureOrigin(exec?.agent);
        const c = await gate(args, `向工位 ${wsId} 的所有栏广播？\n\n内容：\n${text.slice(0, 1200)}`, '确认广播', [
          { label: '确认广播', description: '发送给工位内所有 agent' },
          { label: '取消', description: '不发送' },
        ]);
        if (c.needsConfirmation) return reply(false, CONFIRM_HINT + `向工位 ${wsId} 所有栏广播：${text.slice(0, 500)}`);
        if (!c.ok) return reply(false, c.choice ? '用户已取消广播' : (c.reason || 'skipped'));
        const r = await workstations.broadcast({ workstationId: wsId, text }, { sid });
        const lines = r.results.map((x) => `${slotLabel(x.slot)} · ${x.role}：${x.sent ? '已发送 ' + (x.taskId || '') : '失败：' + x.reason}`);
        if (!r.sent) return reply(false, (r.partial ? '部分发送成功：\n' : '广播失败：\n') + lines.join('\n'));
        return reply(true, `已广播给工位 ${wsId}（${r.sentCount} 栏）：\n` + lines.join('\n'));
      }
      return reply(false, '未知 action：' + action + '（可用 create/list/templates/close/message/broadcast/summarize）');
    },
  };

  function boardTool() {
    const ACTIONS = ['show', 'closeout', 'contract_set', 'task_add', 'task_update', 'task_accept', 'task_reject', 'decision_add', 'evidence_add'];
    const WRITE = new Set(ACTIONS.filter((a) => a !== 'show' && a !== 'closeout'));
    const boardChecksSchema = { type: 'array', items: { type: 'object', additionalProperties: false, required: ['command', 'result'], properties: { command: { type: 'string' }, result: { type: 'string' }, status: { type: 'string', enum: ['pass', 'fail', 'unknown'] } } } };
    return {
      name: 'herdr_board',
      description: 'Read and write the team board for one workstation. Read-only: show, closeout. Tech Lead writes (require explicit user confirmation: first ask via ask_user_question, then call confirmed:true): contract_set (update interfaces/boundaries/acceptance/testCommand; version increments; optional audience lists member slots, lead is added automatically), task_add, task_update (title/description/ownerSlot/owns/dependsOn/acceptance, never status), task_accept (blocked by evidence gate unless overrideReason gives an explicit human-approved waiver), task_reject (reason required), decision_add (optional audience), evidence_add. Tasks use T-001 ids; ownerSlot must be a member slot. evidence checks carry status pass/fail/unknown (omitted defaults to unknown); checks/fail/unknown without a pass block acceptance. Events are automatically written to the durable per-member inbox; handoff_ready fires when a completed task unblocks a dependent task.',
      parameters: obj({
        action: { type: 'string', enum: ACTIONS },
        workstationId: str(64), expectedRevision: { type: 'integer', minimum: 0 }, confirmed: { type: 'boolean' },
        interfaces: { type: 'array', items: { type: 'string' } }, boundaries: { type: 'array', items: { type: 'string' } }, acceptance: { type: 'array', items: { type: 'string' } }, testCommand: str(2000),
        audience: { type: 'array', items: { type: 'string' } },
        title: str(160), description: str(4000), ownerSlot: str(32), owns: { type: 'array', items: { type: 'string' } }, dependsOn: { type: 'array', items: { type: 'string' } },
        taskId: str(48), reason: str(2000), overrideReason: str(1000), conclusion: str(4000), rationale: str(4000), impact: { type: 'array', items: { type: 'string' } },
        files: { type: 'array', items: { type: 'string' } }, commits: { type: 'array', items: { type: 'string' } }, checks: boardChecksSchema, unverified: { type: 'array', items: { type: 'string' } }, note: str(4000),
      }, ['action', 'workstationId']),
      output: { schema: obj({ ok: { type: 'boolean' }, text: { type: 'string' } }, ['ok', 'text']), render: (a, v) => [{ type: 'text', text: String(v.text || '').slice(0, 300) }] },
      async execute(args) {
        const reply = (ok, text) => ({ ok: !!ok, text: String(text || '') });
        if (!boards) return reply(false, '团队板服务不可用');
        const id = String(args.workstationId || '').trim(); const action = String(args.action || '');
        if (!id) return reply(false, '需要 workstationId');
        try {
          if (action === 'show') return reply(true, (await boards.show(id)).text);
          if (action === 'closeout') return reply(true, (await boards.summarize(id)).text);
          if (!WRITE.has(action)) return reply(false, '未知 action：' + action);
          let label = action; let call;
          const opts = { actor: { kind: 'lead' }, expectedRevision: args.expectedRevision };
          if (action === 'contract_set') {
            const input = {}; for (const k of ['interfaces', 'boundaries', 'acceptance', 'testCommand']) if (args[k] !== undefined) input[k] = args[k];
            if (args.audience !== undefined) input.audience = args.audience;
            label = `更新团队 ${id} 的契约（新版本会通知${args.audience ? '指定受众' : '全体成员'}重新阅读 brief）`; call = () => boards.setContract(id, input, opts);
          } else if (action === 'task_add') {
            label = `给团队 ${id} 添加任务「${args.title || ''}」（负责人 ${args.ownerSlot || '待认领'}）`;
            call = () => boards.addTask(id, { title: args.title, description: args.description, ownerSlot: args.ownerSlot || null, owns: args.owns, acceptance: args.acceptance, dependsOn: args.dependsOn }, opts);
          } else if (action === 'task_update') {
            const patch = {};
            for (const [k, field] of [['title', 'title'], ['description', 'description'], ['ownerSlot', 'ownerSlot'], ['owns', 'owns'], ['dependsOn', 'dependsOn'], ['acceptance', 'acceptance']]) {
              if (args[k] !== undefined) patch[field] = k === 'ownerSlot' ? (args[k] === '' ? null : args[k]) : args[k];
            }
            label = `更新团队 ${id} 的任务 ${args.taskId}`; call = () => boards.updateTask(id, args.taskId, patch, opts);
          } else if (action === 'task_accept' || action === 'task_reject') {
            const act = action === 'task_accept' ? 'accept' : 'reject';
            const why = args.overrideReason || args.reason;
            label = `${act === 'accept' ? (args.overrideReason ? '豁免验收' : '验收通过') : '退回'}团队 ${id} 的任务 ${args.taskId}${why ? '：' + why : ''}`;
            call = () => boards.transitionTask(id, args.taskId, act, { ...opts, reason: args.reason, overrideReason: args.overrideReason });
          } else if (action === 'decision_add') {
            label = `记录团队 ${id} 的决策「${args.title || ''}」：${args.conclusion || ''}`;
            call = () => boards.addDecision(id, { title: args.title, conclusion: args.conclusion, rationale: args.rationale, impact: args.impact, ...(args.audience !== undefined ? { audience: args.audience } : {}) }, opts);
          } else if (action === 'evidence_add') {
            label = `为团队 ${id} 的任务 ${args.taskId} 记录证据`;
            call = () => boards.addEvidence(id, { taskId: args.taskId, files: args.files, commits: args.commits, checks: args.checks, unverified: args.unverified, note: args.note }, opts);
          }
          const c = await gate(args, `确认${label}？`, '确认团队板修改', [{ label: '确认', description: '写入团队板并刷新 brief' }, { label: '取消', description: '不写入' }]);
          if (c.needsConfirmation) return reply(false, CONFIRM_HINT + label);
          if (!c.ok) return reply(false, c.choice ? '用户已取消' : (c.reason || 'skipped'));
          await call();
          return reply(true, (await boards.show(id)).text);
        } catch (e) {
          return reply(false, e && e.code ? `[${e.code}] ${e.message}` : ((e && e.message) || String(e)));
        }
      },
    };
  }

  function inboxTool() {
    const ACTIONS = ['list', 'ack', 'replay'];
    return {
      name: 'herdr_inbox',
      description: 'Inspect or acknowledge the durable per-member inbox for one team. list is read-only (optional slot filter). ack marks one event or all events for a recipient slot as read; replay re-queues one event or all events for a slot. ack and replay require explicit user confirmation (ask via ask_user_question, then call with confirmed:true). Acknowledgements never change the board revision.',
      parameters: obj({
        action: { type: 'string', enum: ACTIONS },
        teamId: str(64), slot: str(32), eventId: str(64), confirmed: { type: 'boolean' },
      }, ['action', 'teamId']),
      output: { schema: obj({ ok: { type: 'boolean' }, text: { type: 'string' } }, ['ok', 'text']), render: (a, v) => [{ type: 'text', text: String(v.text || '').slice(0, 300) }] },
      async execute(args) {
        const reply = (ok, text) => ({ ok: !!ok, text: String(text || '') });
        if (!inbox) return reply(false, '收件箱服务不可用');
        const teamId = String(args.teamId || '').trim();
        const action = String(args.action || '').trim();
        if (!teamId) return reply(false, '需要 teamId');
        try {
          let board;
          try { board = await boards.store.read(teamId); } catch { return reply(false, `团队 ${teamId} 不存在`); }
          const known = new Set([...(board.members || []).map((m) => m.slot), 'lead']);
          const slot = args.slot ? String(args.slot).trim() : null;
          if (action === 'list') {
            if (slot && !known.has(slot)) return reply(false, `slot ${slot} 不是该团队成员`);
            const rows = await inbox.inbox.list(teamId, { slot });
            const summary = await inbox.inbox.summary(teamId, { slot });
            const lines = [`收件箱 ${teamId}：共 ${summary.total} 条，待投递 ${summary.pending}，投递中 ${summary.delivering}，已投递 ${summary.delivered}，失败 ${summary.failed}，已读 ${summary.acked}，未读 ${summary.unread}`];
            for (const d of rows.slice(-100)) {
              lines.push(`- ${d.eventId} · ${d.slot} · ${d.state} · ${d.type}：${d.summary}${d.lastError ? `（错误：${d.lastError}）` : ''}`);
            }
            if (rows.length > 100) lines.push(`… 仅显示最近 100 条（共 ${rows.length} 条）`);
            return reply(true, lines.join('\n'));
          }
          const eventId = String(args.eventId || 'all').trim() || 'all';
          if (action === 'ack') {
            if (!slot) return reply(false, 'ack 需要 slot');
            if (!known.has(slot)) return reply(false, `slot ${slot} 不是该团队成员`);
            const question = `确认把团队 ${teamId} 的 ${slot} 收件箱中${eventId === 'all' ? '全部事件' : `事件 ${eventId}`}标记为已读？`;
            const c = await gate(args, question, '确认收件箱已读', [{ label: '确认', description: '标记已读，board revision 不变' }, { label: '取消', description: '不修改' }]);
            if (c.needsConfirmation) return reply(false, CONFIRM_HINT + question);
            if (!c.ok) return reply(false, c.choice ? '用户已取消' : (c.reason || 'skipped'));
            const r = await inbox.inbox.ack(teamId, { slot, eventId });
            return reply(true, `已读：匹配 ${r.matched} 条，更新 ${r.changed} 条（团队 ${teamId}，${slot}）`);
          }
          if (action === 'replay') {
            if (eventId === 'all' && !slot) return reply(false, '重投全部事件必须指定 slot，避免误重投多人收件箱');
            if (slot && !known.has(slot)) return reply(false, `slot ${slot} 不是该团队成员`);
            const question = `确认由 Tech Lead 重投团队 ${teamId} 中${slot ? ` ${slot} ` : '所有成员'}的${eventId === 'all' ? '全部事件' : `事件 ${eventId}`}？`;
            const c = await gate(args, question, '确认重投收件箱事件', [{ label: '确认', description: '重置为待投递并清除重试计数' }, { label: '取消', description: '不修改' }]);
            if (c.needsConfirmation) return reply(false, CONFIRM_HINT + question);
            if (!c.ok) return reply(false, c.choice ? '用户已取消' : (c.reason || 'skipped'));
            const r = await inbox.inbox.replay(teamId, { slot, eventId });
            return reply(true, `重投：匹配 ${r.matched} 条，重置 ${r.changed} 条（团队 ${teamId}${slot ? `，${slot}` : ''}）`);
          }
          return reply(false, '未知 action：' + action + '（可用 list/ack/replay）');
        } catch (e) {
          return reply(false, e && e.code ? `[${e.code}] ${e.message}` : ((e && e.message) || String(e)));
        }
      },
    };
  }

  return [agentsTool, dispatchTool, readTool, respondTool, tasksTool, serverTool, workstationTool, boardTool(), inboxTool()];
}
