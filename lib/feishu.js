/**
 * 飞书消息收集（简单版）：轮询大狗 app 所在群里的 @消息，落盘到
 * `~/.dsh/ai-workbench/feishu-messages.json`，工作台「飞书消息」标签页展示。
 *
 * 为什么不走 im-connect 的长连接：
 * - 不进 AI 会话，零 token；桌面应用开着就收；
 * - 断线 / 关机期间的消息靠 start_time 时间窗补拉，长连接收不到这种；
 * - im-connect 只装在 web profile，桌面应用里没有。
 *
 * 凭证复用 im-connect 的 channels.json（第一个 feishu 通道的 appId/appSecret），
 * 也可以在 config.credentials 里单独覆盖。appSecret 只留在本机，接口一律不外发。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readTodos, saveTodos } from './store.js';
import { syncStore } from './db.js';
import { moduleStore } from './modules.js';

const ROOT = path.join(os.homedir(), '.dsh', 'ai-workbench');
const FILES = {
  config: path.join(ROOT, 'feishu.json'),
  store: path.join(ROOT, 'feishu-messages.json'),
  token: path.join(ROOT, 'feishu-token.json'),
  user: path.join(ROOT, 'feishu-user.json'),
};
const CHANNELS_FILE = path.join(os.homedir(), '.dsh', 'dsh-im-connect', 'channels.json');
// im-connect 记得每条会话（含私聊）的 chat_id：私聊没法列，只能从这里捡。
const SESSIONS_FILE = path.join(os.homedir(), '.dsh', 'dsh-im-connect', 'sessions.json');
const API = 'https://open.feishu.cn/open-apis';
const MAX_MESSAGES = 20000; // 存档上限，超出只留最新的（历史补拉后存量变大）
const MAX_PAGES = 20; // 单群单次轮询最多翻多少页
const MAX_CHATS_PER_POLL = 60; // 一轮轮询最多处理多少个会话（会话多的时候轮着来）
const ACTIVE_WINDOW_MS = 15 * 60_000; // 最近 15 分钟有消息的会话算「活跃」，每轮必采
const FIRST_BACKFILL_HOURS = 24; // 第一次收一个会话，最多往回补这么久

const DEFAULT_CONFIG = {
  enabled: false,
  scope: 'bot', // 'bot' 只收机器人看得见的会话；'user' 用你的飞书身份收全部会话
  pollMinutes: 5,
  pollSeconds: null, // 秒级轮询（10-3600）：设了就用它，null 走 pollMinutes
  matchBot: true, // @大狗 就收
  matchMe: true, // @我（ownerOpenId）就收
  includeDm: true, // 手动加进来的私聊会话，每条都收
  backfillHours: 72, // 第一次开启一个会话时往回补多久
  chats: {}, // chat_id -> { enabled }（默认 true；机器人所在的群自动出现）
  manualChats: {}, // 手动添加的会话（私聊不在机器人群列表里，只能手动贴 chat_id）
  credentials: null, // 可选 { appId, appSecret }，不配就读 channels.json
  autoTriage: true, // 新消息入库即自动 AI 分析
  autoTodo: true, // 分析出的可执行事项自动进待办
  triagePreset: 'workbench-analyst', // 自动分析用的 agent 预设（工作台分析专员）
  bizRules: null, // 业务线规则覆盖；null 用内置 DEFAULT_BIZ_RULES
};

/* ------------------------------------------------------------ 业务线分类 */

// 用户的消息主要按业务线归类：会话名里带关键词就归进去，归不进的进「通用」。
// 后续要加分类：往 config.bizRules 里 push { key, label, match:[关键词] } 即可。
const DEFAULT_BIZ_RULES = [
  { key: 'qhr', label: 'QHR', match: ['qhr'] },
  { key: 'msg', label: '消息中台', match: ['消息中台', '消息中心', '消息平台'] },
  { key: 'todo', label: '待办中台', match: ['待办中台', '待办平台'] },
  { key: 'qmi', label: 'Q蜜', match: ['q蜜', 'qmi'] },
  { key: 'lr700a', label: 'LR700A', match: ['lr700'] },
];

export function bizRules() {
  const config = readConfig();
  const custom = Array.isArray(config.bizRules) && config.bizRules.length ? config.bizRules : DEFAULT_BIZ_RULES;
  const rules = custom
    .filter((rule) => rule && rule.key && rule.label)
    .slice(0, 24)
    .map((rule) => ({
      key: String(rule.key),
      label: String(rule.label),
      match: (Array.isArray(rule.match) ? rule.match : [])
        .map((token) => String(token).toLowerCase())
        .filter(Boolean),
    }));
  return rules.concat([{ key: 'general', label: '通用', match: [] }]);
}

/** 会话名 → 业务线。rules 可选（批量调用时传进来避免反复读配置）。 */
export function bizOfChat(name, rules) {
  const list = rules || bizRules();
  const text = String(name || '').toLowerCase();
  if (text) {
    for (const rule of list) {
      if (rule.match.some((token) => text.includes(token))) return { key: rule.key, label: rule.label };
    }
  }
  return { key: 'general', label: '通用' };
}

/* ------------------------------------------------------------------ 状态 */

let tokenCache = null; // { value, expireAt }
let botCache = null; // { openId, name }
let pollTimer = null;
let polling = false;
let pollRunning = null;
let lastError = null; // { message, kind: 'auth'|'scope'|'network'|'other', scopes }
let lastPollAt = 0;
let nextPollAt = 0;

/* -------------------------------------------------------------- 小工具 */

function ensureDir() {
  fs.mkdirSync(ROOT, { recursive: true });
}

function readJson(file, fallback) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return fallback;
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  ensureDir();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * 文件签名：mtimeMs + size。writeJson 走 tmp+rename，每次写盘 mtime 必变，
 * 所以「同 mtime 同 size」可以视为内容未变，热路径只花一次 stat 就能免掉整个 JSON.parse。
 * 文件不存在返回 null（调用方按缺失处理并清缓存）。
 */
function statSig(file) {
  try {
    const st = fs.statSync(file);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

function classifyError(error) {
  const code = error?.code;
  const msg = String(error?.message ?? error ?? '');
  if (code === 230027 || code === 99991672 || /need scope|following scopes/i.test(msg)) {
    const scopes = [];
    const matched = msg.match(/scope[s]?:\s*([A-Za-z0-9:_,\s]+?)(?:$|。|，|应用尚未)/);
    if (matched) {
      for (const item of matched[1].split(/[,，\[\]]/)) {
        const scope = item.trim();
        if (scope && !scope.includes(' ') && scope.includes(':')) scopes.push(scope);
      }
    }
    return { message: msg, kind: 'scope', scopes };
  }
  if (code === 99991663 || /app_secret|app_id|invalid app/i.test(msg)) {
    return { message: msg, kind: 'auth' };
  }
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network/i.test(msg)) {
    return { message: msg, kind: 'network' };
  }
  return { message: msg, kind: 'other' };
}

/* --------------------------------------------------------------- 凭证 */

/** channels.json 里 channels 是「id -> 通道」的对象（旧版本是数组），两种都认。 */
function channelList() {
  const saved = readJson(CHANNELS_FILE, null);
  const channels = saved?.channels;
  if (Array.isArray(channels)) return channels;
  if (channels && typeof channels === 'object') return Object.values(channels);
  return [];
}

/** 凭证：config 覆盖 > channels.json 的第一个 feishu 通道。 */
function resolveCredentials() {
  const config = readConfig();
  if (config.credentials?.appId && config.credentials?.appSecret) {
    return { appId: config.credentials.appId, appSecret: config.credentials.appSecret, source: 'config', ownerOpenId: config.credentials.ownerOpenId };
  }
  for (const channel of channelList()) {
    const c = channel?.config || {};
    if (channel?.platform === 'feishu' && c.appId && c.appSecret) {
      return { appId: c.appId, appSecret: c.appSecret, source: 'channels.json', ownerOpenId: c.ownerOpenId };
    }
  }
  return null;
}

/** @me 匹配用：该 app 视角下 owner 的 open_id。 */
function ownerOpenId() {
  const config = readConfig();
  if (config.credentials?.ownerOpenId) return config.credentials.ownerOpenId;
  for (const channel of channelList()) {
    if (channel?.platform === 'feishu' && channel?.config?.ownerOpenId) return channel.config.ownerOpenId;
  }
  return '';
}

/* --------------------------------------------------------------- 飞书 API */

async function getToken() {
  if (tokenCache && tokenCache.expireAt > Date.now() + 60_000) return tokenCache.value;
  const creds = resolveCredentials();
  if (!creds) throw Object.assign(new Error('找不到飞书应用凭证：既没在设置里配，~/.dsh/dsh-im-connect/channels.json 里也没有 feishu 通道'), { code: 99991663 });
  const response = await fetch(`${API}/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app_id: creds.appId, app_secret: creds.appSecret }),
    signal: AbortSignal.timeout(10_000),
  });
  const data = await response.json().catch(() => ({}));
  if (data.code !== 0 || !data.tenant_access_token) {
    throw Object.assign(new Error(data.msg || `拿 token 失败（HTTP ${response.status}）`), { code: data.code });
  }
  tokenCache = { value: data.tenant_access_token, expireAt: Date.now() + (data.expire || 7200) * 1000 };
  return tokenCache.value;
}

async function feishuGet(pathname, params = {}, overrideToken) {
  const token = overrideToken || (await getToken());
  const url = new URL(`${API}${pathname}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => ({}));
  if (data.code !== 0) throw Object.assign(new Error(data.msg || `HTTP ${response.status}`), { code: data.code });
  return data.data || {};
}

async function botInfo() {
  if (botCache) return botCache;
  const data = await feishuGet('/bot/v3/info');
  const bot = data.bot || {};
  botCache = { openId: bot.open_id || '', name: data.app_name || bot.app_name || '机器人' };
  return botCache;
}

/**
 * 群标签：/im/v1/chats 的 items 带 labels（飞书群标签，用户给群打的标签），
 * 部分版本字段名为 chat_tags；统一成去空字符串的数组，拿不到就沿用上次的。
 */
function chatLabels(row, fallback) {
  const source = Array.isArray(row?.labels)
    ? row.labels
    : Array.isArray(row?.chat_tags)
      ? row.chat_tags
      : null;
  if (!source) return Array.isArray(fallback) ? fallback : [];
  return source.map((value) => String(value)).filter(Boolean);
}

/** 机器人所在的群（不含私聊），自动翻页。 */
async function listChats(token, types) {
  const items = [];
  let pageToken = '';
  for (let page = 0; page < 10; page++) {
    const params = { user_id_type: 'open_id', page_size: 100, page_token: pageToken };
    if (types) params.types = types; // 'group' / 'p2p'：用户身份下才支持
    const data = await feishuGet('/im/v1/chats', params, token);
    for (const row of data.items || []) items.push(row);
    if (!data.has_more || !data.page_token) break;
    pageToken = data.page_token;
  }
  return items;
}

/** 某个会话一段时间内的消息（升序）。start/end 传毫秒，这里换成秒。 */
/**
 * 发信人名字：私聊里飞书不返回 sender.name，得查通讯录。
 * 查到的写进 store.people，下一次就不用再查。
 */
const nameCache = new Map();

async function senderName(senderId, token) {
  if (!senderId || !senderId.startsWith('ou_')) return '';
  if (nameCache.has(senderId)) return nameCache.get(senderId);
  let name = '';
  try {
    const data = await feishuGet(`/contact/v3/users/${senderId}`, { user_id_type: 'open_id' }, token);
    name = data?.user?.name || '';
  } catch {
    name = '';
  }
  nameCache.set(senderId, name);
  return name;
}

async function listMessages(chatId, startMs, endMs, token) {
  const items = [];
  let pageToken = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await feishuGet('/im/v1/messages', {
      container_id_type: 'chat',
      container_id: chatId,
      start_time: Math.floor(startMs / 1000),
      end_time: Math.floor(endMs / 1000),
      sort_type: 'ByCreateTimeAsc',
      page_size: 50,
      page_token: pageToken,
      user_id_type: 'open_id',
    }, token);
    for (const row of data.items || []) items.push(row);
    if (!data.has_more || !data.page_token) break;
    pageToken = data.page_token;
  }
  return items;
}

/** 采集/取附件用哪个身份：配置是用户身份且登录有效就用用户 token，否则回落机器人 token。 */
async function collectorToken() {
  const config = readConfig();
  if (config.scope === 'user') {
    try {
      const t = await userToken();
      if (t) return t;
    } catch {
      /* 用户身份失效就退回机器人身份 */
    }
  }
  return getToken();
}

/**
 * _live 会话上下文_：直接读飞书接口（用户身份能看到双方含我自己发的），
 * 返回锚点前后 spanMs 内的完整对话（含中间来回），补本地采集只存单侧的缺口。
 * 失败抛错，由调用方回落本地存储。
 */
export async function liveContext(chatId, anchorMs, spanMs) {
  const id = String(chatId || '');
  if (!id) throw new Error('缺 chatId');
  const anchor = Number(anchorMs) || Date.now();
  const span = Math.min(Math.max(Number(spanMs) || 3 * 3600 * 1000, 60000), 24 * 3600 * 1000);
  const token = await collectorToken();
  const items = await listMessages(id, anchor - span, anchor + span, token);
  const store = readStore();
  const meId = ownerOpenId();
  const people = store.people || {};
  const chat = (store.chats || {})[id] || {};
  const chatName = chat.name || '';
  const isP2p = chat.type === 'p2p';
  const rows = [];
  for (const raw of items) {
    const senderId = String(raw.sender && raw.sender.id || '');
    let text = '';
    try {
      const content = JSON.parse(raw.body && raw.body.content || '{}');
      if (raw.msg_type === 'text') text = String(content.text || '');
      else if (raw.msg_type === 'post') text = parsePost(raw.body && raw.body.content);
      else if (raw.msg_type === 'image') text = '[图片]';
      else text = '[' + (raw.msg_type || '消息') + ']';
    } catch { text = '[消息]'; }
    // 名字解析：我 > 本地 people（字符串）> 私聊对方=会话名 > 通讯录查询 > 兜底短 id
    let name = '';
    if (senderId === meId) name = readUser().name || '我';
    else if (typeof people[senderId] === 'string' && people[senderId]) name = people[senderId];
    else if (isP2p && chatName) name = chatName;
    else name = (await senderName(senderId, token)) || '';
    if (!name) name = senderId ? '成员 ' + senderId.slice(-4) : '未知';
    rows.push({
      id: String(raw.message_id || ''),
      chatId: id,
      chatName,
      chatType: isP2p ? 'p2p' : 'group',
      senderId,
      senderName: name,
      isMe: senderId === meId,
      time: Number(raw.create_time || 0),
      text,
      media: extractMedia(raw),
      live: true,
    });
  }
  return rows;
}

