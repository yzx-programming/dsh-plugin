import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createModuleStore } from '../lib/modules.js';
import { createGroupClassStore } from '../lib/group-classes.js';

/** 同一临时 root 下的一对 store：模块注册表 + 手动群分类（互不碰真实 ~/.dsh）。 */
function tmpPair(seedClass) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-cls-'));
  if (seedClass) fs.writeFileSync(path.join(root, 'group-classes.json'), JSON.stringify(seedClass));
  return { root, store: createModuleStore(root), classes: createGroupClassStore(root) };
}

function classIds(store) {
  return store.read().classes.map((c) => c.id);
}

test('种子：首次按业务模块预建分类 + 通用（moduleId 空、排最后）', () => {
  const { classes } = tmpPair();
  const data = classes.read();
  for (const id of ['qhr', 'msg', 'todo', 'qmi', 'lr700a', 'general']) {
    assert.ok(data.classes.some((c) => c.id === id), `缺分类 ${id}`);
  }
  assert.equal(data.classes.find((c) => c.id === 'qhr').moduleId, 'qhr');
  const general = data.classes.find((c) => c.id === 'general');
  assert.equal(general.name, '通用');
  assert.equal(general.moduleId, '');
  assert.equal(data.classes[data.classes.length - 1].id, 'general');
  assert.deepEqual(data.assign, {});
});

test('addClass：自动生成 id、去重校验、首尾 order 递增', () => {
  const { classes } = tmpPair();
  const added = classes.addClass({ name: '密码策略', moduleId: '' });
  assert.match(added.id, /^cls-\d+$/);
  assert.equal(classes.read().classes.find((c) => c.id === added.id).name, '密码策略');
  assert.throws(() => classes.addClass({ name: '重复', id: 'qhr' }));
  assert.throws(() => classes.addClass({ name: '' }));
  assert.throws(() => classes.addClass({ name: 'x', id: 'Bad Id' }));
});

test('assign / batchAssign / classOfChat / moduleIdOfClass', () => {
  const { classes } = tmpPair();
  classes.assign('oc_a', 'qhr');
  classes.batchAssign(['oc_b', 'oc_c'], 'msg');
  assert.equal(classes.classOfChat('oc_a'), 'qhr');
  assert.equal(classes.classOfChat('oc_b'), 'msg');
  assert.equal(classes.classOfChat('oc_unknown'), '');
  assert.equal(classes.moduleIdOfClass('qhr'), 'qhr');
  assert.equal(classes.moduleIdOfClass('general'), '');
  assert.equal(classes.moduleOfChatViaClass('oc_a'), 'qhr');
  // 空 classId = 取消分配，归通用
  classes.assign('oc_a', '');
  assert.equal(classes.classOfChat('oc_a'), '');
  assert.equal(classes.moduleOfChatViaClass('oc_a'), '');
});

test('renameClass / setClassModule / removeClass 清 assign 且通用不可删', () => {
  const { classes } = tmpPair();
  classes.renameClass('qhr', 'QHR 问题');
  classes.setClassModule('qhr', 'msg');
  assert.equal(classes.read().classes.find((c) => c.id === 'qhr').name, 'QHR 问题');
  assert.equal(classes.moduleIdOfClass('qhr'), 'msg');
  classes.assign('oc_a', 'qhr');
  classes.removeClass('qhr');
  assert.ok(!classIds(classes).includes('qhr'));
  assert.equal(classes.classOfChat('oc_a'), '');
  assert.equal(classes.read().assign.oc_a, undefined);
  assert.throws(() => classes.removeClass('general'));
  assert.throws(() => classes.removeClass('nope'));
});

test('幂等：存量文件不覆盖用户分类/分配，只补 general', () => {
  const { classes } = tmpPair({
    classes: [{ id: 'mine', name: '我建的', moduleId: '', order: 1 }],
    assign: { oc_a: 'mine' },
  });
  const data = classes.read();
  assert.deepEqual(classIds(classes), ['mine', 'general']); // 不重新种业务线分类
  assert.equal(data.assign.oc_a, 'mine');
  // 再读一次仍然稳定（不重复追加 general）
  assert.deepEqual(classIds(classes), ['mine', 'general']);
});

test('路由：手动分类优先于关键词，显式 chats 绑定仍最高', () => {
  const { store, classes } = tmpPair();
  // 「QHR问题群」名字会命中 qhr 关键词；手动分到 msg 分类后应走 msg
  classes.assign('oc_cls', 'msg');
  assert.equal(store.moduleOfChat('oc_cls', 'QHR问题群').id, 'msg');
  classes.assign('oc_cls', '');
  assert.equal(store.moduleOfChat('oc_cls', 'QHR问题群').id, 'qhr');
  // 显式绑定优先级高于手动分类
  store.saveModule({ id: 'todo', name: '待办中台', chats: ['oc_bind'] });
  classes.assign('oc_bind', 'msg');
  assert.equal(store.moduleOfChat('oc_bind', '随便').id, 'todo');
  // 分类映射到停用模块时退回关键词，不吞消息
  store.saveModule({ id: 'msg', enabled: false });
  classes.assign('oc_cls2', 'msg');
  assert.equal(store.moduleOfChat('oc_cls2', 'QHR问题群').id, 'qhr');
});
