/**
 * dsh-session-hygiene —— 宿主端会话整洁插件。
 *
 * 两件事，对所有会话生效（不绑某个预设）：
 * 1. 全局指令注入：ctx.systemPrompt.section 挂一段规矩——每件事建两层任务文件夹
 *    （yyyymmdd/NNN-简述），不在工作区根目录散落文件；首条回复输出「建议会话名称：简述」标记。
 * 2. 自动改名：监听 session/event，解析标记里的简述，按「yyyymmdd-简述-HHMM（创建时间）」
 *    调 ctx.sessionTitle.rename 改写会话名。
 *
 * 改名避坑（沿用 qhr-preset title/index.js 的实测结论）：session/event 回调时 Session 持
 * append 锁，直接 rename 会抛重入错，必须 setTimeout(0) 推到下个宏任务；全程 try/catch，
 * 绝不让事件总线收到 rejected promise。
 */

export const name = 'dsh-session-hygiene';
export const inject = ['systemPrompt', 'sessionTitle'];

/** 全局注入的规矩。简述只让模型给词，日期/时间由插件按会话创建时间补，保证准确。 */
export const HYGIENE_INSTRUCTION = [
  '工作区文件组织与会话命名（每个任务都必须遵守）：',
  '1. 不要在工作区根目录直接创建文件。每做一件事，按两层结构建任务文件夹：',
  '   - 第一层：根目录下的日期文件夹 yyyymmdd（当天日期）；已存在则复用，不重复创建。',
  '   - 第二层：日期文件夹内的任务文件夹 NNN-简述：NNN 当天序号，从 001 起；简述 ≤12 字点明任务。',
  '   - 建任务文件夹前先列出当天日期文件夹内已有的子文件夹，取最大序号 +1（当天没有则 001）。',
  '   - 本任务的所有产出文件都放进这个任务文件夹，不要散落在根目录或日期文件夹根层。',
  '2. 首条回复正文最前面单独一行输出标记：建议会话名称：简述',
  '   - 只写简述（≤12 字），宿主插件会自动补成「yyyymmdd-简述-创建时间」作为会话名，无需你写日期时间。',
  '   - 同一会话只输出一次；只有任务主题变化时才再输出以更新。',
].join('\n');

/** 标记行：建议会话名称：<简述>（全角/半角冒号、列表符号、加粗均可）。 */
const MARKER_RE = /^[ \t>*#-]*建议会话名称[：:]\s*(\S.*)$/m;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function utf8Bytes(codePoint) {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/** 按字节截断（≤ maxBytes），不劈开码点。 */
export function truncateUtf8(text, maxBytes) {
  let bytes = 0;
  let out = '';
  for (const ch of String(text || '')) {
    const b = utf8Bytes(ch.codePointAt(0));
    if (bytes + b > maxBytes) break;
    out += ch;
    bytes += b;
  }
  return out;
}

/** 从消息文本解析简述；无标记返回 undefined。 */
export function parseSummary(text) {
  if (!text) return undefined;
  const match = MARKER_RE.exec(String(text));
  if (!match) return undefined;
  let summary = match[1].trim();
  summary = summary.replace(/^```[a-z]*\s*/i, '').replace(/```$/, '');
  summary = summary.replace(/^["'「『“*]+/, '').replace(/["'」』”*]+$/, '');
  summary = summary.replace(/[。；;，,]\s*$/, '').trim();
  return summary || undefined;
}

/** 会话名：yyyymmdd-简述-HHMM（创建时间，本地时区）。简述已带 8 位日期前缀则视为整名直接用。 */
export function formatTitle(summary, createdAt) {
  const clean = String(summary || '').trim();
  if (/^\d{8}-/.test(clean)) return truncateUtf8(clean, 78);
  const d = new Date(Number(createdAt) || Date.now());
  const ymd = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
  const hm = `${pad2(d.getHours())}${pad2(d.getMinutes())}`;
  const brief = truncateUtf8(clean, 40).trimEnd();
  return `${ymd}-${brief}-${hm}`;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
  }
  return '';
}

export function apply(ctx) {
  // ① 全局指令注入：挂在 persona 前缀之后，对所有会话生效。
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'session-hygiene:rules',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') + 1,
    text: HYGIENE_INSTRUCTION,
  }), 'session-hygiene.section()');

  // ② 自动改名钩子。
  const applied = new Map();
  const pending = new Map();

  function schedule(session, title) {
    const id = session.id;
    const timer = setTimeout(() => {
      pending.delete(id);
      if (applied.get(id) === title) return;
      try {
        ctx.sessionTitle.rename(session, title);
        applied.set(id, title);
        ctx.logger?.info?.('session-hygiene: %s renamed to %s', id, title);
      } catch (error) {
        ctx.logger?.warn?.('session-hygiene rename failed for %s: %s', id, error?.message ?? error);
      }
    }, 0);
    if (typeof timer?.unref === 'function') timer.unref();
    pending.set(id, timer);
  }

  ctx.effect(() => {
    const off = ctx.on('session/event', (session, event) => {
      if (!session || event?.type !== 'assistant/message') return;
      try {
        const message = event.data?.message;
        if (!message) return;
        const summary = parseSummary(textOf(message.content));
        if (!summary) return;
        const createdAt = session.createdAt ?? session.header?.createdAt;
        schedule(session, formatTitle(summary, createdAt));
      } catch (error) {
        ctx.logger?.warn?.('session-hygiene parse failed: %s', error?.message ?? error);
      }
    });
    return () => {
      off?.();
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
    };
  });
}