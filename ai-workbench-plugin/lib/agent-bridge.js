/**
 * 工作台 → DSH Agent 桥。
 *
 * 工作台里点「交给 AI 处理」时，由这里在宿主进程内起一个真实 DSH 会话
 * （指定 agent 预设、工作目录、模型），把飞书消息拼成提问投进去，
 * 等这一轮结束，把助手的正文作为「草稿」返回，由用户决定发不发。
 *
 * 不写 IM 通道、不发消息：只负责跑任务、收文本。
 */
import crypto from 'node:crypto';
import { ANALYST_PRESET_ID, ANALYST_NAME, ANALYST_DESCRIPTION, analystRouting } from './analyst.js';

const TURN_TIMEOUT_MS = 10 * 60 * 1000;
/** 主正文短于这个长度就当作「会话名行/客套话」，回退取更长的一条或交付物。 */
const MIN_BODY_CHARS = 20;

/** 运行中的任务：id → task。草稿落盘在 feishu.js 那边，这里只保留进行态。 */
const tasks = new Map();
let ctxRef = null;
let disposed = false;

export function setAgentContext(ctx) {
  ctxRef = ctx;
}

/** 宿主上下文本体：会话馈源等其它 host 服务（sessionQuery 等）从这里取。 */
export function hostContext() {
  return ctxRef;
}

function agentService() {
  const ctx = ctxRef;
  if (!ctx) return null;
  return ctx.agents ?? ctx.get?.('agents') ?? null;
}

function presetService() {
  const ctx = ctxRef;
  if (!ctx) return null;
  return ctx.agentPresets ?? ctx.get?.('agentPresets') ?? null;
}

/** 可选的 agent 预设列表：[{id, name, description}]（拿不到就返回空数组）。 */
export async function listPresets() {
  const service = presetService();
  const out = [];
  const seen = new Set();
  // 工作台自带的虚拟分析预设（不依赖宿主注册），永远排在最前。
  out.push({ id: ANALYST_PRESET_ID, name: ANALYST_NAME, description: ANALYST_DESCRIPTION });
  seen.add(ANALYST_PRESET_ID);
  const push = (id, name, description) => {
    const key = String(id || name || '').trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ id: key, name: String(name || key), description: String(description || '') });
  };
  try {
    if (service && typeof service.list === 'function') {
      const rows = await service.list();
      for (const row of Array.isArray(rows) ? rows : []) {
        if (typeof row === 'string') push(row);
        else if (row) push(row.id ?? row.name, row.name ?? row.id, row.description);
      }
    }
    if (service && service.presets && typeof service.presets === 'object') {
      for (const name of Object.keys(service.presets)) push(name);
    }
  } catch {
    /* 列不出来就返回空的，前端仍可手填 */
  }
  return out;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if ((part.type === 'text' || part.kind === 'text') && typeof part.text === 'string') parts.push(part.text);
  }
  return parts.join('').trim();
}

/** present 工具声明的交付文件 → 人读的行（路径 + 可选说明）。 */
function deliverableLines(files) {
  if (!Array.isArray(files)) return [];
  const out = [];
  for (const file of files) {
    if (!file || typeof file !== 'object') continue;
    const path = String(file.path || '').trim();
    if (!path) continue;
    const desc = String(file.description || '').trim();
    out.push('- ' + path + (desc ? '（' + desc + '）' : ''));
  }
  return out;
}

/**
 * 累积的 assistant 文本里挑主正文：默认取最后一条非空（一轮的收尾答复），
 * 但最后一条过短（会话名行、客套话）时回退到最长一条。
 */
function pickBodyText(parts) {
  let last = '';
  let longest = '';
  for (const part of Array.isArray(parts) ? parts : []) {
    const text = String(part || '').trim();
    if (!text || looksLikeSessionName(text)) continue;
    last = text;
    if (text.length > longest.length) longest = text;
  }
  if (last.length >= MIN_BODY_CHARS) return last;
  return longest.length > last.length ? longest : last;
}

