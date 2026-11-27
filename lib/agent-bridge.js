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
    if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text);
  }
  return parts.join('').trim();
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
  };
  tasks.set(id, task);

  const setup = async (agentCtx, explicitAgent) => {
    // 澄清 answerer 先注册：prepend 之后同一事件里它排最前，初始化失败也尽量保留
    if (typeof input.onQuestion === 'function' && typeof agentCtx?.on === 'function') {
      try {
        agentCtx.on(
          'user-questions/request',
          async (request, next) => {
            try {
              const answers = await input.onQuestion((request && request.questions) || [], request && request.signal);
              if (answers) return { answers };
            } catch {
              /* 等不到答案就交回下一个 answerer，由 systemPrompt 兜底 */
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
    if (task.status !== 'running') return;
    stopTask(id, patch);
  };

  const timer = setTimeout(() => {
    finish({ status: 'error', error: '超时（10 分钟没有跑完）' });
  }, TURN_TIMEOUT_MS);
  if (typeof timer.unref === 'function') timer.unref();
  task.timer = timer;

  const on = ctx.on;
  if (typeof on === 'function') {
    task.off = on(
      'session/event',
      (session, event) => {
        if (!session || session.id !== sessionId || !event) return;
        if (event.type === 'assistant/message') {
          const text = textOf(event.data?.message?.content);
          if (text) task.text = text;
          return;
        }
        if (event.type === 'turn/end') {
          if (task.text) finish({ status: 'done', text: task.text });
          else finish({ status: 'error', error: '这一轮没有产出正文' });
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
