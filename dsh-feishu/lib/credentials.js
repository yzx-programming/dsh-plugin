/**
 * 飞书 app 凭证与对话桥配置的本地存储。
 *
 * 文件：`~/.dsh/dsh-feishu/config.json`，形状
 *   { appId, appSecret, bridge: { defaultPreset, defaultCwd, defaultProvider,
 *     defaultModel, defaultReasoningEffort, chats: {...}, ... } }
 * appSecret 只留在本机，HTTP 接口一律只回状态、不回显它。
 *
 * 每个函数都接受可选的第二个参数 root（插件数据目录），默认取
 * `~/.dsh/dsh-feishu`；测试用它把读写引到临时目录，不碰真实凭证。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 默认插件数据目录：~/.dsh/dsh-feishu。 */
export function dataRoot() {
  return path.join(os.homedir(), '.dsh', 'dsh-feishu');
}

/** 凭证文件路径；root 缺省为 {@link dataRoot}。 */
export function configPath(root = dataRoot()) {
  return path.join(root, 'config.json');
}

/**
 * 读取整个 config.json（含 appId/appSecret 与 bridge 段），坏文件当空对象。
 * 只供本插件内部读配置用，HTTP 接口不回显它（secret 除外，它是写接口的输入）。
 */
export function readConfig(root = dataRoot()) {
  try {
    const raw = fs.readFileSync(configPath(root), 'utf8');
    const data = JSON.parse(raw);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

/** 把字符串字段去空白；非字符串一律当空（读配置时宽松处理）。 */
function readString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 对话桥里每个群可覆盖的字符串字段（preset/cwd + 模型路由 + 云文档文件夹 + 经验库模块）。 */
const CHAT_FIELDS = ['preset', 'cwd', 'provider', 'model', 'reasoningEffort', 'docFolder', 'experienceModule'];

/** 默认设置的输入键 → config.json 里 bridge 段的键。 */
const DEFAULT_FIELDS = {
  defaultPreset: 'defaultPreset',
  defaultCwd: 'defaultCwd',
  defaultProvider: 'defaultProvider',
  defaultModel: 'defaultModel',
  defaultReasoningEffort: 'defaultReasoningEffort',
  defaultDocFolder: 'defaultDocFolder',
  docFolder: 'defaultDocFolder', // 前端简写：defaults.docFolder 与 defaultDocFolder 等价
};

/** 布尔开关：bridge 段里的字段名，缺省值由读取逻辑自己决定。 */
const TOGGLE_FIELDS = [
  'streaming',
  'streamDeltas',
  'showToolStatus',
  'approval',
  'questions',
  'sendDeliverables',
  'mdAsDoc',
  'defaultAsDoc',
  'experience',
  'experienceRecord',
];

/**
 * 读取对话桥配置（config.json 的 bridge 段）。
 *
 * 形状：
 *   bridge: {
 *     defaultPreset: 'standard',
 *     defaultCwd: '',
 *     defaultProvider: '', defaultModel: '', defaultReasoningEffort: '',
 *     chats: { '<chatId 或 sessionKey>': { preset?, cwd?, provider?, model?, reasoningEffort?,
 *                                          asDoc?: boolean, docFolder?: string } },
 *     streaming: true,        // CardKit 原生流式卡片（打字机效果，默认开；false 走整卡 patch）
 *     streamDeltas: true,     // 用 agent/assistant-stream 逐字增量渲染（默认开）
 *     showToolStatus: false,  // 在答复末尾追加「🔧 执行命令…」（默认关）
 *     approval: true,         // 权限请求发飞书卡片（默认开）
 *     questions: true,        // ask_user_question 转发到话题、卡片/文本回答（默认开）
 *     sendDeliverables: true, // 是否给飞书桥会话注册 feishu_send_file（按需发文件，默认开）
 *     defaultAsDoc: false,    // 各群默认是否把 .md 先转成飞书云文档（默认关）
 *     defaultDocFolder: '',   // 云文档默认建到哪个文件夹（folder_token；空 = 机器人空间根目录）
 *     mdAsDoc: false,         // 旧字段：defaultAsDoc 的兼容回落（默认关）
 *     experience: true,       // @bot 对话前召回历史经验注入 prompt（默认开；工作台注入 resolver 后才生效）
    experienceRecord: true, // @bot 回答定稿后沉淀进经验库（默认开；≥80 字才记，工作台注入 recorder 后才生效）
 *     maxImages: 4            // 同一消息最多入会话的图片数（默认 4，超出只给文本提示）
 *   }
 * 字段缺失或类型不对一律回退默认值，不抛错；模型字段为空字符串表示「未指定」。
 */
export function readBridgeConfig(root = dataRoot()) {
  const data = readConfig(root);
  const bridge = data?.bridge && typeof data.bridge === 'object' && !Array.isArray(data.bridge) ? data.bridge : {};
  const chats = {};
  const source = bridge.chats && typeof bridge.chats === 'object' && !Array.isArray(bridge.chats) ? bridge.chats : {};
  for (const [key, value] of Object.entries(source)) {
    if (!key || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const entry = {};
    for (const field of CHAT_FIELDS) {
      const text = readString(value[field]);
      if (text) entry[field] = text;
    }
    // asDoc 必须真布尔才收（'true' 字符串之类一律丢弃，按「跟随默认」处理）。
    if (typeof value.asDoc === 'boolean') entry.asDoc = value.asDoc;
    if (Object.keys(entry).length) chats[key] = entry;
  }
  const maxImages = Math.floor(Number(bridge.maxImages));
  return {
    defaultPreset: readString(bridge.defaultPreset) || 'standard',
    defaultCwd: readString(bridge.defaultCwd),
    defaultProvider: readString(bridge.defaultProvider),
    defaultModel: readString(bridge.defaultModel),
    defaultReasoningEffort: readString(bridge.defaultReasoningEffort),
    defaultDocFolder: readString(bridge.defaultDocFolder),
    chats,
    streaming: bridge.streaming !== false,
    streamDeltas: bridge.streamDeltas !== false,
    showToolStatus: bridge.showToolStatus === true,
    approval: bridge.approval !== false,
    questions: bridge.questions !== false,
    // AI 生成文件按需发飞书：sendDeliverables 控制是否注册 feishu_send_file（默认开）；
    // defaultAsDoc 是工具省略 as_doc 时的默认值：显式布尔优先，未配置时回落旧字段 mdAsDoc。
    sendDeliverables: bridge.sendDeliverables !== false,
    defaultAsDoc: typeof bridge.defaultAsDoc === 'boolean' ? bridge.defaultAsDoc : bridge.mdAsDoc === true,
    mdAsDoc: bridge.mdAsDoc === true,
    // 经验召回：@bot 对话前按正文召回历史经验注入 prompt（默认开；resolver 未注入时自然不生效）
    experience: bridge.experience !== false,
    // 经验沉淀：回答定稿后交工作台写经验库（默认开；recorder 未注入时自然不生效）
    experienceRecord: bridge.experienceRecord !== false,
    // 图片成本高：0 或非法值也回落到默认 4；上限由宿主附件策略再校验。
    maxImages: Number.isFinite(maxImages) && maxImages > 0 ? maxImages : 4,
  };
}

/** 原子写 JSON：同目录临时文件 + rename，避免并发写留下半截配置。 */
function writeJsonAtomic(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.config.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* 清理失败不影响原始错误 */
    }
    throw error;
  }
}

/**
 * 写入对话桥配置（只改 config.json 的 bridge 段，凭证与其它字段原样保留）。
 *
 * patch 形状（字段都可省略；字符串去空白后为空表示「清除该项」）：
 *   {
 *     defaults: { defaultPreset?, defaultCwd?, defaultProvider?, defaultModel?, defaultReasoningEffort?,
 *                 docFolder? (→ defaultDocFolder), asDoc? (布尔 → defaultAsDoc) },
 *     chats: { '<chatId>': { preset?, cwd?|workspace?, provider?, model?, reasoningEffort?,
 *                            asDoc? (布尔), docFolder? } | null },
 *     toggles: { streaming?, streamDeltas?, showToolStatus?, approval?, questions?,
 *                sendDeliverables?, mdAsDoc?, defaultAsDoc? }, // 布尔开关
 *     limits: { maxImages? }   // 数值上限（null 清除）
 *   }
 *
 * chats 按 chatId 合并：给 null 或全部清空表示删除该群覆盖；没提到的群
 * （含按话题 sessionKey 存的条目）保持不变。类型不对、cwd 不是绝对路径时
 * 抛错，调用方转成 HTTP 400。返回写后的 readBridgeConfig 结果。
 */
export function writeBridgeConfig(patch, root = dataRoot()) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('配置必须是对象');
  const data = readConfig(root);
  const sourceBridge =
    data.bridge && typeof data.bridge === 'object' && !Array.isArray(data.bridge) ? data.bridge : {};
  const bridge = { ...sourceBridge };

  const defaults = patch.defaults;
  if (defaults !== undefined && defaults !== null) {
    if (typeof defaults !== 'object' || Array.isArray(defaults)) throw new Error('defaults 必须是对象');
    for (const [inputKey, storedKey] of Object.entries(DEFAULT_FIELDS)) {
      if (!(inputKey in defaults)) continue;
      const raw = defaults[inputKey];
      if (raw !== undefined && raw !== null && typeof raw !== 'string') {
        throw new Error(inputKey + ' 必须是字符串');
      }
      const text = readString(raw);
      if (storedKey === 'defaultCwd' && text && !path.isAbsolute(text)) {
        throw new Error('工作区路径必须是绝对路径：' + text);
      }
      if (text) bridge[storedKey] = text;
      else delete bridge[storedKey];
    }
    // 默认是否转云文档：显式布尔才收，null/undefined 清除（回落旧字段 mdAsDoc）。
    // 写 false 时顺手清掉旧字段 mdAsDoc，保证配置页关掉后旧配置不会把它重新打开。
    if ('asDoc' in defaults || 'defaultAsDoc' in defaults) {
      const rawAsDoc = 'asDoc' in defaults ? defaults.asDoc : defaults.defaultAsDoc;
      if (rawAsDoc === undefined || rawAsDoc === null) delete bridge.defaultAsDoc;
      else if (typeof rawAsDoc !== 'boolean') throw new Error('defaults.asDoc 必须是布尔值');
      else {
        bridge.defaultAsDoc = rawAsDoc;
        if (rawAsDoc === false) delete bridge.mdAsDoc;
      }
    }
  }

  const chatsPatch = patch.chats;
  if (chatsPatch !== undefined && chatsPatch !== null) {
    if (typeof chatsPatch !== 'object' || Array.isArray(chatsPatch)) throw new Error('chats 必须是对象');
    const chats =
      bridge.chats && typeof bridge.chats === 'object' && !Array.isArray(bridge.chats) ? { ...bridge.chats } : {};
    for (const [chatId, raw] of Object.entries(chatsPatch)) {
      const key = String(chatId || '').trim();
      if (!key) throw new Error('群 chatId 不能为空');
      if (raw === null || raw === undefined) {
        delete chats[key];
        continue;
      }
      if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('群 ' + key + ' 的设置必须是对象');
      // workspace 是 cwd 的前端别名（工作区下拉存 path）。
      const value = raw.cwd === undefined && raw.workspace !== undefined ? { ...raw, cwd: raw.workspace } : raw;
      const entry = {};
      for (const field of CHAT_FIELDS) {
        const input = value[field];
        if (input !== undefined && input !== null && typeof input !== 'string') {
          throw new Error('群 ' + key + ' 的 ' + field + ' 必须是字符串');
        }
        const text = readString(input);
        if (field === 'cwd' && text && !path.isAbsolute(text)) {
          throw new Error('群 ' + key + ' 的工作区路径必须是绝对路径：' + text);
        }
        if (text) entry[field] = text;
      }
      // 每群「是否转云文档」：显式布尔（true/false）才收；null/undefined 表示跟随默认。
      if ('asDoc' in value && value.asDoc !== undefined && value.asDoc !== null) {
        if (typeof value.asDoc !== 'boolean') throw new Error('群 ' + key + ' 的 asDoc 必须是布尔值');
        entry.asDoc = value.asDoc;
      }
      if (Object.keys(entry).length) chats[key] = entry;
      else delete chats[key];
    }
    if (Object.keys(chats).length) bridge.chats = chats;
    else delete bridge.chats;
  }

  // 布尔开关（streaming / streamDeltas / showToolStatus / approval / questions /
  // sendDeliverables / mdAsDoc）：显式传给的值必须是布尔。
  // 注意：现在的配置页只会传 streaming；其余开关保留接口，写 false 会落盘，读时按默认语义处理。
  const toggles = patch.toggles;
  if (toggles !== undefined && toggles !== null) {
    if (typeof toggles !== 'object' || Array.isArray(toggles)) throw new Error('toggles 必须是对象');
    for (const field of TOGGLE_FIELDS) {
      if (!(field in toggles)) continue;
      const raw = toggles[field];
      if (raw === undefined || raw === null) {
        delete bridge[field];
        continue;
      }
      if (typeof raw !== 'boolean') throw new Error(field + ' 必须是布尔值');
      bridge[field] = raw;
    }
  }

  // 数值上限：maxImages（同一消息最多入会话的图片数）。null 清除，非法值拒绝。
  const limits = patch.limits;
  if (limits !== undefined && limits !== null) {
    if (typeof limits !== 'object' || Array.isArray(limits)) throw new Error('limits 必须是对象');
    if ('maxImages' in limits) {
      const raw = limits.maxImages;
      if (raw === undefined || raw === null) {
        delete bridge.maxImages;
      } else {
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 1 || value > 20 || !Number.isInteger(value)) {
          throw new Error('maxImages 必须是 1~20 的整数');
        }
        bridge.maxImages = value;
      }
    }
  }

  if (Object.keys(bridge).length) data.bridge = bridge;
  else delete data.bridge;
  writeJsonAtomic(configPath(root), data);
  return readBridgeConfig(root);
}