/** 取附件字节：飞书资源接口要 message_id + file_key，image 和 file 走同一个口。 */
export async function fetchMediaBuffer(messageId, fileKey, kind) {
  const token = await collectorToken();
  const type = kind === 'image' ? 'image' : 'file';
  const response = await fetch(`${API}/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${type}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error('飞书资源接口 ' + response.status);
  const buffer = Buffer.from(await response.arrayBuffer());
  const contentType = String(response.headers.get('content-type') || '') || (kind === 'image' ? 'image/png' : 'application/octet-stream');
  return { buffer, contentType };
}

/** 老消息补登记附件：按消息时间 ±3 分钟窗口重拉原文，提取 media 写回存档。 */
export async function getChatMembers(chatId) {
  const store = readStoreFresh();
  const chat = (store.chats || {})[chatId];
  const cached = chat && chat.members;
  if (cached && cached.at && Date.now() - cached.at < 24 * 3600 * 1000) {
    return { ok: true, count: cached.count, names: cached.names || [], cached: true };
  }
  const token = await collectorToken();
  const data = await feishuGet(`/im/v1/chats/${encodeURIComponent(chatId)}/members`, { page_size: 100, member_id_type: 'open_id' }, token);
  const items = Array.isArray(data.items) ? data.items : [];
  const names = items.map((it) => it.name || it.member_id || '').filter(Boolean);
  const info = { count: names.length, names, at: Date.now() };
  if (chat) {
    chat.members = info;
    writeStore(store);
  }
  return { ok: true, count: info.count, names };
}

/* ------------------------------------------------------------ 历史补拉（给分类/意图当上下文） */

let historyRunning = false;
let historyState_ = { running: false, done: 0, total: 0, added: 0, error: null, at: 0 };

export function historyState() {
  return Object.assign({}, historyState_);
}

// 逐会话往前翻历史消息（含我自己发的、群里没@我的），给 AI 分类/意图当上下文；
// 入库即 read:true + status:'done' + hist:true，不污染未读与待处理队列
export function runHistoryBackfill(input) {
  if (historyRunning) return { ok: false, error: '已经在跑一轮历史补拉' };
  const pages = Math.min(Math.max(Number(input && input.pages) || 10, 1), 40);
  historyRunning = true;
  historyState_ = { running: true, done: 0, total: 0, added: 0, error: null, at: Date.now() };
  (async () => {
    try {
      const cfg = readConfig();
      const token = await collectorToken();
      const store = readStoreFresh();
      const only =
        Array.isArray(input && input.chatIds) && input.chatIds.length
          ? new Set(input.chatIds.map(String))
          : null;
      const chatIds = Object.keys(store.chats || {}).filter((cid) => {
        if (only && !only.has(cid)) return false;
        const one = (cfg.chats || {})[cid];
        return !one || one.enabled !== false;
      });
      historyState_.total = chatIds.length;
      for (const chatId of chatIds) {
        const chatInfo = store.chats[chatId] || {};
        let pageToken = '';
        for (let page = 0; page < pages; page++) {
          const params = {
            container_id_type: 'chat',
            container_id: chatId,
            page_size: 50,
            sort_type: 'ByCreateTimeDesc',
            user_id_type: 'open_id',
          };
          if (pageToken) params.page_token = pageToken;
          let data;
          try {
            data = await feishuGet('/im/v1/messages', params, token);
          } catch {
            break; // 这个会话没权限/不在群里，跳过别拖整轮
          }
          const items = Array.isArray(data.items) ? data.items : [];
          for (const item of items) {
            if (item.sender?.sender_type === 'app') continue;
            if (item.msg_type === 'recalled') continue;
            if (item.msg_type === 'system') continue; // 系统通知不是人说的话
            if (store.messages.some((row) => row.id === item.message_id)) continue;
            const time = Number(item.create_time) || 0;
            const rawText = extractText(item);
            const mentions = collectMentions(item, item.msg_type === 'text' ? rawText : '');
            const text = cleanText(rawText, mentions);
            const isDm = item.chat_type === 'p2p';
            const senderId = item.sender?.id || '';
            for (const row of mentions) {
              if (row.name) store.people[row.id] = row.name;
            }
            store.messages.push({
              id: item.message_id,
              chatId,
              chatName: chatInfo.name || '',
              chatType: isDm ? 'p2p' : 'group',
              time,
              msgType: item.msg_type,
              text: String(text).slice(0, 4000),
              senderId,
              senderType: item.sender?.sender_type || '',
              senderName: store.people[senderId] || '',
              mentions,
              media: extractMedia(item),
              parentId: String(item.parent_id || ''),
              rootId: String(item.root_id || ''),
              category: categorise(text).key,
              read: true,
              status: 'done',
              hist: true,
              link: messageLink(chatId, item.message_id, isDm ? 'p2p' : 'group'),
            });
            historyState_.added += 1;
          }
          if (!data.has_more || !data.page_token) break;
          pageToken = data.page_token;
        }
        historyState_.done += 1;
        writeStore(store);
      }
      historyState_ = Object.assign({}, historyState_, { running: false, at: Date.now() });
    } catch (error) {
      historyState_ = Object.assign({}, historyState_, { running: false, error: String((error && error.message) || error), at: Date.now() });
    } finally {
      historyRunning = false;
    }
  })();
  return { ok: true, started: true };
}

export async function repairMedia(ids) {
  const store = readStoreFresh();
  let fixed = 0;
  const token = await collectorToken();
  for (const id of Array.isArray(ids) ? ids.slice(0, 10) : []) {
    const row = store.messages.find((m) => m.id === id);
    if (!row || (row.media && row.media.length)) continue;
    const t = Number(row.time || 0);
    if (!t || !row.chatId) continue;
    try {
      const items = await listMessages(row.chatId, t - 180000, t + 180000, token);
      const item = items.find((it) => it.message_id === id);
      if (!item) continue;
      const media = extractMedia(item);
      if (media.length) {
        row.media = media;
        fixed += 1;
      }
    } catch {
      /* 单条拉不到就跳过，不影响别的 */
    }
  }
  if (fixed) writeStore(store);
  return { ok: true, fixed };
}

/* ------------------------------------------------------- 我的飞书身份 */

// 机器人的 im 接口只能看见机器人所在的会话；要看「我全部对话与群」，
// 得让这个应用以用户身份授权一次（设备码流程），拿到的 token 存本机。
const USER_SCOPES = ['im:chat:readonly', 'im:message:readonly', 'im:message', 'contact:user.base:readonly', 'offline_access'].join(' ');
const OAUTH_BASE = 'https://accounts.feishu.cn/oauth/v1';
const OAUTH_TOKEN = `${API}/authen/v2/oauth/token`;

function readUser() {
  return readJson(FILES.user, {});
}

function writeUser(value) {
  writeJson(FILES.user, value);
}

/** 有没有可用的用户态 token（含过期判断），没有就 ''。 */
async function validUserToken() {
  const saved = readUser();
  if (saved.accessToken && Number(saved.expireAt || 0) > Date.now() + 120_000) return saved.accessToken;
  return '';
}

/** 刷新用户态 token；失败返回 ''。 */
async function refreshUserToken() {
  const saved = readUser();
  const creds = resolveCredentials();
  if (!creds || !saved.refreshToken) return '';
  try {
    const response = await fetch(OAUTH_TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        client_id: creds.appId,
        client_secret: creds.appSecret,
        refresh_token: saved.refreshToken,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json().catch(() => ({}));
    if (!data.access_token) return '';
    writeUser({
      ...saved,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || saved.refreshToken,
      expireAt: Date.now() + Number(data.expires_in || 7200) * 1000,
      refreshExpireAt: Date.now() + Number(data.refresh_expires_in || 30 * 24 * 3600) * 1000,
      refreshedAt: Date.now(),
    });
    return data.access_token;
  } catch {
    return '';
  }
}

/** 采集用的用户态 token：有效就返回，过期就试着刷新。 */
async function userToken() {
  const fresh = await validUserToken();
  if (fresh) return fresh;
  return refreshUserToken();
}

export function userStatus() {
  const saved = readUser();
  const logged = Boolean(saved.accessToken || saved.refreshToken);
  return {
    logged,
    name: saved.name || '',
    openId: saved.openId || '',
    expireAt: saved.expireAt || 0,
    loggedAt: saved.loggedAt || 0,
    pending: saved.pending ? { url: saved.pending.url, userCode: saved.pending.userCode, expiresAt: saved.pending.expiresAt } : null,
  };
}

/** 第一步：要一个设备码，把链接和短码给用户。 */
export async function startUserLogin() {
  const creds = resolveCredentials();
  if (!creds) throw new Error('找不到飞书应用凭证');
  const response = await fetch(`${OAUTH_BASE}/device_authorization`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: creds.appId, client_secret: creds.appSecret, scope: USER_SCOPES }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!data.device_code) throw new Error(data.error_description || data.error || `要设备码失败（HTTP ${response.status}）`);
  const pending = {
    deviceCode: data.device_code,
    userCode: data.user_code || '',
    url: data.verification_uri_complete || data.verification_uri || '',
    interval: Number(data.interval || 5) * 1000,
    expiresAt: Date.now() + Number(data.expires_in || 600) * 1000,
  };
  writeUser({ ...readUser(), pending });
  return { ok: true, url: pending.url, userCode: pending.userCode, expiresAt: pending.expiresAt };
}

/** 第二步：轮询换 token。authorization_pending 时返回 {ok:false, pending:true}。 */
export async function pollUserLogin() {
  const saved = readUser();
  const pending = saved.pending;
  if (!pending?.deviceCode) return { ok: false, error: '没有进行中的登录，先点「用我的飞书身份登录」' };
  if (Date.now() > pending.expiresAt) {
    writeUser({ ...saved, pending: null });
    return { ok: false, error: '授权链接过期了，重新点一次' };
  }
  const creds = resolveCredentials();
  if (!creds) return { ok: false, error: '找不到飞书应用凭证' };
  const response = await fetch(OAUTH_TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      client_id: creds.appId,
      client_secret: creds.appSecret,
      device_code: pending.deviceCode,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!data.access_token) {
    const reason = String(data.error || data.code || '');
    if (reason.includes('authorization_pending') || data.code === 20094) return { ok: false, pending: true };
    writeUser({ ...saved, pending: null, lastError: data.error_description || reason });
    return { ok: false, error: data.error_description || reason || '换 token 失败' };
  }
  let me = { openId: '', name: '' };
  try {
    const info = await fetch(`${API}/authen/v1/user_info`, {
      headers: { authorization: `Bearer ${data.access_token}` },
      signal: AbortSignal.timeout(10_000),
    }).then((res) => res.json());
    if (info?.code === 0) me = { openId: info.data?.open_id || '', name: info.data?.name || '' };
  } catch {
    /* 读不到名字不影响用 */
  }
  writeUser({
    accessToken: data.access_token,
    refreshToken: data.refresh_token || '',
    expireAt: Date.now() + Number(data.expires_in || 7200) * 1000,
    refreshExpireAt: Date.now() + Number(data.refresh_expires_in || 30 * 24 * 3600) * 1000,
    openId: me.openId,
    name: me.name,
    loggedAt: Date.now(),
    pending: null,
    lastError: null,
  });
  // 拿到身份之后，@我 就认这个 open_id（比 channels.json 里配的更准）
  if (me.openId) {
    const config = readConfig();
    const credentials = { ...(config.credentials || {}) };
    if (!credentials.appId) {
      const creds2 = resolveCredentials();
      if (creds2) {
        credentials.appId = creds2.appId;
        credentials.appSecret = creds2.appSecret;
      }
    }
    credentials.ownerOpenId = me.openId;
    writeConfig({ ...config, scope: 'user', credentials });
  }
  return { ok: true, me, user: userStatus() };
}

export function logoutUser() {
  const saved = readUser();
  writeUser({});
  const config = readConfig();
  writeConfig({ ...config, scope: 'bot' });
  return { ok: true, cleared: Boolean(saved.accessToken) };
}

/* ------------------------------------------------------------- 消息解析 */

function parsePost(content) {
  try {
    const value = JSON.parse(content);
    const lines = [];
    let hasImg = false;
    let hasMedia = false;
    const blocks = Array.isArray(value?.content) ? value.content : [];
    for (const block of blocks) {
      const parts = [];
      for (const element of Array.isArray(block) ? block : []) {
        const tag = element?.tag;
        if (tag === 'text') parts.push(element.text || '');
        else if (tag === 'at') parts.push('@' + (element.user_name || element.user_id || ''));
        else if (tag === 'a') parts.push(element.text || element.href || '');
        else if (tag === 'img') hasImg = true; // 缩略图单独渲染，正文不留 [img] 符号
        else if (tag === 'media') hasMedia = true;
        // emotion/hr/其它富文本节点不再输出 [tag] 占位符
      }
      const line = parts.join('').trim();
      if (line) lines.push(line);
    }
    const text = ((value.title ? value.title + '\n' : '') + lines.join('\n')).trim();
    if (text) return text;
    return hasImg ? '图片' : hasMedia ? '视频' : '富文本消息';
  } catch {
    return '富文本消息';
  }
}

/** 各种 msg_type 都给出一行能看的文字。 */
function extractText(item) {
  const raw = item?.body?.content;
  if (item.msg_type === 'text') {
    try {
      return JSON.parse(raw || '{}').text ?? String(raw ?? '');
    } catch {
      return String(raw ?? '');
    }
  }
  if (item.msg_type === 'post') return parsePost(raw);
  const labels = {
    image: '[图片]',
    file: '[文件]',
    audio: '[语音]',
    media: '[视频]',
    sticker: '[表情]',
    interactive: '[卡片]',
    share_chat: '[群名片]',
    share_user: '[个人名片]',
    system: '[系统消息]',
  };
  return labels[item.msg_type] || `[${item.msg_type}]`;
}

/** 消息里的图片/文件/语音/视频附件，统一成 { kind, key, name }，前端走 /feishu/media 代理取字节。 */
export function extractMedia(item) {
  const out = [];
  const raw = item?.body?.content;
  let data = null;
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }
  }
  if (!data || typeof data !== 'object') return out;
  const type = item.msg_type;
  if (type === 'image' && data.image_key) out.push({ kind: 'image', key: data.image_key, name: '' });
  if (type === 'file' && data.file_key) out.push({ kind: 'file', key: data.file_key, name: data.file_name || '' });
  if (type === 'audio' && data.file_key) out.push({ kind: 'audio', key: data.file_key, name: data.file_name || '语音消息' });
  if (type === 'media' && (data.file_key || data.image_key)) out.push({ kind: 'video', key: data.file_key || data.image_key, name: data.file_name || '视频' });
  if (type === 'post') {
    const walk = (node) => {
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      if (!node || typeof node !== 'object') return;
      if (node.tag === 'img' && node.image_key && !out.some((row) => row.key === node.image_key)) out.push({ kind: 'image', key: node.image_key, name: '' });
      if (node.tag === 'media' && node.file_key && !out.some((row) => row.key === node.file_key)) out.push({ kind: 'video', key: node.file_key, name: node.file_name || '视频' });
      Object.values(node).forEach(walk);
    };
    walk(data);
  }
  return out;
}

/** 一条消息里所有被 @ 的人（mentions 数组 + 富文本 at 元素 + 文本 <at> 标签兜底）。 */
function collectMentions(item, text) {
  const found = []; // { id, name, key }
  const push = (id, name, key) => {
    if (id && !found.some((row) => row.id === id)) found.push({ id, name: name || '', key: key || '' });
  };
  for (const mention of Array.isArray(item.mentions) ? item.mentions : []) {
    const id = typeof mention.id === 'object' ? mention.id?.open_id : mention.id;
    push(id, mention.name || '', mention.key || '');
  }
  const atRe = /<at\s+([^>]*?)\/?>/g;
  let match;
  while ((match = atRe.exec(String(text || '')))) {
    const attrs = match[1];
    const id = (attrs.match(/user_id="([^"]+)"/) || [])[1] || (attrs.match(/app_id="([^"]+)"/) || [])[1];
    const name = (attrs.match(/\bname="([^"]*)"/) || [])[1];
    push(id, name);
  }
  return found;
}

/**
 * 把正文里的 @ 占位符（@_user_1）和开头的 @某人 去掉，
 * 卡片标题才干净。mentions 是 collectMentions 的结果。
 */
function cleanText(text, mentions) {
  let out = String(text || '');
  // 历史采集遗留的占位符统一成中文标签，便于触发附件补登与正常渲染
  out = out.replace(/^\s*\[(img|image|图片)\]\s*$/i, '[图片]')
    .replace(/^\s*\[(file|文件)\]\s*$/i, '[文件]')
    .replace(/^\s*\[(video|media|视频)\]\s*$/i, '[视频]')
    .replace(/^\s*\[(audio|voice|语音)\]\s*$/i, '[语音]');
  for (const row of Array.isArray(mentions) ? mentions : []) {
    if (row.key) out = out.split(`@${row.key}`).join('');
  }
  out = out.replace(/@_user_\d+/g, '');
  // 名字里可能带空格（@Aiden Yang 阳振鑫），按 mentions 里的全名整段去掉
  for (const row of Array.isArray(mentions) ? mentions : []) {
    const name = String(row.name || '').trim();
    if (name && out.trimStart().startsWith(`@${name}`)) {
      out = out.trimStart().slice(name.length + 1);
      break;
    }
  }
  out = out.replace(/^\s*(@\S+\s*)+/, '');
  return out.replace(/[ \t]{2,}/g, ' ').trim();
}

/* ------------------------------------------------------- im-connect 会话 */

/**
 * 飞书没有"列出私聊会话"的接口，但 im-connect 每聊过一次都会把
 * chat_id 记进 sessions.json —— 从那里把飞书会话（含私聊）捡回来。
 */
function discoverFromImConnect() {
  const saved = readJson(SESSIONS_FILE, null);
  if (!saved || typeof saved !== 'object') return [];
  const found = new Map();
  for (const row of Object.values(saved)) {
    if (!row || typeof row !== 'object') continue;
    if (typeof row.channel !== 'string' || !row.channel.startsWith('feishu_')) continue;
    const chatId = String(row.chatId || '');
    if (!chatId.startsWith('oc_')) continue;
    const kind = row.kind === 'group' ? 'group' : 'p2p';
    const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : '';
    // 私聊的 title 常常就是 chat_id 本身，别拿它当名字
    const name = title && title !== chatId ? title : found.get(chatId)?.name || '';
    const previous = found.get(chatId);
    if (!previous || (kind === 'group' && previous.type !== 'group')) found.set(chatId, { chatId, type: kind, name });
  }
  return Array.from(found.values());
}

/* ------------------------------------------------------------ 分类/状态 */

/**
 * 简单规则分类：先看是不是在问问题、是不是报错，再退到通知。
 * 不追求准，只求一眼能分层（后面接 AI 分类时改这一个函数就行）。
 */
export const CATEGORY_RULES = [
  {
    key: 'bug',
    label: '报错/故障',
    words: ['报错', '错误', '异常', '失败', 'bug', 'Bug', 'BUG', '挂了', '打不开', '500', '404', '超时', '崩', '不能用了', '报障'],
  },
  {
    key: 'ask',
    label: '提问/求助',
    words: ['?', '？', '怎么', '如何', '多少', '是不是', '能不能', '可以吗', '帮我', '帮忙', '求助', '请问', '在哪', '有没有'],
  },
  {
    key: 'need',
    label: '需求/排期',
    words: ['需求', '排期', '什么时候', '能不能加', '新增', '开发', '上线', '支持一下', '优化'],
  },
  {
    key: 'notice',
    label: '通知/同步',
    words: ['通知', '公告', '同步一下', '周报', '会议', '纪要', '提醒', '发布'],
  },
];

export function categorise(text) {
  const value = String(text || '');
  if (!value.trim()) return { key: 'other', label: '其他' };
  for (const rule of CATEGORY_RULES) {
    if (rule.words.some((word) => value.includes(word))) return { key: rule.key, label: rule.label };
  }
  return { key: 'other', label: '其他' };
}

export const CATEGORIES = CATEGORY_RULES.map((rule) => ({ key: rule.key, label: rule.label })).concat([{ key: 'other', label: '其他' }]);

/* ------------------------------------------------------------ 配置/存档 */

// feishu.json / feishu-messages.json 的读缓存：{ mtimeMs, size, data }。
// 热路径（/state、/feishu/state、/items、/modules）原来每次请求都要整份 readFileSync+JSON.parse，
// 15MB 的存档解析一次几十毫秒；现在只 stat 一次，内容没变就直接复用内存对象。
let configCache = null;
let storeCache = null;

/** 严格读 JSON：distinguish「文件不存在/半截 JSON」（ok=false）和「空文件」（ok=true, value=null）。 */
function readJsonStrict(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return { ok: true, value: null };
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: null };
  }
}

function normalizeConfig(saved) {
  const merged = { ...DEFAULT_CONFIG, ...(saved && typeof saved === 'object' ? saved : {}) };
  // 旧版本 feishu.json 里残留的通知 bot 凭证段：长连接已由 dsh-feishu 插件统一持有，
  // 这里直接丢弃，确保磁盘上的历史 notify 不产生任何行为（下次保存会顺手清掉）。
  delete merged.notify;
  // chats/manualChats 始终换成新对象：缓存里的 config 不能被任何调用方就地改到
  merged.chats = merged.chats && typeof merged.chats === 'object' ? { ...merged.chats } : {};
  merged.manualChats = merged.manualChats && typeof merged.manualChats === 'object' ? { ...merged.manualChats } : {};
  return merged;
}

/** 缓存里的 config 不能被调用方就地改（pollOnce 会往里加 chats），读出来给一层浅拷贝。 */
function cloneConfig(config) {
  return { ...config, chats: { ...config.chats }, manualChats: { ...config.manualChats } };
}

/** 读 feishu.json（带缓存）。 */
export function readConfig() {
  const sig = statSig(FILES.config);
  if (!sig) {
    configCache = null;
    return cloneConfig(normalizeConfig(null));
  }
  if (configCache && configCache.mtimeMs === sig.mtimeMs && configCache.size === sig.size) {
    return cloneConfig(configCache.data);
  }
  const read = readJsonStrict(FILES.config);
  if (!read.ok) return cloneConfig(configCache ? configCache.data : normalizeConfig(null));
  const data = normalizeConfig(read.value);
  configCache = { mtimeMs: sig.mtimeMs, size: sig.size, data };
  return cloneConfig(data);
}

/** 写配置并同步刷新缓存（所有改 feishu.json 的地方都走这里，别再裸 writeJson）。 */
function writeConfig(next) {
  writeJson(FILES.config, next);
  const data = normalizeConfig(next);
  const sig = statSig(FILES.config);
  configCache = sig ? { mtimeMs: sig.mtimeMs, size: sig.size, data } : null;
  return data;
}

function saveConfig(input) {
  const current = readConfig();
  const next = { ...current };
  const patch = input || {};
  for (const key of ['enabled', 'matchBot', 'matchMe', 'includeDm', 'autoTriage', 'autoTodo']) {
    if (typeof patch[key] === 'boolean') next[key] = patch[key];
  }
  if (typeof patch.triagePreset === 'string' && patch.triagePreset.trim()) next.triagePreset = patch.triagePreset.trim().slice(0, 40);
  if ('bizRules' in patch) {
    next.bizRules = Array.isArray(patch.bizRules)
      ? patch.bizRules
          .filter((rule) => rule && rule.key && rule.label)
          .slice(0, 24)
          .map((rule) => ({
            key: String(rule.key).slice(0, 24),
            label: String(rule.label).slice(0, 24),
            match: (Array.isArray(rule.match) ? rule.match : []).map((token) => String(token).slice(0, 40)).filter(Boolean),
          }))
      : null;
  }
  if (patch.scope === 'user' || patch.scope === 'bot') next.scope = patch.scope;
  if (Number.isFinite(patch.pollMinutes)) next.pollMinutes = Math.min(1440, Math.max(1, Math.round(patch.pollMinutes)));
  // 秒级间隔：显式传有限数字就按 10-3600 秒收；传 null / 非数字（分钟档）一律清空，回落到 pollMinutes
  if (Number.isFinite(patch.pollSeconds)) {
    next.pollSeconds = Math.min(3600, Math.max(10, Math.round(patch.pollSeconds)));
  } else if ('pollSeconds' in patch) {
    next.pollSeconds = null;
  }
  if (Number.isFinite(patch.backfillHours)) next.backfillHours = Math.min(24 * 30, Math.max(1, Math.round(patch.backfillHours)));
  if (patch.chats && typeof patch.chats === 'object') {
    next.chats = {};
    for (const [chatId, value] of Object.entries(patch.chats)) {
      next.chats[String(chatId)] = { enabled: value?.enabled !== false };
    }
  }
  if (patch.manualChats && typeof patch.manualChats === 'object') {
    next.manualChats = {};
    for (const [chatId, value] of Object.entries(patch.manualChats)) {
      next.manualChats[String(chatId)] = { enabled: value?.enabled !== false, name: typeof value?.name === 'string' ? value.name : '' };
    }
  }
  if (patch.addChatId && typeof patch.addChatId === 'string') {
    const id = patch.addChatId.trim();
    if (id.startsWith('oc_')) {
      next.manualChats[id] = { enabled: true, name: typeof patch.addChatName === 'string' ? patch.addChatName.trim() : '' };
    }
  }
  if (patch.removeChatId && typeof patch.removeChatId === 'string') {
    delete next.manualChats[patch.removeChatId];
    delete next.chats[patch.removeChatId];
  }
  if (patch.credentials && typeof patch.credentials === 'object') {
    const { appId, appSecret, ownerOpenId: owner } = patch.credentials;
    next.credentials =
      typeof appId === 'string' && appId.trim() && typeof appSecret === 'string' && appSecret.trim()
        ? { appId: appId.trim(), appSecret: appSecret.trim(), ...(owner ? { ownerOpenId: owner } : {}) }
        : null;
    tokenCache = null; // 换凭证后强制重拿 token
  }
  // 通知 bot 凭证不再进 feishu.json：长连接与凭证统一由 dsh-feishu 插件管理
  // （~/.dsh/dsh-feishu/config.json，接口 /dsh-feishu/api/credentials）。
  // 旧客户端可能还带 notify 字段，这里静默忽略。
  writeConfig(next);
  ensureTimer();
  return next;
}

function readStore() {
  const sig = statSig(FILES.store);
  if (!sig) {
    storeCache = null;
    return normalizeStore(null);
  }
  if (storeCache && storeCache.mtimeMs === sig.mtimeMs && storeCache.size === sig.size) {
    return storeCache.data;
  }
  const read = readJsonStrict(FILES.store);
  if (!read.ok) return storeCache ? storeCache.data : normalizeStore(null);
  const data = normalizeStore(read.value);
  storeCache = { mtimeMs: sig.mtimeMs, size: sig.size, data };
  return data;
}

/**
 * 「读-改-写」专用：拿到一份可以就地改的独立副本（不跨 await 时用 readStore + cloneStore）。
 * 旧实现每次调用都 readFileSync + JSON.parse 整个 16MB 存档（实测 ~230ms），而它在
 * 采集轮询（每 5 分钟）、推送入库（每条消息）、标记已读、补名字等路径高频出现。
 * 现在：文件签名（mtime+size）与缓存一致时直接浅克隆缓存（~20ms），不一致才从盘重读。
 * 克隆保证和缓存里的对象不共享：rows/chats/people 的顶层对象都是新的，调用方替换字段
 * （row.read = …、store.chats[id] = {…}）不会污染并发读的缓存；行内嵌套数组（mentions/media）
 * 仍共享引用，调用方只能整体替换字段、不能就地 push/splice（现有写者都遵守）。
 */
function cloneStore(data) {
  const src = data || {};
  const chats = {};
  for (const [k, v] of Object.entries(src.chats || {})) chats[k] = v && typeof v === 'object' ? { ...v } : v;
  const people = { ...(src.people || {}) };
  return {
    messages: (src.messages || []).map((m) => (m && typeof m === 'object' ? { ...m } : m)),
    chats,
    people,
    cursor: Number(src.cursor || 0) || 0,
    autoCloseAt: Number(src.autoCloseAt || 0) || 0,
    autoCloseRuleV: Number(src.autoCloseRuleV || 0) || 0,
  };
}

function readStoreFresh() {
  const sig = statSig(FILES.store);
  if (sig && storeCache && storeCache.mtimeMs === sig.mtimeMs && storeCache.size === sig.size) {
    return cloneStore(storeCache.data);
  }
  const read = sig ? readJsonStrict(FILES.store) : { ok: true, value: null };
  // 文件在但解析不出来（外部半截写）：宁可沿用上次成功解析的内容，也别拿空 store 覆盖磁盘
  if (!read.ok) return storeCache ? cloneStore(storeCache.data) : normalizeStore(null);
  const data = normalizeStore(read.value);
  storeCache = sig ? { mtimeMs: sig.mtimeMs, size: sig.size, data } : null;
  return cloneStore(data);
}

function normalizeStore(saved) {
  const base = saved && typeof saved === 'object' ? saved : {};
  return {
    messages: Array.isArray(base.messages) ? base.messages : [],
    chats: base.chats && typeof base.chats === 'object' ? base.chats : {},
    people: base.people && typeof base.people === 'object' ? base.people : {},
    cursor: Number(base.cursor || 0) || 0,
    autoCloseAt: Number(base.autoCloseAt || 0) || 0,
    autoCloseRuleV: Number(base.autoCloseRuleV || 0) || 0,
  };
}

/**
 * 存档专用写盘：messages 每条一行紧凑 JSON、其余字段照旧（仍是合法 JSON，可用任意 JSON 工具读）。
 * 旧实现 `JSON.stringify(store, null, 2)` 16MB 要 120ms + 写盘 29ms；每行一条只要 ~78ms + 23ms，
 * 文件从 ~15MB 降到 ~11MB，而且 diff 时一条消息只变一行。读取仍走普通 JSON.parse（两种格式都认）。
 */
function writeStoreJson(store) {
  ensureDir();
  const meta = {
    chats: store.chats || {},
    people: store.people || {},
    cursor: Number(store.cursor || 0) || 0,
    autoCloseAt: Number(store.autoCloseAt || 0) || 0,
    autoCloseRuleV: Number(store.autoCloseRuleV || 0) || 0,
  };
  const metaLines = Object.entries(meta).map(([k, v]) => `"${k}": ${JSON.stringify(v)}`);
  const msgs = Array.isArray(store.messages) ? store.messages : [];
  const body = msgs.map((m) => JSON.stringify(m)).join(',\n');
  const text = '{\n' + metaLines.join(',\n') + ',\n"messages": [\n' + body + (body ? '\n' : '') + ']\n}\n';
  const tmp = `${FILES.store}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, FILES.store);
}

