import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createModuleStore } from '../lib/modules.js';

function tmpStore(seed) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-mod-'));
  if (seed) fs.writeFileSync(path.join(root, 'modules.json'), JSON.stringify(seed));
  return { store: createModuleStore(root), root };
}

test('种子迁移：无文件时从内置业务线生成 qhr/msg 等模块', () => {
  const { store } = tmpStore();
  const reg = store.read();
  const qhr = reg.modules.find((m) => m.id === 'qhr');
  assert.ok(qhr);
  assert.equal(qhr.preset, 'qhr-issue');
  assert.equal(qhr.watchAll, true);
  const msg = reg.modules.find((m) => m.id === 'msg');
  assert.equal(msg.preset, 'quectel-platform');
});

test('种子含 general：catch-all 模块启用、不绑群、不 watchAll、排最后', () => {
  const { store } = tmpStore();
  const reg = store.read();
  const general = reg.modules.find((m) => m.id === 'general');
  assert.ok(general);
  assert.equal(general.name, '通用');
  assert.equal(general.enabled, true);
  assert.deepEqual(general.chats, []);
  assert.equal(general.watchAll, false);
  assert.equal(general.loop, false);
  assert.equal(reg.modules[reg.modules.length - 1].id, 'general');
});

test('存量迁移：五模块旧文件 read() 后补出 general 并落盘', () => {
  const five = ['qhr', 'msg', 'todo', 'qmi', 'lr700a'].map((id, i) => ({
    id, name: id, enabled: true, order: i + 1, match: [], chats: [], watchAll: false,
    preset: '', triagePreset: '', provider: '', model: '', cwd: '', autoTodo: true, items: true, loop: false,
  }));
  const { store, root } = tmpStore({ version: 1, notifyChat: '', p2pRouting: 'ai', modules: five });
  assert.ok(!JSON.parse(fs.readFileSync(path.join(root, 'modules.json'), 'utf8')).modules.some((m) => m.id === 'general'));
  const general = store.read().modules.find((m) => m.id === 'general');
  assert.ok(general);
  assert.equal(general.enabled, true);
  // 落盘：磁盘文件里也应出现 general
  const onDisk = JSON.parse(fs.readFileSync(path.join(root, 'modules.json'), 'utf8'));
  assert.ok(onDisk.modules.some((m) => m.id === 'general'));
  // 五条老模块的配置没被迁移覆盖
  assert.equal(onDisk.modules.filter((m) => m.id !== 'general').length, 5);
});

test('路由：显式绑定 > 关键词 > general；停用模块不参与', () => {
  const { store } = tmpStore({ version: 1, notifyChat: '', p2pRouting: 'ai', modules: [
    { id: 'qhr', name: 'QHR', enabled: true, order: 1, match: ['qhr'], chats: ['oc_bind'], watchAll: true, preset: 'qhr-issue', triagePreset: '', provider: '', model: '', cwd: '', autoTodo: true, items: true, loop: false },
  ] });
  assert.equal(store.moduleOfChat('oc_bind', '随便什么名').id, 'qhr');
  assert.equal(store.moduleOfChat('oc_other', 'QHR问题群').id, 'qhr');
  assert.equal(store.moduleOfChat('oc_other', '闲聊群').id, 'general');
  store.saveModule({ id: 'qhr', enabled: false });
  assert.equal(store.moduleOfChat('oc_bind', 'QHR群').id, 'general');
});

test('watchAll 只对绑定群生效', () => {
  const { store } = tmpStore();
  store.save({ modules: [{ id: 'qhr', name: 'QHR', enabled: true, order: 1, match: ['qhr'], chats: ['oc_a'], watchAll: true, preset: '', triagePreset: '', provider: '', model: '', cwd: '', autoTodo: true, items: true, loop: false }] });
  assert.equal(store.isWatchAll('oc_a'), true);
  assert.equal(store.isWatchAll('oc_keyword_only'), false); // 仅关键词命中不 watchAll
});

test('sticky 私聊绑定：最近20条≥60%同模块则写入 chats', () => {
  const { store } = tmpStore();
  const votes = Array.from({ length: 20 }, (_, i) => (i < 13 ? 'qhr' : 'general'));
  const bound = store.maybeStickyBind('oc_dm', votes);
  assert.equal(bound, 'qhr');
  assert.ok(store.read().modules.find((m) => m.id === 'qhr').chats.includes('oc_dm'));
  assert.equal(store.maybeStickyBind('oc_dm2', ['qhr', 'general']), null); // 样本不足
});

test('save 校验：id 唯一、非法 id 拒绝、enabled 默认', () => {
  const { store } = tmpStore();
  assert.throws(() => store.saveModule({ id: '../x', name: 'bad' }));
  const saved = store.saveModule({ id: 'qhr', name: 'QHR新', chats: ['oc_1'] });
  assert.equal(saved.name, 'QHR新');
  assert.equal(store.read().modules.filter((m) => m.id === 'qhr').length, 1);
});
