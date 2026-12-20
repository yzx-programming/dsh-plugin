import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runTeamCli } from '../lib/team-cli.js';
import { loadTeamTemplates } from '../lib/teams.js';
import { tempDir, FakeCli, FakeServer, quietLogger } from './helpers.mjs';

function harness(extra = {}) {
  const dir = tempDir('herdr-team-');
  const file = join(dir, 'team.json');
  const templatesFile = join(dir, 'team-templates.json');
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const cli = extra.cli || new FakeCli();
  const server = extra.server || new FakeServer();
  const out = [];
  const err = [];
  const trusted = [];
  let seq = 0;
  const run = (args) => runTeamCli(args, {
    cli, server, file, templatesFile, out: (s) => out.push(s), err: (s) => err.push(s),
    templates: loadTeamTemplates({ file: templatesFile }),
    makeName: (slot) => `t-${++seq}-${slot}`,
    trust: (cwd) => { trusted.push(cwd); return { trusted: true }; },
    sleep: async () => {},
    logger: quietLogger,
    ...extra.deps,
  });
  return { dir, file, templatesFile, repo, cli, server, out, err, trusted, run };
}

test('team-cli: help, templates and empty status', async () => {
  const h = harness();
  assert.equal(await h.run([]), 0);
  assert.match(h.out.join('\n'), /herdr-team start/);
  h.out.length = 0;
  assert.equal(await h.run(['help']), 0);
  assert.match(h.out.join('\n'), /--focus/);
  h.out.length = 0;
  assert.equal(await h.run(['templates']), 0);
  const tpl = h.out.join('\n');
  assert.match(tpl, /frontend-backend/);
  assert.match(tpl, /builder-reviewer/);
  assert.match(tpl, /左栏 前端（claude）/);
  h.out.length = 0;
  assert.equal(await h.run(['status']), 0);
  assert.match(h.out.join('\n'), /还没有由 herdr-team 打开的工位/);
  assert.equal(h.err.length, 0);
  assert.equal(h.cli.calls.length, 0);
});

