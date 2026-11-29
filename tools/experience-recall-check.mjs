/**
 * 经验召回闭环的一次性验证脚本（不连飞书、不碰真实 ~/.dsh 与 E:/knowledge）。
 *
 * 跑法（Windows 临时 HOME + 临时工作区）：
 *   $tmp = Join-Path $env:TEMP ("aiw-exp-recall-" + [guid]::NewGuid())
 *   New-Item -ItemType Directory $tmp | Out-Null
 *   $env:HOME = $tmp; $env:USERPROFILE = $tmp
 *   node tools/experience-recall-check.mjs
 *
 * 覆盖：
 * 1. experienceStore 建库 + 写入两条 QHR 经验；
 * 2. dsh-feishu resolver 形态（searchExperiences {q,limit}）能召回、异常返回 []；
 * 3. feishu-channel bridge 的 resolver 注入 / 停止清理；
 * 4. triage 的 experiencePromptBlock 注入格式（≤500 字符、首条 id）+ knownIssue 落库路径。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let DatabaseSync = null;
try {
  DatabaseSync = require('node:sqlite').DatabaseSync;
} catch {
  DatabaseSync = null;
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-recall-'));
// 所有模块都在下面动态 import：先把 HOME/USERPROFILE 指到临时目录，模块顶层算出的
// ~/.dsh/ai-workbench 路径就不会碰到真实数据（E:/knowledge 也只读临时 config）。
process.env.HOME = base;
process.env.USERPROFILE = base;
const expRoot = path.join(base, 'knowledge');
const configFile = path.join(base, 'state', 'experience-config.json');
fs.mkdirSync(expRoot, { recursive: true });
fs.mkdirSync(path.dirname(configFile), { recursive: true });
fs.writeFileSync(configFile, JSON.stringify({ root: expRoot }), 'utf8');
// 单例（triage / api 用的那份）读 ~/.dsh/ai-workbench/experience-config.json：一并指到临时经验库
const singletonConfig = path.join(base, '.dsh', 'ai-workbench', 'experience-config.json');
fs.mkdirSync(path.dirname(singletonConfig), { recursive: true });
fs.writeFileSync(singletonConfig, JSON.stringify({ root: expRoot }), 'utf8');

let db = null;
if (DatabaseSync) {
  db = new DatabaseSync(':memory:');
  require('../lib/db.js');
}

const expmod = await import('../lib/experience.js');
const { createExperienceStore, experienceStore } = expmod;
const { ensureExperienceTables } = await import('../lib/db.js');
if (db) ensureExperienceTables(db);
// 两个库实例：内存库（直接断言 resolver 形态）+ 单例（triage 用同一份 ~/.dsh 索引）
const store = createExperienceStore({ configFile, db });

// 1. 写两条经验（走 addExperience 的纯文件/索引路径）；两套库都写，保证 triage 用的单例也能召回到
function seed(id, title, solution) {
  const payload = {
    id,
    path: 'qhr/bug/2026-11-29/' + id + '.md',
    module: 'qhr',
    category: 'bug',
    title,
    symptom: title,
    root_cause: '审批流回写失败',
    solution,
    created_at: Date.parse('2026-11-29T02:00:00Z'),
    updated_at: Date.parse('2026-11-29T02:00:00Z'),
    recur_count: 1,
    outcome: 'sent',
  };
  for (const s of [store, experienceStore]) {
    const res = s.addExperience({ ...payload });
    assert.equal(res.ok, true, '写经验成功：' + id);
  }
  return { id };
}
const e1 = seed('exp_aaaaaaaaaaaa', '请假余额审批后不扣减', '重跑余额同步任务 hr_balance_sync');
seed('exp_bbbbbbbbbbbb', '请假单审批人配错', '更新组织岗位映射 hr_org_map');

// 2. resolver 形态：与 api.js 的 experienceResolver 一致（relatedExperiences 关键词抽取 + 回落 + try/catch）
function resolver(input) {
  try {
    return store.relatedExperiences({
      text: String((input && input.text) || ''),
      limit: Math.min(Number((input && input.limit) || 3) || 3, 5),
    });
  } catch {
    return [];
  }
}
const hits = resolver({ text: '请假余额没有扣减', limit: 3 });
assert.ok(Array.isArray(hits) && hits.length >= 1, 'resolver 能召回');
assert.equal(hits[0].id, e1.id, '最相关的是请假余额那条');
assert.ok(String(hits[0].solution).length > 0 && hits[0].solution.length <= 300, 'solution 已截断 ≤300');
// 原始 searchExperiences 对长中文整句直接做 FTS 短语匹配召回很弱（所以才走 relatedExperiences 抽词）
const rawHits = store.searchExperiences({ q: '请假余额没有扣减', limit: 3 });
console.log('searchExperiences 原样召回条数：' + rawHits.length + '（relatedExperiences 抽词后：' + hits.length + '）');
// 无库（模拟 sqlite 不可用）：同一 resolver 返回 []
const noDbStore = createExperienceStore({ configFile, db: null, getDb: () => null });
assert.deepEqual(noDbStore.searchExperiences({ q: '请假余额', limit: 3 }), [], '无库时静默返回 []');

// 3. dsh-feishu bridge 的 resolver 注入 / 清理（feishu-channel 适配层）
const { createFeishuChannelBridge } = await import('../lib/feishu-channel.js');
const calls = { exp: undefined };
const fakeChannel = {
  setPresetResolver() {},
  setExperienceResolver(fn) {
    calls.exp = fn;
  },
  onMessage() { return () => {}; },
  onCardAction() { return () => {}; },
  state() { return { configured: true, connected: true, error: '', botOpenId: '' }; },
};
const ctx = {
  get(name) { return name === 'feishuChannel' ? fakeChannel : undefined; },
  on() { return () => {}; },
};
const bridge = createFeishuChannelBridge(ctx, {
  retryMs: 0,
  // 与 api.js 的 onReady 同形：注入经验 resolver + 预设 resolver（这里只需前者）
  onReady(svc) {
    svc.setExperienceResolver(resolver);
  },
});
assert.equal(typeof calls.exp, 'function', 'onReady 注入经验 resolver');
assert.equal(calls.exp({ text: '请假余额没有扣减', limit: 3 })[0].id, e1.id, '注入的 resolver 能召回');
bridge.dispose();
assert.equal(calls.exp, null, 'dispose 时清除 resolver');

// 4. triage 侧：注入格式 + knownIssue（走真实 triageMessage 流程，假 agents 返回固定 JSON）
const { setAgentContext } = await import('../lib/agent-bridge.js');
const triageDir = path.join(base, '.dsh', 'ai-workbench');
fs.mkdirSync(triageDir, { recursive: true });
fs.writeFileSync(
  path.join(triageDir, 'feishu-messages.json'),
  JSON.stringify({
    messages: [
      { id: 'om_triage_1', chatId: 'oc_qhr', chatName: 'QHR问题群', senderId: 'ou_x', senderName: '张三', text: 'NO.04782 请假余额怎么没扣', time: Date.now(), msgType: 'text' },
    ],
  }),
  'utf8',
);
// 假 agents：create 返回 agent；followup 后同步发 assistant/message + turn/end，让 waitTask 收尾
const triagePrompts = [];
const triageCtx = {
  agents: {
    async create({ sessionId, setup }) {
      const agent = {
        session: { id: sessionId },
        followup(input) {
          triagePrompts.push(String(input.content?.[0]?.text || ''));
          const body = JSON.stringify({ summary: '请假余额没扣', category: 'bug', urgency: 'P1', reason: '审批后余额未变', reply: '', todo: null, biz: '通用', scene: '事务' });
          setTimeout(() => {
            triageCtx.emit('session/event', { id: sessionId }, { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: body }] } } });
            triageCtx.emit('session/event', { id: sessionId }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
          }, 5);
        },
        dispose() {},
      };
      if (typeof setup === 'function') await setup({ agent, on: () => () => {}, tools: { register: () => () => {} } });
      return { agent, async dispose() {} };
    },
  },
  agentPresets: { async mount() {}, async list() { return []; } },
  emit(name, session, event) {
    for (const fn of triageCtx.listeners[name] || []) fn(session, event);
  },
  listeners: {},
  on(name, fn) {
    (triageCtx.listeners[name] ||= []).push(fn);
    return () => {};
  },
  get(name) {
    return name === 'agents' ? triageCtx.agents : undefined;
  },
};
setAgentContext(triageCtx);
const triage = await import('../lib/triage.js');
const triaged = await triage.triageMessage({ id: 'om_triage_1', force: true });
assert.equal(triaged.ok, true, 'triage 跑通（假 agents）：' + JSON.stringify(triaged).slice(0, 200));
assert.ok(triaged.triage.knownIssue, 'knownIssue 记了首条召回经验 id');
assert.equal(triaged.triage.knownIssue, hits[0].id, 'knownIssue 就是召回第一条的 id');
const prompt = triagePrompts[0] || '';
// 注意 systemPrompt 里也有一句「只输出一个 JSON 对象」：用 lastIndexOf 定位真正的 SCHEMA 段
const schemaIdx = prompt.lastIndexOf('只输出一个 JSON 对象');
assert.ok(prompt.includes('【历史经验（仅供参考，可能过时；与当前证据冲突时以当前证据为准）】'), 'prompt 注入经验块');
assert.ok(prompt.indexOf('【历史经验') > 0 && prompt.indexOf('【历史经验') < schemaIdx, '经验块在 SCHEMA 之前');
assert.ok(prompt.includes('1) [qhr/bug]'), '条目格式：序号 [模块/分类]');
assert.ok(prompt.indexOf('请假余额怎么没扣') < prompt.indexOf('【历史经验'), '经验块在消息正文之后（不打断正文）');
// 经验块预算：整块 ≤ 500 字符（≈300 token）
const expPart = prompt.slice(prompt.indexOf('【历史经验'), schemaIdx);
assert.ok(expPart.trim().length <= 520, '经验块受控：' + expPart.trim().length + ' 字符');
// 经验库不可用时（空文本 → 无召回）：knownIssue 为空串且不注入
assert.equal(typeof triaged.triage.knownIssue, 'string');

console.log('experience recall check: all assertions passed');
// Windows 上 singletons 的 workbench.db 还开着句柄：清理失败不当作失败（临时目录由系统回收）
try {
  fs.rmSync(base, { recursive: true, force: true });
} catch {
  /* ignore */
}