function writeStore(store) {
  store.messages.sort((a, b) => (a.time || 0) - (b.time || 0));
  if (store.messages.length > MAX_MESSAGES) store.messages = store.messages.slice(-MAX_MESSAGES);
  writeStoreJson(store);
  const sig = statSig(FILES.store);
  storeCache = sig ? { mtimeMs: sig.mtimeMs, size: sig.size, data: store } : null;
  try { syncStore(store); } catch { /* SQLite 检索层同步失败不影响采集 */ }
}

/* --------------------------------------------------------------- 轮询 */

/** 会话/消息的跳转链接：飞书客户端点开即定位到对应会话。 */
export function messageLink(chatId, messageId, kind) {
  if (!chatId) return '';
  const open = `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`;
  if (kind === 'p2p') return open;
  return messageId ? `${open}&messageId=${encodeURIComponent(messageId)}` : open;
}

function errorInfo() {
  if (!lastError) return null;
  const creds = resolveCredentials();
  return {
    ...lastError,
    applyUrl:
      lastError.kind === 'scope' && creds
        ? `https://open.feishu.cn/app/${creds.appId}/auth?q=${encodeURIComponent('im:message.group_msg,im:chat:readonly')}&op_from=openapi&token_type=tenant`
        : null,
  };
}

/**
 * 拉一轮。config.enabled=false 且 manual=false 时只刷新会话列表不进消息。
 */
