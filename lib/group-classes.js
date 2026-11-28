/**
 * 手动群聊分类注册表（镜像飞书侧边栏分组）。
 *
 * 数据落在 `{root}/group-classes.json`，人可读：
 *   { classes: [{ id, name, moduleId, order }], assign: { chatId: classId } }
 * - classes：用户手动维护的分类，moduleId 指向业务模块（空 = 通用，不进业务路由）。
 * - assign：群 → 分类的手动分配；没分配的群视为通用。
 *
 * 种子：首次（文件缺失）按 moduleStore 现有业务模块预建同名分类，再补「通用」；
 * 存量文件只补缺失的 general，不覆盖用户已建分类与分配（幂等）。
 *
 * 与 modules.js 有循环依赖：本文件顶层 import moduleStore 只拿引用，
 * 种子在 read() 内懒读（readModules()），避免模块求值期互相等待。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createModuleStore, moduleStore } from './modules.js';

const DEFAULT_ROOT = path.join(os.homedir(), '.dsh', 'ai-workbench');
// 分类 id 与模块 id 共用同一套字符约束，客户端直接拿 id 当 key 用。
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const GENERAL_CLASS = { id: 'general', name: '通用', moduleId: '', order: 99 };

function cleanClass(raw, index) {
  const id = String(raw?.id || '');
  return {
    id,
    name: String(raw?.name || id).trim() || id,
    moduleId: typeof raw?.moduleId === 'string' ? raw.moduleId.trim() : '',
    order: Number.isFinite(raw?.order) ? raw.order : index + 1,
  };
}

/** 规范化：过滤非法 id、同 id 去重、按 order 排序、丢弃指向不存在分类的 assign。 */
function normalize(data) {
  const list = (Array.isArray(data?.classes) ? data.classes : [])
    .filter((c) => c && ID_RE.test(String(c.id || '')))
    .map(cleanClass);
  const seen = new Set();
  const classes = [];
  for (const c of list) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    classes.push(c);
  }
  classes.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  const assign = {};
  const rawAssign = data?.assign && typeof data.assign === 'object' ? data.assign : {};
  for (const [chatId, classId] of Object.entries(rawAssign)) {
    if (!chatId || !seen.has(String(classId))) continue;
    assign[String(chatId)] = String(classId);
  }
  return { version: 1, classes, assign };
}

/** 种子：每个现有业务模块建一个同名分类（moduleId 指向自身），末尾补通用。 */
function buildSeed(modules) {
  const classes = [];
  const seen = new Set();
  (Array.isArray(modules) ? modules : []).forEach((m, i) => {
    const id = String(m?.id || '');
    if (!ID_RE.test(id) || id === GENERAL_CLASS.id || seen.has(id)) return;
    seen.add(id);
    classes.push({
      id,
      name: String(m.name || id),
      moduleId: id,
      order: Number.isFinite(m.order) ? m.order : i + 1,
    });
  });
  classes.push({ ...GENERAL_CLASS });
  return normalize({ classes, assign: {} });
}

