import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  buildExperience,
  createExperienceStore,
  extractCommands,
  extractFiles,
  extractKeywords,
  parseExperienceMarkdown,
  resolveExperienceModule,
} from '../lib/experience.js';
import { ensureExperienceTables } from '../lib/db.js';

const require = createRequire(import.meta.url);
let DatabaseSync = null;
try {
  DatabaseSync = require('node:sqlite').DatabaseSync;
  // Node 22.15 自带的 sqlite 没有编译 FTS5；建一次 trigram 表确认能力，避免假失败
  const probe = new DatabaseSync(':memory:');
  probe.exec("CREATE VIRTUAL TABLE probe USING fts5(t, tokenize='trigram')");
  probe.close();
} catch {
  DatabaseSync = null;
}
// 索引相关用例需要 node:sqlite + FTS5；Node 20 或精简版 Node 上跳过而不是失败
const needsDb = DatabaseSync ? false : '当前 Node 无 node:sqlite+FTS5（Node 20），跳过索引用例';

/** 每个用例一套独立的临时 root + 内存库 + 配置文件，绝不碰真实 ~/.dsh 与 E:/knowledge。 */
function makeStore(modules) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-exp-'));
  const root = path.join(base, 'knowledge');
  const configFile = path.join(base, 'state', 'experience-config.json');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({ root }), 'utf8');
  let db = null;
  if (DatabaseSync) {
    db = new DatabaseSync(':memory:');
    ensureExperienceTables(db);
  }
  const store = createExperienceStore({ configFile, db, modules });
  return { base, root, configFile, store, db };
}

/** mock 模块注册表：chatId → { id }；没配置的群落 general。 */
function fakeModules(map = {}) {
  return {
    moduleOfChat(chatId, chatName) {
      if (map[chatId]) return { id: map[chatId] };
      const byName = Object.entries(map).find(([key, id]) => key === 'name:' + chatName);
      if (byName) return { id: byName[1] };
      return { id: 'general' };
    },
  };
}

const FIXED_TIME = Date.parse('2026-11-20T09:30:00Z');

function sampleInput(overrides = {}) {
  return {
    todo: {
      id: 'todo_1',
      text: 'QHR 请假单审批后余额没扣减',
      summary: '用户提交请假单，审批通过后余额未变化，需要人工核对。',
      biz: 'qhr',
      bizLabel: 'QHR',
      module: 'qhr',
      source: { messageId: 'om_1', chatName: 'QHR问题群', quote: 'NO.04782 请假余额怎么没扣' },
      ...(overrides.todo || {}),
    },
    action: {
      id: 'act_1',
      todoId: 'todo_1',
      state: 'sent',
      sessionId: 'ses_1',
      answer: [
        '已确认是审批回调漏写明细导致余额没扣。',
        '修数据 SQL：',
        '```sql',
        "UPDATE hr_leave_balance SET used = used + 2 WHERE user_id = 10086;",
        '```',
        '错误码 1770002 是回调超时，重放接口即可。',
      ].join('\n'),
      createdAt: FIXED_TIME - 30 * 60 * 1000,
      updatedAt: FIXED_TIME,
      ...(overrides.action || {}),
    },
    triage: {
      category: 'bug',
      summary: '请假余额未扣减',
      scene: '考勤',
      urgency: 'high',
      ...(overrides.triage || {}),
    },
    message: { id: 'om_1', text: 'NO.04782 请假余额怎么没扣，表 hr_leave_balance 也没变化。', ...(overrides.message || {}) },
    sessionEvents: overrides.sessionEvents || [],
  };
}

