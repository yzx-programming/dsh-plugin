#!/usr/bin/env node
/**
 * 把火狐（Firefox）浏览器的书签导入到 AI 工作台的「网址导航」。
 *
 * 用法：
 *   node tools/import-firefox.mjs            # 自动找默认配置，导入后打印结果
 *   node tools/import-firefox.mjs --dry-run  # 只看会导入什么，不写文件
 *   node tools/import-firefox.mjs --replace  # 先清空现有网址再导入
 *   node tools/import-firefox.mjs --profile "C:\\path\\to\\profile"
 *
 * 说明：
 * - 火狐书签存在 places.sqlite 里；火狐开着时该文件被锁，所以先复制一份到临时目录再读。
 * - 分组取书签所在文件夹的标题（比如「书签工具栏 / 前端」），根节点（书签菜单、工具栏）不算分组。
 * - 已存在的网址按 URL 去重，默认是「合并」而不是覆盖：重复的跳过，新的追加。
 * - 导入后的地址存在生产环境（prod）那一栏，跟工作台的 envs 结构一致。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const replace = args.includes('--replace');
const profileArg = (() => {
  const i = args.indexOf('--profile');
  return i >= 0 ? args[i + 1] : '';
})();

const home = os.homedir();
const storeDir = path.join(home, '.dsh', 'ai-workbench');
const linksFile = path.join(storeDir, 'links.json');

function appDataDirs() {
  const dirs = [];
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'Mozilla', 'Firefox'));
  // 便携版 / 其它位置也顺手看一眼
  dirs.push(path.join(home, 'AppData', 'Roaming', 'Mozilla', 'Firefox'));
  return dirs;
}

function findProfiles() {
  if (profileArg) return [profileArg];
  const found = [];
  for (const dir of appDataDirs()) {
    const profilesDir = path.join(dir, 'Profiles');
    if (!fs.existsSync(profilesDir)) continue;
    for (const name of fs.readdirSync(profilesDir)) {
      const full = path.join(profilesDir, name);
      if (fs.existsSync(path.join(full, 'places.sqlite'))) found.push({ name, full });
    }
  }
  // 默认配置优先（火狐 usually 用 *.default-release）
  found.sort((a, b) => {
    const score = (p) => (p.name.includes('default-release') ? 0 : p.name.includes('default') ? 1 : 2);
    return score(a) - score(b);
  });
  return found.map((p) => p.full);
}

function readBookmarks(dbPath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffplaces-'));
  const tmpDb = path.join(tmpDir, 'places.sqlite');
  fs.copyFileSync(dbPath, tmpDb);
  for (const suffix of ['-wal', '-shm']) {
    if (fs.existsSync(dbPath + suffix)) fs.copyFileSync(dbPath + suffix, tmpDb + suffix);
  }

  const db = new DatabaseSync(tmpDb);
  try {
    const rows = db
      .prepare(
        `SELECT b.id, b.parent, b.type, b.position, b.title, p.url
           FROM moz_bookmarks b
           LEFT JOIN moz_places p ON p.id = b.fk
          WHERE b.type IN (1, 2)`,
      )
      .all();

    const byId = new Map();
    for (const row of rows) byId.set(row.id, row);

    // 根节点：1=root 2=菜单 3=工具栏 4=未分类 5=移动端
    const ROOT = new Set([1, 2, 3, 4, 5, 6]);
    const ROOT_NAMES = new Set(['', 'root', '书签菜单', 'Bookmarks Menu', '书签工具栏', 'Bookmarks Toolbar', '其他书签', 'Other Bookmarks', '移动设备书签', 'Mobile Bookmarks', '书签', 'Bookmarks']);

    const folderPath = (id) => {
      const chain = [];
      let cur = id;
      let guard = 0;
      while (cur && !ROOT.has(cur) && guard++ < 20) {
        const row = byId.get(cur);
        if (!row) break;
        const title = String(row.title || '').trim();
        if (title && !ROOT_NAMES.has(title)) chain.unshift(title);
        cur = row.parent;
      }
      return chain;
    };

    const bookmarks = [];
    for (const row of rows) {
      if (row.type !== 1) continue;
      const url = String(row.url || '').trim();
      if (!url) continue;
      if (!/^https?:\/\//i.test(url)) continue; // 跳过 javascript: / place: / about: 这种
      const names = folderPath(row.parent);
      bookmarks.push({
        url,
        name: String(row.title || '').trim() || new URL(url).hostname,
        group: names[names.length - 1] || '火狐书签',
        position: row.position || 0,
      });
    }
    return bookmarks;
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function newId() {
  return 'ff-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

const profiles = findProfiles();
if (!profiles.length) {
  console.error('没找到火狐配置（places.sqlite）。可以用 --profile 指定配置目录。');
  process.exit(1);
}

const dbPath = path.join(profiles[0], 'places.sqlite');
const bookmarks = readBookmarks(dbPath);
console.log(`配置：${profiles[0]}`);
console.log(`读到书签：${bookmarks.length} 条`);

const existing = (() => {
  try {
    const raw = JSON.parse(fs.readFileSync(linksFile, 'utf8'));
    return replace ? [] : raw.links || [];
  } catch {
    return [];
  }
})();

const seen = new Set();
for (const link of existing) {
  for (const url of Object.values(link.envs || {})) if (url) seen.add(String(url).toLowerCase());
}

const added = [];
for (const item of bookmarks) {
  const key = item.url.toLowerCase();
  if (seen.has(key)) continue;
  seen.add(key);
  added.push({
    id: newId(),
    name: item.name,
    group: item.group,
    envs: { prod: item.url },
    env: 'prod',
    note: '',
    order: existing.length + added.length,
  });
}

const groups = new Map();
for (const link of added) groups.set(link.group, (groups.get(link.group) || 0) + 1);
console.log('新增：' + added.length + ' 条，跳过重复：' + (bookmarks.length - added.length) + ' 条');
for (const [group, count] of [...groups].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${group}: ${count}`);
}

if (dryRun) {
  console.log('\n--dry-run：没有写文件。前 5 条示例：');
  for (const link of added.slice(0, 5)) console.log(`  [${link.group}] ${link.name} -> ${link.envs.prod}`);
  process.exit(0);
}

fs.mkdirSync(storeDir, { recursive: true });
fs.writeFileSync(linksFile, JSON.stringify({ links: existing.concat(added) }, null, 2) + '\n', 'utf8');
console.log('\n已写入：' + linksFile);
console.log('刷新工作台页面就能看到。');
