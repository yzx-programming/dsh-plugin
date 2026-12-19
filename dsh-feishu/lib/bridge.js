/**
 * 飞书 ↔ DSH 对话桥。
 *
 * 群聊 @bot → 开话题（首条回复 reply_in_thread）→ 在宿主进程内起一个真实
 * DSH 会话（agentPreset 可路由）→ 把同一话题里后续消息继续投给同一个会话，
 * 并把回答**流式**渲染在话题里（同一张 lark_md 卡片反复 updateCard）。
 *
 * 关键设计：
 * - 通道只做传输（ctx.feishuChannel）；本模块负责话题/会话映射、串行化、
 *   流式节流、/stop /new 命令与权限卡片。
 * - 同一 sessionKey 的消息串行：排队 → 前一轮 turn/end 收尾后才投下一条，
 *   避免 agent.followup 交错。
 * - 事件过滤严格按 sessionId（session/event 与 agent/assistant-stream），
 *   多个会话互不串台。
 * - 热路径不读盘：映射只在建会话 / /new 时写 sessions.json。
 * - 会话 cwd 命中宿主工作区时，建好后 attachSession，侧边栏按工作区分组。
 * - 任何飞书调用都 try/catch，失败只记日志（[dsh-feishu] 前缀）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { collectMedia } from './channel.js';
import { readBridgeConfig } from './credentials.js';
import { readSessions, writeSessions } from './sessions.js';

const THROTTLE_MS = 800; // 卡片 patch 模式流式更新节流
const STREAM_THROTTLE_MS = 400; // CardKit 打字机模式节流（不超过 10 次/秒/卡）
const FINAL_SETTLE_MS = 400; // turn/end 后等一会儿再定稿（防技能/澄清接着起下一轮）
const ROUND_TIMEOUT_MS = 10 * 60 * 1000;
const STOP_SETTLE_MS = 2500; // /stop 后等 turn/end，超时兜底定稿
const SEEN_LIMIT = 500;

// 群聊上下文：默认不注入；只有显式要求「读取群消息上下文」时才带，最多 30 条。
const CONTEXT_MAX_CHARS = 6000;
const CONTEXT_FORCE_LIMIT = 30;
// 显式要求「读取群消息上下文」的措辞（中英文都认）。
const CONTEXT_TRIGGERS = ['群消息上下文', '群聊上下文', '群上下文', '读取群消息', '看下群消息', 'group context', 'chat context'];
// 引用判定日志限流：同一 messageId 只打一次。
const QUOTE_LOG_LIMIT = 200;

// ask_user_question 转发：等用户回答的上限，以及超时/未答时的兜底说明。
const QUESTION_TIMEOUT_MS = 8 * 60 * 1000;
const QUESTION_FALLBACK = '用户未回复，请按最可能假设继续并在结论中列出假设';
// 卡片按钮单行最多放几个选项；超出改为文本列出 + 回复序号。
const QUESTION_MAX_OPTIONS = 5;

// feishu_send_file：单文件上限与图片扩展名（与飞书 im 接口一致）。
const FILE_MAX_BYTES = 30 * 1024 * 1024;
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
// 工具名（agent 作用域注册；只对飞书桥会话可见）。
const SEND_FILE_NAME = 'feishu_send_file';
const SEND_MESSAGE_NAME = 'feishu_send_message';

// 历史经验召回：@bot 对话前按正文找相似经验，注入到提问前；resolver 由 dsh-feishu 服务注入。
// - 最多召回 3 条；resolver 同步函数，统一 Promise.resolve 包一层；
// - 500ms 超时 + 任何异常都降级为「不注入」，绝不阻断本轮；
// - 提示块预算约 600 token（按字符近似：中文 ~1.5 字符/token，取 900 字符封顶），
//   超长按行裁剪（只在条目边界截断，不切半行）。
const EXPERIENCE_LIMIT = 3;
const EXPERIENCE_TIMEOUT_MS = 500;
const EXPERIENCE_BUDGET_CHARS = 900;
const EXPERIENCE_TITLE_MAX = 60;
const EXPERIENCE_ROOT_CAUSE_MAX = 120;
const EXPERIENCE_SOLUTION_MAX = 160;
const EXPERIENCE_HEADER = '【历史经验（仅供参考，可能过时；与当前证据冲突时以当前证据为准）】';

// 经验沉淀：一轮回答定稿后把「问题 + 结论」交回工作台写入经验库。
// - 只收「有实质内容」的回答（去空白后 ≥ 80 字），闲聊/占位不沉淀；
// - 异步、失败静默，绝不阻断本轮定稿与后续对话；
// - 同一轮（round）只回调一次（turn/end 可能重复到达）。
const EXPERIENCE_RECORD_MIN_CHARS = 80;

const PLACEHOLDER = '思考中…';
const ERROR_PREFIX = '❌ 出错：';
const MISSING_MODEL = '未配置模型：请在 dsh-feishu 配置页选择模型，或在工作台宿主设置默认模型';
// lark_md 正文安全上限：飞书卡片内容有长度上限，超长直接截断并标注。
const MARKDOWN_MAX = 12000;
const TRUNCATED_SUFFIX = '\n\n…（已截断）';
// 流式卡片的 markdown 元素全局唯一 id：CardKit 按 card_id + element_id 定位。
const STREAM_ELEMENT_ID = 'md';
// 卡片 footer 水印：卡片底部一行小字（note 元素），让卡片有辨识度。
const CARD_FOOTER = 'DSH · AI 助手';
// 卡片 header 标题兜底（拿不到 bot 名称时）。
const DEFAULT_CARD_TITLE = 'DSH';

function logError(...args) {
  console.error('[dsh-feishu]', ...args);
}

function logWarn(...args) {
  console.warn('[dsh-feishu]', ...args);
}

/** 字符串去空白；非字符串当空。 */
function trimString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 取消息里的可见正文（支持字符串 / 文本块数组）。 */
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

/** 去掉 @_user_N 占位与多余空白；清洗后为空则不响应。 */
export function cleanText(text, mentions) {
  let out = String(text || '');
  if (Array.isArray(mentions)) {
    for (const mention of mentions) {
      const key = mention && typeof mention.key === 'string' ? mention.key : '';
      if (key) out = out.split(key).join(' ');
    }
  }
  out = out.replace(/@_user_\d+/g, ' ');
  return out.replace(/[ \t]+\n/g, '\n').replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n').trim();
}

/** 固定前缀 + 稳定哈希：同一话题首次建会话是确定性的（便于排查）。 */
function hashSessionKey(sessionKey) {
  return crypto.createHash('sha256').update(String(sessionKey)).digest('hex').slice(0, 16);
}

function makeSessionId(sessionKey, fresh) {
  if (!fresh) return 'feishu:' + hashSessionKey(sessionKey);
  const salt = crypto.randomBytes(6).toString('hex');
  return 'feishu:' + hashSessionKey(sessionKey + '|' + salt);
}

function isAlreadyExists(error) {
  const text = String((error && (error.message || error.code)) || error || '');
  return /already exists|AlreadyExists|SessionAlreadyExists/i.test(text);
}

function errorDetail(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error;
  const code = typeof error.code === 'string' ? error.code : '';
  const message = String(error.message || '');
  if (code && message && !message.includes(code)) return code + ': ' + message;
  return message || code || String(error);
}

function unref(timer) {
  try {
    if (timer && typeof timer.unref === 'function') timer.unref();
  } catch {
    /* ignore */
  }
  return timer;
}

/** 单行化 + 截断：经验字段可能是多行（front-matter / 复发段落），注入块每条必须只占一行。 */
function clipLine(value, limit) {
  const text = String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= limit) return text;
  return text.slice(0, Math.max(0, limit - 1)) + '…';
}

/**
 * 历史经验 → prompt 注入块（纯函数，便于冒烟测试直接断言）。
 *
 * 条目格式：`1) [模块/分类] 标题 → 根因：…；解法：…`
 * - 每条一行，字段各自截断；整块按 EXPERIENCE_BUDGET_CHARS 封顶，
 *   超预算只在整条边界裁剪（放不下就丢后面的条目，不切半行）；
 * - 空数组/全空内容返回空串（调用方据此决定不注入）。
 */
export function formatExperienceBlock(rows) {
  const list = Array.isArray(rows) ? rows.filter((row) => row && (row.title || row.solution || row.root_cause)) : [];
  if (!list.length) return '';
  const lines = [];
  let used = EXPERIENCE_HEADER.length;
  for (let i = 0; i < list.length; i += 1) {
    const row = list[i];
    const tag = [clipLine(row.module || '', 24), clipLine(row.category || '', 16)].filter(Boolean).join('/');
    const head = (i + 1) + ') ' + (tag ? '[' + tag + '] ' : '') + clipLine(row.title || '（无标题）', EXPERIENCE_TITLE_MAX);
    const rootCause = clipLine(row.root_cause || '', EXPERIENCE_ROOT_CAUSE_MAX);
    const solution = clipLine(row.solution || '', EXPERIENCE_SOLUTION_MAX);
    const tail = [rootCause ? '根因：' + rootCause : '', solution ? '解法：' + solution : ''].filter(Boolean).join('；');
    const line = head + (tail ? ' → ' + tail : '');
    // 预算是近似 token 上限：整块（含摘要头）超了就丢后面的条目，已有条目保持完整。
    if (used + line.length + 1 > EXPERIENCE_BUDGET_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (!lines.length) return '';
  return EXPERIENCE_HEADER + '\n' + lines.join('\n');
}

/**
 * 飞书卡片：一轮回答的渲染载体。lark_md 支持 **加粗**、`代码`、列表等 Markdown。
 * 飞书对卡片内容有长度上限，超长截断并明确标注。
 */
function truncateMarkdown(text) {
  let content = String(text ?? '');
  if (!content.trim()) content = PLACEHOLDER;
  if (content.length > MARKDOWN_MAX) {
    content = content.slice(0, MARKDOWN_MAX - TRUNCATED_SUFFIX.length) + TRUNCATED_SUFFIX;
  }
  return content;
}

/** 卡片 JSON 1.0：patch 降级路径与普通卡片消息用（错误/权限卡片同形状）。 */
function markdownCard(text) {
  return {
    // update_multi: true 是飞书「非独享卡片」标记：不加的话 im.message.patch 更新会被拒。
    config: { wide_screen_mode: true, update_multi: true },
    elements: [
      { tag: 'div', text: { tag: 'lark_md', content: truncateMarkdown(text) } },
      { tag: 'hr' },
      { tag: 'note', elements: [{ tag: 'plain_text', content: CARD_FOOTER }] },
    ],
  };
}

/**
 * 卡片 JSON 2.0：CardKit 流式卡片专用（cardkit.card.create 只收 2.0 结构）。
 * - config.streaming_mode 打开打字机模式；
 * - markdown 元素带全局唯一 element_id，后续按 card_id + element_id 流式写内容；
 * - header 标题让视觉对齐 CodeM（bot 名称），模板色随状态：生成中蓝、出错红、完成默认。
 */
function streamCard(text, { title = '', template = 'blue' } = {}) {
  const card = {
    schema: '2.0',
    config: {
      streaming_mode: true,
      // 卡片实体也要求非独享，否则 card.update 会被拒绝。
      update_multi: true,
      summary: { content: '正在生成…' },
      streaming_config: {
        print_frequency_ms: { default: 50 },
        print_step: { default: 1 },
        print_strategy: 'fast',
      },
    },
    body: {
      elements: [
        { tag: 'markdown', element_id: STREAM_ELEMENT_ID, content: truncateMarkdown(text) },
        { tag: 'hr' },
        { tag: 'markdown', content: CARD_FOOTER, text_size: 'notation' },
      ],
    },
  };
  if (title) {
    card.header = { title: { tag: 'plain_text', content: String(title) }, template };
  }
  return card;
}

/**
 * 渲染前清洗：去掉开头空行，以及预设（QHR 等）输出的机器标记行
 * 「建议会话名称：…」。只处理开头连续行，正文中间同样的字样保留。
 */
export function cleanRenderedText(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  let start = 0;
  while (start < lines.length) {
    const line = lines[start].trim();
    if (!line) {
      start += 1;
      continue;
    }
    if (/^建议会话名称\s*[：:]/.test(line)) {
      start += 1;
      continue;
    }
    break;
  }
  return lines.slice(start).join('\n');
}

/**
 * 飞书卡片：权限请求。value 带 requestId + sessionKey，回调走 onCardAction。
 *
 * state 用于点击后的重绘：
 * - 'allowed' / 'rejected'：换成结论 + 灰色禁用按钮（按钮还在但不能点，视觉上明确已处理）；
 * - 'cancelled'：请求已中止/失效；
 * - 'processing'：点了但还没拿到结论（用户已作选择、正在回传）。
 */
function approvalCard(request, requestId, sessionKey, state = 'pending') {
  const tool = String(request?.toolName || '工具');
  const reason = String(request?.reason || request?.displayReason || '').trim();
  const suffix =
    state === 'allowed'
      ? '\n\n✅ **已允许一次**（本次操作继续执行）'
      : state === 'rejected'
        ? '\n\n❌ **已拒绝**（本次操作不会执行）'
        : state === 'cancelled'
          ? '\n\n⚠️ **请求已失效**（会话已停止或超时）'
          : state === 'processing'
            ? '\n\n⏳ 已收到选择，处理中…'
            : '';
  const content = '工具 **' + tool + '** 请求执行。' + (reason ? '\n' + reason : '') + suffix;
  const settled = state === 'allowed' || state === 'rejected' || state === 'cancelled';
  const template =
    state === 'allowed' ? 'green' : state === 'rejected' || state === 'cancelled' ? 'grey' : 'orange';
  const title =
    state === 'allowed'
      ? '已允许：' + tool
      : state === 'rejected'
        ? '已拒绝：' + tool
        : state === 'cancelled'
          ? '已失效：' + tool
          : '需要授权：' + tool;
  const buttons = [
    {
      tag: 'button',
      text: { tag: 'plain_text', content: state === 'allowed' ? '✅ 已允许一次' : '允许一次' },
      type: settled ? 'default' : 'primary',
      ...(settled ? { disabled: true } : {}),
      value: { action: 'feishu-approval', requestId, sessionKey, decision: 'allow' },
    },
    {
      tag: 'button',
      text: { tag: 'plain_text', content: state === 'rejected' ? '❌ 已拒绝' : '拒绝' },
      type: settled ? 'default' : 'danger',
      ...(settled ? { disabled: true } : {}),
      value: { action: 'feishu-approval', requestId, sessionKey, decision: 'reject' },
    },
  ];
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { title: { tag: 'plain_text', content: title }, template },
    elements: [{ tag: 'div', text: { tag: 'lark_md', content } }, { tag: 'action', actions: buttons }],
  };
}

/**
 * 飞书卡片：ask_user_question 转发。
 * - 每题一个正文块 + 一组按钮（≤5 个选项；超过改为正文列出序号，用户回复序号）；
 * - progress 记录逐题进度：已答的题把按钮换成「✅ 已回答：…」；
 * - processing 标记：刚点下去、还没定稿的题显示「⏳ 已选择：…（处理中…）」且按钮收掉，
 *   让点击立刻有反馈（流式卡片模式 / patch 不生效时尤其重要）；
 * - 多选（multiSelect）题：点选项先累积，点「完成此题」才定稿；
 * - 底部「按默认继续」把所有未答题按兜底 custom 收尾；
 * - finished=true（全部答完 / 超时 / 取消）时追加一行「✅ 已完成」。
 *
 * value 里的 requestId/questionId/label 由 handleCardAction('feishu-answer') 消费。
 */
function questionsCard(request, requestId, progress = {}, { finished = false } = {}) {
  const questions = Array.isArray(request?.questions) ? request.questions : [];
  const elements = [];
  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index] || {};
    const questionId = String(question.id || '');
    const title = String(question.header || '').trim();
    const prompt = String(question.question || '').trim();
    const lines = ['**' + (index + 1) + '. ' + (title || prompt || '请选择') + '**'];
    if (title && prompt) lines.push(prompt);
    if (question.detail) {
      const detail = String(question.detail).trim();
      if (detail) lines.push(detail.length > 800 ? detail.slice(0, 800) + '…' : detail);
    }
    const options = Array.isArray(question.options) ? question.options : [];
    options.forEach((option, optionIndex) => {
      const label = String(option?.label || '').trim();
      if (!label) return;
      const description = String(option?.description || '').trim();
      lines.push('  ' + (optionIndex + 1) + ') ' + label + (description ? ' — ' + description : ''));
    });
    const state = progress[questionId] || {};
    if (state.answered) {
      const value = state.selected?.length ? state.selected.join('、') : state.custom || '（已跳过）';
      lines.push('✅ 已回答：' + value);
      elements.push({ tag: 'div', text: { tag: 'lark_md', content: truncateMarkdown(lines.join('\n')) } });
      continue;
    }
    // 刚点下去、还没定稿：立刻给反馈，按钮一并收掉（防重复点）。
    if (state.processing) {
      const picked = state.selected?.length ? state.selected.join('、') : state.label || '';
      lines.push('⏳ 已选择' + (picked ? '：' + picked : '') + '（处理中…）');
      elements.push({ tag: 'div', text: { tag: 'lark_md', content: truncateMarkdown(lines.join('\n')) } });
      continue;
    }
    elements.push({ tag: 'div', text: { tag: 'lark_md', content: truncateMarkdown(lines.join('\n')) } });
    // 没有选项的题（自由输入）或多题时的「跳过」按钮；选项超过单行上限的题
    // 不放选项按钮，靠正文序号 + 同话题文本回复。
    if (!options.length && questions.length > 1) {
      elements.push({
        tag: 'action',
        actions: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '跳过此题' },
            type: 'default',
            value: { action: 'feishu-answer', requestId, questionId, skip: true },
          },
        ],
      });
      continue;
    }
    if (options.length && options.length <= QUESTION_MAX_OPTIONS) {
      // 留一个位置给「跳过/完成」：5 个选项时最后一个选项靠文本回复序号。
      const optionBudget = QUESTION_MAX_OPTIONS - 1;
      const actions = options
        .filter((option) => String(option?.label || '').trim())
        .slice(0, optionBudget)
        .map((option) => ({
          tag: 'button',
          text: { tag: 'plain_text', content: String(option.label).trim().slice(0, 30) },
          type: 'default',
          value: { action: 'feishu-answer', requestId, questionId, label: String(option.label).trim() },
        }));
      // 飞书 action 块最多 5 个按钮：先给选项、再给辅助按钮，超出部分靠文本回复序号。
      if (question.multiSelect) {
        actions.push({
          tag: 'button',
          text: { tag: 'plain_text', content: '完成此题' },
          type: 'primary',
          value: { action: 'feishu-answer', requestId, questionId, done: true },
        });
      }
      // 「跳过/默认」按钮：多题时逐题跳；单题时按兜底继续（custom 空）。
      actions.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '跳过此题' },
        type: 'default',
        value: { action: 'feishu-answer', requestId, questionId, skip: true },
      });
      const visibleActions = actions.slice(0, 5);
      elements.push({ tag: 'action', actions: visibleActions });
      // 选项太多被截掉的：提示改用文本回复。
      if (actions.length > visibleActions.length) {
        elements.push({
          tag: 'div',
          text: { tag: 'lark_md', content: '（按钮放不下，请直接回复序号或选项文字）' },
        });
      }
    }
    if (question.multiSelect && state.selected?.length) {
      elements.push({
        tag: 'div',
        text: { tag: 'lark_md', content: '已选：' + state.selected.join('、') + '（可继续点选，完成后按「完成此题」）' },
      });
    }
  }
  if (questions.length > 1) {
    elements.push({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '按默认继续' },
          type: 'default',
          value: { action: 'feishu-answer', requestId, questionId: '', skip: true },
        },
      ],
    });
  }
  if (finished) {
    elements.push({
      tag: 'div',
      text: { tag: 'lark_md', content: '✅ **已完成**（本卡片不再接受点击）' },
    });
  }
  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: '也可以直接在本话题回复序号（多题用「1=选项A；2=自定义文本」）；8 分钟未回复将按假设继续。',
      },
    ],
  });
  return {
    // update_multi：飞书「非独享卡片」标记，不加的话 im.message.patch 更新会被拒。
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: 'plain_text', content: finished ? '已确认' : '需要你确认' },
      template: finished ? 'green' : 'blue',
    },
    elements,
  };
}

