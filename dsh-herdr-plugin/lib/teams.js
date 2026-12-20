// Team presets, recent projects and the shared team brief.
//
// User files (all optional, created on demand):
//   ~/.dsh/herdr/team-templates.json  custom templates ({templates:[...]} or [...])
//   ~/.dsh/herdr/recent-projects.json last used cwd/template/title pairs
//   ~/.dsh/herdr/briefs/*.md          generated team briefs

import {
  mkdirSync, readFileSync, writeFileSync, renameSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { dualLayout, flattenLeaves, normalizeLayout, presetLayout } from './layout.js';

const str = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));

export const SLOT_LABELS = {
  left: '左栏', right: '右栏', top: '上栏', bottom: '下栏',
  'left-top': '左上', 'left-bottom': '左下', 'right-top': '右上', 'right-bottom': '右下',
};
export function slotLabel(slot) {
  return SLOT_LABELS[slot] || String(slot || '');
}

export function teamTemplatesPath() {
  return join(homedir(), '.dsh', 'herdr', 'team-templates.json');
}
export function recentProjectsPath() {
  return join(homedir(), '.dsh', 'herdr', 'recent-projects.json');
}
export function briefsDir() {
  return join(homedir(), '.dsh', 'herdr', 'briefs');
}

const BUILTIN_RAW = [
  {
    id: 'frontend-backend',
    title: '前端 × 后端',
    description: '左右两个 Claude：左前端、右后端；适合前后端并行开发，接口约定写在共同 brief 里。',
    layout: dualLayout({ role: '前端', kind: 'claude' }, { role: '后端', kind: 'claude' }),
  },
  {
    id: 'builder-reviewer',
    title: '实现 × 评审',
    description: '左右两个 Claude：左实现、右评审；一个动手改，一个查漏补缺并跑验证。',
    layout: dualLayout({ role: '实现', kind: 'claude' }, { role: '评审', kind: 'claude' }),
  },
  {
    id: 'top-bottom',
    title: '上 × 下',
    description: '上下两个 Claude：上栏前端、下栏后端；适合宽屏或纵向分屏习惯。',
    layout: presetLayout('column').layout,
  },
  {
    id: 'left-right-stack',
    title: '前端 × 后端 × 测试',
    description: '三栏：左侧前端，右侧上方后端、下方测试；每栏一个 Claude，共用一份 brief。',
    layout: presetLayout('left-right-stack').layout,
  },
];

function normalizeTemplate(raw, { builtin = false } = {}) {
  if (!raw || typeof raw !== 'object') throw new Error('模板必须是对象');
  const id = str(raw.id ?? raw.name, 48);
  if (!id) throw new Error('模板缺少 id/name');
  let rawLayout = raw.layout;
  if (!rawLayout && Array.isArray(raw.panes)) {
    // 便捷写法：只给 panes 数组时按从左到右并排折叠（两栏即默认双栏）。
    const leaves = raw.panes;
    if (!leaves.length) throw new Error(`模板 ${id} 的 panes 为空`);
    rawLayout = leaves.reduceRight((acc, p, i) => {
      const leaf = { slot: p.slot || (i === 0 ? 'left' : i === 1 ? 'right' : `pane${i + 1}`), ...p };
      return acc ? { direction: 'right', ratio: 0.5, first: leaf, second: acc } : leaf;
    }, null);
  }
  const { layout, leaves } = normalizeLayout(rawLayout);
  return {
    id,
    title: str(raw.title, 80) || id,
    description: str(raw.description, 300),
    layout,
    panes: leaves.map((p) => ({ ...p, ...(builtin ? {} : {}) })),
    builtin,
  };
}

function readCustomTemplates(file) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  let rows = [];
  if (Array.isArray(parsed)) rows = parsed;
  else if (parsed && Array.isArray(parsed.templates)) rows = parsed.templates;
  else if (parsed && typeof parsed === 'object') {
    rows = Object.entries(parsed).map(([id, t]) => (
      t && typeof t === 'object' ? { id, ...t } : null
    ));
  }
  const out = [];
  for (const row of rows) {
    try { out.push(normalizeTemplate(row, { builtin: false })); } catch { /* skip malformed template */ }
  }
  return out;
}

