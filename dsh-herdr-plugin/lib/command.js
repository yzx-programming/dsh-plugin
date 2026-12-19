// /herdr human command — the UI-side entry point for herdr orchestration.
//
// Registered with the host `commands` service (CommandDefinition shape confirmed
// from dsh-command-goal): { name, description, input:{hint}, handler(invocation) }.
// invocation = { agent, rawInput (text after the command name), attachments }.
// handler returns CommandResult = {kind:'success', text?} | {kind:'error', text}.
//
// A human typing /herdr dispatch IS the confirmation for that side effect (the
// command is user-initiated), so no extra ask gate is needed here — unlike the
// agent-facing herdr_dispatch tool, which must ask first.

const USAGE = [
  '/herdr 用法：',
  '  /herdr [list]                 查看 herdr agent 名册',
  '  /herdr tasks [active]         查看任务账本（active 仅进行中）',
  '  /herdr dispatch <prompt> [--kind claude] [--cwd 目录] [--title 标题] [--target wM:p3]',
  '                                分派任务（不带 --target 新建隔离 workspace）',
  '  /herdr read <target>          读取某 agent 终端输出',
  '  /herdr server [status|start|stop]  管理 herdr 服务（stop 仅停插件自启的）',
].join('\n');

function sessionIdOf(agent) {
  if (!agent) return null;
  return agent.session?.id ?? agent.sessionId ?? agent.session?.sessionId ?? agent.id ?? null;
}

// Pull --flag value tokens out of a dispatch line; the remainder is the prompt.
function parseDispatch(rest) {
  const opts = {};
  const tokens = rest.match(/(?:[^\s"]+|"[^"]*")+/g) || [];
  const promptParts = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--kind' || t === '--cwd' || t === '--title' || t === '--target') {
      const v = tokens[i + 1];
      if (v != null) { opts[t.slice(2)] = v.replace(/^"|"$/g, ''); i++; }
    } else {
      promptParts.push(t.replace(/^"|"$/g, ''));
    }
  }
  return { prompt: promptParts.join(' ').trim(), ...opts };
}

function fmtAgents(agents) {
  if (!agents.length) return '当前没有 herdr agent。';
  const lines = agents.map((a) => {
    const target = a.pane_id || '?';
    const kind = a.agent || '?';
    const status = a.agent_status || 'unknown';
    const title = a.terminal_title_stripped || a.name || '';
    const cwd = a.cwd || '';
    return `  ${target}  [${status}]  ${kind}  ${title}${cwd ? '  · ' + cwd : ''}`;
  });
  return `herdr agent 名册（${agents.length}）：\n` + lines.join('\n');
}

function fmtTasks(tasks) {
  if (!tasks.length) return '暂无任务。';
  const lines = tasks.map((t) => `  ${t.id}  [${t.status}]  ${t.title || ''}  -> ${t.target || '?'}${t.error ? '  ⚠ ' + t.error : ''}`);
  return `任务账本（${tasks.length}）：\n` + lines.join('\n');
}

export function registerHerdrCommand({ ctx, cli, server, ledger, dispatcher, originAgents, logger }) {
  const log = (level, msg) => { if (logger?.[level]) { try { logger[level](msg); } catch { /* ignore */ } } };
  const commands = ctx.get?.('commands') ?? ctx.commands;
  if (!commands || typeof commands.register !== 'function') {
    log('warn', '[herdr] commands 服务不可用，/herdr 命令未注册');
    return () => {};
  }

  async function ensureServer(autoStart) {
    const r = await server.ensureRunning({ autoStart });
    if (!r.ok) {
      const hint = r.state === 'denied'
        ? 'herdr socket 被 DSH 沙箱拒绝，请用 danger-full-access 会话。'
        : r.state === 'missing' ? '未找到 herdr 可执行文件。'
        : r.state === 'stopped' ? 'herdr server 未运行，用 /herdr server start。'
        : (r.error || 'server 不可用');
      throw new Error(hint);
    }
    return r;
  }

  const handler = async (invocation) => {
    const raw = String(invocation?.rawInput || '').trim();
    const sp = raw.indexOf(' ');
    const sub = (sp === -1 ? raw : raw.slice(0, sp)).toLowerCase();
    const rest = sp === -1 ? '' : raw.slice(sp + 1).trim();
    try {
      if (sub === '' || sub === 'list') {
        await ensureServer(false);
        return { kind: 'success', text: fmtAgents(await cli.listAgents()) };
      }
      if (sub === 'tasks') {
        const activeOnly = rest.toLowerCase() === 'active';
        return { kind: 'success', text: fmtTasks(ledger.list({ activeOnly })) };
      }
      if (sub === 'read') {
        const target = rest.split(/\s+/)[0];
        if (!target) return { kind: 'error', text: '用法：/herdr read <target>' };
        await ensureServer(false);
        const text = await cli.readAgent(target, { source: 'recent', lines: 60 });
        return { kind: 'success', text: String(text || '').slice(-4000) || '（无输出）' };
      }
      if (sub === 'dispatch') {
        const { prompt, kind, cwd, title, target } = parseDispatch(rest);
        if (!prompt) return { kind: 'error', text: '用法：/herdr dispatch <prompt> [--kind k] [--cwd dir] [--title t] [--target wM:p3]' };
        // 人类亲自输入命令即确认；记录来源会话以便事件回注。
        const agent = invocation?.agent || null;
        const sid = sessionIdOf(agent);
        if (agent && sid && originAgents) originAgents.set(sid, agent);
        const res = await dispatcher(
          { prompt, target: target || null, kind: kind || 'claude', title: title || prompt.slice(0, 60), cwd: cwd || undefined },
          { sid },
        );
        if (!res.dispatched) return { kind: 'error', text: '分派失败：' + (res.reason || '未知原因') };
        return { kind: 'success', text: `已分派 ${res.taskId} -> ${res.target}。状态变化将以 [herdr-event] 回注本会话。` };
      }
      if (sub === 'server') {
        const action = (rest.split(/\s+/)[0] || 'status').toLowerCase();
        if (action === 'status') {
          const state = await server.probe();
          const info = server.info ? ` · ${server.info.version || ''}` : '';
          return { kind: 'success', text: `herdr server：${state}${info}${server.error ? ' · ' + server.error : ''}` };
        }
        if (action === 'start') {
          const r = await server.start();
          return { kind: r.ok ? 'success' : 'error', text: `server ${r.state || server.state}${r.error ? '：' + r.error : ''}` };
        }
        if (action === 'stop') {
          const r = await server.stop();
          return { kind: r.ok ? 'success' : 'error', text: r.ok ? '已停止插件自启的 server。' : (r.error || '未停止') };
        }
        return { kind: 'error', text: '用法：/herdr server [status|start|stop]' };
      }
      if (sub === 'help') return { kind: 'success', text: USAGE };
      return { kind: 'error', text: `未知子命令「${sub}」。\n` + USAGE };
    } catch (e) {
      return { kind: 'error', text: (e && e.message) || String(e) };
    }
  };

  const dispose = commands.register({
    name: 'herdr',
    description: '查看/分派 Herdr 多 agent 任务、读取输出、管理 herdr 服务（list|tasks|dispatch|read|server）',
    input: { hint: '[list|tasks|dispatch <prompt>|read <target>|server status|start|stop]' },
    handler,
  });
  log('info', '[herdr] /herdr 命令已注册');
  return typeof dispose === 'function' ? dispose : () => {};
}