import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 临时 HOME，绝不碰真实 ~/.dsh
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aiw-wsxp-'));
process.env.USERPROFILE = home;
process.env.HOME = home;
const root = path.join(home, '.dsh', 'ai-workbench');
fs.mkdirSync(root, { recursive: true });

// 模块：qhr 用 cwd 路径，feishu 用 workspaceId（需 sync 解析成路径）
fs.writeFileSync(
  path.join(root, 'modules.json'),
  JSON.stringify({
    modules: [
      { id: 'qhr', name: 'QHR', enabled: true, cwd: 'E:/repo/qhr', workspaceId: '' },
      { id: 'feishu', name: '飞书', enabled: true, cwd: '', workspaceId: 'ws_f' },
      { id: 'off', name: '停用', enabled: false, cwd: 'E:/repo/off', workspaceId: '' },
    ],
  }),
);
// 待办级覆盖：t1 归 qhr，工作区文件夹 E:/repo/todo-folder
fs.writeFileSync(
  path.join(root, 'todos.json'),
  JSON.stringify({ todos: [{ id: 't1', text: 'x', module: 'qhr', cwd: 'E:/repo/todo-folder', workspaceId: '' }] }),
);

const { syncWorkspaces, workspacePath } = await import('../lib/workspace-map.js');
const { resolveModuleByCwd } = await import('../lib/experience.js');

test('syncWorkspaces 持久化 id→路径，workspacePath 解析', () => {
  const r = syncWorkspaces([
    { workspaceId: 'ws_f', path: 'E:/repo/feishu', title: '飞书工作区' },
    { workspaceId: '', path: 'x' }, // 缺 id 丢弃
    { workspaceId: 'ws_nopath', path: '' }, // 缺 path 丢弃
  ]);
  assert.equal(r.ok, true);
  assert.equal(r.count, 1);
  assert.equal(workspacePath('ws_f'), 'E:/repo/feishu');
  assert.equal(workspacePath('ws_nopath'), '');
  // 落盘读回
  const onDisk = JSON.parse(fs.readFileSync(path.join(root, 'workspaces.json'), 'utf8'));
  assert.equal(onDisk.workspaces.ws_f.path, 'E:/repo/feishu');
});

test('resolveModuleByCwd：模块 cwd / workspaceId、待办 cwd 都能认到模块，路径归一化', () => {
  assert.equal(resolveModuleByCwd('E:/repo/qhr'), 'qhr');
  // workspaceId 经 sync 解析成路径后命中
  assert.equal(resolveModuleByCwd('E:/repo/feishu'), 'feishu');
  // 待办级工作区文件夹归到待办的模块
  assert.equal(resolveModuleByCwd('E:/repo/todo-folder'), 'qhr');
  // Windows 反斜杠 + 大小写 + 尾斜杠归一化
  assert.equal(resolveModuleByCwd('E:\\REPO\\QHR\\'), 'qhr');
  // 停用模块不认
  assert.equal(resolveModuleByCwd('E:/repo/off'), '');
  // 没配工作区的目录不认
  assert.equal(resolveModuleByCwd('E:/elsewhere'), '');
  assert.equal(resolveModuleByCwd(''), '');
});