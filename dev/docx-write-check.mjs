/**
 * 云文档写块校验（不连飞书）：只测 sendMarkdownDoc 的写块契约，用假 Client 断言：
 * 1) documentBlockChildren.create（创建块）成功：children 只含白名单业务字段；
 * 2) 创建块报 1770001 → 回退 documentBlockDescendant.create（临时 block_id + children）；
 * 3) 两个接口都失败 → 抛出带 code / log_id 的错误；
 * 4) markdown 图片语法在 convert 前被改写成纯文本链接；
 * 5) 白名单清洗确实删掉了 convert 返回里的只读字段（parent_id/children/block_id/
 *    comment_ids/style.sequence/table.cells/merge_info）。
 *
 * 跑法：node dev/docx-write-check.mjs
 */
import assert from 'node:assert/strict';

import { sendMarkdownDoc } from '../lib/channel.js';

// channel 里的批次间隔是 unref 定时器（不拖住宿主退出）；测试进程没有别的句柄，
// 需要一个 ref 的 keep-alive 才能等它走完。
const keepAlive = setInterval(() => {}, 50);

const tenant = { v2: { tenant: { async query() { return { code: 0, data: { tenant: { domain: 'acme.feishu.cn' } } }; } } } };

// convert 返回的“查询形状”块：每块都带只读字段，模拟真实返回。
function convertResult() {
  return {
    code: 0,
    data: {
      first_level_block_ids: ['b1', 'b2'],
      blocks: [
        {
          block_id: 'b1',
          parent_id: 'docroot',
          children: [],
          block_type: 3,
          heading1: {
            style: { align: 1, sequence: 'seq-1' },
            elements: [{ text_run: { content: '标题', text_element_style: { bold: true, comment_ids: ['c1'] } } }],
          },
          comment_ids: ['c1'],
        },
        {
          block_id: 'b2',
          parent_id: 'docroot',
          children: [],
          block_type: 2,
          text: {
            elements: [{ text_run: { content: '正文' } }],
          },
        },
      ],
    },
  };
}

function makeClient({ childrenImpl, descendantImpl } = {}) {
  return {
    docx: {
      v1: {
        document: {
          async create() {
            return { code: 0, data: { document: { document_id: 'doxcn_doc' } } };
          },
          async convert({ data }) {
            makeClient.lastConvert = data;
            return convertResult();
          },
        },
        // 默认没有 children / descendant：由各用例按需注入，模拟不同 SDK 版本。
        ...(childrenImpl ? { documentBlockChildren: { create: childrenImpl } } : {}),
        ...(descendantImpl ? { documentBlockDescendant: { create: descendantImpl } } : {}),
      },
    },
    tenant,
  };
}

// ── 1) 创建块成功：白名单清洗 ─────────────────────────────────────
const childrenCalls = [];
const childrenClient = makeClient({
  childrenImpl: async (payload) => {
    childrenCalls.push(payload);
    return { code: 0, data: { children: [] } };
  },
});
const okDoc = await sendMarkdownDoc('标题', '![图一](https://example.com/a.png)\n\n正文', { client: childrenClient });
assert.equal(okDoc.documentId, 'doxcn_doc');
assert.equal(childrenCalls.length, 1, '只调一次创建块');
assert.deepEqual(childrenCalls[0].path, { document_id: 'doxcn_doc', block_id: 'doxcn_doc' }, '父块用 document_id');
const written = childrenCalls[0].data.children;
assert.equal(written.length, 2, '两个一级块都写入');
assert.deepEqual(written.map((block) => block.block_type), [3, 2], 'block_type 保留');
// 只读字段全部清掉
for (const block of written) {
  assert.equal(block.block_id, undefined, '创建块 children 不带 block_id');
  assert.equal(block.parent_id, undefined, 'parent_id 已删');
  assert.equal('children' in block, false, 'children 已删（顶层块无子块）');
  assert.equal(block.comment_ids, undefined, '块级 comment_ids 已删');
}
assert.equal(written[0].heading1.style.sequence, undefined, 'style.sequence 已删（只读）');
assert.deepEqual(written[0].heading1.style, { align: 1 }, 'style 只留白名单字段');
assert.equal(written[0].heading1.elements[0].text_run.text_element_style.comment_ids, undefined, '元素级 comment_ids 已删');
assert.equal(written[0].heading1.elements[0].text_run.text_element_style.bold, true, '元素样式保留业务字段');

