// Host half of dsh-herdr.
//
// 在 DSH 会话窗口里通过聊天把任务分派给 Herdr 管理的其他 agent：
//   - lib/cli.js      HerdrCli：execFile 调 herdr.exe，解析 JSON 信封
//   - lib/server.js   ServerManager：探测/按需启动/仅停自有 server
//   - lib/ledger.js   TaskLedger：任务账本（~/.dsh/herdr/tasks.json）
//   - lib/watcher.js  Watcher：轮询 agent_status，状态变化回注原会话
//   - lib/dispatch.js createDispatcher：分派核心（工具与面板共用）
//   - lib/board.js    团队板领域服务（契约、任务、决策、证据、收尾与事件 outbox）
//   - lib/workstation.js  双栏/多栏工位领域服务（创建/追加消息/广播/收口/关闭）
//   - lib/tools.js    9 个聊天工具（agents/dispatch/read/respond/tasks/server/workstation/board）
//   - lib/api.js      /herdr-orchestrator/api/* 本机 HTTP 路由（浏览器面板用）
//   - client.js       浏览器半边：Herdr 团队工作台主面板 + 侧栏「Herdr 协作」入口
//
// 关键约束：herdr 命名管道在 DSH 沙箱下被拒（error 5），所有 herdr 调用需
// danger-full-access 会话权限。server 安全：只停止由本插件启动的 server。

import { HerdrCli } from './cli.js';
import { ServerManager } from './server.js';
import { TaskLedger } from './ledger.js';
import { Watcher } from './watcher.js';
import { createDispatcher } from './dispatch.js';
import { createWorkstationService } from './workstation.js';
import { createBoardService } from './board.js';
import { createTools } from './tools.js';
import { registerHerdrApi } from './api.js';
import { registerHerdrCommand } from './command.js';
import { InboxService, createInboxTransport } from './inbox.js';

export const name = 'herdr-orchestrator';

// 每次分派前置给 herdr agent 的 DSH 工作区约定摘要（可经 config.standingInstructions 覆盖）。
const DEFAULT_STANDING = [
  '你正由 DeepSeek Harness（DSH）编排执行任务，请遵守以下工作区约定：',
  '1. 文件组织：不要在工作区根目录直接创建文件。按两层结构建任务文件夹：根目录下日期文件夹 yyyymmdd（当天日期，已存在则复用）；其内任务文件夹 NNN-简述（NNN 为当天序号，从 001 起，取已有最大序号+1；简述≤12字）。本任务所有产出文件放进该任务文件夹，不散落根目录。',
  '2. 遵守工作区既有的 CLAUDE.md / 仓库约定与编码规范；动手前先读相关既有文件。',
  '3. 完成后简要汇报结论与可验证证据；遇到需要用户决策的副作用先询问。',
].join('\n');

// 核心依赖：本机 HTTP 路由、进程内 agent（回注）、工具注册。
// userQuestions / systemPrompt / logger 用 ctx.get 可选取，缺则降级。
export const inject = ['webServer', 'agents', 'tools', 'commands', 'workingDirectory'];

