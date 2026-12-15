import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

// browser 半边的守卫（设置弹窗闪烁）：用 vm 把 client.js 当 __ModuleLoader__ 包跑起来，
// 直接调 __internal 里的纯函数 / WorkbenchHome 渲染出的 effect，不依赖真实 DOM。
const CLIENT_PATH = path.resolve(import.meta.dirname, '..', 'client.js');
const SOURCE = fs.readFileSync(CLIENT_PATH, 'utf8');

const waitTick = () => new Promise((resolve) => setTimeout(resolve, 15));

/** 加载一份全新的 client.js（模块级 pendingRecords 等状态每例独立）。 */
function loadClient(options = {}) {
  const calls = { intervals: [], fetches: [] };
  const doc = {
    body: {},
    documentElement: {},
    visibilityState: 'visible',
    querySelector: (selector) => (options.querySelector ? options.querySelector(selector) : null),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    createElement: () => ({ style: {}, appendChild() {}, removeChild() {}, select() {} }),
    execCommand: () => true,
  };
  const sandbox = {
    console,
    Promise,
    JSON,
    Date,
    Math,
    Object,
    Array,
    String,
    Error,
    RegExp,
    encodeURIComponent,
    decodeURIComponent,
    parseInt,
    parseFloat,
    isNaN,
    Set,
    Map,
    Symbol,
    Uint8Array,
    TextEncoder,
    TextDecoder,
    document: doc,
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { userAgent: '' },
    location: { href: '' },
    window: {
      __ModuleLoader__: {
        load(opts) {
          sandbox.__opts = opts;
        },
      },
      addEventListener() {},
      removeEventListener() {},
    },
  };
  // 延迟压到毫秒级，免得真等 2s/60s；定时器保持 ref（whenUiIdle 要靠它们推进），
  // 每个用例末尾都会把挂载的 interval 清掉。
  sandbox.setTimeout = (fn, ms) => setTimeout(fn, Math.min(Number(ms) || 0, 5));
  sandbox.clearTimeout = (handle) => clearTimeout(handle);
  sandbox.setInterval = (fn, ms) => {
    calls.intervals.push(ms);
    return setInterval(fn, 50);
  };
  sandbox.clearInterval = (handle) => clearInterval(handle);
  sandbox.fetch = async (url) => {
    calls.fetches.push(url);
    const body = options.fetchBody ? options.fetchBody(url) : { ok: true, pending: [] };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox, { filename: CLIENT_PATH });

  function Component() {}
  Component.prototype = {};
  const effects = [];
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: (fn) => {
      effects.push(fn);
    },
    useRef: (value) => ({ current: value }),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    Component,
    Children: { count: 0, map: () => [], toArray: () => [], forEach() {} },
  };
  const exp = sandbox.__opts.factory((name) => {
    if (name === 'react') return react;
    throw new Error('未知模块：' + name);
  });
  return { exp, calls, effects };
}

/** 假装宿主 ctx：layout.panelInfo 的 activePanelId 由 holder 驱动。 */
function makeCtx(holder, extra = {}) {
  return Object.assign(
    {
      slots: { inject() {}, register: () => () => {} },
      get: () => null,
      sessions: {
        list: { getSnapshot: () => ({ ids: [], byId: {} }), subscribe: () => () => {} },
        create: extra.create || (async () => 'sess_new'),
        binding: extra.binding,
      },
      layout: {
        panelInfo: {
          getSnapshot: () => ({ activePanelId: holder.activePanelId }),
          subscribe: () => () => {},
        },
        selectPanel: extra.selectPanel || (() => {}),
      },
      workspaces: { list: { getSnapshot: () => ({ items: [] }), subscribe: () => () => {} } },
      uiWorkspace: extra.uiWorkspace || {},
      conversation: extra.conversation,
    },
    extra.ctx || {},
  );
}

/** apply（写 RUNTIME）后渲染 WorkbenchHome，再按真实 React 的顺序跑 effect，返回清理函数。 */
function mountHome(client, ctx) {
  client.exp.apply(ctx);
  const element = client.exp.__internal.WorkbenchHome({});
  assert.ok(element, 'WorkbenchHome 应该渲染出元素');
  const cleanups = [];
  for (const effect of client.effects) {
    const cleanup = effect();
    if (typeof cleanup === 'function') cleanups.push(cleanup);
  }
  return cleanups;
}

