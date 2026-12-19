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

export function createTools({ ctx, cli, server, ledger, watcher, originAgents, dispatcher, resolveCwd, logger }) {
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

  return [agentsTool, dispatchTool, readTool, respondTool, tasksTool, serverTool];
}
