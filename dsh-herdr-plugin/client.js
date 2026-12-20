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
      bg: '#11151c', panel: '#191f2a', panel2: '#222b3a', border: '#344055',
      text: '#edf1f7', dim: '#a9b5c8', accent: '#70adff', accentSoft: 'rgba(112,173,255,.15)',
      ok: '#56d364', warn: '#e3b341', err: '#ff7b72', idle: '#9aa7b8',
    };
    var STATUS_COLOR = {
      working: C.accent, blocked: C.warn, done: C.ok, failed: C.err,
      cancelled: C.dim, dispatching: C.warn, idle: C.idle, unknown: C.dim,
    };
    var STATUS_LABEL = {
      working: '运行中', blocked: '等待输入', done: '已完成', failed: '失败',
      cancelled: '已取消', dispatching: '分派中', idle: '空闲', unknown: '未知',
    };
    var SLOT_LABELS = {
      left: '左栏', right: '右栏', top: '上栏', bottom: '下栏',
      'left-top': '左上', 'left-bottom': '左下', 'right-top': '右上', 'right-bottom': '右下',
    };
    function slotLabel(slot) { return SLOT_LABELS[slot] || slot || '栏位'; }
    var GATE_LABEL = { ready: '门禁就绪', blocked: '门禁阻断', incomplete: '门禁未就绪', missing_evidence: '缺证据', waived: '已豁免完成' };
    function gateText(task) {
      var g = task && task.gate;
      if (!g) return '';
      if (g.level === 'waived' || task.status === 'done' && g.level === 'ready') return g.level === 'waived' ? '已豁免完成' : '证据通过';
      return GATE_LABEL[g.level] || g.level;
    }
    function gateColor(g) {
      if (!g) return C.dim;
      if (g.level === 'ready') return C.ok;
      if (g.level === 'blocked') return C.err;
      return C.warn;
    }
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
      'four-grid': {
        label: '四宫格（最多 4 个工位）',
        panes: [
          { slot: 'left-top', label: '左上', role: '左上', kind: 'claude' },
          { slot: 'left-bottom', label: '左下', role: '左下', kind: 'claude' },
          { slot: 'right-top', label: '右上', role: '右上', kind: 'claude' },
          { slot: 'right-bottom', label: '右下', role: '右下', kind: 'claude' },
        ],
        note: '一个页面最多四个工位：2×2 四栏，可分别选 claude / codex / qwen 等引擎、角色、目录和首条任务。',
      },
    };
    var DRAFT_KEY = 'herdr-orchestrator.workstation-draft.v1';
    // dsh-plugin-dock 的顶部插件条固定在页面上沿；主面板留出约 58px，避免页头被浮条压住。
    var PANEL_PADDING = '58px 24px 48px';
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

    // 兼容旧任务把整段提示词当标题的情况：超长的「T-001 · 角色 · 指令…」
    // 只展示任务编号与角色，完整原文留在悬浮提示里；普通短标题原样保留。
    function taskTitleLabel(raw) {
      var full = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
      if (!full) return '未命名任务';
      var match = full.match(/^(T-\d+)\s*·\s*([^·]{1,24}?)(?:\s*·|$)/);
      if (match && (full.length > 64 || /你是/.test(full))) return match[1] + ' · ' + match[2].trim();
      return full.length > 64 ? full.slice(0, 63) + '…' : full;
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

    // ------------------------------------------------------------ 页面模型（纯函数，供渲染与单测）
    // 任务阶段与 Agent 进程状态是两件事：例如「任务待验收 / Agent 空闲」、
    // 「任务执行失败 / Agent 已结束」，不能共用一个状态标签。
    var TASK_STATUS_LABEL = {
      todo: '待开始', in_progress: '进行中', blocked: '已阻塞',
      pending_acceptance: '待验收', done: '已完成', cancelled: '已取消', failed: '执行失败',
    };
    var TASK_STATUS_COLOR = {
      todo: C.dim, in_progress: C.accent, blocked: C.warn, pending_acceptance: C.warn,
      done: C.ok, cancelled: C.dim, failed: C.err,
    };
    var AGENT_STATUS_LABEL = {
      working: '工作中', blocked: '等待输入', done: '已完成', idle: '空闲',
      failed: '异常退出', unknown: '未知', missing: '未找到',
    };
    function taskStatusLabel(status) { return TASK_STATUS_LABEL[status] || STATUS_LABEL[status] || status || '未开始'; }
    function taskStatusColor(status) { return TASK_STATUS_COLOR[status] || STATUS_COLOR[status] || C.dim; }
    function agentStatusLabel(status) { return AGENT_STATUS_LABEL[status] || STATUS_LABEL[status] || status || '未知'; }
    function formatClock(ts) {
      if (!ts) return '';
      var d = new Date(ts), p = function (n) { return (n < 10 ? '0' : '') + n; };
      return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
    }
    function inboxSummaryText(inbox) {
      var b = inbox || {};
      var parts = [];
      if (b.pending) parts.push('待送达 ' + b.pending);
      if (b.delivering) parts.push('投递中 ' + b.delivering);
      if (b.delivered) parts.push('已送达未确认 ' + b.delivered);
      if (b.failed) parts.push('投递失败 ' + b.failed);
      if (b.acked) parts.push('已读确认 ' + b.acked);
      return parts.length ? parts.join(' · ') : '暂无消息投递';
    }
    function shellQuote(value) {
      var s = String(value == null ? '' : value);
      if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
      return "'" + s.replace(/'/g, "'\\''") + "'";
    }
    function acceptanceCommand(workstationId, taskId, revision) {
      var cmd = 'herdr-team task accept ' + shellQuote(workstationId) + ' ' + shellQuote(taskId) + ' --as lead';
      if (typeof revision === 'number' && isFinite(revision)) cmd += ' --revision ' + revision;
      return cmd;
    }

    /**
     * 行动条的唯一事实来源：只从本队已关联的 Agent、任务和门禁计算。
     * 独立分派/全局账本不混进来；不按时间猜测「卡住多久」，不生成不存在的阻塞。
     */
    function buildActionItems(data) {
      var d = data || {};
      var items = [];
      var boardsById = {};
      (d.boards || []).forEach(function (b) { if (b && b.id) boardsById[b.id] = b; });
      var agentsByPane = {};
      (d.agents || []).forEach(function (a) { if (a && a.pane_id) agentsByPane[a.pane_id] = a; });
      var tasksById = {};
      (d.tasks || []).forEach(function (t) { if (t && t.id) tasksById[t.id] = t; });
      var workstations = d.workstations || [];
      for (var wi = 0; wi < workstations.length; wi++) {
        var ws = workstations[wi];
        if (!ws || ws.closedAt) continue;
        var wsId = ws.id || '';
        var wsTitle = ws.title || wsId;
        var board = boardsById[wsId] || null;
        var boardTasks = board && Array.isArray(board.tasks) ? board.tasks : [];
        for (var bi = 0; bi < boardTasks.length; bi++) {
          var bt = boardTasks[bi];
          if (!bt || bt.status !== 'pending_acceptance') continue;
          var gate = bt.gate || {};
          var blockers = Array.isArray(gate.blockers) ? gate.blockers.filter(Boolean) : [];
          var ready = gate.level === 'ready' && gate.ready !== false && blockers.length === 0;
          var gateAt = bt.updatedAt || (board && board.updatedAt) || ws.updatedAt || 0;
          if (ready) {
            items.push({
              id: 'awaiting_acceptance:' + wsId + ':' + bt.id, kind: 'awaiting_acceptance', priority: 2,
              workstationId: wsId, workstationTitle: wsTitle, taskId: bt.id, title: bt.id + ' · ' + (bt.title || '未命名任务'),
              reason: '任务已提交，门禁就绪，等待验收。', owner: bt.owner || '', status: bt.status,
              gate: gate, blockers: [], updatedAt: gateAt,
            });
          } else {
            items.push({
              id: 'gate_blocked:' + wsId + ':' + bt.id, kind: 'gate_blocked', priority: 3,
              workstationId: wsId, workstationTitle: wsTitle, taskId: bt.id, title: bt.id + ' · ' + (bt.title || '未命名任务'),
              reason: blockers[0] || '门禁尚未就绪，暂时不能验收。', owner: bt.owner || '', status: bt.status,
              gate: gate, blockers: blockers, updatedAt: gateAt,
            });
          }
        }
        var panes = Array.isArray(ws.panes) ? ws.panes : [];
        for (var pi = 0; pi < panes.length; pi++) {
          var pane = panes[pi];
          if (!pane) continue;
          var role = pane.role || slotLabel(pane.slot);
          var roster = pane.paneId ? agentsByPane[pane.paneId] : null;
          var linked = pane.taskId ? (tasksById[pane.taskId] || null) : null;
          if (!linked) {
            for (var li = 0; li < (d.tasks || []).length; li++) {
              var cand = d.tasks[li];
              if (cand && cand.workstationId === wsId && cand.slot === pane.slot) { linked = cand; break; }
            }
          }
          var agentKind = (roster && roster.agent) || pane.kind || '';
          if (roster && roster.agent_status === 'blocked') {
            items.push({
              id: 'agent_blocked:' + wsId + ':' + (pane.paneId || pi), kind: 'agent_blocked', priority: 1,
              workstationId: wsId, workstationTitle: wsTitle, slot: pane.slot, role: role, agentKind: agentKind,
              paneId: pane.paneId || '', agentName: pane.agentName || (roster && roster.agent_name) || '',
              title: role + ' · ' + (agentKind || 'Agent') + ' 等待输入',
              reason: linked && linked.title ? '执行任务：' + linked.title : 'Agent 在终端中等待你的批准或输入。',
              taskId: (linked && linked.id) || '', updatedAt: (linked && linked.updatedAt) || ws.updatedAt || 0,
            });
          }
          var errors = [];
          if (pane.promptError) errors.push('首条任务发送失败：' + pane.promptError);
          else if (linked && linked.status === 'failed') errors.push(linked.error || '任务执行失败');
          if (errors.length) {
            items.push({
              id: 'execution_failed:' + wsId + ':' + (pane.paneId || pane.slot || pi), kind: 'execution_failed', priority: 4,
              workstationId: wsId, workstationTitle: wsTitle, slot: pane.slot, role: role, agentKind: agentKind,
              paneId: pane.paneId || '', taskId: (linked && linked.id) || pane.taskId || '',
              title: (linked && linked.title) || (role + ' · 任务执行失败'), reason: errors.join('；'),
              updatedAt: (linked && linked.updatedAt) || ws.updatedAt || 0,
            });
          }
        }
      }
      items.sort(function (a, b) {
        if (a.priority !== b.priority) return a.priority - b.priority;
        if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
        return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
      });
      return items;
    }

    function teamView(ws, data) {
      var d = data || {};
      var agentsByPane = {};
      (d.agents || []).forEach(function (a) { if (a && a.pane_id) agentsByPane[a.pane_id] = a; });
      var board = null;
      (d.boards || []).forEach(function (b) { if (b && b.id === ws.id) board = b; });
      var boardTasks = board && Array.isArray(board.tasks) ? board.tasks : [];
      var counts = { total: boardTasks.length, todo: 0, in_progress: 0, blocked: 0, pending_acceptance: 0, done: 0, cancelled: 0 };
      boardTasks.forEach(function (t) { if (t && Object.prototype.hasOwnProperty.call(counts, t.status)) counts[t.status]++; });
      var panes = (Array.isArray(ws.panes) ? ws.panes : []).map(function (pane) {
        var roster = pane.paneId ? agentsByPane[pane.paneId] : null;
        var linked = pane.taskId ? taskOf(d, pane.taskId) : null;
        if (!linked) {
          for (var i = 0; i < (d.tasks || []).length; i++) {
            var cand = d.tasks[i];
            if (cand && cand.workstationId === ws.id && cand.slot === pane.slot) { linked = cand; break; }
          }
        }
        var agentStatus = roster ? (roster.agent_status || 'unknown') : 'missing';
        return Object.assign({}, pane, {
          agentKindLabel: (roster && roster.agent) || pane.kind || '',
          agentStatus: agentStatus,
          agentStatusText: agentStatusLabel(agentStatus),
          agentStatusColor: STATUS_COLOR[agentStatus] || C.dim,
          taskStatus: linked ? linked.status : '',
          taskStatusText: linked ? taskStatusLabel(linked.status) : '暂无任务',
          taskStatusColor: linked ? taskStatusColor(linked.status) : C.dim,
          taskTitle: linked && linked.title ? linked.title : '',
          taskError: linked && linked.error ? linked.error : '',
          linkedTask: linked,
        });
      });
      var hasBlocked = panes.some(function (p) { return p.agentStatus === 'blocked'; });
      var hasWorking = panes.some(function (p) { return p.agentStatus === 'working' || p.agentStatus === 'dispatching'; });
      var hasFailed = panes.some(function (p) { return p.agentStatus === 'failed' || p.taskStatus === 'failed'; });
      var hasBoardWork = counts.total > 0;
      var allBoardDone = hasBoardWork && boardTasks.every(function (t) { return t && (t.status === 'done' || t.status === 'cancelled'); });
      var teamStatus;
      if (hasBlocked) teamStatus = { key: 'blocked', label: '等待输入', color: C.warn };
      else if (hasWorking) teamStatus = { key: 'working', label: '工作中', color: C.accent };
      else if (hasFailed) teamStatus = { key: 'failed', label: '有失败', color: C.err };
      else if (counts.pending_acceptance > 0) teamStatus = { key: 'awaiting_acceptance', label: '待验收', color: C.warn };
      else if (allBoardDone) teamStatus = { key: 'done', label: '任务已结束', color: C.ok };
      else if (counts.blocked > 0) teamStatus = { key: 'blocked_task', label: '任务受阻', color: C.warn };
      else teamStatus = { key: 'idle', label: '待命中', color: C.dim };
      var allDone = allBoardDone && !hasBlocked && !hasWorking && !hasFailed;
      var taskSummary = hasBoardWork
        ? '任务：' + counts.total + ' 项 · 进行中 ' + counts.in_progress + ' · 待验收 ' + counts.pending_acceptance + ' · 已完成 ' + counts.done
        : '任务：尚未登记';
      return { panes: panes, board: board, boardTaskCounts: counts, allBoardDone: allBoardDone, allDone: allDone, teamStatus: teamStatus, taskSummary: taskSummary };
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
      var small = !!props.small;
      var subtle = !!props.subtle;
      var bg = primary ? '#2563eb' : (danger ? 'rgba(255,123,114,.12)' : (subtle ? 'transparent' : C.panel2));
      var fg = primary ? '#ffffff' : (danger ? C.err : C.text);
      return h('button', {
        type: 'button', title: props.title, onClick: props.onClick, disabled: disabled,
        style: {
          background: bg, color: fg, border: '1px solid ' + (primary ? '#3b82f6' : C.border),
          borderRadius: 7, padding: small ? '4px 9px' : '6px 13px', fontSize: small ? 11.5 : 12,
          lineHeight: 1.45, fontWeight: primary ? 600 : 500, whiteSpace: 'nowrap',
          cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.48 : 1, fontFamily: 'inherit',
        },
      }, props.children);
    }
    function Badge(props) {
      var color = props.color || STATUS_COLOR[props.status] || C.dim;
      var label = props.label != null ? props.label : (STATUS_LABEL[props.status] || props.status);
      return h('span', {
        style: {
          display: 'inline-block', padding: '2px 8px', borderRadius: 999, fontSize: 11, lineHeight: 1.4,
          color: color, background: 'rgba(255,255,255,.055)', border: '1px solid ' + color,
          whiteSpace: 'nowrap', fontWeight: 500,
        },
      }, label);
    }
    function Section(props) {
      return h('div', { style: { marginBottom: props.last ? 0 : 20 } },
        h('div', { style: { fontSize: 13, fontWeight: 600, color: C.text, marginBottom: 9 } }, props.title),
        props.children);
    }

    // ------------------------------------------------------------ 主面板
    function HerdrPanel() {
      var visible = usePanelVisible();
      var _d = useState({ server: null, agents: [], tasks: [], workstations: [], boards: [], templates: [], recentProjects: [], error: null, loading: true });
      var data = _d[0]; var setData = _d[1];
      var _busy = useState(false); var busy = _busy[0]; var setBusy = _busy[1];
      var _msg = useState(null); var msg = _msg[0]; var setMsg = _msg[1];
      var _last = useState(null); var lastUpdated = _last[0]; var setLastUpdated = _last[1];
      // 分派表单
      var _f = useState({ prompt: '', kind: 'claude', title: '', cwd: '' });
      var form = _f[0]; var setForm = _f[1];
      // 团队工位表单（草稿持久化，刷新/重启不丢）
      var _draft = useState(readDraft);
      var draft = _draft[0]; var setDraft = _draft[1];
      var _sum = useState(null); var summary = _sum[0]; var setSummary = _sum[1];
      // 新建工位默认收起；展开后 3 秒轮询不改变这两个状态，输入不丢。
      var _open = useState(false); var createOpen = _open[0]; var setCreateOpen = _open[1];
      var _more = useState(false); var createMore = _more[0]; var setCreateMore = _more[1];
      // 证据按需读取（点击才 GET /board），不进入轮询；同一时间只展开一处，避免长列表。
      var _ev = useState(null); var evidence = _ev[0]; var setEvidence = _ev[1];
      // 终端输出按 target 缓存，anchor 决定显示在哪张卡下方；失败只影响该详情。
      var _out = useState({}); var outputs = _out[0]; var setOutputs = _out[1];
      var timerRef = useRef(null);
      var cwdRef = useRef(null);

      var refresh = useCallback(function () {
        return api('/state').then(function (s) {
          setData({
            server: s.server, agents: s.agents || [], tasks: s.tasks || [],
            workstations: s.workstations || [], boards: s.boards || [], templates: s.templates || [],
            recentProjects: s.recentProjects || [], error: null, loading: false,
          });
          setLastUpdated(Date.now());
        }).catch(function (e) {
          // 保留上一份成功数据；界面只标「可能已过期」，不把旧数据清空。
          setData(function (prev) { return Object.assign({}, prev, { error: e.message || '网络错误', loading: false }); });
        });
      }, []);

      useEffect(function () {
        if (!visible) return;
        refresh();
        timerRef.current = setInterval(refresh, 3000);
        return function () { if (timerRef.current) clearInterval(timerRef.current); };
      }, [visible, refresh]);
      useEffect(function () { saveDraft(draft); }, [draft]);
      useEffect(function () {
        if (createOpen && cwdRef.current) { try { cwdRef.current.focus(); } catch (e) {} }
      }, [createOpen]);

      var loadOutput = useCallback(function (target, anchor, force) {
        if (!target) return;
        setOutputs(function (prev) {
          var old = prev[target];
          if (old && old.anchor === anchor && old.loading && !force) return prev;
          var next = Object.assign({}, prev);
          next[target] = { anchor: anchor, loading: true, error: null, text: old && old.anchor === anchor ? (old.text || '') : '' };
          return next;
        });
        apiText('/output?target=' + encodeURIComponent(target) + '&lines=120').then(function (t) {
          setOutputs(function (prev) {
            var cur = prev[target];
            if (!cur || cur.anchor !== anchor) return prev;
            var next = Object.assign({}, prev);
            next[target] = Object.assign({}, cur, { loading: false, error: null, text: t || '(终端暂无输出)' });
            return next;
          });
        }).catch(function (e) {
          setOutputs(function (prev) {
            var cur = prev[target];
            if (!cur || cur.anchor !== anchor) return prev;
            var next = Object.assign({}, prev);
            next[target] = Object.assign({}, cur, { loading: false, error: e.message || '读取失败' });
            return next;
          });
        });
      }, []);
      var toggleOutput = function (target, anchor) {
        var cur = outputs[target];
        if (cur && cur.anchor === anchor && !cur.loading && !cur.error) {
          setOutputs(function (prev) {
            var next = Object.assign({}, prev); delete next[target]; return next;
          });
          return;
        }
        loadOutput(target, anchor, true);
      };
      var closeOutput = function (target) {
        setOutputs(function (prev) { var next = Object.assign({}, prev); delete next[target]; return next; });
      };

      var fetchEvidence = function (wsId, taskId, anchor) {
        var key = wsId + '|' + taskId;
        setEvidence({ key: key, anchor: anchor, workstationId: wsId, taskId: taskId, loading: true, error: null, board: null, conflicts: [], text: '', inbox: null });
        api('/board?workstationId=' + encodeURIComponent(wsId)).then(function (r) {
          setEvidence(function (prev) {
            if (!prev || prev.key !== key || prev.anchor !== anchor) return prev;
            return Object.assign({}, prev, { loading: false, error: null, board: r && r.board, conflicts: (r && r.conflicts) || [], text: (r && r.text) || '', inbox: (r && r.inbox) || null });
          });
        }).catch(function (e) {
          setEvidence(function (prev) {
            if (!prev || prev.key !== key || prev.anchor !== anchor) return prev;
            return Object.assign({}, prev, { loading: false, error: e.message || '读取证据失败' });
          });
        });
      };
      var openEvidence = function (wsId, taskId, anchor) {
        var key = wsId + '|' + taskId;
        if (evidence && evidence.key === key && evidence.anchor === anchor && evidence.board && !evidence.error) {
          setEvidence(null);
          return;
        }
        fetchEvidence(wsId, taskId, anchor);
      };

      var act = useCallback(function (fn, okMsg) {
        setBusy(true); setMsg(null);
        Promise.resolve().then(fn).then(function (r) {
          var m = typeof okMsg === 'function' ? okMsg(r) : { ok: true, text: okMsg || '完成' };
          setMsg(m || { ok: true, text: '完成' });
          return refresh();
        }).catch(function (e) {
          setMsg({ ok: false, text: e.message || '操作失败' });
        }).then(function () { setBusy(false); });
      }, [refresh]);

      var copyText = function (text, okText) {
        var fallback = function () {
          try {
            var ta = document.createElement('textarea');
            ta.value = text; ta.setAttribute('readonly', '');
            ta.style.position = 'fixed'; ta.style.left = '-9999px'; ta.style.top = '0';
            document.body.appendChild(ta); ta.select();
            var ok = document.execCommand('copy');
            document.body.removeChild(ta);
            if (ok) setMsg({ ok: true, text: okText });
            else setMsg({ ok: false, text: '复制失败，请手动选择文本复制' });
          } catch (e) { setMsg({ ok: false, text: '复制失败，请手动选择文本复制' }); }
        };
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () { setMsg({ ok: true, text: okText }); }, fallback);
            return;
          }
        } catch (e) { /* fallback below */ }
        fallback();
      };

      var server = data.server || {};
      var serverState = server.state || 'unknown';
      var running = serverState === 'running';
      var workstations = data.workstations || [];
      var boards = data.boards || [];
      var templates = data.templates || [];
      var recentProjects = data.recentProjects || [];
      var actions = buildActionItems(data);
      var initialLoading = data.loading && lastUpdated == null && !data.error;
      var stale = !!data.error && lastUpdated != null;
      var serverLabel = running ? '运行正常' : (serverState === 'denied' ? '权限被拒绝' : (serverState === 'missing' ? '未找到服务' : (serverState === 'stopped' ? '未运行' : (serverState === 'starting' ? '启动中' : '正在检测'))));
      var serverColor = running ? C.ok : (serverState === 'denied' || serverState === 'missing' ? C.err : C.warn);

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

      // ---------------- 团队工位操作（复用原表单与接口）
      var patchDraft = function (patch) { setDraft(function (d) { return Object.assign({}, d, patch); }); };
      var layoutId = LAYOUT_UI[draft.layoutPreset] ? draft.layoutPreset : 'row';
      var layoutSpec = LAYOUT_UI[layoutId];
      var isTemplateDraft = !!draft.template && draft.template !== 'custom';
      var selectedTemplate = null;
      for (var ti = 0; ti < templates.length; ti++) if (templates[ti].id === draft.template) selectedTemplate = templates[ti];
      var draftPanes = isTemplateDraft && selectedTemplate ? (selectedTemplate.panes || []) : layoutSpec.panes;
      if (!draftPanes || !draftPanes.length) draftPanes = layoutSpec.panes;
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
        if (!cwd) { setMsg({ ok: false, text: '请先填写工位项目目录' }); return; }
        var isTemplate = draft.template && draft.template !== 'custom';
        if (isTemplate) {
          var known = false;
          for (var i = 0; i < templates.length; i++) if (templates[i].id === draft.template) known = true;
          if (!known) { setMsg({ ok: false, text: '所选模板已不存在，请重新选择' }); return; }
        }
        var body = { cwd: cwd, focus: !!draft.focus, overrides: {} };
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
            + (prompt ? '，首条任务：' + prompt.trim().slice(0, 120) : '，不发任务');
        }).join('\n');
        var confirmText = '确认在 Herdr 新建团队工位？\n\n'
          + (isTemplate ? '模板：' + ((selectedTemplate && selectedTemplate.title) || draft.template) : '布局：' + layoutSpec.label) + '\n'
          + '目录：' + cwd + '\n' + paneLines + '\n\n将新建隔离工作区，只影响新工位。';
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
          setCreateMore(false);
          var text = '已开工位「' + r.title + '」' + (r.briefPath ? '，共同 brief 已生成' : '');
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
      var messagePane = function (ws, pane, initial) {
        var text = window.prompt('向 ' + slotLabel(pane.slot) + ' · ' + (pane.role || '成员') + ' 追加消息（会发到该栏当前 agent）：', initial || '');
        if (text == null || !text.trim()) return;
        if (!window.confirm('确认把这条消息发给 ' + slotLabel(pane.slot) + ' · ' + (pane.role || '成员') + '？\n\n' + text.slice(0, 300))) return;
        act(function () { return api('/workstation/message', { workstationId: ws.id, slot: pane.slot, text: text }); }, function (r) {
          if (!r || !r.sent) return { ok: false, text: '发送失败：' + ((r && r.reason) || '未知原因') };
          return { ok: true, text: '已发给 ' + slotLabel(pane.slot) + ' · ' + (pane.role || '成员') };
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
        if (!window.confirm('确认关闭工位「' + (ws.title || ws.id) + '」？\n\n会关闭它对应的隔离工作区；未完成任务标记为已取消，记录保留。')) return;
        act(function () { return api('/workstation/close', { workstationId: ws.id }); }, function (r) {
          if (!r || !r.closed) return { ok: false, text: '关闭工位失败：' + ((r && r.reason) || '未知原因') };
          setSummary(function (s) { return s && s.workstationId === ws.id ? null : s; });
          return { ok: true, text: '已关闭工位「' + (ws.title || ws.id) + '」' };
        });
      };
      var copySummary = function () { if (summary && summary.text) copyText(summary.text, '收口素材已复制'); };

      // ---------------- 渲染小件
      var inputStyle = {
        background: C.panel2, color: C.text, border: '1px solid ' + C.border, borderRadius: 7,
        padding: '7px 10px', fontSize: 12.5, fontFamily: 'inherit', width: '100%', boxSizing: 'border-box',
      };
      var subtleText = { fontSize: 12, color: C.dim };
      var monoText = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 11.5 };
      var evidenceBorder = { background: '#0f1724', border: '1px solid ' + C.border, borderRadius: 8, padding: 12, marginTop: 9 };
      var codeStyle = { ...monoText, background: '#0c111b', color: '#d8e6ff', border: '1px solid ' + C.border, borderRadius: 6, padding: '8px 10px', whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: 0, lineHeight: 1.55 };
      var pageStyle = { height: '100%', overflow: 'auto', background: C.bg, color: C.text, fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif' };
      var bannerBase = { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '10px 13px', borderRadius: 9, marginBottom: 14, fontSize: 12.5, lineHeight: 1.55 };

      var actionMeta = {
        agent_blocked: { label: '等待输入', color: C.warn, icon: '⏸' },
        awaiting_acceptance: { label: '待验收', color: C.ok, icon: '✓' },
        gate_blocked: { label: '门禁未就绪', color: C.err, icon: '!' },
        execution_failed: { label: '执行失败', color: C.err, icon: '×' },
      };

      var renderOutput = function (target, anchor) {
        var out = target ? outputs[target] : null;
        if (!out || out.anchor !== anchor) return null;
        return h('div', { style: evidenceBorder, 'data-herdr-output': target },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 } },
            h('span', { style: { fontSize: 12, fontWeight: 600 } }, '终端输出'),
            h('span', { style: Object.assign({}, monoText, { color: C.accent, wordBreak: 'break-all' }) }, target),
            out.loading ? h('span', { style: Object.assign({}, subtleText, { fontSize: 11 }) }, '读取中…') : null,
            h('span', { style: { flex: 1 } }),
            h(Btn, { small: true, onClick: function () { loadOutput(target, anchor, true); }, disabled: out.loading }, '重新读取'),
            h(Btn, { small: true, subtle: true, onClick: function () { closeOutput(target); } }, '收起'),
          ),
          out.error ? h('div', { style: { color: C.err, fontSize: 12, marginBottom: 7, wordBreak: 'break-word' } },
            '读取失败：' + out.error + (out.text ? '（下面是上次读取到的内容，可能已过期）' : '')) : null,
          out.text ? h('pre', { style: { background: '#0b1019', color: '#d5deec', border: '1px solid ' + C.border, borderRadius: 6, padding: 10, fontSize: 11.5, lineHeight: 1.55, maxHeight: 300, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0 } }, out.text)
            : (out.loading ? null : h('div', { style: Object.assign({}, subtleText, { fontSize: 11.5 }) }, '暂无输出')),
        );
      };

      var renderEvidence = function (wsId, taskId, anchor) {
        if (!evidence || evidence.workstationId !== wsId || evidence.taskId !== taskId || evidence.anchor !== anchor) return null;
        var head = function (title, extra) {
          return h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 12 } },
            h('span', { style: { fontSize: 12.5, fontWeight: 600 } }, title),
            extra || null,
            h('span', { style: { flex: 1 } }),
            evidence.loading ? h('span', { style: Object.assign({}, subtleText, { fontSize: 11 }) }, '读取中…') : null,
            h(Btn, { small: true, onClick: function () { fetchEvidence(wsId, taskId, anchor); }, disabled: evidence.loading }, '重新读取'),
            h(Btn, { small: true, subtle: true, onClick: function () { setEvidence(null); } }, '收起'),
          );
        };
        if (evidence.loading && !evidence.board) {
          return h('div', { style: evidenceBorder, 'data-herdr-evidence': taskId }, head('门禁与证据 · ' + taskId), h('div', { style: Object.assign({}, subtleText, { fontSize: 12 }) }, '正在读取这个任务的证据…'));
        }
        if (evidence.error && !evidence.board) {
          return h('div', { style: evidenceBorder, 'data-herdr-evidence': taskId }, head('门禁与证据 · ' + taskId),
            h('div', { style: { color: C.err, fontSize: 12 } }, '读取失败：' + evidence.error));
        }
        var board = evidence.board || {};
        var task = null;
        for (var bi = 0; bi < (board.tasks || []).length; bi++) if (board.tasks[bi] && board.tasks[bi].id === taskId) task = board.tasks[bi];
        if (!task) {
          return h('div', { style: evidenceBorder, 'data-herdr-evidence': taskId }, head('门禁与证据 · ' + taskId),
            h('div', { style: { color: C.warn, fontSize: 12 } }, '这个任务已不在当前团队板中，可能团队结构已更新。'));
        }
        var summaryBoard = null, summaryTask = null;
        for (var i = 0; i < boards.length; i++) if (boards[i] && boards[i].id === wsId) summaryBoard = boards[i];
        if (summaryBoard) for (var j = 0; j < (summaryBoard.tasks || []).length; j++) if (summaryBoard.tasks[j] && summaryBoard.tasks[j].id === taskId) summaryTask = summaryBoard.tasks[j];
        var gate = summaryTask && summaryTask.gate ? summaryTask.gate : null;
        var evs = (board.evidence || []).filter(function (e) { return e && e.taskId === taskId; });
        var lines = [];
        if (evidence.loading) lines.push(h('div', { key: 'loading', style: Object.assign({}, subtleText, { fontSize: 11.5, marginBottom: 8 }) }, '正在重新读取，以下为上次内容…'));
        if (evidence.error) lines.push(h('div', { key: 'error', style: { color: C.err, fontSize: 12, marginBottom: 8 } }, '重新读取失败：' + evidence.error + '（以下为上次内容）'));
        if (gate) {
          lines.push(h('div', { key: 'gate', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 7 } },
            h(Badge, { label: gateText(summaryTask) || taskStatusLabel(task.status), color: gateColor(gate) }),
            gate.checks && gate.checks.total
              ? h('span', { style: Object.assign({}, subtleText, { fontSize: 11.5 }) }, '验证 ' + gate.checks.pass + ' 通过 / ' + gate.checks.fail + ' 失败 / ' + gate.checks.unknown + ' 未确认')
              : h('span', { style: Object.assign({}, subtleText, { fontSize: 11.5 }) }, '尚未记录验证命令'),
          ));
          (gate.blockers || []).forEach(function (b, idx) { lines.push(h('div', { key: 'blocker' + idx, style: { color: C.err, fontSize: 12, lineHeight: 1.6, marginBottom: 2 } }, '未满足：' + b)); });
          (gate.warnings || []).forEach(function (w, idx) { lines.push(h('div', { key: 'warn' + idx, style: { color: C.warn, fontSize: 12, lineHeight: 1.6, marginBottom: 2 } }, '提醒：' + w)); });
        }
        if (task.blockReason && task.status === 'blocked') lines.push(h('div', { key: 'blockReason', style: { color: C.warn, fontSize: 12, marginBottom: 4 } }, '任务受阻原因：' + task.blockReason));
        if ((task.acceptance || []).length) {
          lines.push(h('div', { key: 'accTitle', style: { fontSize: 12, fontWeight: 600, marginTop: 9, marginBottom: 4 } }, '验收标准'));
          task.acceptance.forEach(function (a, idx) { lines.push(h('div', { key: 'acc' + idx, style: { fontSize: 12, color: C.text, lineHeight: 1.65 } }, '• ' + a)); });
        }
        lines.push(h('div', { key: 'evTitle', style: { fontSize: 12, fontWeight: 600, marginTop: 10, marginBottom: 5 } }, '已提交证据（' + evs.length + '）'));
        if (!evs.length) {
          lines.push(h('div', { key: 'noev', style: { fontSize: 12, color: C.warn, lineHeight: 1.6 } }, '还没有提交证据。让任务负责人补充改动文件、提交记录和验证结果后再验收。'));
        }
        evs.forEach(function (e) {
          var block = [];
          if ((e.files || []).length) block.push(h('div', { key: 'files', style: { fontSize: 12, lineHeight: 1.65, wordBreak: 'break-all' } }, h('span', { style: { color: C.dim } }, '改动文件：'), (e.files || []).join('、')));
          if ((e.commits || []).length) block.push(h('div', { key: 'commits', style: { fontSize: 12, lineHeight: 1.65, wordBreak: 'break-all' } }, h('span', { style: { color: C.dim } }, '提交记录：'), (e.commits || []).join('、')));
          (e.checks || []).forEach(function (c, ci) {
            var cc = c.status === 'pass' ? C.ok : (c.status === 'fail' ? C.err : C.warn);
            var st = c.status === 'pass' ? '通过' : (c.status === 'fail' ? '失败' : '未确认');
            block.push(h('div', { key: 'check' + ci, style: { fontSize: 12, lineHeight: 1.65, wordBreak: 'break-word' } },
              h('span', { style: { color: cc, fontWeight: 600 } }, st + ' · '), h('span', { style: monoText }, c.command || ''), c.result ? h('span', { style: { color: C.dim } }, ' → ' + c.result) : null));
          });
          if ((e.unverified || []).length) block.push(h('div', { key: 'unverified', style: { fontSize: 12, color: C.warn, lineHeight: 1.65 } }, '尚未验证：' + (e.unverified || []).join('；')));
          if (e.note) block.push(h('div', { key: 'note', style: { fontSize: 12, color: C.dim, lineHeight: 1.65, wordBreak: 'break-word' } }, '备注：' + e.note));
          lines.push(h('div', { key: 'ev' + e.id, style: { background: C.panel2, border: '1px solid ' + C.border, borderRadius: 7, padding: 9, marginTop: 6 } },
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 11, color: C.dim, marginBottom: 4 } },
              h('span', { style: Object.assign({}, monoText, { color: C.accent }) }, e.id),
              e.recordedBy ? h('span', null, '记录人 ' + e.recordedBy) : null,
              e.recordedAt ? h('span', null, new Date(e.recordedAt).toLocaleString('zh-CN', { hour12: false })) : null,
              e.contractVersion ? h('span', null, '契约 v' + e.contractVersion) : null,
            ), block.length ? block : h('div', { style: Object.assign({}, subtleText, { fontSize: 11.5 }) }, '（证据无可显示明细）')));
        });
        return h('div', { style: evidenceBorder, 'data-herdr-evidence': taskId },
          head('门禁与证据 · ' + task.id + ' ' + (task.title || ''),
            h('span', { style: Object.assign({}, subtleText, { fontSize: 11.5 }) }, '团队板 r' + (board.revision == null ? '—' : board.revision))),
          lines);
      };

      // ---------------- 顶栏与提示
      var header = h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 18 } },
        h('div', { style: { fontSize: 20, fontWeight: 650, letterSpacing: 0.2 } }, 'Herdr 协作'),
        h(Badge, { label: '服务 · ' + serverLabel, color: serverColor }),
        h('span', { style: { flex: 1 } }),
        h('span', { style: { fontSize: 11.5, color: C.dim }, title: lastUpdated ? new Date(lastUpdated).toLocaleString('zh-CN', { hour12: false }) : '' },
          lastUpdated ? '状态更新于 ' + formatClock(lastUpdated) : (initialLoading ? '正在读取状态…' : '尚未读取到状态')),
        h(Btn, { small: true, onClick: function () { refresh(); }, disabled: operatingBusy() }, '刷新'),
      );
      function operatingBusy() { return busy; }

      var topNotes = [];
      if (data.error && lastUpdated == null) {
        topNotes.push(h('div', { key: 'loaderr', style: Object.assign({}, bannerBase, { background: 'rgba(255,123,114,.10)', border: '1px solid rgba(255,123,114,.5)', color: C.err }) },
          h('span', { style: { flex: '1 1 260px' } }, '无法读取协作状态：' + data.error + '。请确认插件服务仍在运行后重试。'),
          h(Btn, { small: true, onClick: function () { refresh(); } }, '重试')));
      } else if (stale) {
        topNotes.push(h('div', { key: 'stale', style: Object.assign({}, bannerBase, { background: 'rgba(227,179,65,.09)', border: '1px solid rgba(227,179,65,.48)', color: C.warn }) },
          h('span', { style: { flex: '1 1 260px' } }, '刷新失败：' + data.error + '。当前显示的是 ' + formatClock(lastUpdated) + ' 的数据，可能已过期。'),
          h(Btn, { small: true, onClick: function () { refresh(); } }, '重新刷新')));
      } else if (lastUpdated != null && !running) {
        var reason = serverState === 'denied'
          ? 'Herdr 命名管道被当前会话权限拒绝，暂时不能读取或操作 Agent。请将本会话权限设为 danger-full-access 后重试。'
          : (serverState === 'missing' ? '未找到 Herdr 服务。请确认 Herdr 已安装并可在终端运行，然后重试。'
            : (serverState === 'stopped' ? 'Herdr 服务当前未运行。启动服务后才能分派新任务和查看实时输出。' : '正在确认 Herdr 服务状态；如长时间没有恢复，可重新检测或启动服务。'));
        topNotes.push(h('div', { key: 'server', style: Object.assign({}, bannerBase, { background: 'rgba(227,179,65,.09)', border: '1px solid rgba(227,179,65,.48)', color: C.warn }) },
          h('span', { style: { flex: '1 1 260px' } }, reason),
          h(Btn, { small: true, onClick: function () { act(function () { return api('/server/probe', {}); }, '已重新检测'); }, disabled: busy }, '重新检测'),
          serverState !== 'denied' ? h(Btn, { small: true, primary: true, onClick: function () { act(function () { return api('/server/start', {}); }, '已启动'); }, disabled: busy || serverState === 'starting' }, '启动 Herdr') : null));
      }
      if (msg) {
        topNotes.push(h('div', { key: 'msg', style: Object.assign({}, bannerBase, { background: msg.ok ? 'rgba(86,211,100,.10)' : 'rgba(255,123,114,.10)', border: '1px solid ' + (msg.ok ? 'rgba(86,211,100,.48)' : 'rgba(255,123,114,.55)'), color: msg.ok ? C.ok : C.err }) }, msg.text));
      }

      // ---------------- 1. 待我处理
      var actionsSection = h('section', { 'data-herdr-section': 'actions', style: { marginBottom: 24 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 } },
          h('h2', { style: { fontSize: 14, fontWeight: 650, margin: 0 } }, '待我处理'),
          actions.length ? h(Badge, { label: actions.length + ' 项', color: C.warn }) : null,
          h('span', { style: { flex: 1 } }),
          actions.length === 0 ? h('span', { style: Object.assign({}, subtleText, { fontSize: 11.5 }) }, '仅汇总当前工位里真实需要你动作的事项') : null,
        ),
        actions.length === 0
          ? h('div', { style: { background: C.panel, border: '1px solid ' + C.border, borderRadius: 10, padding: '13px 15px', fontSize: 12.5, color: C.dim } }, '暂无待处理事项。')
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } }, actions.map(function (item) {
              var meta = actionMeta[item.kind] || { label: item.kind, color: C.dim, icon: '·' };
              var anchor = 'action:' + item.id;
              var ws = null;
              for (var wi = 0; wi < workstations.length; wi++) if (workstations[wi].id === item.workstationId) ws = workstations[wi];
              var btns = [];
              var evAnchor = anchor;
              if (item.kind === 'agent_blocked') {
                btns.push(h(Btn, { key: 'out', small: true, onClick: function () { toggleOutput(item.paneId, anchor); }, disabled: !item.paneId }, '查看输出'));
                btns.push(h(Btn, { key: 'approve', small: true, primary: true, onClick: function () { doRespond(item.paneId, { keys: ['Enter'] }, '回车（批准/继续）'); }, disabled: busy || !running || !item.paneId }, '批准回车'));
              } else if (item.kind === 'awaiting_acceptance') {
                btns.push(h(Btn, { key: 'ev', small: true, onClick: function () { openEvidence(item.workstationId, item.taskId, evAnchor); } }, evidence && evidence.anchor === evAnchor && evidence.board ? '收起证据' : '查看证据'));
                btns.push(h(Btn, { key: 'copy', small: true, primary: true, onClick: function () { copyText(acceptanceCommand(item.workstationId, item.taskId, evidenceBoardRevision(boards, item.workstationId)), '验收命令已复制。到终端或以 Lead 身份执行即可；页面不会代你验收。'); } }, '复制验收命令'));
              } else if (item.kind === 'gate_blocked') {
                btns.push(h(Btn, { key: 'ev', small: true, onClick: function () { openEvidence(item.workstationId, item.taskId, evAnchor); } }, evidence && evidence.anchor === evAnchor && evidence.board ? '收起证据' : '查看证据'));
                var ownerPane = null;
                if (ws) for (var pi = 0; pi < (ws.panes || []).length; pi++) if (ws.panes[pi].slot === item.owner) ownerPane = ws.panes[pi];
                btns.push(h(Btn, { key: 'notify', small: true, title: ownerPane ? '给任务负责人发追加消息' : '尚未找到任务负责人所在栏', onClick: function () { if (ownerPane) messagePane(ws, ownerPane, '请为任务 ' + item.taskId + '「' + taskTitleLabel(item.title).replace(/^T-\d+\s*·\s*/, '') + '」补充可验证的证据：' + (item.blockers[0] || '请先补齐证据。')); }, disabled: busy || !running || !ownerPane }, '通知补证'));
                btns.push(h(Btn, { key: 'copycmd', small: true, subtle: true, title: '门禁未满足时验收会被拒绝；仅在确认已处理后由 Lead 执行', onClick: function () { copyText(acceptanceCommand(item.workstationId, item.taskId, evidenceBoardRevision(boards, item.workstationId)), '验收命令已复制。门禁未满足时执行会被拒绝；如需豁免请让 Lead 使用 --override-reason 留痕。'); } }, '复制验收命令'));
              } else if (item.kind === 'execution_failed') {
                btns.push(h(Btn, { key: 'out', small: true, onClick: function () { toggleOutput(item.paneId, anchor); }, disabled: !item.paneId }, '查看输出'));
              }
              return h('div', { key: item.id, 'data-herdr-action': item.kind, style: { background: C.panel, border: '1px solid ' + C.border, borderLeft: '3px solid ' + meta.color, borderRadius: 10, padding: '12px 14px' } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 } },
                  h(Badge, { label: meta.label, color: meta.color }),
                  h('span', { style: { fontSize: 12, color: C.dim } }, item.workstationTitle),
                  item.slot ? h('span', { style: { fontSize: 12, color: C.dim } }, '· ' + (item.role || slotLabel(item.slot))) : null,
                ),
                h('div', { style: { fontSize: 13.5, fontWeight: 600, lineHeight: 1.55, wordBreak: 'break-word', overflowWrap: 'anywhere' }, title: item.title || '' }, taskTitleLabel(item.title)),
                h('div', { style: { fontSize: 12.5, color: item.kind === 'gate_blocked' || item.kind === 'execution_failed' ? '#ffb4ae' : C.dim, lineHeight: 1.65, marginTop: 3, wordBreak: 'break-word' } }, item.reason),
                item.kind === 'gate_blocked' && item.blockers && item.blockers.length > 1
                  ? h('div', { style: { fontSize: 12, color: C.dim, lineHeight: 1.65, marginTop: 2 } }, '另有 ' + (item.blockers.length - 1) + ' 项未满足，展开证据查看全部。') : null,
                item.kind === 'awaiting_acceptance'
                  ? h('div', { style: { marginTop: 9 } },
                      h('div', { style: Object.assign({}, subtleText, { fontSize: 11.5, marginBottom: 4 }) }, '确认证据后，由 Lead 执行验收：'),
                      h('code', { style: Object.assign({}, codeStyle, { display: 'block', fontSize: 11.5, background: '#0c111b' }) }, acceptanceCommand(item.workstationId, item.taskId, evidenceBoardRevision(boards, item.workstationId))))
                  : null,
                item.kind === 'awaiting_acceptance'
                  ? h('div', { style: Object.assign({}, subtleText, { fontSize: 11.5, marginTop: 6, lineHeight: 1.6 }) }, '验收会改动团队板记录，页面不提供一键通过；命令在验收时由后端重新校验门禁与版本。')
                  : null,
                btns.length ? h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 } }, btns) : null,
                (item.kind === 'awaiting_acceptance' || item.kind === 'gate_blocked') ? renderEvidence(item.workstationId, item.taskId, evAnchor) : null,
                (item.kind === 'agent_blocked' || item.kind === 'execution_failed') ? renderOutput(item.paneId, evAnchor) : null,
              );
            })),
      );
      function evidenceBoardRevision(list, wsId) {
        for (var i = 0; i < list.length; i++) if (list[i].id === wsId) return list[i].revision;
        return undefined;
      }

      // ---------------- 2. 工位（新建默认收起；卡片双列自适应）
      var createForm = !createOpen ? null : h('div', { style: { background: C.panel, border: '1px solid ' + C.border, borderRadius: 11, padding: 16, marginBottom: 14 } },
        h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 10 } }, '新建工位'),
        h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 9 } },
          h('input', { value: draft.title, placeholder: '工位标题（可选）', 'aria-label': '工位标题', onChange: function (e) { patchDraft({ title: e.target.value }); }, style: Object.assign({}, inputStyle, { flex: '1 1 190px', width: 'auto' }) }),
          h('input', { ref: cwdRef, value: draft.cwd, placeholder: '项目目录（必填，如 D:\\repo）', 'aria-label': '项目目录', onChange: function (e) { patchDraft({ cwd: e.target.value }); }, style: Object.assign({}, inputStyle, { flex: '2 1 320px', width: 'auto' }) }),
        ),
        recentProjects.length ? h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 } },
          h('span', { style: Object.assign({}, subtleText, { fontSize: 11.5 }) }, '最近项目：'),
          recentProjects.map(function (p, i) {
            return h('button', {
              key: i, type: 'button', title: p.cwd, onClick: function () { useRecent(p); },
              style: { background: C.panel2, color: C.accent, border: '1px solid ' + C.border, borderRadius: 999, padding: '3px 10px', fontSize: 11.5, cursor: 'pointer', fontFamily: 'inherit', maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, (p.title || p.cwd.split(/[\\/]/).pop() || p.cwd));
          }),
        ) : null,
        createMore ? h('div', { style: { borderTop: '1px solid ' + C.border, paddingTop: 12, marginTop: 2, marginBottom: 11 } },
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 9 } },
            h('span', { style: { fontSize: 12, color: C.dim } }, '配置'),
            h('select', { value: draft.template, 'aria-label': '工位配置', onChange: function (e) { applyTemplate(e.target.value); }, style: Object.assign({}, inputStyle, { width: 220 }) },
              h('option', { value: 'custom' }, '自定义布局'),
              templates.map(function (t) { return h('option', { key: t.id, value: t.id }, (t.title || t.id) + (t.builtin ? '' : '（自定义）')); }),
            ),
            draft.template === 'custom' ? h('select', { value: layoutId, 'aria-label': '栏位布局', onChange: function (e) { patchDraft({ layoutPreset: e.target.value }); }, style: Object.assign({}, inputStyle, { width: 200 }) },
              Object.keys(LAYOUT_UI).map(function (id) { return h('option', { key: id, value: id }, LAYOUT_UI[id].label); })) : null,
            h('span', { style: { fontSize: 11.5, color: C.dim } }, '模板会带出默认角色和引擎，仍可在下面逐栏调整'),
          ),
          draft.template === 'custom' && layoutSpec.note ? h('div', { style: { fontSize: 11.5, color: C.dim, lineHeight: 1.6, marginBottom: 9 } }, layoutSpec.note) : null,
          h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 10 } },
            paneDefs.map(function (pane) {
              var kinds = KIND_OPTIONS.indexOf(pane.kind) === -1 ? [pane.kind].concat(KIND_OPTIONS) : KIND_OPTIONS;
              return h('div', { key: pane.key, style: { flex: '1 1 250px', minWidth: 230, background: C.panel2, border: '1px solid ' + C.border, borderRadius: 8, padding: 11 } },
                h('div', { style: { fontSize: 12, color: C.text, fontWeight: 600, marginBottom: 7 } }, pane.label),
                h('div', { style: { display: 'flex', gap: 6, marginBottom: 6 } },
                  h('input', { value: pane.role, placeholder: '角色（如 前端）', 'aria-label': pane.label + '角色', onChange: function (e) { patchSlot(pane, 'role', e.target.value); }, style: Object.assign({}, inputStyle, { flex: 1, width: 'auto' }) }),
                  h('select', { value: pane.kind, 'aria-label': pane.label + '引擎', onChange: function (e) { patchSlot(pane, 'kind', e.target.value); }, style: Object.assign({}, inputStyle, { width: 96 }) },
                    kinds.map(function (k) { return h('option', { key: k, value: k }, k); }),
                  ),
                ),
                h('input', { value: pane.cwd, placeholder: '单独工作目录（可选，默认用项目目录）', 'aria-label': pane.label + '工作目录', onChange: function (e) { patchSlot(pane, 'cwd', e.target.value); }, style: Object.assign({}, inputStyle, { marginBottom: 6 }) }),
                h('textarea', { value: pane.prompt, placeholder: '首条任务 prompt（留空只开环境不发任务）', 'aria-label': pane.label + '首条任务', rows: 2, onChange: function (e) { patchSlot(pane, 'prompt', e.target.value); }, style: Object.assign({}, inputStyle, { resize: 'vertical' }) }),
              );
            }),
          ),
          h('textarea', { value: draft.objective, placeholder: '共同目标（可选）：写进共同 brief，让各栏围绕同一目标协作', 'aria-label': '共同目标', rows: 2, onChange: function (e) { patchDraft({ objective: e.target.value }); }, style: Object.assign({}, inputStyle, { resize: 'vertical', marginBottom: 6 }) }),
          h('details', { style: { fontSize: 11.5, color: C.dim, marginBottom: 8 } },
            h('summary', { style: { cursor: 'pointer', marginBottom: 6 } }, '自定义共同 brief（可选，留空自动生成）'),
            h('textarea', { value: draft.brief, placeholder: '粘贴自定义 brief Markdown；留空则按标题、目标与各栏角色自动生成', rows: 3, onChange: function (e) { patchDraft({ brief: e.target.value }); }, style: Object.assign({}, inputStyle, { resize: 'vertical' }) }),
          ),
          h('label', { style: { fontSize: 12, color: C.dim, display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
            h('input', { type: 'checkbox', checked: !!draft.focus, onChange: function (e) { patchDraft({ focus: e.target.checked }); } }),
            '创建后在 Herdr 内切到新工位'),
        ) : null,
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h(Btn, { primary: true, onClick: doCreateStation, disabled: busy }, busy ? '正在创建…' : '开工位'),
          h(Btn, { subtle: true, onClick: function () { setCreateMore(function (v) { return !v; }); } }, createMore ? '收起更多选项' : '更多选项：模板、布局与各栏任务'),
          h('span', { style: { flex: 1 } }),
          createMore ? h(Btn, { small: true, subtle: true, onClick: function () { if (window.confirm('恢复工位表单默认值？（只清表单，不影响已创建工位）')) patchDraft(Object.assign({}, DRAFT_DEFAULTS, { slotDrafts: {} })); }, disabled: busy }, '重置表单') : null,
          h(Btn, { small: true, subtle: true, onClick: function () { setCreateOpen(false); } }, '收起'),
        ),
        h('div', { style: { fontSize: 11.5, color: C.dim, lineHeight: 1.65, marginTop: 9 } }, '开工位会新建隔离工作区、写共同 brief，并发送填写了首条任务的栏位；未填任务的栏位只开环境。草稿自动保存在本机，刷新或轮询不会收起表单。'),
      );

      var summaryView = !summary ? null : h('div', { style: { background: '#101a2a', border: '1px solid ' + C.accent, borderRadius: 11, padding: 13, marginBottom: 14 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 } },
          h('span', { style: { fontSize: 12.5, fontWeight: 600 } }, '收口素材 · ' + summary.title),
          h('span', { style: Object.assign({}, subtleText, { fontSize: 11.5 }) }, '只读素材，不关闭工位；可复制后由 DSH 整理成最终收口'),
          h('span', { style: { flex: 1 } }),
          h(Btn, { small: true, onClick: copySummary, disabled: busy }, '复制素材'),
          h(Btn, { small: true, subtle: true, onClick: function () { setSummary(null); } }, '收起'),
        ),
        summary.listError ? h('div', { style: { fontSize: 11.5, color: C.warn, marginBottom: 6 } }, '实时名册读取失败，状态或输出可能不完整：' + summary.listError) : null,
        h('pre', { style: { background: '#0b1019', color: '#d5deec', border: '1px solid ' + C.border, borderRadius: 7, padding: 11, fontSize: 11.5, lineHeight: 1.6, maxHeight: 300, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0 } }, summary.text || '(空)'),
      );

      var stationCard = function (ws) {
        var view = teamView(ws, data);
        return h('article', { key: ws.id, 'data-herdr-station': ws.id, style: { background: C.panel, border: '1px solid ' + C.border, borderRadius: 12, padding: 15, minWidth: 0 } },
          h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 9, flexWrap: 'wrap', marginBottom: 8 } },
            h('div', { style: { minWidth: 0, flex: '1 1 200px' } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                h('span', { style: { fontSize: 16, fontWeight: 650, lineHeight: 1.4 } }, ws.title || ws.id),
                h('span', { style: Object.assign({}, monoText, { color: C.accent }) }, ws.id),
              ),
              h('div', { style: Object.assign({}, subtleText, { fontSize: 11.5, marginTop: 3, wordBreak: 'break-all' }) }, '隔离工作区 ' + (ws.workspaceId || '—')),
            ),
            h(Badge, { label: view.teamStatus.label, color: view.teamStatus.color }),
          ),
          h('div', { style: { fontSize: 12, color: C.dim, lineHeight: 1.6, marginBottom: 10, wordBreak: 'break-all' }, title: ws.cwd || '' }, '项目目录：' + (ws.cwd || '（未知）')),
          h('div', { style: { fontSize: 12, color: C.text, marginBottom: 10, lineHeight: 1.55 } }, view.taskSummary),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            view.panes.map(function (pane) {
              var anchor = 'pane:' + ws.id + ':' + pane.slot;
              var openOut = outputs[pane.paneId] && outputs[pane.paneId].anchor === anchor;
              return h('div', { key: pane.slot || pane.paneId, style: { background: C.panel2, borderRadius: 8, padding: '10px 11px', border: '1px solid ' + C.border } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                  h('span', { style: { fontSize: 12.5, fontWeight: 600, color: C.text } }, pane.role || slotLabel(pane.slot)),
                  h('span', { style: Object.assign({}, monoText, { color: C.dim }) }, pane.agentKindLabel || pane.kind || ''),
                  h('span', { style: { flex: 1 } }),
                  h('span', { style: { fontSize: 11, color: C.dim } }, 'Agent'),
                  h(Badge, { label: pane.agentStatusText, color: pane.agentStatusColor }),
                  h('span', { style: { fontSize: 11, color: C.dim } }, '任务'),
                  h(Badge, { label: pane.taskStatusText, color: pane.taskStatusColor }),
                ),
                pane.taskTitle ? h('div', { style: { fontSize: 12, color: C.dim, marginTop: 6, lineHeight: 1.55, wordBreak: 'break-word' } }, '当前任务：' + pane.taskTitle) : null,
                pane.promptError ? h('div', { style: { fontSize: 12, color: C.err, marginTop: 5, lineHeight: 1.55, wordBreak: 'break-word' } }, '首条任务发送失败：' + pane.promptError) : null,
                pane.taskError ? h('div', { style: { fontSize: 12, color: C.err, marginTop: 5, lineHeight: 1.55, wordBreak: 'break-word' } }, '执行错误：' + pane.taskError) : null,
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', marginTop: 8 } },
                  pane.paneId ? h(Btn, { small: true, onClick: function () { toggleOutput(pane.paneId, anchor); }, disabled: busy && !openOut }, openOut ? '收起输出' : '查看输出') : null,
                  h(Btn, { small: true, onClick: function () { focusPane(pane.paneId); }, disabled: busy || !pane.paneId }, '定位'),
                  h(Btn, { small: true, onClick: function () { messagePane(ws, pane); }, disabled: busy || !pane.paneId || !running }, '追加消息'),
                ),
                pane.paneId ? renderOutput(pane.paneId, anchor) : null,
              );
            }),
          ),
          (view.board && (view.board.tasks || []).length) ? h('div', { style: { marginTop: 13 } },
            h('div', { style: { fontSize: 12, fontWeight: 600, color: C.dim, marginBottom: 5 } }, '团队任务'),
            view.board.tasks.map(function (bt) {
              var g = bt.gate || null;
              var evAnchor = 'board:' + ws.id + ':' + bt.id;
              var evOpen = evidence && evidence.anchor === evAnchor && evidence.board;
              return h('div', { key: bt.id, style: { padding: '8px 0', borderTop: '1px solid ' + C.border } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' } },
                  h('span', { style: Object.assign({}, monoText, { color: C.dim }) }, bt.id),
                  h('span', { style: { fontSize: 12.5, color: C.text, flex: '1 1 140px', minWidth: 0, wordBreak: 'break-word' } }, bt.title || '未命名任务'),
                  h(Badge, { label: taskStatusLabel(bt.status), color: taskStatusColor(bt.status) }),
                ),
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', marginTop: 5 } },
                  h('span', { style: { fontSize: 11.5, color: C.dim } }, '负责栏位 ' + (bt.owner ? slotLabel(bt.owner) : '未指派')),
                  g ? h('span', { style: { fontSize: 11.5, color: gateColor(g) } }, '· ' + (gateText(bt) || '门禁')) : null,
                  h('span', { style: { flex: 1 } }),
                  g ? h(Btn, { small: true, subtle: true, onClick: function () { openEvidence(ws.id, bt.id, evAnchor); } }, evOpen ? '收起证据' : (bt.status === 'pending_acceptance' ? '查看证据' : '门禁与证据')) : null,
                ),
                g && bt.status === 'pending_acceptance' && g.blockers && g.blockers.length
                  ? h('div', { style: { fontSize: 11.5, color: C.err, lineHeight: 1.6, marginTop: 4, wordBreak: 'break-word' } }, '未满足：' + g.blockers[0] + (g.blockers.length > 1 ? '（另有 ' + (g.blockers.length - 1) + ' 项）' : '')) : null,
                renderEvidence(ws.id, bt.id, evAnchor),
              );
            }),
          ) : null,
          (view.board && view.board.conflicts || []).length ? h('div', { style: { fontSize: 11.5, color: C.err, marginTop: 8, lineHeight: 1.6 } }, '写入范围有重叠：' + view.board.conflicts.map(function (f) { return f.tasks.join(' ↔ ') + '（' + f.paths.join(' ↔ ') + '）'; }).join('；')) : null,
          view.allDone ? h('div', { style: { marginTop: 11, background: 'rgba(86,211,100,.08)', border: '1px solid rgba(86,211,100,.35)', borderRadius: 8, padding: '9px 11px', fontSize: 12, color: '#9be7a8', lineHeight: 1.65 } },
            '本轮任务已结束，没有运行中或等待输入的 Agent。可以先生成收口素材并复制汇总，确认不再需要后再关闭工位。') : null,
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginTop: 12 } },
            h(Btn, { small: true, onClick: function () { broadcastWs(ws); }, disabled: busy || !running }, '广播全员'),
            h(Btn, { small: true, onClick: function () { summarizeWs(ws); }, disabled: busy }, '汇总收口'),
            h('span', { style: { flex: 1 } }),
            h('details', { style: { position: 'relative' } },
              h('summary', { style: { cursor: 'pointer', fontSize: 11.5, color: C.dim, userSelect: 'none' } }, '更多操作'),
              h('div', { style: { marginTop: 7 } },
                h(Btn, { small: true, danger: true, onClick: function () { closeWs(ws); }, disabled: busy }, '关闭工位'),
              ),
            ),
          ),
        );
      };

      var stationsSection = h('section', { 'data-herdr-section': 'workstations', style: { marginBottom: 24 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
          h('h2', { style: { fontSize: 14, fontWeight: 650, margin: 0 } }, '工位'),
          workstations.length ? h(Badge, { label: workstations.length + ' 个进行中', color: C.dim }) : null,
          h('span', { style: { flex: 1 } }),
          !createOpen ? h(Btn, { small: true, primary: true, onClick: function () { setCreateOpen(true); }, disabled: busy || initialLoading }, '＋ 新建工位') : null,
        ),
        createForm,
        summaryView,
        workstations.length === 0
          ? h('div', { style: { background: C.panel, border: '1px dashed ' + C.border, borderRadius: 12, padding: '26px 18px', textAlign: 'center' } },
              h('div', { style: { fontSize: 14, fontWeight: 600, marginBottom: 6 } }, '还没有进行中的工位'),
              h('div', { style: Object.assign({}, subtleText, { lineHeight: 1.7, marginBottom: 12 }) }, '新建一个隔离工位，选好项目目录即可开始；模板、布局和各栏首条任务都在「更多选项」里。'),
              !createOpen ? h(Btn, { primary: true, onClick: function () { setCreateOpen(true); }, disabled: busy }, '新建第一个工位') : null)
          : h('div', { 'data-herdr-stations-grid': '1', style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 430px), 1fr))', gap: 14, alignItems: 'start' } }, workstations.map(stationCard)),
      );

      // ---------------- 3. 高级信息（保留原有全部能力，默认折叠）
      var advancedSection = h('section', { 'data-herdr-section': 'advanced' },
        h('details', { style: { background: C.panel, border: '1px solid ' + C.border, borderRadius: 11, padding: '12px 15px' } },
          h('summary', { style: { cursor: 'pointer', fontSize: 13, fontWeight: 600, color: C.text, userSelect: 'none' } }, '高级信息与工具'),
          h('div', { style: { fontSize: 11.5, color: C.dim, lineHeight: 1.65, margin: '8px 0 15px' } }, '面向排查和高级操作：服务控制、快捷分派、全局 Agent 名册与任务账本、团队板原始诊断。正常情况下无需展开。'),
          h(Section, { title: '服务控制' },
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
              h(Btn, { small: true, onClick: function () { act(function () { return api('/server/probe', {}); }, '已探测'); }, disabled: busy }, '探测'),
              h(Btn, { small: true, primary: true, onClick: function () { act(function () { return api('/server/start', {}); }, '已启动'); }, disabled: busy || running }, '启动'),
              h(Btn, { small: true, danger: true, onClick: function () { if (window.confirm('停止由本插件启动的 server？')) act(function () { return api('/server/stop', {}); }, '已停止'); }, disabled: busy || !running }, '停止'),
              h('span', { style: Object.assign({}, subtleText, { fontSize: 11.5 }) }, '当前：' + serverLabel + (server.info && server.info.version ? ' · 版本 ' + server.info.version : '') + ' · ' + (server.selfStarted ? '由本插件启动，可停止' : '用户自有服务，不会停止')),
            ),
          ),
          h(Section, { title: '快捷分派（独立任务，不属于某个工位）' },
            h('div', { style: { background: C.panel2, border: '1px solid ' + C.border, borderRadius: 9, padding: 12 } },
              h('textarea', { value: form.prompt, placeholder: '任务 prompt，例如：在 D:\\repo 里修复登录 bug 并跑测试', 'aria-label': '分派任务说明', onChange: function (e) { var v = e.target.value; setForm(function (f) { return Object.assign({}, f, { prompt: v }); }); }, rows: 3, style: Object.assign({}, inputStyle, { resize: 'vertical', marginBottom: 8 }) }),
              h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
                h('select', { value: form.kind, 'aria-label': '分派引擎', onChange: function (e) { var v = e.target.value; setForm(function (f) { return Object.assign({}, f, { kind: v }); }); }, style: Object.assign({}, inputStyle, { width: 120 }) }, ['claude', 'codex', 'gemini', 'qwen', 'pi'].map(function (k) { return h('option', { key: k, value: k }, k); })),
                h('input', { value: form.title, placeholder: '标题（可选）', onChange: function (e) { var v = e.target.value; setForm(function (f) { return Object.assign({}, f, { title: v }); }); }, style: Object.assign({}, inputStyle, { width: 180 }) }),
                h('input', { value: form.cwd, placeholder: '工作目录（可选）', onChange: function (e) { var v = e.target.value; setForm(function (f) { return Object.assign({}, f, { cwd: v }); }); }, style: Object.assign({}, inputStyle, { width: 220 }) }),
                h('span', { style: { flex: 1 } }),
                h(Btn, { primary: true, onClick: doDispatch, disabled: busy || !running }, '分派新 Agent'),
              ),
              h('div', { style: { fontSize: 11.5, color: C.dim, marginTop: 8, lineHeight: 1.6 } }, '不指定目标时会新建隔离工作区并启动 Agent；聊天里用 herdr_dispatch 可分派到现有 pane。'),
            ),
          ),
          h(Section, { title: '全局 Agent 名册（' + data.agents.length + '）' },
            data.agents.length === 0
              ? h('div', { style: Object.assign({}, subtleText) }, running ? '暂无 Agent。' : '服务未运行。')
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } }, data.agents.map(function (a) {
                  var target = a.pane_id || a.target || a.agent;
                  var anchor = 'roster:' + target;
                  var isBlocked = a.agent_status === 'blocked';
                  return h('div', { key: target },
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap', padding: '8px 11px', borderRadius: 8, background: C.panel2, border: '1px solid ' + C.border } },
                      h('span', { style: Object.assign({}, monoText, { color: C.accent }) }, target),
                      h(Badge, { label: agentStatusLabel(a.agent_status || a.status || 'unknown'), color: STATUS_COLOR[a.agent_status || a.status] || C.dim }),
                      h('span', { style: { fontSize: 12, color: C.dim } }, a.agent || a.kind || ''),
                      h('span', { style: { fontSize: 12, flex: '1 1 160px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, a.terminal_title_stripped || a.terminal_title || a.title || ''),
                      h(Btn, { small: true, onClick: function () { toggleOutput(target, anchor); }, disabled: !target }, outputs[target] && outputs[target].anchor === anchor ? '收起输出' : '查看输出'),
                      isBlocked ? h(Btn, { small: true, primary: true, onClick: function () { doRespond(target, { keys: ['Enter'] }, '回车（批准/继续）'); }, disabled: busy || !running }, '批准回车') : null,
                    ),
                    renderOutput(target, anchor),
                  );
                })),
          ),
          h(Section, { title: '全局任务账本（' + data.tasks.length + '）' },
            data.tasks.length === 0
              ? h('div', { style: Object.assign({}, subtleText) }, '暂无任务。')
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 7 } }, data.tasks.slice().reverse().map(function (t) {
                  var anchor = 'ledger:' + t.id;
                  return h('div', { key: t.id },
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: 9, flexWrap: 'wrap', padding: '8px 11px', borderRadius: 8, background: C.panel2, border: '1px solid ' + C.border } },
                      h('span', { style: Object.assign({}, monoText, { color: C.dim }) }, t.id),
                      h(Badge, { label: taskStatusLabel(t.status), color: taskStatusColor(t.status) }),
                      h('span', { style: { fontSize: 12, flex: '1 1 160px', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, t.title || t.prompt || ''),
                      t.target ? h('span', { style: Object.assign({}, monoText, { color: C.accent, cursor: 'pointer' }), onClick: function () { toggleOutput(t.target, anchor); } }, t.target) : null,
                      t.error ? h('span', { style: { fontSize: 11.5, color: C.err, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: t.error }, t.error) : null,
                    ),
                    t.target ? renderOutput(t.target, anchor) : null,
                  );
                })),
          ),
          h(Section, { title: '团队板原始诊断（只读）', last: true },
            h('div', { style: { background: C.panel2, border: '1px solid ' + C.border, borderRadius: 9, padding: 12 } },
              boards.length === 0
                ? h('div', { style: Object.assign({}, subtleText) }, '暂无团队板。创建带契约或任务的工位后，这里会出现对应记录。')
                : boards.map(function (b) {
                    return h('div', { key: b.id, style: { padding: '10px 0', borderBottom: '1px solid ' + C.border } },
                      h('div', { style: { fontWeight: 600, fontSize: 12.5 } }, b.title + ' · ' + b.id + (b.status === 'closed' ? '（已关闭）' : '')),
                      h('div', { style: Object.assign({}, subtleText, { fontSize: 11.5, marginTop: 3, lineHeight: 1.6 }) }, '契约 v' + b.contractVersion + ' · 修订 r' + b.revision + (b.objective ? ' · ' + b.objective : '')),
                      b.inbox ? h('div', { style: { fontSize: 11.5, color: C.dim, marginTop: 4, lineHeight: 1.65 } },
                        '消息投递：' + inboxSummaryText(b.inbox)
                        + ((b.inbox.recent || []).length ? ' · 最近事件：' + b.inbox.recent.slice(-3).map(function (d) { return d.eventId + '→' + d.slot + ' [' + d.state + '] ' + d.summary; }).join('；') : '')) : null,
                      (b.tasks || []).map(function (t) {
                        var g = t.gate || null;
                        return h('div', { key: t.id, style: { fontSize: 12, marginTop: 7, lineHeight: 1.65 } },
                          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
                            h('span', { style: Object.assign({}, monoText, { color: C.dim }) }, t.id),
                            h(Badge, { label: taskStatusLabel(t.status), color: taskStatusColor(t.status) }),
                            h('span', { style: { color: C.text } }, t.title || '未命名任务'),
                            h('span', { style: Object.assign({}, subtleText, { fontSize: 11.5 }) }, '· ' + (t.owner ? slotLabel(t.owner) : '未指派') + (t.evidenceCount ? ' · 证据 ' + t.evidenceCount + ' 项' : '')),
                          ),
                          g ? h('div', { style: { fontSize: 11.5, color: gateColor(g), marginTop: 2 } }, (g.level === 'waived' ? '◐ ' : (g.level === 'ready' ? '✓ ' : '⚠ ')) + gateText(t) + (g.checks && g.checks.total ? '（通过 ' + g.checks.pass + ' / 失败 ' + g.checks.fail + ' / 未确认 ' + g.checks.unknown + '）' : '')) : null,
                          g && g.blockers && g.blockers.length ? h('div', { style: { fontSize: 11.5, color: g.level === 'waived' ? C.warn : C.err, marginTop: 1, wordBreak: 'break-word' } }, '未满足：' + g.blockers.slice(0, 3).join('；') + (g.blockers.length > 3 ? ' …' : '')) : null,
                          g && g.warnings && g.warnings.length ? h('div', { style: { fontSize: 11.5, color: C.warn, marginTop: 1, wordBreak: 'break-word' } }, '提醒：' + g.warnings.join('；')) : null,
                          t.blockReason ? h('div', { style: { fontSize: 11.5, color: C.warn, marginTop: 1 } }, '阻塞原因：' + t.blockReason) : null,
                        );
                      }),
                      (b.conflicts || []).length > 0
                        ? h('div', { style: { fontSize: 11.5, color: C.err, marginTop: 5, lineHeight: 1.6 } }, '写入重叠：' + b.conflicts.map(function (f) { return f.tasks.join(' ↔ ') + '（' + f.paths.join(' ↔ ') + '）'; }).join('；')) : null,
                    );
                  }),
            ),
          ),
        ),
      );

      var skeleton = h('div', { 'data-herdr-skeleton': '1' },
        h('div', { style: { height: 14, width: 140, background: C.panel2, borderRadius: 6, marginBottom: 16 } }),
        h('div', { style: { background: C.panel, border: '1px solid ' + C.border, borderRadius: 11, padding: 18, marginBottom: 16 } },
          h('div', { style: { height: 14, width: '60%', background: C.panel2, borderRadius: 6, marginBottom: 11 } }),
          h('div', { style: { height: 11, width: '82%', background: C.panel2, borderRadius: 6 } }),
        ),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 430px), 1fr))', gap: 14 } },
          [0, 1].map(function (i) {
            return h('div', { key: i, style: { background: C.panel, border: '1px solid ' + C.border, borderRadius: 11, padding: 18 } },
              h('div', { style: { height: 16, width: '42%', background: C.panel2, borderRadius: 6, marginBottom: 12 } }),
              h('div', { style: { height: 38, background: C.panel2, borderRadius: 7, marginBottom: 9 } }),
              h('div', { style: { height: 38, background: C.panel2, borderRadius: 7 } }),
            );
          }),
        ),
        h('div', { style: Object.assign({}, subtleText, { fontSize: 12, marginTop: 15 }) }, '正在读取团队工位与待处理事项…'),
      );

      return h('div', { style: pageStyle },
        h('div', { style: { maxWidth: 1120, margin: '0 auto', padding: PANEL_PADDING, boxSizing: 'border-box' } },
          header,
          topNotes,
          initialLoading ? skeleton : h('div', null, actionsSection, stationsSection, advancedSection),
        ),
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
    // DSH 的 tool.call.toolview 槽位按 toolName keyed，传入的是 ToolCallOwnerProps：
    // phase=preparing|start|result，block 为调用块 / ToolResultNode，结果文本在
    // block.content 里，不是旧版的 node.call.result。适配层只做纯数据归一化，
    // HerdrToolView 只负责把模型画成紧凑卡片（默认折叠）。
    function openPanel() {
      try { if (RUNTIME && RUNTIME.layout && typeof RUNTIME.layout.selectPanel === 'function') RUNTIME.layout.selectPanel(PANEL_ID); } catch (e) {}
    }
    var HC = {
      border: 'var(--dsw-alias-border-l2, rgba(128,128,128,.30))',
      borderSoft: 'var(--dsw-alias-border-l1, rgba(128,128,128,.18))',
      card: 'var(--dsw-alias-card-fill, var(--dsw-alias-bg-layer-1, rgba(128,128,128,.07)))',
      inset: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.08))',
      text: 'var(--dsw-alias-label-primary, #e6e8ee)',
      dim: 'var(--dsw-alias-label-secondary, #9aa3b2)',
      faint: 'var(--dsw-alias-label-tertiary, #8b949e)',
      accent: 'var(--dsw-alias-brand-primary, #5b9dff)',
      ok: 'var(--dsw-alias-state-success-primary, #3fb950)',
      error: 'var(--dsw-alias-state-error-primary, #f85149)',
      warn: 'var(--dsw-alias-state-warn-primary, #d29922)',
      mono: 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
    };
    var HC_TONES = {
      preparing: { fg: HC.faint, bg: 'rgba(139,148,158,.12)', border: 'rgba(139,148,158,.28)' },
      running: { fg: HC.accent, bg: 'rgba(91,157,255,.12)', border: 'rgba(91,157,255,.32)' },
      ok: { fg: HC.ok, bg: 'rgba(63,185,80,.11)', border: 'rgba(63,185,80,.30)' },
      error: { fg: HC.error, bg: 'rgba(248,81,73,.11)', border: 'rgba(248,81,73,.32)' },
      confirm: { fg: HC.warn, bg: 'rgba(210,153,34,.12)', border: 'rgba(210,153,34,.34)' },
      warn: { fg: HC.warn, bg: 'rgba(210,153,34,.12)', border: 'rgba(210,153,34,.34)' },
      cancelled: { fg: HC.faint, bg: 'rgba(139,148,158,.10)', border: 'rgba(139,148,158,.26)' },
    };
    var HC_TOOL_META = {
      herdr_dispatch: { label: '分派任务', glyph: '派' },
      herdr_agents: { label: 'Agent 名册', glyph: '员' },
      herdr_tasks: { label: '任务账本', glyph: '任' },
      herdr_read: { label: '读取输出', glyph: '读' },
      herdr_respond: { label: '发送响应', glyph: '答' },
      herdr_server: { label: 'Herdr 服务', glyph: '服' },
      herdr_workstation: { label: '团队工位', glyph: '位' },
      herdr_board: { label: '团队板', glyph: '板' },
      herdr_inbox: { label: '收件箱', glyph: '箱' },
    };
    var HC_WORKSTATION_ACTIONS = {
      create: '创建工位', list: '工位列表', templates: '工位模板', close: '关闭工位',
      message: '发送消息', broadcast: '广播工位', summarize: '汇总工位',
    };
    var HC_BOARD_ACTIONS = {
      show: '查看团队板', closeout: '收口材料', contract_set: '更新契约', task_add: '添加任务',
      task_update: '更新任务', task_accept: '验收任务', task_reject: '退回任务',
      decision_add: '记录决策', evidence_add: '记录证据',
    };
    var HC_INBOX_ACTIONS = { list: '查看收件箱', ack: '确认收件箱已读', replay: '重投收件箱事件' };
    var HC_STATUS_TEXT = {
      preparing: '准备调用', running: '进行中', ok: '已完成', error: '失败',
      confirm: '待确认', warn: '注意', cancelled: '已取消',
    };

    function hcObj(v) { return v && typeof v === 'object' && !Array.isArray(v); }
    function hcStr(v, max) {
      if (v == null) return '';
      var s;
      if (typeof v === 'string') s = v;
      else if (typeof v === 'number' || typeof v === 'boolean') s = String(v);
      else { try { s = JSON.stringify(v); } catch (e) { s = String(v); } }
      return max && s.length > max ? s.slice(0, max) + '…' : s;
    }
    function hcClip(s, max) {
      s = String(s == null ? '' : s);
      return max && s.length > max ? s.slice(0, max) + '…' : s;
    }
    function hcOneLine(v, max) {
      return hcClip(hcStr(v).replace(/\s+/g, ' ').trim(), max || 180);
    }
    function hcFirstLine(v, max) {
      var lines = hcStr(v).split(/\r?\n/);
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i].replace(/^\s*(?:#{1,6}\s*|[-*+]\s+|\d+[.)]\s+)/, '').trim();
        if (line) return hcClip(line, max || 160);
      }
      return '';
    }
    function hcAddFact(facts, key, value, max) {
      if (value == null) return;
      var s = hcStr(value, max || 320).trim();
      if (!s) return;
      facts.push([key, s]);
    }
    function hcLooksConfirm(text) {
      return /需要用户确认|请先用\s*ask_user_question|未经用户同意不得/.test(hcStr(text));
    }
    function hcLooksCancelled(text) {
      return /用户已?取消|取消操作|\bcancelled\b/i.test(hcStr(text));
    }
    function hcFirstLineLooksFailure(first) {
      if (!first) return false;
      if (/^\[[A-Z][A-Z0-9_]*\]/.test(first)) return true;
      if (/^(?:需要|重投全部事件必须|ack 需要|未知 action|团队板服务不可用|收件箱服务不可用|部分发送成功)/.test(first)) return true;
      if (/^(?:团队\s+\S+\s+不存在|slot\s+\S+\s+不是该团队成员)/.test(first)) return true;
      if (/(?:失败|不可用|未找到|不存在|不允许|拒绝)[：:！!。]?$/.test(first)) return true;
      return false;
    }
    function hcExtractArgs(block, props) {
      block = hcObj(block) ? block : {};
      var rawArgs = block.args;
      var parsed = null;
      var argsRaw = '';
      if (typeof rawArgs === 'string') {
        argsRaw = rawArgs;
        try { var fromArgs = JSON.parse(rawArgs); if (hcObj(fromArgs)) parsed = fromArgs; } catch (e) { /* 部分 JSON */ }
        rawArgs = null;
      }
      if (block.call && typeof block.call.argsRaw === 'string') argsRaw = block.call.argsRaw;
      if (block.argsRaw && typeof block.argsRaw === 'string') argsRaw = block.argsRaw;
      if (argsRaw && !parsed) {
        try { var fromRaw = JSON.parse(argsRaw); if (hcObj(fromRaw)) parsed = fromRaw; } catch (e) { /* 流式片段可能来不及闭合 */ }
      }
      var args = Object.assign({}, parsed || {}, hcObj(rawArgs) ? rawArgs : {});
      if (!Object.keys(args).length && props && hcObj(props.args)) args = props.args;
      return { args: args, argsRaw: argsRaw };
    }
    function hcExtractResult(block, props) {
      block = hcObj(block) ? block : {};
      props = hcObj(props) ? props : {};
      var rawText = '';
      var content = block.content;
      if (Array.isArray(content)) {
        var parts = [];
        for (var i = 0; i < content.length; i++) {
          var item = content[i];
          if (typeof item === 'string') parts.push(item);
          else if (item && item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
        }
        rawText = parts.join('\n');
      } else if (typeof content === 'string') {
        rawText = content;
      }
      if (!rawText && typeof block.text === 'string') rawText = block.text;
      if (!rawText && typeof block.output === 'string') rawText = block.output;
      if (!rawText && typeof props.output === 'string') rawText = props.output;
      var structured = null;
      if (hcObj(block.result)) structured = block.result;
      else if (typeof block.result === 'string' && !rawText) rawText = block.result;
      if (!structured && rawText) {
        var trimmed = rawText.trim();
        if (trimmed.charAt(0) === '{' || trimmed.charAt(0) === '[') {
          try {
            var parsed = JSON.parse(trimmed);
            if (hcObj(parsed)) structured = parsed;
          } catch (e) { /* 正常的人类可读输出 */ }
        }
      }
      var errorText = '';
      if (block.error != null) {
        if (typeof block.error === 'string') errorText = block.error;
        else if (hcObj(block.error)) errorText = hcStr(block.error.reason || block.error.message || block.error.code || '', 400);
      }
      if (!errorText && hcObj(structured) && structured.error) errorText = hcStr(structured.error, 400);
      if (!errorText && block.isError) errorText = rawText;
      return {
        rawText: rawText,
        isError: block.isError === true || !!errorText,
        errorText: errorText,
        structured: structured,
      };
    }
    function hcLabel(name, args, phase, text) {
      var meta = HC_TOOL_META[name];
      if (name === 'herdr_workstation') {
        var wa = hcStr(args.action).trim();
        if (wa && HC_WORKSTATION_ACTIONS[wa]) return HC_WORKSTATION_ACTIONS[wa];
        if (phase === 'result') {
          if (/已创建工位|创建工位失败/.test(text)) return '创建工位';
          if (/已关闭工位|关闭工位失败/.test(text)) return '关闭工位';
          if (/已发送给工位|消息发送失败/.test(text)) return '发送消息';
          if (/已广播给工位|广播失败|部分发送成功/.test(text)) return '广播工位';
          if (/收尾|汇总|汇总结果|暂无进行中的工位/.test(text)) return '汇总工位';
          if (/^[-*\s]*[^\n]*·\s*[^\n]*（(?:claude|codex|gemini|qwen|pi)）/.test(text)) return '工位列表';
        }
        return '团队工位';
      }
      if (name === 'herdr_board') {
        var ba = hcStr(args.action).trim();
        if (ba && HC_BOARD_ACTIONS[ba]) return HC_BOARD_ACTIONS[ba];
        if (phase === 'result') return '查看团队板';
        return '团队板';
      }
      if (name === 'herdr_inbox') {
        var ia = hcStr(args.action).trim();
        if (ia && HC_INBOX_ACTIONS[ia]) return HC_INBOX_ACTIONS[ia];
        if (phase === 'result') return '查看收件箱';
        return '收件箱';
      }
      return meta ? meta.label : (name && name !== 'herdr' ? name : 'Herdr 工具');
    }
    function hcArgFacts(name, args, facts) {
      if (name === 'herdr_dispatch') {
        hcAddFact(facts, '标题', hcOneLine(args.title || '', 160) || hcOneLine(args.prompt || '', 120));
        hcAddFact(facts, '目标', args.target || '新建隔离 workspace');
        hcAddFact(facts, '引擎', args.kind);
        hcAddFact(facts, '目录', hcClip(args.cwd, 300));
        hcAddFact(facts, '首条任务', hcClip(args.prompt, 600));
      } else if (name === 'herdr_agents') {
        hcAddFact(facts, '范围', '当前 Herdr 管理的 agent');
      } else if (name === 'herdr_tasks') {
        hcAddFact(facts, '筛选', args.activeOnly === true ? '仅活跃任务' : '全部任务');
      } else if (name === 'herdr_read') {
        hcAddFact(facts, '目标', args.target);
        hcAddFact(facts, '来源', args.source || '默认');
        hcAddFact(facts, '行数', args.lines != null ? String(args.lines) : '');
      } else if (name === 'herdr_respond') {
        hcAddFact(facts, '目标', args.target);
        if (Array.isArray(args.keys)) hcAddFact(facts, '按键', args.keys.join(' '));
        hcAddFact(facts, '文本', hcClip(args.text, 500));
      } else if (name === 'herdr_server') {
        hcAddFact(facts, '动作', args.action || 'status');
      } else if (name === 'herdr_workstation') {
        hcAddFact(facts, '工位', args.workstationId);
        hcAddFact(facts, '标题', hcClip(args.title, 160));
        hcAddFact(facts, '目录', hcClip(args.cwd, 300));
        hcAddFact(facts, '模板', args.template);
        hcAddFact(facts, '布局', args.layoutPreset);
        hcAddFact(facts, '栏位', args.slot);
        hcAddFact(facts, '目标', hcClip(args.objective, 500));
        hcAddFact(facts, '消息', hcClip(args.text, 500));
        if (Array.isArray(args.tasks)) hcAddFact(facts, '初始任务', args.tasks.length + ' 项');
        if (hcObj(args.contract)) hcAddFact(facts, '契约字段', Object.keys(args.contract).join('、'));
      } else if (name === 'herdr_board') {
        hcAddFact(facts, '团队', args.workstationId);
        hcAddFact(facts, '任务', args.taskId);
        hcAddFact(facts, '标题', hcClip(args.title, 160));
        hcAddFact(facts, '负责人', args.ownerSlot);
        if (Array.isArray(args.owns)) hcAddFact(facts, '占用范围', args.owns.join('、'));
        if (Array.isArray(args.dependsOn)) hcAddFact(facts, '依赖', args.dependsOn.join('、'));
        hcAddFact(facts, '结论', hcClip(args.conclusion, 500));
        hcAddFact(facts, '说明', hcClip(args.reason || args.note || args.description, 500));
        if (Array.isArray(args.files)) hcAddFact(facts, '证据文件', args.files.join('、'));
        if (Array.isArray(args.commits)) hcAddFact(facts, '提交', args.commits.join('、'));
        if (Array.isArray(args.checks)) hcAddFact(facts, '检查项', args.checks.length + ' 项');
        if (Array.isArray(args.audience)) hcAddFact(facts, '通知受众', args.audience.join('、'));
        hcAddFact(facts, '豁免理由', hcClip(args.overrideReason, 500));
      } else if (name === 'herdr_inbox') {
        hcAddFact(facts, '团队', args.teamId);
        hcAddFact(facts, '接收栏位', args.slot);
        hcAddFact(facts, '事件', args.eventId);
      } else {
        var keys = Object.keys(args).filter(function (k) { return k !== 'confirmed'; });
        if (keys.length) {
          var preview = {};
          keys.slice(0, 8).forEach(function (k) { preview[k] = args[k]; });
          hcAddFact(facts, '参数', hcClip(JSON.stringify(preview), 500));
        }
      }
    }

    function buildHerdrCard(phaseOrProps, blockArg, toolNameArg) {
      var p = hcObj(phaseOrProps) ? phaseOrProps : (arguments.length >= 4 && hcObj(arguments[3]) ? arguments[3] : {});
      var phase = typeof phaseOrProps === 'string' ? phaseOrProps : (p.phase || 'preparing');
      var block = hcObj(blockArg) ? blockArg : (hcObj(p.block) ? p.block : {});
      var name = hcStr(toolNameArg || p.toolName || block.name || (block.call && block.call.name) || 'herdr').trim() || 'herdr';
      var extracted = hcExtractArgs(block, p);
      var args = extracted.args || {};
      var isResult = phase === 'result';
      var res = isResult ? hcExtractResult(block, p) : { rawText: '', isError: false, errorText: '', structured: null };
      var text = res.rawText || '';
      var label = hcLabel(name, args, phase, text);
      var meta = HC_TOOL_META[name] || { label: label, glyph: name.indexOf('herdr_') === 0 ? 'H' : 'H' };
      var facts = [];
      var model = {
        toolName: name, label: label, title: 'Herdr · ' + label, glyph: meta.glyph || 'H',
        phase: phase, status: phase === 'start' ? 'running' : 'preparing',
        statusText: phase === 'start' ? HC_STATUS_TEXT.running : HC_STATUS_TEXT.preparing,
        summary: phase === 'start' ? '正在执行…' : '准备调用…',
        facts: facts, rawText: text, rawArgs: extracted.argsRaw || (Object.keys(args).length ? JSON.stringify(args, null, 2) : ''),
        args: args, canOpen: true,
      };
      hcArgFacts(name, args, facts);

      if (!isResult) {
        if (name === 'herdr_dispatch') {
          var preTitle = hcOneLine(args.title || args.prompt || '', 100);
          model.summary = (preTitle || '分派任务') + ' → ' + (hcOneLine(args.target || '', 64) || '新建隔离 workspace');
        } else if (name === 'herdr_read') {
          model.summary = '读取 ' + (hcOneLine(args.target || '', 80) || '目标 pane') + (args.source ? ' · ' + args.source : '');
        } else if (name === 'herdr_respond') {
          model.summary = '向 ' + (hcOneLine(args.target || '', 80) || '目标 pane') + ' 发送响应';
        } else if (name === 'herdr_agents') {
          model.summary = '正在读取 Herdr agent 名册…';
        } else if (name === 'herdr_tasks') {
          model.summary = '正在读取任务账本…';
        } else if (name === 'herdr_server') {
          model.summary = 'Herdr 服务 · ' + (hcOneLine(args.action || 'status', 40));
        } else if (name === 'herdr_workstation') {
          model.summary = label + (args.workstationId ? ' · ' + hcOneLine(args.workstationId, 40) : '') + (args.title ? ' · ' + hcOneLine(args.title, 80) : '');
        } else if (name === 'herdr_board') {
          model.summary = label + (args.workstationId ? ' · 团队 ' + hcOneLine(args.workstationId, 48) : '') + (args.taskId ? ' · ' + hcOneLine(args.taskId, 32) : '');
        } else if (name === 'herdr_inbox') {
          model.summary = label + (args.teamId ? ' · 团队 ' + hcOneLine(args.teamId, 48) : '') + (args.slot ? ' · ' + hcOneLine(args.slot, 24) : '');
        } else {
          model.summary = phase === 'start' ? '正在执行…' : '准备调用…';
        }
        hcAddFact(facts, '工具', name);
        model.summary = hcOneLine(model.summary, 180);
        return model;
      }

      // ---------------- result 阶段
      var structured = hcObj(res.structured) ? res.structured : null;
      function finish(status, statusText, summary) {
        model.status = status;
        model.statusText = statusText || HC_STATUS_TEXT[status] || status;
        model.summary = hcOneLine(summary || '', 180) || '执行完成（无文本输出）';
        if (res.errorText) hcAddFact(facts, '错误', hcClip(res.errorText, 500));
        hcAddFact(facts, '工具', name);
        return model;
      }
      function failureSummary() {
        return hcOneLine(res.errorText, 170) || hcFirstLine(text, 170) || '执行失败';
      }
      if (res.isError) {
        return finish('error', '失败', failureSummary());
      }
      if (hcLooksConfirm(text)) {
        return finish('confirm', '待确认', '需要用户确认后才会执行');
      }

      if (name === 'herdr_dispatch') {
        var dispatched = null, taskId = '', target = '', reason = '';
        if (structured && (structured.dispatched != null || structured.taskId != null || structured.reason != null)) {
          if (structured.dispatched != null) dispatched = structured.dispatched === true;
          taskId = hcStr(structured.taskId).trim();
          target = hcStr(structured.target).trim();
          reason = hcStr(structured.reason).trim();
        }
        var m = text.match(/^dispatched\s+(\S+)\s+->\s+(\S+)/im);
        if (m) { dispatched = true; taskId = m[1]; target = m[2]; }
        var nm = text.match(/^not dispatched:\s*([\s\S]*)$/im);
        if (nm) { dispatched = false; reason = nm[1].trim(); }
        if (dispatched === true) {
          if (taskId) hcAddFact(facts, '任务 id', taskId);
          if (target) hcAddFact(facts, '目标', target);
          return finish('ok', '已分派', (taskId || '任务') + (target ? ' → ' + target : ' 已分派'));
        }
        if (dispatched === false) {
          var dReason = reason || hcFirstLine(text, 170) || '未分派';
          return finish(hcLooksCancelled(dReason) ? 'cancelled' : 'error', hcLooksCancelled(dReason) ? '已取消' : '分派失败', '未分派：' + dReason);
        }
        return finish(hcLooksCancelled(text) ? 'cancelled' : (hcFirstLineLooksFailure(hcFirstLine(text)) ? 'error' : 'ok'),
          hcLooksCancelled(text) ? '已取消' : undefined, text ? hcFirstLine(text, 170) : '分派调用完成（无文本输出）');
      }

      if (name === 'herdr_agents') {
        var agentCount = null;
        if (structured && Array.isArray(structured.agents)) agentCount = structured.agents.length;
        var am = text.match(/(\d+)\s+agent\(s\)/i);
        if (agentCount == null && am) agentCount = Number(am[1]);
        if (agentCount != null) {
          hcAddFact(facts, '数量', String(agentCount));
          return finish('ok', '已读取', '已读取名册 · ' + agentCount + ' 个 agent');
        }
        return finish('ok', '已读取', hcFirstLine(text, 170) || '名册已读取');
      }

      if (name === 'herdr_tasks') {
        var taskCount = null;
        if (structured && Array.isArray(structured.tasks)) taskCount = structured.tasks.length;
        var tm = text.match(/(\d+)\s+task\(s\)/i);
        if (taskCount == null && tm) taskCount = Number(tm[1]);
        if (taskCount != null) {
          hcAddFact(facts, '数量', String(taskCount));
          return finish('ok', '已读取', '已读取任务账本 · ' + taskCount + ' 条');
        }
        return finish('ok', '已读取', hcFirstLine(text, 170) || '任务账本已读取');
      }

      if (name === 'herdr_read') {
        var readText = structured && typeof structured.text === 'string' ? structured.text : text;
        var readLine = hcFirstLine(readText, 170);
        hcAddFact(facts, '输出长度', String(hcStr(readText).length) + ' 字符');
        return finish('ok', '已读取', readLine || '空输出（无文本返回）');
      }

      if (name === 'herdr_respond') {
        var sent = null, rReason = '';
        if (structured && structured.sent != null) {
          sent = structured.sent === true;
          rReason = hcStr(structured.reason).trim();
        }
        if (/^responded\b/i.test(text.trim())) sent = true;
        var rm = text.match(/^not sent:\s*([\s\S]*)$/im);
        if (rm) { sent = false; rReason = rm[1].trim(); }
        if (sent === true) return finish('ok', '已发送', '响应已发送');
        if (sent === false || rReason) {
          var rLine = rReason || hcFirstLine(text, 170) || '未发送';
          return finish(hcLooksCancelled(rLine) ? 'cancelled' : 'error', hcLooksCancelled(rLine) ? '已取消' : '发送失败', '未发送：' + rLine);
        }
        return finish(hcFirstLineLooksFailure(hcFirstLine(text)) ? 'error' : 'ok', undefined, text ? hcFirstLine(text, 170) : '发送调用完成（无文本输出）');
      }

      if (name === 'herdr_server') {
        var sState = '', sError = '';
        if (structured) {
          sState = hcStr(structured.state).trim();
          sError = hcStr(structured.error).trim();
          if (structured.ok === false && !sError) sError = '服务状态异常';
        }
        var sm = text.match(/^server\s+([^\s:]+)(?::\s*([\s\S]*))?$/im);
        if (sm) { sState = sm[1]; sError = (sm[2] || '').trim(); }
        var sAction = hcStr(args.action || 'status').trim();
        var sLabels = { running: '运行中', stopped: '已停止', missing: '可执行文件缺失', denied: '访问被拒绝', unknown: '状态不明' };
        if (sError && hcLooksCancelled(sError)) {
          return finish('cancelled', '已取消', '未执行服务操作：' + hcClip(hcOneLine(sError, 150), 150));
        }
        if (sState) hcAddFact(facts, '服务状态', sLabels[sState] || sState);
        if (sError) hcAddFact(facts, '错误', hcClip(sError, 500));
        if (sState === 'running' && !sError) {
          if (sAction === 'start') return finish('ok', '已启动', '服务已启动，当前运行中');
          return finish('ok', sAction === 'stop' ? '已停止' : '运行中', '服务运行中');
        }
        if (sState === 'stopped' && !sError) {
          if (sAction === 'stop') return finish('ok', '已停止', '服务已停止');
          return finish('warn', '未运行', '服务未运行（stopped）');
        }
        if (sError || sState === 'missing' || sState === 'denied') {
          return finish('error', '服务异常', (sLabels[sState] ? sLabels[sState] + '：' : '服务异常：') + (hcOneLine(sError, 140) || '未知原因'));
        }
        return finish(text ? 'ok' : 'warn', text ? '正常' : '无响应', text ? '服务 ' + hcOneLine(text, 140) : '服务状态探测无返回文本');
      }

      if (name === 'herdr_workstation') {
        var wOk = structured && typeof structured.ok === 'boolean' ? structured.ok : null;
        var wFirst = hcFirstLine(text, 170);
        var wCancel = hcLooksCancelled(wFirst) || hcLooksCancelled(text.slice(0, 120));
        if (wCancel) return finish('cancelled', '已取消', wFirst || '操作已取消');
        if (wOk === false || hcFirstLineLooksFailure(wFirst)) return finish('error', '操作失败', wFirst || '工位操作失败');
        var wsId = hcStr(args.workstationId).trim();
        var wm = text.match(/已(?:创建|关闭|发送给|广播给)?工位\s*([^\s「」:：]+)/);
        if (wm && !wsId) wsId = wm[1];
        if (wsId) hcAddFact(facts, '工位 id', wsId);
        var wOkText = {
          create: '已创建', close: '已关闭', message: '已发送', broadcast: '已广播',
          summarize: '已汇总', list: '已读取', templates: '已读取',
        }[hcStr(args.action).trim()] || '已完成';
        if (!text) return finish('ok', wOkText, label + '完成（无文本输出）');
        return finish('ok', wOkText, wFirst || label + '完成');
      }

      if (name === 'herdr_board') {
        var bOk = structured && typeof structured.ok === 'boolean' ? structured.ok : null;
        var bFirst = hcFirstLine(text, 170);
        if (/^用户已?取消/.test(bFirst) || hcLooksCancelled(bFirst) || hcLooksCancelled(text.slice(0, 80))) {
          return finish('cancelled', '已取消', bFirst || '操作已取消');
        }
        if (bOk === false || hcFirstLineLooksFailure(bFirst)) {
          var codeMatch = (text.match(/^\[([A-Z][A-Z0-9_]*)\]/) || [])[1];
          if (codeMatch) hcAddFact(facts, '错误码', codeMatch);
          return finish('error', '操作失败', bFirst || '团队板操作失败');
        }
        var knownActions = HC_BOARD_ACTIONS[hcStr(args.action).trim()] || '';
        if (label !== '查看团队板' && label !== '收口材料' && knownActions) {
          var teamMatch = text.match(/(?:#\s*)?团队板\s*([^\s·:：]+)/);
          if (teamMatch) hcAddFact(facts, '团队 id', teamMatch[1]);
          var revMatch = text.match(/(?:修订|revision)\s*[:：]?\s*(\d+)/i);
          if (revMatch) hcAddFact(facts, '修订', revMatch[1]);
          return finish('ok', '已写入', '已写入团队板并刷新 brief' + (bFirst ? ' · ' + bFirst : ''));
        }
        if (label === '收口材料') {
          return finish('ok', '已读取', bFirst ? '收口材料 · ' + bFirst : '已生成收口材料');
        }
        var bt = text.match(/(?:#\s*)?团队板\s*([^\s·:：]+)/);
        if (bt) hcAddFact(facts, '团队 id', bt[1]);
        var br = text.match(/(?:修订|revision)\s*[:：]?\s*(\d+)/i);
        if (br) hcAddFact(facts, '修订', br[1]);
        return finish('ok', '已读取', bFirst ? '团队板 · ' + bFirst : (text ? '团队板已读取' : '执行完成（无文本输出）'));
      }

      if (name === 'herdr_inbox') {
        var iOk = structured && typeof structured.ok === 'boolean' ? structured.ok : null;
        var iFirst = hcFirstLine(text, 170);
        if (/^用户已?取消/.test(iFirst) || hcLooksCancelled(iFirst)) return finish('cancelled', '已取消', iFirst || '操作已取消');
        if (iOk === false || hcFirstLineLooksFailure(iFirst)) {
          var iCode = (text.match(/^\[([A-Z][A-Z0-9_]*)\]/) || [])[1];
          if (iCode) hcAddFact(facts, '错误码', iCode);
          return finish('error', '操作失败', iFirst || '收件箱操作失败');
        }
        var iAction = hcStr(args.action).trim();
        if (iAction === 'ack') return finish('ok', '已确认', iFirst || '已标记已读');
        if (iAction === 'replay') return finish('ok', '已重投', iFirst || '事件已重置为待投递');
        var iSummary = text.match(/未读\s+(\d+)/);
        if (iSummary) hcAddFact(facts, '未读', iSummary[1]);
        return finish('ok', '已读取', iFirst ? '收件箱 · ' + iFirst : '收件箱已读取');
      }

      // 未知/未来工具：显示实际名称和结果摘要，不伪装成“未知”。
      if (hcLooksCancelled(text)) return finish('cancelled', '已取消', hcFirstLine(text, 170) || '操作已取消');
      if (hcFirstLineLooksFailure(hcFirstLine(text))) return finish('error', '失败', hcFirstLine(text, 170) || '执行失败');
      return finish('ok', '已完成', text ? hcFirstLine(text, 170) : '执行完成（无文本输出）');
    }

    function HerdrToolView(props) {
      var expandState = useState(false);
      var expanded = !!expandState[0];
      var setExpanded = expandState[1];
      var model;
      try {
        model = buildHerdrCard(props || {});
      } catch (e) {
        return h('div', {
          role: 'status',
          style: {
            border: '1px solid ' + HC.border, borderRadius: 10, padding: '8px 11px',
            background: HC.card, color: HC.dim, margin: '4px 0', fontSize: 12, lineHeight: '18px',
            fontFamily: 'inherit',
          },
        }, 'Herdr 工具调用（详情暂不可用）');
      }
      var tone = HC_TONES[model.status] || HC_TONES.preparing;
      function toggle() {
        setExpanded(function (v) { return !v; });
      }
      function open(e) {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        openPanel();
      }
      var facts = model.facts || [];
      var toggleButton = h('button', {
        type: 'button',
        'aria-expanded': expanded,
        title: expanded ? '收起详情' : '展开详情',
        onClick: toggle,
        style: {
          display: 'flex', alignItems: 'flex-start', gap: 10, flex: 1, minWidth: 0,
          margin: 0, padding: 0, border: 0, background: 'transparent', color: 'inherit',
          font: 'inherit', textAlign: 'left', cursor: 'pointer', outlineOffset: 2,
        },
      },
        h('span', {
          'aria-hidden': 'true',
          style: {
            flex: '0 0 auto', width: 24, height: 24, borderRadius: 7, display: 'inline-flex',
            alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 600,
            lineHeight: 1, color: tone.fg, background: tone.bg, border: '1px solid ' + tone.border,
            marginTop: 1,
          },
        }, model.glyph),
        h('span', { style: { flex: 1, minWidth: 0, display: 'block' } },
          h('span', { style: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', minWidth: 0 } },
            h('span', { style: { fontSize: 12, fontWeight: 600, lineHeight: '18px', color: HC.text, letterSpacing: 0.1 } }, model.title),
            h('span', {
              style: {
                display: 'inline-flex', alignItems: 'center', padding: '0 7px', height: 18,
                borderRadius: 9, border: '1px solid ' + tone.border, background: tone.bg,
                color: tone.fg, fontSize: 10.5, lineHeight: '16px', fontWeight: 500, whiteSpace: 'nowrap',
              },
            }, model.statusText),
          ),
          h('span', {
            title: model.summary,
            style: {
              display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2,
              overflow: 'hidden', marginTop: 2, fontSize: 12, lineHeight: '18px',
              color: model.status === 'error' ? HC.error : HC.dim, wordBreak: 'break-word', overflowWrap: 'anywhere',
            },
          }, model.summary),
        ),
        h('span', { 'aria-hidden': 'true', style: { flex: '0 0 auto', marginLeft: 2, color: HC.faint, fontSize: 10, lineHeight: '18px' } }, expanded ? '▴' : '▾'),
      );
      var details = null;
      if (expanded) {
        var factNodes = [];
        for (var i = 0; i < facts.length; i++) {
          factNodes.push(h('div', { key: 'k' + i, style: { color: HC.faint, fontSize: 11.5, lineHeight: '18px', whiteSpace: 'nowrap' } }, facts[i][0]));
          factNodes.push(h('div', { key: 'v' + i, style: { color: HC.text, fontSize: 12, lineHeight: '18px', wordBreak: 'break-word', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' } }, facts[i][1]));
        }
        var rawBlocks = [];
        if (model.rawText) {
          rawBlocks.push(h('div', { key: 'rtext', style: { marginTop: 10 } },
            h('div', { style: { fontSize: 11, color: HC.faint, marginBottom: 4, letterSpacing: 0.2 } }, '结果原文'),
            h('pre', {
              style: {
                margin: 0, padding: '7px 9px', borderRadius: 7, background: HC.inset,
                border: '1px solid ' + HC.borderSoft, color: HC.text, fontFamily: HC.mono,
                fontSize: 11, lineHeight: 1.55, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                overflowWrap: 'anywhere', maxHeight: 240, overflow: 'auto',
              },
            }, hcClip(model.rawText, 4000)),
          ));
        }
        if (model.rawArgs) {
          rawBlocks.push(h('div', { key: 'rargs', style: { marginTop: 10 } },
            h('div', { style: { fontSize: 11, color: HC.faint, marginBottom: 4, letterSpacing: 0.2 } }, '调用参数'),
            h('pre', {
              style: {
                margin: 0, padding: '7px 9px', borderRadius: 7, background: HC.inset,
                border: '1px solid ' + HC.borderSoft, color: HC.dim, fontFamily: HC.mono,
                fontSize: 11, lineHeight: 1.55, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                overflowWrap: 'anywhere', maxHeight: 200, overflow: 'auto',
              },
            }, hcClip(model.rawArgs, 2400)),
          ));
        }
        details = h('div', { style: { borderTop: '1px solid ' + HC.borderSoft, margin: '0 10px', padding: '8px 0 10px' } },
          factNodes.length
            ? h('div', { style: { display: 'grid', gridTemplateColumns: 'max-content minmax(0, 1fr)', columnGap: 10, rowGap: 4, alignItems: 'start' } }, factNodes)
            : null,
          rawBlocks,
        );
      }
      return h('div', {
        'data-herdr-tool': model.toolName,
        'data-herdr-status': model.status,
        style: {
          margin: '4px 0', border: '1px solid ' + HC.border, borderRadius: 10,
          background: HC.card, color: HC.text, fontFamily: 'inherit', overflow: 'hidden',
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 6, padding: '7px 8px 7px 10px' } },
          toggleButton,
          h('button', {
            type: 'button',
            onClick: open,
            title: '打开 Herdr 协作面板',
            style: {
              flex: '0 0 auto', margin: 0, padding: '1px 6px', height: 20, borderRadius: 6,
              border: '1px solid ' + HC.borderSoft, background: 'transparent', color: HC.dim,
              font: 'inherit', fontSize: 10.5, lineHeight: '16px', whiteSpace: 'nowrap',
              cursor: 'pointer', outlineOffset: 2,
            },
          }, '打开面板'),
        ),
        details,
      );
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
      ['herdr_dispatch', 'herdr_tasks', 'herdr_agents', 'herdr_read', 'herdr_respond', 'herdr_server', 'herdr_workstation', 'herdr_board', 'herdr_inbox'].forEach(function (toolName) {
        try {
          ctx.slots.inject('tool.call.toolview', function () {
            return ctx.slots.register({ name: 'tool.call.toolview', key: toolName }, HerdrToolView);
          });
        } catch (e) { console.error('[herdr] 注册 toolview 失败：' + toolName, e); }
      });
    }

    exports.apply = apply;
    exports.inject = ['slots', 'layout'];
    exports.__internal = {
      HerdrPanel: HerdrPanel, api: api, buildHerdrCard: buildHerdrCard, HerdrToolView: HerdrToolView,
      buildActionItems: buildActionItems, teamView: teamView, acceptanceCommand: acceptanceCommand,
      inboxSummaryText: inboxSummaryText, formatClock: formatClock, taskStatusLabel: taskStatusLabel,
      taskTitleLabel: taskTitleLabel, PANEL_PADDING: PANEL_PADDING,
    };
    return module.exports;
  },
});
