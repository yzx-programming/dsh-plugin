/**
 * 会话事件馈源（server 侧）。
 *
 * 背景：浏览器外壳只对「当前打开的会话」提供 uiConversation 实时快照，
 * 历史会话拿不到事件流，对话页右栏因此长期空白。这里改走宿主自己的
 * sessionQuery 服务（readSession 读 session.v4.jsonl.zstd 归档），
 * 把会话日志映射成工作台 buildTurns 认识的节点形状，供 /session/events 路由输出。
 *
 * 节点形状（与 client.js buildTurns 对齐）：
 *  {kind:'user'|'steering', time, content: blocks}
 *  {kind:'assistant', time, blocks:[{kind:'text'|'reasoning'|'tool-call',...}]}
 *  {kind:'tool-result', callId, time, callTime?, isError, content, error?}
 *  {kind:'turn-error', time, message|code}
 *  {kind:'command', name, args, outcome}
 */
import { hostContext } from './agent-bridge.js';

const NODE_KINDS = new Set(['user', 'steering', 'assistant', 'tool-result', 'turn-error', 'command']);

/** 短 TTL 内存缓存：同一会话短时间内反复点开不重复解归档。 */
const cache = new Map(); // sessionId → { at, payload }
const CACHE_TTL = 30_000;
const CACHE_MAX = 64;

function pickEventArray(snap) {
  if (!snap || typeof snap !== 'object') return [];
  const candidates = [snap.events, snap.entries, snap.messages, snap.records, snap.nodes, snap.log, snap.turns, snap.history, snap.lines];
  for (const list of candidates) {
    if (Array.isArray(list) && list.length) return list;
  }
  // 再深一层：{ log: { events: [] } } / { snapshot: { events: [] } } 之类
  for (const key of ['log', 'snapshot', 'data', 'value', 'session']) {
    const inner = snap[key];
    if (inner && typeof inner === 'object') {
      for (const list of [inner.events, inner.entries, inner.messages, inner.records, inner.nodes]) {
        if (Array.isArray(list) && list.length) return list;
      }
    }
  }
  return [];
}

function toBlocks(content) {
  if (content == null) return [];
  if (typeof content === 'string') return [{ kind: 'text', text: content }];
  if (!Array.isArray(content)) return [{ kind: 'text', text: String(content) }];
  const out = [];
  for (const item of content) {
    if (item == null) continue;
    if (typeof item === 'string') {
      out.push({ kind: 'text', text: item });
      continue;
    }
    if (typeof item !== 'object') continue;
    const type = item.kind || item.type || '';
    if (type === 'text' || type === 'output_text' || type === 'input_text') {
      if (item.text) out.push({ kind: 'text', text: item.text });
    } else if (type === 'reasoning' || type === 'thinking' || type === 'redacted_thinking') {
      out.push({ kind: 'reasoning', text: item.text || item.thinking || '' });
    } else if (type === 'tool-call' || type === 'tool_use' || type === 'toolUse' || type === 'toolCall') {
      const args = item.argsRaw ?? item.input ?? item.args ?? item.arguments ?? {};
      out.push({
        kind: 'tool-call',
        callId: item.callId || item.id || '',
        name: item.name || item.tool || '',
        argsRaw: typeof args === 'string' ? args : JSON.stringify(args),
      });
    } else if (type === 'tool-result' || type === 'tool_result') {
      const inner = item.content ?? item.output ?? '';
      out.push({ kind: 'text', text: typeof inner === 'string' ? inner : JSON.stringify(inner) });
    } else if (item.text) {
      out.push({ kind: 'text', text: item.text });
    }
  }
  return out;
}

function stampOfEvent(ev) {
  const raw = ev.time ?? ev.timestamp ?? ev.at ?? ev.ts ?? ev.created_at ?? ev.createdAt ?? 0;
  const num = typeof raw === 'number' ? raw : Date.parse(String(raw));
  return Number.isFinite(num) ? num : 0;
}