/** 预设常先输出一行「建议会话名称：…」，那不是答复正文。 */
function looksLikeSessionName(text) {
  return /^(建议)?会话名称\s*[：:]/.test(String(text || '').trim());
}

/**
 * 正文 + 交付物清单合成最终文本：有像样的正文就用正文（不往草稿里塞文件路径），
 * 只有正文为空或只是一句短话（会话名行/客套话）时才用交付物清单兜底。
 */
function composeBody(text, deliverables) {
  const body = String(text || '').trim();
  const lines = Array.isArray(deliverables) ? deliverables.filter(Boolean) : [];
  if (body.length >= MIN_BODY_CHARS || !lines.length) return body;
  return '已交付文件：\n' + lines.join('\n');
}

function pickEventArray(snap) {
  if (!snap || typeof snap !== 'object') return [];
  for (const list of [snap.events, snap.entries, snap.messages, snap.records, snap.nodes]) {
    if (Array.isArray(list) && list.length) return list;
  }
  for (const key of ['log', 'snapshot', 'data', 'value', 'session']) {
    const inner = snap[key];
    if (!inner || typeof inner !== 'object') continue;
    for (const list of [inner.events, inner.entries, inner.messages, inner.records]) {
      if (Array.isArray(list) && list.length) return list;
    }
  }
  return [];
}

/**
 * 回读会话归档，取最后一条 assistant 正文与最后一次 present 交付。
 * 归档形状见 lib/session-feed.js：{events:[{type:'assistant/message', data:{message:{content}}}]}
 * 与 {type:'deliverables/presented', data:{files:[{path, description}]}}。
 * @returns {Promise<{text:string, deliverables:string[]}|null>}
 */
async function readArchivedBody(sessionId) {
  const ctx = hostContext();
  const sq = ctx && (ctx.sessionQuery ?? ctx.get?.('sessionQuery'));
  if (!sq || typeof sq.readSession !== 'function') return null;
  let snap;
  try {
    snap = await sq.readSession(sessionId);
  } catch {
    return null;
  }
  const events = pickEventArray(snap);
  if (!events.length) return null;
  let text = '';
  let lastText = '';
  let deliverables = [];
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    const type = event.type || event.kind || '';
    const data = event.data && typeof event.data === 'object' ? event.data : {};
    if (type === 'assistant/message') {
      const candidate = textOf((data.message && data.message.content) ?? data.content);
      if (candidate && !looksLikeSessionName(candidate)) {
        lastText = candidate;
        if (candidate.length > text.length) text = candidate;
      }
    } else if (type === 'deliverables/presented') {
      const lines = deliverableLines(data.files);
      if (lines.length) deliverables = lines;
    }
  }
  // 最后一条够长就用它（收尾答复），否则用归档里最长的一条（正文在中间步骤产出）。
  const picked = lastText.length >= MIN_BODY_CHARS ? lastText : text || lastText;
  if (!picked && !deliverables.length) return null;
  return { text: picked, deliverables };
}

function stopTask(id, patch) {
  const task = tasks.get(id);
  if (!task) return;
  Object.assign(task, patch, { endedAt: Date.now() });
  if (task.off) {
    try {
      task.off();
    } catch {
      /* ignore */
    }
    task.off = null;
  }
  if (task.handle?.dispose) {
    try {
      void task.handle.dispose();
    } catch {
      /* ignore */
    }
  }
  if (task.quietTimer) {
    clearTimeout(task.quietTimer);
    task.quietTimer = null;
  }
  if (task.timer) {
    clearTimeout(task.timer);
    task.timer = null;
  }
}

/**
 * 起一个任务。返回 task 记录；结果通过 getTask(id) 取。
 * @param {object} input
 * @param {string} input.prompt 用户问题 + 上下文
 * @param {string} [input.preset] agent 预设名
 * @param {string} [input.cwd]
 * @param {string} [input.provider]
 * @param {string} [input.model]
 * @param {string} [input.title] 卡片标题（飞书消息摘要）
 * @param {string} [input.module] 业务模块 id（会话按模块分区，空为通用）
 * @param {(questions: object[], signal?: AbortSignal) => Promise<{answers: object[]}|null>} [input.onQuestion]
 *   澄清问题回调：agent 调 ask_user_question 时把问题交出去，返回 {answers} 认领本次提问，
 *   返回 null 则交回下一个 answerer（没有就报 NO_PROVIDER，由 systemPrompt 兜底）。
 */