async function pollOnce(options = {}) {
  const config = readConfig();
  const manual = options.manual === true;
  const force = options.force === true;
  if (polling) {
    // 手动刷新撞上定时轮询时，等这一轮跑完再跑，别静默跳过
    if (!manual && !force) return { ok: true, skipped: 'busy' };
    try {
      await pollRunning;
    } catch {
      /* 上一轮的错已经记在 lastError 里 */
    }
  }
  if (!config.enabled && !manual) return { ok: true, skipped: 'disabled' };
  polling = true;
  pollRunning = (async () => {
  const store = readStoreFresh();
  // watchAll 会话（模块绑定群 + 闭环通知群）：群里不 @ 我也全量收
  const watchSet = moduleStore.watchAllChats();
  let added = 0;
  const allNewRows = [];
  try {
    const creds = resolveCredentials();
    if (!creds) throw Object.assign(new Error('找不到飞书应用凭证（channels.json 没有 feishu 通道，设置里也没配）'), { code: 99991663 });

    // 用谁的身份证去读：'user' 模式用你的身份能看见全部会话；否则只有机器人所在的会话
    let activeToken = '';
    let scopeNote = '';
    if (config.scope === 'user') {
      activeToken = (await userToken()) || '';
      if (!activeToken) {
        scopeNote = '你的飞书身份还没有登录（或已过期），先用机器人身份收；在设置里点「用我的飞书身份登录」';
        lastError = { message: scopeNote, kind: 'auth' };
      }
    }

    let bot = null;
    try {
      bot = await botInfo();
    } catch (error) {
      // bot info 拿不到不致命：@机器人 的匹配先禁用
      bot = { openId: '', name: '' };
    }

    // 会话列表：机器人所在群 + 手动加的；用户身份下再补一轮私聊
    const listed = await listChats(activeToken, activeToken ? 'group' : '');
    for (const row of listed) {
      const known = store.chats[row.chat_id] || {};
      store.chats[row.chat_id] = {
        ...known,
        name: row.name || known.name || row.chat_id,
        type: row.chat_type === 'p2p' ? 'p2p' : 'group',
        inList: true,
        labels: chatLabels(row, known.labels),
      };
      if (!config.chats[row.chat_id]) config.chats[row.chat_id] = { enabled: true };
    }
    if (activeToken) {
      let dms = [];
      try {
        dms = await listChats(activeToken, 'p2p');
      } catch {
        // 私聊列表拉不到不影响群消息收集
        dms = [];
      }
      for (const row of dms) {
        const known = store.chats[row.chat_id] || {};
        store.chats[row.chat_id] = {
          ...known,
          name: row.name || known.name || row.chat_id,
          type: 'p2p',
          inList: true,
          labels: chatLabels(row, known.labels),
        };
        if (!config.chats[row.chat_id]) config.chats[row.chat_id] = { enabled: true };
      }
    }
    for (const [chatId, value] of Object.entries(config.manualChats)) {
      const known = store.chats[chatId] || {};
      store.chats[chatId] = {
        ...known,
        name: value.name || known.name || chatId,
        type: value.type === 'group' || value.type === 'p2p' ? value.type : known.type || 'p2p',
        inList: false,
        manual: true,
      };
      if (value.enabled !== false && !config.chats[chatId]) config.chats[chatId] = { enabled: true };
    }
    // 私聊没法列出来：从 im-connect 的会话记录里把飞书 chat_id 捡回来
    for (const row of discoverFromImConnect()) {
      const known = store.chats[row.chatId] || {};
      if (!config.manualChats[row.chatId]) {
        config.manualChats[row.chatId] = { enabled: true, name: row.name || known.name || '', type: row.type };
      }
      store.chats[row.chatId] = {
        ...known,
        name: known.name || row.name || row.chatId,
        type: row.type,
        inList: known.inList ?? false,
        manual: true,
      };
      if (config.chats[row.chatId] === undefined) config.chats[row.chatId] = { enabled: true };
    }
    writeConfig(config);

    const userOpenIds = config.matchMe && ownerOpenId() ? [ownerOpenId()] : [];
    const botOpenId = config.matchBot ? bot?.openId || '' : '';
    const now = Date.now();

    // 闭环通知群保障：确认/审阅靠轮询捕获，这个群必须一直在轮询队列里。
    const notifyChat = moduleStore.read().notifyChat;
    let notifyChanged = false;
    if (notifyChat && !store.chats[notifyChat]) {
      // 还没被发现（机器人不在群里或列表没列出来）：手动加入，让它被轮询
      const known = config.manualChats[notifyChat] || {};
      config.manualChats[notifyChat] = {
        ...known,
        enabled: true,
        name: known.name || notifyChat, // 群名拿不到就拿 chatId 兜底
        type: 'group',
      };
      store.chats[notifyChat] = {
        name: known.name || notifyChat,
        type: 'group',
        inList: false,
        manual: true,
      };
      if (!config.chats[notifyChat]) config.chats[notifyChat] = { enabled: true };
      notifyChanged = true;
    }
    if (notifyChanged) writeConfig(config);

    // 用户身份下会话可能上百个，一轮全扫会跑很久还会撞限流：
    // 按「最近有消息优先」排队，每轮只处理一批，游标接着上一轮往下走。
    // 秒级轮询下还要保证活跃群每轮都被采到：最近 ACTIVE_WINDOW_MS 内有消息的会话
    // 直接进批次（不占轮转游标），剩下的空缺由 cursor 轮转的 inactive 会话补满。
    const queue = Object.entries(store.chats)
      .filter(([chatId, chatInfo]) => {
        // watchAll 会话（模块绑定群 / 通知群）强制纳入，其余保持原 enabled 语义
        const forced = watchSet.has(chatId);
        if (!forced) {
          const enabled = config.chats[chatId]?.enabled !== false && (chatInfo.inList || config.manualChats[chatId]);
          if (!enabled) return false;
        }
        if (chatInfo.type === 'p2p' && !config.includeDm) return false;
        return true;
      })
      .map(([chatId, chatInfo]) => ({ chatId, chatInfo }));
    const active = [];
    const rest = [];
    for (const row of queue) {
      if ((row.chatInfo.lastTime || 0) >= now - ACTIVE_WINDOW_MS) active.push(row);
      else rest.push(row);
    }
    // 活跃群按最近活跃排序，先进批次；轮转游标只在 rest（inactive）上走
    active.sort((a, b) => (b.chatInfo.lastTime || 0) - (a.chatInfo.lastTime || 0));
    const cursor = Number(store.cursor || 0) % Math.max(1, rest.length);
    const ordered = rest.slice(cursor).concat(rest.slice(0, cursor));
    const batch = active.slice(0, MAX_CHATS_PER_POLL);
    if (batch.length < MAX_CHATS_PER_POLL) batch.push(...ordered.slice(0, MAX_CHATS_PER_POLL - batch.length));
    // 游标只推进「本轮被轮转到的 inactive 数量」，活跃群不挤占 inactive 的覆盖进度
    const rotated = Math.max(0, batch.length - Math.min(active.length, MAX_CHATS_PER_POLL));
    store.cursor = (cursor + rotated) % Math.max(1, rest.length);

    for (const { chatId, chatInfo } of batch) {
      const backMs = chatInfo.lastTime
        ? (config.backfillHours || 72) * 3600_000
        : Math.min(config.backfillHours || 72, FIRST_BACKFILL_HOURS) * 3600_000;
      const start = chatInfo.lastTime ? chatInfo.lastTime + 1 : Math.max(now - backMs, now - backMs);
      if (Math.floor(start / 1000) >= Math.floor(now / 1000)) continue;

      let items = [];
      try {
        items = await listMessages(chatId, start, now + 60_000, activeToken);
      } catch (error) {
        // 缺权限的群先记下来，UI 好提示去申请，别把整轮轮询打挂
        lastError = classifyError(error);
        store.chats[chatId].error = lastError.message;
        continue;
      }
      store.chats[chatId].error = '';

      let lastTime = chatInfo.lastTime || 0;
      for (const item of items) {
        const time = Number(item.create_time) || 0;
        if (time > lastTime) lastTime = time;
        if (store.messages.some((row) => row.id === item.message_id)) continue;
        if (item.sender?.sender_type === 'app') continue; // 机器人自己发的不收
        if (item.msg_type === 'recalled') continue; // 撤回的不要
        if (item.msg_type === 'system') continue; // 系统通知（入群/改名等）不收
        const rawText = extractText(item);
        const mentions = collectMentions(item, item.msg_type === 'text' ? rawText : '');
        const text = cleanText(rawText, mentions);
        const isDm = item.chat_type === 'p2p';
        const senderId = item.sender?.id || '';
        const isMeMsg = !!ownerOpenId() && senderId === ownerOpenId(); // 自己发的也收（私聊上下文完整），入库即已读+已处理
        // watchAll 会话的群消息全量收（模块绑定群/通知群不 @ 也要），其余群仍只收 @机器人/@我/我发的
        const watch = watchSet.has(chatId) && !isDm;
        if (!isDm && !watch) {
          const ids = mentions.map((row) => row.id);
          const hit = (botOpenId && ids.includes(botOpenId)) || userOpenIds.some((id) => ids.includes(id));
          if (!hit && !isMeMsg) continue; // 我在群里的回复也收（自动关闭/上下文都要用）
        }
        for (const row of mentions) {
          if (row.name) store.people[row.id] = row.name;
        }
        let who = store.people[senderId] || '';
        if (!who && senderId) {
          who = await senderName(senderId, activeToken);
          if (who) store.people[senderId] = who;
        }
        const category = categorise(text);
        const rec = {
          id: item.message_id,
          chatId,
          chatName: chatInfo.name,
          chatType: isDm ? 'p2p' : 'group',
          time,
          msgType: item.msg_type,
          text: String(text).slice(0, 4000),
          senderId: item.sender?.id || '',
          senderType: item.sender?.sender_type || '',
          senderName: store.people[item.sender?.id] || '',
          mentions,
          media: extractMedia(item),
          parentId: String(item.parent_id || ''),
          rootId: String(item.root_id || ''),
          category: category.key,
          read: !!ownerOpenId() && item.sender?.id === ownerOpenId(),
          status: isMeMsg ? 'done' : 'todo', // todo | done（是否已处理）；自己发的算已处理
          watch: watch ? true : undefined, // watchAll 会话的群消息（全量收集，供模块聚合分诊）
          link: messageLink(chatId, item.message_id, isDm ? 'p2p' : 'group'),
        };
        store.messages.push(rec);
        allNewRows.push(rec);
        added++;
      }
      store.chats[chatId].lastTime = lastTime;
    }

    lastError = scopeNote ? { message: scopeNote, kind: 'auth' } : null;
    writeStore(store);
    // 引用/话题原消息补拉必须放在主存档落盘之后：ensureThreadContext 自己「读-改-写」，
    // 若在 writeStore(store) 之前跑，它写进去的 hist 原消息会被本轮 store 的整体回写覆盖掉。
    // 顺带自愈近期仍缺父消息的行（早年被覆盖/推送先入库没补拉的），每轮最多补 12 条。
    try {
      const have = new Set(store.messages.map((m) => m.id));
      const stale = store.messages
        .filter((r) => !r.hist && (r.parentId || r.rootId) && ((r.parentId && !have.has(r.parentId)) || (r.rootId && !have.has(r.rootId))))
        .slice(-12);
      const targets = allNewRows.concat(stale);
      if (targets.length) await ensureThreadContext(targets, activeToken);
    } catch {
      /* 拉被引用原消息失败不影响采集 */
    }
    lastPollAt = Date.now();
    if (afterPollHook) {
      try {
        afterPollHook();
      } catch {
        /* hook 失败不影响采集 */
      }
    }
    return { ok: true, added, chats: Object.keys(store.chats).length };
  } catch (error) {
    lastError = classifyError(error);
    lastPollAt = Date.now();
    // 存档还是要写：会话列表和已收到的进度别丢
    try {
      writeStore(store);
    } catch {
      /* 写不进去就算了 */
    }
    if (manual || force) throw new Error(lastError.message);
    return { ok: false, error: lastError.message };
  } finally {
    polling = false;
    ensureTimer();
  }
  })();
  return pollRunning;
}