function toNode(ev, state) {
  if (!ev || typeof ev !== 'object') return null;
  if (typeof ev.kind === 'string' && NODE_KINDS.has(ev.kind)) return ev; // 已是目标形状
  const msg0 = ev.message && typeof ev.message === 'object' ? ev.message : null;
  const role = ev.role || (msg0 && msg0.role) || '';
  const type = ev.type || ev.kind || '';
  const time = stampOfEvent(ev) || (msg0 ? stampOfEvent(msg0) : 0);
  const content = ev.content !== undefined ? ev.content : msg0 ? msg0.content : undefined;
  const data = ev.data && typeof ev.data === 'object' ? ev.data : null;

  // 宿主 session v4 归档事件：type 形如 user/message、tool/result …，payload 在 data 里。
  if (data && typeof type === 'string' && type.includes('/')) {
    switch (type) {
      case 'user/message':
        return { kind: data.role === 'developer' ? 'steering' : 'user', time, content: toBlocks(data.content) };
      case 'developer/message':
        return { kind: 'steering', time, content: toBlocks(data.content ?? (data.message && data.message.content)) };
      case 'assistant/message': {
        const msg = data.message || {};
        return { kind: 'assistant', time, blocks: toBlocks(msg.content ?? data.content) };
      }
      case 'tool/call':
        return {
          kind: 'assistant',
          time,
          blocks: [
            {
              kind: 'tool-call',
              callId: data.callId || '',
              name: data.name || '',
              argsRaw: typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {}),
            },
          ],
        };
      case 'tool/result': {
        const msg = data.message || {};
        const meta = data.meta || {};
        const isError = msg.isError === true || meta.isError === true || meta.status === 'error' || !!meta.error;
        return {
          kind: 'tool-result',
          callId: msg.toolCallId || (msg.source && msg.source.callId) || '',
          time,
          callTime: 0,
          isError,
          content: toBlocks(msg.content),
          error: isError ? meta.error || true : undefined,
        };
      }
      case 'command/run': {
        const node = { kind: 'command', time, name: data.name || '', args: data.args || '', outcome: null };
        if (data.commandId && state) state.commands.set(data.commandId, node);
        return node;
      }
      case 'command/done': {
        const target = state && state.commands.get(data.commandId);
        if (!target) return null;
        const outcome = data.outcome ?? data.result ?? data.status ?? null;
        const kind = (outcome && outcome.kind) || (typeof outcome === 'string' && outcome) || 'success';
        const text = typeof outcome === 'string' ? '' : (outcome && (outcome.text || outcome.output || outcome.summary)) || '';
        target.outcome = { kind: kind === 'success' || kind === 'ok' ? 'success' : 'error', text };
        target.end = time;
        return null;
      }
      default:
        return null; // 其余归档事件（turn/start、system/message、llm/retry…）不进摘要
    }
  }

  // 兼容直存形状：{role/type, content}
  if (type === 'tool-result' || type === 'toolResult' || type === 'tool_result' || role === 'tool') {
    return {
      kind: 'tool-result',
      callId: ev.callId || ev.toolCallId || ev.tool_use_id || (ev.call && ev.call.id) || '',
      time,
      callTime: 0,
      isError: ev.isError === true || ev.is_error === true || ev.status === 'error',
      content: toBlocks(content),
      error: ev.error,
    };
  }
  if (role === 'user' || type === 'user' || type === 'human' || type === 'steering') {
    return { kind: type === 'steering' ? 'steering' : 'user', time, content: toBlocks(content) };
  }
  if (role === 'assistant' || type === 'assistant' || type === 'model') {
    return { kind: 'assistant', time, blocks: toBlocks(content) };
  }
  if (type === 'turn-error' || type === 'error') {
    return { kind: 'turn-error', time, message: ev.message || ev.text || '', code: ev.code };
  }
  if (type === 'command') {
    return { kind: 'command', time, name: ev.name || '', args: ev.args || '', outcome: ev.outcome };
  }
  return null;
}

function describeShape(snap, events) {
  if (!snap || typeof snap !== 'object') return { snap: typeof snap };
  const keys = Object.keys(snap);
  const first = events && events.length ? events[0] : pickEventArray(snap)[0];
  const types = [];
  const dataShapes = {};
  const interesting = new Set(['user/message', 'developer/message', 'assistant/message', 'tool/call', 'tool/result', 'command/run', 'command/done', 'turn/start', 'turn/end', 'system/message']);
  for (const ev of events || []) {
    const t = ev && ev.type;
    if (typeof t === 'string' && !types.includes(t)) types.push(t);
    if (typeof t === 'string' && interesting.has(t) && !dataShapes[t]) {
      dataShapes[t] = {
        dataKeys: ev.data && typeof ev.data === 'object' ? Object.keys(ev.data) : typeof ev.data,
        sample: JSON.stringify(ev.data).slice(0, 500),
      };
    }
    if (types.length >= 60) break;
  }
  return {
    keys,
    types,
    dataShapes,
    firstEventKeys: first && typeof first === 'object' ? Object.keys(first) : typeof first,
  };
}

/**
 * 读一个会话的事件节点。
 * @param {string} sessionId
 * @returns {Promise<{ok:boolean, nodes?:Array, count?:number, debug?:object, error?:string}>}
 */
export async function readSessionEvents(sessionId) {
  if (!sessionId) return { ok: false, error: '缺 sessionId' };
  const hit = cache.get(sessionId);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.payload;

  const ctx = hostContext();
  const sq = ctx && (ctx.sessionQuery ?? ctx.get?.('sessionQuery'));
  if (!sq || typeof sq.readSession !== 'function') {
    return { ok: false, error: '宿主 sessionQuery 服务不可用' };
  }
  let snap;
  try {
    snap = await sq.readSession(sessionId);
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  }
  const events = pickEventArray(snap);
  const nodes = [];
  for (const ev of events) {
    const node = toNode(ev);
    if (node) nodes.push(node);
  }
  const payload = nodes.length
    ? { ok: true, nodes, count: nodes.length }
    : { ok: true, nodes: [], count: 0, debug: describeShape(snap, events) };
  cache.set(sessionId, { at: Date.now(), payload });
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
  return payload;
}