// ── 2) markdown 图片 → 纯文本链接 ────────────────────────────────
const convertPayload = makeClient.lastConvert;
assert.equal(convertPayload.content_type, 'markdown');
assert.ok(!convertPayload.content.includes('!['), 'convert 前已无图片语法');
assert.ok(convertPayload.content.includes('[图片：图一](https://example.com/a.png)'), '图片改写为文本链接');
// 尖括号 URL 与 title 也能改写
const imageClient = makeClient({ childrenImpl: async () => ({ code: 0, data: {} }) });
await sendMarkdownDoc('t', '![a b](<https://x/y z.png>)\n![c](https://x/y.png "t")', { client: imageClient });
assert.ok(makeClient.lastConvert.content.includes('[图片：a b](https://x/y z.png)'), '尖括号 URL 改写');
assert.ok(makeClient.lastConvert.content.includes('[图片：c](https://x/y.png)'), '带 title 的 URL 改写');

// ── 3) 创建块报 1770001 → 回退创建嵌套块 ─────────────────────────
const descendantCalls = [];
const fallbackClient = makeClient({
  childrenImpl: async () => ({ code: 1770001, msg: 'invalid param' }),
  descendantImpl: async (payload) => {
    descendantCalls.push(payload);
    return { code: 0, data: { block_id_relations: [] } };
  },
});
await sendMarkdownDoc('标题', '正文', { client: fallbackClient });
assert.equal(descendantCalls.length, 1, '创建块失败后回退创建嵌套块');
const descPayload = descendantCalls[0];
assert.deepEqual(descPayload.path, { document_id: 'doxcn_doc', block_id: 'doxcn_doc' });
assert.deepEqual(descPayload.data.children_id, ['tmp1', 'tmp2'], 'children_id 用本批临时 ID');
assert.equal(descPayload.data.descendants.length, 2);
assert.deepEqual(descPayload.data.descendants.map((block) => block.block_id), ['tmp1', 'tmp2'], 'descendants 用临时 block_id');
assert.equal('children' in descPayload.data.descendants[0], false, '叶子块不带 children');
assert.equal(descPayload.data.descendants[0].parent_id, undefined, 'descendants 不带 parent_id');
assert.equal(descPayload.data.descendants[0].comment_ids, undefined, 'descendants 不带 comment_ids');

// ── 4) 只有创建嵌套块（旧 SDK）也能写 ────────────────────────────
const onlyDescCalls = [];
const oldSdkClient = makeClient({
  descendantImpl: async (payload) => {
    onlyDescCalls.push(payload);
    return { code: 0, data: {} };
  },
});
await sendMarkdownDoc('t', '正文', { client: oldSdkClient });
assert.equal(onlyDescCalls.length, 1, '无创建块接口时直接用创建嵌套块');