// Merge built-ins with ~/.dsh/herdr/team-templates.json. A custom template with
// the same id replaces the built-in; malformed custom entries are skipped.
export function loadTeamTemplates({ file = teamTemplatesPath() } = {}) {
  const list = BUILTIN_RAW.map((t) => normalizeTemplate(t, { builtin: true }));
  const custom = readCustomTemplates(file);
  for (const t of custom) {
    const i = list.findIndex((x) => x.id === t.id);
    if (i >= 0) list[i] = t; else list.push(t);
  }
  return list;
}

export function getTeamTemplate(id, { file = teamTemplatesPath() } = {}) {
  const wanted = String(id || '').trim();
  if (!wanted) return null;
  return loadTeamTemplates({ file }).find((t) => t.id === wanted) || null;
}

// --- recent projects ---
export function loadRecentProjects({ file = recentProjectsPath() } = {}) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const rows = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.projects) ? parsed.projects : []);
    const seen = new Set();
    const out = [];
    for (const row of rows) {
      if (!row || !row.cwd) continue;
      const cwd = String(row.cwd);
      const key = cwd.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        cwd,
        template: row.template ? String(row.template) : '',
        title: row.title ? String(row.title) : '',
        updatedAt: Number(row.updatedAt) || 0,
      });
      if (out.length >= 8) break;
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

// Best-effort (never throws): remembering a folder must not make team creation fail.
export function rememberRecentProject({ cwd, template, title } = {}, { file = recentProjectsPath() } = {}) {
  const cleanCwd = String(cwd || '').trim();
  if (!cleanCwd) return loadRecentProjects({ file });
  try {
    const prev = loadRecentProjects({ file });
    const next = [
      { cwd: cleanCwd, template: str(template, 48), title: str(title, 80), updatedAt: Date.now() },
      ...prev.filter((p) => p.cwd.toLowerCase() !== cleanCwd.toLowerCase()),
    ].slice(0, 8);
    mkdirSync(dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify({ version: 1, projects: next }, null, 2));
    renameSync(tmp, file);
    return next;
  } catch {
    return loadRecentProjects({ file });
  }
}

// --- shared brief ---
export function buildTeamBrief({
  title, objective, cwd, template, panes = [], createdAt = Date.now(),
} = {}) {
  const goal = str(objective, 20000)
    || `围绕「${str(title, 80) || '本次协作'}」完成协作：先对齐目标与接口，再各自推进并相互验证。`;
  const lines = [
    `# 团队协作 brief · ${str(title, 80) || '未命名工位'}`,
    '',
    `- 创建时间：${new Date(createdAt).toISOString()}`,
    `- 项目目录：${cwd || '（未指定）'}`,
    `- 模板：${template || '默认双栏'}`,
    '',
    '## 总体目标',
    goal,
    '',
    '## 角色与职责',
  ];
  for (const p of panes) {
    lines.push(
      '',
      `### ${slotLabel(p.slot)} · ${p.role}（${p.kind}）`,
      `- 工作目录：${p.cwd || cwd || '（未指定）'}`,
      `- 首条任务：${p.prompt ? p.prompt : '（未指定，等待用户或主会话派发）'}`,
      `- 职责边界：${p.role} 范围内的实现、自测与验证；未经沟通不要改动另一栏负责的文件或接口契约。`,
    );
  }
  lines.push(
    '',
    '## 共同约定',
    '- 以用户目标为准；先读仓库约定（README / AGENTS.md / CLAUDE.md 等）与现有代码，再动手。',
    '- 改动前先确认接口、文件所有权与验证方式；不要覆盖另一栏的未提交改动。',
    '- 发现需要对方配合或阻塞时，说明现象、原因、需要谁做什么。',
    '- 完成时写清：改了什么、如何验证、遗留风险/需要对方跟进的点。',
    '- 本 brief 是团队共同上下文；后续追加任务以 DSH 编排或用户消息为准。',
    '',
  );
  return lines.join('\n');
}

// Writes markdown to ~/.dsh/herdr/briefs/<stamp>-<rand>.md and returns the path.
export function writeBriefFile(content, { dir = briefsDir(), prefix = 'brief' } = {}) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${prefix}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}.md`);
  const tmp = file + '.tmp';
  writeFileSync(tmp, String(content || ''), 'utf8');
  renameSync(tmp, file);
  return file;
}

// Template pane preview helper used by clients/tests.
export function templatePanes(template) {
  if (!template || !template.layout) return [];
  return flattenLeaves(template.layout);
}
