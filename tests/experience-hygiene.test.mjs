import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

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
// 召回计数用例需要 node:sqlite + FTS5；Node 20 或精简版 Node 上跳过而不是失败
const needsDb = DatabaseSync ? false : '当前 Node 无 node:sqlite+FTS5（Node 20），跳过索引用例';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-exphyg-'));
process.env.USERPROFILE = process.env.HOME = home;
const root = path.join(home, '.dsh', 'ai-workbench');
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(path.join(root, 'experience-config.json'), JSON.stringify({ root: path.join(home, 'knowledge') }));
const { experienceStore } = await import('../lib/experience.js');

test('addBridgeExperience 剥掉系统注入前缀；纯系统内容不落盘', () => {
  const a = experienceStore.addBridgeExperience({ sessionId: 's1', question: '<system-reminder>internal stuff</system-reminder>\n招聘负责人是谁', answer: '是张三，负责招聘需求审批。这是一个足够长的回答用于通过最小长度限制。' });
  assert.equal(a.ok, true);
  assert.ok(!String(a.experience?.title || '').includes('system-reminder'));
  const b = experienceStore.addBridgeExperience({ sessionId: 's2', question: 'MNEMON RUNTIME MEMORY SNAPSHOT', answer: '这是一段足够长的系统快照回答文本用于测试过滤逻辑，应该被拒绝落盘。' });
  assert.equal(b.ok, false);
});

test('relatedExperiences(record:false) 不增加 recall_count', { skip: needsDb }, () => {
  const exp = experienceStore.addExperience({ module: 'qhr', category: 'bug', title: '入职流程审批节点报错', solution: '检查 hr-plugin 接口返回的错误码并重试' });
  assert.equal(exp.ok, true);
  const id = exp.experience?.id || exp.id;
  const before = experienceStore.listExperiences({ module: 'qhr' }).rows.find((r) => r.id === id).recall_count;
  experienceStore.relatedExperiences({ text: '入职流程审批节点报错', module: 'qhr', limit: 3, record: false });
  const mid = experienceStore.listExperiences({ module: 'qhr' }).rows.find((r) => r.id === id).recall_count;
  assert.equal(mid, before, '浏览不应计召回');
  experienceStore.relatedExperiences({ text: '入职流程审批节点报错', module: 'qhr', limit: 3 });
  const after = experienceStore.listExperiences({ module: 'qhr' }).rows.find((r) => r.id === id).recall_count;
  assert.equal(after, before + 1, '默认仍计召回');
});