test('extractCommands 抽取 ``` 代码块，extractKeywords 抽单号/表名/错误码/模块/分类', () => {
  const text = '先看 NO.04782，再查 ZP_1269579，表 sys_user 和 hr_leave_balance，报错 1770002。\n```bash\nmvn test -DskipTests\n```';
  assert.deepEqual(extractCommands(text), ['mvn test -DskipTests']);
  const tags = extractKeywords({ title: text, symptom: '', solution: '', module: 'qhr', categoryLabel: '报错故障' });
  assert.ok(tags.includes('NO.04782'));
  assert.ok(tags.includes('ZP_1269579'));
  assert.ok(tags.includes('sys_user'));
  assert.ok(tags.includes('hr_leave_balance'));
  assert.ok(tags.includes('1770002'));
  assert.ok(tags.includes('qhr'));
  assert.ok(tags.includes('报错故障'));
  // NO.04782 里的数字不再单独当错误码重复出现
  assert.ok(!tags.includes('04782'));
});

test('buildExperience：模块/分类兜底、路径规则、commands/tags/solution', () => {
  const exp = buildExperience(sampleInput());
  assert.match(exp.id, /^exp_[0-9a-f]{12}$/);
  assert.equal(exp.module, 'qhr');
  assert.equal(exp.category, 'bug');
  assert.equal(exp.path, `qhr/bug/${exp.date}/` + exp.id + '.md');
  assert.equal(exp.date, '2026-11-20');
  assert.equal(exp.todo_id, 'todo_1');
  assert.equal(exp.action_id, 'act_1');
  assert.equal(exp.outcome, 'sent');
  assert.equal(exp.elapsed_ms, 30 * 60 * 1000);
  assert.ok(exp.symptom.includes('请假余额未扣减'));
  assert.ok(exp.symptom.includes('来源原文'));
  assert.equal(exp.solution.split('\n')[0], '已确认是审批回调漏写明细导致余额没扣。');
  assert.equal(exp.commands.length, 1);
  assert.ok(exp.commands[0].includes('hr_leave_balance'));
  assert.ok(exp.tags.includes('NO.04782'));

  // 缺 module / category 时落到 general / other
  const plain = buildExperience({ todo: { id: 't2', text: '随便一条' }, action: { id: 'a2', answer: '好', createdAt: FIXED_TIME, updatedAt: FIXED_TIME } });
  assert.equal(plain.module, 'general');
  assert.equal(plain.category, 'other');
  assert.equal(plain.path, `general/other/${plain.date}/` + plain.id + '.md');
});

test('extractFiles：只认写/改类工具路径（原始事件与 session-feed 节点两种形状）', () => {
  const raw = [
    { type: 'tool/call', data: { name: 'read_file', arguments: '{"path":"a.js"}' } },
    { type: 'tool/call', data: { name: 'write_file', arguments: '{"path":"src/b.js"}' } },
    { type: 'tool/call', data: { name: 'tool_use', arguments: '{"file_path":"docs/c.md"}' } },
    { type: 'tool/call', data: { name: 'edit', arguments: '{"file_path":"docs/c.md"}' } },
  ];
  assert.deepEqual(extractFiles(raw), ['src/b.js', 'docs/c.md']);
  const nodes = [
    { kind: 'assistant', blocks: [{ kind: 'tool-call', name: 'apply_patch', argsRaw: '{"file_path":"x/y.sql"}' }] },
    { kind: 'assistant', blocks: [{ kind: 'text', text: 'noop' }] },
  ];
  assert.deepEqual(extractFiles(nodes), ['x/y.sql']);
  assert.deepEqual(extractFiles(null), []);
});