// ── 5) 两个接口都失败 → 抛出带 code / log_id 的诊断 ──────────────
const failClient = makeClient({
  childrenImpl: async () => ({ code: 1770001, msg: 'invalid param' }),
  descendantImpl: async () => {
    // 模拟 axios 异常：飞书 log_id 在响应头 x-tt-logid。
    throw { code: 1770001, message: 'Request failed with status code 400', response: { data: { code: 1770001, msg: 'invalid param' }, headers: { 'x-tt-logid': 'LOG-1770001-abc' } } };
  },
});
let failure = null;
try {
  await sendMarkdownDoc('t', '正文', { client: failClient });
} catch (error) {
  failure = error;
}
assert.ok(failure, '两个接口都失败时必须抛错');
assert.match(failure.message, /1770001/, '错误信息带 code');
assert.match(failure.message, /LOG-1770001-abc/, '错误信息带 log_id');
assert.equal(failure.code, 1770001, 'error.code 可用于降级判断');
assert.equal(failure.logId, 'LOG-1770001-abc', 'error.logId 供 bridge 降级提示');
assert.match(failure.message, /请求=/, '错误信息带请求摘要');
assert.ok(!failure.message.includes('Bearer'), '请求摘要不含鉴权 token');

// ── 6) 表格：必须走创建嵌套块，merge_info/cells 被清洗 ───────────
const tableChildrenCalls = [];
const tableDescCalls = [];
const tableClient = makeClient({
  childrenImpl: async () => {
    tableChildrenCalls.push(1);
    return { code: 0, data: {} };
  },
  descendantImpl: async (payload) => {
    tableDescCalls.push(payload);
    return { code: 0, data: {} };
  },
});
// 覆盖 convert 返回：一个表格块（31）+ 两个单元格（32）+ 单元格里的文本（2）。
tableClient.docx.v1.document.convert = async () => ({
  code: 0,
  data: {
    first_level_block_ids: ['tb'],
    blocks: [
      { block_id: 'tb', parent_id: 'docroot', children: [], block_type: 31, table: { cells: ['tc1', 'tc2'], property: { row_size: 1, column_size: 2, merge_info: [{ row_span: 1, col_span: 1 }] } } },
      { block_id: 'tc1', parent_id: 'tb', children: ['p1'], block_type: 32, table_cell: {} },
      { block_id: 'p1', parent_id: 'tc1', children: [], block_type: 2, text: { elements: [{ text_run: { content: 'A' } }] } },
      { block_id: 'tc2', parent_id: 'tb', children: ['p2'], block_type: 32, table_cell: {} },
      { block_id: 'p2', parent_id: 'tc2', children: [], block_type: 2, text: { elements: [{ text_run: { content: 'B' } }] } },
    ],
  },
});
await sendMarkdownDoc('表格', '| a | b |', { client: tableClient });
assert.equal(tableChildrenCalls.length, 0, '含容器块时不走创建块');
assert.equal(tableDescCalls.length, 1, '含容器块时直接创建嵌套块');
const tableBlocks = tableDescCalls[0].data.descendants;
const tableBlock = tableBlocks.find((block) => block.block_type === 31);
const cellBlock = tableBlocks.find((block) => block.block_type === 32);
assert.deepEqual(tableBlock.table.property, { row_size: 1, column_size: 2 }, 'merge_info 已删、property 保留');
assert.equal(tableBlock.table.cells, undefined, 'table.cells 是只读的，不写入');
assert.deepEqual(tableBlock.children, ['tmp2', 'tmp4'], '表格 children 用单元格临时 ID');
assert.deepEqual(cellBlock.children, ['tmp3'], '单元格 children 用文本临时 ID');
assert.deepEqual(tableDescCalls[0].data.children_id, ['tmp1'], 'children_id 只放第一级块');

// ── 7) convert 把内容包进 page 根 + 残留 Image 块：展开 page、丢弃图片 ──
const pageCalls = [];
const pageClient = makeClient({
  childrenImpl: async (payload) => {
    pageCalls.push(payload);
    return { code: 0, data: {} };
  },
});
pageClient.docx.v1.document.convert = async () => ({
  code: 0,
  data: {
    first_level_block_ids: ['page1'],
    blocks: [
      { block_id: 'page1', children: ['h1', 'img1'], block_type: 1, page: { elements: [] } },
      { block_id: 'h1', children: [], block_type: 3, heading1: { elements: [{ text_run: { content: 'T' } }] } },
      { block_id: 'img1', children: [], block_type: 27, image: { token: 'img_tok', width: 1, height: 1 } },
    ],
  },
});
await sendMarkdownDoc('t', 'x', { client: pageClient });
assert.equal(pageCalls.length, 1, 'page 根展开后仍走创建块');
assert.deepEqual(
  pageCalls[0].data.children.map((block) => block.block_type),
  [3],
  'page 根被展开成子块；Image 块（27）被丢弃',
);

