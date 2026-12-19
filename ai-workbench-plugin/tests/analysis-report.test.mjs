import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as reports from '../lib/analysis-report.js';

const tool = 'ai_workbench_report';
test('only a successful matching tool result captures a report in the current turn', () => {
  const capture = reports.createReportCapture();
  const call = { type: 'tool/call', data: { name: tool, callId: 'c1', arguments: JSON.stringify({ conclusion: '核对审批节点', evidence: [{ claim: '任务缺失', source: '日志' }] }) } };
  const result = { type: 'tool/result', data: { message: { toolCallId: 'c1' } } };
  capture.accept(call);
  capture.accept(result);
  assert.equal(capture.report, null);
  capture.accept({ type: 'turn/start' });
  capture.accept(result);
  assert.equal(capture.report, null);
  capture.accept(call);
  capture.accept({ ...result, data: { message: { toolCallId: 'c1', isError: true } } });
  capture.accept(result);
  assert.equal(capture.report, null);
  capture.accept({ ...call, data: { ...call.data, callId: 'c2' } });
  capture.accept({ ...result, data: { message: { toolCallId: 'c2' } } });
  assert.equal(capture.report.conclusion, '核对审批节点');
  assert.deepEqual(capture.report.evidence, [{ claim: '任务缺失', source: '日志' }]);
  capture.accept({ type: 'turn/start' });
  assert.equal(capture.report, null);
});

test('report validation rejects blank conclusions and foreign identity fields', () => {
  assert.throws(() => reports.normalizeReport({ conclusion: ' ' }));
  assert.throws(() => reports.normalizeReport({ conclusion: '结论', sessionId: 'different' }));
  assert.throws(() => reports.normalizeReport({ conclusion: '结论', questions: Array(11).fill({ question: '问题' }) }));
});
