// Core dispatch logic shared by the herdr_dispatch tool (ask-confirmed) and the
// panel HTTP endpoint (UI-confirmed). Performs: ensure server -> resolve target
// (existing pane, or create an isolated workspace + start an agent) -> ledger
// create -> prompt -> mark working -> start watcher.
import { ensureClaudeTrust } from './trust.js';

export function createDispatcher({ cli, server, ledger, watcher, logger, resolveCwd, preamble, autoTrust = true }) {
  const log = (level, msg) => { if (logger?.[level]) { try { logger[level](msg); } catch { /* ignore */ } } };
  //  standing instructions（DSH 约定）前置到每次发送的 prompt；空串关闭。
  const prefix = typeof preamble === 'string' && preamble.trim() ? preamble.trim() : '';
  const compose = (taskPrompt) => (prefix ? prefix + '\n\n---\n本次任务：\n' + taskPrompt : taskPrompt);

  return async function dispatch(args, { sid } = {}) {
    const prompt = String(args.prompt || '').trim();
    if (!prompt) return { dispatched: false, reason: 'empty prompt' };
    const kind = String(args.kind || 'claude');
    const title = String(args.title || prompt.slice(0, 60));
    const targetArg = args.target ? String(args.target) : null;
    // 目录一致性：未显式指定 cwd 时，新 agent 的工作目录默认取来源 DSH 会话的
    // 当前工作目录（resolveCwd(sid)），保证 herdr 打开的目录与会话一致。
    const cwd = args.cwd ? String(args.cwd)
      : (typeof resolveCwd === 'function' ? (resolveCwd(sid) || undefined) : undefined);

    const r = await server.ensureRunning({ autoStart: true });
    if (!r.ok) {
      const hint = r.state === 'denied'
        ? 'herdr socket access denied by DSH sandbox; run with danger-full-access.'
        : r.state === 'missing' ? 'herdr executable not found.'
        : (r.error || 'server unavailable');
      return { dispatched: false, reason: hint };
    }

    // Claude Code shows a folder-trust dialog (default "No, exit") for untrusted
    // directories in a TTY pane; an unattended dispatch would exit. Pre-trust the
    // cwd in ~/.claude.json before starting the agent so no dialog appears.
    // 覆盖新建 workspace 与分派到现有 pane 两种情况。
    if (kind === 'claude' && autoTrust && cwd) {
      const t = ensureClaudeTrust(cwd, { logger });
      log('info', '[herdr] trust: ' + JSON.stringify(t));
    }

    let target = targetArg;
    let paneId = targetArg;
    let workspaceId = null;
    if (!target) {
      // Isolation: create a dedicated workspace (no-focus, so the user's current
      // view is untouched) with a root pane at a shell prompt, then start the agent.
      const ws = await cli.workspaceCreate({ cwd, label: title.slice(0, 40) || 'herdr-task', focus: false });
      log('info', '[herdr] workspaceCreate result: ' + JSON.stringify(ws));
      paneId = ws?.root_pane?.pane_id ?? ws?.pane_id ?? null;
      workspaceId = ws?.workspace?.workspace_id ?? ws?.workspace_id ?? null;
      if (!paneId) return { dispatched: false, reason: 'workspace create returned no root pane: ' + JSON.stringify(ws) };
      const name = title.slice(0, 40) || 'task';
      // workspace create 刚生成的 root pane 需 1~3s 才到 shell 提示符；立即 agent start
      // 会报 "pane ... is not an available shell"。对 shell 就绪类错误退避重试。
      const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
      let started = null; let startErr = null;
      for (let attempt = 0; attempt < 10; attempt++) {
        try {
          started = await cli.startAgent(name, { kind, pane: paneId, timeoutMs: 60000 });
          startErr = null; break;
        } catch (e) {
          startErr = e;
          const msg = (e && e.message) || '';
          if (!/shell|not an available|available shell/i.test(msg)) break; // 非 shell 就绪错误，不重试
          log('info', `[herdr] pane ${paneId} shell not ready (attempt ${attempt + 1}), retrying: ${msg}`);
          await sleep(1000);
        }
      }
      if (startErr || !started) {
        if (workspaceId) { try { await cli.workspaceClose(workspaceId); } catch { /* ignore */ } }
        return { dispatched: false, reason: 'agent start failed: ' + ((startErr && startErr.message) || 'no result') };
      }
      log('info', '[herdr] startAgent result: ' + JSON.stringify(started));
      // The agent lives in the workspace root pane; its target is that pane id.
      target = paneId;
    }

    const task = ledger.create({ sessionId: sid, target, paneId, workspaceId, kind, title, prompt, cwd });
    try {
      // 账本存原始 prompt；发送给 agent 的文本带 standing instructions 前缀。
      await cli.prompt(target, compose(prompt));
    } catch (e) {
      ledger.transition(task.id, 'failed', { error: e.message });
      // prompt 失败也要回收刚建的隔离 workspace，避免孤儿 workspace 堆积。
      if (workspaceId) { try { await cli.workspaceClose(workspaceId); } catch { /* ignore */ } }
      return { dispatched: false, taskId: task.id, target, reason: 'prompt failed: ' + e.message };
    }
    ledger.transition(task.id, 'working', { lastAgentStatus: null });
    watcher.start();
    return { dispatched: true, taskId: task.id, target, paneId, workspaceId, cwd: cwd || null };
  };
}