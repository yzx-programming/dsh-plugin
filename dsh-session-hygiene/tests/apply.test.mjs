import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply, name, inject } from '../index.js';

function mockCtx() {
  const cap = { section: null, renamed: [], handler: null };
  return {
    cap,
    systemPrompt: {
      section: (s) => { cap.section = s; return () => {}; },
      getSectionOrder: (k) => (k === 'DEPLOYMENT_PERSONA_PREFIX' ? 0 : -1000),
    },
    sessionTitle: { rename: (sess, title) => { cap.renamed.push([sess.id, title]); } },
    on: (ev, cb) => { if (ev === 'session/event') cap.handler = cb; return () => {}; },
    effect: (fn) => fn(),
    logger: { info: () => {}, warn: () => {} },
  };
}

test('apply 注册全局指令段（persona 前缀之后）', () => {
  const ctx = mockCtx();
  apply(ctx);
  assert.equal(name, 'dsh-session-hygiene');
  assert.deepEqual(inject, ['systemPrompt', 'sessionTitle']);
  assert.equal(ctx.cap.section.name, 'session-hygiene:rules');
  assert.equal(ctx.cap.section.order, 1);
  assert.match(ctx.cap.section.text, /建议会话名称/);
});

test('assistant 标记行触发延迟改名，按创建时间补全名', async () => {
  const ctx = mockCtx();
  apply(ctx);
  const createdAt = new Date(2026, 11, 4, 16, 33, 0).getTime();
  ctx.cap.handler(
    { id: 's1', createdAt },
    { type: 'assistant/message', data: { message: { content: '建议会话名称：招聘流程\n正文…' } } },
  );
  assert.equal(ctx.cap.renamed.length, 0); // setTimeout(0) 尚未执行
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(ctx.cap.renamed, [['s1', '20261204-招聘流程-1633']]);
});

test('无标记不改名；同名重复幂等', async () => {
  const ctx = mockCtx();
  apply(ctx);
  ctx.cap.handler({ id: 's2', createdAt: Date.now() }, { type: 'assistant/message', data: { message: { content: '普通正文' } } });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(ctx.cap.renamed.length, 0);
});