/**
 * Host half of dsh-ai-workbench.
 *
 * 三部分职责：
 * 1. 会话工作台视图（浏览器端）纯读既有会话数据，宿主这边什么都不用做；
 * 2. 工作台要存自己的东西（飞书消息收集 / 待办 / 笔记 / 密码保险箱），
 *    这些落在 `~/.dsh/ai-workbench/`，由 lib/api.js 注册一组本机 HTTP 路由；
 * 3. 「交给 AI 处理」：在宿主进程内起 DSH 会话跑任务（lib/agent-bridge.js），
 *    结果作为草稿回到工作台，由人确认后再发回飞书。
 *
 * 这个 host 行还承担一个副作用：profile bundle 靠这一行的包 manifest
 * (`dsh.client`) 找到并加载浏览器端 bundle。
 */
import { registerWorkbenchApi } from './api.js';
import { reportTool } from './analysis-report.js';
import { disposeAgentBridge, setAgentContext } from './agent-bridge.js';
import { setupHotReload } from './hotreload.js';

export const name = 'ai-workbench';

/** 需要本机 HTTP 路由能力；「交给 AI」还要能在进程内起会话、挂 agent 预设。 */
export const inject = ['webServer', 'agents', 'agentPresets', 'sessionQuery', 'llm'];

/** @param {import('@deepseek-ai/cordis').Context} ctx - host context. */
export function apply(ctx) {
  setAgentContext(ctx);
  // ctx 一并传下去：工作台从 ctx.get('feishuChannel') 取 dsh-feishu 的通道服务（没装就降级）。
  // 故意不写进 inject：缺 dsh-feishu 时工作台仍要能加载（采集走 REST 轮询）。
  const tools = ctx.get?.('tools');
  if (typeof tools?.register === 'function') {
    ctx.effect(() => tools.register(reportTool), 'ai-workbench: analysis report');
  }
  ctx.effect(() => registerWorkbenchApi(ctx.webServer, ctx), 'ai-workbench: local api');
  // 宿主侧热重载：改 lib/*.js 自动重载本插件（client.js 由宿主 dsh-client-hmr 负责）；没有 hmr 服务时静默降级
  ctx.effect(() => setupHotReload(ctx), 'ai-workbench: hot reload');
  ctx.effect(() => () => disposeAgentBridge(), 'ai-workbench: agent bridge');
}