/* ------------------------------------------------------ 长连接推送入库 */

// 推送入库串行队列：同一时刻只有一条 ingest 在「读-改-写」存档，
// 避免两条推送同时进来互相覆盖；队列自身永不 reject。
let ingestChain = Promise.resolve();

/**
 * 把消息事件映射成轮询 item 的形状（兼容两种入参）：
 * - 原始事件体：message_id / chat_id / create_time / msg_type / body.content（旧版直连 WS 的形状）；
 * - dsh-feishu 的 feishuChannel.onMessage 拍平形状：
 *   { messageId, chatId, chatType, sender:{id,open_id,sender_type}, text, msgType, mentions,
 *     parentId, rootId, threadId, time }。
 * 拍平形状里没有原始 content（媒体 key 拿不到），文本已抽好，直接回填成 text 消息的 content。
 */
function pushToItem(msg) {
  if (msg && typeof msg.messageId === 'string') {
    const text = typeof msg.text === 'string' ? msg.text : '';
    const msgType = String(msg.msgType || '') || 'text';
    // dsh-feishu 拍平后没有原始 content：富文本正文与图片/文件 key 都拿不到。
    // 这类消息交给 REST 轮询按完整报文入库（去重按 message_id，先入谁的算谁的），
    // 否则媒体附件和富文本正文会因为推送先入库而被去重丢掉。
    if (msgType === 'post' || msgType === 'image' || msgType === 'file' || msgType === 'audio' || msgType === 'media' || msgType === 'sticker') {
      return null;
    }
    return {
      message_id: msg.messageId,
      chat_id: String(msg.chatId || ''),
      chat_type: msg.chatType === 'p2p' ? 'p2p' : 'group',
      create_time: Number(msg.time) || 0,
      msg_type: msgType,
      // 文本消息回填 JSON content；其它类型 extractText 本来就用占位文案
      body: { content: msgType === 'text' ? JSON.stringify({ text }) : '' },
      sender: {
        id: String(msg.sender?.id || msg.sender?.open_id || ''),
        sender_type: String(msg.sender?.sender_type || ''),
      },
      mentions: Array.isArray(msg.mentions) ? msg.mentions : [],
      parent_id: String(msg.parentId || ''),
      root_id: String(msg.rootId || ''),
    };
  }
  const content = typeof msg.content === 'string' ? msg.content : '';
  const sender = msg.sender && typeof msg.sender === 'object' ? msg.sender : {};
  let mentions = Array.isArray(msg.mentions) ? msg.mentions : [];
  // 事件里的 mentions 常是 [{ key, id: { open_id }, name }]；collectMentions 两种都认
  if (!mentions.length && msg.mention) mentions = Array.isArray(msg.mention) ? msg.mention : [];
  return {
    message_id: String(msg.message_id || ''),
    chat_id: String(msg.chat_id || ''),
    chat_type: msg.chat_type === 'p2p' ? 'p2p' : 'group',
    create_time: Number(msg.create_time) || 0,
    msg_type: String(msg.msg_type || ''),
    body: { content },
    sender: {
      id: String(sender.id || sender.open_id || ''),
      sender_type: String(sender.sender_type || ''),
    },
    mentions,
    parent_id: String(msg.parent_id || ''),
    root_id: String(msg.root_id || ''),
  };
}

/**
 * 推送入库后的补全：只补发信人名字（私聊/群里飞书都不带 sender.name）。
 * 轮询按 message_id 去重，不会为已入库的推送消息再补，所以这里尽力补一次。
 * 网络请求都在「读-改-写」之前完成，读和写之间没有 await，不和其它写者互相覆盖；
 * 失败就算了，不影响这条消息，也不冒泡。
 */
async function fillPushedSenderName(rec) {
  if (!rec || !rec.id || !rec.senderId || rec.senderName) return;
  try {
    const token = await collectorToken();
    if (!token) return;
    const who = await senderName(rec.senderId, token);
    if (!who) return;
    const store = readStoreFresh();
    const row = store.messages.find((m) => m.id === rec.id);
    if (!row || row.senderName) return;
    row.senderName = who;
    store.people[rec.senderId] = store.people[rec.senderId] || who;
    writeStore(store);
  } catch {
    /* 补不到名字就留空，界面按 senderId 显示 */
  }
}

// 推送不带群名：每个未知群进程内最多补拉一次会话列表（后台做，不阻塞入库）
const chatNameProbe = new Set();

function backfillChatName(chatId) {
  if (!chatId || chatNameProbe.has(chatId)) return;
  chatNameProbe.add(chatId);
  Promise.resolve()
    .then(() => listChats('', 'group'))
    .then((rows) => {
      const hit = (Array.isArray(rows) ? rows : []).find((row) => row.chat_id === chatId);
      if (!hit || !hit.name) return;
      const store = readStoreFresh();
      const known = store.chats[chatId] || {};
      const before = known.name || '';
      if (before === hit.name) return;
      store.chats[chatId] = { ...known, name: hit.name, type: 'group', inList: true };
      // 已入库的该群消息一起改名（推送时只能用 chatId 兜底）
      for (const row of store.messages) {
        if (row.chatId === chatId && (!row.chatName || row.chatName === chatId || row.chatName === before)) row.chatName = hit.name;
      }
      writeStore(store);
    })
    .catch(() => {
      chatNameProbe.delete(chatId); // 这次没拉到（网络/权限）：下次再来消息还可以再试一次
    });
}

/**
 * 推送消息即时入库（长连接实时采集的主路径）。
 *
 * 与 pollOnce 的规则保持一致：机器人自己发的 / 撤回的 / 系统消息跳过；
 * watchAll 会话（模块绑定群 + 通知群）群消息全量收，其余群只收 @我/@机器人/我发的；
 * 私聊仍受 includeDm 开关控制。返回本次新增条数（0/1）。
 *
 * 归档写入走 readStoreFresh（跨 await 的写者），且先等在跑的轮询结束，
 * 避免轮询「读-await-写」把刚推进来的消息覆盖掉。
 */
export async function ingestPushedMessage(msg) {
  // 兼容旧事件形状（message_id）与 dsh-feishu 的拍平形状（messageId）
  if (!msg || !(msg.message_id || msg.messageId)) return 0;
  const run = async () => {
    const config = readConfig();
    if (!config.enabled) return null;
    try {
      // 轮询进行中：等它落地再改存档，防止最后的整体回写覆盖推送行
      if (polling && pollRunning) {
        try {
          await pollRunning;
        } catch {
          /* 轮询的错不影响推送入库 */
        }
      }
      const item = pushToItem(msg);
      if (!item) return null; // 富文本/媒体消息留给轮询（见 pushToItem）
      const chatId = item.chat_id;
      if (!chatId) return null;
      const store = readStoreFresh();
      if (store.messages.some((row) => row.id === item.message_id)) return null; // 去重：轮询可能先抓到同一条
      if (item.sender.sender_type === 'app') return null; // 机器人自己发的不收
      if (item.msg_type === 'recalled') return null; // 撤回的不要
      if (item.msg_type === 'system') return null; // 系统通知不收
      const isDm = item.chat_type === 'p2p';
      if (isDm && !config.includeDm) return null;

      const watchSet = moduleStore.watchAllChats();
      const senderId = item.sender.id;
      const me = ownerOpenId();
      const isMeMsg = !!me && senderId === me;
      const watch = watchSet.has(chatId) && !isDm;
      // watchAll 会话强制收；其余按 config.chats 的开关（和轮询队列同一语义）
      if (!watch && config.chats[chatId]?.enabled === false) return null;
      if (!isDm && !watch) {
        // 推送里没有 bot open_id：优先用缓存（轮询首轮会填）；缓存还空就在后台拉一次，
        // 不 await —— 这条消息最多等下一轮轮询补，不能让 WS 回调排队等网络。
        if (config.matchBot && !botCache?.openId) {
          Promise.resolve()
            .then(() => botInfo())
            .catch(() => {});
        }
        const botId = config.matchBot ? botCache?.openId || '' : '';
        const userOpenIds = config.matchMe && me ? [me] : [];
        const ids = (item.mentions || []).map((row) => (typeof row.id === 'object' ? row.id?.open_id : row.id)).filter(Boolean);
        const hit = (botId && ids.includes(botId)) || userOpenIds.some((id) => ids.includes(id));
        if (!hit && !isMeMsg) return null;
      }

      const rawText = extractText(item);
      const mentions = collectMentions(item, item.msg_type === 'text' ? rawText : '');
      const text = cleanText(rawText, mentions);
      for (const row of mentions) {
        if (row.name) store.people[row.id] = row.name;
      }
      // 群名推送里没有：从会话缓存取，取不到用 chatId 兜底，并在后台补拉一次会话列表改名
      const knownChat = store.chats[chatId] || {};
      const chatName = knownChat.name || chatId;
      if (!isDm && chatName === chatId) backfillChatName(chatId);
      const category = categorise(text);
      const time = item.create_time;
      const rec = {
        id: item.message_id,
        chatId,
        chatName,
        chatType: isDm ? 'p2p' : 'group',
        time,
        msgType: item.msg_type,
        text: String(text).slice(0, 4000),
        senderId,
        senderType: item.sender.sender_type,
        senderName: store.people[senderId] || '',
        mentions,
        media: extractMedia(item),
        parentId: item.parent_id,
        rootId: item.root_id,
        category: category.key,
        read: !!me && senderId === me,
        status: isMeMsg ? 'done' : 'todo',
        watch: watch ? true : undefined,
        link: messageLink(chatId, item.message_id, isDm ? 'p2p' : 'group'),
      };
      store.messages.push(rec);
      store.chats[chatId] = {
        ...knownChat,
        name: chatName,
        type: isDm ? 'p2p' : 'group',
        lastTime: Math.max(Number(knownChat.lastTime || 0), time),
      };
      writeStore(store);
      return rec;
    } catch {
      return null; // 推送入库失败不冒泡，下一轮轮询仍会补到（去重靠 message_id）
    }
  };
  const task = ingestChain.then(run, run);
  const settled = task.catch(() => null);
  ingestChain = settled;
  const rec = await settled;
  // 补名字在队列外做：读-改-写之间没有 await，不会和轮询/后续推送互相覆盖；也不拖慢入库
  if (rec) fillPushedSenderName(rec);
  // 引用/话题原消息也在队列外补拉（推送先入库时轮询不会再为它补）：失败下一轮轮询自愈
  if (rec && (rec.parentId || rec.rootId)) ensureThreadContext([rec]).catch(() => {});
  return rec ? 1 : 0;
}

/* --------------------------------------------------------------- 定时器 */

function ensureTimer() {
  const config = readConfig();
  const seconds = Number(config.pollSeconds);
  // 秒级优先：pollSeconds 有效（10-3600）就按秒，否则回落到分钟档（默认 5 分钟）
  const useSeconds = Number.isFinite(seconds) && seconds >= 10 && seconds <= 3600;
  const minutes = Math.min(1440, Math.max(1, config.pollMinutes || 5));
  const intervalMs = useSeconds ? Math.round(seconds) * 1000 : minutes * 60_000;
  if (!config.enabled) {
    stopTimer();
    return;
  }
  if (pollTimer && pollTimer.intervalMs === intervalMs) return;
  stopTimer();
  pollTimer = {
    minutes,
    seconds: useSeconds ? Math.round(seconds) : null,
    intervalMs,
    handle: setInterval(
      () => {
        pollOnce().catch(() => {});
      },
      intervalMs,
    ),
  };
  if (pollTimer.handle.unref) pollTimer.handle.unref();
  nextPollAt = Date.now() + intervalMs;
  // 启用状态下先跑一轮，别等整个间隔（秒级档等 8 秒太浪费，直接按间隔的 1/4 且最多 8 秒）
  const warmupMs = useSeconds ? Math.min(8_000, Math.max(1_000, Math.round(intervalMs / 4))) : 8_000;
  setTimeout(
    () => {
      pollOnce().catch(() => {});
    },
    warmupMs,
  ).unref?.();
}

function stopTimer() {
  if (pollTimer) {
    clearInterval(pollTimer.handle);
    pollTimer = null;
  }
  nextPollAt = 0;
}

/* ------------------------------------------------------------ 对外状态 */

