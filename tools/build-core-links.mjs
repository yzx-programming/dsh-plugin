// 只保留用户点名的几类：开发 / 测试 / 生产 / 周报 / 发布纪要 / 开发工具(SQL审核、GitLab)
// 从原始导出的 links.json（还带着 开发环境 / 测试环境 / 生产环境 分组）读，博客、文档、AI 站、个人站点全部丢掉。
// 用法：node tools/build-core-links.mjs [--source <file>] [--apply] [--verbose]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME_DIR = path.join(os.homedir(), '.dsh', 'ai-workbench');
const FILE = path.join(HOME_DIR, 'links.json');
const apply = process.argv.includes('--apply');
const verbose = process.argv.includes('--verbose');

const sourceArg = process.argv.indexOf('--source');
let SOURCE = sourceArg > 0 ? process.argv[sourceArg + 1] : '';
if (!SOURCE) {
  const backups = fs
    .readdirSync(HOME_DIR)
    .filter((name) => /^links\.backup-\d+\.json$/.test(name))
    .sort();
  SOURCE = path.join(HOME_DIR, backups[0] || 'links.json');
}

const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u00ad]/g;
const clean = (text) => String(text || '').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();

function plainName(name) {
  return clean(name)
    .replace(/[（(]\s*(开发|测试|生产|dev|test|prod)[^）)]*[）)]/gi, '')
    .replace(/[-_\s]*(开发环境|测试环境|生产环境)\s*/gi, ' ')
    .replace(/\s*(开发|测试|生产)\s*$/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// 明显不是"系统"的东西：博客、教程、破解站、AI 聊天站、个人收藏
const NOISE = new RegExp(
  [
    'csdn',
    'cnblogs',
    'juejin',
    'zhihu',
    'jianshu',
    'segmentfault',
    'pdai',
    'javaguide',
    '博客园',
    '博客',
    '教程',
    '详解',
    '入门',
    '图解',
    '破解',
    '激活码',
    '壁纸',
    '表情包',
    '接码',
    '翻译',
    'archive\\\\.apache',
    'account home',
    'learn git',
    'mineru',
    'openfiles',
    'natt',
    'cloudflare',
    'icons',
    'excalidraw',
    'vibehub',
    'chatgpt',
    'deepseek',
    '豆包',
    'mcp market',
    'skills',
    '语雀',
    '语雀文档',
    '百度',
    '谷歌',
    'google',
    'azure',
    'microsoft',
    'graph explorer',
    'jira',
    'confluence',
    '携程',
    '壁纸',
    '知识库',
    '学院',
    '社区',
    'paperclip',
    'quectel-cli',
    '1panel',
    'yapi',
    'excalidraw',
    'authing',
    'mvnrepository',
    'icones',
    'time\.is',
    'tool\.lu',
    'natapp',
    'feishu',
    '飞书',
    'swagger',
  ].join('|'),
  'i',
);

const ENV_GROUPS = { 开发环境: 'dev', 测试环境: 'test', 生产环境: 'prod' };
const GROUPS = ['开发环境', '测试环境', '生产环境', '周报', '发布纪要', '开发工具'];
const ENV_LABEL = { dev: '开发环境', test: '测试环境', prod: '生产环境' };

const raw = JSON.parse(fs.readFileSync(SOURCE, 'utf8'));
const input = Array.isArray(raw.links) ? raw.links : [];

const seen = new Set();
const out = [];

function add(group, name, url, note) {
  if (!url) return;
  const key = group + '|' + name.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  const env = group === '开发环境' ? 'dev' : group === '测试环境' ? 'test' : 'prod';
  out.push({
    id: 'lk-' + (out.length + 1).toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    name,
    group,
    envs: { [env]: url },
    env,
    note: clean(note),
    order: GROUPS.indexOf(group),
  });
}

for (const link of input) {
  const name = plainName(link.name) || '未命名';
  const envs = link.envs || {};
  const urls = Object.keys(envs).map((key) => envs[key]).filter(Boolean);
  const url = urls[0] || link.url || '';
  const hay = name + ' ' + url;
  const oldGroup = clean(link.group);

  if (/周报/.test(name)) {
    add('周报', name, url, link.note);
    continue;
  }
  if (/纪要/.test(name)) {
    add('发布纪要', name, url, link.note);
    continue;
  }
  if (/sql\s*审核|archery/i.test(name)) {
    add('开发工具', 'SQL 审核平台', url, link.note);
    continue;
  }
  if (/gitlab/i.test(hay)) {
    add('开发工具', 'GitLab', url, link.note);
    continue;
  }

  const env = ENV_GROUPS[oldGroup];
  if (!env) continue; // 不在 开发/测试/生产 分组里的，先不要
  if (NOISE.test(hay)) continue;
  add(ENV_LABEL[env], name, url, link.note);
}

out.sort((a, b) => {
  if (a.order !== b.order) return a.order - b.order;
  return a.name.localeCompare(b.name, 'zh');
});

const counts = {};
for (const link of out) counts[link.group] = (counts[link.group] || 0) + 1;

console.log('来源: ' + SOURCE);
console.log('来源条目: ' + input.length + ' → 保留 ' + out.length);
for (const group of GROUPS) console.log('  ' + group + ': ' + (counts[group] || 0));

if (verbose) {
  for (const group of GROUPS) {
    const rows = out.filter((link) => link.group === group);
    if (!rows.length) continue;
    console.log('\n## ' + group);
    for (const row of rows) console.log('   ' + row.name + '  ' + row.envs[row.env]);
  }
}

if (apply) {
  const backup = FILE.replace(/\.json$/, '.backup-' + Date.now() + '.json');
  if (fs.existsSync(FILE)) fs.copyFileSync(FILE, backup);
  fs.writeFileSync(FILE, JSON.stringify({ links: out }, null, 2) + '\n');
  console.log('\n已写入 ' + FILE + '\n备份: ' + backup);
} else {
  console.log('\n[dry-run] 想写入就加 --apply');
}
