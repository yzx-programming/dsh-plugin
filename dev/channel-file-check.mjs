/**
 * 一次性校验（不连飞书、不碰真实 ~/.dsh、不重启 DSH）：
 * 1) sendMarkdownDoc：document.create → document.convert → documentBlockDescendant.create
 *    的顺序、parent 用 document_id、链接域名；失败路径都抛错（调用方降级）。
 * 2) fileTypeOf：扩展名 → im.file.create 的 file_type 映射。
 * 3) sendFile / sendImage：空文件 / 超限 / 未连接的报错顺序。
 *
 * 跑法：node dev/channel-file-check.mjs
 */
import assert from 'node:assert/strict';

import { docUrl, fileTypeOf, sendFile, sendImage, sendMarkdownDoc } from '../lib/channel.js';

const calls = [];
const fakeClient = {
  docx: {
    v1: {
      document: {
        async create({ data }) {
          calls.push({ kind: 'create', title: data.title });
          return { code: 0, data: { document: { document_id: 'doxcn_test' } } };
        },
        async convert({ data }) {
          calls.push({ kind: 'convert', content_type: data.content_type, content: data.content });
          return {
            code: 0,
            data: {
              first_level_block_ids: ['b1', 'b2'],
              blocks: [
                { block_id: 'b1', parent_id: 'doc', children: [], block_type: 3, heading1: { elements: [{ text_run: { content: '标题' } }] } },
                { block_id: 'b2', parent_id: 'doc', children: [], block_type: 2, text: { elements: [{ text_run: { content: '正文' } }] } },
              ],
            },
          };
        },
      },
      documentBlockDescendant: {
        async create({ data, path }) {
          calls.push({
            kind: 'descendant',
            children_id: data.children_id,
            blocks: (data.descendants || []).map((block) => block.block_id),
            path,
          });
          return { code: 0, data: {} };
        },
      },
    },
  },
  tenant: { v2: { tenant: { async query() { return { code: 0, data: { tenant: { domain: 'acme.feishu.cn' } } }; } } } },
};

const doc = await sendMarkdownDoc('对接文档', '# 对接说明\n\n- 一\n', { client: fakeClient });
assert.deepEqual(calls.map((row) => row.kind), ['create', 'convert', 'descendant'], '顺序：建文档 → 转换 → 写块');
assert.equal(calls[0].title, '对接文档', '标题=文件名去扩展名');
assert.equal(calls[1].content_type, 'markdown');
assert.deepEqual(calls[2].children_id, ['b1', 'b2'], '一级块 id 全部挂上');
assert.deepEqual(calls[2].blocks, ['b1', 'b2'], 'descendants 带块内容');
assert.deepEqual(calls[2].path, { document_id: 'doxcn_test', block_id: 'doxcn_test' }, 'parent 用 document_id');
assert.equal(doc.documentId, 'doxcn_test');
assert.equal(doc.url, 'https://acme.feishu.cn/docx/doxcn_test', '链接用企业域名');

// 不返回 document_id → 抛错
const badClient = {
  docx: { v1: { ...fakeClient.docx.v1, document: { ...fakeClient.docx.v1.document, async create() { return { code: 0, data: {} }; } } } },
  tenant: fakeClient.tenant,
};
let err = '';
try {
  await sendMarkdownDoc('t', 'm', { client: badClient });
} catch (error) {
  err = error.message;
}
assert.match(err, /document_id/, '缺 document_id 要抛错');

// 接口报错 → 抛错（bridge 据此降级发 md 文件）
const failClient = {
  docx: { v1: { ...fakeClient.docx.v1, document: { ...fakeClient.docx.v1.document, async create() { return { code: 999, msg: 'no permission' }; } } } },
  tenant: fakeClient.tenant,
};
err = '';
try {
  await sendMarkdownDoc('t', 'm', { client: failClient });
} catch (error) {
  err = error.message;
}
assert.match(err, /no permission/, '接口报错原样带出');

// SDK 无 docx → 抛清晰错误
err = '';
try {
  await sendMarkdownDoc('t', 'm', { client: { tenant: fakeClient.tenant } });
} catch (error) {
  err = error.message;
}
assert.match(err, /不支持云文档/, '无 docx 接口时抛清晰错误');

// docUrl：域名兜底
assert.equal(docUrl('abc'), 'https://open.feishu.cn/docx/abc');
assert.equal(docUrl('abc', 'https://x.feishu.cn/'), 'https://x.feishu.cn/docx/abc');
assert.equal(docUrl(''), '');

// fileTypeOf：飞书只认七种，其余一律 stream
assert.equal(fileTypeOf('a.pdf'), 'pdf');
assert.equal(fileTypeOf('a.DOCX'), 'doc');
assert.equal(fileTypeOf('a.xlsx'), 'xls');
assert.equal(fileTypeOf('a.pptx'), 'ppt');
assert.equal(fileTypeOf('a.mp4'), 'mp4');
assert.equal(fileTypeOf('a.opus'), 'opus');
assert.equal(fileTypeOf('a.md'), 'stream');
assert.equal(fileTypeOf('a.txt'), 'stream');
assert.equal(fileTypeOf('a.csv'), 'stream');
assert.equal(fileTypeOf(''), 'stream');

// sendFile / sendImage：本地校验先于连接检查（调用方可以提前失败）
const expectRejects = async (fn, pattern, label) => {
  let message = '';
  try {
    await fn();
  } catch (error) {
    message = String((error && error.message) || error);
  }
  assert.match(message, pattern, label + '：' + message);
};
await expectRejects(() => sendFile('oc', { buffer: Buffer.alloc(0), name: 'a.md' }), /为空/, '空文件');
await expectRejects(() => sendFile('oc', { buffer: Buffer.alloc(31 * 1024 * 1024), name: 'a.md' }), /30MB/, '超 30MB');
await expectRejects(() => sendFile('oc', { buffer: Buffer.from('x'), name: 'a.md' }), /未连接/, '合法内容才报未连接');
await expectRejects(() => sendFile('', { buffer: Buffer.from('x'), name: 'a.md' }), /chatId/, '缺 chatId');
await expectRejects(() => sendImage('oc', { buffer: Buffer.alloc(0), name: 'a.png' }), /为空/, '空图');
await expectRejects(() => sendImage('oc', { buffer: Buffer.alloc(11 * 1024 * 1024), name: 'a.png' }), /10MB/, '图片超 10MB');

console.log('channel file/doc check: all assertions passed');
