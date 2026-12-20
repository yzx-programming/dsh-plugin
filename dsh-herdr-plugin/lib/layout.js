// Pane layout trees for team workstations.
//
// A leaf is a pane descriptor:
//   { slot, role, kind, cwd, prompt }
// An internal node splits the region it owns into two children:
//   { direction: 'right'|'down', ratio: 0.5, first: node, second: node }
//
// `first` keeps the original pane region; `second` receives the newly split
// pane. This shape maps one-to-one onto `herdr pane split`.

const str = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));

export function isInternal(node) {
  return !!(node && typeof node === 'object' && (node.first !== undefined || node.second !== undefined));
}

function assignAutoSlots(node, counter) {
  if (!node || typeof node !== 'object') return node;
  if (isInternal(node)) {
    return {
      ...node,
      first: assignAutoSlots(node.first, counter),
      second: assignAutoSlots(node.second, counter),
    };
  }
  const slot = str(node.slot, 16) || `pane${++counter.n}`;
  return { ...node, slot };
}

function normalizeLeaf(node, ctx, depth) {
  const slot = str(node.slot, 16);
  if (!slot) throw new Error('布局叶节点缺少 slot');
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,15}$/.test(slot)) {
    throw new Error(`布局 slot 非法：${slot}（需以字母开头，仅字母/数字/_/-，最多 16 字符）`);
  }
  if (ctx.slots.has(slot)) throw new Error(`布局 slot 重复：${slot}`);
  ctx.slots.add(slot);
  const defaults = {
    left: '前端', right: '后端', top: '上栏', bottom: '下栏',
    'left-top': '左上', 'left-bottom': '左下', 'right-top': '右上', 'right-bottom': '右下',
  };
  const fallbackRole = defaults[slot] || `成员${ctx.count + 1}`;
  ctx.count++;
  return {
    slot,
    role: str(node.role, 40) || fallbackRole,
    kind: str(node.kind, 32) || 'claude',
    cwd: node.cwd == null ? '' : String(node.cwd),
    prompt: str(node.prompt, 8000),
  };
}

function normalizeNode(node, ctx, depth) {
  if (!node || typeof node !== 'object') throw new Error('布局节点无效');
  if (depth > 8) throw new Error('布局嵌套过深');
  if (isInternal(node)) {
    if (!node.first || !node.second) throw new Error('布局分割节点必须同时包含 first 与 second');
    const direction = node.direction == null ? 'right' : String(node.direction);
    if (direction !== 'right' && direction !== 'down') {
      throw new Error(`布局方向非法：${direction}（只支持 right/down）`);
    }
    const ratio = node.ratio == null ? 0.5 : Number(node.ratio);
    if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) {
      throw new Error('布局 ratio 必须在 0 与 1 之间');
    }
    return {
      direction,
      ratio,
      first: normalizeNode(node.first, ctx, depth + 1),
      second: normalizeNode(node.second, ctx, depth + 1),
    };
  }
  return normalizeLeaf(node, ctx, depth);
}

export function flattenLeaves(node, out = []) {
  if (!node) return out;
  if (isInternal(node)) {
    flattenLeaves(node.first, out);
    flattenLeaves(node.second, out);
  } else {
    out.push(node);
  }
  return out;
}

export function firstLeaf(node) {
  let n = node;
  while (isInternal(n)) n = n.first;
  return n;
}

export function countLeaves(node) {
  return flattenLeaves(node).length;
}

// Normalize a caller-provided (or template) layout. Allows 2..MAX_PANES leaves;
// missing slots are filled deterministically as pane1, pane2, ...
export function normalizeLayout(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('缺少布局定义');
  const ctx = { slots: new Set(), count: 0 };
  const withSlots = assignAutoSlots(raw, { n: 0 });
  const layout = normalizeNode(withSlots, ctx, 0);
  const leaves = flattenLeaves(layout);
  if (leaves.length < 2) throw new Error('工位至少需要 2 个 pane');
  if (leaves.length > 6) throw new Error('工位最多支持 6 个 pane');
  return { layout, leaves };
}

export function dualLayout(left = {}, right = {}, { direction = 'right', ratio = 0.5 } = {}) {
  return {
    direction,
    ratio,
    first: { ...left, slot: 'left' },
    second: { ...right, slot: 'right' },
  };
}

// Named layouts for one-click creation. All are plain pane trees that Herdr's
// existing `pane split --direction right|down` can materialize; no socket API.
export const LAYOUT_PRESET_IDS = ['row', 'column', 'left-right-stack', 'four-grid'];

export function presetLayout(name) {
  const id = String(name || '').trim();
  let raw;
  if (id === 'row') {
    raw = dualLayout({ role: '前端', kind: 'claude' }, { role: '后端', kind: 'claude' });
  } else if (id === 'column') {
    raw = {
      direction: 'down',
      ratio: 0.5,
      first: { slot: 'top', role: '前端', kind: 'claude' },
      second: { slot: 'bottom', role: '后端', kind: 'claude' },
    };
  } else if (id === 'left-right-stack') {
    raw = {
      direction: 'right',
      ratio: 0.5,
      first: { slot: 'left', role: '前端', kind: 'claude' },
      second: {
        direction: 'down',
        ratio: 0.5,
        first: { slot: 'right', role: '后端', kind: 'claude' },
        second: { slot: 'bottom', role: '测试', kind: 'claude' },
      },
    };
  } else if (id === 'four-grid') {
    // 2×2 四宫格：一个页面四个工位；每栏可独立选引擎/角色/目录/任务。
    raw = {
      direction: 'right',
      ratio: 0.5,
      first: {
        direction: 'down',
        ratio: 0.5,
        first: { slot: 'left-top', role: '左上', kind: 'claude' },
        second: { slot: 'left-bottom', role: '左下', kind: 'claude' },
      },
      second: {
        direction: 'down',
        ratio: 0.5,
        first: { slot: 'right-top', role: '右上', kind: 'claude' },
        second: { slot: 'right-bottom', role: '右下', kind: 'claude' },
      },
    };
  } else {
    throw new Error(`未知布局预设：${id || '（空）'}（可用 ${LAYOUT_PRESET_IDS.join(' / ')}）`);
  }
  return normalizeLayout(raw);
}

// Merge per-slot overrides (e.g. panel-edited left/right roles/prompts) into
// an existing normalized layout tree, returning a new tree.
export function applySlotOverrides(layout, overrides = {}) {
  const clone = (node) => {
    if (isInternal(node)) return { ...node, first: clone(node.first), second: clone(node.second) };
    const patch = overrides[node.slot];
    if (!patch || typeof patch !== 'object') return { ...node };
    const next = { ...node };
    for (const key of ['role', 'kind', 'cwd', 'prompt']) {
      if (patch[key] != null) next[key] = key === 'prompt' ? String(patch[key]).trim().slice(0, 8000) : String(patch[key]).trim().slice(0, key === 'kind' ? 32 : 40);
    }
    if (patch.cwd != null) next.cwd = String(patch.cwd);
    return next;
  };
  return clone(layout);
}
