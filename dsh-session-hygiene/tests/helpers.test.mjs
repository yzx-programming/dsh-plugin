import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSummary, formatTitle, truncateUtf8 } from '../index.js';

test('parseSummary 提取标记行简述，兼容全角冒号/加粗/引号围栏', () => {
  assert.equal(parseSummary('建议会话名称：招聘流程'), '招聘流程');
  assert.equal(parseSummary('**建议会话名称:** 招聘流程'), '招聘流程');
  assert.equal(parseSummary('正文前言\n建议会话名称：「招聘流程」\n后续'), '招聘流程');
  assert.equal(parseSummary('没有标记的正文'), undefined);
  assert.equal(parseSummary(''), undefined);
});

test('formatTitle 按创建时间补成 日期-简述-HHMM', () => {
  const createdAt = new Date(2026, 11, 4, 16, 33, 0).getTime(); // 本地 2026-12-04 16:33
  assert.equal(formatTitle('招聘流程', createdAt), '20261204-招聘流程-1633');
});

test('formatTitle 简述已带日期前缀则视为整名直接用', () => {
  assert.equal(formatTitle('20261204-招聘流程-1633', 0), '20261204-招聘流程-1633');
});

test('truncateUtf8 按字节截断不劈开码点', () => {
  assert.equal(truncateUtf8('招聘流程上线', 6), '招聘'); // 2 汉字 6 字节
  assert.equal(truncateUtf8('abc', 10), 'abc');
});