/** /state 里的一小份摘要：首页未读角标和搜索用。 */
export function feishuSummary() {
  const config = readConfig();
  const store = readStore();
  const messages = store.messages;
  const meIdForUnread = ownerOpenId();
  // 模块导航角标：按有效模块统计未读（绑定/关键词优先，general 时按 AI 业务线提升）
  const registry = moduleStore.read();
  const enabledModules = registry.modules.filter((m) => m.enabled);
  const modCache = new Map();
  const moduleCounts = {};
  const catCounts = {};
  const chatAgg = {};
  // 单趟遍历：未读 / 待处理 / 分类数 / 会话聚合 / 模块角标一次算完，
  // 避免 2 万条消息被反复 filter/for 5 趟。键的插入顺序与逐趟遍历时一致。
  let unread = 0;
  let todo = 0;
  for (const row of messages) {
    const isMine = row.senderId === meIdForUnread;
    if (!row.read && !isMine) unread += 1;
    if (row.status !== 'done') {
      todo += 1;
      const key = row.category || 'other';
      catCounts[key] = (catCounts[key] || 0) + 1;
    }
    const stamp = Number(row.time || 0);
    const cur = chatAgg[row.chatId];
    if (!cur) {
      chatAgg[row.chatId] = {
        chatId: row.chatId,
        name: row.chatName || (store.chats[row.chatId] && store.chats[row.chatId].name) || row.chatId,
        type: row.chatType || (store.chats[row.chatId] && store.chats[row.chatId].type) || 'group',
        last: stamp,
        unread: row.read ? 0 : 1,
      };
    } else {
      cur.last = Math.max(cur.last, stamp);
      if (!row.read) cur.unread += 1;
    }
    if (row.read || isMine) continue;
    const chatName = row.chatName || (store.chats[row.chatId] && store.chats[row.chatId].name) || '';
    const cacheKey = row.chatId + '|' + chatName;
    let mod = modCache.get(cacheKey);
    if (!mod) {
      mod = moduleStore.moduleOfChat(row.chatId, chatName);
      modCache.set(cacheKey, mod);
    }
    const eff = row.bizAi && mod.id === 'general'
      ? (enabledModules.find((m) => m.id === row.bizAi) || mod)
      : mod;
    moduleCounts[eff.id] = (moduleCounts[eff.id] || 0) + 1;
  }
  const topChats = Object.values(chatAgg)
    .sort((a, b) => b.last - a.last)
    .slice(0, 8);
  return {
    enabled: !!config.enabled,
    unread,
    todo,
    total: messages.length,
    lastPollAt,
    lastError: lastError ? lastError.message : '',
    recent: store.messages.slice(-100),
    categories: catCounts,
    topChats,
    moduleCounts,
  };
}

/** 飞书标签页的完整状态（不含 appSecret）。 */
let threadFixedIds = [];
export function takeThreadFixedIds() {
  const out = threadFixedIds;
  threadFixedIds = [];
  return out;
}

export function allMessages() {
  const saved = readStore();
  return Array.isArray(saved.messages) ? saved.messages : [];
}

/* ------------------------------------------------------ 消息列表服务端分页 */

const ARCHIVE_KEEP_MS = 7 * 86400000;

/** 通知类已读超 7 天自动归档（客户端旧口径，服务端分页必须同源）。 */
function isArchivedRow(row, now) {
  return (row.category || 'other') === 'notice' && !!row.read && now - Number(row.time || 0) > ARCHIVE_KEEP_MS;
}

function clampPageSize(value, fallback = 30, max = 100) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(max, n);
}

/** id → 原始消息行 的索引：引用解析按 id O(1) 命中，不必逐行 find。 */
function messageIndex(messages) {
  const byId = new Map();
  for (const row of messages) {
    if (row && row.id) byId.set(row.id, row);
  }
  return byId;
}

/**
 * 解析一条回复/话题消息引用的原消息（parentId 优先，rootId 兜底），返回展示用快照。
 * 原消息不在库存（还没补拉回来）时返回 undefined，前端就不画引用块。
 */
function quoteOf(row, byId) {
  const pid = row.parentId || row.rootId || '';
  if (!pid || pid === row.id) return undefined;
  const src = byId.get(pid);
  if (!src) return undefined;
  return {
    messageId: src.id,
    senderName: src.senderName || '',
    text: cleanText(src.text, src.mentions).slice(0, 600),
    time: Number(src.time || 0),
    link: src.link || messageLink(src.chatId, src.id, src.chatType),
  };
}

/** 和 feishuState().messages 同一套展示字段补齐，列表分页与旧快照长得一样。 */
function enrichMessageRow(row, store, rules, modOf, enabledModules, byId) {
  const chatName = row.chatName || store.chats[row.chatId]?.name || '';
  // AI 判过的业务线优先，没判过的按会话名关键词兜底
  const eff = row.bizAi ? { key: row.bizAi, label: row.bizLabelAi || row.bizAi } : bizOfChat(chatName, rules);
  // 显式绑定/关键词命中的模块优先；落到 general 时才按 AI 判的业务线提升（私聊场景）
  const mod = modOf(row.chatId, chatName);
  const effMod = row.bizAi && mod.id === 'general'
    ? (enabledModules.find((m) => m.id === row.bizAi) || mod)
    : mod;
  const chatType = row.chatType || store.chats[row.chatId]?.type || 'group';
  const quote = byId ? quoteOf(row, byId) : undefined;
  return {
    ...row,
    chatName,
    chatType,
    text: cleanText(row.text, row.mentions),
    // 私聊的会话名就是对方名字，发信人没解析出来时拿它顶上
    senderName: row.senderName || (chatType === 'p2p' ? store.chats[row.chatId]?.name || '' : ''),
    link: row.link || messageLink(row.chatId, row.id, chatType),
    biz: eff.key,
    bizLabel: eff.label,
    module: effMod.id,
    moduleName: effMod.name,
    ...(quote ? { quote } : {}),
  };
}

/**
 * 消息列表分页查询（服务端唯一口径）：
 * - 过滤：module（moduleOfChat + bizAi 提升，同 feishuState）/ chatId / cat / view / q / sort
 * - view：queue 未处理 | all 全部 | unread 未读 | arch 已归档（通知类已读超 7 天）
 * - 与客户端旧逻辑一致：hist 历史补拉消息只在有搜索词时露面；非归档视图排除已归档
 * - 同人同会话连续、AI 摘要相同的行折叠成一行（dupCount/dupIds），先折叠再分页，total 与列表一致
 * - catCounts/chatCounts：基准 = module + q + 当前 view（排除 cat/chat，因为选分类会清掉会话限定）
 * - viewCounts：基准 = module + q + 当前 cat/chat（排除 view），arch 单独计数
 * summaries 由调用方传入（triageSummaryMap），避免 feishu → triage 循环依赖。
 */
export function queryMessages(input = {}, summaries = {}) {
  const params = input || {};
  const store = readStore();
  const rules = bizRules();
  const registry = moduleStore.read();
  const enabledModules = registry.modules.filter((m) => m.enabled);
  const modCache = new Map();
  const modOf = (chatId, chatName) => {
    const cacheKey = `${chatId}\u0000${chatName}`;
    if (!modCache.has(cacheKey)) modCache.set(cacheKey, moduleStore.moduleOfChat(chatId, chatName));
    return modCache.get(cacheKey);
  };

  const moduleFilter = String(params.module || '');
  const chatFilter = String(params.chatId || '');
  const catFilter = String(params.cat || '');
  const view = ['queue', 'all', 'unread', 'arch'].includes(params.view) ? params.view : 'queue';
  const q = String(params.q || '').trim().toLowerCase();
  const sort = params.sort === 'asc' ? 'asc' : 'desc';
  const now = Date.now();
  const sums = summaries && typeof summaries === 'object' ? summaries : {};
  const byId = messageIndex(store.messages);
  const enrich = (raw) => {
    const row = enrichMessageRow(raw, store, rules, modOf, enabledModules, byId);
    if (params.businessScoped && row.quote) {
      const quoted = byId.get(row.quote.messageId);
      if (!quoted || enrichMessageRow(quoted, store, rules, modOf, enabledModules).module !== moduleFilter) delete row.quote;
    }
    return row;
  };

  // 单条补读：定位消息（事项/待办跳转、阅读窗）时按 id 取一行，不依赖它是否在当前页
  const idFilter = String(params.id || '');
  if (idFilter) {
    const raw = store.messages.find((row) => row && row.id === idFilter);
    const row = raw ? enrich(raw) : null;
    if (!row || (params.businessScoped && row.module !== moduleFilter)) {
      return { ok: true, rows: [], total: 0, page: 0, pageSize: 1, catCounts: {}, chatCounts: {}, viewCounts: {}, catTotal: 0, archCount: 0 };
    }
    const s = sums[row.id];
    const key = s && s.s ? `${row.chatId}|${row.senderId}|${s.s}` : '';
    return { ok: true, rows: [{ ...row, dupKey: key, dupCount: 1, dupIds: [row.id] }], total: 1, page: 0, pageSize: 1, catCounts: {}, chatCounts: {}, viewCounts: {}, catTotal: 0, archCount: 0 };
  }

  // 单趟过滤：先补展示字段（模块/业务线依赖会话名），再做 module/chat/q 这些与视图无关的筛选
  const matched = [];
  for (let idx = 0; idx < store.messages.length; idx++) {
    const raw = store.messages[idx];
    if (!raw) continue;
    if (raw.hist && !q) continue; // 历史补拉的消息平时只当 AI 上下文，搜索时才露面
    const row = enrich(raw);
    if (moduleFilter && (row.module || 'general') !== moduleFilter) continue;
    if (chatFilter && row.chatId !== chatFilter) continue;
    if (q) {
      const sender = row.senderName || (row.mentions && row.mentions[0] && row.mentions[0].name) || '';
      const hay = `${row.text || ''} ${row.chatName || ''} ${sender}`.toLowerCase();
      if (hay.indexOf(q) < 0) continue;
    }
    row.__idx = idx;
    row.__arch = isArchivedRow(row, now);
    matched.push(row);
  }

  const passView = (row, key) => {
    if (key === 'queue') return row.status !== 'done';
    if (key === 'unread') return !row.read && row.status !== 'done';
    return true;
  };
  const matchCat = (row) => !catFilter || (row.category || 'other') === catFilter;
  const matchChat = (row) => !chatFilter || row.chatId === chatFilter;

  const nonArch = matched.filter((row) => !row.__arch);
  const archRows = matched.filter((row) => row.__arch);
  // 已归档是独立视图；选归档时视图固定为「全部」，分类下拉仍按未归档口径计数
  const effView = view === 'arch' ? 'all' : view;

  const catBase = nonArch.filter((row) => passView(row, effView));
  const catCounts = {};
  const chatCounts = {};
  for (const row of catBase) {
    const key = row.category || 'other';
    catCounts[key] = (catCounts[key] || 0) + 1;
    chatCounts[row.chatId] = (chatCounts[row.chatId] || 0) + 1;
  }

  // 状态视图计数：按当前分类/会话范围算（选分类会丢掉会话限定，所以分类下拉不参与）
  const viewBase = nonArch.filter((row) => matchCat(row) && matchChat(row));
  const archBase = archRows.filter((row) => matchCat(row) && matchChat(row));
  const viewCounts = {
    queue: viewBase.filter((row) => passView(row, 'queue')).length,
    all: viewBase.length,
    unread: viewBase.filter((row) => passView(row, 'unread')).length,
    arch: archBase.length,
  };

  // 实际列表：已归档视图只取归档；其它视图取未归档并按 view 过滤
  const listed = (view === 'arch' ? archBase : viewBase).filter((row) => passView(row, view));
  // 先排序（新的在上；asc 反序），再折叠，再分页
  listed.sort(sort === 'asc'
    ? (a, b) => (Number(a.time || 0) - Number(b.time || 0)) || (a.__idx - b.__idx)
    : (a, b) => (Number(b.time || 0) - Number(a.time || 0)) || (b.__idx - a.__idx));

  const collapsed = [];
  for (const row of listed) {
    const s = sums[row.id];
    const key = s && s.s ? `${row.chatId}|${row.senderId}|${s.s}` : '';
    const prev = collapsed[collapsed.length - 1];
    if (key && prev && prev.dupKey === key) {
      prev.dupCount += 1;
      prev.dupIds.push(row.id);
      continue;
    }
    const copy = { ...row, dupKey: key, dupCount: 1, dupIds: [row.id] };
    delete copy.__idx;
    delete copy.__arch;
    collapsed.push(copy);
  }
  const pageSize = clampPageSize(params.pageSize);
  const total = collapsed.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const rawPage = Math.floor(Number(params.page));
  const page = Math.min(Math.max(0, Number.isFinite(rawPage) ? rawPage : 0), pages - 1);
  return {
    ok: true,
    rows: collapsed.slice(page * pageSize, page * pageSize + pageSize),
    total,
    page,
    pageSize,
    catCounts,
    chatCounts,
    viewCounts,
    catTotal: catBase.length,
    archCount: viewCounts.arch,
  };
}

/**
 * 按 id 批量补展示字段（模块/业务线/会话名），保持 store 里的时间顺序。
 * 事项专区用它：只给已分诊的 id 补字段（≤800 条），不必为 2 万条消息整体 enrich。
 */
export function enrichedMessagesByIds(ids) {
  const list = Array.isArray(ids) ? ids : [];
  if (!list.length) return [];
  const store = readStore();
  const rules = bizRules();
  const registry = moduleStore.read();
  const enabledModules = registry.modules.filter((m) => m.enabled);
  const modCache = new Map();
  const modOf = (chatId, chatName) => {
    const cacheKey = `${chatId}\u0000${chatName}`;
    if (!modCache.has(cacheKey)) modCache.set(cacheKey, moduleStore.moduleOfChat(chatId, chatName));
    return modCache.get(cacheKey);
  };
  const want = new Set(list.map(String));
  const byId = messageIndex(store.messages);
  const out = [];
  for (const row of store.messages) {
    if (row && want.has(row.id)) out.push(enrichMessageRow(row, store, rules, modOf, enabledModules, byId));
  }
  return out;
}

async function fetchMessageById(messageId, token) {
  const active = token || (await collectorToken());
  const data = await feishuGet(`/im/v1/messages/${encodeURIComponent(messageId)}`, {}, active);
  return (data && data.items && data.items[0]) || (data && data.message) || null;
}

