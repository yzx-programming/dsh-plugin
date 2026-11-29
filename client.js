// 浏览器半边：飞书通道设置页。
//
// 挂在宿主设置面板的 `settings.section` 槽位里，一个页面管三件事：
//   1. 连接状态 + 凭证（appId/appSecret 只写不读，接口只回 configured）
//   2. 默认设置（预设 / 工作区 / 模型 provider+model），写 config.json 的 bridge 段
//   3. bot 已加入的群聊逐群覆盖（工作区 / 预设 / 模型）
//
// 手写懒加载 CJS 包（window.__ModuleLoader__.load），无需打包工具：样式全部
// 内联并跟着 shell 的 --dsw-alias-* 变量走，深色/亮色都不写死颜色。
window.__ModuleLoader__.load({
  id: 'dsh-feishu',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    var react = require('react');
    var h = react.createElement;
    var useCallback = react.useCallback;
    var useEffect = react.useEffect;
    var useRef = react.useRef;
    var useState = react.useState;

    // apply() 时写入：组件通过它读外壳的工作区快照等客户端服务。
    var RUNTIME = null;

    var API_BASE = '/dsh-feishu/api';
    var POLL_MS = 8000;

    // ---------------------------------------------------------------- 主题色

    // 暗色/亮色都跟着 shell 的主题变量走，不写死颜色。
    var DC = {
      ok: 'var(--dsw-alias-state-success-primary, #22a06b)',
      error: 'var(--dsw-alias-state-error-primary, #d64545)',
      text: 'var(--dsw-alias-label-primary, inherit)',
      dim: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,0.9))',
      dimmer: 'var(--dsw-alias-label-caption, rgba(127,127,127,0.75))',
      border: 'var(--dsw-alias-border-l2, rgba(127,127,127,0.22))',
      soft: 'var(--dsw-alias-border-l1, rgba(127,127,127,0.14))',
      card: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.04))',
      card2: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.07))',
      hover: 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.10))',
      accent: 'var(--dsw-alias-state-business-primary, #2f7dd1)',
      accentSoft: 'color-mix(in srgb, var(--dsw-alias-state-business-primary, #2f7dd1) 12%, transparent)',
      warn: 'var(--dsw-alias-state-warn-primary, #d99a2b)',
    };

    // ---------------------------------------------------------------- 小工具

    /** 调本插件的本机接口（同源，宿主代理到 /dsh-feishu/api）。 */
    function feishuApi(pathname, body) {
      var options = { headers: {} };
      if (body !== undefined) {
        options.method = 'POST';
        options.headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(body);
      }
      return fetch(API_BASE + pathname, options).then(function (response) {
        return response.text().then(function (text) {
          var payload = null;
          try {
            payload = text ? JSON.parse(text) : null;
          } catch (error) {
            payload = null;
          }
          if (!response.ok) {
            throw new Error((payload && payload.error) || '接口出错：' + response.status);
          }
          return payload;
        });
      });
    }

    function errorText(error) {
      return String(error && error.message ? error.message : error);
    }

    function stringOf(value) {
      return typeof value === 'string' ? value.trim() : '';
    }

    function emptyDraft() {
      // asDoc 三态：'' 跟随默认 / 'on' 开启 / 'off' 关闭。
      return { preset: '', cwd: '', provider: '', model: '', asDoc: '', docFolder: '' };
    }

    /** 配置里的 asDoc 布尔 → 下拉值；未配置 = 跟随默认。 */
    function asDocChoice(value) {
      if (value === true) return 'on';
      if (value === false) return 'off';
      return '';
    }

    /** 下拉值 → 写入 body 的值（'' 表示清除，回落默认）。 */
    function asDocValueOf(choice) {
      if (choice === 'on') return true;
      if (choice === 'off') return false;
      return null;
    }

    /**
     * 取外壳的工作区快照源（workspaces 服务的 list：{getSnapshot, subscribe}）。
     * `workspaces` 没写进 exports.inject，直接取属性在 cordis 客户端会抛
     * 「cannot get property … without inject」，所以两条路各自兜错。
     */
    function workspacesSource() {
      var pick = function (service) {
        var source = service && service.list;
        return source && typeof source.getSnapshot === 'function' ? source : null;
      };
      try {
        var direct = pick(RUNTIME && RUNTIME.workspaces);
        if (direct) return direct;
      } catch (error) {
        /* 未 inject：走 ctx.get */
      }
      try {
        var fetched = RUNTIME && typeof RUNTIME.get === 'function' ? RUNTIME.get('workspaces') : null;
        return pick(fetched);
      } catch (error) {
        return null;
      }
    }

    /** 取一次外壳工作区快照（拿不到给空数组）。 */
    function workspaceSnapshot() {
      try {
        var source = workspacesSource();
        if (!source) return [];
        var snapshot = source.getSnapshot();
        var items = snapshot && Array.isArray(snapshot.items) ? snapshot.items : [];
        return items
          .filter(function (row) {
            return row && (row.workspaceId || row.id) && row.path;
          })
          .map(function (row) {
            return {
              workspaceId: String(row.workspaceId || row.id),
              path: String(row.path || ''),
              title: String(row.title || row.path || ''),
            };
          });
      } catch (error) {
        return [];
      }
    }

    // ---------------------------------------------------------------- 组件

    function Card(props) {
      return h(
        'section',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 9,
            border: '1px solid ' + DC.soft,
            borderRadius: 12,
            background: DC.card,
            padding: '12px 14px',
            minWidth: 0,
          },
        },
        props.title
          ? h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, minHeight: 20 } },
              h('span', { style: { fontSize: 12.5, fontWeight: 620, color: DC.dim, letterSpacing: '0.3px' } }, props.title),
              props.hint ? h('span', { style: { fontSize: 11, color: DC.dimmer } }, props.hint) : null,
              h('span', { style: { flex: '1 1 auto' } }),
              props.extra || null,
            )
          : null,
        props.children,
      );
    }

    function GhostButton(props) {
      var hover = useState(false);
      var color = props.disabled
        ? DC.dimmer
        : props.tone === 'danger'
          ? DC.error
          : props.active
            ? DC.accent
            : DC.dim;
      return h(
        'button',
        {
          type: 'button',
          title: props.title || '',
          disabled: !!props.disabled,
          onClick: props.disabled ? undefined : props.onClick,
          onMouseEnter: function () {
            hover[1](true);
          },
          onMouseLeave: function () {
            hover[1](false);
          },
          style: {
            border: '1px solid ' + DC.soft,
            borderRadius: 8,
            background: hover[0] && !props.disabled ? DC.hover : props.active ? DC.accentSoft : 'transparent',
            color: color,
            fontSize: 11.5,
            fontFamily: 'inherit',
            padding: '5px 10px',
            cursor: props.disabled ? 'default' : 'pointer',
            whiteSpace: 'nowrap',
          },
        },
        props.children,
      );
    }

    function TextInput(props) {
      return h('input', {
        value: props.value === undefined || props.value === null ? '' : props.value,
        type: props.type || 'text',
        placeholder: props.placeholder || '',
        spellCheck: false,
        list: props.list,
        autoComplete: props.autoComplete || 'off',
        onChange: function (event) {
          if (props.onChange) props.onChange(event.target.value);
        },
        onKeyDown: props.onKeyDown,
        style: Object.assign(
          {
            border: '1px solid ' + DC.soft,
            borderRadius: 8,
            background: DC.card2,
            color: DC.text,
            fontSize: 12,
            fontFamily: 'inherit',
            padding: '6px 9px',
            outline: 'none',
            boxSizing: 'border-box',
            width: '100%',
            minWidth: 0,
          },
          props.style || {},
        ),
      });
    }

    function Select(props) {
      return h(
        'select',
        {
          value: props.value === undefined || props.value === null ? '' : props.value,
          onChange: function (event) {
            if (props.onChange) props.onChange(event.target.value);
          },
          style: {
            fontSize: 12,
            background: DC.card2,
            color: DC.text,
            border: '1px solid ' + DC.soft,
            borderRadius: 8,
            padding: '5px 7px',
            fontFamily: 'inherit',
            cursor: 'pointer',
            minWidth: 0,
            width: '100%',
            boxSizing: 'border-box',
          },
        },
        (props.options || []).map(function (row) {
          return h('option', { key: row.value, value: row.value }, row.label);
        }),
      );
    }

    function Pill(props) {
      var tone = props.tone || 'dim';
      var color = tone === 'ok' ? DC.ok : tone === 'error' ? DC.error : tone === 'warn' ? DC.warn : DC.dim;
      return h(
        'span',
        {
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            fontSize: 11,
            padding: '2px 8px',
            borderRadius: 999,
            border: '1px solid ' + color,
            color: color,
            background: 'transparent',
            whiteSpace: 'nowrap',
          },
        },
        props.dot ? h('span', { style: { width: 6, height: 6, borderRadius: 999, background: color } }) : null,
        props.children,
      );
    }

    function InlineFeedback(props) {
      if (!props.status || !props.status.text) return null;
      var kind = props.status.kind;
      var color = kind === 'ok' ? DC.ok : kind === 'err' ? DC.error : DC.dimmer;
      return h(
        'span',
        {
          role: kind === 'err' ? 'alert' : 'status',
          style: { fontSize: 11.5, color: color, minWidth: 0, overflowWrap: 'anywhere' },
        },
        props.status.text,
      );
    }

    function Field(props) {
      return h(
        'div',
        { style: { display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0 } },
        h('span', { style: { fontSize: 11.5, color: DC.dimmer, flex: '0 0 78px', paddingTop: 6 } }, props.label),
        h('div', { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 5 } }, props.children),
      );
    }

    /** provider / model 的手填候选（宿主 llm 目录拿不到时只是空 datalist）。 */
    function ModelDatalists(props) {
      var providers = [];
      var modelIds = [];
      var seenProvider = {};
      var seenModel = {};
      (props.models || []).forEach(function (group) {
        var provider = String((group && group.provider) || '');
        if (provider && !seenProvider[provider]) {
          seenProvider[provider] = true;
          providers.push(h('option', { key: 'p:' + provider, value: provider }));
        }
        ((group && group.models) || []).forEach(function (row) {
          var id = String((row && row.id) || '');
          if (id && !seenModel[id]) {
            seenModel[id] = true;
            modelIds.push(h('option', { key: 'm:' + id, value: id }));
          }
        });
      });
      return h(
        'span',
        { style: { display: 'contents' } },
        h('datalist', { id: 'dsh-feishu-providers' }, providers),
        h('datalist', { id: 'dsh-feishu-models' }, modelIds),
      );
    }

    /** 预设下拉：'' 表示跟随默认；列表为空时至少保留当前值。 */
    function presetOptions(presets, current) {
      var out = [{ value: '', label: '（跟随默认）' }];
      var seen = { '': true };
      (presets || []).forEach(function (row) {
        var id = String((row && row.id) || '');
        if (!id || seen[id]) return;
        seen[id] = true;
        out.push({ value: id, label: String((row && row.name) || id) });
      });
      var value = stringOf(current);
      if (value && !seen[value]) out.push({ value: value, label: value + '（已不在当前列表）' });
      return out;
    }

    /** 工作区下拉：value 是 path（直接当 cwd 用），空 = 默认工作区。 */
    function workspaceOptions(workspaces, current) {
      var out = [{ value: '', label: '（默认工作区）' }];
      var seen = { '': true };
      var titles = {};
      (workspaces || []).forEach(function (row) {
        var title = String(row.title || row.path || row.workspaceId);
        titles[title] = (titles[title] || 0) + 1;
      });
      (workspaces || []).forEach(function (row) {
        var path = String(row.path || '');
        if (!path || seen[path]) return;
        seen[path] = true;
        var title = String(row.title || path);
        out.push({ value: path, label: titles[title] > 1 ? title + ' — ' + path : title });
      });
      var value = stringOf(current);
      if (value && !seen[value]) out.push({ value: value, label: value + '（工作区已不存在）' });
      return out;
    }

    // ---------------------------------------------------------------- 页面

    function FeishuChannelPanel() {
      var [state, setState] = useState({ configured: false, connected: false, error: '', botOpenId: '' });
      var [meta, setMeta] = useState({ presets: [], workspaces: [], models: [], defaultSelection: {}, bridgeConfig: null });
      var [metaError, setMetaError] = useState('');
      // 默认设置草稿（保存后以服务端回包为准）
      var [defaults, setDefaults] = useState({
        defaultPreset: '',
        defaultCwd: '',
        defaultProvider: '',
        defaultModel: '',
        streaming: true,
        defaultAsDoc: false,
        defaultDocFolder: '',
      });
      var [defaultsStatus, setDefaultsStatus] = useState(null);
      var [credentials, setCredentials] = useState({ appId: '', appSecret: '' });
      var [credStatus, setCredStatus] = useState(null);
      var [restarting, setRestarting] = useState(false);
      // 群列表 + 每群草稿：chatId → { preset, cwd, provider, model }
      var [chats, setChats] = useState([]);
      var [chatError, setChatError] = useState('');
      var [chatDrafts, setChatDrafts] = useState({});
      var [chatStatus, setChatStatus] = useState({});
      var [loadingChats, setLoadingChats] = useState(false);
      var [workspaces, setWorkspaces] = useState([]);
      var alive = useRef(true);

      /** 用服务端回包里的 bridge 配置重置默认设置与每群草稿（首屏/手动刷新用）。 */
      var applyConfig = useCallback(function (config) {
        if (!config) return;
        setDefaults({
          defaultPreset: stringOf(config.defaultPreset),
          defaultCwd: stringOf(config.defaultCwd),
          defaultProvider: stringOf(config.defaultProvider),
          defaultModel: stringOf(config.defaultModel),
          streaming: config.streaming !== false,
          // defaultAsDoc 未配置时回落旧字段 mdAsDoc（与 bridge 的解析顺序一致）。
          defaultAsDoc: config.defaultAsDoc === true || config.mdAsDoc === true,
          defaultDocFolder: stringOf(config.defaultDocFolder),
        });
        var next = {};
        Object.keys(config.chats || {}).forEach(function (key) {
          var row = config.chats[key] || {};
          next[key] = {
            preset: stringOf(row.preset),
            cwd: stringOf(row.cwd),
            provider: stringOf(row.provider),
            model: stringOf(row.model),
            asDoc: asDocChoice(row.asDoc),
            docFolder: stringOf(row.docFolder),
          };
        });
        setChatDrafts(next);
      }, []);

      /** 只同步默认设置草稿（保存默认设置后别把其它群正在编辑的内容冲掉）。 */
      var applyDefaults = function (config) {
        if (!config) return;
        setDefaults({
          defaultPreset: stringOf(config.defaultPreset),
          defaultCwd: stringOf(config.defaultCwd),
          defaultProvider: stringOf(config.defaultProvider),
          defaultModel: stringOf(config.defaultModel),
          streaming: config.streaming !== false,
          defaultAsDoc: config.defaultAsDoc === true || config.mdAsDoc === true,
          defaultDocFolder: stringOf(config.defaultDocFolder),
        });
      };

      var loadState = useCallback(function () {
        return feishuApi('/state')
          .then(function (payload) {
            if (!alive.current || !payload) return;
            setState({
              configured: !!payload.configured,
              connected: !!payload.connected,
              error: String(payload.error || ''),
              botOpenId: String(payload.botOpenId || ''),
            });
          })
          .catch(function (error) {
            if (!alive.current) return;
            setState({ configured: false, connected: false, error: errorText(error), botOpenId: '' });
          });
      }, []);

      var loadMeta = useCallback(function () {
        return feishuApi('/meta')
          .then(function (payload) {
            if (!alive.current) return;
            if (!payload || payload.ok === false) {
              setMetaError(String((payload && payload.error) || '读取配置失败'));
              return;
            }
            setMetaError('');
            setMeta({
              presets: Array.isArray(payload.presets) ? payload.presets : [],
              workspaces: Array.isArray(payload.workspaces) ? payload.workspaces : [],
              models: Array.isArray(payload.models) ? payload.models : [],
              defaultSelection:
                payload.defaultSelection && typeof payload.defaultSelection === 'object'
                  ? payload.defaultSelection
                  : {},
              bridgeConfig: payload.bridgeConfig || null,
            });
            applyConfig(payload.bridgeConfig);
          })
          .catch(function (error) {
            if (alive.current) setMetaError(errorText(error));
          });
      }, [applyConfig]);

      var loadChats = useCallback(function () {
        if (!alive.current) return Promise.resolve();
        setLoadingChats(true);
        return feishuApi('/chats')
          .then(function (payload) {
            if (!alive.current) return;
            var rows = payload && Array.isArray(payload.chats) ? payload.chats : [];
            setChats(rows);
            setChatError('');
            // 新出现的群补一份空白草稿（已有草稿不覆盖用户正在编辑的内容）
            setChatDrafts(function (prev) {
              var next = Object.assign({}, prev);
              rows.forEach(function (row) {
                if (row && row.chatId && !next[row.chatId]) next[row.chatId] = emptyDraft();
              });
              return next;
            });
          })
          .catch(function (error) {
            if (!alive.current) return;
            setChats([]);
            setChatError(errorText(error));
          })
          .then(function () {
            if (alive.current) setLoadingChats(false);
          });
      }, []);

      useEffect(
        function () {
          alive.current = true;
          loadState();
          loadMeta();
          loadChats();
          // 状态条自己刷：重启长连接后「已连接」要自己亮起来
          var timer = setInterval(loadState, POLL_MS);
          return function () {
            alive.current = false;
            clearInterval(timer);
          };
        },
        [loadState, loadMeta, loadChats],
      );

      // 工作区：优先宿主 /meta（服务端 registry），为空再退到外壳快照。
      useEffect(
        function () {
          var fromMeta = Array.isArray(meta.workspaces) ? meta.workspaces : [];
          if (fromMeta.length) {
            setWorkspaces(fromMeta);
            return undefined;
          }
          var source = workspacesSource();
          if (!source || typeof source.subscribe !== 'function') {
            setWorkspaces(workspaceSnapshot());
            return undefined;
          }
          var read = function () {
            if (alive.current) setWorkspaces(workspaceSnapshot());
          };
          read();
          var off = null;
          try {
            off = source.subscribe(read);
          } catch (error) {
            off = null;
          }
          return function () {
            if (typeof off === 'function') off();
          };
        },
        [meta.workspaces],
      );

      var setDefault = function (key, value) {
        setDefaults(function (prev) {
          var next = Object.assign({}, prev);
          next[key] = value;
          return next;
        });
      };

      var saveDefaults = function () {
        setDefaultsStatus({ kind: 'saving', text: '正在保存…' });
        feishuApi('/bridge', {
          defaults: {
            defaultPreset: defaults.defaultPreset,
            defaultCwd: defaults.defaultCwd,
            defaultProvider: defaults.defaultProvider,
            defaultModel: defaults.defaultModel,
            // 云文档：默认开关 + 文件夹 token（留空 = 机器人空间根目录）。
            asDoc: defaults.defaultAsDoc === true,
            docFolder: defaults.defaultDocFolder,
          },
          // 布尔开关单独走 toggles 段（与字符串字段的「空即清除」语义分开）。
          toggles: { streaming: defaults.streaming !== false },
        })
          .then(function (result) {
            if (!alive.current) return;
            if (!result || result.ok === false) {
              setDefaultsStatus({ kind: 'err', text: (result && result.error) || '保存失败' });
              return;
            }
            setDefaultsStatus({ kind: 'ok', text: '已保存，新消息即时生效' });
            applyDefaults(result.bridgeConfig);
          })
          .catch(function (error) {
            if (!alive.current) return;
            setDefaultsStatus({ kind: 'err', text: errorText(error) });
          });
      };

      var saveCredentials = function () {
        var appId = stringOf(credentials.appId);
        var appSecret = stringOf(credentials.appSecret);
        if (!appId || !appSecret) {
          setCredStatus({ kind: 'err', text: 'App ID 和 App Secret 都要填' });
          return;
        }
        setCredStatus({ kind: 'saving', text: '正在保存并重启长连接…' });
        feishuApi('/credentials', { appId: appId, appSecret: appSecret })
          .then(function (result) {
            if (!alive.current) return;
            if (!result || result.ok === false) {
              setCredStatus({ kind: 'err', text: (result && result.error) || '保存失败' });
              return;
            }
            setCredStatus({ kind: 'ok', text: '已保存，长连接正在建立' });
            setCredentials({ appId: '', appSecret: '' });
            loadState();
          })
          .catch(function (error) {
            if (!alive.current) return;
            setCredStatus({ kind: 'err', text: errorText(error) });
          });
      };

      var restartConnection = function () {
        setRestarting(true);
        setCredStatus({ kind: 'saving', text: '正在重启…' });
        feishuApi('/restart', {})
          .then(function (result) {
            if (!alive.current) return;
            if (!result || result.ok === false) {
              setCredStatus({ kind: 'err', text: (result && result.error) || '重启失败' });
              return;
            }
            setCredStatus({ kind: 'ok', text: '已重启，稍候自动连上' });
            loadState();
          })
          .catch(function (error) {
            if (!alive.current) return;
            setCredStatus({ kind: 'err', text: errorText(error) });
          })
          .then(function () {
            if (alive.current) setRestarting(false);
          });
      };

      var setChatDraft = function (chatId, key, value) {
        setChatDrafts(function (prev) {
          var next = Object.assign({}, prev);
          next[chatId] = Object.assign(emptyDraft(), prev[chatId] || {});
          next[chatId][key] = value;
          return next;
        });
      };

      /** 保存一个群的覆盖：整条替换（空字段 = 清除，回落到默认设置/宿主模型）。 */
      var saveChat = function (chatId) {
        var draft = chatDrafts[chatId] || emptyDraft();
        setChatStatus(function (prev) {
          var next = Object.assign({}, prev);
          next[chatId] = { kind: 'saving', text: '正在保存…' };
          return next;
        });
        var patch = {};
        patch[chatId] = {
          preset: draft.preset,
          cwd: draft.cwd,
          provider: draft.provider,
          model: draft.model,
          // 云文档：asDoc 三态（null=跟随默认，落盘时清除）；文件夹留空 = 清除（回落默认/根目录）。
          asDoc: asDocValueOf(draft.asDoc),
          docFolder: draft.docFolder,
        };
        feishuApi('/bridge', { chats: patch })
          .then(function (result) {
            if (!alive.current) return;
            if (!result || result.ok === false) {
              setChatStatus(function (prev) {
                var next = Object.assign({}, prev);
                next[chatId] = { kind: 'err', text: (result && result.error) || '保存失败' };
                return next;
              });
              return;
            }
            setChatStatus(function (prev) {
              var next = Object.assign({}, prev);
              next[chatId] = { kind: 'ok', text: '已保存，即时生效' };
              return next;
            });
            // 只回填这一行的服务端结果：别把其它群正在编辑的草稿冲掉。
            var saved = (result.bridgeConfig && result.bridgeConfig.chats && result.bridgeConfig.chats[chatId]) || {};
            setChatDrafts(function (prev) {
              var next = Object.assign({}, prev);
              next[chatId] = {
                preset: stringOf(saved.preset),
                cwd: stringOf(saved.cwd),
                provider: stringOf(saved.provider),
                model: stringOf(saved.model),
                asDoc: asDocChoice(saved.asDoc),
                docFolder: stringOf(saved.docFolder),
              };
              return next;
            });
          })
          .catch(function (error) {
            if (!alive.current) return;
            setChatStatus(function (prev) {
              var next = Object.assign({}, prev);
              next[chatId] = { kind: 'err', text: errorText(error) };
              return next;
            });
          });
      };

      var statusTone = state.connected ? 'ok' : state.configured ? 'warn' : 'dim';
      var statusLabel = state.connected ? '已连接' : state.configured ? '已配置，未连接' : '未配置';
      var hostDefault = meta.defaultSelection || {};
      var hostDefaultText =
        hostDefault.provider && hostDefault.model
          ? hostDefault.provider + ' / ' + hostDefault.model
          : '未设置（宿主没有默认模型）';

      var listStyle = { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 };
      var rowStyle = {
        display: 'grid',
        gridTemplateColumns:
          'minmax(120px, 1.2fr) minmax(0, 1.5fr) minmax(0, 1.1fr) minmax(0, 1.1fr) minmax(0, 1.1fr) minmax(100px, 0.9fr) minmax(0, 1.1fr) auto',
        gap: 8,
        alignItems: 'center',
        padding: '8px 6px',
        minWidth: 0,
      };
      // 每群「转云文档」三态下拉：跟随默认 / 开启 / 关闭。
      var AS_DOC_OPTIONS = [
        { value: '', label: '跟随默认' },
        { value: 'on', label: '开启' },
        { value: 'off', label: '关闭' },
      ];
      var chatRow = function (chat) {
        var chatId = String(chat.chatId || '');
        var draft = chatDrafts[chatId] || emptyDraft();
        var status = chatStatus[chatId];
        return h(
          'div',
          { key: chatId, style: Object.assign({}, rowStyle, { borderTop: '1px solid ' + DC.soft }) },
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', minWidth: 0 } },
            h(
              'span',
              {
                title: chat.name,
                style: {
                  fontSize: 12,
                  color: DC.text,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
              },
              chat.name || chatId,
            ),
            h(
              'span',
              {
                style: {
                  fontSize: 10.5,
                  color: DC.dimmer,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
              },
              chatId + (chat.memberCount ? ' · ' + chat.memberCount + ' 人' : ''),
            ),
          ),
          h(
            'div',
            { style: listStyle },
            h(Select, {
              value: draft.cwd,
              options: workspaceOptions(workspaces, draft.cwd),
              onChange: function (value) {
                setChatDraft(chatId, 'cwd', value);
              },
            }),
          ),
          h(
            'div',
            { style: listStyle },
            h(Select, {
              value: draft.preset,
              options: presetOptions(meta.presets, draft.preset),
              onChange: function (value) {
                setChatDraft(chatId, 'preset', value);
              },
            }),
          ),
          h(TextInput, {
            value: draft.provider,
            placeholder: 'provider',
            list: 'dsh-feishu-providers',
            onChange: function (value) {
              setChatDraft(chatId, 'provider', value);
            },
          }),
          h(TextInput, {
            value: draft.model,
            placeholder: 'model',
            list: 'dsh-feishu-models',
            onChange: function (value) {
              setChatDraft(chatId, 'model', value);
            },
          }),
          h(
            'div',
            { style: listStyle },
            h(Select, {
              value: draft.asDoc,
              options: AS_DOC_OPTIONS,
              onChange: function (value) {
                setChatDraft(chatId, 'asDoc', value);
              },
            }),
          ),
          h(TextInput, {
            value: draft.docFolder,
            placeholder: '文件夹 token（留空=默认）',
            onChange: function (value) {
              setChatDraft(chatId, 'docFolder', value);
            },
          }),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, justifySelf: 'end' } },
            h(InlineFeedback, { status: status }),
            h(
              GhostButton,
              {
                onClick: function () {
                  saveChat(chatId);
                },
              },
              '保存',
            ),
          ),
        );
      };

      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
            padding: '4px 2px 24px',
            minWidth: 0,
            color: DC.text,
          },
        },
        h(ModelDatalists, { models: meta.models }),

        // —— 连接状态 + 凭证 ——
        h(
          Card,
          {
            title: '连接状态',
            extra: h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6 } },
              h(Pill, { tone: statusTone, dot: true }, statusLabel),
              h(
                GhostButton,
                {
                  disabled: restarting,
                  onClick: restartConnection,
                  title: '用当前凭证重启飞书长连接',
                },
                restarting ? '重启中…' : '重启连接',
              ),
            ),
          },
          state.error
            ? h('span', { style: { fontSize: 11.5, color: DC.error, overflowWrap: 'anywhere' } }, state.error)
            : null,
          h(
            'span',
            { style: { fontSize: 11, color: DC.dimmer } },
            'bot open_id：' + (state.botOpenId || '（未获取）') + ' · 凭证保存后会自动重启长连接',
          ),
          h(
            Field,
            { label: 'App ID' },
            h(TextInput, {
              value: credentials.appId,
              placeholder: 'cli_xxxxxxxxxxxxxxxx',
              onChange: function (value) {
                setCredentials(function (prev) {
                  return Object.assign({}, prev, { appId: value });
                });
              },
            }),
          ),
          h(
            Field,
            { label: 'App Secret' },
            h(TextInput, {
              type: 'password',
              value: credentials.appSecret,
              placeholder: '只写不读，保存后不在页面回显',
              autoComplete: 'new-password',
              onChange: function (value) {
                setCredentials(function (prev) {
                  return Object.assign({}, prev, { appSecret: value });
                });
              },
            }),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 88 } },
            h(GhostButton, { active: true, onClick: saveCredentials }, '保存凭证并连接'),
            h(InlineFeedback, { status: credStatus }),
          ),
        ),

        // —— 默认设置 ——
        h(
          Card,
          {
            title: '默认设置',
            hint: '未单独配置的群沿用这里的预设 / 工作区 / 模型',
            extra: h(GhostButton, { onClick: loadMeta }, '刷新列表'),
          },
          metaError
            ? h('span', { style: { fontSize: 11.5, color: DC.error, overflowWrap: 'anywhere' } }, metaError)
            : null,
          h(
            Field,
            { label: '预设' },
            h(Select, {
              value: defaults.defaultPreset,
              options: presetOptions(meta.presets, defaults.defaultPreset),
              onChange: function (value) {
                setDefault('defaultPreset', value);
              },
            }),
          ),
          h(
            Field,
            { label: '工作区' },
            h(Select, {
              value: defaults.defaultCwd,
              options: workspaceOptions(workspaces, defaults.defaultCwd),
              onChange: function (value) {
                setDefault('defaultCwd', value);
              },
            }),
          ),
          h(
            Field,
            { label: '模型' },
            h(
              'div',
              { style: { display: 'flex', gap: 6, minWidth: 0 } },
              h(TextInput, {
                value: defaults.defaultProvider,
                placeholder: 'provider',
                list: 'dsh-feishu-providers',
                onChange: function (value) {
                  setDefault('defaultProvider', value);
                },
              }),
              h(TextInput, {
                value: defaults.defaultModel,
                placeholder: 'model',
                list: 'dsh-feishu-models',
                onChange: function (value) {
                  setDefault('defaultModel', value);
                },
              }),
            ),
          ),
          h(
            'span',
            { style: { fontSize: 11, color: DC.dimmer, paddingLeft: 88, lineHeight: 1.7 } },
            '宿主默认模型：' + hostDefaultText + '。两项都留空 = 跟随宿主默认；只填一项不会生效。',
          ),
          h(
            Field,
            { label: '转云文档' },
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
              h(
                'label',
                { style: { display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, cursor: 'pointer' } },
                h('input', {
                  type: 'checkbox',
                  checked: defaults.defaultAsDoc === true,
                  onChange: function (event) {
                    setDefault('defaultAsDoc', event.target.checked);
                  },
                }),
                h('span', { style: { color: DC.dim } }, '默认把 .md 先转成飞书云文档（失败降级发文件）'),
              ),
              h(TextInput, {
                value: defaults.defaultDocFolder,
                placeholder: 'fldcnxxxxx（留空 = 机器人空间根目录）',
                onChange: function (value) {
                  setDefault('defaultDocFolder', value);
                },
              }),
              h(
                'span',
                { style: { fontSize: 10.5, color: DC.dimmer, lineHeight: 1.6 } },
                '文件夹 token 取自飞书云空间文件夹链接（docs/drive 目录 URL 的 folder 参数）或知识库节点；' +
                  '留空则建在机器人所在空间根目录。需要 docx:document 权限。',
              ),
            ),
          ),
          h(
            Field,
            { label: '流式卡片' },
            h(
              'label',
              { style: { display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: defaults.streaming !== false,
                onChange: function (event) {
                  setDefault('streaming', event.target.checked);
                },
              }),
              h(
                'span',
                { style: { color: DC.dim } },
                '飞书 CardKit 打字机效果（关闭则整卡刷新）',
              ),
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 88 } },
            h(GhostButton, { active: true, onClick: saveDefaults }, '保存默认设置'),
            h(
              GhostButton,
              {
                onClick: function () {
                  setDefault('defaultProvider', '');
                  setDefault('defaultModel', '');
                },
                title: '清空 provider/model，改用宿主默认模型',
              },
              '跟随宿主默认',
            ),
            h(InlineFeedback, { status: defaultsStatus }),
          ),
        ),

        // —— 群聊逐群设置 ——
        h(
          Card,
          {
            title: '群聊设置',
            hint: '仅列出 bot 已加入的群',
            extra: h(
              GhostButton,
              { disabled: loadingChats, onClick: loadChats },
              loadingChats ? '读取中…' : '刷新群列表',
            ),
          },
          chatError
            ? h(
                'span',
                { style: { fontSize: 11.5, color: DC.dimmer, overflowWrap: 'anywhere' } },
                '读不到群列表：' + chatError + '（连接建立后重试）',
              )
            : null,
          !chats.length && !chatError
            ? h(
                'span',
                { style: { fontSize: 11.5, color: DC.dimmer } },
                loadingChats ? '正在读取群列表…' : '还没有读到群聊',
              )
            : null,
          chats.length
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', minWidth: 0, overflowX: 'auto' } },
                h(
                  'div',
                  {
                    style: Object.assign({}, rowStyle, {
                      fontSize: 10.5,
                      color: DC.dimmer,
                      paddingTop: 0,
                      paddingBottom: 2,
                    }),
                  },
                  h('span', null, '群'),
                  h('span', null, '工作区'),
                  h('span', null, '预设'),
                  h('span', null, 'provider'),
                  h('span', null, 'model'),
                  h('span', null, '转云文档'),
                  h('span', null, '文件夹 token'),
                  h('span', { style: { justifySelf: 'end' } }, ''),
                ),
                chats.map(chatRow),
              )
            : null,
        ),
      );
    }

    // ---------------------------------------------------------------- 注册

    exports.apply = function apply(ctx) {
      RUNTIME = ctx;
      // slots.inject 自己挂在调用方 fiber 的 effect 上：槽位声明出现时装，收起时卸。
      try {
        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register(
            {
              name: 'settings.section',
              id: 'dsh-feishu',
              order: 20,
              label: function () {
                return '飞书通道';
              },
            },
            FeishuChannelPanel,
          );
        });
      } catch (error) {
        console.error('[dsh-feishu] 注册设置页失败：', error);
      }
    };

    exports.inject = ['slots'];
    // vm 桩测试直接渲染这些组件（别为了测试另造入口）。
    exports.__internal = {
      FeishuChannelPanel: FeishuChannelPanel,
      presetOptions: presetOptions,
      workspaceOptions: workspaceOptions,
      feishuApi: feishuApi,
    };
    return module.exports;
  },
});
