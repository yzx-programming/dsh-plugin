// 重新归类 ~/.dsh/ai-workbench/links.json：
// 1) 清掉标题里的零宽字符
// 2) 同一个系统在「开发环境 / 测试环境 / 生产环境」三个分组里的条目合并成一条，
//    三个地址分别存进 envs.dev / envs.test / envs.prod（环境按原分组推断，不丢地址）
// 3) 重新分成 4 组：常用系统 / 开发工具 / AI 工具 / 文档资料
// 用法：node tools/regroup-links.mjs [--dry-run] [--apply] [--verbose]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const FILE = path.join(os.homedir(), '.dsh', 'ai-workbench', 'links.json');
const apply = process.argv.includes('--apply');
const verbose = process.argv.includes('--verbose');

const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u00ad]/g;

function clean(text) {
  return String(text || '')
    .replace(INVISIBLE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const ENV_GROUPS = {
  开发环境: 'dev',
  测试环境: 'test',
  生产环境: 'prod',
  开发: 'dev',
  测试: 'test',
  生产: 'prod',
};

// 去掉名字里的环境后缀 + 前台/管理端之类，判断"是不是同一个系统"
function baseKey(name) {
  return clean(name)
    .replace(/[（(]\s*(开发|测试|生产|dev|test|prod)[^）)]*[）)]/gi, '')
    .replace(/[-_\s]*(开发环境|测试环境|生产环境|开发|测试|生产|dev|test|prod)\s*/gi, ' ')
    .replace(/[-—\s]*(前台|用户端|管理端|管理后台|后台|web|h5)\s*$/gi, ' ')
    .replace(/[\s\-_·.,，。:：/\\|]+/g, '')
    .toLowerCase();
}

const GROUPS = ['常用系统', '开发工具', 'AI 工具', '文档资料'];

const RULES = [
  {
    // 博客 / 教程站：内容都是看的，先归到文档资料，避免被 maven / spring / idea 之类关键词抢走
    group: '文档资料',
    test: /(csdn|cnblogs|juejin|zhihu|jianshu|segmentfault|pdai|javaguide|博客园|blog\.|\.blog|github\.io)/i,
  },
  {
    group: 'AI 工具',
    test: /(gpt|llm|\bmcp\b|agent|skill|copilot|claude|deepseek|豆包|doubao|chatgpt|chatwise|stitch|vibehub|kimi|qwen|大模型|智能体|模型|提示词|prompt|quecai|queai|new api|paperclip)/i,
  },
  {
    group: '开发工具',
    test: /(idea|intellij|pycharm|maven|gradle|gitlab|jenkins|nexus|yapi|swagger|archery|excalidraw|typora|timestamp|时区|时间戳|mineru|natt|cloudflare|icônes|icons|openfiles|postman|apifox|nacos|kibana|kafka|skywalking|grafana|elastic|emqx|jumpserver|堡垒|nginx|redis|mysql|docker|k8s|kubernetes|linux|spring|脚手架|initializr|apache archive|learn git|1panel|sql审核|dashboard|swagger ui)/i,
  },
  {
    group: '文档资料',
    test: /(csdn|cnblogs|juejin|zhihu|jianshu|segmentfault|javaguide|pdai|博客|blog|wiki|confluence|语雀|飞书|feishu|lark|教程|详解|总结|系列|指南|入门|图解|知识库|知识体系|文档|手册|白皮书|使用说明|安装|踩坑|菜鸟教程|规范|需求|设计|纪要|周报|interview)/i,
  },
];

function classify(name, urls) {
  const hay = clean(name) + ' ' + urls.join(' ');
  for (const rule of RULES) {
    if (rule.test.test(hay)) return rule.group;
  }
  return '常用系统';
}

const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
const input = Array.isArray(raw.links) ? raw.links : [];

const merged = new Map();
let cleanedNames = 0;

for (const link of input) {
  const name = clean(link.name) || '未命名';
  if (name !== link.name) cleanedNames += 1;

  // 地址：优先 link.url，退回 envs 里当前环境那条
  const stored = Object.assign({}, link.envs || {});
  const url = link.url || stored[link.env] || Object.keys(stored).map((key) => stored[key])[0] || '';

  // 环境：按原分组推断，分组不是环境组时沿用原 envs
  const envFromGroup = ENV_GROUPS[clean(link.group)];
  const envs = {};
  if (envFromGroup && url) {
    envs[envFromGroup] = url;
  } else {
    Object.assign(envs, stored);
    if (!Object.keys(envs).length && url) envs.prod = url;
  }

  const key = baseKey(name) || name.toLowerCase();
  const existing = merged.get(key);
  if (existing) {
    for (const envKey of Object.keys(envs)) {
      if (!existing.envs[envKey]) existing.envs[envKey] = envs[envKey];
    }
    continue;
  }

  merged.set(key, { name, envs, note: clean(link.note), oldGroup: clean(link.group) });
}

const output = [];
let seq = 0;
for (const item of merged.values()) {
  const urls = Object.keys(item.envs).map((key) => item.envs[key]);
  const group = classify(item.name, urls);
  const envKeys = Object.keys(item.envs);
  const env = envKeys.indexOf('prod') >= 0 ? 'prod' : envKeys[0] || 'prod';
  output.push({
    id: 'lk-' + (seq += 1).toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    name: item.name,
    group,
    envs: item.envs,
    env,
    note: item.note,
    order: GROUPS.indexOf(group),
  });
}

output.sort((a, b) => {
  if (a.order !== b.order) return a.order - b.order;
  return a.name.localeCompare(b.name, 'zh');
});

const counts = {};
for (const link of output) counts[link.group] = (counts[link.group] || 0) + 1;

console.log('原始条目: ' + input.length);
console.log('清理名字: ' + cleanedNames + ' 条');
console.log('合并重复: ' + (input.length - output.length) + ' 条（同一系统多个环境）');
console.log('合并后: ' + output.length);
for (const group of GROUPS) console.log('  ' + group + ': ' + (counts[group] || 0));

if (verbose) {
  for (const group of GROUPS) {
    const rows = output.filter((link) => link.group === group);
    if (!rows.length) continue;
    console.log('\n## ' + group);
    for (const row of rows) {
      console.log('   ' + row.name.slice(0, 44) + '  [' + Object.keys(row.envs).join(',') + ']');
    }
  }
}

if (apply) {
  const backup = FILE.replace(/\.json$/, '.backup-' + Date.now() + '.json');
  fs.copyFileSync(FILE, backup);
  fs.writeFileSync(FILE, JSON.stringify({ links: output }, null, 2) + '\n');
  console.log('\n已写入 ' + FILE + '\n备份: ' + backup);
} else {
  console.log('\n[dry-run] 想写入就加 --apply');
}