test('addExperience：按 <module>/<category>/<date>/ 落盘，front-matter 与分节齐全', { skip: needsDb }, () => {
  const { root, store } = makeStore();
  const result = store.addExperience(sampleInput());
  assert.equal(result.ok, true);
  const abs = path.join(root, ...result.path.split('/'));
  assert.ok(fs.existsSync(abs));
  assert.equal(path.dirname(abs), path.join(root, 'qhr', 'bug', '2026-11-20'));
  const md = fs.readFileSync(abs, 'utf8');
  assert.ok(md.startsWith('---\n'));
  assert.ok(md.includes('id: ' + result.id));
  assert.ok(md.includes('module: qhr'));
  assert.ok(md.includes('category: bug'));
  assert.ok(md.includes('## 现象'));
  assert.ok(md.includes('## 根因'));
  assert.ok(md.includes('## 解法'));
  assert.ok(md.includes('## 命令'));
  assert.ok(md.includes('## 标签'));
  assert.equal(result.recur_count, 1);
  const parsed = parseExperienceMarkdown(md, result.path, Date.now());
  assert.equal(parsed.id, result.id);
  assert.equal(parsed.module, 'qhr');
  assert.equal(parsed.title, 'QHR 请假单审批后余额没扣减');
  assert.equal(parsed.commands.length, 1);
  assert.ok(parsed.tags.includes('hr_leave_balance'));

  // 会话轨迹里的文件进 files/标签，md 里有「## 涉及文件」
  const withFiles = store.addExperience(sampleInput({
    todo: { id: 'todo_files', text: '顺手改了脚本' },
    action: { id: 'act_files', todoId: 'todo_files', state: 'sent', answer: '改好了', createdAt: FIXED_TIME, updatedAt: FIXED_TIME },
    sessionEvents: [{ type: 'tool/call', data: { name: 'write_file', arguments: '{"path":"scripts/fix_balance.py"}' } }],
  }));
  const parsedFiles = store.readExperience(withFiles.id);
  assert.ok(parsedFiles.content.includes('## 涉及文件'));
  assert.ok(parsedFiles.content.includes('scripts/fix_balance.py'));
  const rows = store.searchExperiences({ q: 'fix_balance', limit: 5 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, withFiles.id);
});

test('addExperience 幂等：同 todo_id+action_id 更新解法、recur_count+1、md 追加复发段', { skip: needsDb }, () => {
  const { root, store } = makeStore();
  const first = store.addExperience(sampleInput());
  assert.equal(first.recur_count, 1);
  const abs = path.join(root, ...first.path.split('/'));

  const second = store.addExperience(sampleInput({
    action: { id: 'act_1', todoId: 'todo_1', state: 'sent', sessionId: 'ses_1', answer: '复发时发现是缓存没刷新，清缓存后重试即可。', createdAt: FIXED_TIME - 1000, updatedAt: FIXED_TIME + 1000 },
  }));
  assert.equal(second.ok, true);
  assert.equal(second.id, first.id);
  assert.equal(second.recur_count, 2);
  // 仍只有一条索引
  const list = store.listExperiences({});
  assert.equal(list.total, 1);
  const md = fs.readFileSync(abs, 'utf8');
  assert.ok(md.includes('## 复发 #2'));
  assert.ok(md.includes('清缓存后重试即可'));
  // 索引里的 solution 是最新解法
  const rows = store.searchExperiences({ q: '缓存没刷新', limit: 5 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, first.id);
  assert.ok(rows[0].solution.includes('清缓存后重试即可'));
});

test('searchExperiences：FTS 命中、module 过滤、<3 字 LIKE 兜底、stale 排除', { skip: needsDb }, () => {
  const { store } = makeStore();
  const a = store.addExperience(sampleInput());
  const b = store.addExperience(sampleInput({
    todo: { id: 'todo_2', text: '消息平台模板审核不通过', summary: '模板被拒，需要改变量。', module: 'msg', biz: 'msg' },
    action: { id: 'act_2', todoId: 'todo_2', state: 'sent', answer: '模板变量超过 20 个，删掉多余变量后重新提交审核。', createdAt: FIXED_TIME, updatedAt: FIXED_TIME },
    triage: { category: 'need', summary: '消息模板被拒' },
    message: { id: 'om_2', text: '消息平台模板审核不通过，错误码 230001' },
  }));
  assert.equal(a.ok && b.ok, true);

  // FTS 命中（≥3 字中文）
  const hit = store.searchExperiences({ q: '请假余额', limit: 5 });
  assert.equal(hit.length, 1);
  assert.equal(hit[0].id, a.id);
  assert.equal(hit[0].module, 'qhr');
  assert.equal(hit[0].category, 'bug');
  assert.ok(hit[0].solution.length <= 300);

  // module 过滤（硬过滤）：qhr 下搜模板词，不应命中 msg 的经验
  const filtered = store.searchExperiences({ q: '模板审核不通过', module: 'qhr', category: 'bug', limit: 5 });
  assert.equal(filtered.length, 0);
  const msgOnly = store.searchExperiences({ q: '模板审核不通过', module: 'msg', limit: 5 });
  assert.equal(msgOnly.length, 1);
  assert.equal(msgOnly[0].id, b.id);

  // 小于 3 字：trigram 无法 MATCH，走 LIKE 兜底
  const short = store.searchExperiences({ q: '明细', limit: 5 });
  assert.equal(short.length, 1);
  assert.equal(short[0].id, a.id);

  // stale 排除
  store.markStale(a.id, true);
  assert.equal(store.searchExperiences({ q: '请假余额', limit: 5 }).length, 0);
  assert.equal(store.listExperiences({}).total, 2); // 列表仍保留（只是标记过时）
  store.markStale(a.id, false);
  assert.equal(store.searchExperiences({ q: '请假余额', limit: 5 }).length, 1);

  // relatedExperiences：一段文本按模块加权召回
  const related = store.relatedExperiences({ text: '请假单审批后余额没扣减 NO.04782', module: 'qhr', limit: 3 });
  assert.ok(related.length >= 1);
  assert.equal(related[0].id, a.id);
});

test('listExperiences：按 module/category/date 前缀过滤 + 分页 total', { skip: needsDb }, () => {
  const { store } = makeStore();
  for (let i = 0; i < 5; i += 1) {
    store.addExperience(sampleInput({
      todo: { id: 'todo_' + i, text: '请假余额问题 ' + i },
      action: { id: 'act_' + i, todoId: 'todo_' + i, state: 'sent', answer: '按 SQL 修余额 ' + i, createdAt: FIXED_TIME + i, updatedAt: FIXED_TIME + i },
    }));
  }
  store.addExperience(sampleInput({
    todo: { id: 'todo_msg', text: '模板被拒', module: 'msg', biz: 'msg' },
    action: { id: 'act_msg', todoId: 'todo_msg', state: 'sent', answer: '删变量', createdAt: FIXED_TIME, updatedAt: FIXED_TIME },
    triage: { category: 'need', summary: '模板被拒' },
  }));

  const all = store.listExperiences({ pageSize: 2, page: 0 });
  assert.equal(all.total, 6);
  assert.equal(all.rows.length, 2);
  assert.equal(all.pages, 3);
  const last = store.listExperiences({ pageSize: 2, page: 2 });
  assert.equal(last.rows.length, 2);
  assert.notEqual(last.rows[0].id, all.rows[0].id);

  const qhr = store.listExperiences({ module: 'qhr' });
  assert.equal(qhr.total, 5);
  const bug = store.listExperiences({ category: 'bug' });
  assert.equal(bug.total, 5);
  const date = store.listExperiences({ date: '2026-11-20' });
  assert.equal(date.total, 6);
  const miss = store.listExperiences({ date: '2026-11-21' });
  assert.equal(miss.total, 0);
  const text = store.listExperiences({ q: '模板' });
  assert.equal(text.total, 1);
});

test('reindexAll：扫目录重建索引，按 mtime 增量；文件改过才重扫', { skip: needsDb }, async () => {
  const { root, store } = makeStore();
  // 手工放一条 md（模拟人工编辑/外部同步进来的文件）
  const rel = 'qhr/bug/2026-11-20/exp_abcdef123456.md';
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, [
    '---',
    'id: exp_abcdef123456',
    'title: 手工整理的经验',
    'module: qhr',
    'category: bug',
    'date: 2026-11-20',
    'tags: [hr_leave_balance, NO.04782]',
    'todo_id: todo_old',
    'action_id: act_old',
    'outcome: sent',
    'created: 2026-11-20T09:30:00.000Z',
    '---',
    '',
    '# 手工整理的经验',
    '',
    '## 现象',
    '',
    '余额没有扣减。',
    '',
    '## 根因',
    '',
    '回调漏写明细。',
    '',
    '## 解法',
    '',
    '补写明细并重放回调。',
    '',
    '## 命令',
    '',
    '```sql',
    'SELECT * FROM hr_leave_balance;',
    '```',
    '',
    '## 标签',
    '',
    'hr_leave_balance、NO.04782',
    '',
  ].join('\n'), 'utf8');

  const first = store.reindexAll();
  assert.equal(first.ok, true);
  assert.equal(first.files, 1);
  assert.equal(first.indexed, 1);
  const hit = store.searchExperiences({ q: '回调漏写明细' });
  assert.equal(hit.length, 1);
  assert.equal(hit[0].path, rel);
  assert.ok(hit[0].tags.includes('hr_leave_balance'));

  // 没变 → 跳过
  const second = store.reindexAll();
  assert.equal(second.indexed, 0);
  assert.equal(second.skipped, 1);

  // 改文件并推进 mtime → 重扫
  const later = new Date(Date.now() + 5000);
  fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8').replace('补写明细并重放回调。', '补写明细并重放回调（2026-11-21 修）。'), 'utf8');
  fs.utimesSync(abs, later, later);
  const third = store.reindexAll();
  assert.equal(third.indexed, 1);
  assert.equal(store.searchExperiences({ q: '2026-11-21 修' }).length, 1);

  // 文件被删 → 索引清理
  fs.rmSync(abs);
  const fourth = store.reindexAll();
  assert.equal(fourth.pruned, 1);
  assert.equal(store.listExperiences({}).total, 0);
});

test('readExperience / markStale / deleteExperience：md 全文、过时标记、文件+索引一起删', { skip: needsDb }, () => {
  const { root, store } = makeStore();
  const added = store.addExperience(sampleInput());
  const abs = path.join(root, ...added.path.split('/'));

  const read = store.readExperience(added.id);
  assert.equal(read.ok, true);
  assert.ok(read.content.includes('## 解法'));
  assert.equal(read.folder, path.dirname(abs));

  const stale = store.markStale(added.id, true);
  assert.equal(stale.ok, true);
  const rows = store.listExperiences({ module: 'qhr' });
  assert.equal(rows.rows[0].stale, 1);

  const removed = store.deleteExperience(added.id);
  assert.equal(removed.ok, true);
  assert.equal(fs.existsSync(abs), false);
  assert.equal(store.listExperiences({}).total, 0);

  // 经验库根目录可配置：改配置后 reindex 跟着新目录走
  const nextRoot = path.join(path.dirname(root), 'knowledge2');
  const config = store.writeConfig({ root: nextRoot });
  assert.equal(config.ok, true);
  assert.equal(fs.existsSync(nextRoot), true);
  assert.equal(store.readConfig().root, path.resolve(nextRoot));
  // 目录不存在时只读操作不替用户建目录
  const ghost = path.join(path.dirname(root), 'ghost-root');
  store.writeConfig({ root: ghost });
  fs.rmSync(ghost, { recursive: true, force: true });
  assert.equal(store.listExperiences({}).total, 0);
  assert.equal(store.reindexAll().files, 0);
  assert.equal(fs.existsSync(ghost), false);
});

test('DB 不可用：仍写文件，检索/列表降级为空', () => {
  const { root, store } = makeStore();
  const noDb = createExperienceStore({ configFile: path.join(path.dirname(root), 'state', 'experience-config.json'), db: null, getDb: () => null });
  const result = noDb.addExperience(sampleInput());
  assert.equal(result.ok, true);
  assert.equal(result.indexed, false);
  assert.ok(fs.existsSync(path.join(root, ...result.path.split('/'))));
  assert.deepEqual(noDb.searchExperiences({ q: '请假余额' }), []);
  assert.equal(noDb.listExperiences({}).total, 0);
  assert.equal(noDb.reindexAll().db, false);
  // 读全文仍走文件兜底
  const read = noDb.readExperience(result.id);
  assert.equal(read.ok, true);
  assert.ok(read.content.includes('## 现象'));
});

test('resolveExperienceModule：显式 module > chatId 映射 > 空串（全局），解析失败静默', () => {
  const modules = fakeModules({ oc_qhr: 'qhr', 'name:消息中台群': 'msg' });
  assert.equal(resolveExperienceModule({ module: 'todo', chatId: 'oc_qhr' }, modules), 'todo', '显式 module 优先');
  assert.equal(resolveExperienceModule({ chatId: 'oc_qhr' }, modules), 'qhr', 'chatId 映射到业务模块');
  assert.equal(resolveExperienceModule({ chatId: 'oc_x', chatName: '消息中台群' }, modules), 'msg', 'chatName 关键词映射');
  assert.equal(resolveExperienceModule({ chatId: 'oc_talk' }, modules), 'general', '落到 general 也照传（命中通用库）');
  assert.equal(resolveExperienceModule({}, modules), '', '没有 chatId/chatName 时回空串（全局检索）');
  const broken = {
    moduleOfChat() {
      throw new Error('boom');
    },
  };
  assert.equal(resolveExperienceModule({ chatId: 'oc_qhr' }, broken), '', '模块解析失败静默回空串');
  // 非法 module 段（含路径分隔符等）被清洗，避免写到经验库目录外
  assert.equal(resolveExperienceModule({ module: '../evil' }, modules), 'evil');
});

/* ------------------------------------------------------------ 飞书回答沉淀 */

function bridgeInput(overrides = {}) {
  return {
    chatId: 'oc_qhr',
    chatName: 'QHR问题群',
    sessionKey: 'oc_qhr|om_root',
    sessionId: 'feishu:abc123',
    question: 'QHR 审批通过后请假余额没有扣减，是什么原因？',
    answer: [
      '根因：审批回调漏写明细，导致余额同步任务没有拿到扣减事件。',
      '处理办法：先补写明细，再重跑余额同步任务，最后用下面 SQL 核对：',
      '```sql',
      'SELECT * FROM hr_leave_balance WHERE user_id = 10086;',
      '```',
    ].join('\n'),
    ...overrides,
  };
}

test('addBridgeExperience：按 module/category/日期 落盘，source 列与 md 来源标记', { skip: needsDb }, () => {
  const modules = fakeModules({ oc_qhr: 'qhr' });
  const { root, store, db } = makeStore(modules);
  const result = store.addBridgeExperience(bridgeInput());
  assert.equal(result.ok, true);
  assert.equal(result.recurrence, undefined);
  const abs = path.join(root, ...result.path.split('/'));
  // 模块由 chatId 映射；分类走规则（「原因」类提问 → ask 兜底，先断言路径形态）
  assert.equal(result.path.split('/')[0], 'qhr', '模块来自 chatId 映射');
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(result.path.split('/')[2]), '日期目录 YYYY-MM-DD');
  assert.ok(fs.existsSync(abs), 'md 落盘');
  const md = fs.readFileSync(abs, 'utf8');
  assert.ok(md.includes('source: feishu-bridge'), 'front-matter 带来源标记');
  assert.ok(md.includes('## 现象'));
  assert.ok(md.includes('## 解法'));
  assert.ok(md.includes('SELECT * FROM hr_leave_balance'), '代码块进解法');
  // 索引 source 列
  const row = db.prepare('SELECT source, category, module FROM experiences WHERE id=?').get(result.id);
  assert.equal(row.source, 'feishu-bridge');
  assert.equal(row.module, 'qhr');
  // 列表返回 source（管理页「来源」列数据源）
  const list = store.listExperiences({});
  assert.equal(list.rows[0].source, 'feishu-bridge');
  // 标题：question 首行截断 60 字
  assert.ok(list.rows[0].title.length <= 60);
  // 分类是规则命中的键之一
  assert.ok(['bug', 'ask', 'need', 'notice', 'other'].includes(row.category));
});

