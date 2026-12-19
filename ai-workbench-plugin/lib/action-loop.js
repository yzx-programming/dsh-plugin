/**
 * 飞书处理闭环状态机（交互卡片驱动）。
 *
 * notified → opening → running → review → sent | dismissed
 * - notified：新待办卡片已发到待办群，等「去完成 / 忽略」。
 * - opening：已点「去完成」，客户端按 pendingOpen 打开 DSH 会话并预填提示词。
 * - running：客户端已 /loop/track 会话 id，等用户在 UI 里发送并跑完（turn/end）。
 * - review：完成卡片已发，等「已处理 / 使用AI回答 / 重新处理 / 忽略」。
 * - sent：验收通过并把答复发回原会话，待办置 done。
 * - review → opening：点「重新处理」，按原来源重建 pendingOpen。
 *
 * 文本回复 1/2 的旧闭环已废弃：卡片按钮回调由 dsh-feishu 的 feishuChannel.onCardAction 分发到 api.js。
 * 本文件只管状态与持久化，飞书收发与编排在 api.js。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { bumpRevision } from './store.js';

const DEFAULT_ROOT = path.join(os.homedir(), '.dsh', 'ai-workbench');

const LEGAL = {
  notified: ['opening', 'dismissed'],
  opening: ['running', 'dismissed'],
  running: ['review', 'dismissed'],
  review: ['sent', 'opening', 'dismissed'],
  sent: [],
  dismissed: [],
};

// 同一待办只认这些活跃态；旧版本残留的 failed/clarifying/reviewing 不再阻塞新卡片。
const ACTIVE = new Set(['notified', 'opening', 'running', 'review']);

export function createLoopStore(root = DEFAULT_ROOT) {
  const file = path.join(root, 'action-loop.json');
  function read() {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { actions: Array.isArray(j.actions) ? j.actions : [] };
    } catch {
      return { actions: [] };
    }
  }
  function write(data) {
    fs.mkdirSync(root, { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ actions: data.actions.slice(0, 500) }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
    bumpRevision('loop');
  }
  function create(input) {
    const data = read();
    const existing = data.actions.find((a) => a.todoId === input.todoId && ACTIVE.has(a.state));
    if (existing) return existing; // 同一待办不重复发起
    const action = {
      id: 'act_' + crypto.randomUUID().slice(0, 8),
      todoId: input.todoId,
      module: input.module || '',
      state: 'notified',
      messageId: input.messageId || '',
      chatId: input.chatId || '', // 待办群（通知群）：卡片发这里，闭环状态也在这里推进
      cardMessageId: '',
      cardSentAt: 0,
      pendingOpen: null, // opening 时给客户端开会话用：{actionId,module,preset,cwd,prompt,todoId,...}
      sessionId: '', // 客户端建好会话后 /loop/track 回写
      answer: '', // turn/end 定稿的 AI 正文
      sentMessageId: '', // 验收发回后飞书返回的消息 id
      operator: '', // 最近一次点卡片的操作者 open_id
      error: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    data.actions.unshift(action);
    write(data);
    return action;
  }
  function get(id) {
    return read().actions.find((a) => a.id === id) || null;
  }
  function byCard(cardMessageId) {
    return read().actions.find((a) => a.cardMessageId && a.cardMessageId === cardMessageId) || null;
  }
  function byTodo(todoId) {
    const hit = read().actions.filter((a) => a.todoId === todoId);
    // 优先活跃的；没有就返回最近一条（终态），便于界面显示「已完成/已忽略」
    return hit.find((a) => ACTIVE.has(a.state)) || hit.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))[0] || null;
  }
  function list(moduleId) {
    return read().actions.filter((a) => !moduleId || a.module === moduleId);
  }
  function patch(id, fields) {
    const data = read();
    const a = data.actions.find((x) => x.id === id);
    if (!a) return null;
    Object.assign(a, fields, { updatedAt: Date.now() });
    write(data);
    return a;
  }
  function transition(id, next, fields) {
    const a = get(id);
    if (!a) throw new Error('动作不存在');
    const allowed = LEGAL[a.state];
    // 旧版本残留状态（failed/clarifying/reviewing）不在新状态机里：一律视为终态，只允许 UI 重建
    if (!allowed || !allowed.includes(next)) throw new Error(`非法状态转移 ${a.state} → ${next}`);
    return patch(id, { ...fields, state: next });
  }
  return { read, create, get, byCard, byTodo, list, patch, transition, file };
}
export const loopStore = createLoopStore();
