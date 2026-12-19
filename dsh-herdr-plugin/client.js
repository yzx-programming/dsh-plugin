// 浏览器半边：Herdr 多 agent 控制台。
// 全局主面板（main slot）+ 侧栏入口（sidebar.panellist），和 ai-workbench 同构。
// 纯读宿主 HTTP 路由 /herdr-orchestrator/api/*（lib/api.js），不直接碰 herdr。
// 手写懒加载 CJS 包（window.__ModuleLoader__.load），无需打包工具。
window.__ModuleLoader__.load({
  id: 'dsh-herdr-orchestrator',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    var react = require('react');
    var h = react.createElement;
    var useState = react.useState;
    var useEffect = react.useEffect;
    var useRef = react.useRef;
    var useCallback = react.useCallback;
    var useSyncExternalStore = react.useSyncExternalStore;

    var RUNTIME = null;
    var PANEL_ID = 'herdr-orchestrator';
    var API_BASE = '/herdr-orchestrator/api';

    var C = {
      bg: '#14161a', panel: '#1c1f26', panel2: '#232733', border: '#2e3340',
      text: '#e6e8ee', dim: '#9aa3b2', accent: '#5b9dff', accentSoft: 'rgba(91,157,255,.14)',
      ok: '#3fb950', warn: '#d29922', err: '#f85149', idle: '#8b949e',
    };
    var STATUS_COLOR = {
      working: C.accent, blocked: C.warn, done: C.ok, failed: C.err,
      cancelled: C.dim, dispatching: C.warn, idle: C.idle, unknown: C.dim,
    };
    var STATUS_LABEL = {
      working: '运行中', blocked: '等待输入', done: '已完成', failed: '失败',
      cancelled: '已取消', dispatching: '分派中', idle: '空闲', unknown: '未知',
    };

    // ------------------------------------------------------------ HTTP
    function api(pathname, body) {
      var options = { headers: {} };
      if (body !== undefined) {
        options.method = 'POST';
        options.headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(body);
      }
      return fetch(API_BASE + pathname, options).then(function (response) {
        return response.text().then(function (text) {
          var payload = null;
          try { payload = text ? JSON.parse(text) : null; } catch (e) { payload = { error: text }; }
          if (!response.ok) {
            var msg = (payload && payload.error) || ('HTTP ' + response.status);
            var err = new Error(msg); err.status = response.status; err.payload = payload;
            throw err;
          }
          return payload;
        });
      });
    }
    function apiText(pathname) {
      return fetch(API_BASE + pathname).then(function (r) { return r.text(); });
    }

    // ------------------------------------------------------------ 可见性
    function usePanelVisible() {
      var read = function () {
        try {
          var info = RUNTIME && RUNTIME.layout && RUNTIME.layout.panelInfo;
          if (!info || typeof info.getSnapshot !== 'function') return true;
          var snap = info.getSnapshot();
          var id = snap && typeof snap.activePanelId === 'string' ? snap.activePanelId : null;
          return id === null || id === PANEL_ID;
        } catch (e) { return true; }
      };
      var _s = useState(read); var visible = _s[0]; var setVisible = _s[1];
      useEffect(function () {
        var info = RUNTIME && RUNTIME.layout && RUNTIME.layout.panelInfo;
        if (!info || typeof info.subscribe !== 'function') return;
        var un = info.subscribe(function () { setVisible(read()); });
        return function () { try { un(); } catch (e) {} };
      }, []);
      return visible;
    }

    // ------------------------------------------------------------ 小 UI
    function Btn(props) {
      var disabled = !!props.disabled;
      var danger = !!props.danger;
      var primary = !!props.primary;
      var bg = primary ? C.accent : (danger ? 'rgba(248,81,73,.16)' : C.panel2);
      var fg = primary ? '#fff' : (danger ? C.err : C.text);
      return h('button', {
        onClick: props.onClick, disabled: disabled,
        style: {
          background: bg, color: fg, border: '1px solid ' + C.border, borderRadius: 6,
          padding: '5px 12px', fontSize: 12, cursor: disabled ? 'not-allowed' : 'pointer',
          opacity: disabled ? 0.5 : 1, fontFamily: 'inherit',
        },
      }, props.children);
    }
    function Badge(props) {
      var color = STATUS_COLOR[props.status] || C.dim;
      return h('span', {
        style: {
          display: 'inline-block', padding: '1px 8px', borderRadius: 10, fontSize: 11,
          color: color, background: 'rgba(255,255,255,.05)', border: '1px solid ' + color,
        },
      }, STATUS_LABEL[props.status] || props.status);
    }
    function Section(props) {
      return h('div', { style: { marginBottom: 18 } },
        h('div', { style: { fontSize: 12, color: C.dim, marginBottom: 8, letterSpacing: 0.5, textTransform: 'uppercase' } }, props.title),
        props.children);
    }

    // ------------------------------------------------------------ 主面板
    function HerdrPanel() {
      var visible = usePanelVisible();
      var _d = useState({ server: null, agents: [], tasks: [], error: null, loading: true });
      var data = _d[0]; var setData = _d[1];
      var _sel = useState(null); var selected = _sel[0]; var setSelected = _sel[1];
      var _out = useState(''); var output = _out[0]; var setOutput = _out[1];
      var _busy = useState(false); var busy = _busy[0]; var setBusy = _busy[1];
      var _msg = useState(null); var msg = _msg[0]; var setMsg = _msg[1];
      // 分派表单
      var _f = useState({ prompt: '', kind: 'claude', title: '', cwd: '' });
      var form = _f[0]; var setForm = _f[1];
      var timerRef = useRef(null);

      var refresh = useCallback(function () {
        return api('/state').then(function (s) {
          setData({ server: s.server, agents: s.agents || [], tasks: s.tasks || [], error: null, loading: false });
        }).catch(function (e) {
          setData(function (prev) { return Object.assign({}, prev, { error: e.message, loading: false }); });
        });
      }, []);

      useEffect(function () {
        if (!visible) return;
        refresh();
        timerRef.current = setInterval(refresh, 3000);
        return function () { if (timerRef.current) clearInterval(timerRef.current); };
      }, [visible, refresh]);

      var loadOutput = useCallback(function (target) {
        setSelected(target);
        setOutput('加载中…');
        apiText('/output?target=' + encodeURIComponent(target) + '&lines=120').then(function (t) {
          setOutput(t || '(空)');
        }).catch(function (e) { setOutput('读取失败：' + e.message); });
      }, []);

      var act = useCallback(function (fn, okMsg) {
        setBusy(true); setMsg(null);
        Promise.resolve().then(fn).then(function (r) {
          setMsg({ ok: true, text: okMsg || '完成' });
          return refresh();
        }).catch(function (e) {
          setMsg({ ok: false, text: e.message });
        }).then(function () { setBusy(false); });
      }, [refresh]);

      var server = data.server || {};
      var serverState = server.state || 'unknown';
      var running = serverState === 'running';

      var doDispatch = function () {
        if (!form.prompt.trim()) { setMsg({ ok: false, text: '请填写任务 prompt' }); return; }
        if (!window.confirm('确认把任务分派给 Herdr agent？\n\n' + form.prompt.slice(0, 300))) return;
        act(function () { return api('/dispatch', { prompt: form.prompt, kind: form.kind, title: form.title, cwd: form.cwd || undefined }); }, '已分派');
        setForm(function (f) { return Object.assign({}, f, { prompt: '', title: '' }); });
      };
      var doRespond = function (target, payload, label) {
        if (!window.confirm('确认向 ' + target + ' 发送' + label + '？')) return;
        act(function () { return api('/respond', Object.assign({ target: target }, payload)); }, '已发送');
      };

      var inputStyle = {
        background: C.panel2, color: C.text, border: '1px solid ' + C.border, borderRadius: 6,
        padding: '6px 9px', fontSize: 12, fontFamily: 'inherit', width: '100%', boxSizing: 'border-box',
      };

      return h('div', {
        style: { height: '100%', overflow: 'auto', background: C.bg, color: C.text, fontFamily: 'system-ui, sans-serif', padding: 20, boxSizing: 'border-box' },
      },
        // 顶栏
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 12, marginBottom: 18 } },
          h('div', { style: { fontSize: 18, fontWeight: 600 } }, 'Herdr 控制台'),
          h('span', { style: { fontSize: 12, color: C.dim } }, '通过聊天把任务分派给其他 agent'),
          h('div', { style: { flex: 1 } }),
          h(Badge, { status: running ? 'working' : (serverState === 'denied' ? 'failed' : 'idle') }),
          h('span', { style: { fontSize: 12, color: C.dim } }, 'server: ' + serverState + (server.info && server.info.version ? ' · ' + server.info.version : '')),
          h(Btn, { onClick: function () { refresh(); }, disabled: busy }, '刷新'),
        ),
        // 消息条
        msg ? h('div', {
          style: { padding: '8px 12px', borderRadius: 6, marginBottom: 14, fontSize: 12,
            background: msg.ok ? 'rgba(63,185,80,.12)' : 'rgba(248,81,73,.12)',
            color: msg.ok ? C.ok : C.err, border: '1px solid ' + (msg.ok ? C.ok : C.err) },
        }, msg.text) : null,
        data.error ? h('div', { style: { color: C.err, fontSize: 12, marginBottom: 12 } }, '读取状态失败：' + data.error) : null,
        serverState === 'denied' ? h('div', {
          style: { padding: '10px 12px', borderRadius: 6, marginBottom: 14, fontSize: 12, background: 'rgba(210,153,34,.12)', color: C.warn, border: '1px solid ' + C.warn },
        }, 'Herdr 命名管道被 DSH 沙箱拒绝。请把本会话权限设为 danger-full-access 后重试。') : null,

        // server 控制
        h(Section, { title: 'Server' },
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            h(Btn, { onClick: function () { act(function () { return api('/server/probe', {}); }, '已探测'); }, disabled: busy }, '探测'),
            h(Btn, { primary: true, onClick: function () { act(function () { return api('/server/start', {}); }, '已启动'); }, disabled: busy || running }, '启动'),
            h(Btn, { danger: true, onClick: function () { if (window.confirm('停止由本插件启动的 server？')) act(function () { return api('/server/stop', {}); }, '已停止'); }, disabled: busy || !running }, '停止'),
            server.selfStarted ? h('span', { style: { fontSize: 11, color: C.dim, alignSelf: 'center' } }, '（本插件启动，可停止）') : h('span', { style: { fontSize: 11, color: C.dim, alignSelf: 'center' } }, '（用户自有 server，不会停止）'),
          ),
        ),

        // 快捷分派
        h(Section, { title: '快捷分派' },
          h('div', { style: { background: C.panel, border: '1px solid ' + C.border, borderRadius: 8, padding: 14 } },
            h('textarea', {
              value: form.prompt, placeholder: '任务 prompt，例如：在 D:\\repo 里修复登录 bug 并跑测试',
              onChange: function (e) { var v = e.target.value; setForm(function (f) { return Object.assign({}, f, { prompt: v }); }); },
              rows: 3, style: Object.assign({}, inputStyle, { resize: 'vertical', marginBottom: 8 }),
            }),
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
              h('select', {
                value: form.kind, onChange: function (e) { var v = e.target.value; setForm(function (f) { return Object.assign({}, f, { kind: v }); }); },
                style: Object.assign({}, inputStyle, { width: 130 }),
              }, ['claude', 'codex', 'gemini', 'qwen', 'pi'].map(function (k) { return h('option', { key: k, value: k }, k); })),
              h('input', { value: form.title, placeholder: '标题（可选）', onChange: function (e) { var v = e.target.value; setForm(function (f) { return Object.assign({}, f, { title: v }); }); }, style: Object.assign({}, inputStyle, { width: 180 }) }),
              h('input', { value: form.cwd, placeholder: '工作目录（可选）', onChange: function (e) { var v = e.target.value; setForm(function (f) { return Object.assign({}, f, { cwd: v }); }); }, style: Object.assign({}, inputStyle, { width: 220 }) }),
              h('div', { style: { flex: 1 } }),
              h(Btn, { primary: true, onClick: doDispatch, disabled: busy || !running }, '分派新 agent'),
            ),
            h('div', { style: { fontSize: 11, color: C.dim, marginTop: 8 } }, '不指定 target 时新建隔离 workspace 并启动 agent；聊天里用 herdr_dispatch 可分派到现有 pane。'),
          ),
        ),

        // agent 名册
        h(Section, { title: 'Agent 名册（' + data.agents.length + '）' },
          data.agents.length === 0
            ? h('div', { style: { fontSize: 12, color: C.dim } }, running ? '暂无 agent。' : 'server 未运行。')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
              data.agents.map(function (a) {
                var target = a.pane_id || a.target || a.agent;
                var isSel = selected === target;
                return h('div', {
                  key: target,
                  onClick: function () { loadOutput(target); },
                  style: { display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderRadius: 6, cursor: 'pointer',
                    background: isSel ? C.accentSoft : C.panel, border: '1px solid ' + (isSel ? C.accent : C.border) },
                },
                  h('span', { style: { fontFamily: 'monospace', fontSize: 12, color: C.accent, minWidth: 64 } }, target),
                  h(Badge, { status: a.agent_status || a.status || 'unknown' }),
                  h('span', { style: { fontSize: 12, color: C.dim, minWidth: 56 } }, a.agent || a.kind || ''),
                  h('span', { style: { fontSize: 12, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, a.terminal_title_stripped || a.terminal_title || a.title || ''),
                  h('span', { style: { fontSize: 11, color: C.dim, maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, a.cwd || ''),
                  h(Btn, { onClick: function (e) { e.stopPropagation(); doRespond(target, { keys: ['Enter'] }, '回车（批准/继续）'); }, disabled: busy || !running }, '批准'),
                );
              }),
            ),
        ),

        // 任务账本
        h(Section, { title: '任务账本（' + data.tasks.length + '）' },
          data.tasks.length === 0
            ? h('div', { style: { fontSize: 12, color: C.dim } }, '暂无任务。')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
              data.tasks.slice().reverse().map(function (t) {
                return h('div', { key: t.id, style: { display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px', borderRadius: 6, background: C.panel, border: '1px solid ' + C.border } },
                  h('span', { style: { fontFamily: 'monospace', fontSize: 11, color: C.dim, minWidth: 90 } }, t.id),
                  h(Badge, { status: t.status }),
                  h('span', { style: { fontSize: 12, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, t.title || t.prompt || ''),
                  h('span', { style: { fontFamily: 'monospace', fontSize: 11, color: C.accent, cursor: 'pointer' }, onClick: function () { if (t.target) loadOutput(t.target); } }, t.target || ''),
                  t.error ? h('span', { style: { fontSize: 11, color: C.err, maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, t.error) : null,
                );
              }),
            ),
        ),

        // 输出预览
        selected ? h(Section, { title: '输出预览 · ' + selected },
          h('div', { style: { display: 'flex', gap: 8, marginBottom: 8 } },
            h(Btn, { onClick: function () { loadOutput(selected); }, disabled: busy }, '重新读取'),
            h(Btn, { onClick: function () { doRespond(selected, { keys: ['Enter'] }, '回车'); }, disabled: busy || !running }, '发送回车'),
            h(Btn, { onClick: function () { var txt = window.prompt('向 ' + selected + ' 发送文本：'); if (txt) doRespond(selected, { text: txt }, '文本'); }, disabled: busy || !running }, '发送文本'),
            h(Btn, { onClick: function () { setSelected(null); setOutput(''); } }, '关闭'),
          ),
          h('pre', { style: { background: '#0d0f13', color: '#c9d1d9', border: '1px solid ' + C.border, borderRadius: 8, padding: 12, fontSize: 12, lineHeight: 1.5, maxHeight: 360, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0 } }, output),
        ) : null,
      );
    }

    // ------------------------------------------------------------ 侧栏图标
    function HerdrIcon(props) {
      var size = (props && props.size) || 18;
      var active = !!(props && props.active);
      var color = active ? C.accent : C.dim;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: color, strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', style: { display: 'block' } },
        h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2 }),
        h('path', { d: 'M3 9h18' }),
        h('path', { d: 'M9 9v11' }),
        h('circle', { cx: 6, cy: 6.5, r: 0.6, fill: color }),
      );
    }

    // ------------------------------------------------------------ toolview 任务卡
    // tool.call.toolview 按工具名 keyed。防御性提取调用数据，渲染任务卡片。
    function openPanel() {
      try { if (RUNTIME && RUNTIME.layout && typeof RUNTIME.layout.selectPanel === 'function') RUNTIME.layout.selectPanel(PANEL_ID); } catch (e) {}
    }
    function HerdrToolView(props) {
      try {
        var p = props || {};
        var call = p.node && p.node.call ? p.node.call : (p.call || p.toolCall || p.node || p);
        var name = call.name || p.name || 'herdr';
        var args = call.args || call.input || call.arguments || p.args || {};
        var result = call.result || call.output || p.result || p.output;
        if (typeof result === 'string') { try { result = JSON.parse(result); } catch (e) { result = { text: result }; } }
        result = result || {};
        var status = call.status || p.status || (result.dispatched === false ? 'failed' : (result.taskId ? 'working' : 'unknown'));
        var target = result.target || args.target || '';
        var rows = [];
        if (name === 'herdr_dispatch') {
          rows.push(['任务', args.title || (args.prompt || '').slice(0, 60) || '']);
          rows.push(['目标', target || '新建隔离 workspace']);
          rows.push(['类型', args.kind || 'claude']);
          if (result.taskId) rows.push(['任务 id', result.taskId]);
          if (result.reason) rows.push(['说明', result.reason]);
        } else if (name === 'herdr_tasks') {
          var tasks = result.tasks || [];
          rows.push(['任务数', String(tasks.length)]);
        } else if (name === 'herdr_agents') {
          rows.push(['agent 数', String((result.agents || []).length)]);
        } else {
          rows.push(['结果', typeof result === 'object' ? JSON.stringify(result).slice(0, 200) : String(result)]);
        }
        return h('div', { style: { border: '1px solid ' + C.border, borderRadius: 8, padding: 12, background: C.panel, margin: '4px 0' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 } },
            h('span', { style: { fontSize: 13, fontWeight: 600, color: C.text } }, 'Herdr · ' + name),
            h(Badge, { status: status }),
            h('div', { style: { flex: 1 } }),
            h(Btn, { onClick: openPanel }, '打开面板'),
          ),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            rows.map(function (r, i) {
              return h('div', { key: i, style: { display: 'flex', gap: 8, fontSize: 12 } },
                h('span', { style: { color: C.dim, minWidth: 64 } }, r[0]),
                h('span', { style: { color: C.text, wordBreak: 'break-word' } }, r[1]),
              );
            }),
          ),
        );
      } catch (e) {
        return h('div', { style: { fontSize: 12, color: C.dim, padding: 8 } }, 'Herdr 工具调用');
      }
    }

    // ------------------------------------------- 会话行"herdr 在工作"标识
    // 单例 store：轮询轻量 /sessions（仅账本，不调 herdr CLI），按 sessionId 汇总
    // 活跃任务。每个会话行组件经 useSyncExternalStore 订阅，仅在有活跃任务时渲染。
    var rowStore = (function () {
      var listeners = new Set();
      var snapshot = { bySession: {} };
      var timer = null;
      function emit() { listeners.forEach(function (l) { try { l(); } catch (e) { /* ignore */ } }); }
      function refresh() {
        api('/sessions').then(function (p) {
          var next = (p && p.bySession) || {};
          if (JSON.stringify(next) !== JSON.stringify(snapshot.bySession)) {
            snapshot = { bySession: next };
            emit();
          }
        }).catch(function () { /* 保留上次快照 */ });
      }
      function subscribe(l) {
        listeners.add(l);
        if (listeners.size === 1) { refresh(); timer = setInterval(refresh, 3000); }
        return function () {
          listeners.delete(l);
          if (listeners.size === 0 && timer) { clearInterval(timer); timer = null; }
        };
      }
      function getSnapshot() { return snapshot; }
      return { subscribe: subscribe, getSnapshot: getSnapshot };
    })();

    // 状态 → 文字/颜色。活跃优先；否则显示最新一条任务的终态。
    function herdrState(s) {
      if (!s) return null;
      if (s.active > 0) {
        return s.blocked > 0
          ? { text: 'herdr等待输入', color: C.warn, live: true }
          : { text: 'herdr代理中', color: C.accent, live: true };
      }
      var st = s.latest && s.latest.status;
      if (st === 'done') return { text: 'herdr已完成', color: C.ok, live: false };
      if (st === 'failed') return { text: 'herdr失败', color: C.err, live: false };
      if (st === 'cancelled') return { text: 'herdr已取消', color: C.dim, live: false };
      return null;
    }

    // 行尾文字标签（trailing seat）：herdr代理中 / herdr等待输入 / herdr已完成 …
    function SessionHerdrMark(props) {
      var sessionId = props && props.sessionId;
      var snap = useSyncExternalStore(rowStore.subscribe, rowStore.getSnapshot);
      var st = herdrState(sessionId ? snap.bySession[sessionId] : null);
      if (!st) return null;
      var title = st.text + (snap.bySession[sessionId] && snap.bySession[sessionId].active > 1
        ? '（' + snap.bySession[sessionId].active + ' 个任务）' : '');
      return h('span', {
        title: title, 'aria-label': title,
        style: { marginLeft: 4, color: st.color, fontSize: 10, lineHeight: '14px', whiteSpace: 'nowrap' },
      }, st.text);
    }

    // 行首状态点（leading seat，标题前 16px 格）：左侧一眼可见的状态色点（含活跃态）。
    function SessionHerdrDot(props) {
      var sessionId = props && props.sessionId;
      var snap = useSyncExternalStore(rowStore.subscribe, rowStore.getSnapshot);
      var st = herdrState(sessionId ? snap.bySession[sessionId] : null);
      if (!st) return null;
      return h('span', {
        title: st.text, 'aria-label': st.text,
        style: { width: 6, height: 6, borderRadius: '50%', background: st.color, display: 'inline-block' },
      });
    }

    // ------------------------------------------------------------ 注册
    function apply(ctx) {
      RUNTIME = ctx;
      try {
        ctx.slots.inject('main', function () {
          return ctx.slots.register({ name: 'main', key: PANEL_ID, inject: function () { return {}; } }, HerdrPanel);
        });
      } catch (e) { console.error('[herdr] 注册主面板失败：', e); }
      try {
        ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: -90, label: 'Herdr 编排' }, HerdrIcon);
        });
      } catch (e) { console.error('[herdr] 注册侧栏入口失败：', e); }
      try {
        ctx.slots.inject('sidebar.session.row.trailing', function () {
          return ctx.slots.register({ name: 'sidebar.session.row.trailing', id: 'herdr-orchestrator.row', order: 50, label: 'Herdr working' }, SessionHerdrMark);
        });
      } catch (e) { console.error('[herdr] 注册会话行标识失败：', e); }
      try {
        ctx.slots.inject('sidebar.session.row.leading', function () {
          return ctx.slots.register({ name: 'sidebar.session.row.leading', id: 'herdr-orchestrator.dot', order: 50, label: 'Herdr state' }, SessionHerdrDot);
        });
      } catch (e) { console.error('[herdr] 注册会话行首状态点失败：', e); }
      ['herdr_dispatch', 'herdr_tasks', 'herdr_agents', 'herdr_read', 'herdr_respond', 'herdr_server'].forEach(function (toolName) {
        try {
          ctx.slots.inject('tool.call.toolview', function () {
            return ctx.slots.register({ name: 'tool.call.toolview', key: toolName }, HerdrToolView);
          });
        } catch (e) { console.error('[herdr] 注册 toolview 失败：' + toolName, e); }
      });
    }

    exports.apply = apply;
    exports.inject = ['slots', 'layout'];
    exports.__internal = { HerdrPanel: HerdrPanel, api: api };
    return module.exports;
  },
});