// 收新消息时把它引用/回复的原消息也拉回库存（hist 上下文），
// 否则 AI 只看到"看下这个问题"这种半句话，判不出要做什么
export async function ensureThreadContext(rows, token) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return [];
  const saved = readStoreFresh();
  const have = new Set(allMessages().map((m) => m.id));
  const want = [];
  for (const row of list) {
    for (const pid of [row.parentId, row.rootId]) {
      if (pid && pid !== row.id && !have.has(pid) && !want.includes(pid)) want.push(pid);
    }
  }
  const addedIds = [];
  for (const pid of want.slice(0, 12)) {
    try {
      const item = await fetchMessageById(pid, token);
      if (!item || !item.message_id) continue;
      const rawText = extractText(item);
      const mentions = collectMentions(item, rawText);
      const text = cleanText(rawText, mentions);
      const cid = item.chat_id || '';
      let who = item.sender && item.sender.id ? saved.people[item.sender.id] || '' : '';
      if (!who && item.sender && item.sender.id) {
        who = await senderName(item.sender.id, token);
        if (who) saved.people[item.sender.id] = who;
      }
      saved.messages.push({
        id: item.message_id,
        chatId: cid,
        chatName: (saved.chats[cid] || {}).name || '',
        chatType: item.chat_type === 'p2p' ? 'p2p' : 'group',
        time: Number(item.create_time) || 0,
        msgType: item.msg_type,
        text: String(text).slice(0, 4000),
        senderId: (item.sender && item.sender.id) || '',
        senderType: (item.sender && item.sender.sender_type) || '',
        senderName: who || '',
        mentions,
        media: extractMedia(item),
        parentId: String(item.parent_id || ''),
        rootId: String(item.root_id || ''),
        category: 'other',
        read: true,
        status: 'done',
        hist: true,
        ctx: true,
        link: messageLink(cid, item.message_id, item.chat_type === 'p2p' ? 'p2p' : 'group'),
      });
      have.add(item.message_id);
      addedIds.push(item.message_id);
    } catch {
      /* 单条拉不到就跳过 */
    }
  }
  if (addedIds.length) {
    saved.messages.sort((a, b) => Number(a.time || 0) - Number(b.time || 0));
    writeStore(saved);
    for (const row of list) {
      if ((row.parentId && have.has(row.parentId)) || (row.rootId && have.has(row.rootId))) {
        if (!threadFixedIds.includes(row.id)) threadFixedIds.push(row.id);
      }
    }
  }
  return addedIds;
}

export function feishuState(options = {}) {
  const withMessages = options.messages !== false;
  const config = readConfig();
  const store = readStore();
  const creds = resolveCredentials();
  const rules = bizRules();
  const meId = config.credentials?.ownerOpenId || ownerOpenId();
  let bot = botCache;
  const meIdForUnread = ownerOpenId();
  const messages = store.messages;
  // 单趟遍历：按 chatId 聚合 count/unread/todo，顺带统计分类与全局未读/待处理。
  // 原来每个会话都 filter 一遍全量 messages（百群 × 2 万条 ≈ 2M 次/请求）。
  const chatAgg = new Map();
  const catCounts = new Map();
  const catTodo = new Map();
  let unread = 0;
  let todoTotal = 0;
  for (const row of messages) {
    let agg = chatAgg.get(row.chatId);
    if (!agg) {
      agg = { count: 0, unread: 0, todo: 0 };
      chatAgg.set(row.chatId, agg);
    }
    agg.count += 1;
    if (!row.read && row.senderId !== meId) agg.unread += 1;
    if (row.status !== 'done') agg.todo += 1;
    if (!row.read && row.senderId !== meIdForUnread) unread += 1;
    const catKey = row.category || 'other';
    catCounts.set(catKey, (catCounts.get(catKey) || 0) + 1);
    if (row.status !== 'done') {
      todoTotal += 1;
      catTodo.set(catKey, (catTodo.get(catKey) || 0) + 1);
    }
  }
  const chats = Object.entries(store.chats).map(([chatId, info]) => {
    const agg = chatAgg.get(chatId) || { count: 0, unread: 0, todo: 0 };
    return {
      chatId,
      name: info.name || chatId,
      type: info.type || 'group',
      labels: Array.isArray(info.labels) ? info.labels : [],
      enabled: config.chats[chatId]?.enabled !== false,
      manual: !!info.manual,
      lastTime: info.lastTime || 0,
      count: agg.count,
      unread: agg.unread,
      todo: agg.todo,
      error: info.error || '',
    };
  });
  chats.sort((a, b) => (b.lastTime || 0) - (a.lastTime || 0));
  // 模块注册表只读一次：400 条消息逐条读盘太浪费
  const registry = moduleStore.read();
  const enabledModules = registry.modules.filter((m) => m.enabled);
  // moduleOfChat 内部也要读一次盘，按 会话+名称 记忆，同一会话只解析一次
  const modCache = new Map();
  const modOf = (chatId, chatName) => {
    const cacheKey = `${chatId}\u0000${chatName}`;
    if (!modCache.has(cacheKey)) modCache.set(cacheKey, moduleStore.moduleOfChat(chatId, chatName));
    return modCache.get(cacheKey);
  };
  return {
    ok: true,
    config: {
      enabled: !!config.enabled,
      scope: config.scope === 'user' ? 'user' : 'bot',
      pollMinutes: config.pollMinutes,
      pollSeconds: Number.isFinite(config.pollSeconds) && config.pollSeconds > 0 ? config.pollSeconds : null,
      matchBot: !!config.matchBot,
      matchMe: !!config.matchMe,
      includeDm: !!config.includeDm,
      backfillHours: config.backfillHours,
      autoTriage: config.autoTriage !== false,
      autoTodo: config.autoTodo !== false,
      triagePreset: config.triagePreset || 'workbench-analyst',
      chats: config.chats,
      manualChats: config.manualChats,
    },
    credentials: creds ? { appId: creds.appId, source: creds.source } : null,
    me: { openId: ownerOpenId(), name: readUser().name || '我' },
    user: userStatus(),
    bot,
    status: {
      lastPollAt,
      nextPollAt,
      unread,
      total: store.messages.length,
      todo: todoTotal,
      categories: CATEGORIES.map((category) => ({
        ...category,
        count: catCounts.get(category.key) || 0,
        todo: catTodo.get(category.key) || 0,
      })),
      bizCounts: store.messages.slice(-400).reduce((acc, row) => {
        const key = row.bizAi || bizOfChat(row.chatName || store.chats[row.chatId]?.name || '', rules).key;
        acc[key] = (acc[key] || 0) + 1;
        return acc;
      }, {}),
      error: errorInfo(),
    },
    chats,
    bizRules: (() => {
      const extra = [];
      const seen = new Set(rules.map((r) => r.key));
      for (const row of store.messages.slice(-400)) {
        const key = row.bizAi || bizOfChat(row.chatName || store.chats[row.chatId]?.name || '', rules).key;
        if (!seen.has(key)) {
          seen.add(key);
          extra.push({ key, label: row.bizLabelAi || key.replace(/^ai:/, ''), match: [] });
        }
      }
      return rules.concat(extra);
    })(),
    // 列表已走 /messages 服务端分页，HTTP 路由可传 { messages: false } 跳过这 400 条的补字段
    messages: !withMessages ? [] : store.messages
      .slice(-400)
      .map((row) => {
        const chatName = row.chatName || store.chats[row.chatId]?.name || '';
        // AI 判过的业务线优先，没判过的按会话名关键词兜底
        const eff = row.bizAi ? { key: row.bizAi, label: row.bizLabelAi || row.bizAi } : bizOfChat(chatName, rules);
        // 显式绑定/关键词命中的模块优先；落到 general 时才按 AI 判的业务线提升（私聊场景）
        const mod = modOf(row.chatId, chatName);
        const effMod = row.bizAi && mod.id === 'general'
          ? (enabledModules.find((m) => m.id === row.bizAi) || mod)
          : mod;
        return {
          ...row,
          text: cleanText(row.text, row.mentions),
          // 私聊的会话名就是对方名字，发信人没解析出来时拿它顶上
          senderName: row.senderName || (row.chatType === 'p2p' ? store.chats[row.chatId]?.name || '' : ''),
          link: row.link || messageLink(row.chatId, row.id, row.chatType),
          biz: eff.key,
          bizLabel: eff.label,
          module: effMod.id,
          moduleName: effMod.name,
        };
      }),
    people: store.people,
    modules: registry,
  };
}

export function saveFeishuConfig(input) {
  const config = saveConfig(input);
  return {
    ok: true,
    config: {
      ...config,
      credentials: config.credentials ? { appId: config.credentials.appId, source: 'config' } : null,
    },
  };
}

export async function pollFeishuNow() {
  const result = await pollOnce({ manual: true, force: true });
  return { ok: true, ...result };
}

/**
 * 改消息状态：read（看过没）/ status（todo 待处理 | done 已处理）。
 * 支持 all / ids[] / chatId / id 四种范围。
 */
export function markFeishuSeen(input) {
  const store = readStoreFresh();
  const body = input || {};
  const nextRead = typeof body.read === 'boolean' ? body.read : true;
  const nextStatus = body.status === 'done' || body.status === 'todo' ? body.status : null;
  const ids = Array.isArray(body.ids) ? new Set(body.ids.map(String)) : null;
  let touched = 0;
  for (const row of store.messages) {
    const inRange = body.all
      ? true
      : ids
        ? ids.has(row.id)
        : typeof body.chatId === 'string'
          ? row.chatId === body.chatId
          : typeof body.id === 'string'
            ? row.id === body.id
            : false;
    if (!inRange) continue;
    let changed = false;
    if (body.read !== undefined && row.read !== nextRead) {
      row.read = nextRead;
      changed = true;
    }
    if (nextStatus && row.status !== nextStatus) {
      row.status = nextStatus;
      if (nextStatus === 'done') row.read = true;
      changed = true;
    }
    if (!body.read && !nextStatus && !row.read) {
      row.read = true;
      changed = true;
    }
    if (changed) touched++;
  }
  writeStore(store);
  return { ok: true, touched };
}

/** 给单条消息打标记（AI 摘要/待办已建等），不动读写状态。 */
export function patchFeishuMessage(id, patch) {
  if (typeof id !== 'string' || !patch || typeof patch !== 'object') return { ok: false, touched: 0 };
  const store = readStoreFresh();
  let touched = 0;
  for (const row of store.messages) {
    if (row.id !== id) continue;
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'id' || key === 'chatId' || key === 'text') continue;
      row[key] = value;
    }
    touched++;
  }
  if (touched) writeStore(store);
  return { ok: true, touched };
}

export function startFeishuCollector() {
  ensureTimer();
}

// 我已在群里/私聊回复过 → 把对应提问消息与挂着的待办自动置为完成。
// 触发：每次采集成功后（afterPoll）。watermark 存 store.autoCloseAt，增量扫我自己的新回复。
export async function autoCloseByMyReplies() {
  const saved = readStoreFresh();
  const me = ownerOpenId();
  if (!me) return { ok: true, closed: 0, todos: 0 };
  let botId = '';
  try {
    const bi = await botInfo();
    botId = (bi && bi.openId) || '';
  } catch {
    /* 拿不到机器人信息就只认 @我 */
  }
  const AUTO_CLOSE_RULE_V = 5;
  let ruleBumped = false;
  if (Number(saved.autoCloseRuleV || 0) !== AUTO_CLOSE_RULE_V) {
    saved.autoCloseAt = 0; // 规则升级：全量重扫一遍我的回复
    saved.autoCloseRuleV = AUTO_CLOSE_RULE_V;
    ruleBumped = true;
  }
  const watermark = Number(saved.autoCloseAt || 0);
  const myRows = (saved.messages || [])
    .filter((m) => m.senderId === me && (m.time || 0) > watermark)
    .sort((a, b) => (a.time || 0) - (b.time || 0));
  const byId = {};
  const byChat = {};
  (saved.messages || []).forEach(function (m) {
    if (m && m.id) byId[m.id] = m;
    if (m && m.chatId) (byChat[m.chatId] = byChat[m.chatId] || []).push(m);
  });
  const todos = readTodos().todos || [];
  const openTodoByMsg = {};
  todos.forEach(function (t) {
    if (!t || t.status === 'done' || t.status === 'cancelled') return;
    const ids = [];
    if (t.source && t.source.messageId) ids.push(t.source.messageId);
    (t.sources || []).forEach(function (s) {
      if (s && s.messageId) ids.push(s.messageId);
    });
    ids.forEach(function (id) {
      openTodoByMsg[id] = true;
    });
  });
  let closedMessages = 0;
  let closedTodos = 0;
  const closeTodoLinks = function (m) {
    todos.forEach(function (t) {
      if (!t || t.status === 'done' || t.status === 'cancelled') return;
      const hit =
        (m.todoId && t.id === m.todoId) ||
        (t.source && t.source.messageId === m.id) ||
        (t.sources || []).some(function (s) {
          return s && s.messageId === m.id;
        });
      if (!hit) return;
      t.status = 'done';
      t.done = true;
      t.completedAt = new Date().toISOString();
      t.updatedAt = t.completedAt;
      closedTodos += 1;
    });
  };
  const closeMessage = function (m, byId2) {
    if (!m || m.senderId === me) return;
    closeTodoLinks(m); // 消息哪怕已处理/是历史补拉，挂着的待办也要跟着关
    if (m.status === 'done' || m.hist) return;
    m.status = 'done';
    m.read = true;
    m.closedBy = byId2;
    closedMessages += 1;
  };
  const lastMyInChat = {};
  myRows.forEach(function (my) {
    const prevMy = Number(lastMyInChat[my.chatId] || 0);
    lastMyInChat[my.chatId] = my.time || 0;
    [my.parentId, my.rootId].filter(Boolean).forEach(function (tid) {
      closeMessage(byId[tid], my.id);
    });
    // 本条回复负责关掉「我上次回复之后、本条之前」这个区间里攒下的提问
    const cands = (byChat[my.chatId] || []).filter(function (m) {
      if (!m || m.senderId === me) return false;
      const t = m.time || 0;
      if (t >= (my.time || 0)) return false;
      if (t <= prevMy && m.chatType !== 'p2p' && !openTodoByMsg[m.id]) return false;
      if ((my.time || 0) - t > 24 * 3600 * 1000) return false;
      if (m.chatType === 'p2p') return true; // 私聊不用 @，对方消息即提问
      if (openTodoByMsg[m.id]) return true; // 挂着未完成待办的提问，答过就关
      return (m.mentions || []).some(function (x) {
        const id = x && x.id && typeof x.id === 'object' ? x.id.open_id : x && x.id;
        return id === me || (botId && id === botId);
      });
    });
    cands.forEach(function (m) {
      closeMessage(m, my.id);
    });
  });
  // 信号二：对方自己确认完成（"好了振鑫"/"收到"/"谢谢"…）→ 关掉 ta 之前的提问与待办
  const CONF_EXACT = /^(嗯+|好的?|好嘞|好滴|好哒|ok|okay|k|收到|谢谢|多谢|感谢|辛苦了?|解决了|搞定|可以了|行了|明白了?|懂了|👍|🙏|thanks|thx)[\s!！~～。,.，哈呀啊呜唔]*$/i;
  const CONF_IN = /(好了|搞定|解决|弄好|改好|恢复好|处理完|办完)/;
  (saved.messages || []).forEach(function (m) {
    if (!m || m.senderId === me || m.hist) return;
    const txt = String(m.text || '').trim();
    if (!txt || txt.length > 40) return;
    if (!CONF_EXACT.test(txt) && !CONF_IN.test(txt)) return;
    const q = (byChat[m.chatId] || [])
      .filter(function (x) {
        if (!x || x.senderId !== m.senderId) return false;
        if ((x.time || 0) >= (m.time || 0)) return false;
        if ((m.time || 0) - (x.time || 0) > 24 * 3600 * 1000) return false;
        if (x.status === 'done') return false;
        if (openTodoByMsg[x.id]) return true;
        return (x.mentions || []).some(function (y) {
          const id = y && y.id && typeof y.id === 'object' ? y.id.open_id : y && y.id;
          return id === me || (botId && id === botId);
        });
      })
      .sort(function (a, b) {
        return (b.time || 0) - (a.time || 0);
      })[0];
    if (q) closeMessage(q, m.id);
  });
  if (myRows.length) saved.autoCloseAt = myRows[myRows.length - 1].time || Date.now();
  if (closedMessages || closedTodos || ruleBumped) writeStore(saved);
  if (closedTodos) saveTodos(todos);
  return { ok: true, closed: closedMessages, todos: closedTodos };
}

