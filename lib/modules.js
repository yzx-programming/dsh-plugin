/**
 * 业务模块注册表（热插拔核心）。
 * 配置驱动：modules.json 每次调用现读，改配置即生效，无需重启。
 * 路由四级：显式 chats 绑定 > 手动群分类（group-classes.json） > 会话名关键词 > general；
 * 群归属默认由「群分类 → 模块」映射决定，module.chats 只剩旧数据兼容（不再在界面上手动绑）。
 * 私聊另有 AI biz + sticky 绑定。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// 与 group-classes.js 互相 import（它种子读 moduleStore，本文件路由读 groupClassStore）。
// 两边都只在调用期访问对方绑定，顶层不做任何读取，避免求值期循环依赖。
import { createGroupClassStore, groupClassStore } from './group-classes.js';
import { normalizeHm } from './dates.js';
import { bumpRevision } from './store.js';

const DEFAULT_ROOT = path.join(os.homedir(), '.dsh', 'ai-workbench');
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

// 种子：与 feishu.js DEFAULT_BIZ_RULES 对齐；qhr/msg 挂现成宿主预设。
// general 是 catch-all 正式业务线：不绑群、不 watchAll，靠路由 fallback 收未分类消息，排最后。
const SEED = [
  { id: 'qhr', name: 'QHR', match: ['qhr'], preset: 'qhr-issue', watchAll: true, loop: true },
  { id: 'msg', name: '消息中台', match: ['消息中台', '消息中心', '消息平台'], preset: 'quectel-platform', watchAll: false, loop: false },
  { id: 'todo', name: '待办中台', match: ['待办中台', '待办平台'], preset: 'quectel-platform', watchAll: false, loop: false },
  { id: 'qmi', name: 'Q蜜', match: ['q蜜', 'qmi'], preset: '', watchAll: false, loop: false },
  { id: 'lr700a', name: 'LR700A', match: ['lr700'], preset: '', watchAll: false, loop: false },
  { id: 'general', name: '通用', match: [], preset: '', watchAll: false, loop: false, order: 99 },
];
const GENERAL = { id: 'general', name: '通用', match: [], preset: '', watchAll: false, loop: false, order: 99 };

function seededRegistry() {
  return normalize({
    modules: SEED.map((s, i) => blank(s.id, s.name, { ...s, order: Number.isFinite(s.order) ? s.order : i + 1 })),
  });
}

function blank(id, name, extra) {
  return {
    id, name, enabled: true, order: 0, match: [], chats: [],
    watchAll: false, preset: '', triagePreset: '', provider: '', model: '', cwd: '',
    // 闭环开会话优先落在该工作区（cwd 只作回落：create 不允许 workspaceId 与 cwd 同传）
    workspaceId: '',
    autoTodo: true, items: true, loop: false, ...extra,
  };
}

function normalize(reg) {
  const modules = (Array.isArray(reg.modules) ? reg.modules : [])
    .filter((m) => m && ID_RE.test(String(m.id || '')))
    .map((m, i) => ({
      ...blank(m.id, String(m.name || m.id)),
      ...m,
      order: Number.isFinite(m.order) ? m.order : i + 1,
      match: (Array.isArray(m.match) ? m.match : []).map((s) => String(s).toLowerCase()).filter(Boolean),
      chats: [...new Set((Array.isArray(m.chats) ? m.chats : []).map(String).filter(Boolean))],
      enabled: m.enabled !== false,
      workspaceId: typeof m.workspaceId === 'string' ? m.workspaceId : (m.workspaceId == null ? '' : String(m.workspaceId)),
    }));
  modules.sort((a, b) => a.order - b.order);
  // 每日晨报（规则拼接主动推送飞书通知群）：默认开启，默认 09:00；briefLastDay 记录已发日期（幂等）
  return {
    version: 1,
    notifyChat: String(reg.notifyChat || ''),
    p2pRouting: reg.p2pRouting === 'keyword' ? 'keyword' : 'ai',
    briefEnabled: reg.briefEnabled !== false,
    briefTime: normalizeHm(reg.briefTime, '09:00'),
    briefLastDay: typeof reg.briefLastDay === 'string' ? reg.briefLastDay.slice(0, 10) : '',
    briefCardMessageId: typeof reg.briefCardMessageId === 'string' ? reg.briefCardMessageId : '',
    // 晚间收尾卡（21:30 汇总今天完成/未完成，按钮推到明天或完成）：默认开启，与晨报各自幂等
    eodEnabled: reg.eodEnabled !== false,
    eodTime: normalizeHm(reg.eodTime, '21:30'),
    eodLastDay: typeof reg.eodLastDay === 'string' ? reg.eodLastDay.slice(0, 10) : '',
    eodCardMessageId: typeof reg.eodCardMessageId === 'string' ? reg.eodCardMessageId : '',
    modules,
  };
}

export function createModuleStore(root = DEFAULT_ROOT, options = {}) {
  const file = path.join(root, 'modules.json');
  // 手动群分类来源：默认用宿主单例；临时根（测试/多实例）用同根的分类库，
  // 绝不读写真实 ~/.dsh。懒创建：导入期不碰对方，避开与 group-classes.js 的循环依赖。
  let classStore = options.groupClasses || null;
  function classStoreOf() {
    if (!classStore) classStore = root === DEFAULT_ROOT ? groupClassStore : createGroupClassStore(root);
    return classStore;
  }
  // 每个 store 实例各自缓存（测试用临时目录多实例，不能串），键为 mtimeMs+size。
  // 命中时直接返回上次 normalize 的结果：moduleOfChat/isWatchAll/watchAllChats 被轮询高频调用。
  let cache = null;
  function statSig() {
    try {
      const st = fs.statSync(file);
      return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return null;
    }
  }
  function read() {
    const sig = statSig();
    if (cache && sig && cache.mtimeMs === sig.mtimeMs && cache.size === sig.size) return cache.data;
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 首次 / 半截文件 */ }
    if (!raw || !Array.isArray(raw.modules)) {
      if (!sig) {
        // 文件不存在：用种子兜底建库
        const seeded = seededRegistry();
        write(seeded);
        return seeded;
      }
      // 文件在但解析不出 modules（半截/脏数据）：沿用旧缓存，别把种子覆盖到用户配置上
      if (cache) return cache.data;
      const seeded = seededRegistry();
      write(seeded);
      return seeded;
    }
    // 存量迁移：老 modules.json 只有五条业务线，补一条 general（catch-all 正式业务线）。
    // general 是路由兜底，必须一直在册，所以缺了就补；已有（含用户自建）不覆盖。
    let migrated = false;
    if (!raw.modules.some((m) => m && m.id === 'general')) {
      raw.modules.push(blank(GENERAL.id, GENERAL.name, { ...GENERAL }));
      migrated = true;
    }
    const data = normalize(raw);
    if (migrated) {
      try {
        write(data); // 落盘，后续直接读盘命中（api/客户端/轮询看到同一份）
        return cache ? cache.data : data;
      } catch { /* 只读目录/写失败：本次仍按迁移后的内存数据返回，下次再试 */ }
    }
    const after = statSig() || sig;
    cache = { mtimeMs: after.mtimeMs, size: after.size, data };
    return data;
  }
  function write(reg) {
    fs.mkdirSync(root, { recursive: true });
    const tmp = file + '.tmp';
    const data = normalize(reg);
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, file);
    } catch (error) {
      cache = null; // 写失败：内存里可能已被就地改过，清缓存强制下次从盘重读
      throw error;
    }
    const sig = statSig();
    cache = sig ? { mtimeMs: sig.mtimeMs, size: sig.size, data } : null;
    bumpRevision('modules');
  }
  function save(reg) { write(reg); return read(); }
  function saveModule(input) {
    const id = String(input?.id || '');
    if (!ID_RE.test(id)) throw new Error('模块 id 只能是小写字母/数字/下划线/连字符');
    const reg = read();
    const idx = reg.modules.findIndex((m) => m.id === id);
    const merged = { ...(idx >= 0 ? reg.modules[idx] : blank(id, String(input.name || id))), ...input, id };
    if (idx >= 0) reg.modules[idx] = merged; else reg.modules.push(merged);
    write(reg);
    return read().modules.find((m) => m.id === id);
  }
  function removeModule(id) {
    const reg = read();
    reg.modules = reg.modules.filter((m) => m.id !== id);
    write(reg);
    return { ok: true };
  }
  function moduleOfChat(chatId, chatName) {
    const reg = read();
    const list = reg.modules.filter((m) => m.enabled);
    const id = String(chatId);
    const byChat = list.find((m) => m.chats.includes(id));
    if (byChat) return byChat;
    // 手动群分类优先于关键词：用户明确指定的分类映射到哪个模块就归哪个模块。
    // 只有命中的模块存在且启用才算数，否则继续走关键词（分类失效不吞消息）。
    const viaClass = classStoreOf().moduleOfChatViaClass(id);
    if (viaClass) {
      const byClass = list.find((m) => m.id === viaClass);
      if (byClass) return byClass;
    }
    const text = String(chatName || '').toLowerCase();
    if (text) {
      const byName = list.find((m) => m.match.some((token) => text.includes(token)));
      if (byName) return byName;
    }
    // fallback 优先用注册表里的 general（和导航/统计同一份配置），没有才用内置兜底
    const general = list.find((m) => m.id === 'general');
    if (general) return general;
    return { ...GENERAL, enabled: true, match: [], chats: [], autoTodo: true, items: false };
  }
  /**
   * 映射到某模块的群：group-classes.json 里 assign[chatId] → 分类，分类的 moduleId 等于 moduleId。
   * 未分类 / 通用分类 / 指向已删分类的群都不算（它们走路由 fallback）。返回值去重且稳定排序。
   */
  function mappedChatsOf(moduleId) {
    const key = String(moduleId || '');
    if (!key) return [];
    const store = classStoreOf();
    let data = null;
    try {
      data = store.read();
    } catch (error) {
      return []; // 分类库读不出来不影响模块本身（只是没有映射群）
    }
    if (!data || !Array.isArray(data.classes)) return [];
    const mapped = new Set(
      data.classes.filter((cls) => cls && String(cls.moduleId || '') === key).map((cls) => String(cls.id)),
    );
    if (!mapped.size) return [];
    const assign = data.assign && typeof data.assign === 'object' ? data.assign : {};
    const out = new Set();
    for (const [chatId, classId] of Object.entries(assign)) {
      if (mapped.has(String(classId))) out.add(String(chatId));
    }
    return [...out].sort();
  }
  function isWatchAll(chatId) {
    const reg = read();
    const id = String(chatId);
    return reg.modules.some((m) => {
      if (!m.enabled || !m.watchAll) return false;
      return m.chats.includes(id) || mappedChatsOf(m.id).includes(id);
    });
  }
  function watchAllChats() {
    const reg = read();
    const out = new Set();
    for (const m of reg.modules) {
      if (!m.enabled || !m.watchAll) continue;
      // 映射群是新口径：分类映射到模块的群全量监听；旧的手动 chats 绑定保留兼容
      for (const c of mappedChatsOf(m.id)) out.add(c);
      for (const c of m.chats) out.add(c);
    }
    if (reg.notifyChat) out.add(reg.notifyChat); // 通知群必须全量收，否则收不到确认回复
    return out;
  }
  /** 私聊 sticky：votes 为该 chat 最近已分诊消息的模块 id 序列（新→旧截20）。 */
  function maybeStickyBind(chatId, votes) {
    const sample = (votes || []).slice(0, 20);
    if (sample.length < 5) return null;
    const count = {};
    for (const v of sample) count[v] = (count[v] || 0) + 1;
    const [top, n] = Object.entries(count).sort((a, b) => b[1] - a[1])[0];
    if (top === 'general' || n / sample.length < 0.6) return null;
    const reg = read();
    const mod = reg.modules.find((m) => m.id === top && m.enabled);
    if (!mod || mod.chats.includes(String(chatId))) return mod ? top : null;
    mod.chats.push(String(chatId));
    write(reg);
    return top;
  }
  return { read, save, saveModule, removeModule, moduleOfChat, isWatchAll, watchAllChats, mappedChatsOf, maybeStickyBind, file };
}

// 宿主单例（api/feishu/triage 共用）；测试用 createModuleStore(tmpRoot)。
export const moduleStore = createModuleStore();