/**
 * 读取凭证：appId 与 appSecret 都非空才返回对象，否则 null。
 * 文件缺失、JSON 坏掉、字段类型不对一律当作未配置，不抛错。
 */
export function readCreds(root = dataRoot()) {
  const data = readConfig(root);
  const appId = typeof data?.appId === 'string' ? data.appId.trim() : '';
  const appSecret = typeof data?.appSecret === 'string' ? data.appSecret.trim() : '';
  if (!appId || !appSecret) return null;
  return { appId, appSecret };
}

/**
 * 写入凭证：两项都必须是字符串（去空白后非空），否则抛错。
 * 目录不存在就建；先写同目录临时文件再 rename，避免半截文件。
 */
export function writeCreds(creds, root = dataRoot()) {
  const appId = typeof creds?.appId === 'string' ? creds.appId.trim() : '';
  const appSecret = typeof creds?.appSecret === 'string' ? creds.appSecret.trim() : '';
  if (!appId) throw new Error('缺少 appId');
  if (!appSecret) throw new Error('缺少 appSecret');
  // 合并写：config.json 里还有 bridge 段等配置，不能因为改凭证被冲掉。
  const merged = { ...readConfig(root), appId, appSecret };
  writeJsonAtomic(configPath(root), merged);
  return { appId, appSecret };
}

/**
 * 清除凭证（文件不存在也算成功）。
 * 只删 appId/appSecret，保留 bridge 等配置；删空了就连文件一起删。
 */
export function clearCreds(root = dataRoot()) {
  const file = configPath(root);
  const rest = readConfig(root);
  delete rest.appId;
  delete rest.appSecret;
  try {
    if (Object.keys(rest).length === 0) {
      fs.rmSync(file, { force: true });
      return;
    }
    writeJsonAtomic(file, rest);
  } catch {
    /* 写失败按已清除处理，下次 readCreds 会当作未配置 */
  }
}