/**
 * 创建对话桥。channel 是 ctx.feishuChannel 形状的服务；ctx 需要 on()。
 * root 是插件数据目录（默认走 credentials.dataRoot()），测试传临时目录。
 */
export function createBridge({ channel, ctx, root, questionTimeoutMs } = {}) {
  if (!channel) throw new Error('createBridge 缺少 channel');
  let config = readBridgeConfig(root);
  // 问答等待上限：默认 8 分钟；测试可传更短的值。
  const questionTimeout =
    Number.isFinite(Number(questionTimeoutMs)) && Number(questionTimeoutMs) > 0
      ? Number(questionTimeoutMs)
      : QUESTION_TIMEOUT_MS;
  const sessions = readSessions(root);
  // 重启恢复：磁盘上的 sessionKey → sessionId 先占位（agent 在下次消息时再 resume）。
  const records = new Map();
  for (const [key, saved] of Object.entries(sessions)) {
    records.set(key, {
      sessionId: saved.sessionId,
      preset: saved.preset,
      cwd: saved.cwd,
      chatId: saved.chatId || '',
      handle: null,
      agent: null,
      createdAt: saved.createdAt,
    });
  }
  const activeRounds = new Map(); // sessionId → round
  const queues = new Map(); // sessionKey → { jobs: [], running: false }
  const pendingApprovals = new Map(); // requestId → { sessionKey, chatId, replyTo, resolve, cleanup }
  const pendingQuestions = new Map(); // requestId → { sessionKey, chatId, messageId, questions, resolve, cleanup }
  const questionBySession = new Map(); // sessionKey → requestId（同话题文本回复用）
  const seen = new Set();
  const retired = new Set(); // /new 丢弃过的 sessionId：即使还活着也不再复用
  const stats = { rounds: 0, fallbacks: 0, errors: 0, filesSent: 0, filesFailed: 0 }; // 回退/异常/按需发文件计数，供 bridgeStatus 排查
  const disposers = [];
  let disposed = false;
  let presetResolver = null;
  let experienceResolver = null; // 经验召回：由 dsh-feishu 服务注入（ai-workbench 提供实现），null = 未接入
  let experienceRecorder = null; // 经验沉淀：定稿后把「问题+结论」交回工作台写经验库，null = 未接入
  const chatNames = new Map(); // chatId → 群名（通道能提供时缓存；拿不到就空串）
  let botNameCache = null;

  // ── 附件：图片/文件下载 → 宿主 attachments 服务 ────────────────────
  /** 按文件头猜图片类型（某些下载响应不给 content-type）。 */
  function sniffImageType(buffer) {
    if (!buffer || buffer.length < 12) return '';
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return 'image/gif';
    if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
        buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) {
      return 'image/webp';
    }
    return '';
  }

  /** 飞书下载回来的 content-type → 宿主图片 mediaType；不支持的返回 ''。 */
  function imageMediaTypeOf(contentType, name, buffer) {
    const text = String(contentType || '').toLowerCase();
    if (text.startsWith('image/')) {
      if (text.includes('png')) return 'image/png';
      if (text.includes('jpeg') || text.includes('jpg')) return 'image/jpeg';
      if (text.includes('webp')) return 'image/webp';
      if (text.includes('gif')) return 'image/gif';
      return '';
    }
    // 某些下载响应不给 content-type：按扩展名猜（image_key 本身没有扩展名，file 的 name 才有）
    const ext = String(name || '').toLowerCase().split('.').pop();
    if (ext === 'png') return 'image/png';
    if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'gif') return 'image/gif';
    // 最后按二进制头猜（image/png 等声明缺失时）
    return sniffImageType(buffer);
  }

  /** 宿主 attachments 服务（cordis 服务名 'attachments'）；拿不到为 null。 */
  function attachmentService() {
    try {
      const direct = ctx?.attachments;
      if (direct !== undefined && direct !== null) return direct;
    } catch {
      /* 未 inject：走 ctx.get */
    }
    try {
      return typeof ctx?.get === 'function' ? ctx.get('attachments') : null;
    } catch {
      return null;
    }
  }

  /**
   * 是否是「引用回复」：parentId 指向某条具体消息，且不是本会话已知的话题根。
   *
   * 原来的判断（parentId ≠ threadId 且 ≠ rootId）在飞书两种群里都不稳：
   * - 话题群里 parentId/rootId/threadId 都是话题根；
   * - 普通群里「回复某条消息」时 rootId 也可能等于 parentId。
   * 现在只认「parentId == 本会话 topicRoot（sessionKey 里 | 后面那段）」为话题续聊，
   * 其余一律先按引用处理——拉到的消息没附件也没正文时再静默跳过。
   */
  function topicRootOf(sessionKey) {
    const key = String(sessionKey || '');
    const index = key.indexOf('|');
    return index >= 0 ? key.slice(index + 1) : '';
  }

  const quoteDecisions = new Map(); // messageId → 判定文案（限流：同一条只打一次）
  // 交互卡片更新序号：cardkit.card.update 要求同一实体 sequence 严格递增。
  const cardSequences = new Map(); // messageId → 已用到的最大 sequence

  function nextCardSequence(messageId) {
    const key = String(messageId || '');
    const next = (cardSequences.get(key) || 0) + 1;
    cardSequences.set(key, next);
    if (cardSequences.size > SEEN_LIMIT) {
      // 简单限容：按插入顺序丢最老的（Map 迭代即插入序）。
      for (const id of cardSequences.keys()) {
        cardSequences.delete(id);
        if (cardSequences.size <= SEEN_LIMIT - 50) break;
      }
    }
    return next;
  }

  function isQuoteReply(message, sessionKey) {
    const messageId = String(message?.messageId || '');
    const parentId = String(message?.parentId || '');
    const root = topicRootOf(sessionKey);
    let verdict = 'no-parent';
    let isQuote = false;
    if (!parentId) {
      verdict = 'no-parent';
    } else if (parentId === messageId) {
      verdict = 'self-parent';
    } else if (root && parentId === root) {
      verdict = 'topic-continuation';
    } else {
      isQuote = true;
      verdict = 'quote';
    }
    // 排查日志：用户实测时能看到飞书侧到底给了什么 parentId/threadId/rootId。
    // 同一 messageId 只打一次（编辑/重投不刷屏）；无任何话题关系（纯新消息）不打，避免刷屏。
    const hasRelation = Boolean(parentId || message?.threadId || message?.rootId);
    if (messageId && hasRelation && !quoteDecisions.has(messageId)) {
      quoteDecisions.set(messageId, verdict);
      // 滚动限容：超过上限丢最老的（Map 迭代即插入序），保证长跑后仍有日志。
      while (quoteDecisions.size > QUOTE_LOG_LIMIT) {
        const oldest = quoteDecisions.keys().next().value;
        quoteDecisions.delete(oldest);
      }
      logWarn(
        '引用判定 messageId=' + messageId +
          ' parentId=' + (parentId || '-') +
          ' threadId=' + (String(message?.threadId || '') || '-') +
          ' rootId=' + (String(message?.rootId || '') || '-') +
          ' topicRoot=' + (root || '-') +
          ' → ' + verdict,
      );
    }
    return isQuote;
  }

  /**
   * 收集一条消息的附件：本条 media + （判定为引用时）被引用消息的 media。
   * 返回 { media:[{kind,key,name,messageId,quoted}], quoteText }。
   * 任何拉取失败只记日志，不抛——附件缺失降级为文本提示。
   * 被引用消息既没有附件也没有正文时静默跳过（不写「引用：」空行）。
   */
  async function gatherMedia(message, sessionKey) {
    const media = [];
    // channel 已拍平 media；旧版通道 / 测试桩没给时按 content 现算一份。
    const own = Array.isArray(message.media)
      ? message.media
      : collectMedia(message.msgType, message.content, message.messageId);
    for (const item of own) media.push({ ...item, quoted: false });
    let quoteText = '';
    const quoteTarget = isQuoteReply(message, sessionKey) ? String(message.parentId) : '';
    if (quoteTarget) {
      try {
        const quoted = typeof channel.getMessage === 'function' ? await channel.getMessage(quoteTarget) : null;
        if (quoted) {
          const rawQuote = String(quoted.text || '').trim();
          // 占位文案（[图片]/[文件]/[卡片]）不是正文，别写成「引用：[图片]」。
          const visible = /^\[[^\]]+\]$/.test(rawQuote) ? '' : rawQuote;
          const quotedMedia = Array.isArray(quoted.media) ? quoted.media : [];
          // 被引用消息没有 media 也没有正文：静默跳过。
          if (!visible && !quotedMedia.length) {
            return { media, quoteText: '' };
          }
          quoteText = visible;
          for (const item of quotedMedia) {
            media.push({
              kind: item.kind,
              key: item.key,
              name: item.name,
              // 被引用消息的资源必须用被引用消息的 id 下载
              messageId: item.messageId || quoted.messageId,
              quoted: true,
            });
          }
        }
      } catch (error) {
        logWarn('读取被引用消息失败，附件与引用正文跳过：' + errorDetail(error));
        quoteText = '';
      }
    }
    return { media, quoteText };
  }

  /** 逐条下载并写入宿主附件服务；返回 content（text/image/file 块，按 wire order 交错）。 */
  async function buildAttachmentContent(message, baseText, sessionKey) {
    const store = attachmentService();
    const { media, quoteText } = await gatherMedia(message, sessionKey);
    // 降级提示（下载失败/类型不支持/超限）汇总成一行，拼在正文末尾。
    const notes = [];
    const images = []; // { buffer, mediaType, name }
    const files = []; // { buffer, name }
    let skippedImages = 0;
    const maxImages = Math.max(1, Number(config.maxImages) || 4);
    const quotedLine = quoteText ? '引用：' + quoteText.split('\n').slice(0, 6).join('\n') : '';
    const textParts = [];
    if (baseText) textParts.push(baseText);
    if (quotedLine) textParts.push(quotedLine);

    for (const item of media) {
      const label = item.name || item.key;
      // 飞书常把小图（例如 2.5KB png）识别成 file 消息；按 content-type/扩展名
      // 探测出来是图片的，改走图片通道（file 块模型侧不一定支持看图）。
      const probeAsImage = item.kind === 'file';
      if (item.kind === 'image' && images.length >= maxImages) {
        skippedImages += 1;
        continue;
      }
      const canImage = Boolean(store) && typeof store.saveImages === 'function';
      const canFile = Boolean(store) && typeof store.saveFile === 'function';
      if (item.kind === 'image' && !canImage) {
        notes.push('（附件 ' + label + ' 未入会话：宿主没有图片附件服务）');
        continue;
      }
      if (item.kind === 'file' && !canImage && !canFile) {
        notes.push('（附件 ' + label + ' 未入会话：宿主没有附件服务）');
        continue;
      }
      if (typeof channel.downloadResource !== 'function') {
        notes.push('（附件 ' + label + ' 下载失败：通道不支持）');
        continue;
      }
      let downloaded;
      try {
        downloaded = await channel.downloadResource(item.messageId || message.messageId, item.key, item.kind);
      } catch (error) {
        notes.push('（附件 ' + label + ' 下载失败）');
        logWarn('下载附件失败：' + errorDetail(error));
        continue;
      }
      if (!downloaded || !downloaded.buffer || !downloaded.buffer.length) {
        notes.push('（附件 ' + label + ' 下载失败）');
        continue;
      }
      if (probeAsImage) {
        // 先探测：是图片（png/jpg/webp/gif，按 content-type/扩展名/文件头）就走 saveImages。
        const detected = canImage ? imageMediaTypeOf(downloaded.contentType, item.name, downloaded.buffer) : '';
        if (detected) {
          if (images.length >= maxImages) {
            skippedImages += 1;
            continue;
          }
          images.push({ buffer: downloaded.buffer, mediaType: detected, name: item.name });
          continue;
        }
        // 不是图片：退回文件块；宿主没有 file 通道时给一行提示。
        if (!canFile) {
          notes.push('（附件 ' + label + ' 未入会话：宿主不支持文件块）');
          continue;
        }
        files.push({ buffer: downloaded.buffer, name: item.name });
        continue;
      }
      const mediaType = imageMediaTypeOf(downloaded.contentType, item.name, downloaded.buffer);
      if (!mediaType) {
        notes.push('（图片 ' + label + ' 类型不支持，已跳过）');
        continue;
      }
      images.push({ buffer: downloaded.buffer, mediaType, name: item.name });
    }

    // 图片走批量 saveImages（任一张失败时整批不落，回退逐张）；文件逐个 saveFile。
    const imageBlocks = [];
    if (images.length) {
      let refs = [];
      try {
        refs = await store.saveImages(
          images.map((row) => ({
            data: new Uint8Array(row.buffer),
            mediaType: row.mediaType,
            name: row.name || undefined,
          })),
        );
      } catch (error) {
        logWarn('批量保存图片失败，改为逐张保存：' + errorDetail(error));
        refs = [];
      }
      if (!refs.length) {
        for (const row of images) {
          try {
            const ref = await store.saveImage({
              data: new Uint8Array(row.buffer),
              mediaType: row.mediaType,
              name: row.name || undefined,
            });
            refs.push(ref || null);
          } catch (error) {
            logWarn('保存图片失败：' + errorDetail(error));
            refs.push(null);
          }
        }
      }
      images.forEach((row, index) => {
        const ref = refs[index];
        if (ref) imageBlocks.push({ type: 'image', attachment: ref });
        else notes.push('（图片 ' + (row.name || '未命名') + ' 存储失败）');
      });
    }
    const fileBlocks = [];
    for (const row of files) {
      try {
        const ref = await store.saveFile({ data: new Uint8Array(row.buffer), name: row.name || undefined });
        if (ref) fileBlocks.push({ type: 'file', attachment: ref });
        else notes.push('（附件 ' + (row.name || '未命名') + ' 存储失败）');
      } catch (error) {
        logWarn('保存文件到宿主附件失败：' + errorDetail(error));
        notes.push('（附件 ' + (row.name || '未命名') + ' 存储失败）');
      }
    }
    if (skippedImages > 0) {
      notes.push('（图片过多，仅前 ' + maxImages + ' 张入会话，另有 ' + skippedImages + ' 张未处理）');
    }

    // 组装：[text, ...images, ...files]；文本为空且有附件时不塞空文本块。
    const text = [...textParts, ...notes].filter(Boolean).join('\n').trim();
    const content = [];
    if (text) content.push({ type: 'text', text });
    content.push(...imageBlocks, ...fileBlocks);
    return content;
  }

  function listen(name, fn, options) {
    if (typeof ctx?.on !== 'function') return;
    try {
      const off = ctx.on(name, fn, options);
      if (typeof off === 'function') disposers.push(off);
    } catch (error) {
      logError('订阅 ' + name + ' 失败：' + errorDetail(error));
    }
  }

  function remember(messageId) {
    if (!messageId) return true;
    if (seen.has(messageId)) return false;
    seen.add(messageId);
    if (seen.size > SEEN_LIMIT) {
      for (const id of seen) {
        seen.delete(id);
        if (seen.size <= SEEN_LIMIT - 50) break;
      }
    }
    return true;
  }

  function persist() {
    const out = {};
    for (const [key, record] of records) {
      out[key] = {
        sessionId: record.sessionId,
        preset: record.preset || '',
        cwd: record.cwd || '',
        chatId: record.chatId || '',
        createdAt: record.createdAt || Date.now(),
        updatedAt: Date.now(),
      };
    }
    writeSessions(out, root);
  }

  // ── 预设 / 工作目录 / 模型路由 ───────────────────────────────────
  /** 宿主默认模型选择（agentDefaultModel.currentSelection()），拿不到返回 null。 */
  function hostDefaultSelection() {
    let service = null;
    // agentDefaultModel 不在本插件 inject 里：直接属性访问会抛，必须两条路各自兜错。
    try {
      service = ctx?.agentDefaultModel;
    } catch {
      service = null;
    }
    if (service === undefined || service === null) {
      try {
        service = typeof ctx?.get === 'function' ? ctx.get('agentDefaultModel') : null;
      } catch {
        service = null;
      }
    }
    if (!service || typeof service.currentSelection !== 'function') return null;
    try {
      return pairOf(service.currentSelection());
    } catch {
      return null;
    }
  }

  /** 从 {provider, model, reasoningEffort} 里取一套完整路由；provider/model 缺一即 null。 */
  function pairOf(source) {
    if (!source || typeof source !== 'object') return null;
    const provider = trimString(source.provider);
    const model = trimString(source.model);
    if (!provider || !model) return null;
    return { provider, model, reasoningEffort: trimString(source.reasoningEffort) };
  }

  /**
   * 路由优先级：
   * - preset / cwd：resolver 注入 → 本群（话题）配置 → bridge 默认 → 'standard' / ''
   * - 模型：resolver 注入 → 话题配置 → 群配置 → bridge 默认 → 宿主 agentDefaultModel
   *   （provider/model 必须成对出现才生效；话题条目没写模型时仍能落到群配置）
   */
  async function resolveRouting({ chatId, chatType, sessionKey }) {
    const bySession = config.chats[sessionKey];
    const byChat = config.chats[chatId];
    const entry = bySession || byChat || {};
    let preset = entry.preset || config.defaultPreset || 'standard';
    let cwd = entry.cwd || config.defaultCwd || '';
    let modelRouting = null;
    if (typeof presetResolver === 'function') {
      try {
        const picked = await presetResolver({ chatId, chatType, sessionKey });
        if (picked && typeof picked === 'object') {
          if (typeof picked.preset === 'string' && picked.preset.trim()) preset = picked.preset.trim();
          if (typeof picked.cwd === 'string' && picked.cwd.trim()) cwd = picked.cwd.trim();
          modelRouting = pairOf(picked);
        }
      } catch (error) {
        logWarn('presetResolver 失败，回退配置：' + errorDetail(error));
      }
    }
    if (!modelRouting) {
      // 默认配置的字段叫 defaultProvider/defaultModel，不能直接当 provider/model 读。
      const defaults = {
        provider: config.defaultProvider,
        model: config.defaultModel,
        reasoningEffort: config.defaultReasoningEffort,
      };
      modelRouting = pairOf(bySession) || pairOf(byChat) || pairOf(defaults) || hostDefaultSelection();
    }
    return {
      preset,
      cwd,
      provider: modelRouting?.provider || '',
      model: modelRouting?.model || '',
      reasoningEffort: modelRouting?.reasoningEffort || '',
    };
  }

  /**
   * 云文档设置（按群）：
   * - asDoc：chats[sessionKey] 的显式布尔 → chats[chatId] 的显式布尔 →
   *   bridge.defaultAsDoc（readBridgeConfig 已把旧字段 mdAsDoc 折算进它）；
   * - folderToken：同样先看话题/群条目，再回落 defaultDocFolder；空表示建到根目录。
   * 返回 { asDoc: boolean, folderToken: string }。
   */
  function resolveDocSettings({ chatId, sessionKey }) {
    const bySession = config.chats?.[sessionKey] || {};
    const byChat = config.chats?.[chatId] || {};
    let asDoc = null;
    for (const entry of [bySession, byChat]) {
      if (typeof entry.asDoc === 'boolean') {
        asDoc = entry.asDoc;
        break;
      }
    }
    if (asDoc === null) asDoc = config.defaultAsDoc === true;
    const folderToken = trimString(bySession.docFolder) || trimString(byChat.docFolder) || trimString(config.defaultDocFolder);
    return { asDoc, folderToken };
  }

  /** 组装 agents.create/resume 的 agentOptions；缺模型时抛清晰中文错误。 */
  function agentOptionsOf(routing) {
    const provider = trimString(routing?.provider);
    const model = trimString(routing?.model);
    if (!provider || !model) throw new Error(MISSING_MODEL);
    const options = { provider, model };
    const effort = trimString(routing?.reasoningEffort);
    if (effort) options.reasoningEffort = effort;
    return options;
  }

  function presetService() {
    const service = ctx?.agentPresets ?? (typeof ctx?.get === 'function' ? ctx.get('agentPresets') : null);
    return service || null;
  }

  function agentService() {
    const service = ctx?.agents ?? (typeof ctx?.get === 'function' ? ctx.get('agents') : null);
    if (!service || typeof service.create !== 'function') throw new Error('宿主没有可用的 agents 服务');
    return service;
  }

  /**
   * 每个新会话的 setup：先注册 ask_user_question 转发（prepend，抢在框架全局
   * 转发桥之前），再挂预设。
   *
   * prepend 必须加：宿主里有别的插件（例如 ai-workbench 的全局转发桥）也会
   * 监听 user-questions/request，排在后面就会把它永远接不到请求。
   */
  function makeSetup(preset, sessionKey) {
    return async (agentCtx) => {
      const registerOn = typeof agentCtx?.on === 'function' ? agentCtx.on.bind(agentCtx) : null;
      if (config.questions !== false && registerOn) {
        try {
          registerOn(
            'user-questions/request',
            async (request, next) => {
              try {
                const answer = await askQuestions(request, sessionKey);
                if (answer) return answer;
              } catch (error) {
                logError('处理 DSH 问答失败，交回下一个 answerer：' + errorDetail(error));
              }
              return typeof next === 'function' ? next() : Promise.reject(new Error('没有可用的问答应答者'));
            },
            { prepend: true },
          );
        } catch (error) {
          logError('注册问答转发失败：' + errorDetail(error));
        }
      }
      // 按需发送文件：agent 作用域注册 feishu_send_file（只对本飞书会话可见）。
      try {
        await registerSendFileTool(agentCtx, sessionKey);
      } catch (error) {
        logWarn('注册 feishu_send_file 失败（忽略，不影响对话）：' + errorDetail(error));
      }
      // 按需发群消息：用户说「发群里」发当前群，说「发到 XX 群」发指定群。
      try {
        await registerSendMessageTool(agentCtx, sessionKey);
      } catch (error) {
        logWarn('注册 feishu_send_message 失败（忽略，不影响对话）：' + errorDetail(error));
      }
      const service = presetService();
      if (!service || typeof service.mount !== 'function') return;
      try {
        await service.mount(agentCtx, preset);
      } catch (error) {
        logError('预设 ' + preset + ' 挂载失败：' + errorDetail(error));
      }
    };
  }

  /** 会话 cwd 必须是绝对路径（session 层会校验）；配置里写错的相对路径直接丢弃并记日志。 */
  function safeCwd(cwd) {
    const value = String(cwd || '').trim();
    if (!value) return '';
    if (path.isAbsolute(value)) return value;
    logWarn('忽略非绝对路径 cwd：' + value);
    return '';
  }

  /**
   * realpath 规范化后的候选写法（Windows 盘符大小写也一并对齐）。
   * native 与 JS 实现在短文件名（8.3）上可能给出不同写法，两个都留作比较候选；
   * 失败时退回原字符串，保证不会因为路径不存在而抛错。
   */
  function canonicalCandidates(value) {
    const raw = String(value || '');
    if (!raw) return [];
    const out = new Set([raw]);
    try {
      out.add(fs.realpathSync.native(raw));
    } catch {
      /* 不存在 / 无权限：保留原字符串 */
    }
    try {
      out.add(fs.realpathSync(raw));
    } catch {
      /* ignore */
    }
    return [...out];
  }

  /** 两个路径是否指向同一目录（任一规范化写法一致即算命中）。 */
  function sameDirectory(left, right) {
    const targets = new Set(canonicalCandidates(right));
    return canonicalCandidates(left).some((candidate) => targets.has(candidate));
  }

  /**
   * 按 cwd 找宿主工作区：命中已有工作区直接复用，找不到就注册一个。
   * 宿主没有 workspaceRegistry（或 cwd 为空）时返回 null，桥照常工作。
   */
  async function resolveWorkspace(cwd) {
    const original = safeCwd(cwd);
    if (!original) return null;
    let registry = null;
    try {
      registry = typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : null;
    } catch {
      registry = null;
    }
    if (!registry || typeof registry.list !== 'function') return null;
    try {
      const existing = registry.list().find((workspace) => sameDirectory(workspace?.path, original));
      if (existing) return existing;
      if (typeof registry.create !== 'function') return null;
      // create 会对路径做 realpath 规范化；重复路径会复用已有工作区。
      return await registry.create(original, path.basename(original));
    } catch (error) {
      logWarn('解析工作区失败：' + errorDetail(error));
      return null;
    }
  }

  /** 把会话挂到工作区（侧边栏按文件夹分组）。失败只记 warn，不阻断本轮对话。 */
  async function attachWorkspace(workspace, sessionId) {
    if (!workspace || typeof workspace.attachSession !== 'function') return;
    try {
      await workspace.attachSession(String(sessionId));
    } catch (error) {
      logWarn('会话挂载工作区失败：' + errorDetail(error));
    }
  }

  /** 建新会话；sessionId 已存在于内存或磁盘时抛错，由调用方决定 fresh id。 */
  async function createSession(sessionId, preset, cwd, routing, sessionKey) {
    const agents = agentService();
    const absolute = safeCwd(cwd);
    const workspace = await resolveWorkspace(absolute);
    // 挂工作区时 cwd 必须用工作区规范路径：attachSession 校验 session header
    // 的 cwd realpath 与 workspace.path 完全相等。
    const effectiveCwd = workspace ? String(workspace.path || '') : absolute;
    const meta = { agentPreset: preset };
    if (effectiveCwd) meta.cwd = effectiveCwd;
    const handle = await agents.create({
      sessionId,
      meta,
      agentOptions: agentOptionsOf(routing),
      setup: makeSetup(preset, sessionKey),
    });
    if (!handle?.agent) throw new Error('会话创建后没有可用的 agent');
    await attachWorkspace(workspace, sessionId);
    return { handle, agent: handle.agent, cwd: effectiveCwd, workspacePath: workspace ? String(workspace.path || '') : '' };
  }

  async function resumeSession(sessionId, preset, routing, cwd, sessionKey) {
    const agents = agentService();
    if (typeof agents.resume !== 'function') throw new Error('宿主 agents 不支持 resume');
    const workspace = await resolveWorkspace(cwd);
    const handle = await agents.resume({
      resumeSessionId: sessionId,
      agentOptions: agentOptionsOf(routing),
      setup: makeSetup(preset, sessionKey),
    });
    if (!handle?.agent) throw new Error('会话恢复后没有可用的 agent');
    // resume 改不了历史 cwd：header cwd 与工作区不一致时 attach 会抛，记 warn 即可。
    await attachWorkspace(workspace, sessionId);
    return { handle, agent: handle.agent, workspacePath: workspace ? String(workspace.path || '') : '' };
  }

  async function ensureSession(sessionKey, { chatId, chatType }) {
    const existing = records.get(sessionKey);
    const routing = await resolveRouting({ chatId, chatType, sessionKey });
    if (existing) {
      existing.preset = existing.preset || routing.preset;
      existing.cwd = existing.cwd || routing.cwd;
      if (!existing.chatId) existing.chatId = chatId;
      if (existing.agent) return existing;
      const agents = agentService();
      const live = typeof agents.get === 'function' ? agents.get(existing.sessionId) : null;
      if (live) {
        existing.agent = live;
        return existing;
      }
      // 重启恢复：优先 resume 已持久化会话（带模型，否则宿主拒绝路由），失败再按同一 id 新建。
      let acquired = null;
      const cwdForSession = existing.cwd || routing.cwd;
      try {
        acquired = await resumeSession(
          existing.sessionId,
          existing.preset || routing.preset,
          routing,
          cwdForSession,
          sessionKey,
        );
      } catch (error) {
        if (String(error?.message || '').includes(MISSING_MODEL)) throw error;
        try {
          acquired = await createSession(
            existing.sessionId,
            existing.preset || routing.preset,
            cwdForSession,
            routing,
            sessionKey,
          );
        } catch (fallbackError) {
          throw new Error('恢复会话失败：' + errorDetail(fallbackError));
        }
      }
      existing.handle = acquired.handle;
      existing.agent = acquired.agent;
      // 新建分支可能把 cwd 换成工作区规范路径，记录下来供下一次 resume 复用。
      if (acquired.cwd) existing.cwd = acquired.cwd;
      if (acquired.workspacePath) existing.workspacePath = acquired.workspacePath;
      return existing;
    }

    const preset = routing.preset;
    const cwd = routing.cwd;
    for (const fresh of [false, true]) {
      const sessionId = makeSessionId(sessionKey, fresh);
      // /new 丢弃过的会话 id 不再复用：即便内存里已经释放，语义上也是「新会话」。
      if (!fresh && retired.has(sessionId)) continue;
      const agents = agentService();
      const live = typeof agents.get === 'function' ? agents.get(sessionId) : null;
      if (live) {
        const record = { sessionId, preset, cwd, chatId, handle: null, agent: live, createdAt: Date.now() };
        records.set(sessionKey, record);
        persist();
        return record;
      }
      try {
        const acquired = await createSession(sessionId, preset, cwd, routing, sessionKey);
        const record = {
          sessionId,
          preset,
          // 命中工作区时 createSession 会返回工作区的规范路径，落盘后 resume 继续用它。
          cwd: acquired.cwd || cwd,
          // 工作区路径（按需发文件的安全边界之一；不落盘，重启后由 cwd 覆盖）。
          ...(acquired.workspacePath ? { workspacePath: acquired.workspacePath } : {}),
          chatId,
          handle: acquired.handle,
          agent: acquired.agent,
          createdAt: Date.now(),
        };
        records.set(sessionKey, record);
        persist();
        return record;
      } catch (error) {
        if (!fresh && isAlreadyExists(error)) {
          // 历史遗留的同 id 会话（例如 sessions.json 丢了，或 /new 前那一条）：
          // 用带随机后缀的新 id，保证 /new 语义不被旧会话吞掉。
          continue;
        }
        throw error;
      }
    }
    throw new Error('无法创建 DSH 会话');
  }

  // ── 按需发送文件：feishu_send_file 工具（只注册在飞书桥会话上）────
  // 不监听 present 事件自动发送：只有用户明确要求「发到群里/发到这个话题」时，
  // 模型才会调用本工具。工具注册在 agent 作用域（setup 的 agentCtx.tools），
  // 因此 DSH 本地会话完全看不到它，长连接与本地工具集都不受影响。
  //
  // 安全边界（防越权发送）：
  // - 必须解析到普通文件（fs.lstat 是 file，不是目录/符号链接）；
  // - 解析后的 realpath 必须落在该会话 cwd（或已 attach 工作区）之下；
  // - 大小 ≤ 30MB（图片 ≤ 10MB 由通道再查）。
  // 不满足就直接抛清晰中文错误，让模型据此重试。

  /** 记录里落盘的会话 cwd（建会话/恢复时写入）；工具内以 exec 里的会话 header.cwd 优先。 */
  function cwdOfSessionKey(sessionKey) {
    const record = records.get(String(sessionKey || ''));
    return record && typeof record.cwd === 'string' ? record.cwd : '';
  }

  /** 允许读取的根目录：会话 cwd + 记录 cwd/工作区（去重、只留绝对路径）。 */
  function allowedRoots(values) {
    const roots = new Set();
    for (const value of values) {
      const text = String(value || '').trim();
      if (text && path.isAbsolute(text)) roots.add(path.resolve(text));
    }
    return [...roots];
  }

  /** target 是否在 root 之下（含 root 本身）；用 path.relative 判断，Windows 下比字符串前缀稳。 */
  function isInside(root, target) {
    const relative = path.relative(root, target);
    if (!relative) return true;
    return !relative.startsWith('..') && !path.isAbsolute(relative);
  }

  /** 把路径 realpath 化；失败时退回原字符串（调用方已确认存在）。 */
  function realPathOf(value) {
    try {
      return fs.realpathSync.native(value);
    } catch {
      return value;
    }
  }

  /**
   * 解析并校验待发送文件；越界/不存在/非普通文件/空文件/超限都抛清晰中文错误。
   * base 是会话 cwd（相对路径的基准）；roots 是可读根目录列表。
   */
  function resolveFileForSend(rawPath, base, roots) {
    const raw = String(rawPath || '').trim();
    if (!raw) throw new Error('path 不能为空：请传入要发送的文件路径');
    const absolute = path.isAbsolute(raw) ? path.resolve(raw) : base ? path.resolve(base, raw) : '';
    if (!absolute) {
      throw new Error('无法解析路径：该会话没有工作目录，请传绝对路径或先给会话配置 cwd');
    }
    let stats;
    try {
      stats = fs.lstatSync(absolute);
    } catch {
      throw new Error('文件不存在：' + raw + '（请确认路径，或先创建该文件）');
    }
    // 符号链接一律拒绝：避免借链接把工作区外的敏感文件带出去。
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error('不是普通文件：' + raw + '（只支持发送普通文件）');
    }
    if (stats.size <= 0) throw new Error('文件为空：' + raw + '（飞书不接受空文件）');
    if (stats.size > FILE_MAX_BYTES) {
      throw new Error('文件超过 30MB 上限：' + raw + '（' + stats.size + ' 字节）');
    }
    const real = realPathOf(absolute);
    const normalizedRoots = roots.map(realPathOf);
    if (!normalizedRoots.length || !normalizedRoots.some((root) => isInside(root, real))) {
      throw new Error('路径越界：' + raw + ' 不在当前会话的工作区内，拒绝发送');
    }
    return { filePath: absolute, size: stats.size };
  }

  /** 图片扩展名判断（发送走 sendImage；其余走 sendFile）。 */
  function isImageName(name) {
    const ext = String(name || '').toLowerCase().split('.').pop() || '';
    return IMAGE_EXTS.has(ext);
  }

  /** 文件名（去掉目录）作为上传后的文件名。 */
  function fileNameOf(filePath) {
    return path.basename(String(filePath || '')) || 'file';
  }

  /** 工具要 reply 的目标：优先当前 round 的话题，其次按 sessionKey 里的话题根重建。 */
  function replyTargetOf(sessionKey, record) {
    const round = roundForKey(sessionKey);
    if (round && round.chatId) return { chatId: round.chatId, replyOpts: round.replyOpts || {} };
    const chatId = String(record?.chatId || '') || chatIdOfSessionKey(sessionKey);
    // 群聊 sessionKey 形如 oc_xxx|om_xxx：没有进行中的 round 时按话题根回复；私聊没有话题。
    const root = topicRootOf(sessionKey);
    return { chatId, replyOpts: root ? { replyToMessageId: root, thread: true } : {} };
  }

  /**
   * 云文档错误是否像「文件夹无效/无权限」，值得去掉 folder_token 重试。
   * 飞书 folder 相关的报错文案/错误码不统一（英文 folder 系、中文「文件夹」、403），
   * 这里只做宽松匹配，避免把文档内容错误也重试一遍（重试会多建一份文档）。
   */
  function isFolderError(error) {
    const message = String(error?.message || error || '');
    const code = String(error?.code ?? '');
    if (/folder|文件夹|权限|permission|forbidden|access denied/i.test(message)) return true;
    return code === '403' || code === '1061004' || code === '1061045' || code === '1770002';
  }

  /** 执行 feishu_send_file：校验 → 读文件 → 图片走 sendImage / mdAsDoc 走云文档 / 其余 sendFile。 */
  async function executeSendFile(args, exec, sessionKey) {
    const record = records.get(sessionKey);
    // 会话 cwd 以 DSH 会话 header.cwd 为准（模型文件就落在这里）；记录里的 cwd 兜底。
    const sessionCwd = String(exec?.agent?.session?.header?.cwd || '');
    const base = sessionCwd || cwdOfSessionKey(sessionKey);
    const roots = allowedRoots([sessionCwd, cwdOfSessionKey(sessionKey), record?.workspacePath]);
    const resolved = resolveFileForSend(args?.path, base, roots);
    const name = fileNameOf(resolved.filePath);
    const target = replyTargetOf(sessionKey, record);
    if (!target.chatId) throw new Error('找不到当前飞书会话（该会话没有 chatId），无法发送');
    let buffer;
    try {
      // 30MB 上限内读为 Buffer：md 转云文档与发送文件共用同一份内容，一次读盘更稳。
      buffer = fs.readFileSync(resolved.filePath);
    } catch (error) {
      throw new Error('读取文件失败：' + name + '（' + errorDetail(error) + '）');
    }
    const note = String(args?.message || '').trim();
    // 云文档：.md 且开启（本次 as_doc 显式值优先，省略时按当前群配置）时先尝试，失败降级发文件。
    const docSettings = resolveDocSettings({ chatId: target.chatId, sessionKey });
    const asDoc = args?.as_doc === true || (args?.as_doc === undefined && docSettings.asDoc === true);
    // as_doc 显式 false 时不带 folderToken；true/省略时用当前群配置的文件夹。
    const folderToken = args?.as_doc === false ? '' : docSettings.folderToken;
    // 云文档彻底失败时留一条诊断（code + log_id），随降级结果带回给模型/用户。
    let docError = '';
    if (asDoc && /\.md$/i.test(name)) {
      if (typeof channel.sendMarkdownDoc === 'function') {
        const title = name.replace(/\.md$/i, '');
        const markdown = buffer.toString('utf8');
        let doc = null;
        let folderFallback = false;
        try {
          if (folderToken) {
            try {
              doc = await channel.sendMarkdownDoc(title, markdown, { folderToken });
            } catch (error) {
              // 指定文件夹无效/无权限时重试一次不带 folderToken（建到机器人空间根目录）。
              if (!isFolderError(error)) throw error;
              logWarn('云文档指定文件夹失败，改为建到根目录：' + errorDetail(error));
              doc = await channel.sendMarkdownDoc(title, markdown, { folderToken: '' });
              folderFallback = true;
            }
          } else {
            doc = await channel.sendMarkdownDoc(title, markdown, { folderToken: '' });
          }
          const url = String(doc?.url || '');
          if (!url) throw new Error('云文档没有返回链接');
          const text =
            '📄 已生成云文档' + (note ? '：' + note : '') + '\n' + url +
            (folderFallback ? '\n（指定文件夹不可用，已建在机器人空间根目录）' : '');
          const messageId = await channel.sendText(target.chatId, text, target.replyOpts);
          stats.filesSent += 1;
          const result = { sent: true, messageId: String(messageId || ''), name, documentUrl: url };
          if (folderFallback) result.folderFallback = true;
          return result;
        } catch (error) {
          // 失败诊断里已带 code/log_id/请求摘要（channel 的 callDocx 拼好），完整内容进日志。
          logWarn('生成云文档失败，降级发送 md 文件：' + errorDetail(error));
          docError = docxFailureHint(error);
        }
      } else {
        logWarn('通道不支持云文档，降级发送 md 文件');
      }
    }
    let messageId;
    try {
      if (isImageName(name) && typeof channel.sendImage === 'function') {
        messageId = await channel.sendImage(target.chatId, { buffer, name }, target.replyOpts);
      } else if (typeof channel.sendFile === 'function') {
        messageId = await channel.sendFile(target.chatId, { buffer, name }, target.replyOpts);
      } else {
        throw new Error('当前飞书通道不支持发送文件（版本过旧）');
      }
    } catch (error) {
      stats.filesFailed += 1;
      throw new Error('发送文件到飞书失败：' + name + '（' + errorDetail(error) + '）');
    }
    stats.filesSent += 1;
    const result = { sent: true, messageId: String(messageId || ''), name };
    if (docError) result.docError = docError;
    return result;
  }

  /** 云文档降级提示：只带 code + log_id（完整请求摘要留在日志里），方便用户贴回来定位。 */
  function docxFailureHint(error) {
    const code = error && error.code !== undefined && error.code !== '' ? String(error.code) : '';
    const logId = String((error && error.logId) || '');
    return '云文档生成失败，已改为发送 md 文件（code=' + (code || '未知') + '，log_id=' + (logId || '无') + '）';
  }

  // 工具参数/输出 spec：有 dsh-tools 时交给 defineTool 编译，没有时手写同形 JSON Schema 兜底。
  const SEND_FILE_PARAMETERS = {
    path: {
      type: 'string',
      required: true,
      description: '要发送的文件路径。相对路径按会话工作目录解析；绝对路径必须位于该会话工作目录内。',
    },
    message: {
      type: 'string',
      description: '可选的一句说明，会显示在云文档链接消息里。',
    },
    as_doc: {
      type: 'boolean',
      description: '仅 .md 生效：true 时先尝试转成飞书云文档并回链接，失败自动降级发文件；省略时按当前群的配置决定（群覆盖 → 全局默认）',
    },
  };
  const SEND_FILE_OUTPUT = {
    type: 'object',
    additionalProperties: false,
    properties: {
      sent: { type: 'boolean', required: true },
      messageId: { type: 'string', required: true },
      name: { type: 'string', required: true },
      documentUrl: { type: 'string' },
      folderFallback: {
        type: 'boolean',
        description: '指定文件夹不可用时为 true：文档已改在机器人空间根目录生成',
      },
      docError: {
        type: 'string',
        description: '云文档生成失败、降级发 md 文件时的失败诊断（code + log_id）',
      },
    },
  };

  /**
   * spec → 标准 JSON Schema（与 defineTool 的编译结果同形，供无 dsh-tools 时兜底）。
   * 输出根转换：required 从属性上摘出来，提到 schema.required 数组（JSON Schema 规范）。
   */
  function valueSchemaOf(spec) {
    const out = { type: spec.type };
    if (spec.description) out.description = spec.description;
    if (spec.type === 'array' && spec.items) out.items = valueSchemaOf(spec.items);
    if (spec.type === 'object') {
      out.properties = {};
      const required = [];
      for (const [key, value] of Object.entries(spec.properties || {})) {
        out.properties[key] = valueSchemaOf(value);
        if (value.required === true) required.push(key);
      }
      out.additionalProperties = spec.additionalProperties === true;
      if (required.length) out.required = required;
    }
    return out;
  }

  /** 参数根：与 defineTool 的 parameterSchemaSpecToJsonSchema 同形（required 是根级数组）。 */
  function parameterSchemaOf(spec) {
    const schema = { type: 'object', properties: {} };
    const required = [];
    for (const [key, value] of Object.entries(spec)) {
      schema.properties[key] = valueSchemaOf(value);
      if (value.required === true) required.push(key);
    }
    if (required.length) schema.required = required;
    return schema;
  }

  /** 工具结果 → 模型可读文本（与 defineTool 的 output.render 同形）。 */
  function renderSendFileResult(_args, value) {
    const text =
      '已发送到飞书：' + value.name + '（messageId: ' + value.messageId + '）' +
      (value.documentUrl ? '\n云文档：' + value.documentUrl : '') +
      (value.folderFallback ? '\n注意：指定文件夹不可用，文档已改在机器人空间根目录创建。' : '') +
      (value.docError ? '\n' + value.docError : '');
    return [{ type: 'text', text }];
  }

  /** 群列表（工具用）：通道不在或读失败时不抛，返回空并带原因。 */
  async function chatsForTool() {
    if (typeof channel.listChats === 'function') {
      try {
        return { chats: await channel.listChats(), error: '' };
      } catch (error) {
        return { chats: [], error: errorDetail(error) };
      }
    }
    return { chats: [], error: '当前飞书通道版本过旧，无法列出群聊' };
  }

  /**
   * 解析发送目标群：优先显式 chat_id；其次按群名精确/包含匹配；
   * 都没指定时发到当前会话所在的群——用户在本群里说「发群里」就是发本群。
   * 匹配不到就把候选群名列给模型，让它换个说法再调。
   */
  function resolveTargetChat(args, chats, currentChatId) {
    const chatId = trimString(args?.chat_id);
    if (chatId) {
      const hit = chats.find((row) => row.chatId === chatId);
      return { chatId, name: hit ? hit.name : chatId };
    }
    const wanted = trimString(args?.chat_name).toLowerCase();
    if (!wanted) {
      // 未指定目标：默认当前对话的群
      if (currentChatId) {
        const hit = chats.find((row) => row.chatId === currentChatId);
        return { chatId: currentChatId, name: hit ? hit.name : currentChatId };
      }
      throw new Error('要发到哪个群？请提供 chat_name（群名）或 chat_id');
    }
    const exact = chats.find((row) => row.name.toLowerCase() === wanted);
    if (exact) return { chatId: exact.chatId, name: exact.name };
    const fuzzy = chats.filter((row) => row.name.toLowerCase().includes(wanted));
    if (fuzzy.length === 1) return { chatId: fuzzy[0].chatId, name: fuzzy[0].name };
    if (!chats.length) throw new Error('读不到群聊列表：机器人可能不在任何群里，先把它拉进目标群');
    const names = (fuzzy.length ? fuzzy : chats).slice(0, 15).map((row) => row.name).join('、');
    throw new Error(fuzzy.length ? '群名匹配到多个，请说得更具体：' + names : '没有找到群「' + args.chat_name + '」，可选：' + names);
  }

  /** 执行 feishu_send_message：把一段文本发到目标群（缺省＝当前会话的群）。 */
  async function executeSendMessage(args, sessionKey) {
    const text = String(args?.text || '').trim();
    if (!text) throw new Error('发送内容不能为空');
    const record = sessionKey ? records.get(sessionKey) : null;
    const current = replyTargetOf(sessionKey, record);
    const { chats, error } = await chatsForTool();
    if (error) throw new Error('群列表读取失败：' + error);
    const target = resolveTargetChat(args, chats, current.chatId);
    const messageId = await channel.sendText(target.chatId, text.slice(0, CONTEXT_MAX_CHARS * 2));
    stats.messagesSent = (stats.messagesSent || 0) + 1;
    return { sent: true, messageId: String(messageId || ''), chatId: target.chatId, chatName: target.name };
  }

  const SEND_MESSAGE_PARAMETERS = {
    chat_name: {
      type: 'string',
      description: '目标群名：用户明确说「发到别的群」时传那个群名；用户只说「发群里」时省略，默认发到当前对话的群。',
    },
    chat_id: {
      type: 'string',
      description: '目标群 chat_id（oc_ 开头）；知道精确 id 时优先用它。省略则按 chat_name / 当前群解析。',
    },
    text: {
      type: 'string',
      required: true,
      description: '要发送的正文（支持纯文本；太长会被截断）。',
    },
  };
  const SEND_MESSAGE_OUTPUT = {
    type: 'object',
    additionalProperties: false,
    properties: {
      sent: { type: 'boolean', required: true },
      messageId: { type: 'string', required: true },
      chatId: { type: 'string', required: true },
      chatName: { type: 'string', required: true },
    },
  };

  function renderSendMessageResult(_args, value) {
    return [{ type: 'text', text: '已发送到群「' + value.chatName + '」（messageId: ' + value.messageId + '）' }];
  }

  /** 动态加载 dsh-tools（宿主安装在 CLI 的 node_modules 里）；拿不到就 null，走手写定义。 */
  let toolsModulePromise = null;
  function loadToolsModule() {
    if (!toolsModulePromise) {
      // 宿主没安装 dsh-tools（旧版本 / 测试环境）时 resolve 失败，静默降级。
      toolsModulePromise = import('@deepseek-ai/dsh-tools').catch(() => null);
    }
    return toolsModulePromise;
  }

  /**
   * 给飞书桥会话注册 feishu_send_file（agent 作用域，只影响本会话）。
   * 宿主没有 tools 服务、或 bridge.sendDeliverables=false 时静默跳过。
   *
   * 必须在 setup await 完：agent 发布前注册，模型第一轮就能看到该工具。
   */
  async function registerSendFileTool(agentCtx, sessionKey) {
    if (config.sendDeliverables === false) return;
    // agentCtx 是 scoped context：直接取未 inject 的服务会抛，两条路各自兜错
    // （与 index.js 的 hostService 同理：tools 不在本插件的 inject 里）。
    const registry = toolRegistryOf(agentCtx);
    if (!registry || typeof registry.register !== 'function') return;
    const description =
      '把已生成的文件发送到当前飞书会话/话题。仅在用户明确要求把文件发到飞书时调用；' +
      '相对路径按会话工作目录解析，绝对路径必须位于会话工作目录内，文件不超过 30MB。' +
      '图片按图片消息发送；.md 开启云文档时先转飞书云文档并回链接（省略 as_doc 时按当前群的配置决定），' +
      '失败自动降级发文件。';
    const execute = (args, exec) => executeSendFile(args, exec, sessionKey);
    let definition = null;
    try {
      const tools = await loadToolsModule();
      if (tools && typeof tools.defineTool === 'function') {
        definition = tools.defineTool({
          name: SEND_FILE_NAME,
          description,
          parameters: SEND_FILE_PARAMETERS,
          output: { schema: SEND_FILE_OUTPUT, render: renderSendFileResult },
          execute,
        });
      }
    } catch (error) {
      logWarn('defineTool 构建 feishu_send_file 失败，改用手写定义：' + errorDetail(error));
      definition = null;
    }
    if (!definition) {
      // 兜底：手写 ToolDefinition（与 defineTool 产物同形）；参数校验交给模型/宿主。
      definition = {
        name: SEND_FILE_NAME,
        description,
        parameters: parameterSchemaOf(SEND_FILE_PARAMETERS),
        output: { schema: valueSchemaOf(SEND_FILE_OUTPUT), render: renderSendFileResult },
        execute,
      };
    }
    try {
      registry.register(definition);
    } catch (error) {
      logWarn('注册 feishu_send_file 失败（本会话无法按需发文件）：' + errorDetail(error));
    }
  }

  /** tools 服务（agent 作用域）：不在 inject 里，两条路各自兜错。 */
  function toolRegistryOf(agentCtx) {
    let registry = null;
    try {
      const direct = agentCtx?.tools;
      if (direct !== undefined && direct !== null) registry = direct;
    } catch {
      registry = null;
    }
    if (!registry) {
      try {
        registry = typeof agentCtx?.get === 'function' ? agentCtx.get('tools') : null;
      } catch {
        registry = null;
      }
    }
    return registry && typeof registry.register === 'function' ? registry : null;
  }

  /**
   * 给飞书桥会话注册 feishu_send_message（agent 作用域）：
   * 用户说「发群里」→ 发当前群；说「发到 XX 群」→ 发指定群。
   */
  async function registerSendMessageTool(agentCtx, sessionKey) {
    const registry = toolRegistryOf(agentCtx);
    if (!registry) return;
    const description =
      '把一段文本发送到飞书群聊。用户要求把内容发群里时调用：不指定目标就发到当前对话的群；' +
      '用户明确说「发到别的群」时用 chat_name（群名）或 chat_id 指定目标。' +
      '不需要向用户确认发到哪个群——默认就是当前群。';
    const execute = (args) => executeSendMessage(args, sessionKey);
    let definition = null;
    try {
      const tools = await loadToolsModule();
      if (tools && typeof tools.defineTool === 'function') {
        definition = tools.defineTool({
          name: SEND_MESSAGE_NAME,
          description,
          parameters: SEND_MESSAGE_PARAMETERS,
          output: { schema: SEND_MESSAGE_OUTPUT, render: renderSendMessageResult },
          execute,
        });
      }
    } catch (error) {
      logWarn('defineTool 构建 feishu_send_message 失败，改用手写定义：' + errorDetail(error));
      definition = null;
    }
    if (!definition) {
      definition = {
        name: SEND_MESSAGE_NAME,
        description,
        parameters: parameterSchemaOf(SEND_MESSAGE_PARAMETERS),
        output: { schema: valueSchemaOf(SEND_MESSAGE_OUTPUT), render: renderSendMessageResult },
        execute,
      };
    }
    try {
      registry.register(definition);
    } catch (error) {
      logWarn('注册 feishu_send_message 失败（本会话无法发群消息）：' + errorDetail(error));
    }
  }

  // ── 一轮对话的渲染状态 ───────────────────────────────────────────
  function makeRound(job) {
    let resolveDone;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const round = {
      key: job.sessionKey,
      chatId: job.chatId,
      replyOpts: job.replyOpts,
      messageId: '',
      sessionId: '',
      agent: null,
      // 用户原始提问（经验沉淀用；注入的群上下文/历史经验不写进 question）。
      question: String(job.text || ''),
      preset: '',
      attempts: [],
      currentAttempt: null,
      currentTool: '',
      stopped: false,
      stopRequested: false,
      error: '',
      finalized: false,
      updateBroken: false,
      lastSent: '',
      timer: null,
      flushChain: null,
      finalTimer: null,
      stopTimer: null,
      timeoutTimer: null,
      placeholder: Promise.resolve(''),
      // CardKit 流式卡片状态
      mode: 'patch', // 'stream' 走 CardKit 打字机；'patch' 走整卡更新
      cardId: '', // 卡片实体 id
      cardTitle: '', // header 标题（bot 名称）
      cardTemplate: 'blue', // header 模板色：生成中 blue / 出错 red / 完成 default
      sequence: 0, // 每张卡片严格递增的序号（content / update / settings 共用）
      streamFailed: false, // 流式调用失败后本卡降级为 patch
      streamClosed: false, // 已关闭流式（幂等）
      done,
      resolveDone,
      startedAt: Date.now(),
    };
    return round;
  }

  function renderRound(round) {
    if (round.error) return ERROR_PREFIX + round.error;
    let body = cleanRenderedText(roundBodyOf(round));
    if (round.stopped) body = body ? body + '\n\n⏹ 已停止' : '⏹ 已停止';
    if (!body) {
      if (config.showToolStatus && round.currentTool) body = '🔧 执行 ' + round.currentTool + '…';
      else if (round.finalized) body = '（本轮没有产出正文）';
    }
    return body || PLACEHOLDER;
  }

  async function sendFinalFallback(round, text) {
    try {
      // 占位消息本身是卡片，更新失败时也补发一张新卡片，保持渲染一致。
      await channel.sendCard(round.chatId, markdownCard(text), round.replyOpts);
    } catch (error) {
      logError('发送最终答复失败：' + errorDetail(error));
    }
  }

  /**
   * 渲染并推送当前文本。同一轮内的更新串成链：final 必须等在飞的那次更新收尾后
   * 再发，否则定稿会被丢掉。final=true 时即使文本没变也强制再发一次。
   *
   * 流式模式（CardKit）下：全量文本 → cardElement.content，平台自动算增量打字机；
   * 某次调用失败 → 标记 streamFailed，同一轮剩余更新回退整卡 patch，
   * patch 再失败才退化为补发新卡片。
   */
  function flush(round, final) {
    const run = async () => {
      const text = renderRound(round);
      if (!round.messageId) {
        if (final) await sendFinalFallback(round, text);
        return;
      }
      if (round.mode === 'stream' && round.cardId && !round.streamFailed) {
        if (!final && text === round.lastSent) return;
        try {
          round.sequence += 1;
          // 与 patch 路径共用同一截断上限（飞书单元素超长会报 element exceeds the limit）。
          await channel.streamCardText(round.cardId, STREAM_ELEMENT_ID, truncateMarkdown(text), round.sequence);
          round.lastSent = text;
          return;
        } catch (error) {
          round.streamFailed = true;
          stats.fallbacks += 1;
          logWarn('流式卡片更新失败，回退整卡 patch：' + errorDetail(error));
          // 继续往下走 patch 路径（同一轮后续更新都用 patch）
        }
      }
      if (round.updateBroken) {
        if (final) await sendFinalFallback(round, text);
        return;
      }
      if (!final && text === round.lastSent) return;
      try {
        await channel.updateCard(round.messageId, markdownCard(text));
        round.lastSent = text;
      } catch (error) {
        round.updateBroken = true;
        stats.fallbacks += 1;
        logError('更新话题卡片失败，回退为发送新卡片：' + errorDetail(error));
        if (final) await sendFinalFallback(round, text);
      }
    };
    round.flushChain = (round.flushChain || Promise.resolve()).then(run, run);
    return round.flushChain;
  }

  /**
   * 结束流式卡片（必须做，否则卡片实体白白占用到平台 10 分钟自动关闭）。
   *
   * 顺序严格：所有 content / update 的 sequence 都已发出并等待完成后，
   * 才用更大的序号发 settings(streaming_mode:false)。header 模板色按状态
   * 收尾（出错 red / 完成 default），换色用 card.update 全量刷新，正文带上最新文本。
   * 任何一步失败只记 warn：正文已经可见，平台也会兜底关闭。
   */
  async function closeStream(round) {
    if (round.mode !== 'stream' || !round.cardId || round.streamClosed) return;
    round.streamClosed = true;
    const text = renderRound(round);
    const template = round.error ? 'red' : 'default';
    // 老版本通道可能没有 updateStreamCard：换色只是锦上添花，缺了直接跳过。
    if (
      !round.streamFailed &&
      template !== round.cardTemplate &&
      typeof channel.updateStreamCard === 'function'
    ) {
      try {
        round.sequence += 1;
        await channel.updateStreamCard(
          round.cardId,
          streamCard(text, { title: round.cardTitle, template }),
          round.sequence,
        );
        round.cardTemplate = template;
      } catch (error) {
        logWarn('流式卡片换 header 颜色失败：' + errorDetail(error));
      }
    }
    if (typeof channel.closeStreamCard !== 'function') return;
    try {
      round.sequence += 1;
      // summary 用于消息列表预览，避免一直显示「正在生成…」。
      await channel.closeStreamCard(round.cardId, round.sequence, text.replace(/\s+/g, ' ').slice(0, 50));
    } catch (error) {
      logWarn('结束流式卡片失败（平台会 10 分钟后自动关闭）：' + errorDetail(error));
    }
  }

  function scheduleUpdate(round) {
    if (round.finalized || round.updateBroken || !round.messageId || round.timer) return;
    // 打字机模式可以更频繁，但别超 10 次/秒/卡；patch 模式沿用 800ms。
    const delay = round.mode === 'stream' && !round.streamFailed ? STREAM_THROTTLE_MS : THROTTLE_MS;
    round.timer = unref(
      setTimeout(() => {
        round.timer = null;
        if (!round.finalized) void flush(round, false);
      }, delay),
    );
  }

  async function finalize(round, patch = {}) {
    if (round.finalized) return;
    if (patch.error) round.error = patch.error;
    if (patch.stopped) round.stopped = true;
    round.finalized = true;
    for (const key of ['timer', 'finalTimer', 'stopTimer', 'timeoutTimer']) {
      if (round[key]) {
        clearTimeout(round[key]);
        round[key] = null;
      }
    }
    // /stop 可能在占位卡片还在建的时候就到：先等占位落定，避免定稿时没有 messageId
    // 而补发第二张卡片（占位 Promise 自带 catch，永远会落定）。
    try {
      await round.placeholder;
    } catch {
      /* 建占位失败已在 placeholder 内兜过，这里只防御 */
    }
    round.experienceBody = roundBodyOf(round);
    // 最后一次全量 content（force）承诺完成后才关流式，保证 sequence 顺序。
    await flush(round, true);
    await closeStream(round);
    // 经验沉淀：定稿后交回工作台写入经验库（异步、失败静默，绝不阻断本轮）。
    try {
      recordExperience(round, round.question || '');
    } catch (error) {
      logWarn('经验沉淀失败（忽略）：' + errorDetail(error));
    }
    round.resolveDone();
  }

  function cancelFinalize(round) {
    if (round.finalTimer) {
      clearTimeout(round.finalTimer);
      round.finalTimer = null;
    }
  }

  function scheduleFinalize(round) {
    cancelFinalize(round);
    round.finalTimer = unref(
      setTimeout(() => {
        round.finalTimer = null;
        void finalize(round);
      }, FINAL_SETTLE_MS),
    );
  }

  function activeRoundFor(sessionId) {
    return activeRounds.get(String(sessionId)) || null;
  }

  function roundForKey(sessionKey) {
    for (const round of activeRounds.values()) if (round.key === sessionKey) return round;
    return null;
  }

  // ── 事件订阅（严格按 sessionId 过滤）─────────────────────────────
  listen(
    'session/event',
    (session, event) => {
      if (!session || !event) return;
      const round = activeRoundFor(session.id);
      if (!round) return;
      switch (event.type) {
        case 'turn/start':
          cancelFinalize(round);
          return;
        case 'assistant/message':
          applyDurableMessage(round, event);
          return;
        case 'tool/call':
          round.currentTool = String(event.data?.name || '');
          scheduleUpdate(round);
          return;
        case 'tool/result':
          round.currentTool = '';
          scheduleUpdate(round);
          return;
        case 'turn/end':
          onTurnEnd(round, event);
          return;
        default:
      }
    },
    { global: true },
  );

  listen(
    'agent/assistant-stream',
    (payload) => {
      if (!config.streamDeltas) return;
      const frame = payload?.frame;
      const sessionId = payload?.agent?.session?.id;
      if (!frame || !sessionId) return;
      const round = activeRoundFor(sessionId);
      if (!round) return;
      if (frame.type === 'start') {
        // 同一 turn/step 的旧 attempt（模型重试）不再展示，避免重复文本。
        for (const attempt of round.attempts) {
          if (!attempt.settled && attempt.turn === frame.turn && attempt.step === frame.step) attempt.drop = true;
        }
        round.currentAttempt = {
          attemptId: frame.attemptId,
          turn: frame.turn,
          step: frame.step,
          text: '',
          settled: false,
          drop: false,
        };
        round.attempts.push(round.currentAttempt);
        cancelFinalize(round);
        return;
      }
      if (frame.type === 'chunk') {
        const chunk = frame.chunk;
        if (!chunk || chunk.type !== 'text-delta' || typeof chunk.text !== 'string' || !chunk.text) return;
        let attempt = round.currentAttempt;
        if (!attempt || attempt.attemptId !== frame.attemptId) {
          attempt = { attemptId: frame.attemptId, turn: 0, step: 0, text: '', settled: false, drop: false };
          round.currentAttempt = attempt;
          round.attempts.push(attempt);
        }
        attempt.text += chunk.text;
        cancelFinalize(round);
        scheduleUpdate(round);
        return;
      }
      // end：durable assistant/message 先到，这里只做标记
      if (frame.type === 'end') {
        const attempt = round.currentAttempt;
        if (attempt && attempt.attemptId === frame.attemptId) attempt.settled = true;
      }
    },
    { global: true },
  );

  /** 用 durable assistant/message 校正/补齐该 step 的文本（流式缺失时也能出答案）。 */
  function applyDurableMessage(round, event) {
    const data = event.data || {};
    const text = textOf(data.message?.content ?? data.content);
    const turn = data.turn;
    const step = data.step;
    const candidates = round.attempts.filter((item) => !item.settled && item.turn === turn && item.step === step);
    const showing = candidates.filter((item) => !item.drop);
    // 模型重试时同 step 可能有多条 attempt：durable 消息属于最后那条（被丢弃的不再展示）。
    let attempt = showing.length ? showing[showing.length - 1] : candidates[candidates.length - 1];
    if (attempt) {
      attempt.settled = true;
      if (text) attempt.text = text;
      else if (!attempt.text) attempt.drop = true;
    } else if (text) {
      attempt = { attemptId: '', turn, step, text, settled: true, drop: false };
      round.attempts.push(attempt);
    }
    cancelFinalize(round);
    scheduleUpdate(round);
  }

  function onTurnEnd(round, event) {
    const reason = event.data?.reason || {};
    if (reason.kind === 'error') {
      round.error = errorDetail(reason.error);
      stats.errors += 1;
    } else if (reason.kind === 'aborted') {
      const cause = reason.reason;
      if ((cause && cause.kind === 'user') || round.stopRequested) round.stopped = true;
      else round.error = '本轮已中止';
    }
    scheduleFinalize(round);
  }

  // ── 权限请求 → 飞书卡片（尽力而为）───────────────────────────────
  listen(
    'approval/request',
    (request, next) => {
      try {
        const sessionId = String(request?.agent?.session?.id || '');
        const round = activeRoundFor(sessionId);
        if (!config.approval || !round) return next();
        return askApproval(request, round);
      } catch (error) {
        logError('处理权限请求失败：' + errorDetail(error));
        return next();
      }
    },
    { global: true },
  );

  async function askApproval(request, round) {
    const requestId = 'fr_' + crypto.randomBytes(8).toString('hex');
    let cleanup = () => {};
    const decision = new Promise((resolve) => {
      const pending = {
        sessionKey: round.key,
        chatId: round.chatId,
        replyTo: round,
        request, // 点击后重绘卡片用
        cardMessageId: '',
        cardId: '',
        resolve,
        cleanup: () => {},
      };
      const onAbort = () => {
        if (!pendingApprovals.has(requestId)) return;
        pendingApprovals.delete(requestId);
        cleanup();
        // 已中止：卡片改成「已取消」，别留一张还能点的旧卡片。
        void updateCardSafe(
          pending.cardMessageId,
          approvalCard(request, requestId, round.key, 'cancelled'),
          pending.cardId,
        );
        resolve('cancelled');
      };
      cleanup = () => {
        try {
          request?.signal?.removeEventListener?.('abort', onAbort);
        } catch {
          /* ignore */
        }
      };
      pending.cleanup = cleanup;
      if (request?.signal?.aborted) {
        resolve('cancelled');
        return;
      }
      try {
        request?.signal?.addEventListener?.('abort', onAbort, { once: true });
      } catch {
        /* ignore */
      }
      pendingApprovals.set(requestId, pending);
    });
    if (request?.signal?.aborted) return decision; // 已中止：不发卡片，直接以 cancelled 收场
    try {
      const messageId = await channel.sendCard(
        round.chatId,
        approvalCard(request, requestId, round.key),
        round.replyOpts,
      );
      if (messageId) {
        const pending = pendingApprovals.get(requestId);
        if (pending) pending.cardMessageId = messageId;
      }
    } catch (error) {
      logError('发送权限卡片失败：' + errorDetail(error));
      const pending = pendingApprovals.get(requestId);
      if (pending) {
        pendingApprovals.delete(requestId);
        pending.cleanup();
        pending.resolve('unavailable');
      }
    }
    return decision;
  }

  /**
   * 卡片更新（交互卡片通用）：优先 updateCardRobust（patch → cardkit 降级），
   * 没有该方法时退回 updateCard。失败只记 warn，绝不抛——卡片没反应不影响主流程。
   * 同一 messageId 的更新串成链，保证「处理中 → 已完成」的先后次序（cardkit 要求）。
   * 返回 Promise<boolean>（是否成功），供调用方决定后续动作。
   */
  const cardUpdateChains = new Map(); // messageId → 在途更新链

  function updateCardSafe(messageId, card, cardId = '') {
    if (!messageId || !card) return Promise.resolve(false);
    const key = String(messageId);
    const run = () =>
      (typeof channel.updateCardRobust === 'function'
        ? channel.updateCardRobust(key, card, { cardId, sequence: nextCardSequence(key) })
        : channel.updateCard(key, card)
      )
        .then(() => true)
        .catch((error) => {
          logWarn('更新交互卡片失败（忽略，不影响主流程）：' + errorDetail(error));
          return false;
        });
    const previous = cardUpdateChains.get(key) || Promise.resolve(false);
    const next = previous.then(run, run);
    cardUpdateChains.set(key, next);
    // 链尾自清理：避免长会话里累积。
    void next.then(() => {
      if (cardUpdateChains.get(key) === next) cardUpdateChains.delete(key);
    });
    return next;
  }

  function handleCardAction(action) {
    try {
      const value = action?.value || {};
      if (value.action === 'feishu-answer') {
        handleAnswerAction(action, value);
        return;
      }
      if (value.action !== 'feishu-approval') return;
      const requestId = String(value.requestId || '');
      const pending = pendingApprovals.get(requestId);
      if (!pending) return;
      if (action.chatId && pending.chatId && action.chatId !== pending.chatId) return;
      pendingApprovals.delete(requestId);
      pending.cleanup();
      const outcome = value.decision === 'allow' ? 'allowed-once' : 'rejected';
      const state = outcome === 'allowed-once' ? 'allowed' : 'rejected';
      // 先立刻把卡片换成结论（按钮置灰），再回传结果：点击必须有反馈。
      void updateCardSafe(
        pending.cardMessageId || String(action.messageId || ''),
        approvalCard(pending.request, requestId, pending.sessionKey, state),
        pending.cardId,
      );
      pending.resolve(outcome);
      const round = pending.replyTo;
      const label = outcome === 'allowed-once' ? '✅ 已允许一次' : '❌ 已拒绝';
      if (round && !round.finalized) {
        try {
          void channel
            .sendText(round.chatId, label, round.replyOpts)
            .catch((error) => logError('回执权限决定失败：' + errorDetail(error)));
        } catch (error) {
          logError('回执权限决定失败：' + errorDetail(error));
        }
      }
    } catch (error) {
      logError('处理卡片回调失败：' + errorDetail(error));
    }
  }

  // ── ask_user_question → 话题卡片 / 文本回答 ──────────────────────

  /** 每题兜底答案：空 selected + custom 说明，保证 answers 每题都有条目。 */
  function fallbackAnswerItem(question, reason) {
    return { id: String(question?.id || ''), selected: [], custom: reason || QUESTION_FALLBACK };
  }

  /** 给一题找选项：序号（1 起）或 label 精确/包含匹配。 */
  function matchOption(question, token) {
    const options = Array.isArray(question?.options) ? question.options : [];
    const text = String(token || '').trim();
    if (!text) return null;
    const index = Number(text);
    if (Number.isInteger(index) && index >= 1 && index <= options.length) {
      const label = String(options[index - 1]?.label || '').trim();
      return label ? { label } : null;
    }
    const exact = options.find((option) => String(option?.label || '').trim() === text);
    if (exact) return { label: String(exact.label).trim() };
    const partial = options.filter((option) => {
      const label = String(option?.label || '').trim();
      return label && (label.includes(text) || text.includes(label));
    });
    if (partial.length === 1) return { label: String(partial[0].label).trim() };
    return null;
  }

  /**
   * 解析同话题文本回答：
   * - 单题：序号 / 选项文字 → selected；都不是 → custom 原文。
   * - 多题：按「1=选项A；2=自定义文本」分段（也认换行、全角分号）；
   *   解析不到的题给兜底 custom，绝不抛。
   */
  function parseTextAnswers(questions, raw) {
    const text = String(raw || '').trim();
    const list = Array.isArray(questions) ? questions : [];
    if (!list.length) return [];
    if (list.length === 1) {
      const picked = matchOption(list[0], text);
      return [
        picked
          ? { id: String(list[0].id || ''), selected: [picked.label] }
          : { id: String(list[0].id || ''), selected: [], custom: text || QUESTION_FALLBACK },
      ];
    }
    const segments = text.split(/[；;\n]+/).map((part) => part.trim()).filter(Boolean);
    const byIndex = new Map();
    for (const segment of segments) {
      const match = segment.match(/^(\d+)\s*[=:：]\s*([\s\S]+)$/);
      if (!match) continue;
      const index = Number(match[1]);
      if (index >= 1 && index <= list.length) byIndex.set(index, match[2].trim());
    }
    // 完全没写编号：把整段话当第一题的 custom，其余兜底。
    if (!byIndex.size) {
      return list.map((question, index) =>
        index === 0
          ? { id: String(question?.id || ''), selected: [], custom: text || QUESTION_FALLBACK }
          : fallbackAnswerItem(question),
      );
    }
    return list.map((question, index) => {
      const value = byIndex.get(index + 1);
      if (!value) return fallbackAnswerItem(question);
      const picked = matchOption(question, value);
      if (picked) return { id: String(question?.id || ''), selected: [picked.label] };
      return { id: String(question?.id || ''), selected: [], custom: value };
    });
  }

  /** 发到话题并把 requestId 挂进 pendingQuestions；失败返回 ''（调用方走兜底）。 */
  async function sendQuestionsCard(request, requestId, pending) {
    // 发到该会话当前 round 的话题；round 已收尾时退回直接发到群里。
    const round = roundForKey(pending.sessionKey);
    const replyOpts = round?.replyOpts || {};
    pending.replyOpts = replyOpts;
    pending.card = questionsCard(request, requestId, pending.progress);
    let messageId = '';
    try {
      if (typeof channel.sendCard === 'function') {
        messageId = await channel.sendCard(pending.chatId, pending.card, replyOpts);
      }
    } catch (error) {
      logError('发送问答卡片失败：' + errorDetail(error));
      return '';
    }
    pending.messageId = String(messageId || '');
    return pending.messageId;
  }

  /**
   * 在话题里等用户回答：卡片按钮 / 同话题文本 / signal abort / 8 分钟超时。
   * 返回 {answers}（每题都有条目）；无法投递或已取消返回 null，交回下一个 answerer。
   */
  async function askQuestions(request, sessionKey) {
    const questions = Array.isArray(request?.questions) ? request.questions : [];
    if (!questions.length) return null;
    if (!sessionKey) return null;
    const round = roundForKey(sessionKey);
    // 找不到 round 时仍可投递（用记录里的 chatId），但话题位置未知。
    const chatId = round?.chatId || chatIdOfSessionKey(sessionKey);
    if (!chatId) return null; // 没有可投递的话题：交回 DSH 界面
    const requestId = 'fq_' + crypto.randomBytes(8).toString('hex');
    const answer = new Promise((resolve) => {
      const pending = {
        sessionKey,
        chatId,
        request, // 原始 request：更新卡片时重绘用
        messageId: '',
        card: null,
        replyOpts: {},
        progress: {}, // questionId → { answered, selected, custom }
        questions,
        resolve,
        timer: null,
        cleanup: () => {},
        settle: () => {},
      };
      const settle = (finalAnswers) => {
        if (!pendingQuestions.has(requestId)) return;
        pendingQuestions.delete(requestId);
        if (questionBySession.get(sessionKey) === requestId) questionBySession.delete(sessionKey);
        pending.cleanup();
        const target = pending.messageId;
        // 无论成功/超时/取消：先把卡片定稿成「已完成」（按钮收掉），再返回。
        // 用 updateCardRobust：交互卡片 patch 常不生效，降级走 cardkit.card.update。
        if (target) {
          const done = questionsCard(pending.request, requestId, doneProgress(pending), { finished: true });
          void updateCardSafe(target, done, '');
        }
        resolve({ answers: finalAnswers });
      };
      const onAbort = () => settle(fallbackAnswers(questions));
      pending.cleanup = () => {
        if (pending.timer) {
          clearTimeout(pending.timer);
          pending.timer = null;
        }
        try {
          request?.signal?.removeEventListener?.('abort', onAbort);
        } catch {
          /* ignore */
        }
      };
      pending.settle = settle;
      if (request?.signal?.aborted) {
        // 已中止：不发卡片，直接兜底（handler 会把 null/答案交回；这里给出答案让 agent 继续）。
        pending.cleanup();
        resolve({ answers: fallbackAnswers(questions) });
        return;
      }
      try {
        request?.signal?.addEventListener?.('abort', onAbort, { once: true });
      } catch {
        /* ignore */
      }
      pending.timer = unref(
        setTimeout(() => {
          pending.timer = null;
          settle(fallbackAnswers(questions));
        }, questionTimeout),
      );
      pendingQuestions.set(requestId, pending);
      questionBySession.set(sessionKey, requestId);
    });
    // 卡片还没发就已被 abort / 超时：直接返回（不要再往群里补一张）。
    const pending = pendingQuestions.get(requestId);
    if (!pending) return answer;
    const messageId = await sendQuestionsCard(request, requestId, pending);
    if (!messageId && pendingQuestions.has(requestId)) {
      // 发不出去（通道断开等）：立即以兜底结束，让 agent 继续跑而不是卡住。
      pending.settle(fallbackAnswers(questions));
    }
    return answer;
  }

  /** 每题都有一份兜底答案：空 selected + custom 说明。 */
  function fallbackAnswers(questions) {
    return (Array.isArray(questions) ? questions : []).map((question) => fallbackAnswerItem(question));
  }

  /** 定稿后的进度：未答的题标成「按假设继续」，显式跳过的显示已跳过，按钮全部收掉。 */
  function doneProgress(pending) {
    const out = {};
    for (const question of pending.questions) {
      const id = String(question.id || '');
      const touched = Object.prototype.hasOwnProperty.call(pending.progress, id);
      const state = pending.progress[id] || {};
      out[id] = {
        answered: true,
        selected: Array.isArray(state.selected) ? state.selected : [],
        // 没碰过的题（超时/取消）给出兜底说明；显式跳过的保持空（显示「已跳过」）。
        custom: touched ? state.custom || '' : QUESTION_FALLBACK,
      };
    }
    return out;
  }

  /** 把进度里的选择转成 answers 条目；显式跳过 = 空 selected 且不带 custom。 */
  function answerItemOf(question, state) {
    const item = { id: String(question?.id || ''), selected: Array.isArray(state?.selected) ? state.selected : [] };
    if (state && typeof state.custom === 'string' && state.custom) item.custom = state.custom;
    return item;
  }

  /** sessionKey 对应的群/聊天 id（记录里没有时按 key 形态猜：私聊 key 就是 chatId）。 */
  function chatIdOfSessionKey(sessionKey) {
    const record = records.get(sessionKey);
    if (record?.chatId) return String(record.chatId);
    // 群话题 key 形如 oc_xxx|om_xxx；私聊就是 oc_xxx 本身。
    const key = String(sessionKey || '');
    if (key.startsWith('oc_') && !key.includes('|')) return key;
    return '';
  }

  /**
   * 卡片按钮回答：单题点一下即定稿；多选逐项累积后按「完成此题」定稿。
   * 多题时各题独立记录，全部题都有结论才 settle。
   */
  function handleAnswerAction(action, value) {
    const requestId = String(value.requestId || '');
    const pending = pendingQuestions.get(requestId);
    if (!pending) return;
    if (action.chatId && pending.chatId && action.chatId !== pending.chatId) return;
    const questionId = String(value.questionId || '');
    const label = String(value.label || '').trim();
    const skip = value.skip === true;
    if (!questionId) {
      if (!skip) return;
      // 「按默认继续」：已答题保留答案，未答题按兜底 custom 收尾。
      const answers = pending.questions.map((question) => {
        const state = pending.progress[String(question.id || '')];
        return state?.answered ? answerItemOf(question, state) : fallbackAnswerItem(question);
      });
      pending.settle(answers);
      return;
    }
    const question = pending.questions.find((row) => String(row?.id || '') === questionId);
    if (!question) return;
    const state = pending.progress[questionId] || { answered: false, selected: [], custom: '' };
    if (state.answered) return; // 已定稿的题不再改
    if (skip) {
      pending.progress[questionId] = { answered: true, selected: [], custom: '' };
    } else if (question.multiSelect && !value.done) {
      // 多选：点标签先累积（再点一次取消），卡片刷新显示已选。
      const selected = new Set(state.selected || []);
      if (selected.has(label)) selected.delete(label);
      else selected.add(label);
      pending.progress[questionId] = { answered: false, selected: [...selected], custom: state.custom || '' };
      void refreshQuestionsCard(pending, requestId);
      return;
    } else if (value.done) {
      // 多选「完成此题」：用已累积的选择定稿；一个都没选就按跳过处理。
      pending.progress[questionId] = {
        answered: true,
        selected: Array.isArray(state.selected) ? state.selected : [],
        custom: '',
      };
    } else if (label) {
      const selected = question.multiSelect ? [...(state.selected || []), label] : [label];
      // 先立刻刷成「⏳ 已选择：xxx（处理中…）」再定稿：点击必须有视觉反馈。
      pending.progress[questionId] = { processing: true, selected, label, custom: '' };
      void refreshQuestionsCard(pending, requestId);
      pending.progress[questionId] = { answered: true, selected, custom: '' };
      // 继续往下：若所有题都答完，settle 会串在本次刷新之后把卡片定稿成「已完成」。
    } else {
      return;
    }
    if (!pending.questions.every((row) => pending.progress[String(row?.id || '')]?.answered)) {
      // 还有题没答：刷新卡片（已答的题按钮收掉），等后续点击。
      void refreshQuestionsCard(pending, requestId);
      return;
    }
    const answers = pending.questions.map((row) =>
      answerItemOf(row, pending.progress[String(row.id || '')] || {}),
    );
    pending.settle(answers);
  }

  /**
   * 重绘问答卡片（逐题进度变化）；失败只记 warn，用户仍可继续点。
   * 走 updateCardSafe → updateCardRobust：交互卡片 patch 常不生效，
   * 失败自动降级 cardkit.card.update（idConvert + card.update）。
   * 返回 Promise<boolean>，settle 串在它后面保证「已完成」是最后一张卡片状态。
   */
  function refreshQuestionsCard(pending, requestId) {
    if (!pending.messageId) return Promise.resolve(false);
    const card = questionsCard(pending.request, requestId, pending.progress);
    pending.card = card;
    return updateCardSafe(pending.messageId, card, '');
  }

  /** 同话题文本当作回答（在 handleMessage 里先于「新 prompt」判断）。命中返回 true。 */
  function tryAnswerByText(message, sessionKey, text) {
    const requestId = questionBySession.get(sessionKey);
    if (!requestId) return false;
    const pending = pendingQuestions.get(requestId);
    if (!pending) {
      questionBySession.delete(sessionKey);
      return false;
    }
    const trimmed = String(text || '').trim();
    if (!trimmed || trimmed.startsWith('/')) return false; // 命令照常执行
    // 多题时「1=…；2=…」之外的闲聊不应被当成答案（例如用户先问了句别的）：
    // 单题总是当答案；多题只在带编号段时当答案，否则放行成普通消息。
    if (pending.questions.length > 1 && !/\d+\s*[=:：]/.test(trimmed)) return false;
    const answers = parseTextAnswers(pending.questions, trimmed);
    pending.settle(answers);
    // 在话题里回执一句，让用户知道文本已被当成答案。
    try {
      void channel.sendText(pending.chatId, '✅ 已记录回答', pending.replyOpts || {}).catch(() => {});
    } catch {
      /* ignore */
    }
    return true;
  }

  // ── 消息入口 ─────────────────────────────────────────────────────
  function senderIsBot(message) {
    return String(message?.sender?.sender_type || '') === 'app';
  }

  async function botName() {
    if (botNameCache !== null) return botNameCache;
    botNameCache = '';
    try {
      const client = typeof channel.getClient === 'function' ? channel.getClient() : null;
      if (client && typeof client.request === 'function') {
        const result = await client.request({ url: '/open-apis/bot/v3/info', method: 'GET' });
        botNameCache = String(result?.bot?.app_name || result?.data?.bot?.app_name || '');
      }
    } catch {
      botNameCache = '';
    }
    return botNameCache;
  }

  async function isBotMentioned(message) {
    const mentions = Array.isArray(message.mentions) ? message.mentions : [];
    let botOpenId = '';
    try {
      botOpenId = String(channel.getBotOpenId?.() || '');
    } catch {
      botOpenId = '';
    }
    if (botOpenId) {
      for (const mention of mentions) {
        const id = mention?.id && typeof mention.id === 'object' ? mention.id : {};
        if (String(id.open_id || '') === botOpenId || String(id.user_id || '') === botOpenId) return true;
      }
    }
    const name = await botName();
    if (name && String(message.text || '').includes('@' + name)) return true;
    return false;
  }

  function replyOptions(message) {
    if (message.chatType === 'group') return { replyToMessageId: message.messageId, thread: true };
    return {};
  }

  async function reply(message, text) {
    try {
      await channel.sendText(message.chatId, text, replyOptions(message));
    } catch (error) {
      logError('回复失败：' + errorDetail(error));
    }
  }

  async function handleCommand(message, sessionKey, command) {
    if (command === '/new') {
      await handleNew(message, sessionKey);
      return true;
    }
    if (command === '/stop') {
      await handleStop(message, sessionKey);
      return true;
    }
    return false;
  }

  /** 丢弃该 sessionKey 还没开跑的排队消息（/stop、/new 时用）。 */
  function dropQueued(sessionKey) {
    const queue = queues.get(sessionKey);
    if (!queue || !queue.jobs.length) return;
    const dropped = queue.jobs.splice(0);
    queues.delete(sessionKey);
    for (const job of dropped) {
      const round = job.round;
      if (!round || round.finalized) continue;
      void finalize(round, { stopped: true });
    }
  }

  async function handleNew(message, sessionKey) {
    const record = records.get(sessionKey);
    const round = roundForKey(sessionKey);
    if (record?.sessionId) retired.add(String(record.sessionId));
    if (round?.sessionId) retired.add(String(round.sessionId));
    records.delete(sessionKey);
    persist();
    dropQueued(sessionKey);
    if (round) {
      round.stopRequested = true;
      if (round.agent && typeof round.agent.cancel === 'function') {
        try {
          round.agent.cancel({ kind: 'user' });
        } catch {
          /* ignore */
        }
      }
      scheduleFinalize(round);
    }
    const handle = record?.handle;
    if (handle && typeof handle.dispose === 'function') {
      const dispose = () => {
        Promise.resolve()
          .then(() => handle.dispose())
          .catch((error) => logError('释放旧会话失败：' + errorDetail(error)));
      };
      if (round) round.done.then(dispose).catch(() => {});
      else dispose();
    }
    await reply(message, round ? '已开启新会话（当前回答已停止）。' : '已开启新会话。');
  }

  async function handleStop(message, sessionKey) {
    const round = roundForKey(sessionKey);
    const queued = Boolean(queues.get(sessionKey)?.jobs.length);
    const record = records.get(sessionKey);
    const agent = round?.agent || record?.agent;
    dropQueued(sessionKey);
    if (round) {
      round.stopRequested = true;
      if (agent && typeof agent.cancel === 'function') {
        try {
          agent.cancel({ kind: 'user' });
        } catch (error) {
          logError('取消本轮失败：' + errorDetail(error));
        }
      }
      // 兜底：某些状态下 cancel 不会产生 turn/end，稍后强制定稿。
      if (!round.stopTimer) {
        round.stopTimer = unref(
          setTimeout(() => {
            round.stopTimer = null;
            if (!round.finalized) void finalize(round, { stopped: true });
          }, STOP_SETTLE_MS),
        );
      }
    } else if (agent && typeof agent.cancel === 'function') {
      try {
        agent.cancel({ kind: 'user' });
      } catch {
        /* ignore */
      }
    }
    await reply(message, round || queued ? '已停止当前回答。' : '当前没有进行中的回答。');
  }

  function enqueue(job) {
    let queue = queues.get(job.sessionKey);
    if (!queue) {
      queue = { jobs: [], running: false };
      queues.set(job.sessionKey, queue);
    }
    queue.jobs.push(job);
    if (!queue.running) {
      queue.running = true;
      void pump(job.sessionKey, queue);
    }
  }

  async function pump(sessionKey, queue) {
    while (queue.jobs.length && !disposed) {
      const job = queue.jobs.shift();
      try {
        await runJob(job);
      } catch (error) {
        logError('处理消息失败：' + errorDetail(error));
      }
    }
    queue.running = false;
    if (!queue.jobs.length) queues.delete(sessionKey);
  }

  /**
   * 本群显式配置的经验模块（bridge.chats[key].experienceModule）。
   * 话题 config 优先于群 config：与 preset/cwd 的 scoping 一致；空串表示未配。
   */
  function experienceModuleOf({ chatId, sessionKey }) {
    const bySession = config.chats?.[sessionKey] || {};
    const byChat = config.chats?.[chatId] || {};
    return trimString(bySession.experienceModule) || trimString(byChat.experienceModule) || '';
  }

  /**
   * 召回历史经验并格式化成注入块：resolver 是同步函数（工作台侧 search/related），
   * 用 Promise.resolve 包一层，500ms 超时 + 任何异常都返回空串（不注入、不阻断）。
   * 只在 @bot 对话的新一轮（runJob）调用，配置 bridge.experience=false 时直接跳过。
   *
   * resolver 契约：{ text, chatId, chatName, module, limit } —— chatId/chatName 供工作台把群
   * 映射到业务模块；module 是本群显式覆盖（优先级最高），未配则空串交工作台自己解析。
   */
  async function resolveExperienceBlock(text, job) {
    if (!experienceResolver || config.experience === false) return '';
    const probe = String(text || '').trim();
    if (!probe) return '';
    const chatId = String(job?.chatId || '');
    let timer = null;
    try {
      const timeout = new Promise((resolve) => {
        timer = unref(setTimeout(() => resolve(null), EXPERIENCE_TIMEOUT_MS));
      });
      const rows = await Promise.race([
        Promise.resolve().then(() =>
          experienceResolver({
            text: probe,
            chatId,
            chatName: chatNameOf(chatId),
            module: experienceModuleOf({ chatId, sessionKey: job?.sessionKey }),
            limit: EXPERIENCE_LIMIT,
          }),
        ),
        timeout,
      ]);
      return formatExperienceBlock(rows);
    } catch (error) {
      logWarn('经验召回失败（忽略）：' + errorDetail(error));
      return '';
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 群名：飞书消息事件本身不带群名，能从宿主通道的群列表缓存里补就补，拿不到回空串。 */
  function chatNameOf(chatId) {
    if (!chatId) return '';
    const cached = chatNames.get(chatId);
    if (cached) return cached;
    // 通道没缓存群名时尝试同步读一次（listChats 是异步的，这里不能等；失败就空串）。
    try {
      const known = typeof channel.chatNameOf === 'function' ? channel.chatNameOf(chatId) : '';
      const text = trimString(known);
      if (text) chatNames.set(chatId, text);
      return text;
    } catch {
      return '';
    }
  }

  /**
   * 一轮定稿后沉淀经验：answer 去空白后 ≥ EXPERIENCE_RECORD_MIN_CHARS 才回调 recorder。
   * 异步（recorder 允许返回 Promise）、任何异常/拒绝都静默；同一 round 只记一次。
   * 配置 bridge.experienceRecord=false 或 recorder 未注入时直接跳过。
   */
  function recordExperience(round, question) {
    if (!experienceRecorder) return;
    if (config.experienceRecord === false) return;
    if (round.experienceRecorded) return; // 同轮只记一次（turn/end 可能重复到达）
    if (round.error || round.stopped) return; // 出错/被停止的一轮不是「经验」
    const body = round.experienceBody || '';
    const answer = cleanRenderedText(String(body)).trim();
    if (!answer || answer.length < EXPERIENCE_RECORD_MIN_CHARS) return;
    if (!round.sessionId) return;
    round.experienceRecorded = true;
    const chatId = String(round.chatId || '');
    const payload = {
      chatId,
      chatName: chatNameOf(chatId),
      sessionKey: String(round.key || ''),
      sessionId: String(round.sessionId || ''),
      question: String(question || '').trim(),
      answer,
      module: experienceModuleOf({ chatId, sessionKey: round.key }),
      preset: String(round.preset || ''),
    };
    try {
      const result = experienceRecorder(payload);
      if (result && typeof result.then === 'function') result.catch(() => {});
    } catch (error) {
      logWarn('经验沉淀失败（忽略）：' + errorDetail(error));
    }
  }

  /** 本轮最终正文（不含错误/占位提示），供沉淀判断用。 */
  function roundBodyOf(round) {
    const parts = [];
    for (const attempt of round.attempts) {
      if (attempt.drop) continue;
      const text = String(attempt.text || '').trim();
      if (text) parts.push(text);
    }
    return parts.join('\n\n');
  }

  async function runJob(job) {
    const round = job.round;
    stats.rounds += 1;
    let record;
    try {
      record = await ensureSession(job.sessionKey, job);
    } catch (error) {
      stats.errors += 1;
      logError('创建/恢复会话失败：' + errorDetail(error));
      await round.placeholder;
      await finalize(round, { error: '无法创建 DSH 会话：' + errorDetail(error) });
      return;
    }
    round.sessionId = String(record.sessionId);
    round.agent = record.agent;
    round.preset = String(record.preset || '');
    activeRounds.set(round.sessionId, round);
    await round.placeholder;
    if (disposed || round.stopRequested) {
      // 建会话期间用户已经 /stop（或在 /new 里被丢弃）：不要再投递。
      await finalize(round, { stopped: true });
      activeRounds.delete(round.sessionId);
      return;
    }
    round.timeoutTimer = unref(
      setTimeout(() => {
        round.timeoutTimer = null;
        if (!round.finalized) {
          try {
            round.agent?.cancel?.({ kind: 'user' });
          } catch {
            /* ignore */
          }
          void finalize(round, { error: '超时（10 分钟没有跑完）' });
        }
      }, ROUND_TIMEOUT_MS),
    );
    const requestId = 'feishu_' + crypto.randomBytes(8).toString('hex');
    // 群聊上下文：默认不带；只有消息里显式要求（force）时才拉取并注入。
    // 失败静默，不影响本轮；文本拼在正文前（先上下文、后提问）。
    if (job.context && job.context.force) {
      try {
        const contextText = await loadGroupContext(job.message || {});
        if (contextText) job.text = job.text ? contextText + '\n\n' + job.text : contextText;
      } catch (error) {
        logWarn('注入群聊上下文失败（忽略）：' + errorDetail(error));
      }
    }
    // 历史经验召回：只在 @bot 对话本轮注入一次，插在提问前（群上下文之后、附件之前）。
    // resolver 未注入 / 配置关闭 / 超时 / 抛错一律不注入，不影响本轮。
    try {
      const block = await resolveExperienceBlock(job.text, job);
      if (block) job.text = job.text ? block + '\n\n' + job.text : block;
    } catch (error) {
      logWarn('注入历史经验失败（忽略）：' + errorDetail(error));
    }
    // 附件（图片/文件，含被引用消息里的）下载并写入宿主附件服务；失败降级为文本提示。
    let content;
    try {
      content = await buildAttachmentContent(job.message || {}, job.text, job.sessionKey);
    } catch (error) {
      logWarn('处理消息附件失败，降级为纯文本：' + errorDetail(error));
      content = job.text ? [{ type: 'text', text: job.text }] : [{ type: 'text', text: '（附件处理失败）' }];
    }
    if (!content.length) content = [{ type: 'text', text: job.text || '（附件处理失败）' }];
    try {
      round.agent.followup({
        id: requestId,
        role: 'user',
        content,
        source: { kind: 'user', rpcId: requestId },
      });
    } catch (error) {
      await finalize(round, { error: errorDetail(error) });
      activeRounds.delete(round.sessionId);
      return;
    }
    await round.done;
    activeRounds.delete(round.sessionId);
  }

  /** 群聊里这条消息所属话题的候选键（话题根可能是 threadId / rootId / parentId）。 */
  function topicKeys(message) {
    const out = [];
    for (const raw of [message.threadId, message.rootId, message.parentId]) {
      const id = String(raw || '');
      if (id) out.push(message.chatId + '|' + id);
    }
    return out;
  }

  /**
   * 群聊上下文：拉取该群最近消息，格式化成「时间 发送人：内容」一节。
   * - 默认不注入；只有显式指令（「群消息上下文」等关键词）才调用，最多 30 条；
   * - 显式请求不设时间窗（用户就是要看历史），但仍跳过卡片/系统/本条消息；
   * - 总字数约 6000 截断，超出丢最早的并标注；
   * - 任何失败都静默返回空串（上下文是锦上添花，不影响本轮）。
   */
  function formatContextTime(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value) || value <= 0) return '--:--';
    const date = new Date(value);
    const pad = (n) => String(n).padStart(2, '0');
    return pad(date.getHours()) + ':' + pad(date.getMinutes());
  }

  function contextLineOf(row) {
    const text = String(row?.text || '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    const snippet = text.length > 300 ? text.slice(0, 300) + '…' : text;
    const sender = String(row?.senderName || '').trim() || '未知发送人';
    return formatContextTime(row?.time) + ' ' + sender + '：' + snippet;
  }

  async function loadGroupContext(message) {
    if (!message || message.chatType === 'p2p') return '';
    const fetch = typeof channel.listMessages === 'function' ? channel.listMessages.bind(channel) : null;
    if (!fetch) return '';
    const limit = CONTEXT_FORCE_LIMIT;
    let rows = [];
    try {
      // 多取几条，过滤掉当前消息/卡片/空文本后仍能凑够 limit 条。
      rows = await fetch(message.chatId, { limit: limit + 5 });
    } catch (error) {
      logWarn('读取群消息上下文失败（忽略）：' + errorDetail(error));
      return '';
    }
    if (!Array.isArray(rows) || !rows.length) return '';
    const currentId = String(message.messageId || '');
    const usable = [];
    for (const row of rows) {
      if (!row) continue;
      if (String(row.messageId || '') === currentId) continue;
      // 卡片/系统消息不是对话内容，跳过。
      if (row.msgType === 'interactive' || row.msgType === 'system') continue;
      const line = contextLineOf(row);
      if (line) usable.push(line);
    }
    if (!usable.length) return '';
    const picked = usable.slice(-limit);
    const header = '【群聊上下文（最近 ' + picked.length + ' 条，仅供参考，不必逐条回应）】';
    let body = picked.join('\n');
    if (body.length > CONTEXT_MAX_CHARS) {
      // 超长：从最早的整行开始丢，直到进入上限。
      const lines = [...picked];
      while (lines.length && lines.join('\n').length > CONTEXT_MAX_CHARS) lines.shift();
      body = lines.length ? '（更早的上下文已省略）\n' + lines.join('\n') : '';
    }
    return body ? header + '\n' + body : '';
  }

  /** 消息里是否明确要求「读取群消息上下文」。 */
  function wantsGroupContext(text) {
    const lower = String(text || '').toLowerCase();
    if (!lower) return false;
    return CONTEXT_TRIGGERS.some((keyword) => lower.includes(keyword.toLowerCase()));
  }

  /**
   * 消息入口：channel.onMessage 的回调直接指到这里（异步，不抛）。
   *
   * 支持文本 / 图片 / 文件 / 富文本：非文本消息也能触发（群里仍需 @bot 或话题续聊），
   * 附件下载后写入宿主附件服务，按 [text, ...image, ...file] 投进会话。
   * 该会话有挂起的 ask_user_question 时，同话题文本先当回答处理。
   */
  async function handleMessage(message) {
    try {
      if (disposed || !message || !message.messageId || !message.chatId) return;
      if (senderIsBot(message)) return;
      if (!remember(message.messageId)) return;
      const msgType = String(message.msgType || '');
      // 可入会话的类型：文本、图片、文件、富文本；语音/视频/表情/卡片等仍忽略。
      const supported =
        !msgType || msgType === 'text' || msgType === 'image' || msgType === 'file' || msgType === 'post';
      if (!supported) return;
      const chatType = message.chatType === 'p2p' ? 'p2p' : 'group';
      const group = chatType === 'group';
      let sessionKey = group ? '' : message.chatId;
      let newTopic = false; // 该话题在本桥里第一次出现（用于只注入一次群上下文）
      if (group) {
        // 已在话题里：threadId / rootId / parentId 指向已有映射或仍在排队/在跑的话题，
        // 无需再 @。引用回复（parentId）只有在话题已经建立后才算续聊。
        for (const key of topicKeys(message)) {
          if (records.has(key) || queues.has(key) || roundForKey(key)) {
            sessionKey = key;
            break;
          }
        }
        if (!sessionKey && !(await isBotMentioned(message))) return;
        if (!sessionKey) {
          // 新话题：必须 @bot（上面已校验）。话题根优先用 threadId，否则用本条消息。
          newTopic = true;
          sessionKey = message.chatId + '|' + String(message.threadId || message.messageId);
        }
      }
      const text = cleanText(message.text, message.mentions);
      const hasMedia =
        (Array.isArray(message.media) && message.media.length > 0) ||
        msgType === 'image' ||
        msgType === 'file';
      // 纯图片/文件消息的 text 是占位文案（[图片]/[文件]），不算提问正文。
      const promptText = !msgType || msgType === 'text' || msgType === 'post' ? text : '';
      // 该话题有待回答的 ask_user_question：这条普通文本就是回答，不再开新一轮。
      if (promptText && tryAnswerByText(message, sessionKey, promptText)) return;
      // 纯附件消息允许没有正文；引用消息即使正文为空也放行（附件/引用会进会话）。
      if (!promptText && !hasMedia && !isQuoteReply(message, sessionKey)) return;
      const lower = promptText.toLowerCase();
      if (promptText && (lower === '/stop' || lower === '/new')) {
        if (await handleCommand(message, sessionKey, lower)) return;
      }
      // 群上下文：默认不带，只有显式指令（「群消息上下文」等）那一轮才注入。
      const context = {
        force: group && wantsGroupContext(promptText),
      };

      const job = {
        sessionKey,
        chatId: message.chatId,
        chatType,
        text: promptText,
        message,
        context,
        replyOpts: replyOptions(message),
      };
      const round = makeRound(job);
      round.placeholder = Promise.resolve()
        .then(() => openRoundCard(round, job))
        .then((opened) => {
          round.messageId = String(opened?.messageId || '');
          round.cardId = String(opened?.cardId || '');
          return round.messageId;
        })
        .catch((error) => {
          logError('发送占位卡片失败：' + errorDetail(error));
          round.messageId = '';
          return '';
        });
      enqueue({ ...job, round });
    } catch (error) {
      logError('处理消息入口失败：' + errorDetail(error));
    }
  }

  function openRoundCardTitle() {
    // bot 名称只是卡片 header 的装饰：网络抖动时别让占位卡片一直等它。
    if (botNameCache !== null) return Promise.resolve(botNameCache || DEFAULT_CARD_TITLE);
    const timeout = new Promise((resolve) => {
      unref(setTimeout(() => resolve(DEFAULT_CARD_TITLE), 1500));
    });
    return Promise.race([botName().then((name) => name || DEFAULT_CARD_TITLE), timeout]).catch(
      () => DEFAULT_CARD_TITLE,
    );
  }

  /**
   * 开一轮的占位卡片：
   * - streaming 开且通道支持 CardKit → 创建流式卡片实体并发消息（打字机模式）；
   * - 否则 → 现有整卡 patch 路径（发一张 markdown 卡片）。
   * 流式失败时靠调用方 catch 兜底；此时还没有 messageId，本轮定稿会补发新卡片。
   */
  async function openRoundCard(round, job) {
    // 占位还在建的时候本轮已被 /stop 或丢弃：不再发消息，交给 finalize 的兜底逻辑。
    if (round.finalized) return { messageId: '', cardId: '' };
    // 通道没连上 / SDK 过旧时 supportsStreamCard() 为 false：直接走 patch，别每轮白试一次。
    let supported = true;
    if (typeof channel.supportsStreamCard === 'function') {
      try {
        supported = channel.supportsStreamCard() !== false;
      } catch {
        supported = false;
      }
    }
    const wantStream =
      config.streaming !== false && supported && typeof channel.createStreamCard === 'function';
    if (wantStream) {
      const title = await openRoundCardTitle();
      try {
        const opened = await channel.createStreamCard(
          job.chatId,
          streamCard(PLACEHOLDER, { title, template: 'blue' }),
          job.replyOpts,
        );
        if (opened && opened.messageId && opened.cardId) {
          round.mode = 'stream';
          round.cardTitle = title;
          round.cardTemplate = 'blue';
          return { messageId: opened.messageId, cardId: opened.cardId };
        }
        logWarn('流式卡片没有返回 message_id / card_id，回退整卡 patch');
      } catch (error) {
        stats.fallbacks += 1;
        logWarn('创建流式卡片失败，回退整卡 patch：' + errorDetail(error));
      }
    }
    round.mode = 'patch';
    const messageId = await channel.sendCard(job.chatId, markdownCard(PLACEHOLDER), job.replyOpts);
    return { messageId, cardId: '' };
  }

  function setPresetResolver(fn) {
    presetResolver = typeof fn === 'function' ? fn : null;
  }

  /** 经验召回 resolver 注入/清除（null 清除；与 setPresetResolver 同生命周期）。 */
  function setExperienceResolver(fn) {
    experienceResolver = typeof fn === 'function' ? fn : null;
  }

  /** 经验沉淀 recorder 注入/清除（null 清除；定稿后异步回调，失败静默）。 */
  function setExperienceRecorder(fn) {
    experienceRecorder = typeof fn === 'function' ? fn : null;
  }

  /**
   * 手动登记群名（chatId → name）：宿主已知群名时可先灌进来，
   * resolver/recorder 的 chatName 就能直接用；listChats 成功时也会自动缓存。
   */
  function rememberChatName(chatId, name) {
    const id = trimString(chatId);
    const text = trimString(name);
    if (!id) return;
    if (text) chatNames.set(id, text);
    else chatNames.delete(id);
  }

  /**
   * 重新从磁盘读 bridge 配置并替换内存副本（配置页保存后热更新）。
   * 已建立的会话保留自己的 preset/cwd；新消息按新配置路由。读盘失败保留旧配置。
   */
  function reloadConfig() {
    try {
      config = readBridgeConfig(root);
    } catch (error) {
      logError('重载配置失败，继续使用旧配置：' + errorDetail(error));
    }
    return config;
  }

  /** 当前内存配置（只读快照给 HTTP 用）。 */
  function currentConfig() {
    return config;
  }

  /** 群聊列表（配置页用）：用通道的 SDK Client 调 /open-apis/im/v1/chats 分页。 */
  async function listChats() {
    const client = typeof channel.getClient === 'function' ? channel.getClient() : null;
    if (!client) throw new Error('飞书通道未连接，无法读取群聊列表');
    const out = [];
    const seen = new Set();
    let pageToken = '';
    for (let page = 0; page < 20; page += 1) {
      const params = { page_size: '100' };
      if (pageToken) params.page_token = pageToken;
      const result = await client.request({ url: '/open-apis/im/v1/chats', method: 'GET', params });
      if (result && typeof result.code !== 'undefined' && result.code !== 0) {
        throw new Error('读取群聊列表失败：' + (result.msg || result.code));
      }
      const data = result?.data && typeof result.data === 'object' ? result.data : {};
      const items = Array.isArray(data.items) ? data.items : Array.isArray(result?.items) ? result.items : [];
      for (const item of items) {
        const chatId = trimString(item?.chat_id);
        if (!chatId || seen.has(chatId)) continue;
        seen.add(chatId);
        const name = trimString(item?.name) || chatId;
        // 顺手缓存群名：resolver/recorder 的 chatName 靠它（消息事件本身不带群名）。
        chatNames.set(chatId, name);
        out.push({
          chatId,
          name: trimString(item?.name) || chatId,
          memberCount: Number(item?.member_count ?? item?.user_count ?? 0) || 0,
        });
      }
      const hasMore = data.has_more === true || data.has_more === 'true';
      pageToken = trimString(data.page_token);
      if (!hasMore || !pageToken) break;
    }
    out.sort((left, right) => left.name.localeCompare(right.name, 'zh-Hans-CN'));
    return out;
  }

  function status() {
    return {
      enabled: !disposed,
      sessions: records.size,
      active: activeRounds.size,
      pendingApprovals: pendingApprovals.size,
      pendingQuestions: pendingQuestions.size,
      defaultPreset: config.defaultPreset,
      defaultProvider: config.defaultProvider,
      defaultModel: config.defaultModel,
      // 按需发文件：是否给飞书会话注册了 feishu_send_file（配置可直接看出）。
      sendDeliverables: config.sendDeliverables !== false,
      mdAsDoc: config.mdAsDoc === true,
      routing: config.chats,
      stats: { ...stats },
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const off of disposers.splice(0)) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
    for (const [requestId, pending] of pendingApprovals) {
      pendingApprovals.delete(requestId);
      pending.cleanup();
      try {
        pending.resolve('cancelled');
      } catch {
        /* ignore */
      }
    }
    // 挂起的问答：卸载时按兜底收尾（waterfall 回调不能悬着）。
    for (const [requestId, pending] of pendingQuestions) {
      pendingQuestions.delete(requestId);
      try {
        pending.settle(fallbackAnswers(pending.questions));
      } catch {
        /* ignore */
      }
    }
    questionBySession.clear();
    for (const round of activeRounds.values()) {
      if (round.finalized) continue;
      round.stopped = true;
      round.finalized = true;
      for (const key of ['timer', 'finalTimer', 'stopTimer', 'timeoutTimer']) {
        if (round[key]) clearTimeout(round[key]);
        round[key] = null;
      }
      // 尽力关闭流式卡片，别让插件卸载后卡片一直挂着「生成中」（失败平台也会 10 分钟后自动关）。
      // 串到 flushChain 后面：可能还有一次 content 在飞，sequence 必须先发完。
      round.flushChain = (round.flushChain || Promise.resolve()).then(
        () => closeStream(round),
        () => closeStream(round),
      );
      round.resolveDone();
    }
    activeRounds.clear();
    for (const queue of queues.values()) {
      for (const job of queue.jobs) {
        const round = job.round;
        if (!round || round.finalized) continue;
        round.finalized = true;
        round.resolveDone();
      }
    }
    queues.clear();
    for (const record of records.values()) {
      if (record.handle && typeof record.handle.dispose === 'function') {
        Promise.resolve()
          .then(() => record.handle.dispose())
          .catch(() => {});
      }
    }
    records.clear();
    queues.clear();
  }

  // 通道订阅
  try {
    const offMessage = channel.onMessage((message) => {
      void handleMessage(message);
    });
    if (typeof offMessage === 'function') disposers.push(offMessage);
  } catch (error) {
    logError('订阅消息失败：' + errorDetail(error));
  }
  try {
    const offCard = channel.onCardAction((action) => handleCardAction(action));
    if (typeof offCard === 'function') disposers.push(offCard);
  } catch (error) {
    logError('订阅卡片回调失败：' + errorDetail(error));
  }

  return {
    handleMessage,
    handleCardAction,
    setPresetResolver,
    setExperienceResolver,
    setExperienceRecorder,
    rememberChatName,
    reloadConfig,
    currentConfig,
    listChats,
    status,
    dispose,
    // 旧调用方读 bridge.config：用 getter 保证 reloadConfig 之后看到的是新配置。
    get config() {
      return config;
    },
  };
}
