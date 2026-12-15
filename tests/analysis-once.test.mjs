import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setAgentContext, runAnalysisOnce } from '../lib/agent-bridge.js';

/**  mock ctx.llm：记录 stream 入参，按序吐出分块。 */
function mockLlm(chunks, capture) {
  return {
    stream(options) {
      if (capture) capture.options = options;
      return (async function* () { for (const c of chunks) yield c; })();
    },
  };
}

test('runAnalysisOnce 拼接 text-delta 正文，系统提示词经 options.system 传入', async () => {
  const capture = {};
  setAgentContext({ llm: mockLlm([
    { type: 'text-delta', text: '{"category":' },
    { type: 'text-delta', text: '"other"}' },
    { type: 'finish', reason: { kind: 'success' } },
  ], capture) });
  const text = await runAnalysisOnce({ prompt: '分析这条', systemPrompt: '你是分析专员', provider: 'quectel', model: 'qwen4-max' });
  assert.equal(text, '{"category":"other"}');
  assert.equal(capture.options.system, '你是分析专员');
  assert.equal(capture.options.provider, 'quectel');
  assert.equal(capture.options.model, 'qwen4-max');
  assert.deepEqual(capture.options.messages, [{ role: 'user', content: [{ type: 'text', text: '分析这条' }] }]);
});

test('runAnalysisOnce 无系统提示词时不带 system 字段', async () => {
  const capture = {};
  setAgentContext({ llm: mockLlm([{ type: 'text-delta', text: 'ok' }, { type: 'finish', reason: { kind: 'success' } }], capture) });
  const text = await runAnalysisOnce({ prompt: 'x', provider: 'quectel', model: 'm' });
  assert.equal(text, 'ok');
  assert.equal('system' in capture.options, false);
});

test('runAnalysisOnce 遇 finish error 终止分块抛错', async () => {
  setAgentContext({ llm: mockLlm([{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: '限流' } } }]) });
  await assert.rejects(() => runAnalysisOnce({ prompt: 'x', provider: 'quectel', model: 'm' }), /限流/);
});

test('runAnalysisOnce 宿主无 llm 服务时抛错（供上层回落会话）', async () => {
  setAgentContext({});
  await assert.rejects(() => runAnalysisOnce({ prompt: 'x', provider: 'quectel', model: 'm' }), /llm 服务/);
});