test('team-cli: start default layout, save record, status and close', async () => {
  const h = harness();
  const code = await h.run(['start', '--cwd', h.repo, '--title', '双栏任务', '--focus']);
  assert.equal(code, 0, h.err.join('\n'));
  assert.match(h.out.join('\n'), /已开工位 tm[0-9a-z]+「双栏任务」/);
  assert.equal(h.cli.count('workspaceCreate'), 1);
  assert.deepEqual(h.cli.named('workspaceCreate')[0], { cwd: h.repo, label: '双栏任务', focus: true });
  assert.deepEqual(h.cli.named('paneSplit'), [
    { pane: 'pane-root-1', direction: 'right', ratio: 0.5, cwd: h.repo, focus: false },
  ]);
  assert.deepEqual(h.cli.named('startAgent').map((a) => [a.name, a.kind, a.pane]), [
    ['t-1-left', 'claude', 'pane-root-1'],
    ['t-2-right', 'claude', 'pane-root-1'.replace('root-1', 'split-1')],
  ]);
  assert.deepEqual(h.trusted, [h.repo]);
  assert.equal(h.server.calls[0].autoStart, true);
  const saved = JSON.parse(readFileSync(h.file, 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(saved.teams.length, 1);
  const team = saved.teams[0];
  assert.equal(team.title, '双栏任务');
  assert.equal(team.template, 'frontend-backend');
  assert.equal(team.workspaceId, 'workspace-1');
  assert.equal(team.cwd, h.repo);
  assert.deepEqual(team.panes.map((p) => [p.slot, p.role, p.kind, p.cwd, p.paneId, p.agentName]), [
    ['left', '前端', 'claude', h.repo, 'pane-root-1', 't-1-left'],
    ['right', '后端', 'claude', h.repo, 'pane-split-1', 't-2-right'],
  ]);

  // a second run with defaults uses template title and appends newest first
  h.out.length = 0;
  assert.equal(await h.run(['start', '--cwd', h.repo]), 0, h.err.join('\n'));
  assert.match(h.out.join('\n'), /模板：frontend-backend/);
  assert.equal(JSON.parse(readFileSync(h.file, 'utf8')).teams.length, 2);
  assert.equal(h.cli.named('workspaceCreate')[1].focus, false);

  // status materializes agent status; partial roster stamps 未找到
  h.cli.agents = [{ pane_id: 'pane-root-1', agent_status: 'working' }];
  h.out.length = 0;
  assert.equal(await h.run(['status']), 0);
  const status = h.out.join('\n');
  assert.match(status, /左栏 · 前端（claude）· t-\d+-left · pane pane-root-1 · \[working\]/);
  assert.match(status, /右栏 · 后端（claude）· t-\d+-right · pane pane-split-1 · \[未找到\]/);

  // roster failure still exits 0 and prints a warning
  h.cli.fail.listAgents = 'roster down';
  h.out.length = 0;
  assert.equal(await h.run(['status']), 0);
  assert.match(h.out.join('\n'), /Herdr 名册读取失败：roster down/);

  // close by unique id (full id is always unambiguous)
  const prefix = team.id;
  h.server.calls.length = 0;
  assert.equal(await h.run(['close', prefix]), 0, h.err.join('\n'));
  assert.equal(h.cli.named('workspaceClose')[0].id, 'workspace-1');
  assert.equal(h.server.calls[0].autoStart, false);
  assert.equal(JSON.parse(readFileSync(h.file, 'utf8')).teams.length, 1);
  assert.equal(h.cli.count('workspaceClose'), 1);

  // closing unknown / already closed fails cleanly
  assert.equal(await h.run(['close', prefix]), 1);
  assert.match(h.err.join('\n'), /未找到工位/);
  assert.equal(await h.run(['close']), 2);
});

test('team-cli: custom multi-level template, relative pane cwd and kind filters', async () => {
  const h = harness();
  mkdirSync(join(h.repo, 'web'));
  mkdirSync(join(h.repo, 'api'));
  mkdirSync(join(h.repo, 'tests'));
  writeFileSync(h.templatesFile, JSON.stringify({ templates: [{
    id: 'stack', title: '全栈三栏', layout: {
      direction: 'right', ratio: 0.4,
      first: { slot: 'left', role: '前端', kind: 'claude', cwd: 'web' },
      second: {
        direction: 'down',
        first: { slot: 'right', role: '后端', kind: 'codex', cwd: 'api' },
        second: { slot: 'bottom', role: '测试', kind: 'claude', cwd: 'tests' },
      },
    },
  }] }));
  const code = await h.run(['start', '--template', 'stack', '--cwd', h.repo, '--title', '全栈']);
  assert.equal(code, 0, h.err.join('\n'));
  assert.deepEqual(h.cli.named('paneSplit'), [
    { pane: 'pane-root-1', direction: 'right', ratio: 0.4, cwd: join(h.repo, 'api'), focus: false },
    { pane: 'pane-split-1', direction: 'down', ratio: 0.5, cwd: join(h.repo, 'tests'), focus: false },
  ]);
  assert.deepEqual(h.cli.named('startAgent').map((a) => [a.kind, a.pane]), [
    ['claude', 'pane-root-1'], ['codex', 'pane-split-1'], ['claude', 'pane-split-2'],
  ]);
  assert.deepEqual(h.trusted, [join(h.repo, 'web'), join(h.repo, 'api'), join(h.repo, 'tests')]);
  const saved = JSON.parse(readFileSync(h.file, 'utf8')).teams[0];
  assert.equal(saved.template, 'stack');
  assert.deepEqual(saved.panes.map((p) => [p.slot, p.role, p.kind, p.cwd]), [
    ['left', '前端', 'claude', join(h.repo, 'web')],
    ['right', '后端', 'codex', join(h.repo, 'api')],
    ['bottom', '测试', 'claude', join(h.repo, 'tests')],
  ]);
  h.out.length = 0;
  assert.equal(await h.run(['templates']), 0);
  assert.match(h.out.join('\n'), /stack · 全栈三栏/);
});

test('team-cli: usage and argument validation', async () => {
  const h = harness();
  assert.equal(await h.run(['nope']), 2);
  assert.match(h.err.at(-1), /未知子命令/);
  assert.equal(await h.run(['start']), 2);
  assert.match(h.err.at(-1), /start 需要 --cwd/);
  assert.equal(await h.run(['start', '--cwd']), 2);
  assert.match(h.err.at(-1), /需要一个值/);
  assert.equal(await h.run(['start', '--cwd', '--title', 'x']), 2);
  assert.equal(await h.run(['start', '--bogus']), 2);
  assert.match(h.err.at(-1), /未知选项/);
  assert.equal(await h.run(['start', 'a', 'b', '--cwd', h.repo]), 2);
  assert.match(h.err.at(-1), /多余的参数/);
  assert.equal(await h.run(['start', 'missing', '--cwd', h.repo]), 1);
  assert.match(h.err.at(-1), /未知模板：missing/);
  assert.equal(await h.run(['start', '--cwd', join(h.dir, 'no-such-dir')]), 1);
  assert.match(h.err.at(-1), /项目目录不存在/);
  assert.equal(await h.run(['start', '--help']), 0);
  assert.equal(await h.run(['close', 'missing']), 1);
  assert.match(h.err.at(-1), /未找到工位/);
  assert.equal(h.cli.calls.length, 0);
});

test('team-cli: missing dependencies, server denial and workspace create failures', async () => {
  let h = harness({ deps: { cli: null } });
  assert.equal(await h.run(['start', '--cwd', h.repo]), 1);
  assert.match(h.err.at(-1), /herdr 环境不可用/);
  h = harness({ server: new FakeServer('denied') });
  assert.equal(await h.run(['start', '--cwd', h.repo]), 1);
  assert.match(h.err.at(-1), /Herdr server 不可用：access is denied/);
  assert.equal(h.cli.calls.length, 0);

  h = harness();
  h.cli.fail.workspaceCreate = 'create exploded';
  assert.equal(await h.run(['start', '--cwd', h.repo]), 1);
  assert.match(h.err.at(-1), /创建 workspace 失败：create exploded/);
  assert.equal(existsSync(h.file), false);

  h = harness();
  h.cli.workspaceCreate = async () => ({ workspace: {} });
  assert.equal(await h.run(['start', '--cwd', h.repo]), 1);
  assert.match(h.err.at(-1), /workspace create 返回不完整/);
  assert.equal(h.cli.count('workspaceClose'), 0);

  h = harness();
  h.cli.workspaceCreate = async () => ({ workspace: { workspace_id: 'w1' } });
  assert.equal(await h.run(['start', '--cwd', h.repo]), 1);
  assert.equal(h.cli.named('workspaceClose')[0].id, 'w1');
});

test('team-cli: rollback after split, start-agent or record-save failure', async () => {
  let h = harness();
  h.cli.fail.paneSplit = 'no room';
  assert.equal(await h.run(['start', '--cwd', h.repo]), 1);
  assert.match(h.err.at(-1), /布局创建失败：no room/);
  assert.equal(h.cli.named('workspaceClose')[0].id, 'workspace-1');
  assert.equal(existsSync(h.file), false);
  assert.equal(h.cli.count('startAgent'), 0);

  h = harness();
  h.cli.failStartAt = 2;
  assert.equal(await h.run(['start', '--cwd', h.repo]), 1);
  assert.match(h.err.at(-1), /agent 启动失败（右栏 · 后端）/);
  assert.equal(h.cli.named('workspaceClose')[0].id, 'workspace-1');
  assert.equal(existsSync(h.file), false);
  assert.equal(h.cli.named('startAgent').length, 2);

  h = harness();
  mkdirSync(h.file);
  assert.equal(await h.run(['start', '--cwd', h.repo]), 1);
  assert.match(h.err.at(-1), /保存工位记录失败/);
  assert.equal(h.cli.named('workspaceClose')[0].id, 'workspace-1');
});

test('team-cli: close errors, ambiguity and idempotent missing workspace', async () => {
  let h = harness();
  assert.equal(await h.run(['start', '--cwd', h.repo]), 0);
  const id = JSON.parse(readFileSync(h.file, 'utf8')).teams[0].id;
  h.cli.fail.workspaceClose = 'network boom';
  assert.equal(await h.run(['close', id]), 1);
  assert.match(h.err.at(-1), /关闭 workspace 失败：network boom/);
  assert.equal(JSON.parse(readFileSync(h.file, 'utf8')).teams.length, 1);

  // Herdr already forgot the workspace: record is cleaned and exit is success
  h.cli.fail.workspaceClose = 'workspace not found: workspace-1';
  assert.equal(await h.run(['close', id]), 0, h.err.join('\n'));
  assert.equal(JSON.parse(readFileSync(h.file, 'utf8')).teams.length, 0);

  h = harness();
  h.server.state = 'stopped';
  writeFileSync(h.file, JSON.stringify({ teams: [{ id: 'tmabc1', title: 'a', workspaceId: 'w1', cwd: h.repo, panes: [] }] }));
  assert.equal(await h.run(['close', 'tmabc1']), 1);
  assert.match(h.err.at(-1), /server 未运行/);
  assert.equal(h.cli.count('workspaceClose'), 0);
  h.server.state = 'running';
  writeFileSync(h.file, JSON.stringify({ teams: [
    { id: 'tmabc1', title: 'a', workspaceId: 'w1', cwd: h.repo, panes: [] },
    { id: 'tmabc2', title: 'b', workspaceId: 'w2', cwd: h.repo, panes: [] },
  ] }));
  assert.equal(await h.run(['close', 'tmabc']), 1);
  assert.match(h.err.at(-1), /id 前缀不唯一/);

  h = harness({ deps: { cli: null } });
  assert.equal(await h.run(['close', 'anything']), 1);
  assert.match(h.err.at(-1), /未找到工位/);
});

test('team-cli: status handles unreadable roster returning non-array', async () => {
  const h = harness();
  assert.equal(await h.run(['start', '--cwd', h.repo]), 0);
  h.cli.listAgents = async () => ({ unexpected: true });
  h.out.length = 0;
  assert.equal(await h.run(['status']), 0);
  assert.match(h.out.join('\n'), /\[未找到\]/);
});