export async function runAgentTask(input) {
  const agents = agentService();
  if (!agents || typeof agents.create !== 'function') {
    throw new Error('宿主没有 agents 服务，无法起会话');
  }
  const ctx = ctxRef;
  const id = 'tb_' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  // 模块分区：ai-workbench:<module>:<task>；通用任务保持 ai-workbench:<task>。
  const moduleId = String(input.module || '').trim();
  const sessionId = 'ai-workbench:' + (moduleId ? moduleId + ':' : '') + id;
  const preset = String(input.preset || 'standard').trim() || 'standard';
  // 虚拟分析预设：宿主不认识它，用 standard 作底座挂载，再把系统提示词注入提问。
  const routing = analystRouting(preset);
  const systemPrompt = String(input.systemPrompt || (routing && routing.systemPrompt) || '');
  const mountPreset = routing ? 'standard' : preset;
  const cwd = String(input.cwd || process.cwd());
  const task = {
    id,
    sessionId,
    module: moduleId,
    title: String(input.title || '').slice(0, 120),
    preset,
    cwd,
    status: 'running',
    text: '',
    error: null,
    startedAt: Date.now(),
    endedAt: 0,
    handle: null,
    off: null,
    // 正文累积：每条 assistant 文本按顺序留档，主正文由 pickBodyText 选。
    parts: [],
    // present 交付物行（路径 + 说明），正文缺失时它就是结果。
    deliverables: [],
    // 正在等的澄清数：大于 0 时 turn/end 无正文不算失败（agent 会带着兜底答案继续）。
    pendingQuestions: 0,
    // 收尾静默计时器（stopTask/dropTask 时清掉）。
    quietTimer: null,
  };
  tasks.set(id, task);
  // 澄清结束/开始要跨到后面才定义的收尾与计时逻辑：先用占位，稍后接上。
  let onQuestionDone = () => {};
  let onQuestionStart = () => {};

  const setup = async (agentCtx, explicitAgent) => {
    // 澄清 answerer 先注册：prepend 之后同一事件里它排最前，初始化失败也尽量保留
    if (typeof input.onQuestion === 'function' && typeof agentCtx?.on === 'function') {
      try {
        agentCtx.on(
          'user-questions/request',
          async (request, next) => {
            task.pendingQuestions += 1;
            onQuestionStart();
            try {
              const answers = await input.onQuestion((request && request.questions) || [], request && request.signal);
              if (answers) return { answers };
            } catch {
              /* 等不到答案就交回下一个 answerer，由 systemPrompt 兜底 */
            } finally {
              task.pendingQuestions = Math.max(0, task.pendingQuestions - 1);
              onQuestionDone();
            }
            return next();
          },
          { prepend: true },
        );
      } catch {
        /* 注册失败就退回「按假设继续」 */
      }
    }
    const agent = explicitAgent ?? agentCtx?.agent;
    const service = presetService();
    if (!service || typeof service.mount !== 'function') return;
    try {
      await service.mount(agentCtx, mountPreset);
    } catch (error) {
      task.error = '预设挂载失败：' + (error instanceof Error ? error.message : String(error));
    }
    void agent;
  };

  const handle = await agents.create({
    sessionId,
    meta: { cwd, agentPreset: preset, ...(moduleId ? { module: moduleId } : {}) },
    agentOptions: {
      ...(input.provider ? { provider: String(input.provider) } : {}),
      ...(input.model ? { model: String(input.model) } : {}),
    },
    setup,
  });
  task.handle = handle;

  const agent = handle?.agent;
  if (!agent || typeof agent.followup !== 'function') {
    stopTask(id, { status: 'error', error: '会话创建后没有可用的 agent' });
    throw new Error('会话创建后没有可用的 agent');
  }

  const finish = (patch) => {
    if (task.status !== 'running') return false;
    stopTask(id, patch);
    return true;
  };

  // 超时计时：澄清等 owner 回复的时间不算（pauseTimeout → resumeSettle 里 armTimeout）。
  const armTimeout = () => {
    if (task.status !== 'running' || task.timer) return;
    const timer = setTimeout(() => {
      finish({ status: 'error', error: '超时（10 分钟没有跑完）' });
    }, TURN_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    task.timer = timer;
  };
  const pauseTimeout = () => {
    if (!task.timer) return;
    clearTimeout(task.timer);
    task.timer = null;
  };
  armTimeout();

  // 收尾判定：一轮结束后等会话安静下来再收（技能加载/澄清继续时 agent 会接着起下一轮），
  // 先看累积文本/交付物，再回读归档，仍空才判失败；澄清挂着时保持 running，由超时兜底。
  const QUIET_SETTLE_MS = 2000;
  let settling = false;
  let turnEnded = false;
  let lastTurnReason = null;
  let quietTimer = null;

  const clearQuietTimer = () => {
    if (quietTimer) clearTimeout(quietTimer);
    quietTimer = null;
    task.quietTimer = null;
  };
  /** 会话静默后再收：期间没有新的 turn/start、assistant 消息，说明本轮真结束了。 */
  const scheduleQuietSettle = () => {
    clearQuietTimer();
    quietTimer = setTimeout(() => {
      quietTimer = null;
      task.quietTimer = null;
      if (tasks.get(id) !== task || task.status !== 'running' || !turnEnded || task.pendingQuestions > 0) return;
      void settle(lastTurnReason);
    }, QUIET_SETTLE_MS);
    if (typeof quietTimer.unref === 'function') quietTimer.unref();
    task.quietTimer = quietTimer;
  };

  const settle = async (reason) => {
    if (tasks.get(id) !== task || settling || task.status !== 'running') return;
    settling = true;
    try {
      let text = pickBodyText(task.parts);
      let deliverables = task.deliverables.slice();
      if ((!text || text.length < MIN_BODY_CHARS) && !deliverables.length) {
        const archived = await readArchivedBody(sessionId);
        if (archived) {
          if (archived.text && (!text || archived.text.length > text.length)) text = archived.text;
          if (archived.deliverables.length) deliverables = archived.deliverables;
        }
      }
      if (text || deliverables.length) {
        // 有正文（或至少有交付物）就算完成；短客套话配交付物时 composeBody 只留文件清单。
        finish({ status: 'done', text: composeBody(text, deliverables) });
      } else if (task.pendingQuestions > 0) {
        // 澄清未答：不判失败、保持 running，等 answerer 结束后再收。
      } else {
        const failure = reason && reason.kind === 'error' ? reason.error : null;
        const detail = failure && (failure.message || failure.code);
        finish({ status: 'error', error: detail ? '这一轮没有产出正文：' + detail : '这一轮没有产出正文' });
      }
    } catch {
      if (task.status === 'running') finish({ status: 'error', error: '会话正文读取失败' });
    } finally {
      settling = false;
    }
  };
  /** 澄清 answerer 结束（拿到答案或兜底）：恢复超时计时；若会话已收尾就尽快补收。 */
  const resumeSettle = () => {
    if (task.status !== 'running') return;
    if (!task.timer) armTimeout();
    if (!turnEnded || task.pendingQuestions > 0) return;
    clearQuietTimer();
    scheduleQuietSettle();
  };
  onQuestionDone = resumeSettle;
  onQuestionStart = pauseTimeout;

  const on = ctx.on;
  if (typeof on === 'function') {
    task.off = on(
      'session/event',
      (session, event) => {
        if (!session || session.id !== sessionId || !event) return;
        if (event.type === 'assistant/message') {
          // 逐条累积（不覆盖）：最后一条 + 最长一条都留档，收尾时再挑。
          const text = textOf(event.data?.message?.content ?? event.data?.content);
          if (!text) return;
          task.parts.push(text);
          task.text = pickBodyText(task.parts);
          if (turnEnded) scheduleQuietSettle(); // 收尾后又出正文（如澄清后继续），重新计时
          return;
        }
        if (event.type === 'deliverables/presented') {
          const lines = deliverableLines(event.data?.files);
          if (lines.length) task.deliverables = lines;
          if (turnEnded) scheduleQuietSettle();
          return;
        }
        if (event.type === 'turn/start') {
          // 技能加载/澄清后 agent 会接着起下一轮：取消上一轮的收尾判定。
          turnEnded = false;
          lastTurnReason = null;
          clearQuietTimer();
          return;
        }
        if (event.type === 'turn/end') {
          turnEnded = true;
          lastTurnReason = event.data?.reason || null;
          // 静默窗口里若澄清结束/又起下一轮，会取消或重新计时；settle 内部再判有无正文。
          scheduleQuietSettle();
        }
      },
      { global: true },
    );
  }

  const requestId = 'req_' + id;
  try {
    agent.followup({
      id: requestId,
      role: 'user',
      content: [{ type: 'text', text: systemPrompt ? (systemPrompt + '\n\n---\n\n' + String(input.prompt || '')) : String(input.prompt || '') }],
      source: { kind: 'user', rpcId: requestId },
    });
  } catch (error) {
    finish({ status: 'error', error: error instanceof Error ? error.message : String(error) });
    throw error;
  }

  return task;
}

/**
 * 免会话的单次模型调用：分诊/归纳这类一次性 JSON 分析用它，不起 agent 会话、
 * 不挂预设/工具、不写归档，省掉会话初始化与标题生成的开销。返回助手正文；失败抛错。
 * 走宿主核心 ctx.llm 服务（loop/标题/压缩共用），系统提示词经 options.system 传入。
 * @param {object} input
 * @param {string} input.prompt
 * @param {string} [input.systemPrompt]
 * @param {string} input.provider
 * @param {string} input.model
 */
export async function runAnalysisOnce(input) {
  const llm = ctxRef && (ctxRef.llm ?? ctxRef.get?.('llm'));
  if (!llm || typeof llm.stream !== 'function') throw new Error('宿主没有 llm 服务');
  const sys = String(input.systemPrompt || '').trim();
  let text = '';
  for await (const chunk of llm.stream({
    provider: String(input.provider || ''),
    model: String(input.model || ''),
    ...(sys ? { system: sys } : {}),
    messages: [{ role: 'user', content: [{ type: 'text', text: String(input.prompt || '') }] }],
  })) {
    if (chunk.type === 'text-delta') text += chunk.text;
    else if (chunk.type === 'finish' && chunk.reason) {
      if (chunk.reason.kind === 'error') {
        const f = chunk.reason.failure;
        throw new Error((f && (f.message || f.code)) || '模型调用失败');
      }
      if (chunk.reason.kind === 'aborted') throw new Error('模型调用被取消');
    }
  }
  if (!text.trim()) throw new Error('模型返回空正文');
  return text.trim();
}

export function getTask(id) {
  const task = tasks.get(id);
  if (!task) return null;
  return {
    id: task.id,
    sessionId: task.sessionId,
    module: task.module,
    title: task.title,
    preset: task.preset,
    status: task.status,
    text: task.text,
    error: task.error,
    startedAt: task.startedAt,
    endedAt: task.endedAt,
  };
}

export function listTasks() {
  return [...tasks.values()]
    .sort((a, b) => b.startedAt - a.startedAt)
    .slice(0, 50)
    .map((task) => getTask(task.id));
}

export function dropTask(id) {
  const task = tasks.get(id);
  if (!task) return false;
  stopTask(id, {});
  if (task.timer) clearTimeout(task.timer);
  tasks.delete(id);
  return true;
}

export function disposeAgentBridge() {
  disposed = true;
  for (const id of [...tasks.keys()]) dropTask(id);
}

export function isDisposed() {
  return disposed;
}
