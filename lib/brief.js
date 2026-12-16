/**
 * 每日待办晨报（纯规则、零 LLM）：把「今天到期 / 逾期 / 沉睡（无截止日或逾期超 7 天）」
 * 汇总成一张飞书卡片推到通知群；卡片上每条带「完成」「推到明天」按钮，
 * 点按钮直接改待办状态并刷新卡片。调度器在 lib/api.js（需要飞书通道与通知群配置）。
 */
import { localYmd, parseHm } from './dates.js';

const SLEEP_DAYS = 7;
const MAX_ITEMS = 8;
const BACKOFF_MS = 10 * 60 * 1000;

function isOpen(todo) {
  return !!todo && !todo.done && todo.status !== 'done' && todo.status !== 'cancelled';
}

function ageDays(iso, now) {
  const t = Date.parse(iso || '');
  if (!Number.isFinite(t)) return -1;
  return Math.max(0, Math.floor((now - t) / 86400000));
}

/** 汇总当前所有未完成待办，产出晨报数据（纯函数，便于测试）。 */
export function collectBrief(todos = [], now = Date.now()) {
  const today = localYmd(0, now);
  const staleDue = localYmd(-SLEEP_DAYS, now);
  const yesterday = localYmd(-1, now);
  const open = (todos || []).filter(isOpen);
  const overdue = open
    .filter((t) => t.due && t.due < today)
    .sort((a, b) => String(a.due).localeCompare(String(b.due)));
  const dueToday = open.filter((t) => t.due === today);
  const sleeping = open
    .filter((t) => !t.due || t.due < staleDue)
    .sort((a, b) => {
      const ad = a.due || '';
      const bd = b.due || '';
      if (!ad !== !bd) return ad ? 1 : -1; // 无日期的排最前
      if (ad && bd && ad !== bd) return ad.localeCompare(bd);
      return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
    });
  const doneYesterday = (todos || []).filter((t) => {
    if (t.status === 'cancelled') return false;
    if (!(t.status === 'done' || t.done)) return false;
    const ts = Date.parse(t.completedAt || '');
    return Number.isFinite(ts) && localYmd(0, ts) === yesterday;
  }).length;

  const picked = [];
  const seen = new Set();
  const push = (rows, kind) => {
    for (const t of rows) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      picked.push({ todo: t, kind });
    }
  };
  push(overdue, 'overdue');
  push(dueToday, 'today');
  push(sleeping, 'sleeping');
  const items = picked.slice(0, MAX_ITEMS);
  return {
    day: today,
    counts: { overdue: overdue.length, today: dueToday.length, sleeping: sleeping.length },
    overdue,
    dueToday,
    sleeping,
    items,
    overflow: Math.max(0, picked.length - items.length),
    doneYesterday,
    empty: picked.length === 0,
  };
}

function badgeOf(item, brief, now) {
  const snoozed = Number(item.todo.snoozeCount) > 0 ? ` · 已推迟 ×${item.todo.snoozeCount}` : '';
  if (item.kind === 'overdue') {
    const d = ageDays(item.todo.due + 'T00:00:00', now);
    return (d > 0 ? `逾期 ${d} 天` : '逾期') + snoozed;
  }
  if (item.kind === 'today') return '今日到期' + snoozed;
  const d = ageDays(item.todo.createdAt, now);
  return (d > 0 ? `沉睡 ${d} 天` : '沉睡') + snoozed;
}

function button(label, action, value, type) {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: label },
    type: type || 'default',
    behaviors: [{ type: 'callback', value: { action, ...value } }],
  };
}

/** 拼飞书卡片（schema 2.0）。items 来自 collectBrief；点击后由 api.js 重建并 updateCard。 */
export function buildBriefCard(brief, opts = {}) {
  const now = opts.now || Date.now();
  const day = brief.day || localYmd(0, now);
  const c = brief.counts || { overdue: 0, today: 0, sleeping: 0 };
  const names = opts.moduleNames || {};
  const parts = [];
  if (c.today) parts.push(`今日到期 ${c.today}`);
  if (c.overdue) parts.push(`逾期 ${c.overdue}`);
  if (c.sleeping) parts.push(`沉睡 ${c.sleeping}`);
  const summary = parts.length ? parts.join(' · ') : '今天没有到期或沉睡的待办';
  const summaryLine = `**${summary}**${brief.doneYesterday ? ` · 昨天完成 ${brief.doneYesterday} 件` : ''}`;
  const elements = [{ tag: 'markdown', content: summaryLine }];
  if (brief.empty) {
    elements.push({ tag: 'markdown', content: '今天没有需要盯的待办，干得漂亮 🎉' });
  } else {
    elements.push({ tag: 'markdown', content: '---' });
    for (const item of brief.items || []) {
      const t = item.todo || {};
      const modName = names[t.module] || t.module || '';
      const title = String(t.text || '（无标题）').slice(0, 120);
      const line = `**${badgeOf(item, brief, now)}**${modName ? ` · ${modName}` : ''}\n${title}`;
      elements.push({ tag: 'markdown', content: line });
      elements.push({
        tag: 'column_set',
        flex_mode: 'flow',
        columns: [
          { tag: 'column', width: 'auto', elements: [button('完成', 'brief-done', { todoId: t.id }, 'primary')] },
          { tag: 'column', width: 'auto', elements: [button('推到明天', 'brief-snooze', { todoId: t.id, days: 1 }, 'default')] },
        ],
      });
    }
    if (brief.overflow > 0) elements.push({ tag: 'markdown', content: `还有 ${brief.overflow} 条没列出来，打开工作台看全部。` });
  }
  elements.push({ tag: 'markdown', content: '点「完成」直接关掉待办，点「推到明天」改期；更多操作在工作台待办页。' });
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: 'plain_text', content: `待办晨报 · ${day.slice(5)}` },
      template: c.overdue ? 'orange' : 'blue',
    },
    body: { elements },
  };
}

/**
 * 调度判定（纯函数）：返回 '' 表示该发了；否则返回跳过原因。
 * reg 为 modules.json 读出的注册表；state = { lastAttemptDay, lastAttemptAt } 是进程内失败退避。
 */
export function briefDue(reg, now, state = {}) {
  if (!reg || reg.briefEnabled === false) return 'disabled';
  if (!reg.notifyChat) return 'no-notify-chat';
  const day = localYmd(0, now);
  if (reg.briefLastDay === day) return 'already-sent';
  const d = new Date(now);
  const mins = d.getHours() * 60 + d.getMinutes();
  const target = parseHm(reg.briefTime);
  if (mins < (target < 0 ? 9 * 60 : target)) return 'not-yet';
  if (state.lastAttemptDay === day && Number(state.lastAttemptAt) && now - Number(state.lastAttemptAt) < BACKOFF_MS) return 'backoff';
  return '';
}

export { BACKOFF_MS };