// cordis 以 apply(ctx, config) 第二参传入插件配置（ctx.config 受 inject 门禁且无 config 服务）。
export function apply(ctx, config = {}) {
  const logger = ctx.get?.('logger') || console;
  // 默认配置：herdr.exe 自动发现（LOCALAPPDATA/PATH），轮询 2.5s，CLI 超时 30s。
  // standingInstructions：每次分派前置给 agent 的 DSH 约定摘要；可经插件 config 覆盖，空串关闭。
  const standingInstructions = config.standingInstructions !== undefined
    ? String(config.standingInstructions) : DEFAULT_STANDING;
  const log = (level, m) => { try { (logger[level] || logger.log || console.log).call(logger, m); } catch { /* ignore */ } };

  const cli = new HerdrCli({ exePath: config.herdrPath, timeoutMs: config.timeoutMs, logger });
  const server = new ServerManager(cli, { logger });
  const ledger = new TaskLedger({ logger });
  const originAgents = new Map(); // sessionId -> agent（分派时缓存，用于事件回注）
  const agentsSvc = ctx.agents || ctx.get?.('agents');

  // 现取来源会话 agent：优先宿主 live 实例（agents.get），重载/重启/会话恢复后
  // 仍可用；缺失时回退分派时缓存的实例（修复回注丢失 + 避免失效缓存阻塞重放）。
  function resolveAgent(sid) {
    if (!sid) return null;
    if (agentsSvc && typeof agentsSvc.get === 'function') {
      try {
        const live = agentsSvc.get(sid);
        if (live) return live;
      } catch { /* fall through */ }
    }
    return originAgents.get(sid) || null;
  }

  // 把一条事件作为 user 消息 followup 回原会话；成功则标记已投递（防丢回传）。
  function deliver(task, ev) {
    const lines = [`[herdr-event] 任务 ${task.id}「${task.title}」状态：${ev.type}`];
    if (ev.reason) lines.push('原因：' + ev.reason);
    if (ev.output) lines.push('--- 最近输出 ---\n' + ev.output);
    if (ev.type === 'blocked') lines.push('该 agent 可能在等待批准/输入。如需批准，用 herdr_respond 发送按键（先经用户确认）。');
    if (ev.type === 'done') lines.push('任务已完成，可用 herdr_read 读取完整输出或继续编排。');
    if (ev.type === 'failed') lines.push('任务失败，可用 herdr_read 查看输出定位原因。');
    const text = lines.join('\n');
    const agent = resolveAgent(task.sessionId);
    if (agent && typeof agent.followup === 'function') {
      const rid = 'herdr_' + task.id + '_' + ev.at;
      try {
        agent.followup({ id: rid, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user', rpcId: rid } });
        ledger.markEventDelivered(task.id, ev.at);
        return true;
      } catch (e) {
        log('warn', '[herdr] followup 回注失败：' + (e && e.message));
        // 缓存实例可能已失效：清掉，让下次重放改用 live agents.get。
        originAgents.delete(task.sessionId);
      }
    }
    return false;
  }

  // 重放未投递事件：重载/重启后来源会话恢复时把漏掉的状态变化补回传。
  // 超过 replayMaxAgeMs（默认 24h）的事件不再重放，避免对已归档会话无限空转。
  function flushUndelivered() {
    const maxAge = config.replayMaxAgeMs || 24 * 3600 * 1000;
    const cutoff = Date.now() - maxAge;
    for (const { task, event } of ledger.undeliveredEvents()) {
      if (event.at < cutoff) continue;
      deliver(task, event);
    }
  }

  // 状态变化回注原 DSH 会话。
  function emit(task, event) {
    const ev = ledger.appendEvent(task.id, { type: event.type, reason: event.reason, output: event.output });
    if (ev) deliver(task, ev);
  }

  const watcher = new Watcher({ cli, ledger, emit, intervalMs: config.pollMs || 2500, logger });

  // 目录一致性：把来源 DSH 会话的当前工作目录作为新 herdr agent 的默认 cwd。
  // workingDirectory.get(session) 同步读已提交目录（无 fs I/O）；无来源会话（面板）
  // 时退回部署默认目录 defaultDirectory。
  function resolveCwd(sid) {
    const wd = ctx.get?.('workingDirectory') ?? ctx.workingDirectory;
    if (!wd) return undefined;
    const agent = resolveAgent(sid);
    if (agent && agent.session && typeof wd.get === 'function') {
      try { return wd.get(agent.session) || undefined; } catch { /* fall through */ }
    }
    return wd.defaultDirectory || undefined;
  }

  const dispatcher = createDispatcher({ cli, server, ledger, watcher, logger, resolveCwd, preamble: standingInstructions, autoTrust: config.autoTrustWorkspace !== false });
  // 团队板：随工位创建、由 herdr_board 读写；每次新事件提交后写入持久收件箱。
  let inbox = null;
  const boards = createBoardService({
    onEvents: async (board, events) => {
      if (!inbox) return;
      for (const event of events) {
        try { await inbox.route(board, event); } catch (e) { log('warn', '[herdr] inbox route 失败：' + ((e && e.message) || e)); }
      }
    },
  });
  const inboxTransport = createInboxTransport({ cli, resolveAgent, logger });
  inbox = new InboxService({
    boards, dir: boards?.store?.dir, transport: inboxTransport, logger,
    windowMs: Number.isFinite(config.inboxWindowMs) ? config.inboxWindowMs : 2000,
    leaseMs: Number.isFinite(config.inboxLeaseMs) ? config.inboxLeaseMs : 15000,
    maxAttempts: Number.isFinite(config.inboxMaxAttempts) ? config.inboxMaxAttempts : 3,
  });
  const workstations = createWorkstationService({
    cli, server, ledger, watcher, logger, resolveCwd,
    boards,
    preamble: standingInstructions,
    autoTrust: config.autoTrustWorkspace !== false,
  });

  // 注册聊天工具
  const tools = ctx.get?.('tools');
  if (tools && typeof tools.register === 'function') {
    const defs = createTools({ ctx, cli, server, ledger, watcher, originAgents, dispatcher, workstations, boards, inbox, resolveCwd, logger });
    for (const t of defs) {
      ctx.effect(() => tools.register(t), 'herdr: tool ' + t.name);
    }
  } else {
    log('warn', '[herdr] tools 服务不可用，聊天工具未注册');
  }

  // 注册 /herdr 人类命令（UI 侧入口；commands 为真实宿主服务）
  ctx.effect(() => registerHerdrCommand({ ctx, cli, server, ledger, dispatcher, originAgents, logger }), 'herdr: /herdr command');

  // 注册浏览器面板 HTTP 路由
  const webServer = ctx.webServer || ctx.get?.('webServer');
  if (webServer && typeof webServer.register === 'function') {
    ctx.effect(() => registerHerdrApi(webServer, { cli, server, ledger, watcher, dispatcher, workstations, boards, inbox, logger }), 'herdr: api');
  } else {
    log('warn', '[herdr] webServer 服务不可用，面板路由未注册');
  }

  // 提示词上下文：同步「Herdr 协作」定位、能力边界与人工同步约定。
  // 用 section（已知形状 {name,order,text}）；实时名册由 herdr_agents 工具按需拉取。
  const systemPrompt = ctx.get?.('systemPrompt');
  if (systemPrompt && typeof systemPrompt.section === 'function') {
    const text = [
      '## Herdr 协作',
      '本机装有「Herdr 协作」插件：你是 Tech Lead，可以带一队由 Herdr（coding agent 终端复用器）管理的 coding agent 在同一个项目中分工。已支持一键开隔离团队工位、按角色启动多个 Agent、共享 brief、统一分派/追加/汇总；团队板已落盘并支持结构化契约、任务、依赖、文件所有权重叠检查、决策与证据记录、收尾。事件 outbox 会写入持久收件箱并按受众投递/重试/确认；任务验收有证据门禁（checks 需明确 pass/fail/unknown 状态，显式豁免要 overrideReason），面板与 CLI 可查看收件箱和门禁。',
      '当前不要假设团队成员会自动知道彼此的计划或改动：开工前把目标、边界与接口契约写进共同 brief/团队板；接口或决策变化时，用 herdr_board 更新并用 herdr_workstation 的 message 或 broadcast 显式通知受影响成员；收口时用 summarize 收集素材并由你核验，不能把成员自述直接当作完成证据。能先把契约与边界写清楚再并行；说不清时先由主 Agent 收敛问题。',
      '- herdr_board：读写团队板（show/closeout 只读；contract_set/task_add/task_update/task_accept/task_reject/decision_add/evidence_add 需确认）。任务用 T-001 编号，ownerSlot 必须是成员栏位；写操作前先读 brief/契约。checks 每项应带 status（pass/fail/unknown）；accept 被门禁阻断时先让成员补证据；仅在有明确理由时传 overrideReason 豁免。',
      '- herdr_inbox：查看团队投递收件箱（list 只读）、ack 确认已读、replay 由 Tech Lead 显式重投（后两者需确认）。',
      '- herdr_agents：只读查看当前 agent 名册（target/kind/状态/cwd），分派前先找目标。',
      '- herdr_dispatch：分派单任务。不带 target 会新建隔离 workspace 并启动 agent；带 target（如 wM:p3）分派到现有 pane。会先请用户确认。',
      '- herdr_workstation：开团队工位（默认左前端右后端、同屏双 Claude）；可带共同目标/首条任务、列工位、给某栏发消息、广播、汇总收口素材、关闭。write 操作先请用户确认。',
      '- herdr_read：读取某 agent 终端输出。herdr_respond：经确认后向 agent 发按键/文本（如批准）。',
      '- herdr_tasks：任务账本。herdr_server：server 生命周期。',
      '任务状态变化（完成/等待输入/失败）会自动以 [herdr-event] 回注本会话，据此继续编排。',
      '注意：Herdr 控制需 danger-full-access 会话权限；不要打扰用户正在使用的 agent，优先新建隔离 workspace。用户要把一个需求交给多角色并行或同屏协作时，优先用 herdr_workstation。',
    ].join('\n');
    try {
      const order = typeof systemPrompt.getSectionOrder === 'function'
        ? systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') + 2 : 0;
      ctx.effect(() => systemPrompt.section({ name: 'herdr:orchestration', order, text }), 'herdr: prompt section');
    } catch (e) { log('warn', '[herdr] systemPrompt 注入失败：' + (e && e.message)); }
  }

  // 初始探测；有活跃任务则启动 watcher（重启后恢复监控）。
  server.probe().then((st) => {
    log('info', '[herdr] server 初始状态：' + st);
    if (ledger.activeTasks().length) watcher.start();
    flushUndelivered(); // 重启/重载后补投漏掉的状态事件
  }).catch((e) => log('warn', '[herdr] 初始探测失败：' + (e && e.message)));

  // 周期重放未投递事件：来源会话稍后才恢复（懒加载）时也能补回传。
  ctx.effect(() => {
    const h = setInterval(flushUndelivered, config.replayMs || 10000);
    return () => clearInterval(h);
  }, 'herdr: undelivered replay');

  // 清理：停 watcher 与收件箱 worker
  ctx.effect(() => () => { watcher.stop(); inbox.stop(); }, 'herdr: cleanup');

  // 收件箱后台 worker：扫描活跃团队的 pending/failed/过期租约，合并同栏位事件后投递。
  ctx.effect(() => {
    inbox.start(Number.isFinite(config.inboxPollMs) ? config.inboxPollMs : 2000);
    return () => inbox.stop();
  }, 'herdr: inbox worker');
}