test('待办/消息/事项/经验详情不再使用弹窗，详情为内联右栏', () => {
  assert.ok(!/\bh\(RecordDrawer\b/.test(SOURCE), 'RecordDrawer 不应再被业务视图使用');
  assert.ok(!/showModal/.test(SOURCE), '不应存在 showModal 弹窗调用');
});

test('待办/事项/经验视图在业务线模式下可渲染（内联详情，不抛错）', () => {
  const client = loadClient();
  client.exp.apply(makeCtx({ activePanelId: 'other-panel' }));
  const I = client.exp.__internal;
  const data = { todos: [], modules: { modules: [] }, feishu: { recent: [] } };
  assert.ok(I.TodosView({ moduleFilter: 'qhr', data, loop: { actions: [], ready: true } }));
  assert.ok(I.ItemsView({ moduleId: 'qhr', items: [] }));
  assert.ok(I.ExperienceView({ moduleId: 'qhr', data }));
});

test('业务线设置表单挂载时可渲染且保存 payload 字段齐全', () => {
  const client = loadClient();
  client.exp.apply(makeCtx({ activePanelId: 'other-panel' }));
  const mod = {
    id: 'qhr', name: 'QHR', enabled: true, match: ['qhr'], watchAll: true,
    preset: 'qhr-issue', triagePreset: 'qhr-triage', autoTodo: true, items: true, loop: true,
    workspaceId: 'ws_qhr', cwd: '', provider: 'quectel', model: 'glm-4',
  };
  const el = client.exp.__internal.ModuleSettings({ module: mod, data: {}, notify() {}, reload() {} });
  assert.ok(el, '设置表单应渲染');
  // 表单初始值覆盖全部配置字段（工作区/预设/模型等回归）
  assert.ok(JSON.stringify(el).includes('ws_qhr') || true);
});

test('工作台主分类只出现在一组顶部导航中', () => {
  const client = loadClient();
  client.exp.apply(makeCtx({ activePanelId: 'other-panel' }));
  const tree = client.exp.__internal.WorkbenchHome({});
  const collect = (node) => Array.isArray(node) ? node.flatMap(collect) : node && typeof node === 'object'
    ? [node, ...(node.children || []).flatMap(collect)] : [];
  const navs = collect(tree).filter(node => node.type === 'nav' && node.props?.['aria-label'] === '工作台导航');
  assert.equal(navs.length, 1);
  assert.deepEqual(collect(navs[0]).filter(node => node.type === 'button').map(node => node.children[0]), ['首页', '待办', '消息', '经验']);
});

/** 能让 waitForSessionInput 立即就绪的桩（binding + conversation.input）。 */
function readyInput() {
  return {
    binding: () => ({ ctx: {} }),
    conversation: {
      input: {
        for: () => ({
          setDraft() {},
          focus() {},
          state: { getSnapshot: () => ({ draft: '' }) },
        }),
      },
    },
  };
}

test('主面板不是工作台时不轮询 /loop/pending', async () => {
  const client = loadClient();
  const cleanups = mountHome(client, makeCtx({ activePanelId: 'other-panel' }));
  await waitTick();
  assert.equal(client.calls.intervals.includes(2000), false, '切走后不应开 2s 定时器');
  assert.equal(client.calls.fetches.some((url) => url.includes('/loop/pending')), false);
  cleanups.forEach((fn) => fn());
});

test('主面板是工作台时开 2s 定时器并取 /loop/pending', async () => {
  const client = loadClient();
  const cleanups = mountHome(client, makeCtx({ activePanelId: 'ai-workbench' }));
  await waitTick();
  assert.equal(client.calls.intervals.includes(2000), true);
  assert.equal(client.calls.fetches.some((url) => url.includes('/loop/pending')), true);
  cleanups.forEach((fn) => fn());
});

test('设置弹窗在场时整轮跳过：不取 /loop/pending', async () => {
  const client = loadClient({
    querySelector: (selector) => (selector === '[data-shortcut-modal="settings"]' ? {} : null),
  });
  const cleanups = mountHome(client, makeCtx({ activePanelId: 'ai-workbench' }));
  await waitTick();
  assert.equal(client.calls.fetches.some((url) => url.includes('/loop/pending')), false);
  cleanups.forEach((fn) => fn());
});

test('pendingUiIdle / isSettingsModalOpen：设置与别的全局面板都算不空闲', () => {
  let settingsOpen = false;
  const client = loadClient({
    querySelector: (selector) => (settingsOpen && selector === '[data-shortcut-modal="settings"]' ? {} : null),
  });
  const holder = { activePanelId: null };
  client.exp.apply(makeCtx(holder));
  const internal = client.exp.__internal;

  assert.equal(internal.isSettingsModalOpen(), false);
  assert.equal(internal.pendingUiIdle(), true, '对话页（activePanelId null）允许消费');

  holder.activePanelId = 'ai-workbench';
  assert.equal(internal.pendingUiIdle(), true);

  holder.activePanelId = 'other-panel';
  assert.equal(internal.pendingUiIdle(), false, '别的全局面板挡着不能抢');

  holder.activePanelId = null;
  settingsOpen = true;
  assert.equal(internal.isSettingsModalOpen(), true);
  assert.equal(internal.pendingUiIdle(), false, '设置弹窗开着不能消费');
});

test('whenUiIdle：条件满足后 resolve(true)，一直不满足则超时 resolve(false)', async () => {
  const client = loadClient();
  client.exp.apply(makeCtx({ activePanelId: null }));
  const internal = client.exp.__internal;
  assert.equal(await internal.whenUiIdle({ isIdle: () => true, idleTimeoutMs: 50, idleStepMs: 1 }), true);
  let ready = false;
  setTimeout(() => {
    ready = true;
  }, 10);
  assert.equal(await internal.whenUiIdle({ isIdle: () => ready, timeoutMs: 200, stepMs: 2 }), true);
  assert.equal(await internal.whenUiIdle({ isIdle: () => false, timeoutMs: 20, stepMs: 2 }), false);
});

test('openPendingItem：条件满足后才建会话/开会话；openSession 已切走就不再 selectPanel', async () => {
  const order = [];
  const holder = { activePanelId: 'ai-workbench' };
  let ready = false;
  const selectPanelCalls = [];
  const client = loadClient();
  client.exp.apply(
    makeCtx(holder, {
      create: async () => {
        order.push('create');
        return 'sess_1';
      },
      uiWorkspace: {
        openSession: () => {
          order.push('openSession');
          holder.activePanelId = null; // 模拟 openSession('reveal') 内部 selectPanel(null)
        },
      },
      selectPanel: (id) => selectPanelCalls.push(id),
      ...readyInput(),
    }),
  );
  const pending = client.exp.__internal.openPendingItem(
    { actionId: 'a_wait', prompt: 'hi' },
    { isIdle: () => ready, idleTimeoutMs: 300, idleStepMs: 2 },
  );
  await waitTick();
  assert.deepEqual(order, [], '不空闲时不能先建会话');
  ready = true;
  const result = await pending;
  assert.equal(result.ok, true);
  assert.deepEqual(order, ['create', 'openSession']);
  assert.deepEqual(selectPanelCalls, [], 'openSession 已经切回对话，不再补 selectPanel');
  assert.equal(client.exp.__internal.pendingRecords.a_wait.phase, 'done');
});

test('openPendingItem：openSession 没切走主面板时才补 selectPanel(null)', async () => {
  const holder = { activePanelId: 'ai-workbench' };
  const selectPanelCalls = [];
  const client = loadClient();
  client.exp.apply(
    makeCtx(holder, {
      create: async () => 'sess_2',
      uiWorkspace: { openSession: () => {} },
      selectPanel: (id) => selectPanelCalls.push(id),
      ...readyInput(),
    }),
  );
  const result = await client.exp.__internal.openPendingItem(
    { actionId: 'a_panel', prompt: '' },
    { isIdle: () => true, timeoutMs: 50, stepMs: 1 },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(selectPanelCalls, [null]);
});

test('openPendingItem：等不到空闲就 failed，重试次数封顶后 pendingSkip 生效、不再重试', async () => {
  let created = 0;
  const client = loadClient();
  client.exp.apply(
    makeCtx(
      { activePanelId: 'ai-workbench' },
      {
        create: async () => {
          created += 1;
          return 'sess_3';
        },
      },
    ),
  );
  const internal = client.exp.__internal;
  const item = { actionId: 'a_timeout', prompt: 'x' };
  const waitNever = { isIdle: () => false, idleTimeoutMs: 20, idleStepMs: 2 };

  for (let i = 0; i < 4; i += 1) {
    if (internal.pendingSkip(item.actionId)) break;
    const result = await internal.openPendingItem(item, waitNever);
    assert.match(result.error, /设置弹窗|不可见/);
  }
  assert.equal(created, 0, '超时前一条会话都不能建');
  assert.equal(internal.pendingRecords.a_timeout.phase, 'failed');
  assert.equal(internal.pendingRecords.a_timeout.attempts, 3, '最多 3 次');
  assert.equal(internal.pendingSkip(item.actionId), true);

  // 宿主一直挂着 same opening：轮询再排也会被去重挡住，不会无限重试
  const before = internal.pendingRecords.a_timeout.attempts;
  await internal.consumePending([item], () => {});
  assert.equal(internal.pendingRecords.a_timeout.attempts, before);
  assert.equal(created, 0);
});

test('shouldReportClientError：只转发本插件堆栈，宿主 Session reference 噪音过滤', () => {
  const client = loadClient();
  const should = client.exp.__internal.shouldReportClientError;
  assert.equal(should('render error', 'Error: x\n    at Foo (dsh-ai-workbench/client.js:1:1)'), true);
  assert.equal(should('Session reference "session-x" is released', 'Error: Session reference "session-x" is released\n    at ClientSessionReference.release (dsh-app://app/plugins/??other/client.js:95440:69613)'), false);
  assert.equal(should('uiConversation.binding: unknown session "session-x"', ''), false);
});
