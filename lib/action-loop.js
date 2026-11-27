/**
 * 飞书处理闭环状态机。
 * notified → running → reviewing → sent|dismissed|failed；reviewing→running 为修改重跑（≤3轮）。
 * 存储与飞书收发分离：本文件只管状态与解析，发送编排在 api.js 钩子里调 feishu.js。
 */
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto';

const DEFAULT_ROOT = path.join(os.homedir(), '.dsh', 'ai-workbench');
const LEGAL = {
  notified: ['running', 'dismissed', 'failed'],
  running: ['reviewing', 'clarifying', 'failed', 'dismissed'],
  clarifying: ['running', 'failed', 'dismissed'],
  reviewing: ['sent', 'running', 'dismissed', 'failed'],
  sent: [], dismissed: [], failed: ['running', 'dismissed'],
};
const START_WORDS = ['1', '确定', '确认', '做', '开始', '处理', '好', 'yes', 'y'];
const DISMISS_WORDS = ['2', '忽略', '不用', '不做', '跳过', 'no', 'n'];
const SEND_WORDS = ['1', '发送', '发', '确认', 'ok', 'yes', 'y'];

export function parseDecision(text, state) {
  const t = String(text || '').trim().toLowerCase().replace(/\s+/g, '');
  if (!t) return null;
  if (state === 'notified') {
    if (START_WORDS.includes(t)) return { kind: 'start' };
    if (DISMISS_WORDS.includes(t)) return { kind: 'dismiss' };
    return null;
  }
  if (state === 'reviewing') {
    if (SEND_WORDS.includes(t)) return { kind: 'send' };
    if (DISMISS_WORDS.includes(t)) return { kind: 'dismiss' };
    const raw = String(text || '').trim();
    const m = raw.match(/^(?:修改|改|调整)[:：]?\s*([\s\S]*)$/);
    if (m) return { kind: 'revise', note: m[1] || raw };
    return { kind: 'revise', note: raw };
  }
  return null;
}

export function createLoopStore(root = DEFAULT_ROOT) {
  const file = path.join(root, 'action-loop.json');
  function read() {
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return { actions: Array.isArray(j.actions) ? j.actions : [] }; }
    catch { return { actions: [] }; }
  }
  function write(data) {
    fs.mkdirSync(root, { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ actions: data.actions.slice(0, 500) }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  }
  function create(input) {
    const data = read();
    const existing = data.actions.find((a) => a.todoId === input.todoId && !['sent', 'dismissed'].includes(a.state));
    if (existing) return existing; // 同一待办不重复发起
    const action = { id: 'act_' + crypto.randomUUID().slice(0, 8), todoId: input.todoId, module: input.module || '', state: 'notified', messageId: input.messageId || '', chatId: input.chatId || '', cardMessageId: '', taskId: '', draftId: '', error: '', turns: 0, createdAt: Date.now(), updatedAt: Date.now() };
    data.actions.unshift(action); write(data); return action;
  }
  function get(id) { return read().actions.find((a) => a.id === id) || null; }
  function byCard(cardMessageId) { return read().actions.find((a) => a.cardMessageId && a.cardMessageId === cardMessageId) || null; }
  function byTodo(todoId) { return read().actions.find((a) => a.todoId === todoId) || null; }
  function list(moduleId) { return read().actions.filter((a) => !moduleId || a.module === moduleId); }
  function patch(id, fields) {
    const data = read(); const a = data.actions.find((x) => x.id === id);
    if (!a) return null; Object.assign(a, fields, { updatedAt: Date.now() }); write(data); return a;
  }
  function transition(id, next, fields) {
    const a = get(id); if (!a) throw new Error('动作不存在');
    if (!LEGAL[a.state].includes(next)) throw new Error(`非法状态转移 ${a.state} → ${next}`);
    if (next === 'running' && a.state === 'reviewing' && a.turns >= 3) throw new Error('修改重跑已达 3 轮上限');
    return patch(id, { ...fields, state: next, turns: next === 'running' && a.state === 'reviewing' ? a.turns + 1 : a.turns });
  }
  return { read, create, get, byCard, byTodo, list, patch, transition, file };
}
export const loopStore = createLoopStore();