// ── 8) 普通块与表格交替：按文档顺序分段写（创建块 → 嵌套块 → 创建块）──
const mixedOrder = [];
const mixedClient = makeClient({
  childrenImpl: async (payload) => {
    mixedOrder.push({ kind: 'children', types: payload.data.children.map((block) => block.block_type) });
    return { code: 0, data: {} };
  },
  descendantImpl: async (payload) => {
    mixedOrder.push({ kind: 'descendant', types: payload.data.children_id.map((id) => id) });
    return { code: 0, data: {} };
  },
});
mixedClient.docx.v1.document.convert = async () => ({
  code: 0,
  data: {
    first_level_block_ids: ['h', 'tb', 'p'],
    blocks: [
      { block_id: 'h', children: [], block_type: 3, heading1: { elements: [{ text_run: { content: 'T' } }] } },
      { block_id: 'tb', children: [], block_type: 31, table: { cells: ['c1'], property: { row_size: 1, column_size: 1 } } },
      { block_id: 'c1', parent_id: 'tb', children: ['p1'], block_type: 32, table_cell: {} },
      { block_id: 'p1', parent_id: 'c1', children: [], block_type: 2, text: { elements: [{ text_run: { content: 'A' } }] } },
      { block_id: 'p', children: [], block_type: 2, text: { elements: [{ text_run: { content: 'B' } }] } },
    ],
  },
});
await sendMarkdownDoc('混合', 'x', { client: mixedClient });
assert.deepEqual(mixedOrder.map((row) => row.kind), ['children', 'descendant', 'children'], '按顺序分段写');
assert.deepEqual(mixedOrder[0].types, [3], '第一段普通块走创建块');
assert.deepEqual(mixedOrder[2].types, [2], '表格后的普通块继续走创建块');

// ── 9) 创建块失败后，后续普通段也改走嵌套块（不再反复撞错）──
const failThenNested = [];
const failOnceClient = makeClient({
  childrenImpl: async () => ({ code: 1770001, msg: 'invalid param' }),
  descendantImpl: async (payload) => {
    failThenNested.push(payload.data.children_id.length);
    return { code: 0, data: {} };
  },
});
failOnceClient.docx.v1.document.convert = async () => ({
  code: 0,
  data: {
    first_level_block_ids: ['a', 'tb', 'b'],
    blocks: [
      { block_id: 'a', children: [], block_type: 2, text: { elements: [{ text_run: { content: 'A' } }] } },
      { block_id: 'tb', children: [], block_type: 31, table: { cells: ['c1'], property: { row_size: 1, column_size: 1 } } },
      { block_id: 'c1', parent_id: 'tb', children: ['p1'], block_type: 32, table_cell: {} },
      { block_id: 'p1', parent_id: 'c1', children: [], block_type: 2, text: { elements: [{ text_run: { content: 'X' } }] } },
      { block_id: 'b', children: [], block_type: 2, text: { elements: [{ text_run: { content: 'B' } }] } },
    ],
  },
});
await sendMarkdownDoc('降级', 'x', { client: failOnceClient });
// 第一段创建块失败（a）→ 嵌套块写 a；表格段 tb 嵌套块；后续普通段 b 也改走嵌套块。
assert.equal(failThenNested.length, 3, '创建块失败后：失败段 + 表格段 + 后续普通段都走嵌套块');
assert.deepEqual(failThenNested, [1, 1, 1], '每段各写一次，且未重复写入已成功的前缀');

clearInterval(keepAlive);
console.log('docx write check: all assertions passed');