test('addBridgeExperience：显式 module 优先；分类按规则；general 也照存 general', () => {
  const modules = fakeModules({ oc_qhr: 'qhr' });
  const { root, store } = makeStore(modules);
  const explicit = store.addBridgeExperience(bridgeInput({ chatId: 'oc_unknown', module: 'msg' }));
  assert.equal(explicit.path.split('/')[0], 'msg', '显式 module 覆盖 chatId 映射');
  // 含「报错/失败」等故障词 → bug
  const bug = store.addBridgeExperience(bridgeInput({ sessionId: 'feishu:bug', question: '同步任务报错失败了，日志里有异常' }));
  assert.equal(bug.path.split('/')[1], 'bug', '规则分类命中 bug');
  // 映射到 general 的群照存 general 库
  const general = store.addBridgeExperience(bridgeInput({ chatId: 'oc_talk', sessionId: 'feishu:gen' }));
  assert.equal(general.path.split('/')[0], 'general');
  // 落盘文件都在 temp root 下
  assert.ok(fs.existsSync(path.join(root, ...general.path.split('/'))));
});

test('addBridgeExperience 幂等：同 sessionId + question 只记一次', { skip: needsDb }, () => {
  const { store } = makeStore(fakeModules({ oc_qhr: 'qhr' }));
  const first = store.addBridgeExperience(bridgeInput());
  assert.equal(first.ok, true);
  const again = store.addBridgeExperience(bridgeInput());
  assert.equal(again.ok, true);
  assert.equal(again.skipped, true);
  assert.equal(again.id, first.id);
  assert.equal(store.listExperiences({}).total, 1, '重复入参不新增经验');
});

