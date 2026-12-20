// 浏览器半边：「Herdr 协作」团队工作台。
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
    var SLOT_LABELS = { left: '左栏', right: '右栏', top: '上栏', bottom: '下栏' };
    function slotLabel(slot) { return SLOT_LABELS[slot] || slot || '栏位'; }
    var KIND_OPTIONS = ['claude', 'codex', 'gemini', 'qwen', 'pi'];
    var SLOT_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,15}$/;
    var LAYOUT_UI = {
      row: {
        label: '左右双栏',
        panes: [
          { slot: 'left', label: '左栏', role: '前端', kind: 'claude' },
          { slot: 'right', label: '右栏', role: '后端', kind: 'claude' },
        ],
      },
      column: {
        label: '上下双栏',
        panes: [
          { slot: 'top', label: '上栏', role: '前端', kind: 'claude' },
          { slot: 'bottom', label: '下栏', role: '后端', kind: 'claude' },
        ],
      },
      'left-right-stack': {
        label: '左一右二（三栏）',
        panes: [
          { slot: 'left', label: '左栏', role: '前端', kind: 'claude' },
          { slot: 'right', label: '右栏', role: '后端', kind: 'claude' },
          { slot: 'bottom', label: '下栏', role: '测试', kind: 'claude' },
        ],
        note: '第三栏（下栏）默认 测试 · claude，无首条任务；下面可逐栏修改角色、引擎、目录和首条任务。',
      },
    };
    var DRAFT_KEY = 'herdr-orchestrator.workstation-draft.v1';
    var DRAFT_DEFAULTS = {
      title: '', cwd: '', template: 'custom', layoutPreset: 'row', objective: '', brief: '',
      slotDrafts: {}, focus: false,
    };
    function emptySlotDraft() {
      return { role: '', kind: 'claude', cwd: '', prompt: '' };
    }
    function normalizeSlotDraft(raw) {
      var out = emptySlotDraft();
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        if (typeof raw.role === 'string') out.role = raw.role;
        if (typeof raw.kind === 'string' && raw.kind) out.kind = raw.kind;
        if (typeof raw.cwd === 'string') out.cwd = raw.cwd;
        if (typeof raw.prompt === 'string') out.prompt = raw.prompt;
      }
      return out;
    }
    function readDraft() {
      try {
        var raw = window.localStorage.getItem(DRAFT_KEY);
        var parsed = raw ? JSON.parse(raw) : null;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          var next = Object.assign({}, DRAFT_DEFAULTS, { slotDrafts: {} });
          ['title', 'cwd', 'template', 'layoutPreset', 'objective', 'brief'].forEach(function (k) {
            if (typeof parsed[k] === 'string') next[k] = parsed[k];
          });
          if (typeof parsed.focus === 'boolean') next.focus = parsed.focus;
          if (parsed.slotDrafts && typeof parsed.slotDrafts === 'object' && !Array.isArray(parsed.slotDrafts)) {
            Object.keys(parsed.slotDrafts).forEach(function (slot) {
              if (SLOT_RE.test(slot)) next.slotDrafts[slot] = normalizeSlotDraft(parsed.slotDrafts[slot]);
            });
          } else {
            // 旧版草稿只有 left*/right* 两栏字段：原键原地迁移，刷新后不丢已填内容。
            ['left', 'right'].forEach(function (slot) {
              var legacy = {
                role: parsed[slot + 'Role'], kind: parsed[slot + 'Kind'],
                cwd: parsed[slot + 'Cwd'], prompt: parsed[slot + 'Prompt'],
              };
              if (typeof legacy.role === 'string' || typeof legacy.cwd === 'string' || typeof legacy.prompt === 'string') {
                next.slotDrafts[slot] = normalizeSlotDraft(legacy);
              }
            });
          }
          return next;
        }
      } catch (e) { /* localStorage 不可用或草稿损坏 */ }
      return Object.assign({}, DRAFT_DEFAULTS, { slotDrafts: {} });
    }
    function saveDraft(draft) {
      try { window.localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch (e) { /* ignore */ }
    }
    // 选中模板时把模板的默认角色/引擎写进对应栏位；已填的目录和 prompt 保留。
    function seedSlotDraftsFromTemplate(map, template) {
      var next = Object.assign({}, map || {});
      var panes = (template && template.panes) || [];
      for (var i = 0; i < panes.length; i++) {
        var p = panes[i];
        if (!p || typeof p.slot !== 'string' || !SLOT_RE.test(p.slot)) continue;
        var prev = next[p.slot] && typeof next[p.slot] === 'object' && !Array.isArray(next[p.slot]) ? next[p.slot] : null;
        var merged = prev ? normalizeSlotDraft(prev) : emptySlotDraft();
        merged.role = typeof p.role === 'string' ? p.role : '';
        merged.kind = typeof p.kind === 'string' && p.kind ? p.kind : 'claude';
        if (!prev || typeof prev.cwd !== 'string') merged.cwd = typeof p.cwd === 'string' ? p.cwd : '';
        if (!prev || typeof prev.prompt !== 'string') merged.prompt = typeof p.prompt === 'string' ? p.prompt : '';
        next[p.slot] = merged;
      }
      return next;
    }
    function taskOf(data, taskId) {
      if (!taskId) return null;
      var list = (data && data.tasks) || [];
      for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === taskId) return list[i];
      return null;
    }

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
      var _d = useState({ server: null, agents: [], tasks: [], workstations: [], boards: [], templates: [], recentProjects: [], error: null, loading: true });
      var data = _d[0]; var setData = _d[1];
      var _sel = useState(null); var selected = _sel[0]; var setSelected = _sel[1];
      var _out = useState(''); var output = _out[0]; var setOutput = _out[1];
      var _busy = useState(false); var busy = _busy[0]; var setBusy = _busy[1];
      var _msg = useState(null); var msg = _msg[0]; var setMsg = _msg[1];
      // 分派表单
      var _f = useState({ prompt: '', kind: 'claude', title: '', cwd: '' });
      var form = _f[0]; var setForm = _f[1];
      // 团队工位表单（草稿持久化，刷新/重启不丢）
      var _draft = useState(readDraft);
      var draft = _draft[0]; var setDraft = _draft[1];
      var _sum = useState(null); var summary = _sum[0]; var setSummary = _sum[1];
      var timerRef = useRef(null);

      var refresh = useCallback(function () {
        return api('/state').then(function (s) {
          setData({
            server: s.server, agents: s.agents || [], tasks: s.tasks || [],
            workstations: s.workstations || [], boards: s.boards || [], templates: s.templates || [],
            recentProjects: s.recentProjects || [], error: null, loading: false,
          });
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
      useEffect(function () { saveDraft(draft); }, [draft]);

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
          var m = typeof okMsg === 'function' ? okMsg(r) : { ok: true, text: okMsg || '完成' };
          setMsg(m || { ok: true, text: '完成' });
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

      // ---------------- 团队工位操作
      var patchDraft = function (patch) {
        setDraft(function (d) { return Object.assign({}, d, patch); });
      };
      var templates = data.templates || [];
      var recentProjects = data.recentProjects || [];
      var workstations = data.workstations || [];
      var boards = data.boards || [];
      var layoutId = LAYOUT_UI[draft.layoutPreset] ? draft.layoutPreset : 'row';
      var layoutSpec = LAYOUT_UI[layoutId];
      var isTemplateDraft = !!draft.template && draft.template !== 'custom';
      var selectedTemplate = null;
      for (var ti = 0; ti < templates.length; ti++) if (templates[ti].id === draft.template) selectedTemplate = templates[ti];
      var draftPanes = isTemplateDraft && selectedTemplate ? (selectedTemplate.panes || []) : layoutSpec.panes;
      if (!draftPanes || !draftPanes.length) draftPanes = layoutSpec.panes;
      // 表单按布局/模板里的真实栏位生成（2–6 栏），草稿按 slot 保存，不再写死 left/right。
      var paneDefs = draftPanes.map(function (p, index) {
        var spec = p && typeof p === 'object' ? p : {};
        var slot = typeof spec.slot === 'string' && spec.slot ? spec.slot : ('pane' + index);
        var saved = draft.slotDrafts && draft.slotDrafts[slot] && typeof draft.slotDrafts[slot] === 'object' ? draft.slotDrafts[slot] : null;
        var defaultPrompt = typeof spec.prompt === 'string' ? spec.prompt : '';
        return {
          key: slot + '-' + index, slot: slot,
          label: (typeof spec.label === 'string' && spec.label) || slotLabel(slot),
          role: saved && typeof saved.role === 'string' ? saved.role : (typeof spec.role === 'string' ? spec.role : ''),
          kind: saved && typeof saved.kind === 'string' && saved.kind ? saved.kind : (typeof spec.kind === 'string' && spec.kind ? spec.kind : 'claude'),
          cwd: saved && typeof saved.cwd === 'string' ? saved.cwd : (typeof spec.cwd === 'string' ? spec.cwd : ''),
          prompt: saved && typeof saved.prompt === 'string' ? saved.prompt : defaultPrompt,
          defaultPrompt: defaultPrompt,
        };
      });
      var patchSlot = function (pane, field, value) {
        setDraft(function (d) {
          var map = Object.assign({}, d.slotDrafts || {});
          var base = Object.assign(
            { role: pane.role, kind: pane.kind, cwd: pane.cwd, prompt: pane.prompt },
            map[pane.slot] && typeof map[pane.slot] === 'object' ? map[pane.slot] : {}
          );
          base[field] = value;
          map[pane.slot] = base;
          return Object.assign({}, d, { slotDrafts: map });
        });
      };
      var applyTemplate = function (id) {
        setDraft(function (d) {
          if (id === 'custom') return Object.assign({}, d, { template: 'custom' });
          var t = null;
          for (var i = 0; i < templates.length; i++) if (templates[i].id === id) t = templates[i];
          if (!t) return Object.assign({}, d, { template: id });
          return Object.assign({}, d, { template: id, slotDrafts: seedSlotDraftsFromTemplate(d.slotDrafts, t) });
        });
      };
      var useRecent = function (p) {
        if (!p) return;
        setDraft(function (d) {
          // 最近项目里 template 为空表示「自定义布局」，不能沿用当前选中的模板。
          var wanted = typeof p.template === 'string' ? p.template : '';
          var template = 'custom';
          if (wanted && wanted !== 'custom') {
            for (var ti = 0; ti < templates.length; ti++) {
              if (templates[ti].id === wanted) { template = wanted; break; }
            }
          }
          var map = Object.assign({}, d.slotDrafts || {});
          if (template && template !== 'custom') {
            var t = null;
            for (var i = 0; i < templates.length; i++) if (templates[i].id === template) t = templates[i];
            if (t) map = seedSlotDraftsFromTemplate(map, t);
          }
          var next = Object.assign({}, d, {
            template: template, cwd: p.cwd || d.cwd, title: p.title || d.title, slotDrafts: map,
          });
          if (template === 'custom' && p.layoutPreset && LAYOUT_UI[p.layoutPreset]) next.layoutPreset = p.layoutPreset;
          return next;
        });
      };
      var paneOverrides = function (role, kind, cwd, prompt) {
        var out = {};
        if (role && role.trim()) out.role = role.trim();
        if (kind) out.kind = kind;
        if (cwd && cwd.trim()) out.cwd = cwd.trim();
        if (prompt && prompt.trim()) out.prompt = prompt.trim();
        return out;
      };
      var doCreateStation = function () {
        var cwd = (draft.cwd || '').trim();
        if (!cwd) { setMsg({ ok: false, text: '请填写工位项目目录' }); return; }
        var isTemplate = draft.template && draft.template !== 'custom';
        if (isTemplate) {
          var known = false;
          for (var i = 0; i < templates.length; i++) if (templates[i].id === draft.template) known = true;
          if (!known) { setMsg({ ok: false, text: '所选模板已不存在，请重新选择' }); return; }
        }
        var body = {
          cwd: cwd, focus: !!draft.focus,
          overrides: {},
        };
        if (!paneDefs.length) { setMsg({ ok: false, text: '当前布局没有可提交的栏位' }); return; }
        paneDefs.forEach(function (pane) {
          body.overrides[pane.slot] = paneOverrides(pane.role, pane.kind, pane.cwd, pane.prompt);
        });
        if (draft.title && draft.title.trim()) body.title = draft.title.trim();
        if (draft.objective && draft.objective.trim()) body.objective = draft.objective.trim();
        if (draft.brief && draft.brief.trim()) body.brief = draft.brief.trim();
        if (isTemplate) body.template = draft.template;
        else body.layoutPreset = layoutId;
        var paneLines = paneDefs.map(function (pane) {
          var roleText = pane.role && pane.role.trim() ? pane.role.trim() : '（默认角色）';
          var prompt = pane.prompt && pane.prompt.trim();
          return pane.label + '：' + roleText + ' / ' + (pane.kind || 'claude')
            + (prompt ? '，首条任务：' + pane.prompt.trim().slice(0, 120) : '，不发任务');
        }).join('\n');
        var confirmText = '确认在 Herdr 新建团队工位？\n\n'
          + (isTemplate ? '模板：' + ((selectedTemplate && selectedTemplate.title) || draft.template) : '布局：' + layoutSpec.label) + '\n'
          + '目录：' + cwd + '\n'
          + paneLines + '\n\n'
          + '将新建隔离 workspace，只影响新工位。';
        if (!window.confirm(confirmText)) return;
        act(function () { return api('/workstation', body); }, function (r) {
          if (!r || !r.created) return { ok: false, text: '创建工位失败：' + ((r && r.reason) || '未知原因') };
          setDraft(function (d) {
            var map = Object.assign({}, d.slotDrafts || {});
            paneDefs.forEach(function (pane) {
              var saved = map[pane.slot];
              var currentPrompt = saved && typeof saved.prompt === 'string' ? saved.prompt : pane.defaultPrompt;
              if (currentPrompt !== pane.prompt) return;
              var base = saved ? Object.assign({}, saved) : { role: pane.role, kind: pane.kind, cwd: pane.cwd, prompt: pane.prompt };
              base.prompt = '';
              map[pane.slot] = base;
            });
            return Object.assign({}, d, { slotDrafts: map });
          });
          var text = '已开工位 ' + r.workstationId + '「' + r.title + '」 · workspace ' + r.workspaceId
            + (r.briefPath ? ' · brief 已生成' : '');
          if (r.warnings && r.warnings.length) text += '。注意：' + r.warnings.join('；');
          return { ok: true, text: text };
        });
      };
      var focusPane = function (target) {
        if (!target) return;
        act(function () { return api('/focus', { target: target }); }, function (r) {
          return r && r.focused ? { ok: true, text: '已在 Herdr 内定位到 ' + target } : { ok: false, text: '定位失败' };
        });
      };
      var messagePane = function (ws, pane) {
        var text = window.prompt('向 ' + slotLabel(pane.slot) + ' · ' + pane.role + ' 追加消息（会发到该栏当前 agent）：', '');
        if (text == null || !text.trim()) return;
        if (!window.confirm('确认把这条消息发给 ' + slotLabel(pane.slot) + ' · ' + pane.role + '？\n\n' + text.slice(0, 300))) return;
        act(function () { return api('/workstation/message', { workstationId: ws.id, slot: pane.slot, text: text }); }, function (r) {
          if (!r || !r.sent) return { ok: false, text: '发送失败：' + ((r && r.reason) || '未知原因') };
          return { ok: true, text: '已发给 ' + slotLabel(pane.slot) + ' · ' + pane.role + '（task ' + (r.taskId || '') + '）' };
        });
      };
      var broadcastWs = function (ws) {
        var text = window.prompt('向工位「' + (ws.title || ws.id) + '」所有栏广播：', '');
        if (text == null || !text.trim()) return;
        if (!window.confirm('确认广播给该工位所有栏？\n\n' + text.slice(0, 300))) return;
        act(function () { return api('/workstation/broadcast', { workstationId: ws.id, text: text }); }, function (r) {
          if (!r) return { ok: false, text: '广播失败' };
          if (r.sent) return { ok: true, text: '已广播给 ' + r.sentCount + ' 栏' };
          return { ok: false, text: (r.partial ? '部分栏发送成功（' + r.sentCount + '）：' : '广播失败：') + ((r.warnings || []).join('；') || (r.reason || '未知原因')) };
        });
      };
      var summarizeWs = function (ws) {
        act(function () { return api('/workstation/summarize', { workstationId: ws.id }); }, function (r) {
          if (!r || !r.ok) return { ok: false, text: '生成收口素材失败：' + ((r && r.reason) || '未知原因') };
          setSummary({ workstationId: ws.id, title: ws.title || ws.id, text: r.text || '', generatedAt: r.generatedAt, listError: r.listError || null });
          return { ok: true, text: '已生成收口素材（只读，不关闭工位）' };
        });
      };
      var closeWs = function (ws) {
        if (!window.confirm('确认关闭工位「' + (ws.title || ws.id) + '」？\n\n会关闭它的 Herdr workspace（' + ws.workspaceId + '）；未完成任务标记为已取消，记录保留。')) return;
        act(function () { return api('/workstation/close', { workstationId: ws.id }); }, function (r) {
          if (!r || !r.closed) return { ok: false, text: '关闭工位失败：' + ((r && r.reason) || '未知原因') };
          setSummary(function (s) { return s && s.workstationId === ws.id ? null : s; });
          return { ok: true, text: '已关闭工位 ' + ws.id + '（workspace ' + (r.workspaceId || ws.workspaceId) + '）' };
        });
      };
      var copySummary = function () {
        if (!summary || !summary.text) return;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(summary.text).then(function () { setMsg({ ok: true, text: '收口素材已复制' }); }, function () { setMsg({ ok: false, text: '复制失败，请手动选择文本' }); });
            return;
          }
        } catch (e) { /* fallthrough */ }
        setMsg({ ok: false, text: '当前环境不支持剪贴板复制，请手动选择文本' });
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
          h('div', { style: { fontSize: 18, fontWeight: 600 } }, 'Herdr 团队工作台'),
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

        // 团队工位：双栏/多栏开工表单 + 现有工位
        h(Section, { title: '团队工位 · ' + workstations.length + ' 个进行中' },
          h('div', { style: { background: C.panel, border: '1px solid ' + C.border, borderRadius: 8, padding: 14, marginBottom: 12 } },
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 } },
              h('span', { style: { fontSize: 12, color: C.dim } }, '模板'),
              h('select', {
                value: draft.template, onChange: function (e) { applyTemplate(e.target.value); },
                style: Object.assign({}, inputStyle, { width: 220 }),
              },
                h('option', { value: 'custom' }, '自定义布局'),
                templates.map(function (t) { return h('option', { key: t.id, value: t.id }, (t.title || t.id) + (t.builtin ? '' : '（自定义）')); }),
              ),
              draft.template === 'custom' ? h('select', {
                value: layoutId, onChange: function (e) { patchDraft({ layoutPreset: e.target.value }); },
                style: Object.assign({}, inputStyle, { width: 180 }),
              }, Object.keys(LAYOUT_UI).map(function (id) { return h('option', { key: id, value: id }, '布局：' + LAYOUT_UI[id].label); })) : null,
              h('span', { style: { fontSize: 11, color: C.dim } }, '模板会带出默认角色/引擎；仍可在下面微调'),
            ),
            draft.template === 'custom' && layoutSpec.note ? h('div', { style: { fontSize: 11, color: C.dim, marginBottom: 8 } }, layoutSpec.note) : null,
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 } },
              h('input', { value: draft.title, placeholder: '工位标题（可选）', onChange: function (e) { patchDraft({ title: e.target.value }); }, style: Object.assign({}, inputStyle, { width: 220 }) }),
              h('input', { value: draft.cwd, placeholder: '项目目录（必填，如 D:\\repo）', onChange: function (e) { patchDraft({ cwd: e.target.value }); }, style: Object.assign({}, inputStyle, { flex: '1 1 280px', width: 'auto' }) }),
            ),
            recentProjects.length ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 } },
              h('span', { style: { fontSize: 11, color: C.dim } }, '最近：'),
              recentProjects.map(function (p, i) {
                return h('button', {
                  key: i, type: 'button', title: p.cwd,
                  onClick: function () { useRecent(p); },
                  style: { background: 'transparent', color: C.accent, border: '1px solid ' + C.border, borderRadius: 10, padding: '2px 8px', fontSize: 11, cursor: 'pointer', fontFamily: 'inherit', maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                }, (p.title || p.cwd.split(/[\\/]/).pop() || p.cwd) + (p.template ? ' · ' + p.template : ''));
              }),
            ) : null,
            h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 10 } },
              paneDefs.map(function (pane) {
                var kinds = KIND_OPTIONS.indexOf(pane.kind) === -1 ? [pane.kind].concat(KIND_OPTIONS) : KIND_OPTIONS;
                return h('div', { key: pane.key, style: { flex: '1 1 250px', minWidth: 230, background: C.panel2, border: '1px solid ' + C.border, borderRadius: 6, padding: 10 } },
                  h('div', { style: { fontSize: 12, color: C.text, fontWeight: 600, marginBottom: 6 } }, pane.label),
                  h('div', { style: { display: 'flex', gap: 6, marginBottom: 6 } },
                    h('input', { value: pane.role, placeholder: '角色（如 前端）', onChange: function (e) { patchSlot(pane, 'role', e.target.value); }, style: Object.assign({}, inputStyle, { flex: 1, width: 'auto' }) }),
                    h('select', { value: pane.kind, onChange: function (e) { patchSlot(pane, 'kind', e.target.value); }, style: Object.assign({}, inputStyle, { width: 92 }) },
                      kinds.map(function (k) { return h('option', { key: k, value: k }, k); }),
                    ),
                  ),
                  h('input', { value: pane.cwd, placeholder: '单独工作目录（可选，默认用项目目录）', onChange: function (e) { patchSlot(pane, 'cwd', e.target.value); }, style: Object.assign({}, inputStyle, { marginBottom: 6 }) }),
                  h('textarea', { value: pane.prompt, placeholder: '首条任务 prompt（留空只开环境不发任务）', rows: 2, onChange: function (e) { patchSlot(pane, 'prompt', e.target.value); }, style: Object.assign({}, inputStyle, { resize: 'vertical' }) }),
                );
              }),
            ),
            h('textarea', { value: draft.objective, placeholder: '共同目标（可选）：写进共同 brief，让各栏围绕同一目标协作', rows: 2, onChange: function (e) { patchDraft({ objective: e.target.value }); }, style: Object.assign({}, inputStyle, { resize: 'vertical', marginBottom: 6 }) }),
            h('details', { style: { fontSize: 11, color: C.dim, marginBottom: 8 } },
              h('summary', { style: { cursor: 'pointer', marginBottom: 6 } }, '共同 brief 自定义（可选，留空自动生成团队 brief 文件）'),
              h('textarea', { value: draft.brief, placeholder: '粘贴自定义 brief Markdown；留空则按标题/目标/各栏角色自动生成', rows: 3, onChange: function (e) { patchDraft({ brief: e.target.value }); }, style: Object.assign({}, inputStyle, { resize: 'vertical' }) }),
            ),
            h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' } },
              h('label', { style: { fontSize: 12, color: C.dim, display: 'flex', alignItems: 'center', gap: 5 } },
                h('input', { type: 'checkbox', checked: !!draft.focus, onChange: function (e) { patchDraft({ focus: e.target.checked }); } }),
                '创建后在 Herdr 内切到新工位',
              ),
              h('div', { style: { flex: 1 } }),
              h(Btn, { onClick: function () { if (window.confirm('恢复工位表单默认值？（只清表单，不影响已创建工位）')) patchDraft(Object.assign({}, DRAFT_DEFAULTS, { slotDrafts: {} })); }, disabled: busy }, '重置表单'),
              h(Btn, { primary: true, onClick: doCreateStation, disabled: busy }, '开工位'),
            ),
            h('div', { style: { fontSize: 11, color: C.dim, marginTop: 8 } }, '开工位会新建隔离 workspace：先按布局拆栏，再启动各栏 agent，写共同 brief，再发送填写了 prompt 的首条任务。表单草稿自动保存在本机浏览器。'),
          ),

          // 收口素材（只读）
          summary ? h('div', { style: { background: '#101722', border: '1px solid ' + C.accent, borderRadius: 8, padding: 12, marginBottom: 12 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' } },
              h('span', { style: { fontSize: 12, color: C.text, fontWeight: 600 } }, '收口素材 · ' + summary.title),
              h('span', { style: { fontSize: 11, color: C.dim } }, '只读素材，不关闭工位；可由聊天里的 DSH 整理成最终收口'),
              h('div', { style: { flex: 1 } }),
              h(Btn, { onClick: copySummary, disabled: busy }, '复制素材'),
              h(Btn, { onClick: function () { setSummary(null); } }, '收起'),
            ),
            summary.listError ? h('div', { style: { fontSize: 11, color: C.warn, marginBottom: 6 } }, '实时名册读取失败，状态/输出可能不完整：' + summary.listError) : null,
            h('pre', { style: { background: '#0d0f13', color: '#c9d1d9', border: '1px solid ' + C.border, borderRadius: 6, padding: 10, fontSize: 11.5, lineHeight: 1.5, maxHeight: 280, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0 } }, summary.text || '(空)'),
          ) : null,

          // 进行中的工位
          workstations.length === 0
            ? h('div', { style: { fontSize: 12, color: C.dim, padding: '4px 2px 10px' } }, '暂无进行中的团队工位。填好上面的表单点「开工位」。')
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
              workstations.map(function (ws) {
                return h('div', { key: ws.id, style: { background: C.panel, border: '1px solid ' + C.border, borderRadius: 8, padding: 12 } },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 } },
                    h('span', { style: { fontSize: 13, fontWeight: 600, color: C.text } }, ws.title || ws.id),
                    h('span', { style: { fontFamily: 'monospace', fontSize: 11, color: C.accent } }, ws.id),
                    h('span', { style: { fontFamily: 'monospace', fontSize: 11, color: C.dim } }, 'workspace ' + (ws.workspaceId || '')),
                    ws.template ? h('span', { style: { fontSize: 11, color: C.dim } }, '模板 ' + ws.template) : null,
                    h('div', { style: { flex: 1 } }),
                    h(Btn, { onClick: function () { broadcastWs(ws); }, disabled: busy }, '广播'),
                    h(Btn, { onClick: function () { summarizeWs(ws); }, disabled: busy }, '汇总收口'),
                    h(Btn, { danger: true, onClick: function () { closeWs(ws); }, disabled: busy }, '关闭工位'),
                  ),
                  h('div', { style: { fontSize: 11, color: C.dim, marginBottom: 8, wordBreak: 'break-all' } },
                    '目录：' + (ws.cwd || '（未知）') + (ws.briefPath ? ' · brief：' + ws.briefPath : ''),
                  ),
                  h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                    (ws.panes || []).map(function (pane) {
                      var task = taskOf(data, pane.taskId);
                      var status = task ? task.status : (pane.promptError ? 'failed' : 'idle');
                      return h('div', { key: pane.slot || pane.paneId, style: { background: C.panel2, borderRadius: 6, padding: '7px 9px', border: '1px solid ' + C.border } },
                        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                          h('span', { style: { fontSize: 12, fontWeight: 600, color: C.text, minWidth: 42 } }, slotLabel(pane.slot)),
                          h('span', { style: { fontSize: 12, color: C.text } }, (pane.role || '') + '（' + (pane.kind || '') + '）'),
                          h(Badge, { status: status }),
                          h('span', { style: { fontFamily: 'monospace', fontSize: 11, color: C.accent } }, pane.agentName || ''),
                          h('span', { style: { fontFamily: 'monospace', fontSize: 11, color: C.dim } }, 'pane ' + (pane.paneId || '')),
                          task ? h('span', { style: { fontFamily: 'monospace', fontSize: 11, color: C.dim } }, 'task ' + task.id) : null,
                          h('div', { style: { flex: 1 } }),
                          h(Btn, { onClick: function () { focusPane(pane.paneId); }, disabled: busy || !pane.paneId }, '定位'),
                          h(Btn, { onClick: function () { loadOutput(pane.paneId); }, disabled: busy || !pane.paneId }, '查看输出'),
                          h(Btn, { onClick: function () { messagePane(ws, pane); }, disabled: busy || !pane.paneId }, '追加消息'),
                        ),
                        pane.promptError ? h('div', { style: { fontSize: 11, color: C.err, marginTop: 5 } }, '首条任务发送失败：' + pane.promptError) : null,
                        h('div', { style: { fontSize: 11, color: C.dim, marginTop: 5, wordBreak: 'break-all' } }, '目录：' + (pane.cwd || '—')),
                      );
                    }),
                  ),
                );
              }),
            ),
        ),

        // 快捷分派
        h(Section, { title: '团队板（只读） · ' + boards.length },
          h('div', { style: { background: C.panel, border: '1px solid ' + C.border, borderRadius: 8, padding: 12, marginBottom: 12 } },
            boards.length === 0
              ? h('div', { style: { fontSize: 12, color: C.dim } }, '暂无团队板。用 herdr_workstation 创建带契约/任务的工位，或让 Tech Lead 用 herdr_board 添加任务。')
              : boards.map(function (b) {
                  return h('div', { key: b.id, style: { padding: '8px 0', borderBottom: '1px solid ' + C.border } },
                    h('div', { style: { fontWeight: 600 } }, b.title + ' · ' + b.id + (b.status === 'closed' ? '（已关闭）' : '')),
                    h('div', { style: { fontSize: 11, color: C.dim, marginTop: 2 } }, '契约 v' + b.contractVersion + ' · r' + b.revision + (b.objective ? ' · ' + b.objective : '')),
                    (b.tasks || []).map(function (t) {
                      return h('div', { key: t.id, style: { fontSize: 12, marginTop: 4 } },
                        t.id + ' [' + t.status + '] ' + t.title + ' · ' + (t.owner || '—') + ' · 证据 ' + (t.evidenceCount || 0) + (t.blockReason ? ' · 阻塞：' + t.blockReason : ''));
                    }),
                    (b.conflicts || []).length > 0
                      ? h('div', { style: { fontSize: 11, color: C.err, marginTop: 4 } }, '⚠ 写入重叠：' + b.conflicts.map(function (f) { return f.tasks.join(' ↔ ') + '（' + f.paths.join(' ↔ ') + '）'; }).join('；'))
                      : null,
                  );
                }),
          ),
        ),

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
        } else if (name === 'herdr_workstation') {
          rows.push(['动作', args.action || '']);
          if (result.workstationId) rows.push(['工位', result.workstationId]);
          if (result.created) rows.push(['结果', '已创建工位']);
          if (result.closed) rows.push(['结果', '已关闭工位']);
          var wsText = result.text || result.reason || result.error || '';
          if (!wsText && result.content && result.content[0]) wsText = result.content[0].text || '';
          if (wsText) rows.push(['说明', String(wsText).slice(0, 600)]);
        } else if (name === 'herdr_board') {
          if (result && result.text) rows.push(['团队板', String(result.text).slice(0, 240)]);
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
          return ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: -90, label: 'Herdr 协作' }, HerdrIcon);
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
      ['herdr_dispatch', 'herdr_tasks', 'herdr_agents', 'herdr_read', 'herdr_respond', 'herdr_server', 'herdr_workstation', 'herdr_board'].forEach(function (toolName) {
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