export function createGroupClassStore(root = DEFAULT_ROOT, options = {}) {
  const file = path.join(root, 'group-classes.json');
  // 种子来源：默认根用宿主单例；临时根（测试）用同根的 module store，绝不碰真实 ~/.dsh。
  // 包成闭包懒读：本文件与 modules.js 互相 import，求值期不能真读对方。
  let self = null; // 回指本实例：临时根建 module store 时把分类库传回去，避免层层新建
  const readModules = typeof options.readModules === 'function'
    ? options.readModules
    : (() => {
      let own = null;
      return () => {
        if (!own) {
          own = root === DEFAULT_ROOT
            ? moduleStore
            : createModuleStore(root, self ? { groupClasses: self } : undefined);
        }
        return own.read().modules;
      };
    })();

  // 与 modules.js 相同的 mtime+size 缓存：moduleOfChat 被轮询高频调用。
  let cache = null;
  function statSig() {
    try {
      const st = fs.statSync(file);
      return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return null;
    }
  }
  function safeModules() {
    try {
      return readModules() || [];
    } catch {
      // 拿不到模块注册表（如循环依赖求值期/磁盘异常）时至少保留通用分类
      return [];
    }
  }
  function write(data) {
    fs.mkdirSync(root, { recursive: true });
    const tmp = file + '.tmp';
    const next = normalize(data);
    try {
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, file);
    } catch (error) {
      cache = null; // 写失败：内存可能已被就地改过，清缓存强制下次从盘重读
      throw error;
    }
    const sig = statSig();
    cache = sig ? { mtimeMs: sig.mtimeMs, size: sig.size, data: next } : null;
    return next;
  }
  function read() {
    const sig = statSig();
    if (cache && sig && cache.mtimeMs === sig.mtimeMs && cache.size === sig.size) return cache.data;
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 首次 / 半截文件 */ }
    if (!raw || !Array.isArray(raw.classes)) {
      if (!sig) {
        // 文件不存在：按现有业务模块预建分类 + 通用，落盘。
        // 只读目录写不了也不影响路由：本次按种子内存数据返回，下次再试。
        const seeded = buildSeed(safeModules());
        try { return write(seeded); } catch { return seeded; }
      }
      // 文件在但解析不出 classes：沿用旧缓存，别拿种子覆盖用户分类；无缓存才重建
      if (cache) return cache.data;
      const seeded = buildSeed(safeModules());
      try { return write(seeded); } catch { return seeded; }
    }
    let data = normalize(raw);
    // 存量迁移：general 是兜底分类，必须在册；缺了就补，已有（含用户自建）不覆盖。
    // 落盘失败（只读目录）不能把补好的内存数据丢掉，否则每次读都缺 general。
    if (!data.classes.some((c) => c.id === GENERAL_CLASS.id)) {
      data = normalize({ ...data, classes: [...data.classes, { ...GENERAL_CLASS }] });
      try {
        return write(data); // 落盘，后续命中缓存/同一份数据
      } catch {
        const after = statSig() || sig;
        cache = { mtimeMs: after.mtimeMs, size: after.size, data };
        return data;
      }
    }
    const after = statSig() || sig;
    cache = { mtimeMs: after.mtimeMs, size: after.size, data };
    return data;
  }

  function nextId(classes) {
    const ids = new Set(classes.map((c) => c.id));
    let n = 1;
    while (ids.has(`cls-${n}`)) n += 1;
    return `cls-${n}`;
  }
  function checkModuleId(moduleId) {
    const value = String(moduleId ?? '').trim();
    if (value && !ID_RE.test(value)) throw new Error('moduleId 只能是小写字母/数字/下划线/连字符');
    return value;
  }
  function addClass(input = {}) {
    const name = String(input.name ?? '').trim();
    if (!name) throw new Error('分类名不能为空');
    const data = read();
    let id = String(input.id ?? '').trim();
    if (id) {
      if (!ID_RE.test(id)) throw new Error('分类 id 只能是小写字母/数字/下划线/连字符');
      if (data.classes.some((c) => c.id === id)) throw new Error('分类 id 已存在');
    } else {
      id = nextId(data.classes);
    }
    const moduleId = checkModuleId(input.moduleId);
    const maxOrder = data.classes
      .filter((c) => c.id !== GENERAL_CLASS.id)
      .reduce((max, c) => Math.max(max, c.order || 0), 0);
    const cls = { id, name, moduleId, order: maxOrder + 1 };
    data.classes.push(cls);
    write(data);
    return cls;
  }
  function renameClass(id, name) {
    const value = String(name ?? '').trim();
    if (!value) throw new Error('分类名不能为空');
    const data = read();
    const cls = data.classes.find((c) => c.id === String(id));
    if (!cls) throw new Error('分类不存在');
    cls.name = value;
    write(data);
    return cls;
  }
  function setClassModule(id, moduleId) {
    const value = checkModuleId(moduleId);
    const data = read();
    const cls = data.classes.find((c) => c.id === String(id));
    if (!cls) throw new Error('分类不存在');
    cls.moduleId = value;
    write(data);
    return cls;
  }
  function removeClass(id) {
    const key = String(id || '');
    if (key === GENERAL_CLASS.id) throw new Error('「通用」分类不可删除');
    const data = read();
    if (!data.classes.some((c) => c.id === key)) throw new Error('分类不存在');
    data.classes = data.classes.filter((c) => c.id !== key);
    for (const [chatId, classId] of Object.entries(data.assign)) {
      if (classId === key) delete data.assign[chatId]; // 分类没了，群回到未分配（通用）
    }
    write(data);
    return { ok: true };
  }
  function setAssign(chatIds, classId) {
    const data = read();
    const target = String(classId ?? '').trim();
    if (target && !data.classes.some((c) => c.id === target)) throw new Error('分类不存在');
    for (const chatId of chatIds) {
      if (target) data.assign[chatId] = target;
      else delete data.assign[chatId]; // 空 = 取消分配，归通用
    }
    write(data);
    return data;
  }
  function assign(chatId, classId) {
    const chat = String(chatId ?? '').trim();
    if (!chat) throw new Error('缺 chatId');
    setAssign([chat], classId);
    return { ok: true, chatId: chat, classId: String(classId ?? '').trim() };
  }
  function batchAssign(chatIds, classId) {
    const list = (Array.isArray(chatIds) ? chatIds : []).map((c) => String(c || '').trim()).filter(Boolean);
    if (!list.length) throw new Error('缺 chatIds');
    setAssign(list, classId);
    return { ok: true, count: list.length, classId: String(classId ?? '').trim() };
  }
  function classOfChat(chatId) {
    const data = read();
    const classId = data.assign[String(chatId)] || '';
    return classId && data.classes.some((c) => c.id === classId) ? classId : '';
  }
  function moduleIdOfClass(classId) {
    const key = String(classId || '');
    if (!key) return '';
    const cls = read().classes.find((c) => c.id === key);
    return cls ? cls.moduleId || '' : '';
  }
  /** 路由用：assign[chatId] → class.moduleId；未分配/通用/分类失效 → ''。 */
  function moduleOfChatViaClass(chatId) {
    const data = read();
    const classId = data.assign[String(chatId)] || '';
    if (!classId) return '';
    const cls = data.classes.find((c) => c.id === classId);
    return cls ? cls.moduleId || '' : '';
  }

  const api = {
    read, addClass, renameClass, setClassModule, removeClass,
    assign, batchAssign, classOfChat, moduleIdOfClass, moduleOfChatViaClass, file,
  };
  self = api;
  return api;
}

// 宿主单例（modules/api 共用）；测试用 createGroupClassStore(tmpRoot, { readModules })。
export const groupClassStore = createGroupClassStore();