test('addBridgeExperience 复发：同模块标题相似 → 更新原文件、recur_count+1、追加「复发 #N（飞书对话）」', { skip: needsDb }, () => {
  const { root, store } = makeStore(fakeModules({ oc_qhr: 'qhr' }));
  const first = store.addBridgeExperience(bridgeInput({
    sessionId: 'feishu:s1',
    question: 'QHR 审批通过后请假余额没有扣减，是什么原因？',
    answer: '旧解法：手工补一条明细。',
  }));
  assert.equal(first.recur_count, 1);
  // 新 session + 相似标题：视为复发
  const second = store.addBridgeExperience(bridgeInput({
    sessionId: 'feishu:s2',
    question: 'QHR 审批通过后请假余额没有扣减，是什么原因？',
    answer: '新解法：改为重放回调事件并重跑同步任务。',
  }));
  assert.equal(second.ok, true);
  assert.equal(second.recurrence, true);
  assert.equal(second.id, first.id, '复发复用原经验');
  assert.equal(second.recur_count, 2);
  assert.equal(store.listExperiences({}).total, 1, '复发不新增经验');
  const abs = path.join(root, ...first.path.split('/'));
  const md = fs.readFileSync(abs, 'utf8');
  assert.ok(md.includes('## 复发 #2（飞书对话）'), 'md 追加飞书对话复发段');
  assert.ok(md.includes('新解法'), '复发段带新解法');
  // 索引解法是最新的
  const rows = store.searchExperiences({ q: '重放回调事件', limit: 5 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, first.id);
  assert.ok(rows[0].solution.includes('重放回调事件'));
});

test('addBridgeExperience：缺少提问/回答、模块解析抛错都不抛，回 ok:false 或 general', () => {
  const broken = {
    moduleOfChat() {
      throw new Error('modules.json broken');
    },
  };
  const { store } = makeStore(broken);
  assert.equal(store.addBridgeExperience({ question: '', answer: '有答案' }).ok, false);
  assert.equal(store.addBridgeExperience({ question: '有问题', answer: '' }).ok, false);
  const result = store.addBridgeExperience(bridgeInput());
  assert.equal(result.ok, true, '模块解析失败静默回退 general');
  assert.equal(result.path.split('/')[0], 'general');
});
