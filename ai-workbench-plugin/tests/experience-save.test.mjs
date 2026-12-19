import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-save-'));
process.env.USERPROFILE = process.env.HOME = home;
const state = path.join(home, '.dsh', 'ai-workbench');
const root = path.join(home, 'knowledge');
fs.mkdirSync(state, { recursive: true });
fs.writeFileSync(path.join(state, 'experience-config.json'), JSON.stringify({ root }));
const { registerWorkbenchApi } = await import('../lib/api.js');
const { getDb } = await import('../lib/db.js');
const { experienceStore } = await import('../lib/experience.js');
let handler;
const dispose = registerWorkbenchApi({ register(route) { handler = route.handler; return () => {}; } });

async function call(route, input) {
  let status, body;
  await handler({ method: input ? 'POST' : 'GET', url: '/ai-workbench/api' + route, socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() { if (input) yield Buffer.from(JSON.stringify(input)); },
  }, { writeHead(code) { status = code; }, end(raw) { body = JSON.parse(raw); } });
  return { status, body };
}

function cards() {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { recursive: true }).filter((rel) => /exp_[a-f0-9]+\.md$/.test(rel));
}

test.after(() => { dispose(); getDb()?.close(); fs.rmSync(home, { recursive: true, force: true }); });

const VALID = {
  title: '转正审批节点未生成',
  symptom: '员工提交转正后主管侧看不到审批任务',
  rootCause: '审批节点生效条件没匹配到部门',
  steps: '1. 核对申请记录 2. 检查节点生效条件 3. 重放审批回调',
  verified: true,
};

test('manual save requires a line, validated fields and confirmation', async () => {
  assert.equal((await call('/experience/save', {})).status, 400);
  assert.equal((await call('/experience/save?scope=business&module=qhr', { title: '' })).status, 400);
  assert.equal((await call('/experience/save?scope=business&module=qhr', { ...VALID, steps: '' })).status, 400);
  assert.equal(cards().length, 0);
});

test('manual save writes one human card, duplicate submit is idempotent', async () => {
  const first = await call('/experience/save?scope=business&module=qhr', VALID);
  assert.equal(first.status, 200);
  assert.equal(first.body.ok, true);
  assert.equal(cards().length, 1);
  const second = await call('/experience/save?scope=business&module=qhr', VALID);
  assert.equal(second.body.ok, true);
  assert.equal(second.body.id, first.body.id);
  assert.equal(cards().length, 1, '同一标题的重复提交不生成新文件');
  const hit = experienceStore.readExperience(first.body.id);
  assert.ok(hit.ok);
  assert.ok(hit.content.includes(VALID.steps));
  assert.ok(hit.content.includes('已验证'));
  assert.equal(hit.row.module, 'qhr');
  assert.ok(hit.content.startsWith('---'), 'front-matter 保留，重建索引不丢字段');
});

test('unverified manual card is labelled instead of pretending', async () => {
  const res = await call('/experience/save?scope=business&module=qhr', { ...VALID, title: '第二条经验', verified: false });
  assert.equal(res.body.ok, true);
  const hit = experienceStore.readExperience(res.body.id);
  assert.ok(hit.content.includes('未验证'));
});

test('unknown lines are refused; 通用 is a valid line', async () => {
  assert.equal((await call('/experience/save?scope=business&module=nope', VALID)).status, 400);
  // 通用是正式业务线：允许收藏
  const general = await call('/experience/save?scope=business&module=general', { ...VALID, title: '通用线经验', symptom: '没有明确业务归属的问题', steps: '先用通用经验排查' });
  assert.equal(general.status, 200);
  assert.equal(general.body.ok, true);
});