let afterPollHook = null;
export function setAfterPoll(fn) {
  afterPollHook = typeof fn === 'function' ? fn : null;
}

export function stopFeishuCollector() {
  stopTimer();
}

/* ------------------------------------------------------- 交给 AI / 草稿 */

const DRAFTS_FILE = path.join(ROOT, 'feishu-drafts.json');

/** im-connect 通道里配的模型/工作目录/预设，给「交给 AI」当默认值。 */
export function assistantConfig() {
  for (const channel of channelList()) {
    if (channel?.platform !== 'feishu') continue;
    const assistant = channel.assistant || {};
    return {
      provider: assistant.provider || '',
      model: assistant.model || '',
      cwd: channel.cwd || '',
      preset: channel.agentPreset || 'standard',
    };
  }
  return { provider: '', model: '', cwd: '', preset: 'standard' };
}

export function readDrafts() {
  const saved = readJson(DRAFTS_FILE, {});
  return Array.isArray(saved.drafts) ? saved.drafts : [];
}

function writeDrafts(drafts) {
  writeJson(DRAFTS_FILE, { drafts: drafts.slice(0, 200) });
}

export function listDrafts() {
  return readDrafts().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export function upsertDraft(draft) {
  const drafts = readDrafts();
  const index = drafts.findIndex((row) => row.id === draft.id);
  if (index >= 0) drafts[index] = { ...drafts[index], ...draft };
  else drafts.unshift(draft);
  writeDrafts(drafts);
  return draft;
}

/** 把收集到的飞书消息拼成给 AI 的提问：带上会话、发信人、上下文。 */
export function buildPrompt(row, note) {
  const lines = [];
  lines.push('这是飞书里@我/私聊我的一条消息，请给出可以直接回复对方的答复。');
  lines.push('');
  lines.push(`会话：${row.chatName || row.chatId}（${row.chatType === 'p2p' ? '私聊' : '群聊'}）`);
  lines.push(`发信人：${row.senderName || row.senderId || '未知'}`);
  if (row.time) lines.push(`时间：${new Date(row.time).toLocaleString('zh-CN')}`);
  lines.push('内容：');
  lines.push(String(row.text || '').slice(0, 4000));
  if (note) {
    lines.push('');
    lines.push('额外要求：');
    lines.push(String(note).slice(0, 2000));
  }
  lines.push('');
  lines.push('请直接给最终答复正文，不要复述我的要求，也不要写「以下是回复」。');
  return lines.join('\n');
}

async function feishuPost(pathname, body, overrideToken) {
  const token = overrideToken || (await getToken());
  const response = await fetch(`${API}${pathname}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const data = await response.json().catch(() => ({}));
  if (data.code !== 0) throw Object.assign(new Error(data.msg || `HTTP ${response.status}`), { code: data.code });
  return data.data || {};
}

/**
 * 发消息用哪个身份：优先「我的身份」（用户态 token，消息显示为本人发出），
 * 没登录或 token 失效才回落机器人身份。返回 { token, asUser }，asUser 用于 UI 提示。
 */
async function senderToken(preferUser) {
  if (preferUser !== false) {
    try {
      const t = await userToken();
      if (t) return { token: t, asUser: true };
    } catch {
      /* 用户身份不可用就回落机器人 */
    }
  }
  return { token: await getToken(), asUser: false };
}

const CATEGORY_COLOR = { bug: 'red', ask: 'blue', need: 'purple', notice: 'turquoise', other: 'grey' };

/**
 * 把草稿发回原消息所在会话。默认以「我的身份」发送（显示为本人发出），未登录时回落机器人。
 * 纯文本消息 + 引用回复：用户身份发不出互动卡片时不至于失败，原消息也能对上。
 */
/** 把飞书接口错误翻成能照做的提示。 */
function explainSendError(error) {
  const message = String((error && error.message) || error || '');
  if (/NOT be out of the chat/i.test(message)) {
    return Object.assign(
      new Error('发送身份不在该会话里：如果用「我的身份」，请确认你本人已加入这个群；如果用机器人身份，需要先把机器人拉进群。'),
      { code: error && error.code },
    );
  }
  return error;
}

/**
 * 把草稿发回原消息所在会话。
 * as：'user' 我的身份 / 'bot' 机器人身份 / 'auto'（默认）先用户后机器人。
 * 显式指定身份时不偷偷换身份，失败把原因原样告诉用户。
 */
export async function sendDraft(id, editedText, options = {}) {
  const drafts = readDrafts();
  const draft = drafts.find((row) => row.id === id);
  if (!draft) throw new Error('草稿不存在');
  const text = String(editedText ?? draft.text ?? '').trim();
  if (!text) throw new Error('草稿是空的，没有可发送的内容');
  const as = ['user', 'bot'].includes(options.as) ? options.as : 'auto';
  const payload = { msg_type: 'text', content: JSON.stringify({ text }), reply_in_thread: draft.chatType !== 'p2p' };
  const pathname = `/im/v1/messages/${encodeURIComponent(draft.messageId)}/reply`;
  let send;
  let data;
  if (as === 'bot') {
    send = { token: await getToken(), asUser: false };
    try {
      data = await feishuPost(pathname, payload, send.token);
    } catch (error) {
      throw explainSendError(error);
    }
  } else if (as === 'user') {
    const token = await userToken();
    if (!token) throw new Error('飞书用户身份未登录或已失效：到「设置」里重新登录，或改选机器人身份发送');
    send = { token, asUser: true };
    try {
      data = await feishuPost(pathname, payload, send.token);
    } catch (error) {
      throw explainSendError(error);
    }
  } else {
    send = await senderToken(true);
    try {
      data = await feishuPost(pathname, payload, send.token);
    } catch (error) {
      // auto 模式：用户身份发不出去（没权限/不在群）就退回机器人身份
      if (!send.asUser) throw explainSendError(error);
      send = { token: await getToken(), asUser: false };
      try {
        data = await feishuPost(pathname, payload, send.token);
      } catch (retryError) {
        throw explainSendError(retryError);
      }
    }
  }
  const updated = { ...draft, text, status: 'sent', sentMessageId: data.message_id || '', sentAsUser: send.asUser, error: null };
  upsertDraft(updated);
  // 发出去就等于处理了
  markFeishuSeen({ id: draft.messageId, status: 'done', read: true });
  return updated;
}

export function discardDraft(id) {
  const drafts = readDrafts();
  const draft = drafts.find((row) => row.id === id);
  if (!draft) return { ok: false, error: '草稿不存在' };
  upsertDraft({ ...draft, status: 'discarded', discardedAt: Date.now() });
  return { ok: true };
}

/* ------------------------------------------------ 交互卡片闭环（dsh-feishu 通道发） */

function cardButton(label, action, value, type) {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: label },
    type: type || 'default',
    behaviors: [{ type: 'callback', value: { action, ...value } }],
  };
}

/**
 * 新待办卡片（通知群）：标题按模块 + 待办正文 + 出处，按钮「去完成 / 忽略」。
 * actionId 带在按钮 value 里，回调由 dsh-feishu 的 feishuChannel.onCardAction 拍平后交给 api.js 分发。
 */
export function loopTodoCard(todo, mod, actionId) {
  const src = todo.source || {};
  const value = { actionId, todoId: todo.id, module: mod.id };
  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: `【${mod.name}】新待办` },
      template: todo.priority === 'P0' ? 'red' : todo.priority === 'P1' ? 'orange' : 'blue',
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: `**${todo.text}**\n优先级 ${todo.priority || 'P2'}${todo.due ? ' · 截止 ' + todo.due : ''}\n来自：${src.chatName || ''} ${src.senderName || ''}\n> ${String(src.quote || '').slice(0, 200)}`,
        },
        {
          tag: 'column_set',
          flex_mode: 'flow',
          columns: [
            { tag: 'column', width: 'auto', elements: [cardButton('去完成', 'go', value, 'primary')] },
            { tag: 'column', width: 'auto', elements: [cardButton('忽略', 'dismiss', { actionId, todoId: todo.id }, 'default')] },
          ],
        },
      ],
    },
  };
}

/**
 * 处理完成卡片（通知群）：AI 答复预览 + 四个验收按钮。
 * 已处理 / 使用AI回答 都是「点按钮即验收发回」；重新处理回 opening；忽略结束。
 * 没有正文时只给「重新处理 / 忽略」，避免点了发空消息。
 */
export function loopDoneCard(action, mod) {
  const answer = String(action.answer || '').trim();
  const value = { actionId: action.id, todoId: action.todoId, module: action.module || '' };
  // 处理完成后卡片只留「查看对话」：跳回原会话看 AI 答复上下文；验收/回复改在工作台做。
  const viewUrl = String(action.sourceLink || '') || 'https://app.feishu.cn';
  const buttons = answer
    ? [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '查看对话' },
          type: 'primary',
          behaviors: [{ type: 'open_url', default_url: viewUrl }],
        },
      ]
    : [
        cardButton('重新处理', 'reopen', value, 'primary'),
        cardButton('忽略', 'dismiss', value, 'default'),
      ];
  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: {
      title: { tag: 'plain_text', content: answer ? `【${mod.name}】处理完成` : `【${mod.name}】这一轮没有产出正文` },
      template: answer ? 'green' : 'orange',
    },
    body: {
      elements: [
        { tag: 'markdown', content: answer ? String(answer).slice(0, 2500) : '会话跑完了，但没有可用的答复正文。可以点「重新处理」再开一轮。' },
        {
          tag: 'markdown',
          content: answer ? '点「查看对话」回原会话看上下文；验收 / 回复请在工作台待办里操作。' : '',
        },
        { tag: 'column_set', flex_mode: 'flow', columns: buttons.map((button) => ({ tag: 'column', width: 'auto', elements: [button] })) },
      ].filter((element) => element.tag !== 'markdown' || element.content),
    },
  };
}

/**
 * 验收通过后把答复发回原会话（用采集 bot 的身份，它本来就在原群里）。
 * - 群聊：reply 源消息，文本里 `<at user_id="ou_xxx"></at>` @ 原发信人；
 * - 私聊：按 open_id 直接发；拿不到 open_id 时退回按 chat_id 发；
 * - 群聊源消息已不在（撤回/过期）时退回按 chat_id 直发。
 * 返回 { messageId, mode }。
 */
export async function sendBackToSource(target, text, options = {}) {
  const body = String(text || '').trim();
  if (!body) throw new Error('答复正文是空的，不能发回');
  const chatId = String(target?.chatId || '');
  const messageId = String(target?.messageId || '');
  const senderId = String(target?.senderId || '');
  const chatType = target?.chatType === 'p2p' ? 'p2p' : 'group';
  const send = await senderToken(options.preferUser);
  const post = (pathname, payload) => feishuPost(pathname, payload, send.token);
  if (chatType === 'p2p') {
    if (senderId) {
      const data = await post('/im/v1/messages?receive_id_type=open_id', {
        receive_id: senderId,
        msg_type: 'text',
        content: JSON.stringify({ text: body }),
      });
      return { messageId: data.message_id || '', mode: 'p2p-open-id', asUser: send.asUser };
    }
    if (chatId) {
      const data = await post('/im/v1/messages?receive_id_type=chat_id', {
        receive_id: chatId,
        msg_type: 'text',
        content: JSON.stringify({ text: body }),
      });
      return { messageId: data.message_id || '', mode: 'p2p-chat-id', asUser: send.asUser };
    }
    throw new Error('私聊来源缺 open_id / chatId，无法发回');
  }
  // 群聊：飞书 text 消息的 @ 语法是 <at user_id="ou_xxx"></at>
  const content = JSON.stringify({ text: senderId ? `<at user_id="${senderId}"></at> ${body}` : body });
  if (messageId) {
    try {
      const data = await post(`/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
        msg_type: 'text',
        content,
        reply_in_thread: false,
      });
      return { messageId: data.message_id || '', mode: 'group-reply', asUser: send.asUser };
    } catch (error) {
      if (!chatId) throw error; // 没有 chatId 可退：原样报错
    }
  }
  if (chatId) {
    const data = await post('/im/v1/messages?receive_id_type=chat_id', {
      receive_id: chatId,
      msg_type: 'text',
      content,
    });
    return { messageId: data.message_id || '', mode: 'group-chat', asUser: send.asUser };
  }
  throw new Error('群聊来源缺 chatId，无法发回');
}

