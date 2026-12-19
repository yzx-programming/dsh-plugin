import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 先把 HOME/USERPROFILE 指到临时目录，再动态 import：feishu.js 的 ROOT 在求值时取 homedir。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-push-'));
process.env.USERPROFILE = home;
process.env.HOME = home;
const root = path.join(home, '.dsh', 'ai-workbench');
fs.mkdirSync(root, { recursive: true });
fs.writeFileSync(
  path.join(root, 'feishu.json'),
  JSON.stringify({ enabled: true, includeDm: true, chats: {} }),
);

const feishu = await import('../lib/feishu.js');

test('dsh-feishu 拍平消息入库：messageId/text/sender 映射成采集行', async () => {
  const time = Date.now();
  const added = await feishu.ingestPushedMessage({
    messageId: 'om_flat_1',
    chatId: 'oc_dm_1',
    chatType: 'p2p',
    sender: { id: 'ou_a', open_id: 'ou_a', sender_type: 'user' },
    text: '老板问进度，怎么回',
    msgType: 'text',
    mentions: [],
    parentId: '',
    rootId: '',
    threadId: '',
    time,
  });
  assert.equal(added, 1);
  const row = feishu.allMessages().find((m) => m.id === 'om_flat_1');
  assert.ok(row);
  assert.equal(row.chatId, 'oc_dm_1');
  assert.equal(row.chatType, 'p2p');
  assert.equal(row.text, '老板问进度，怎么回');
  assert.equal(row.senderId, 'ou_a');
  assert.equal(row.time, time);

  // 重复推送：靠 messageId 去重
  assert.equal(await feishu.ingestPushedMessage({ messageId: 'om_flat_1', chatId: 'oc_dm_1', text: 'x', msgType: 'text' }), 0);
  // 空事件不炸
  assert.equal(await feishu.ingestPushedMessage({}), 0);
});

test('旧 feishu.json 残留 notify 段不产生任何行为，也不会被读出来', () => {
  fs.writeFileSync(
    path.join(root, 'feishu.json'),
    JSON.stringify({ enabled: true, notify: { appId: 'cli_old', appSecret: 'secret' }, chats: {} }),
  );
  const config = feishu.readConfig();
  assert.equal(Object.prototype.hasOwnProperty.call(config, 'notify'), false);
  const state = feishu.feishuState({ messages: false });
  assert.equal(Object.prototype.hasOwnProperty.call(state, 'notify'), false);
  // 保存一次后磁盘上也应顺手清掉（saveConfig 不再写 notify）
  feishu.saveFeishuConfig({ pollMinutes: 7 });
  const onDisk = JSON.parse(fs.readFileSync(path.join(root, 'feishu.json'), 'utf8'));
  assert.equal(Object.prototype.hasOwnProperty.call(onDisk, 'notify'), false);
  assert.equal(onDisk.pollMinutes, 7);
});

test('富文本/媒体推送不入库（留给 REST 轮询按完整报文补）', async () => {
  const before = feishu.allMessages().length;
  assert.equal(await feishu.ingestPushedMessage({
    messageId: 'om_flat_img',
    chatId: 'oc_dm_1',
    chatType: 'p2p',
    sender: { id: 'ou_a', open_id: 'ou_a', sender_type: 'user' },
    text: '[图片]',
    msgType: 'image',
    mentions: [],
    time: Date.now(),
  }), 0);
  assert.equal(feishu.allMessages().length, before);
});
