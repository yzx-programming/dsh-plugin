window.__ModuleLoader__.load({
  id: 'dsh-plugin-dock',
  factory: req => {
    const module = { exports: {} }
    const loadModule = req

    const escapeHtml = value =>
      String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    const escapeAttr = value => escapeHtml(value)

    // ---------------------------------------------------------------------
    // 常量与小工具
    // ---------------------------------------------------------------------

    const STORE_KEY = 'dsh-plugin-dock:v1'
    /** 侧栏工作区筛选：{ labels: string[] }，空数组 = 全部展示。 */
    const WS_STORE_KEY = 'dsh-plugin-dock:ws-filter:v1'
    /** 宿主侧栏的插件座位：一个条目就是一个可被 layout.selectPanel 打开的页面。 */
    const PANEL_SLOT = 'sidebar.panellist'
    const EDGE = 8
    const NUDGE = 8
    const CHIP_DRAG_SLOP = 4
    const LIMIT_ALL = 99

    const DEFAULT_STATE = {
      pos: null,
      collapsed: true,
      dir: 'h',
      limit: 4,
      order: [],
      hideNav: true,
      groupByDate: true,
      accordion: true,
      recentOnly: true,
      pinned: [],
    }

    const clamp = (value, lo, hi) => Math.min(Math.max(value, lo), hi)

    const readState = storage => {
      try {
        const raw = storage.getItem(STORE_KEY)
        if (raw === null || raw === '') return { ...DEFAULT_STATE }
        const data = JSON.parse(raw)
        if (data === null || typeof data !== 'object') return { ...DEFAULT_STATE }
        const pos =
          data.pos && Number.isFinite(data.pos.left) && Number.isFinite(data.pos.top)
            ? { left: Math.round(data.pos.left), top: Math.round(data.pos.top) }
            : null
        return {
          pos,
          collapsed: typeof data.collapsed === 'boolean' ? data.collapsed : DEFAULT_STATE.collapsed,
          dir: data.dir === 'v' ? 'v' : 'h',
          limit: Number.isFinite(data.limit) ? clamp(Math.round(data.limit), 1, LIMIT_ALL) : DEFAULT_STATE.limit,
          order: Array.isArray(data.order) ? data.order.filter(id => typeof id === 'string') : [],
          hideNav: typeof data.hideNav === 'boolean' ? data.hideNav : DEFAULT_STATE.hideNav,
          groupByDate: typeof data.groupByDate === 'boolean' ? data.groupByDate : DEFAULT_STATE.groupByDate,
          accordion: typeof data.accordion === 'boolean' ? data.accordion : DEFAULT_STATE.accordion,
          recentOnly: typeof data.recentOnly === 'boolean' ? data.recentOnly : DEFAULT_STATE.recentOnly,
          pinned: Array.isArray(data.pinned) ? data.pinned.filter(id => typeof id === 'string' && id !== '') : [],
        }
      } catch {
        return { ...DEFAULT_STATE }
      }
    }

    const writeState = (storage, state) => {
      try {
        storage.setItem(
          STORE_KEY,
          JSON.stringify({
            pos: state.pos,
            collapsed: state.collapsed,
            dir: state.dir,
            limit: state.limit,
            order: state.order,
            hideNav: state.hideNav,
            groupByDate: state.groupByDate,
            accordion: state.accordion,
            recentOnly: state.recentOnly,
            pinned: state.pinned,
          }),
        )
      } catch {
        /* 隐私模式：不持久化，功能照旧 */
      }
    }

    /** 已保存顺序 → 当前真实存在的入口顺序；消失的丢弃，新出现的补到末尾。 */
    const normalizeOrder = (panels, saved) => {
      const alive = new Set(panels.map(panel => panel.id))
      const out = []
      for (const id of saved) if (alive.has(id) && !out.includes(id)) out.push(id)
      for (const panel of panels) if (!out.includes(panel.id)) out.push(panel.id)
      return out
    }

    // ---------------------------------------------------------------------
    // 图标（一律 currentColor，避免和主题打架）
    // ---------------------------------------------------------------------

    const ICON = {
      grip: '<svg viewBox="0 0 8 14" aria-hidden="true"><circle cx="2" cy="2" r="1.1"/><circle cx="6" cy="2" r="1.1"/><circle cx="2" cy="7" r="1.1"/><circle cx="6" cy="7" r="1.1"/><circle cx="2" cy="12" r="1.1"/><circle cx="6" cy="12" r="1.1"/></svg>',
      chevronDown: '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.6 4.4 6 7.8l3.4-3.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      chevronUp: '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.6 7.6 6 4.2l3.4 3.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      more: '<svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="2.5" cy="6" r="1.1"/><circle cx="6" cy="6" r="1.1"/><circle cx="9.5" cy="6" r="1.1"/></svg>',
      grid: '<svg viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="1.5" width="3.6" height="3.6" rx="1"/><rect x="6.9" y="1.5" width="3.6" height="3.6" rx="1"/><rect x="1.5" y="6.9" width="3.6" height="3.6" rx="1"/><rect x="6.9" y="6.9" width="3.6" height="3.6" rx="1"/></svg>',
      check: '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.4 6.4 4.9 8.9 9.6 3.4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      plus: '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M6 2.2v7.6M2.2 6h7.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
      expand: '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.4 2.4h-2v7.2h7.2v-2M7.6 2.4h2v2M5.2 6.8l4.4-4.4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      star: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5l1.8 3.6 4 .6-2.9 2.8.7 4L8 10.6l-3.6 1.9.7-4L2.2 5.7l4-.6z"/></svg>',
    }

    const CSS_TEXT = `
html[data-dpd-hide-nav] .dcu-sb-pinned-section,
html[data-dpd-hide-nav] .dcu-sb-more-section,
html[data-dpd-hide-nav] .dcu-sb-accordion,
html[data-dpd-hide-nav] .dcu-sb-footer-row,
html[data-dpd-hide-nav] .dcu-sb-panel-row{display:none!important}
/* 「新会话」也搬进坞里了：整条导航一起收走，侧栏只剩任务/频道 + 工作区树。
   不同版本结构不同，三个选择器都留着，谁命中谁生效。 */
html[data-dpd-hide-nav] .dcu-sidebar-nav-root,
html[data-dpd-hide-nav] .wtg9ga_newSessionRow,
html[data-dpd-hide-nav] .dcu-sb-new-session-row{display:none!important}
/* Emphasize the native running spinner; leave other states in host colors. */
[role="tree"] [data-row-key^="session:"] svg[data-state="ongoing"] > g > circle:last-child{
  stroke:light-dark(#1768c8,#66b5ff)!important;stroke-width:3!important
}
/* Date folders are a visual projection; native rows stay in their React-owned wrappers. */
[data-dpd-date-layout]{display:flex;flex-direction:column}
[data-dpd-date-order]{order:var(--dpd-date-order)}
[data-dpd-date-layout] [data-row-key^="session:"] :is([class$="_title"],[class*="_title "],[class$="_sessionTitle"],[class*="_sessionTitle "]){font-size:calc(12 * 1rem / 16)!important}
.dpd-date-head{display:flex;align-items:center;gap:5px;padding:4px 8px;margin:2px 0;
  width:100%;text-align:start;border:0;background:transparent;font:inherit;font-size:calc(13 * 1rem / 16);font-weight:600;
  color:var(--dsw-alias-label-secondary,#757b84);cursor:pointer;border-radius:6px;
  padding-inline-start:calc(var(--dsh-workspace-indent,0px) + var(--dsh-sidebar-row-padding,8px) + 8px);user-select:none}
.dpd-date-head:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.10))}
.dpd-date-arrow,.dpd-date-folder{display:grid;place-items:center;width:12px;height:12px;flex:none}
.dpd-date-arrow svg,.dpd-date-folder svg{width:12px;height:12px;fill:none;stroke:currentColor;stroke-width:1.5}
.dpd-date-head[aria-expanded="false"] .dpd-date-arrow svg{transform:rotate(-90deg)}
[data-dpd-date-hide]{display:none!important}
.dpd-date-loader{display:block;width:100%;text-align:start;border:0;background:transparent;font:inherit;
  font-size:calc(12 * 1rem / 16);color:var(--dsw-alias-label-secondary,#757b84);cursor:pointer;
  border-radius:6px;padding:4px var(--dsh-sidebar-row-padding,8px);
  padding-inline-start:calc(var(--dsh-workspace-indent,0px) + var(--dsh-sidebar-row-padding,8px) + 20px);
  user-select:none;opacity:.85}
.dpd-date-loader:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.10));opacity:1}
.dpd-date-loader[data-busy]{cursor:progress}
.dpd{position:fixed;z-index:240;left:300px;top:12px;display:flex;align-items:center;gap:2px;padding:3px;
  border:1px solid var(--dsw-alias-border-l1,#d1d5db);border-radius:999px;
  background:color-mix(in srgb,var(--dsw-alias-bg-overlay,#fff) 94%,transparent);
  box-shadow:0 2px 10px rgba(17,24,39,.12);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);
  -webkit-app-region:no-drag;color:var(--dsw-alias-label-primary,#111827);
  font:600 12px/1 Inter,system-ui,-apple-system,"Segoe UI",sans-serif;user-select:none;max-width:calc(100vw - 16px)}
.dpd[data-dir=v]{flex-direction:column;align-items:stretch;border-radius:14px;gap:1px;box-sizing:border-box;max-height:calc(100vh - 16px)}
.dpd[data-wrap="1"]{border-radius:18px;align-items:center}
.dpd button{font:inherit;color:inherit;-webkit-app-region:no-drag}
.dpd.is-dragging{box-shadow:0 12px 30px rgba(17,24,39,.24);opacity:.97}
.dpd.is-dragging .dpd-grip{cursor:grabbing}
.dpd-grip{display:grid;width:16px;height:28px;flex:none;place-items:center;border-radius:999px;
  color:var(--dsw-alias-label-secondary,#6b7280);background:transparent;cursor:grab;touch-action:none}
.dpd[data-dir=v] .dpd-grip{width:100%;height:16px;margin-top:2px}
.dpd-grip svg{width:8px;height:14px;fill:currentColor}
.dpd[data-dir=v] .dpd-grip svg{width:14px;height:8px;transform:rotate(90deg)}
.dpd-grip:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(15,23,42,.06));color:var(--dsw-alias-label-primary,#111827)}
.dpd-grip:focus-visible,.dpd button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#111827);outline-offset:2px}
.dpd-expand,.dpd-ws{display:flex;align-items:center;gap:6px;height:28px;max-width:220px;padding:0 10px;border:0;
  border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);cursor:pointer;white-space:nowrap}
.dpd-expand:hover,.dpd-ws:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(15,23,42,.06));color:var(--dsw-alias-label-primary,#111827)}
.dpd-expand-label,.dpd-ws-label{overflow:hidden;text-overflow:ellipsis}
.dpd-badge{min-width:16px;height:16px;padding:0 4px;border-radius:999px;display:grid;place-items:center;
  background:var(--dsw-alias-bg-layer-2,rgba(15,23,42,.08));color:var(--dsw-alias-label-secondary,#6b7280);font-size:10px;font-weight:700}
.dpd-expand svg,.dpd-ws svg{width:12px;height:12px;flex:none;opacity:.7}
.dpd[data-dir=v] .dpd-ws{max-width:none}
.dpd-chips{display:flex;align-items:center;gap:2px;min-width:0;flex:0 1 auto;flex-wrap:wrap;row-gap:2px;align-content:center}
.dpd[data-dir=v] .dpd-chips{flex-direction:column;align-items:stretch;gap:1px;flex-wrap:nowrap;flex:1 1 auto;min-height:0;overflow-y:auto;align-content:normal}
.dpd[data-dir=v] .dpd-chip{flex-shrink:0}
.dpd-chip{height:28px;max-width:132px;padding:0 8px;border:0;border-radius:999px;background:transparent;
  color:var(--dsw-alias-label-secondary,#6b7280);cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  touch-action:none;transition:background .12s ease,color .12s ease}
.dpd-chip.dpd-new{display:flex;align-items:center;gap:5px;color:var(--dsw-alias-label-primary,#111827);font-weight:700}
.dpd-chip.dpd-new svg{width:11px;height:11px;flex:none;opacity:.85}
.dpd[data-dir=v] .dpd-chip.dpd-new{justify-content:flex-start}
.dpd-chip:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(15,23,42,.06));color:var(--dsw-alias-label-primary,#111827)}
.dpd-chip.is-active{background:var(--dsw-alias-label-primary,#111827);color:var(--dsw-alias-bg-base,#fff)}
.dpd-chip.is-dragging{opacity:.35}
.dpd-chip.is-drop-before{box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary,#2563eb)}
.dpd[data-dir=v] .dpd-chip{max-width:none;text-align:left}
.dpd[data-dir=v] .dpd-chip.is-drop-before{box-shadow:inset 0 2px 0 var(--dsw-alias-brand-primary,#2563eb)}
.dpd-chip.is-drop-after{box-shadow:inset -2px 0 0 var(--dsw-alias-brand-primary,#2563eb)}
.dpd[data-dir=v] .dpd-chip.is-drop-after{box-shadow:inset 0 -2px 0 var(--dsw-alias-brand-primary,#2563eb)}
.dpd-icon{display:grid;width:26px;height:28px;flex:none;place-items:center;border:0;border-radius:999px;
  background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);cursor:pointer;position:relative}
.dpd-icon:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(15,23,42,.06));color:var(--dsw-alias-label-primary,#111827)}
.dpd-icon svg{width:12px;height:12px;fill:currentColor}
.dpd-icon.is-open{background:var(--dsw-alias-interactive-bg-hover,rgba(15,23,42,.06));color:var(--dsw-alias-label-primary,#111827)}
.dpd-icon[data-act=more]{width:30px;gap:3px;grid-auto-flow:column}
.dpd-icon[data-act=more] span{font-size:10px;font-weight:700}
.dpd-menu{position:absolute;top:calc(100% + 6px);left:0;box-sizing:border-box;min-width:min(210px,calc(100vw - 16px));max-width:calc(100vw - 16px);max-height:min(calc(100vh - 16px),70vh,420px);overflow:auto;
  padding:6px;display:flex;flex-direction:column;gap:2px;border-radius:12px;
  border:1px solid var(--dsw-alias-border-l1,#e5e7eb);background:var(--dsw-alias-bg-overlay,#fff);
  box-shadow:0 12px 30px rgba(17,24,39,.18),inset 0 0 0 100px color-mix(in srgb,var(--dsw-alias-bg-base,#fff) 92%,transparent);
  backdrop-filter:blur(18px) saturate(1.5);-webkit-backdrop-filter:blur(18px) saturate(1.5);z-index:241}
.dpd-menu-label{padding:6px 8px 2px;font-size:10px;font-weight:700;letter-spacing:.04em;
  color:var(--dsw-alias-label-tertiary,#9ca3af);text-transform:uppercase}
.dpd-menu-item{display:flex;align-items:center;gap:8px;height:30px;padding:0 8px;border:0;border-radius:8px;
  background:transparent;color:var(--dsw-alias-label-primary,#111827);font-size:12px;font-weight:600;
  text-align:left;white-space:nowrap;cursor:pointer}
.dpd-menu-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(15,23,42,.06))}
.dpd-menu-item svg{width:12px;height:12px;flex:none;opacity:.75;fill:currentColor}
.dpd-menu-item.is-active{background:var(--dsw-alias-interactive-bg-active,rgba(15,23,42,.1))}
.dpd-menu-item .dpd-menu-dot{width:6px;height:6px;border-radius:999px;background:var(--dsw-alias-brand-primary,#2563eb);flex:none}
.dpd-menu-meta{margin-left:auto;color:var(--dsw-alias-label-tertiary,#9ca3af);font-size:11px;font-weight:500}
.dpd-menu-row{display:flex;gap:2px;padding:2px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(15,23,42,.05))}
.dpd-menu-row button{flex:1;height:26px;border:0;border-radius:6px;background:transparent;
  color:var(--dsw-alias-label-secondary,#6b7280);font-size:11px;font-weight:700;cursor:pointer}
.dpd-menu-row button.is-active{background:var(--dsw-alias-bg-overlay,#fff);color:var(--dsw-alias-label-primary,#111827);
  box-shadow:0 1px 2px rgba(17,24,39,.14)}
.dpd-menu-check{display:flex;align-items:center;gap:8px;height:30px;padding:0 8px;border-radius:8px;cursor:pointer;font-size:12px;font-weight:600}
.dpd-menu-check:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(15,23,42,.06))}
.dpd-box{width:14px;height:14px;flex:none;display:grid;place-items:center;border-radius:4px;
  border:1.5px solid var(--dsw-alias-border-l2,#d1d5db);color:var(--dsw-alias-bg-base,#fff)}
.dpd-box.is-on{background:var(--dsw-alias-brand-primary,#2563eb);border-color:var(--dsw-alias-brand-primary,#2563eb)}
.dpd-box svg{width:9px;height:9px}
.dpd-hint{padding:4px 8px 6px;font-size:11px;font-weight:500;line-height:1.45;color:var(--dsw-alias-label-tertiary,#9ca3af);white-space:normal}

/* 侧栏「工作区」标题 → 多选下拉触发器 */
.GAkraW_sectionLabel.dpd-ws-trigger{cursor:pointer;border-radius:6px;padding:1px 5px;margin-left:-5px;
  outline:none;color:var(--dsw-alias-label-primary,#111827)}
.GAkraW_sectionLabel.dpd-ws-trigger:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(15,23,42,.06))}
.GAkraW_sectionLabel.dpd-ws-trigger:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#111827);outline-offset:1px}
.GAkraW_sectionLabel.dpd-ws-trigger::after{content:"▾";margin-left:3px;font-size:10px;opacity:.5}
.GAkraW_sectionLabel.dpd-ws-trigger[data-dpd-ws-badge]:not([data-dpd-ws-badge=""]){color:var(--dsw-alias-brand-primary,#111827)}
.GAkraW_sectionLabel.dpd-ws-trigger[data-dpd-ws-badge]:not([data-dpd-ws-badge=""])::after{content:attr(data-dpd-ws-badge) " ▾";opacity:.8}
.dpd-ws-menu{position:fixed;z-index:260;min-width:180px;max-width:260px;padding:5px;
  border:1px solid var(--dsw-alias-border-l1,#d1d5db);border-radius:12px;
  background:color-mix(in srgb,var(--dsw-alias-bg-base,#fff) 97%,transparent);
  box-shadow:0 12px 30px rgba(17,24,39,.18);backdrop-filter:blur(18px) saturate(1.5);-webkit-backdrop-filter:blur(18px) saturate(1.5);
  color:var(--dsw-alias-label-primary,#111827);font:500 12px/1.4 Inter,system-ui,-apple-system,"Segoe UI",sans-serif;
  user-select:none;max-height:min(60vh,420px);overflow:auto;-webkit-app-region:no-drag}
.dpd-ws-item{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:0;border-radius:8px;
  background:transparent;color:inherit;font:inherit;cursor:pointer;text-align:left}
.dpd-ws-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(15,23,42,.06))}
.dpd-ws-box{display:grid;place-items:center;width:14px;height:14px;flex:none;box-sizing:border-box;
  border:1.5px solid var(--dsw-alias-border-l2,#d1d5db);border-radius:4px;color:#fff}
.dpd-ws-box svg{width:10px;height:10px}
.dpd-ws-item.is-checked .dpd-ws-box{background:var(--dsw-alias-brand-primary,#111827);border-color:transparent}
.dpd-ws-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dpd-ws-sep{height:1px;margin:5px 4px;background:var(--dsw-alias-border-l1,#e5e7eb)}
.dpd-ws-hint{padding:6px 8px 2px;font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary,#9ca3af)}
.dpd-ws-empty{padding:8px;font-size:11px;color:var(--dsw-alias-label-tertiary,#9ca3af)}
[data-dpd-ws-hide]{display:none!important}
/* 收藏会话 */
.dpd-pin{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:none;
  border:0;padding:0;margin-inline-start:2px;background:transparent;border-radius:4px;cursor:pointer;
  color:var(--dsw-alias-label-tertiary,#9ca3af);opacity:.45;transition:opacity .12s}
[data-row-key^="session:"]:hover .dpd-pin{opacity:1}
.dpd-pin.is-pinned{opacity:1;color:#f59e0b}
.dpd-pin:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.15))}
.dpd-pin svg{display:block}
.dpd-pinned-head{display:flex;align-items:center;gap:5px;padding:3px 8px;margin:2px 0;
  width:100%;text-align:start;border:0;background:transparent;font:inherit;
  font-size:calc(11 * 1rem / 16);font-weight:700;letter-spacing:.03em;
  color:#f59e0b;cursor:default;
  padding-inline-start:calc(var(--dsh-workspace-indent,0px) + var(--dsh-sidebar-row-padding,8px) + 8px);
  user-select:none}
.dpd-pinned-head svg{width:11px;height:11px;fill:currentColor;flex:none}
`

    // ---------------------------------------------------------------------
    // 客户端插件骨架
    // ---------------------------------------------------------------------

    module.exports.inject = ['layout', 'sessions', 'slots', 'contextMenus']

    module.exports.apply = ctx => {
      // 注入名不能保证一定存在（版本差异），统一走容错读取。
      const service = name => {
        try {
          const value = typeof ctx.get === 'function' ? ctx.get(name) : undefined
          return value ?? ctx[name]
        } catch {
          return undefined
        }
      }

      const storage = window.localStorage
      const state = readState(storage)
      const ui = { menu: null, dragChip: null, pendingChip: null }
      let mounted = false
      let root = null
      let styleEl = null
      let seatObserver = null
      let dragging = null
      let suppressClick = false
      let lastDropMark = null
      let panels = []
      let currentPanelId = null
      let order = []
      // 工作区筛选
      let wsSelected = []
      let wsMenu = null
      let wsObserver = null
      let wsTarget = null
      let wsTimer = null
      let wsFrame = null
      let wsPending = false

      // -------------------------------------------------------------------
      // 数据读取
      // -------------------------------------------------------------------

      const panelLabel = entry => {
        const options = entry?.options ?? {}
        let label = options.label
        try {
          if (typeof label === 'function') label = label()
        } catch {
          label = undefined
        }
        if (typeof label === 'string' && label.trim() !== '') return label.trim()
        const id = options.id ?? entry?.id
        return typeof id === 'string' ? id : ''
      }

      // slots 服务在不同加载顺序下可能只挂在 ctx.get('slots') 上，两种取法都试。
      const slotsService = () => {
        const direct = ctx.slots
        if (direct !== undefined && direct !== null && typeof direct.entriesOfSlot === 'function') return direct
        const fetched = service('slots')
        if (fetched !== undefined && fetched !== null && typeof fetched.entriesOfSlot === 'function') return fetched
        return null
      }

      const readPanels = () => {
        let entries = []
        try {
          entries = slotsService()?.entriesOfSlot?.(PANEL_SLOT) ?? []
        } catch {
          entries = []
        }
        const seen = new Set()
        const out = []
        for (const entry of entries) {
          const options = entry?.options ?? {}
          const id = typeof options.id === 'string' ? options.id : typeof entry?.id === 'string' ? entry.id : null
          if (id === null || seen.has(id)) continue
          seen.add(id)
          out.push({
            id,
            label: panelLabel(entry) || id,
            order: Number.isFinite(options.order) ? options.order : 0,
          })
        }
        out.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        return out
      }

      const readActivePanelId = () => {
        try {
          return service('layout')?.panelInfo?.getSnapshot?.()?.activePanelId ?? null
        } catch {
          return null
        }
      }

      // -------------------------------------------------------------------
      // 位置：默认贴在内容区左上角，拖动后记住，双击复位
      // -------------------------------------------------------------------

      const chromeTop = () => {
        try {
          const styles = getComputedStyle(document.documentElement)
          const raw = styles.getPropertyValue('--dsh-frame-chrome-top') || styles.getPropertyValue('--dsh-frame-top-clearance')
          const value = Number.parseFloat(raw)
          return Number.isFinite(value) ? value : 0
        } catch {
          return 0
        }
      }

      const seatPosition = () => {
        let left = 300
        try {
          // 导航被接管后 `.dcu-sb-root` 是 display:none，量不到宽度，逐级往外退。
          const candidates = ['.dcu-sb-root', '.dcu-sidebar-nav-root', '.mP3x-q_sidebarCol']
          for (const selector of candidates) {
            const rect = document.querySelector(selector)?.getBoundingClientRect?.()
            if (rect && rect.width > 0 && rect.right < window.innerWidth - 80) {
              left = rect.right + 12
              break
            }
          }
        } catch {}
        return { left, top: chromeTop() + 12 }
      }

      const measure = () => ({ width: root.offsetWidth || 200, height: root.offsetHeight || 36 })

      const clampPosition = pos => {
        const size = measure()
        const width = size.width
        const height = size.height
        return {
          left: clamp(pos.left, EDGE, Math.max(EDGE, window.innerWidth - width - EDGE)),
          top: clamp(pos.top, EDGE, Math.max(EDGE, window.innerHeight - height - EDGE)),
        }
      }

      const applyPosition = pos => {
        if (root === null) return
        root.style.left = `${pos.left}px`
        root.style.top = `${pos.top}px`
        placeDockMenu()
      }

      const ensureSeat = () => {
        if (root === null) return
        if (state.pos === null) applyPosition(clampPosition(seatPosition()))
        else applyPosition(clampPosition(state.pos))
      }

      const persist = () => writeState(storage, state)

      const applyNavMode = () => {
        const html = document.documentElement
        // 一个入口都没读到时绝不隐藏宿主侧栏，否则用户就没有别的路进插件页了。
        if (state.hideNav) html.setAttribute('data-dpd-hide-nav', '')
        else html.removeAttribute('data-dpd-hide-nav')
      }

      // -------------------------------------------------------------------
      // 渲染
      // -------------------------------------------------------------------

      const chipHtml = (panel, active) =>
        `<button type="button" class="dpd-chip${active ? ' is-active' : ''}" data-act="chip" data-id="${escapeAttr(panel.id)}"` +
        ` data-chip="${escapeAttr(panel.id)}" title="${escapeAttr(panel.label)}（按住拖动可排序）"` +
        `${active ? ' aria-current="page"' : ''}>${escapeHtml(panel.label)}</button>`

      /** 「新会话」从侧栏搬过来：优先点宿主那颗按钮，保证和原生行为完全一致。 */
      const newSession = () => {
        try {
          const host = document.querySelector('.dcu-sb-new-session-row')
          if (host instanceof HTMLElement) {
            host.click()
            return
          }
          const uiWorkspace = service('uiWorkspace')
          if (typeof uiWorkspace?.startSession === 'function') uiWorkspace.startSession()
        } catch (error) {
          console.warn('[plugin-dock] new session failed:', error)
        }
      }

      const menuItemHtml = (id, label, meta, active) =>
        `<button type="button" class="dpd-menu-item${active ? ' is-active' : ''}" data-act="${id}">` +
        `${active ? '<span class="dpd-menu-dot"></span>' : ''}<span>${escapeHtml(label)}</span>` +
        `${meta ? `<span class="dpd-menu-meta">${escapeHtml(meta)}</span>` : ''}</button>`

      const renderMenus = visiblePlugins => {
        if (ui.menu === null) return ''
        if (ui.menu === 'more') {
          const hiddenIds = order.slice(visiblePlugins)
          if (hiddenIds.length === 0) return ''
          const byId = new Map(panels.map(panel => [panel.id, panel]))
          const rows = hiddenIds
            .map(id => byId.get(id))
            .filter(Boolean)
            .map(panel => menuItemHtml('more-pick', panel.label, panel.id === currentPanelId ? '当前' : '', panel.id === currentPanelId))
            .map((html, index) => html.replace('data-act="more-pick"', `data-act="more-pick" data-id="${escapeAttr(hiddenIds[index])}"`))
            .join('')
          return (
            `<div class="dpd-menu" role="menu"><div class="dpd-menu-label">还有 ${hiddenIds.length} 个没展示</div>` +
            `<button type="button" class="dpd-menu-item" data-act="limit" data-value="${LIMIT_ALL}">` +
            `${ICON.expand}<span>全部展开</span><span class="dpd-menu-meta">显示所有插件</span></button>` +
            `<div class="dpd-menu-label">未展示的插件</div>${rows}` +
            `<div class="dpd-hint">按住 chip 左右拖动即可调整顺序</div></div>`
          )
        }
        const limits = [3, 4, 5]
        const limitButtons =
          limits
            .map(n => `<button type="button" data-act="limit" data-value="${n}" class="${state.limit === n ? 'is-active' : ''}">${n}</button>`)
            .join('') +
          `<button type="button" data-act="limit" data-value="${LIMIT_ALL}" class="${state.limit >= LIMIT_ALL ? 'is-active' : ''}">全部</button>`
        return (
          `<div class="dpd-menu" role="menu">` +
          `<div class="dpd-menu-label">布局</div>` +
          `<div class="dpd-menu-row"><button type="button" data-act="dir" data-value="h" class="${state.dir === 'h' ? 'is-active' : ''}">横向</button>` +
          `<button type="button" data-act="dir" data-value="v" class="${state.dir === 'v' ? 'is-active' : ''}">竖向</button></div>` +
          `<div class="dpd-menu-label">常驻数量（含新会话）</div><div class="dpd-menu-row">${limitButtons}</div>` +
          `<div class="dpd-menu-label">侧栏</div>` +
          `<div class="dpd-menu-check" data-act="hidenav" role="checkbox" aria-checked="${state.hideNav}">` +
          `<span class="dpd-box${state.hideNav ? ' is-on' : ''}">${state.hideNav ? '<svg viewBox="0 0 10 10"><path d="M2 5.2 4.2 7.4 8 3.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>' : ''}</span>` +
          `<span>接管左侧插件区</span></div>` +
          `<div class="dpd-menu-check" data-act="dates" role="checkbox" aria-checked="${state.groupByDate}">` +
          `<span class="dpd-box${state.groupByDate ? ' is-on' : ''}">${state.groupByDate ? '<svg viewBox="0 0 10 10"><path d="M2 5.2 4.2 7.4 8 3.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>' : ''}</span>` +
          `<span>会话按日期分组</span></div>` +
          `<div class="dpd-menu-check" data-act="recent" role="checkbox" aria-checked="${state.recentOnly}">` +
          `<span class="dpd-box${state.recentOnly ? ' is-on' : ''}">${state.recentOnly ? '<svg viewBox="0 0 10 10"><path d="M2 5.2 4.2 7.4 8 3.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>' : ''}</span>` +
          `<span>只显示近 7 天（更早按需展开）</span></div>` +
          `<div class="dpd-menu-check" data-act="accordion" role="checkbox" aria-checked="${state.accordion}">` +
          `<span class="dpd-box${state.accordion ? ' is-on' : ''}">${state.accordion ? '<svg viewBox="0 0 10 10"><path d="M2 5.2 4.2 7.4 8 3.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>' : ''}</span>` +
          `<span>手风琴展开（一次一个分区）</span></div>` +
          `<button type="button" class="dpd-menu-item" data-act="reset">重置位置</button>` +
          `</div>`
        )
      }

      /** 顶部中间还有 synapse 的「对话/会话地图」开关：坞不能压上去，超了就换行。 */
      const capWidth = () => {
        if (root === null) return
        if (state.collapsed) {
          root.style.removeProperty('max-width')
          return
        }
        const rect = root.getBoundingClientRect()
        const free = window.innerWidth - rect.left - 12
        let limit = free
        try {
          const switchRect = document.querySelector('.dsh-synapse-switch')?.getBoundingClientRect?.()
          if (switchRect && switchRect.width > 0 && switchRect.left > rect.left + 140) {
            limit = Math.min(limit, switchRect.left - rect.left - 10)
          }
        } catch {}
        root.style.maxWidth = `${Math.max(240, Math.round(limit))}px`
      }

      const composeDock = (ordered, limit, overflow) => {
        if (state.collapsed) {
          return (
            `<span class="dpd-grip" role="button" tabindex="0" aria-label="拖动插件坞" title="拖动；双击复位">${ICON.grip}</span>` +
            `<button type="button" class="dpd-expand" data-act="toggle" aria-expanded="false" title="展开插件坞">` +
            `<span class="dpd-expand-label">插件</span><span class="dpd-badge">${panels.length}</span>${ICON.chevronDown}</button>`
          )
        }
        return (
          `<span class="dpd-grip" role="button" tabindex="0" aria-label="拖动插件坞" title="拖动；双击复位">${ICON.grip}</span>` +
          `<div class="dpd-chips">` +
          `<button type="button" class="dpd-chip dpd-new" data-act="new" title="新会话（Ctrl+Alt+N）">${ICON.plus}<span>新会话</span></button>` +
          `${ordered
            .slice(0, limit)
            .map(panel => chipHtml(panel, panel.id === currentPanelId))
            .join('')}</div>` +
          (overflow > 0
            ? `<button type="button" class="dpd-icon${ui.menu === 'more' ? ' is-open' : ''}" data-act="more" aria-haspopup="menu" aria-expanded="${ui.menu === 'more'}" title="更多插件">${ICON.grid}<span>${overflow}</span></button>`
            : '') +
          `<button type="button" class="dpd-icon${ui.menu === 'opts' ? ' is-open' : ''}" data-act="opts" aria-haspopup="menu" aria-expanded="${ui.menu === 'opts'}" title="插件坞设置">${ICON.more}</button>` +
          `<button type="button" class="dpd-icon" data-act="toggle" aria-expanded="true" title="收起插件坞">${ICON.chevronUp}</button>` +
          renderMenus(limit)
        )
      }

      /** 放不下就少放一个（多出来的进「更多」），别把胶囊挤成两行。 */
      const fitLimit = (ordered, limit) => {
        if (state.collapsed || state.dir === 'v' || state.limit >= LIMIT_ALL) return limit
        let next = limit
        for (let guard = 0; guard < 16; guard += 1) {
          const chips = root.querySelector('.dpd-chips')
          if (chips === null || chips.offsetHeight <= 34 || next === 0) break
          next -= 1
          root.innerHTML = composeDock(ordered, next, ordered.length - next)
        }
        return next
      }

      // 菜单宽度是内容撑的，第一次测量有时还是旧宽度（换行/字体/父级 cap 都会改），
      // 所以量一次、摆一次、再量一次：第二轮用的是已经稳定下来的尺寸，不会压在坞上。
      const placeDockMenu = () => {
        const menu = root.querySelector('.dpd-menu')
        if (menu === null) return
        const dock = root.getBoundingClientRect()
        const rightEdge = window.innerWidth - EDGE
        const bottomEdge = window.innerHeight - EDGE
        for (let pass = 0; pass < 2; pass++) {
          const box = menu.getBoundingClientRect()
          let left = dock.left
          let top = dock.bottom + 6
          if (state.dir === 'v') {
            left = dock.right + EDGE
            if (left + box.width > rightEdge) left = dock.left - EDGE - box.width
            top = dock.top
          } else {
            if (left + box.width > rightEdge) left = dock.right - box.width
            if (top + box.height > bottomEdge && dock.top - 6 - box.height >= EDGE) top = dock.top - 6 - box.height
          }
          menu.style.left = `${clamp(left, EDGE, Math.max(EDGE, rightEdge - box.width)) - dock.left - root.clientLeft}px`
          menu.style.top = `${clamp(top, EDGE, Math.max(EDGE, bottomEdge - box.height)) - dock.top - root.clientTop}px`
        }
      }

      const render = () => {
        if (root === null) return
        const scrollTop = root.querySelector('.dpd-chips')?.scrollTop ?? 0
        panels = readPanels()
        currentPanelId = readActivePanelId()
        order = normalizeOrder(panels, state.order)
        if (order.join('|') !== state.order.join('|')) state.order = order

        const byId = new Map(panels.map(panel => [panel.id, panel]))
        const ordered = order.map(id => byId.get(id)).filter(panel => panel !== undefined)
        const limit = state.limit >= LIMIT_ALL ? ordered.length : Math.min(ordered.length, state.limit - 1)

        root.dataset.dir = state.collapsed ? 'h' : state.dir
        root.dataset.collapsed = String(state.collapsed)
        ensureSeat()
        capWidth()

        root.innerHTML = composeDock(ordered, limit, ordered.length - limit)
        const currentLimit = fitLimit(ordered, limit)
        if (ui.menu === 'more' && currentLimit === ordered.length) ui.menu = null
        ensureSeat()
        const chipList = root.querySelector('.dpd-chips')
        if (chipList) chipList.scrollTop = scrollTop
        // 真的换行了（「全部展开」那种）：换成圆角矩形，不要拉成一枚超长胶囊。
        if (!state.collapsed && state.dir !== 'v') {
          const chips = root.querySelector('.dpd-chips')
          if (chips !== null && chips.offsetHeight > 34) root.dataset.wrap = '1'
          else delete root.dataset.wrap
        } else {
          delete root.dataset.wrap
        }
        // 菜单也是这一轮才塞进去的，宽度要按新内容重新量。
        if (ui.menu !== null) {
          capWidth()
          placeDockMenu()
        }
      }

      // -------------------------------------------------------------------
      // 交互
      // -------------------------------------------------------------------

      const selectPanel = id => {
        try {
          const layout = service('layout')
          if (typeof layout?.selectPanel === 'function') layout.selectPanel(id)
        } catch (error) {
          console.warn('[plugin-dock] selectPanel failed:', error)
        }
        currentPanelId = id
        render()
      }

      const setCollapsed = collapsed => {
        state.collapsed = collapsed
        if (collapsed) ui.menu = null
        persist()
        render()
      }

      const onClick = event => {
        // 拖动排序结束后紧跟的那次 click 要吞掉，否则一松手就跳到别的页面。
        if (suppressClick) {
          suppressClick = false
          return
        }
        const target = event.target instanceof Element ? event.target.closest('[data-act]') : null
        if (target === null) return
        const act = target.dataset.act
        if (act === 'new') {
          newSession()
          return
        }
        if (act === 'toggle') {
          setCollapsed(!state.collapsed)
          return
        }
        if (act === 'more') {
          ui.menu = ui.menu === 'more' ? null : 'more'
          render()
          return
        }
        if (act === 'opts') {
          ui.menu = ui.menu === 'opts' ? null : 'opts'
          render()
          return
        }
        if (act === 'chip' || act === 'more-pick') {
          const id = target.dataset.id
          if (typeof id === 'string') {
            ui.menu = null
            selectPanel(id)
          }
          return
        }
        if (act === 'dir') {
          state.dir = target.dataset.value === 'v' ? 'v' : 'h'
          persist()
          render()
          return
        }
        if (act === 'limit') {
          const value = Number.parseInt(target.dataset.value ?? '', 10)
          if (Number.isFinite(value)) state.limit = clamp(value, 1, LIMIT_ALL)
          ui.menu = null
          persist()
          render()
          return
        }
        if (act === 'hidenav') {
          state.hideNav = !state.hideNav
          applyNavMode()
          persist()
          render()
          return
        }
        if (act === 'dates') {
          state.groupByDate = !state.groupByDate
          persist()
          applyDateGroups()
          render()
          return
        }
        if (act === 'recent') {
          state.recentOnly = !state.recentOnly
          loaders = new WeakMap()
          persist()
          applyDateGroups()
          render()
          return
        }
        if (act === 'accordion') {
          state.accordion = !state.accordion
          persist()
          render()
          if (state.accordion) settleAccordion(true)
          return
        }
        if (act === 'reset') {
          state.pos = null
          persist()
          ensureSeat()
          ui.menu = null
          render()
        }
      }

      const onDocumentPointerDown = event => {
        if (ui.menu === null || root === null) return
        if (event.target instanceof Node && root.contains(event.target)) return
        ui.menu = null
        render()
      }

      // ---- 整条拖动 --------------------------------------------------------

      const onGripPointerDown = event => {
        const grip = event.target instanceof Element ? event.target.closest('.dpd-grip') : null
        if (grip === null || event.button !== 0) return
        event.preventDefault()
        const rect = root.getBoundingClientRect()
        dragging = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top, moved: false, pos: null }
        root.classList.add('is-dragging')
        try {
          grip.setPointerCapture(event.pointerId)
        } catch {}
      }

      const onPointerMove = event => {
        if (trackChipDrag(event)) return
        if (dragging === null) return
        const dx = event.clientX - dragging.x
        const dy = event.clientY - dragging.y
        if (!dragging.moved && Math.hypot(dx, dy) < 3) return
        dragging.moved = true
        dragging.pos = clampPosition({ left: dragging.left + dx, top: dragging.top + dy })
        applyPosition(dragging.pos)
      }

      const onPointerUp = () => {
        if (ui.pendingChip !== null) {
          finishChipDrag()
          return
        }
        if (dragging === null) return
        const finished = dragging
        dragging = null
        root.classList.remove('is-dragging')
        if (finished.moved && finished.pos !== null) {
          state.pos = finished.pos
          persist()
        }
      }

      const onGripDoubleClick = event => {
        const grip = event.target instanceof Element ? event.target.closest('.dpd-grip') : null
        if (grip === null) return
        state.pos = null
        persist()
        ensureSeat()
      }

      const onGripKeyDown = event => {
        const grip = event.target instanceof Element ? event.target.closest('.dpd-grip') : null
        if (grip === null) return
        const step = { ArrowLeft: [-NUDGE, 0], ArrowRight: [NUDGE, 0], ArrowUp: [0, -NUDGE], ArrowDown: [0, NUDGE] }[event.key]
        if (step === undefined) return
        event.preventDefault()
        const rect = root.getBoundingClientRect()
        const pos = clampPosition({ left: rect.left + step[0], top: rect.top + step[1] })
        state.pos = pos
        applyPosition(pos)
        persist()
      }

      // ---- 拖动排序（指针事件） -------------------------------------------
      //   Chromium 里 `draggable` 的 <button> 基本拖不动，所以自己用 pointer 事件做：
      //   按下 chip → 移动超过 4px 才算开始拖 → elementFromPoint 找落点 → 松手提交顺序。

      const clearDropMarks = () => {
        lastDropMark = null
        root.querySelectorAll('.is-drop-before,.is-drop-after').forEach(el => {
          el.classList.remove('is-drop-before')
          el.classList.remove('is-drop-after')
        })
      }

      const chipAt = (x, y) => {
        const el = document.elementFromPoint(x, y)
        const chip = el instanceof Element ? el.closest('.dpd-chip[data-chip]') : null
        return chip instanceof HTMLElement ? chip : null
      }

      /** 指针落在目标 chip 的前半还是后半：横向看 X，竖向看 Y。 */
      const dropSideOf = (element, x, y) => {
        const rect = element.getBoundingClientRect()
        if (state.dir === 'v') return y < rect.top + rect.height / 2 ? 'before' : 'after'
        return x < rect.left + rect.width / 2 ? 'before' : 'after'
      }

      const commitReorder = (from, to, side) => {
        if (typeof to !== 'string' || from === null || from === to) return
        const next = order.filter(id => id !== from)
        const index = next.indexOf(to)
        if (index < 0) return
        next.splice(side === 'before' ? index : index + 1, 0, from)
        order = next
        state.order = next
        persist()
      }

      const onChipPointerDown = event => {
        if (event.button !== 0 || root === null) return
        const chip = event.target instanceof Element ? event.target.closest('.dpd-chip[data-chip]') : null
        if (chip === null || !(chip instanceof HTMLElement)) return
        ui.pendingChip = {
          id: chip.dataset.chip ?? null,
          el: chip,
          x: event.clientX,
          y: event.clientY,
          active: false,
          over: null,
          side: null,
        }
      }

      /** 返回 true 表示这次移动属于「拖 chip 排序」，不要再走整条坞的拖动。 */
      const trackChipDrag = event => {
        const pending = ui.pendingChip
        if (pending === null) return false
        if (!pending.active) {
          if (Math.hypot(event.clientX - pending.x, event.clientY - pending.y) < CHIP_DRAG_SLOP) return true
          pending.active = true
          pending.el.classList.add('is-dragging')
          root.classList.add('is-reordering')
          try {
            pending.el.setPointerCapture?.(event.pointerId)
          } catch {}
        }
        const over = chipAt(event.clientX, event.clientY)
        if (over === null || over === pending.el) return true
        const side = dropSideOf(over, event.clientX, event.clientY)
        if (pending.over === (over.dataset.chip ?? null) && pending.side === side) return true
        clearDropMarks()
        over.classList.add(side === 'before' ? 'is-drop-before' : 'is-drop-after')
        lastDropMark = { el: over, side }
        pending.over = over.dataset.chip ?? null
        pending.side = side
        return true
      }

      const finishChipDrag = () => {
        const pending = ui.pendingChip
        if (pending === null) return
        ui.pendingChip = null
        clearDropMarks()
        root.classList.remove('is-reordering')
        pending.el.classList.remove('is-dragging')
        if (!pending.active) return
        // 松手后浏览器还会补一次 click：吞掉它，别一拖就跳页。
        suppressClick = true
        setTimeout(() => {
          suppressClick = false
        }, 300)
        if (pending.over !== null && pending.side !== null) {
          commitReorder(pending.id, pending.over, pending.side)
          render()
        }
      }

      // ---- 外部变化 --------------------------------------------------------

      const onWindowResize = () => render()

      const mount = () => {
        if (mounted) return
        mounted = true
        for (const stale of document.querySelectorAll('.dpd, style[data-plugin-dock]')) stale.remove()

        styleEl = document.createElement('style')
        styleEl.dataset.pluginDock = ''
        styleEl.textContent = CSS_TEXT
        document.head.append(styleEl)

        root = document.createElement('div')
        root.className = 'dpd'
        root.setAttribute('role', 'toolbar')
        root.setAttribute('aria-label', '插件坞')
        document.body.append(root)

        // 先渲染成功再隐藏宿主侧栏：坞本身挂了也不会让用户丢掉插件入口。
        render()
        applyNavMode()

        root.addEventListener('click', onClick)
        root.addEventListener('pointerdown', onGripPointerDown)
        root.addEventListener('pointerdown', onChipPointerDown)
        root.addEventListener('dblclick', onGripDoubleClick)
        root.addEventListener('keydown', onGripKeyDown)
        window.addEventListener('pointermove', onPointerMove)
        window.addEventListener('pointerup', onPointerUp)
        window.addEventListener('pointercancel', onPointerUp)
        window.addEventListener('resize', onWindowResize)
        document.addEventListener('pointerdown', onDocumentPointerDown, true)
        attachSeatObserver()
        // 侧栏是 React 后挂的，挂载时可能还没有；稍后再试一次即可。
        setTimeout(attachSeatObserver, 1200)

        // codex-ui 更新/不可用时侧栏不存在，坞跟着隐藏，避免悬空。
        const sidebarCandidates = ['.dcu-sb-root', '.dcu-sidebar-nav-root', '.mP3x-q_sidebarCol']
        const syncVisibility = () => {
          if (root === null) return
          const present = sidebarCandidates.some(s => document.querySelector(s) !== null)
          root.style.display = present ? '' : 'none'
        }
        syncVisibility()
        const visObserver = new MutationObserver(syncVisibility)
        visObserver.observe(document.body, { childList: true, subtree: true })
        subscriptions.push(() => visObserver.disconnect())

        try {
          mountWsFilter()
        } catch (error) {
          console.warn('[plugin-dock] workspace filter failed:', error)
        }
      }

      /** 侧栏折叠/展开会改变宽度：自动吸附模式下让坞跟着走。 */
      const attachSeatObserver = () => {
        if (!mounted || seatObserver !== null || typeof ResizeObserver !== 'function') return
        const nav = document.querySelector('.dcu-sb-root')
        if (nav === null) return
        try {
          seatObserver = new ResizeObserver(() => {
            if (state.pos === null) ensureSeat()
          })
          seatObserver.observe(nav)
        } catch {
          seatObserver = null
        }
      }

      // -------------------------------------------------------------------
      // 工作区筛选：把侧栏「工作区」标题变成多选下拉
      //   侧栏由宿主插件渲染（React），所以这里只做两件不会打架的事：
      //   1. 给标题加 class/属性（不增删宿主的节点）；
      //   2. 给需要隐藏的分区打 data-dpd-ws-hide（属性，重渲染后由 observer 补回）。
      // -------------------------------------------------------------------

      const WS_TREE = '.GAkraW_list'
      const WS_LABEL = '.GAkraW_sectionHeader .GAkraW_sectionLabel'
      const WS_TARGET = '.GAkraW_root'

      const readWsFilter = () => {
        try {
          const raw = storage.getItem(WS_STORE_KEY)
          if (raw === null || raw === '') return []
          const data = JSON.parse(raw)
          const labels = Array.isArray(data) ? data : Array.isArray(data?.labels) ? data.labels : []
          return labels.filter(label => typeof label === 'string' && label !== '')
        } catch {
          return []
        }
      }

      /** 侧栏里当前渲染出来的工作区分区标题（顺序即显示顺序）。 */
      const wsLabels = () => {
        const list = document.querySelector(WS_TREE)
        if (list === null) return []
        const labels = []
        for (const child of Array.from(list.children)) {
          if (!child.classList.contains('dcu-ws-section')) continue
          const label = (child.querySelector('.dcu-ws-section-label')?.textContent ?? '').trim()
          if (label !== '' && !labels.includes(label)) labels.push(label)
        }
        return labels
      }

      const persistWsFilter = () => {
        try {
          storage.setItem(WS_STORE_KEY, JSON.stringify({ labels: wsSelected }))
        } catch {
          /* 隐私模式：不持久化 */
        }
      }

      /** 未选中的工作区：分区头 + 它后面紧跟的项目行一起藏掉。 */
      const applyWsFilter = () => {
        const list = document.querySelector(WS_TREE)
        if (list === null) return
        const active = wsSelected.length > 0
        let current = null
        let visible = true
        for (const child of Array.from(list.children)) {
          if (child.classList.contains('dcu-ws-section')) {
            current = (child.querySelector('.dcu-ws-section-label')?.textContent ?? '').trim()
            visible = !active || wsSelected.includes(current)
          } else if (current === null) {
            continue
          }
          if (visible) child.removeAttribute('data-dpd-ws-hide')
          else child.setAttribute('data-dpd-ws-hide', '1')
        }
      }

      const markWsTrigger = () => {
        const label = document.querySelector(WS_LABEL)
        if (label === null) return null
        if (!label.classList.contains('dpd-ws-trigger')) {
          label.classList.add('dpd-ws-trigger')
          label.setAttribute('role', 'button')
          label.setAttribute('tabindex', '0')
          label.setAttribute('title', '筛选工作区')
        }
        label.setAttribute('data-dpd-ws-badge', wsSelected.length > 0 ? ` ${wsSelected.length} 个` : '')
        label.setAttribute('aria-expanded', wsMenu === null ? 'false' : 'true')
        return label
      }

      const placeWsMenu = anchor => {
        if (wsMenu === null) return
        const rect = anchor.getBoundingClientRect()
        const box = wsMenu.getBoundingClientRect()
        let left = rect.left - 4
        left = Math.min(Math.max(left, EDGE), Math.max(EDGE, window.innerWidth - box.width - EDGE))
        let top = rect.bottom + 6
        if (top + box.height > window.innerHeight - EDGE) top = Math.max(EDGE, rect.top - box.height - 6)
        wsMenu.style.left = `${Math.round(left)}px`
        wsMenu.style.top = `${Math.round(top)}px`
      }

      const renderWsMenu = anchor => {
        if (wsMenu === null) return
        const labels = wsLabels()
        const all = wsSelected.length === 0
        const rows = labels.map(label => {
          const on = wsSelected.includes(label)
          return `<button type="button" class="dpd-ws-item${on ? ' is-checked' : ''}" data-ws="${escapeAttr(label)}" role="menuitemcheckbox" aria-checked="${on}"><span class="dpd-ws-box">${on ? ICON.check : ''}</span><span class="dpd-ws-name">${escapeHtml(label)}</span></button>`
        })
        wsMenu.innerHTML = `
          <button type="button" class="dpd-ws-item${all ? ' is-checked' : ''}" data-ws-all="1" role="menuitemcheckbox" aria-checked="${all}"><span class="dpd-ws-box">${all ? ICON.check : ''}</span><span class="dpd-ws-name">全部展示</span></button>
          ${labels.length > 0 ? '<div class="dpd-ws-sep"></div>' : ''}
          ${rows.join('')}
          ${labels.length === 0 ? '<div class="dpd-ws-empty">暂时没读到工作区分组</div>' : ''}
          <div class="dpd-ws-hint">只显示勾选的工作区；全部清空即恢复全部。</div>
        `
        placeWsMenu(anchor)
      }

      const closeWsMenu = () => {
        if (wsMenu === null) return
        const menu = wsMenu
        wsMenu = null
        menu.remove()
        markWsTrigger()
      }

      const openWsMenu = anchor => {
        if (wsMenu !== null) {
          renderWsMenu(anchor)
          placeWsMenu(anchor)
          return
        }
        wsMenu = document.createElement('div')
        wsMenu.className = 'dpd-ws-menu'
        wsMenu.setAttribute('role', 'menu')
        wsMenu.setAttribute('aria-label', '工作区筛选')
        wsMenu.addEventListener('click', onWsMenuClick)
        document.body.append(wsMenu)
        renderWsMenu(anchor)
        markWsTrigger()
      }

      const onWsMenuClick = event => {
        const item = event.target instanceof Element ? event.target.closest('[data-ws],[data-ws-all]') : null
        if (item === null) return
        event.preventDefault()
        event.stopPropagation()
        if (item.hasAttribute('data-ws-all')) {
          wsSelected = []
        } else {
          const label = item.dataset.ws ?? ''
          wsSelected = wsSelected.includes(label) ? wsSelected.filter(one => one !== label) : [...wsSelected, label]
          const all = wsLabels()
          if (all.length > 0 && wsSelected.length >= all.length) wsSelected = []
        }
        persistWsFilter()
        applyWsFilter()
        const anchor = markWsTrigger()
        if (anchor !== null) renderWsMenu(anchor)
      }

      const onWsMenuKey = event => {
        if (event.key !== 'Escape' || wsMenu === null) return
        event.preventDefault()
        closeWsMenu()
      }

      const onWsDocumentClick = event => {
        const target = event.target instanceof Element ? event.target : null
        if (target === null) return
        const trigger = target.closest('.dpd-ws-trigger')
        if (trigger !== null) {
          event.preventDefault()
          if (wsMenu === null) openWsMenu(trigger)
          else closeWsMenu()
          return
        }
        if (wsMenu !== null && !wsMenu.contains(target)) closeWsMenu()
      }

      const refreshWsFilter = () => {
        const label = markWsTrigger()
        applyWsFilter()
        applyDateGroups()
        applyPinButtons()
        applyPinnedOrder()
        if (label !== null && wsMenu !== null) placeWsMenu(label)
      }

      // 一帧只算一次；另配一个兜底定时器，rAF 被节流（后台页/无头浏览器）时也能推进。
      const scheduleWsFilter = () => {
        if (wsFrame !== null || wsTimer !== null) return
        wsPending = true
        const run = () => {
          if (wsFrame !== null) {
            cancelAnimationFrame(wsFrame)
            wsFrame = null
          }
          if (wsTimer !== null) {
            clearTimeout(wsTimer)
            wsTimer = null
          }
          wsPending = false
          retargetWsObserver()
          refreshWsFilter()
        }
        if (document.hidden) {
          wsTimer = setTimeout(run, 60)
          return
        }
        wsFrame = requestAnimationFrame(run)
        wsTimer = setTimeout(run, 80)
      }

      const oursNode = node => node instanceof Element &&
        (node.classList.contains('dpd-date-head') || node.classList.contains('dpd-date-loader') ||
         node.classList.contains('dpd-pin') || node.classList.contains('dpd-pinned-head'))

      /** 我们自己插入的组头/加载按钮不算「树变了」，否则会自触发成死循环。 */
      const onWsMutations = records => {
        for (const record of records) {
          if (oursNode(record.target)) continue
          if (record.addedNodes.length === 0 && record.removedNodes.length === 0) continue
          let relevant = false
          for (const node of record.addedNodes) if (!oursNode(node)) relevant = true
          for (const node of record.removedNodes) if (!oursNode(node)) relevant = true
          if (relevant) {
            scheduleWsFilter()
            return
          }
        }
      }

      const onWsVisibility = () => {
        if (document.hidden || !wsPending) return
        if (wsFrame !== null || wsTimer !== null) return
        scheduleWsFilter()
      }

      // ---- 手风琴：一次只开一个分区 ---------------------------------------
      // 宿主是 `expanded ? sectionMembers(children) : null`，收起的分区根本不渲染会话行，
      // 所以「一次只开一个」不只是视觉偏好，直接把常驻 DOM 和重算量砍掉大半。
      let accordionBusy = false
      let accordionSettled = false
      let accordionTimer = null

      const wsRows = () => [...document.querySelectorAll(`[role="tree"] ${rowSelector}`)]
      const isOpen = row => row.getAttribute('aria-expanded') !== 'false'

      /** 当前会话所在分区的标题行：默认留着它展开，免得一进界面就找不到自己在哪。 */
      const activeWsRow = () => {
        const current = document.querySelector('[role="tree"] [data-row-key^="session:"][aria-selected="true"]')
        const block = current?.closest('[class*="_groupSection"]')
        return block?.querySelector(`[data-row-key^="workspace:"]`) ?? null
      }

      const keyOfRow = row => row?.getAttribute('data-row-key') ?? null

      /**
       * 收掉除 keep 以外的分区。keep 认的是 data-row-key 而不是节点：
       * 宿主展开分区时会整段重渲染，刚点的那一行早换成了新节点，按节点比会把自己也收掉。
       */
      const collapseOthers = keep => {
        if (state.accordion === false) return
        const keepKey = typeof keep === 'string' ? keep : keyOfRow(keep)
        accordionBusy = true
        try {
          for (const row of wsRows()) {
            if (keepKey !== null && keyOfRow(row) === keepKey) continue
            if (row === keep || !isOpen(row)) continue
            if (row.closest('[data-dpd-ws-hide]')) continue
            row.click()
          }
        } finally {
          accordionBusy = false
        }
      }

      /**
       * 首屏收一遍。宿主会把上次的展开状态慢慢铺回来，所以等树渲染出来再收；
       * 只在每个页面生命周期里做一次，之后用户自己点开的分区不再被强制收起。
       */
      const settleAccordion = force => {
        if (state.accordion === false) return
        if (accordionSettled && force !== true) return
        if (accordionTimer !== null) return
        let tries = 0
        const step = () => {
          accordionTimer = null
          const rows = wsRows()
          if (rows.length === 0 && tries++ < 20) {
            accordionTimer = setTimeout(step, 120)
            return
          }
          accordionSettled = true
          if (rows.length === 0) return
          collapseOthers(activeWsRow())
        }
        accordionTimer = setTimeout(step, 400)
      }

      const onAccordionClick = event => {
        if (state.accordion === false || accordionBusy) return
        const target = event.target
        if (!(target instanceof Element)) return
        const row = target.closest(`[data-row-key^="workspace:"]`)
        if (row === null || !row.closest('[role="tree"]')) return
        // 还开着 → 这一下是在收自己，别动别人；只有「点开一个」才触发手风琴。
        if (isOpen(row)) return
        // 展开由宿主 state 驱动，等它提交后再收别人，否则会被后到的渲染覆盖。
        // 也要重新按 key 找一次：这一行通常已经被重渲染换掉了。
        const key = keyOfRow(row)
        setTimeout(() => {
          const fresh = key === null ? row : wsRows().find(item => keyOfRow(item) === key) ?? row
          if (!isOpen(fresh)) return
          collapseOthers(key)
        }, 120)
      }

      /** 先观察 body 兜底，等侧栏挂上来再收窄到工作区树，减少无谓回调。 */
      const retargetWsObserver = () => {
        if (wsObserver === null) return
        const tree = document.querySelector(WS_TARGET)
        const target = tree ?? document.body
        if (target === wsTarget) return
        try {
          wsObserver.disconnect()
          wsObserver.observe(target, { childList: true, subtree: true })
          wsTarget = target
        } catch {}
      }

      const mountWsFilter = () => {
        if (wsObserver !== null) return
        wsSelected = readWsFilter().filter(label => label !== '')
        refreshWsFilter()
        if (typeof MutationObserver !== 'function') return
        try {
          wsObserver = new MutationObserver(onWsMutations)
          wsTarget = document.body
          wsObserver.observe(wsTarget, { childList: true, subtree: true })
        } catch {
          wsObserver = null
        }
        document.addEventListener('click', onWsDocumentClick)
        document.addEventListener('click', onAccordionClick, true)
        document.addEventListener('click', onPinClick, true)
        document.addEventListener('keydown', onWsMenuKey)
        document.addEventListener('visibilitychange', onWsVisibility)
        registerFavMenu()
        settleAccordion()
        setTimeout(() => {
          if (wsObserver === null) return
          retargetWsObserver()
          refreshWsFilter()
        }, 1200)
      }

      const disposeWsFilter = () => {
        document.removeEventListener('click', onWsDocumentClick)
        document.removeEventListener('click', onAccordionClick, true)
        document.removeEventListener('click', onPinClick, true)
        if (accordionTimer !== null) {
          clearTimeout(accordionTimer)
          accordionTimer = null
        }
        accordionSettled = false
        document.removeEventListener('keydown', onWsMenuKey)
        document.removeEventListener('visibilitychange', onWsVisibility)
        try {
          wsObserver?.disconnect()
        } catch {}
        wsObserver = null
        wsTarget = null
        if (wsTimer !== null) {
          clearTimeout(wsTimer)
          wsTimer = null
        }
        if (wsFrame !== null) {
          cancelAnimationFrame(wsFrame)
          wsFrame = null
        }
        wsPending = false
        closeWsMenu()
        clearDateGroups()
        for (const [block] of pinBlocks) clearPinBlock(block)
        document.querySelectorAll('.dpd-pin').forEach(el => el.remove())
        try { if (typeof favMenuOff === 'function') favMenuOff() } catch {}
        favMenuOff = null
        document.querySelectorAll('[data-dpd-ws-hide]').forEach(el => el.removeAttribute('data-dpd-ws-hide'))
        const label = document.querySelector('.dpd-ws-trigger')
        if (label !== null) {
          label.classList.remove('dpd-ws-trigger')
          label.removeAttribute('role')
          label.removeAttribute('tabindex')
          label.removeAttribute('title')
          label.removeAttribute('aria-expanded')
          label.removeAttribute('data-dpd-ws-badge')
        }
      }

      // 日期文件夹是工作区树的视觉层，不接管原生行、菜单或搜索。
      const dateBlocks = new Map()
      const foldedDates = new Map()
      let loaders = new WeakMap()
      const dayCache = new Map()
      const rowSelector = '[data-row-key^="workspace:"]'
      const workspaceBlock = node => node.closest('[class*="_groupSection"]')
      const dateHide = 'data-dpd-date-hide'
      const dateOrder = 'data-dpd-date-order'
      // 自动补行上限：超过这个行数就停，把剩余历史交给末尾按钮。
      const AUTO_PAGE_MAX = 60
      const setDateOrder = (element, order) => {
        element.setAttribute(dateOrder, '')
        element.style.setProperty('--dpd-date-order', order)
      }
      const clearDateBlock = (block, view) => {
        block.removeAttribute('data-dpd-date-layout')
        for (const head of view.heads) head.remove()
        if (view.loader) view.loader.remove()
        for (const element of view.elements) {
          element.removeAttribute(dateHide)
          element.removeAttribute(dateOrder)
          element.style.removeProperty('--dpd-date-order')
        }
        dateBlocks.delete(block)
      }
      const clearDateGroups = () => {
        for (const [block, view] of dateBlocks) clearDateBlock(block, view)
      }

      // ---- 收藏会话 -------------------------------------------------------
      const pinBlocks = new Map()

      const clearPinBlock = block => {
        const view = pinBlocks.get(block)
        if (!view) return
        view.head.remove()
        const pinnedSet = new Set(state.pinned)
        // 日期分组开着时，刚取消收藏的行保留日期分组刚写入的顺序（回升到日期文件夹）；
        // 分组关掉时没有任何日期顺序可保留，必须把残留的置顶顺序清掉
        const keepDateOrder = state.groupByDate !== false
        for (const { item, id } of view.items) {
          if (!pinnedSet.has(id) && keepDateOrder) continue
          item.removeAttribute(dateOrder)
          item.style.removeProperty('--dpd-date-order')
        }
        if (view.anchor) {
          view.anchor.removeAttribute(dateOrder)
          view.anchor.style.removeProperty('--dpd-date-order')
        }
        pinBlocks.delete(block)
      }

      const STAR_SVG = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M8 1.5l1.8 3.6 4 .6-2.9 2.8.7 4L8 10.6l-3.6 1.9.7-4L2.2 5.7l4-.6z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>'
      const STAR_FILLED_SVG = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M8 1.5l1.8 3.6 4 .6-2.9 2.8.7 4L8 10.6l-3.6 1.9.7-4L2.2 5.7l4-.6z" fill="currentColor"/></svg>'

      /** 行尾独立星标：常显，收藏后实心 amber。只在状态变化时写 DOM，避免 observer 死循环。 */
      const applyPinButtons = () => {
        const pinnedSet = new Set(state.pinned)
        for (const row of document.querySelectorAll('[role="tree"] [data-row-key^="session:"]')) {
          const id = (row.getAttribute('data-row-key') ?? '').slice('session:'.length)
          if (!id) continue
          let btn = row.querySelector(':scope > .dpd-pin')
          if (btn === null) {
            btn = document.createElement('button')
            btn.type = 'button'
            btn.className = 'dpd-pin'
            row.appendChild(btn)
          } else if (row.lastElementChild !== btn) {
            // React 重渲染（新会话状态刷新）会把时间戳插到星标后面，移回行尾保持靠右
            row.appendChild(btn)
          }
          const isPinned = pinnedSet.has(id)
          const want = isPinned ? '1' : '0'
          if (btn.dataset.on === want && btn.dataset.pinId === id) continue
          btn.dataset.on = want
          btn.dataset.pinId = id
          btn.classList.toggle('is-pinned', isPinned)
          btn.innerHTML = isPinned ? STAR_FILLED_SVG : STAR_SVG
          btn.title = isPinned ? '取消收藏' : '收藏到顶部'
          btn.setAttribute('aria-label', btn.title)
        }
      }

      const applyPinnedOrder = () => {
        const pinnedSet = new Set(state.pinned)
        const visited = new Set()
        for (const workspace of document.querySelectorAll(`[role="tree"] ${rowSelector}`)) {
          const block = workspaceBlock(workspace)
          if (!block || visited.has(block)) continue
          if (workspace.getAttribute('aria-expanded') === 'false' || block.closest('[data-dpd-ws-hide]')) continue
          visited.add(block)
          const pinnedItems = []
          for (const child of block.children) {
            if (child.classList.contains('dpd-date-head') || child.classList.contains('dpd-date-loader') || child.classList.contains('dpd-pinned-head')) continue
            const row = child.matches('[data-row-key]') ? child : child.querySelector('[data-row-key]')
            if (row === null || row === workspace) continue
            const key = row.getAttribute('data-row-key') ?? ''
            if (!key.startsWith('session:')) continue
            const id = key.slice('session:'.length)
            if (!pinnedSet.has(id)) continue
            let item = row
            while (item.parentElement !== block) item = item.parentElement
            if (item !== row && item.querySelectorAll('[data-row-key]').length !== 1) continue
            pinnedItems.push({ item, id })
          }
          pinnedItems.sort((a, b) => state.pinned.indexOf(a.id) - state.pinned.indexOf(b.id))
          if (pinBlocks.has(block)) clearPinBlock(block)
          if (pinnedItems.length === 0) continue
          block.setAttribute('data-dpd-date-layout', '')
          // 工作区标题行 order 最小，保证它在收藏头/收藏行上面
          let anchor = workspace
          while (anchor.parentElement !== block) anchor = anchor.parentElement
          setDateOrder(anchor, -3)
          for (const stray of block.querySelectorAll('.dpd-pinned-head')) stray.remove()
          const head = document.createElement('div')
          head.className = 'dpd-pinned-head'
          head.innerHTML = `${ICON.star}<span>收藏</span>`
          setDateOrder(head, -2)
          block.insertBefore(head, anchor.nextSibling)
          for (const { item, id } of pinnedItems) setDateOrder(item, -1)
          pinBlocks.set(block, { head, anchor, items: pinnedItems })
        }
        for (const [block] of pinBlocks) if (!visited.has(block)) clearPinBlock(block)
      }

      const toggleFav = id => {
        const idx = state.pinned.indexOf(id)
        if (idx >= 0) state.pinned.splice(idx, 1)
        else state.pinned.unshift(id)
        persist()
        clearDateGroups()
        applyPinButtons()
        applyDateGroups()
        applyPinnedOrder()
      }

      const onPinClick = event => {
        const btn = event.target instanceof Element ? event.target.closest('.dpd-pin') : null
        if (btn === null) return
        event.preventDefault()
        event.stopPropagation()
        const id = btn.dataset.pinId
        if (id) toggleFav(id)
      }

      /** 在宿主 "..." 右键菜单里注册「收藏」条目（置顶原生保留）。 */
      let favMenuOff = null
      const registerFavMenu = () => {
        try {
          const cm = service('contextMenus')
          if (!cm || typeof cm.register !== 'function') return
          favMenuOff = cm.register({
            id: 'session.dpd-favorite',
            target: 'session',
            order: 150,
            resolve: ({ sessionId }) => [{
              id: 'dpd-favorite',
              label: state.pinned.includes(sessionId) ? '取消收藏' : '收藏',
              run: () => toggleFav(sessionId),
            }],
          })
        } catch {}
      }
      const dateKeyOf = date => `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`
      // updatedAt → 日期串缓存：重命名、重渲染都不会让同一条会话重新格式化日期。
      const dayOf = (id, updatedAt) => {
        if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return '未知日期'
        const hit = dayCache.get(id)
        if (hit !== undefined && hit.at === updatedAt) return hit.day
        const date = new Date(updatedAt)
        const day = Number.isNaN(date.getTime()) ? '未知日期' : dateKeyOf(date)
        if (dayCache.size > 4000) dayCache.clear()
        dayCache.set(id, { at: updatedAt, day })
        return day
      }
      const loaderOf = block => {
        let loader = loaders.get(block)
        if (loader === undefined) {
          loaders.set(block, loader = {
            button: null,
            native: null,
            count: 0,
            visible: 0,
            older: 0,
            hidden: 0,
            reveal: 0,
            limit: AUTO_PAGE_MAX,
            target: -1,
            probe: -1,
          })
        }
        return loader
      }
      const remainingOf = button => {
        const text = (button.textContent || '').replace(/\s+/g, '')
        const match = text.match(/(\d+)/)
        if (match === null) return null
        const left = Number(match[1])
        return Number.isFinite(left) && left > 0 ? left : null
      }
      const RECENT_DAYS = 7
      const REVEAL_STEP = 30
      // 近 7 天窗口：含今天往前数 7 个自然日。
      const recentCutoff = () => {
        const today = new Date()
        today.setHours(0, 0, 0, 0)
        return dateKeyOf(new Date(today.getTime() - (RECENT_DAYS - 1) * 86400000))
      }
      const isOlder = (day, cutoff) => cutoff !== null && day !== '未知日期' && day < cutoff
      // 原生分页行藏起来，翻页由我们末尾的按钮控制。两种「还没展示的东西」共用这个按钮：
      //   1. 已加载进 DOM、但早于近 7 天的会话（点一次放出一批）
      //   2. 宿主还没渲染的历史会话（原生「展开其余 N 个会话」）
      const syncOverflow = (block, overflow, pageButton, info, order) => {
        for (const node of overflow) node.setAttribute(dateHide, '')
        const loader = loaderOf(block)
        loader.count = info.count
        loader.visible = info.visible
        loader.older = info.older
        loader.hidden = info.hidden
        const usable = pageButton !== undefined && pageButton !== null &&
          pageButton.disabled === false &&
          pageButton.getAttribute('aria-expanded') === 'false'
        if (usable) loader.native = pageButton
        // 自动补：上一页带来了新的「近 7 天」会话才继续补；一页全是旧会话就停手，
        // 剩下的交给底部按钮，不再把上百条历史会话一次性拉进来。
        if (usable) {
          const grew = loader.target < 0 || info.count > loader.target
          const recentHunger = (loader.probe < 0 || info.visible > loader.probe) &&
            info.count < Math.min(loader.limit, AUTO_PAGE_MAX)
          const olderHunger = info.older < loader.reveal && info.count < loader.reveal + AUTO_PAGE_MAX
          if (grew && (recentHunger || olderHunger)) {
            loader.probe = info.visible
            loader.target = info.count
            pageButton.click()
            scheduleWsFilter()
            return loader.button
          }
        }
        const left = usable ? remainingOf(pageButton) : null
        const total = info.hidden + (left === null ? 0 : left)
        if (total <= 0) {
          if (loader.button !== null) {
            loader.button.remove()
            loader.button = null
          }
          return null
        }
        const label = `加载更早的会话 · 还有 ${total} 条`
        let button = loader.button
        if (button === null || !button.isConnected) {
          button = document.createElement('button')
          button.type = 'button'
          button.className = 'dpd-date-loader'
          button.addEventListener('click', event => {
            event.stopPropagation()
            event.preventDefault()
            // 先在已加载的行里放出一批；不够时上面的自动补会继续向宿主取。
            if (loader.hidden > 0) {
              loader.reveal += REVEAL_STEP
              applyDateGroups()
              return
            }
            const native = loader.native
            if (!native?.isConnected || native.disabled) return
            loader.limit = loader.count + AUTO_PAGE_MAX
            loader.target = -1
            loader.probe = -1
            native.click()
            scheduleWsFilter()
          })
          loader.button = button
          block.appendChild(button)
        }
        button.removeAttribute('data-busy')
        if (button.textContent !== label) button.textContent = label
        setDateOrder(button, order)
        return button
      }
      const applyDateGroups = () => {
        if (state.groupByDate === false) return clearDateGroups()
        const byId = service('sessions')?.list?.getSnapshot?.()?.byId
        if (!byId) return clearDateGroups()
        // 收藏的会话归收藏区管（顺序 -1、置顶常显），不参与日期分组：
        // 否则折叠日期文件夹会把组内收藏行一起藏掉，取消收藏后的回升顺序也会互相覆盖
        const pinnedSet = new Set(state.pinned)
        const visited = new Set()
        for (const workspace of document.querySelectorAll(`[role="tree"] ${rowSelector}`)) {
          const block = workspaceBlock(workspace)
          if (!block || visited.has(block)) continue
          if (workspace.getAttribute('aria-expanded') === 'false' || block.closest('[data-dpd-ws-hide]')) continue
          visited.add(block)
          const owner = workspace.getAttribute('data-row-key')
          const groups = new Map()
          const entries = []
          const overflow = []
          let pageButton
          // 只扫自己的直接子节点：上百行时比 querySelectorAll + closest 快一个量级。
          for (const child of block.children) {
            if (child.classList.contains('dpd-date-head') || child.classList.contains('dpd-date-loader')) continue
            const row = child.matches('[data-row-key]') ? child : child.querySelector('[data-row-key]')
            if (row === null || row === workspace) continue
            if (workspaceBlock(row) !== block) continue
            let item = row
            while (item.parentElement !== block) item = item.parentElement
            // A wrapper that includes more than one native row cannot be reordered safely.
            if (item !== row && item.querySelectorAll('[data-row-key]').length !== 1) continue
            const key = row.getAttribute('data-row-key')
            if (key.startsWith('overflow:')) {
              if (key === `overflow:${owner.slice('workspace:'.length)}` && row instanceof HTMLButtonElement) {
                overflow.push(item)
                pageButton = row
              }
              continue
            }
            if (!key.startsWith('session:')) continue
            const id = key.slice('session:'.length)
            // 收藏行只出现在收藏区，不计入日期文件夹（折叠/展开不影响收藏列）
            if (pinnedSet.has(id)) continue
            const day = dayOf(id, byId[id]?.updatedAt)
            entries.push({ item, day })
          }
          const cutoff = state.recentOnly ? recentCutoff() : null
          const loader = loaderOf(block)
          const older = cutoff === null ? [] : entries.filter(entry => isOlder(entry.day, cutoff))
          const recent = cutoff === null ? entries : entries.filter(entry => !isOlder(entry.day, cutoff))
          // 超出窗口的会话默认不占位置：先放出一批（loader.reveal），其余靠底部按钮继续。
          const revealed = older.slice(0, loader.reveal)
          const visible = [...recent, ...revealed]
          const hidden = older.length - revealed.length
          const visibleSet = new Set(visible)
          // 收起来的那部分要等 clearDateBlock 之后才能盖标记，否则会被它一起清掉。
          const hideRest = () => {
            for (const entry of entries) if (!visibleSet.has(entry)) entry.item.setAttribute(dateHide, '')
          }
          for (const entry of visible) {
            if (!groups.has(entry.day)) groups.set(entry.day, [])
            groups.get(entry.day).push(entry.item)
          }
          const info = { count: entries.length, visible: visible.length, older: older.length, hidden }
          const old = dateBlocks.get(block)
          if (old && old.owner === owner && old.entries.length === entries.length &&
              old.visible === visible.length && old.reveal === loader.reveal &&
              entries.every(({ item, day }, i) => old.entries[i].item === item && old.entries[i].day === day) &&
              old.overflow.length === overflow.length && overflow.every((item, i) => old.overflow[i] === item) &&
              old.heads.length === groups.size &&
              old.heads.every(head => head.parentElement === block)) {
            hideRest()
            old.loader = syncOverflow(block, overflow, pageButton, info, old.heads.length + visible.length + 1)
            continue
          }
          if (old) clearDateBlock(block, old)
          // 兜底：清掉任何残留组头，杜绝重复日期文件夹
          for (const stray of block.querySelectorAll('.dpd-date-head')) stray.remove()

          const view = {
            owner,
            entries,
            visible: visible.length,
            reveal: loader.reveal,
            overflow,
            heads: [],
            loader: null,
            elements: [...entries.map(entry => entry.item), ...overflow],
          }
          dateBlocks.set(block, view)
          block.setAttribute('data-dpd-date-layout', '')
          // 窗口内一条都没有：整块只留「加载更早的会话」入口。
          if (!visible.length) {
            hideRest()
            view.loader = syncOverflow(block, overflow, pageButton, info, 1)
            continue
          }
          let order = 1
          const days = [...groups.keys()].sort((a, b) => a === '未知日期' ? 1 : b === '未知日期' ? -1 : b.localeCompare(a))
          let folded = foldedDates.get(owner)
          if (!folded) foldedDates.set(owner, folded = new Set())
          for (const day of days) {
            const items = groups.get(day)
            const head = document.createElement('button')
            head.type = 'button'
            head.className = 'dpd-date-head'
            head.dataset.dpdDate = day
            head.innerHTML = `<span class="dpd-date-arrow" aria-hidden="true">${ICON.chevronDown}</span><span class="dpd-date-folder" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M2 4h4l1.4 1.5H14v7H2z" stroke-linejoin="round"/></svg></span><span>${escapeHtml(day)}</span>`
            const paint = () => {
              const closed = folded.has(day)
              head.setAttribute('aria-expanded', String(!closed))
              for (const item of items) item.toggleAttribute(dateHide, closed)
            }
            head.addEventListener('click', event => {
              event.stopPropagation()
              if (!folded.delete(day)) folded.add(day)
              paint()
            })
            setDateOrder(head, order++)
            for (const item of items) setDateOrder(item, order++)
            paint()
            block.insertBefore(head, items[0])
            view.heads.push(head)
          }
          hideRest()
          view.loader = syncOverflow(block, overflow, pageButton, info, order)
        }
        for (const [block, view] of dateBlocks) if (!visited.has(block)) clearDateBlock(block, view)
      }

      // -------------------------------------------------------------------
      // 订阅：入口/工作区/当前页/文案 任一变化都重算一次
      // -------------------------------------------------------------------

      const subscriptions = []
      let lastSessions = null
      const subscribe = register => {
        try {
          const off = register()
          if (typeof off === 'function') subscriptions.push(off)
        } catch {}
      }

      subscribe(() => slotsService()?.subscribe?.(PANEL_SLOT, () => render()))
      subscribe(() => service('sessions')?.list?.subscribe?.(() => {
        // 会话表没换（只是重渲染或改了个标题）就不重排，改标题也不会重建日期组。
        const byId = service('sessions')?.list?.getSnapshot?.()?.byId
        if (byId !== undefined && byId === lastSessions) return
        lastSessions = byId ?? null
        render()
        scheduleWsFilter()
      }))
      subscribe(() => service('layout')?.panelInfo?.subscribe?.(() => render()))
      subscribe(() => ctx.locale?.subscribe?.(() => render()))

      // 插件坞挂了也不能连累整个界面：出错就退回宿主原来的侧栏。
      try {
        if (document.body !== null) mount()
        else document.addEventListener('DOMContentLoaded', mount, { once: true })
      } catch (error) {
        console.warn('[plugin-dock] mount failed:', error)
        document.documentElement.removeAttribute('data-dpd-hide-nav')
      }

      // 自检：坞里一个入口都没读到时，把 slots 服务的真实形状打到控制台，方便定位数据源问题。
      setTimeout(() => {
        if (!mounted || panels.length > 0) return
        const slots = slotsService()
        let entryCount = 'n/a'
        try {
          entryCount = slots?.entriesOfSlot?.(PANEL_SLOT)?.length ?? 'null'
        } catch (error) {
          entryCount = String(error)
        }
        console.warn('[plugin-dock] 没有读到插件入口', {
          ctxSlots: typeof ctx.slots,
          ctxSlotsKeys: ctx.slots === null || ctx.slots === undefined ? null : Object.keys(ctx.slots),
          getSlots: typeof service('slots'),
          panellistEntries: entryCount,
        })
      }, 2500)

      return () => {
        mounted = false
        try {
          disposeWsFilter()
        } catch {}
        for (const off of subscriptions.splice(0)) {
          try {
            off()
          } catch {}
        }
        if (root !== null) {
          root.removeEventListener('click', onClick)
          root.removeEventListener('pointerdown', onGripPointerDown)
          root.removeEventListener('pointerdown', onChipPointerDown)
          root.removeEventListener('dblclick', onGripDoubleClick)
          root.removeEventListener('keydown', onGripKeyDown)
          root.remove()
          root = null
        }
        window.removeEventListener('pointermove', onPointerMove)
        window.removeEventListener('pointerup', onPointerUp)
        window.removeEventListener('pointercancel', onPointerUp)
        window.removeEventListener('resize', onWindowResize)
        document.removeEventListener('pointerdown', onDocumentPointerDown, true)
        try {
          seatObserver?.disconnect()
        } catch {}
        seatObserver = null
        document.documentElement.removeAttribute('data-dpd-hide-nav')
        styleEl?.remove()
        styleEl = null
      }
    }

    return module.exports
  },
})
