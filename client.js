// 浏览器半边：AI 工作台。
//
// 挂到对话视图的标签页里（conversation.view），和「聊天 / 轨迹」并列。
// 它自己不产生数据，只读取已经存在于浏览器里的对话事件流水
// （ctx.uiConversation.binding(sessionId).target('trajectory')），
// 然后把每一轮 AI 的动作翻译成一句人话：
//   看了哪个文件 / 改了什么 / 跑了什么命令 / 最后结论是什么。
//
// 手写懒加载 CJS 包（window.__ModuleLoader__.load），无需打包工具。
window.__ModuleLoader__.load({
  id: 'dsh-ai-workbench',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    var react = require('react');
    var h = react.createElement;
    var useCallback = react.useCallback;
    var useMemo = react.useMemo;
    var useState = react.useState;
    var useEffect = react.useEffect;
    var useRef = react.useRef;

    // apply() 时写入，组件通过它访问 shell 的客户端服务。
    var RUNTIME = null;

    // ---------------------------------------------------------------- 小工具

    var EMPTY_SNAPSHOT = { eventNodes: [], requests: [] };
    var SILENT = {
      getSnapshot: function () {
        return EMPTY_SNAPSHOT;
      },
      subscribe: function () {
        return function () {};
      },
    };

    function useSource(source, select) {
      var sub = useCallback(
        function (listener) {
          return source.subscribe(listener);
        },
        [source],
      );
      var get = useCallback(
        function () {
          var snapshot = source.getSnapshot();
          return typeof select === 'function' ? select(snapshot) : snapshot;
        },
        [source, select],
      );
      return react.useSyncExternalStore(sub, get, get);
    }

    var EMPTY_SOURCE = {
      subscribe: function () {
        return function () {};
      },
      getSnapshot: function () {
        return null;
      },
    };

    function clip(text, limit) {
      var s = String(text == null ? '' : text)
        .replace(/\s+/g, ' ')
        .trim();
      if (s.length <= limit) return s;
      return s.slice(0, limit - 1) + '…';
    }

    function firstLine(text) {
      var s = String(text == null ? '' : text).trim();
      var at = s.indexOf('\n');
      return at < 0 ? s : s.slice(0, at).trim() + ' …';
    }

    function parseArgs(raw) {
      if (!raw || typeof raw !== 'string') return {};
      try {
        var value = JSON.parse(raw);
        return value && typeof value === 'object' ? value : {};
      } catch (error) {
        return {};
      }
    }

    /** 从参数对象里挑一个像样的短字符串，用来给不认识的工具补一句说明。 */
    function hintOf(args) {
      if (!args || typeof args !== 'object') return '';
      var keys = Object.keys(args);
      for (var i = 0; i < keys.length; i++) {
        var value = args[keys[i]];
        if (typeof value === 'string' && value && value.length <= 400) return value;
        if (typeof value === 'number' || typeof value === 'boolean') return String(value);
      }
      return '';
    }

    /** 从任意内容块数组里取出可见文字（user/assistant/tool-result 通用）。 */
    function blocksText(blocks) {
      if (!blocks || !blocks.length) return '';
      var out = [];
      for (var i = 0; i < blocks.length; i++) {
        var block = blocks[i];
        if (!block) continue;
        if (typeof block.text === 'string') out.push(block.text);
        else if (block.type === 'text' && typeof block.value === 'string') out.push(block.value);
      }
      return out.join('\n').trim();
    }

    function fileOf(args) {
      return (
        args.path ||
        args.file_path ||
        args.filePath ||
        args.file ||
        args.target ||
        args.filename ||
        args.notebook_path ||
        ''
      );
    }

    function baseName(path) {
      var s = String(path || '').replace(/[\\/]+$/, '');
      var at = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
      return at < 0 ? s : s.slice(at + 1);
    }

    function clockOf(ms) {
      if (!ms) return '';
      try {
        var d = new Date(ms);
        return (
          String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
        );
      } catch (error) {
        return '';
      }
    }

    function dayLabel(ms) {
      if (!ms) return '';
      try {
        var d = new Date(ms);
        var now = new Date();
        var sameDay = function (a, b) {
          return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
        };
        if (sameDay(d, now)) return '今天';
        var yesterday = new Date(now.getTime() - 86400000);
        if (sameDay(d, yesterday)) return '昨天';
        return d.getMonth() + 1 + '月' + d.getDate() + '日';
      } catch (error) {
        return '';
      }
    }

    function durationOf(ms) {
      if (!ms || ms < 0) return '';
      if (ms < 1000) return Math.round(ms) + ' 毫秒';
      var sec = ms / 1000;
      if (sec < 60) return (sec < 10 ? sec.toFixed(1) : Math.round(sec)) + ' 秒';
      var min = Math.floor(sec / 60);
      var rest = Math.round(sec - min * 60);
      if (min < 60) return rest ? min + ' 分 ' + rest + ' 秒' : min + ' 分钟';
      var hr = Math.floor(min / 60);
      return hr + ' 小时 ' + (min - hr * 60) + ' 分';
    }

    // ------------------------------------------------- 工具名 → 人话的翻译表
    //
    // 每个动作给一个短标签（看/改/写/跑/搜/找/网/问…）+ 一句说明。
    // 认不出来的工具退回「用了某个工具」，不会空白。

    function describeAction(action) {
      var name = String(action.tool || '').toLowerCase();
      var args = action.args || {};
      var path = fileOf(args);
      var command = args.command || args.cmd || args.script || args.input || '';
      var query = args.query || args.q || args.keywords || '';
      var url = args.url || args.uri || '';

      if (!name) return { tag: '做', text: '执行了一步操作' };

      if (/^read($|_|file)/.test(name) || name === 'readfile') {
        return { tag: '看', text: '看了文件 ' + (path ? baseName(path) : '') + (path ? '' : '（未注明）'), detail: path };
      }
      if (/^(write|create|save)(_|$)/.test(name) || name === 'writefile') {
        return { tag: '写', text: '写了文件 ' + (path ? baseName(path) : '（未注明）'), detail: path };
      }
      if (/^(edit|apply_patch|patch|multiedit|str_replace)/.test(name)) {
        var edits = Array.isArray(args.edits) ? args.edits.length : '';
        return {
          tag: '改',
          text: '改了文件 ' + (path ? baseName(path) : '（未注明）') + (edits ? '（' + edits + ' 处）' : ''),
          detail: path,
        };
      }
      if (/bash|shell|terminal|exec|command/.test(name)) {
        return { tag: '跑', text: '在终端运行：' + clip(firstLine(command) || '（未注明命令）', 90), detail: command };
      }
      if (/^(glob|find|list_dir|ls|tree)/.test(name)) {
        return { tag: '找', text: '找文件：' + clip(args.pattern || args.glob || path || '（未注明）', 60), detail: args.pattern || path };
      }
      if (/^(grep|search_code|rg|ripgrep)/.test(name)) {
        return { tag: '搜', text: '在代码里搜：' + clip(args.pattern || query || '（未注明）', 60), detail: args.pattern || query };
      }
      if (/web_search|^search$|internet|bing|google/.test(name)) {
        return { tag: '网', text: '上网查：' + clip(query || '（未注明）', 60), detail: query };
      }
      if (/web_fetch|fetch|http_get|curl|browse_url|crawl/.test(name)) {
        return { tag: '网', text: '打开网页：' + clip(url || path || '（未注明）', 70), detail: url || path };
      }
      if (/todo/.test(name)) {
        return { tag: '记', text: '更新了任务清单' };
      }
      if (/^(present|deliver)/.test(name)) {
        var files = Array.isArray(args.files) ? args.files : [];
        var names = files
          .map(function (item) {
            return baseName(item && (item.path || item));
          })
          .filter(Boolean);
        return {
          tag: '交',
          text: names.length ? '交付了 ' + names.slice(0, 3).join('、') + (names.length > 3 ? ' 等' : '') : '交付了成果文件',
        };
      }
      if (/subagent|^task$|dispatch_agent/.test(name)) {
        return {
          tag: '派',
          text: '派了个小助手：' + clip(args.description || args.prompt || args.task || '子任务', 60),
          detail: args.prompt || args.task,
        };
      }
      if (/^ask_user|question/.test(name)) {
        return { tag: '问', text: '向你确认了一下情况', detail: args.question };
      }
      if (/image|vision|modlens/.test(name)) {
        return { tag: '图', text: '看了图片' + (path ? ' ' + baseName(path) : ''), detail: path };
      }
      if (/^skill/.test(name)) {
        return { tag: '技', text: '加载了技能 ' + (args.name || ''), detail: args.name };
      }
      if (/compress|context/.test(name)) {
        return { tag: '理', text: '整理了一下上下文（压缩历史）' };
      }
      if (/^ssh_/.test(name)) {
        return { tag: '远', text: '远程执行：' + clip(firstLine(command) || '服务器命令', 60), detail: command };
      }
      if (/^browser_/.test(name)) {
        return { tag: '页', text: '操作了浏览器' + (url ? '：' + clip(url, 50) : ''), detail: url };
      }
      if (/^job_/.test(name)) {
        return { tag: '后', text: '处理了后台任务' + (args.job_id ? '（' + args.job_id + '）' : '') };
      }
      if (/memory|remember|recall|hindsight/.test(name)) {
        return { tag: '忆', text: '查/写了长期记忆', detail: clip(query || args.content || '', 80) };
      }

      if (/working_directory|cd$|chdir/.test(name)) {
        var where = args.path || args.dir || args.directory || args.cwd || (typeof args === 'string' ? args : '');
        if (!where) return { tag: '进', text: '看了看自己在哪个目录', detail: '' };
        return { tag: '进', text: '换到目录：' + clip(where, 70), detail: where };
      }
      if (/plugin_manager|plugin/.test(name)) {
        var what = args.action ? String(args.action) : '操作';
        var who = args.target || args.id || args.name || '';
        return {
          tag: '装',
          text: '管理插件：' + what + (who ? ' ' + clip(who, 40) : ''),
          detail: who,
        };
      }

      var hint = command || query || path || url || args.description || args.prompt || hintOf(args);
      return {
        tag: '用',
        text: '用了工具「' + name + '」' + (hint ? '：' + clip(firstLine(hint), 60) : ''),
        detail: hint,
      };
    }

    // -------------------------------------------------------- 把流水折成「轮」

    /**
     * 把会话事件节点折成一轮一轮：
     * 每条 user / steering 消息开一轮，后面的 assistant / tool-result 挂到这一轮。
     */
    function buildTurns(nodes) {
      var turns = [];
      var current = null;
      var callsById = new Map();

      function open(time) {
        if (!current) {
          current = {
            index: turns.length + 1,
            kind: 'auto',
            time: time || 0,
            prompt: '',
            actions: [],
            texts: [],
            errors: [],
            start: time || 0,
            end: time || 0,
          };
          turns.push(current);
        }
        return current;
      }

      for (var i = 0; i < nodes.length; i++) {
        var node = nodes[i];
        if (!node) continue;

        if (node.kind === 'user' || node.kind === 'steering') {
          current = {
            index: turns.length + 1,
            kind: node.kind,
            time: node.time || 0,
            prompt: blocksText(node.content),
            actions: [],
            texts: [],
            errors: [],
            start: node.time || 0,
            end: node.time || 0,
          };
          turns.push(current);
          continue;
        }

        if (node.kind === 'assistant') {
          var turn = open(node.time);
          turn.end = Math.max(turn.end, node.time || 0);
          var blocks = node.blocks || [];
          for (var j = 0; j < blocks.length; j++) {
            var block = blocks[j];
            if (!block) continue;
            if (block.kind === 'text' && block.text) turn.texts.push(block.text);
            else if (block.kind === 'reasoning') turn.thinking = (turn.thinking || 0) + 1;
            else if (block.kind === 'tool-call') {
              var action = {
                callId: block.callId,
                tool: block.name,
                args: parseArgs(block.argsRaw),
                raw: block.argsRaw,
                status: 'running',
                startedAt: node.time,
                output: '',
                error: '',
              };
              turn.actions.push(action);
              if (block.callId) callsById.set(block.callId, action);
            }
          }
          continue;
        }

        if (node.kind === 'tool-result') {
          var owner = open(node.time);
          owner.end = Math.max(owner.end, node.time || 0);
          var target = node.callId ? callsById.get(node.callId) : null;
          if (!target) {
            target = {
              callId: node.callId,
              tool: (node.call && node.call.name) || '',
              args: parseArgs(node.call && node.call.argsRaw),
              status: 'running',
              output: '',
              error: '',
            };
            owner.actions.push(target);
          }
          target.status = node.isError ? 'error' : 'ok';
          if (node.callTime && node.time) target.duration = node.time - node.callTime;
          target.output = blocksText(node.content);
          if (node.isError) {
            target.error =
              clip(target.output, 160) ||
              (node.error && (node.error.reason || node.error.name)) ||
              '执行失败了';
          }
          continue;
        }

        if (node.kind === 'turn-error') {
          var failed = open(node.time);
          failed.end = Math.max(failed.end, node.time || 0);
          failed.errors.push(node.message ? node.message : node.code ? '出错：' + node.code : '这一轮出错了');
          continue;
        }

        if (node.kind === 'command') {
          var cmdTurn = open(node.time);
          cmdTurn.actions.push({
            tool: '命令',
            args: { command: ((node.name || '') + ' ' + (node.args || '')).trim() },
            status: node.outcome ? (node.outcome.kind === 'success' ? 'ok' : 'error') : 'running',
            output: (node.outcome && node.outcome.text) || '',
          });
          continue;
        }

        if (node.kind === 'compaction') {
          open(node.time).compacted = true;
          continue;
        }
        // context / unknown / model-retry：日常不需要看，跳过。
      }

      return turns;
    }

    /** 从所有命令里挑出被删掉的临时文件（只在真正 rm 的那一段里找），这些文件不算「动过的文件」。 */
    function deletedBasenames(turns) {
      var dead = {};
      for (var i = 0; i < turns.length; i++) {
        var actions = turns[i].actions || [];
        for (var j = 0; j < actions.length; j++) {
          if (describeAction(actions[j]).tag !== '跑') continue;
          var cmd = (actions[j].args && actions[j].args.command) || '';
          if (!cmd || typeof cmd !== 'string') continue;
          var segments = cmd.split(new RegExp('&&|;|\\|\\||\\n'));
          for (var s = 0; s < segments.length; s++) {
            var segment = segments[s].trim();
            if (!/^(rm|del|erase|Remove-Item)(\s|$)/i.test(segment)) continue;
            var words = segment.split(/\s+/);
            for (var w = 1; w < words.length; w++) {
              var word = words[w].replace(/^["']|["']$/g, '');
              if (!word || word.charAt(0) === '-') continue;
              if (word.indexOf('/') === -1 && word.indexOf('\\') === -1 && word.indexOf('.') === -1) continue;
              var name = baseName(word);
              if (name) dead[name] = true;
            }
          }
        }
      }
      return dead;
    }

    /** 全局统计：多少轮、多少动作、碰过哪些文件、跑了多少命令。 */
    function summarize(turns, dead) {
      var stat = {
        turns: turns.length,
        actions: 0,
        failed: 0,
        running: 0,
        files: {},
        changed: {},
        commands: 0,
        start: 0,
        end: 0,
      };
      for (var i = 0; i < turns.length; i++) {
        var turn = turns[i];
        if (!stat.start || (turn.start && turn.start < stat.start)) stat.start = turn.start || stat.start;
        if (turn.end > stat.end) stat.end = turn.end;
        for (var j = 0; j < turn.actions.length; j++) {
          var action = turn.actions[j];
          stat.actions += 1;
          if (action.status === 'error') stat.failed += 1;
          if (action.status === 'running') stat.running += 1;
          var info = describeAction(action);
          var path = fileOf(action.args || {});
          var name = path ? baseName(path) : '';
          var scratch = !!name && (name.charAt(0) === '_' || name.charAt(0) === '.');
          var gone = !!(dead && name && dead[name]);
          if (path && !gone && !scratch) stat.files[path] = true;
          if (info.tag === '改' || info.tag === '写') {
            if (path && !gone && !scratch) stat.changed[path] = true;
            stat.commands += 0;
          }
          if (info.tag === '跑') stat.commands += 1;
        }
      }
      stat.fileCount = Object.keys(stat.files).length;
      stat.changedCount = Object.keys(stat.changed).length;
      stat.changedList = Object.keys(stat.changed);
      return stat;
    }

    // ------------------------------------------------------------------ 样式

    var COLORS = {
      ok: 'var(--dsw-alias-state-success-primary, #22a06b)',
      error: 'var(--dsw-alias-state-error-primary, #d64545)',
      running: 'var(--dsw-alias-state-business-primary, #2f7dd1)',
      text: 'var(--dsw-alias-label-primary, inherit)',
      dim: 'var(--dsw-alias-label-secondary, #aab4c8)',
      dimmer: 'var(--dsw-alias-label-tertiary, #828da3)',
      border: 'var(--dsw-alias-border-l2, rgba(127,127,127,0.22))',
      soft: 'var(--dsw-alias-border-l1, rgba(127,127,127,0.14))',
      card: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.04))',
      card2: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.07))',
      mono: 'var(--dsw-alias-markdown-code-block, rgba(127,127,127,0.10))',
      link: 'var(--dsw-alias-link, #2f7dd1)',
      edge: 'var(--dsw-alias-border-l3, rgba(127,127,127,0.34))',
      page: 'transparent',
      hover: 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.10))',
      accent: 'var(--dsw-alias-state-business-primary, #2f7dd1)',
      accentSoft: 'rgba(47,125,209,0.12)',
      errorSoft: 'rgba(214,69,69,0.10)',
    };

    var TAG_COLOR = {
      看: 'var(--dsw-alias-state-business-primary, #2f7dd1)',
      写: 'var(--dsw-alias-state-success-primary, #22a06b)',
      改: 'var(--dsw-alias-state-warn-primary, #c98a12)',
      跑: 'var(--dsw-alias-state-business-primary, #2f7dd1)',
      搜: 'var(--dsw-alias-state-business-tertiary, #6a8fd0)',
      找: 'var(--dsw-alias-state-business-tertiary, #6a8fd0)',
      网: 'var(--dsw-alias-state-business-tertiary, #6a8fd0)',
      交: 'var(--dsw-alias-state-success-primary, #22a06b)',
      派: 'var(--dsw-alias-state-warn-primary, #c98a12)',
      问: 'var(--dsw-alias-state-warn-primary, #c98a12)',
      图: 'var(--dsw-alias-state-business-primary, #2f7dd1)',
      记: 'var(--dsw-alias-label-secondary, #666)',
      技: 'var(--dsw-alias-label-secondary, #666)',
      理: 'var(--dsw-alias-label-secondary, #666)',
      远: 'var(--dsw-alias-state-business-primary, #2f7dd1)',
      页: 'var(--dsw-alias-state-business-primary, #2f7dd1)',
      后: 'var(--dsw-alias-label-secondary, #666)',
      忆: 'var(--dsw-alias-label-secondary, #666)',
      用: 'var(--dsw-alias-label-secondary, #666)',
      做: 'var(--dsw-alias-label-secondary, #666)',
    };

    var tagStyle = function (tag) {
      return {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 18,
        height: 18,
        borderRadius: 5,
        fontSize: 11,
        lineHeight: 1,
        flex: '0 0 auto',
        marginTop: 1,
        color: '#fff',
        background: TAG_COLOR[tag] || COLORS.dim,
        fontWeight: 600,
      };
    };

    var dotStyle = function (status) {
      var color = status === 'error' ? COLORS.error : status === 'running' ? COLORS.running : COLORS.ok;
      return {
        width: 6,
        height: 6,
        borderRadius: 99,
        background: color,
        flex: '0 0 auto',
        marginTop: 6,
        opacity: status === 'running' ? 0.85 : 1,
      };
    };

    // ---------------------------------------------------------------- 组件

    function Chip(props) {
      return h(
        'span',
        {
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            padding: '2px 8px',
            borderRadius: 999,
            border: '1px solid ' + COLORS.soft,
            background: COLORS.card2,
            fontSize: 11.5,
            color: COLORS.dim,
            whiteSpace: 'nowrap',
          },
        },
        props.children,
      );
    }

    /** 统计小卡片：一个大数字 + 一句说明。 */
    function StatCard(props) {
      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 1,
            minWidth: 0,
            padding: '8px 11px 7px',
            border: '1px solid ' + COLORS.soft,
            borderRadius: 10,
            background: COLORS.card,
          },
        },
        h(
          'div',
          {
            style: {
              fontSize: 18,
              fontWeight: 650,
              lineHeight: 1.25,
              color: props.tone || COLORS.text,
              letterSpacing: 0.2,
              whiteSpace: 'nowrap',
            },
          },
          props.value,
        ),
        h(
          'div',
          {
            style: {
              fontSize: 11,
              color: COLORS.dimmer,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            },
          },
          props.label,
        ),
      );
    }

    /** 动过的文件，做成一张卡片，文件名后面带完整路径的悬浮提示。 */
    function FilesCard(props) {
      var list = props.list || [];
      return h(
        'div',
        {
          style: {
            border: '1px solid ' + COLORS.soft,
            borderRadius: 10,
            background: COLORS.card,
            padding: '9px 11px 8px',
            maxWidth: 720,
          },
        },
        h('div', { style: { fontSize: 11, color: COLORS.dimmer, marginBottom: 6 } }, '动过的文件 ' + list.length + ' 个'),
        h(
          'div',
          { style: { display: 'flex', gap: 5, flexWrap: 'wrap' } },
          list.slice(0, 24).map(function (path) {
            return h(
              'span',
              {
                key: path,
                title: path,
                style: {
                  fontSize: 11.5,
                  color: COLORS.dim,
                  background: COLORS.card2,
                  border: '1px solid ' + COLORS.soft,
                  borderRadius: 6,
                  padding: '1px 7px',
                  fontFamily: 'ui-monospace, Menlo, Consolas, monospace',
                  maxWidth: 220,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
              },
              baseName(path),
            );
          }),
          list.length > 24 ? h('span', { style: { fontSize: 11.5, color: COLORS.dimmer } }, '等 ' + list.length + ' 个') : null,
        ),
      );
    }

    function ActionRow(props) {
      var action = props.action;
      var info = describeAction(action);
      var [open, setOpen] = useState(false);
      var detail = info.detail || action.raw || action.output || '';
      var expandable = !!detail || action.status === 'error';
      var statusText = action.status === 'error' ? '失败' : action.status === 'running' ? '进行中' : '';

      return h(
        'div',
        { style: { padding: '3px 0' } },
        h(
          'div',
          {
            onClick: expandable
              ? function () {
                  setOpen(!open);
                }
              : undefined,
            style: {
              display: 'flex',
              alignItems: 'flex-start',
              gap: 8,
              cursor: expandable ? 'pointer' : 'default',
            },
          },
          h('span', { style: tagStyle(info.tag) }, info.tag),
          h(
            'span',
            {
              style: {
                fontSize: 12.5,
                lineHeight: 1.7,
                color: COLORS.text,
                wordBreak: 'break-word',
                flex: '1 1 auto',
                minWidth: 0,
                display: '-webkit-box',
                WebkitLineClamp: 2,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
              },
            },
            info.text,
          ),
          action.duration
            ? h('span', { style: { fontSize: 11.5, color: COLORS.dimmer, whiteSpace: 'nowrap', marginTop: 3 } }, durationOf(action.duration))
            : null,
          statusText
            ? h(
                'span',
                {
                  style: {
                    fontSize: 11.5,
                    whiteSpace: 'nowrap',
                    marginTop: 3,
                    color: action.status === 'error' ? COLORS.error : COLORS.running,
                  },
                },
                statusText,
              )
            : null,
        ),
        action.status === 'error' && action.error && !open
          ? h('div', { style: { fontSize: 12, color: COLORS.error, marginLeft: 26, marginTop: 1 } }, clip(action.error, 220))
          : null,
        open && detail
          ? h(
              'div',
              {
                style: {
                  marginLeft: 26,
                  marginTop: 4,
                  padding: '7px 9px',
                  borderRadius: 6,
                  background: COLORS.mono,
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                  fontSize: 11.5,
                  lineHeight: 1.6,
                  color: COLORS.dim,
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-all',
                  maxHeight: 220,
                  overflow: 'auto',
                },
              },
              clip(action.status === 'error' ? action.error || detail : detail, 1200),
            )
          : null,
      );
    }

    /** 一轮里的动作按类型数一数，拼成一句人话，例如“看了 8 个文件、跑了 3 条命令、改了 1 个文件”。 */
    function turnSummary(turn) {
      var actions = turn.actions || [];
      var counts = { 看: 0, 写: 0, 改: 0, 跑: 0, 找: 0, 搜: 0, 网: 0, 派: 0 };
      var failed = 0;
      var files = {};
      var fileCount = 0;
      for (var i = 0; i < actions.length; i++) {
        var action = actions[i];
        var tag = describeAction(action).tag;
        if (tag in counts) counts[tag] += 1;
        if (action.status === 'error') failed += 1;
        if (tag === '写' || tag === '改') {
          var args = action.args && typeof action.args === 'object' ? action.args : {};
          var file = args.path || args.file_path || args.filePath || args.file || '';
          var key = typeof file === 'string' ? file : '';
          if (key && !files[key]) {
            files[key] = true;
            fileCount += 1;
          }
        }
      }
      var parts = [];
      if (counts['看']) parts.push('看了 ' + counts['看'] + ' 次文件');
      if (counts['找'] || counts['搜']) parts.push('翻查了 ' + (counts['找'] + counts['搜']) + ' 次目录/代码');
      if (counts['跑']) parts.push('跑了 ' + counts['跑'] + ' 条命令');
      if (counts['网']) parts.push('上了 ' + counts['网'] + ' 次网');
      if (counts['写'] || counts['改']) {
        var touched = fileCount || counts['写'] + counts['改'];
        parts.push('动了 ' + touched + ' 个文件');
      }
      if (counts['派']) parts.push('派了 ' + counts['派'] + ' 个小助手');
      if (failed) parts.push('失败 ' + failed + ' 次');
      if (!parts.length) return '';
      return '这轮：' + parts.join('，');
    }

    /** 兜底复制：剪贴板 API 不可用时用隐藏的 textarea + execCommand。 */
    function fallbackCopy(text) {
      try {
        var area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.top = '-1000px';
        document.body.appendChild(area);
        area.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(area);
        return !!ok;
      } catch (error) {
        return false;
      }
    }

    /** 把整个工作台拼成纯文字，方便复制到笔记或聊天窗口。 */
    function buildDigest(turns, stat, cwd, title) {
      var lines = [];
      lines.push('AI 工作台' + (title ? ' · ' + title : ''));
      if (cwd) lines.push('文件夹：' + cwd);
      var head = [stat.turns + ' 轮对话', stat.actions + ' 个动作'];
      if (stat.changedCount) head.push('改了 ' + stat.changedCount + ' 个文件');
      if (stat.commands) head.push('跑了 ' + stat.commands + ' 条命令');
      if (stat.failed) head.push('失败 ' + stat.failed + ' 次');
      if (stat.start && stat.end && stat.end > stat.start) head.push('共 ' + durationOf(stat.end - stat.start));
      lines.push(head.join('，'));
      lines.push('');
      for (var i = 0; i < turns.length; i++) {
        var turn = turns[i];
        lines.push('第 ' + turn.index + ' 轮  ' + clockOf(turn.time));
        lines.push('问：' + clip((turn.prompt || '').replace(/\s+/g, ' ').trim(), 200));
        var brief = turnSummary(turn);
        if (brief) lines.push(brief);
        var actions = turn.actions || [];
        for (var j = 0; j < actions.length; j++) {
          var action = actions[j];
          var described = describeAction(action);
          var tail = action.status === 'error' ? '（失败）' : action.duration ? '（' + durationOf(action.duration) + '）' : '';
          lines.push('  - ' + described.text + tail);
        }
        if (turn.errors && turn.errors.length) lines.push('出错了：' + clip(turn.errors.join('；'), 200));
        var conclusion = turn.texts && turn.texts.length ? turn.texts[turn.texts.length - 1] : '';
        if (conclusion) lines.push('答：' + clip(conclusion.replace(/\s+/g, ' ').trim(), 300));
        lines.push('');
      }
      return lines.join('\n');
    }
    /** 把一段回答压成一句能读的结论：去掉代码块、链接、markdown 记号，取第一句像样的话。 */
    function firstSentence(text) {
      var clean = String(text || '')
        .replace(/\r/g, '')
        .replace(/```[\s\S]*?```/g, '\n')
        .replace(/`([^`]*)`/g, '$1')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/^#{1,6}\s*/gm, '')
        .replace(/^\s*[-*+]\s+/gm, '')
        .replace(/^\s*\d+[.)、]\s*/gm, '')
        .replace(/\*\*|__/g, '')
        .replace(/[ \t]+/g, ' ');
      var lines = clean.split(/[。！？!?\n]+/);
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i].replace(/\s+/g, ' ').trim();
        if (line.length >= 8) return line;
      }
      return '';
    }

    /** 这一轮动过几个文件（去重，只算个数量，不列名字）。 */
    function turnFileCount(turn) {
      var seen = {};
      var actions = (turn && turn.actions) || [];
      for (var i = 0; i < actions.length; i++) {
        var action = actions[i];
        var tag = describeAction(action).tag;
        if (tag !== '写' && tag !== '改') continue;
        var args = action.args && typeof action.args === 'object' ? action.args : {};
        var file = args.path || args.file_path || args.filePath || args.file || '';
        if (typeof file === 'string' && file) seen[file] = true;
      }
      return Object.keys(seen).length;
    }

    /** 挑出「清单项」：以 -、*、+、1.、1、 开头的行，AI 自己列的清单基本就是它做的事。 */
    function bulletsOf(text) {
      var out = [];
      var lines = String(text || '').split(/\r?\n/);
      for (var i = 0; i < lines.length; i++) {
        var match = /^\s{0,3}(?:[-*+]|(?:\d{1,2})[.、)])\s+(.+?)\s*$/.exec(lines[i]);
        if (!match) continue;
        var line = match[1]
          .replace(/\*\*|__/g, '')
          .replace(/`/g, '')
          .trim();
        if (line.length >= 4) out.push(line);
      }
      return out;
    }

    /** 把一条清单项压成「功能名」这种短句：标题在冒号前就用冒号前那半句。 */
    var GENERIC_START = /^(总之|综上|总结|说明|概述|实现概述|功能点说明|这部分|以上|本次|下面是|如下|注意|备注)/;

    function featureLine(raw) {
      var text = String(raw || '')
        .replace(/[*_]{1,3}/g, '')
        .replace(/`/g, '')
        .replace(/^[\s​•●○·・-]+/, '')
        .replace(/^[0-9]{1,2}[.、)\s]*/, '')
        .replace(/^[①-⑳❶-➓]\s*/, '')
        .trim();
      if (!text) return '';
      var cut = text.indexOf('：');
      if (cut < 0) cut = text.indexOf(':');
      if (cut > 1 && cut <= 26) {
        // 「功能精简：只保留四个标签」这种带小标题的，整句留着，读起来像小结
        var head = text.slice(0, cut).trim();
        var tail = text.slice(cut + 1).trim();
        if (tail.length >= 6) {
          if (GENERIC_START.test(head)) return clip(tail, 110);
          return clip(head + '：' + tail, 110);
        }
        if (head.length >= 4 && !GENERIC_START.test(head)) return clip(head, 40);
      }
      var sentence = firstSentence(text) || text;
      if (GENERIC_START.test(sentence)) {
        var rest = sentence.replace(GENERIC_START, '').replace(/^[，,。:：\s]+/, '');
        sentence = firstSentence(rest) || rest;
      }
      if (!sentence || GENERIC_START.test(sentence)) return '';
      var clipped = clip(sentence, 110)
        .replace(/[：:，,、\s]+$/, '')
        .trim();
      return clipped.length >= 4 ? clipped : '';
    }

    /** 去掉 markdown 记号，留一句干净的普通话。 */
    function plainText(raw) {
      return String(raw || '')
        .replace(/[*_]{1,3}/g, '')
        .replace(/`/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/^[\s\u200b•●○·・-]+/, '')
        .replace(/\s+/g, ' ')
        .trim();
    }

    // =============================================================== 基础设施

    var API_BASE = '/ai-workbench/api';

    // 模块第二列的子菜单：顺序和图标固定，数据按业务模块 id 过滤
    var SUB_ITEMS = [
      { key: 'feishu', label: '消息', icon: IconFeishu },
      { key: 'items', label: '事项', icon: IconGrid },
      { key: 'todos', label: '待办', icon: IconCheck },
      { key: 'sessions', label: '处理会话', icon: IconChat },
      { key: 'settings', label: '设置', glyph: '⚙' },
    ];
    var SUB_KEYS = ['home', 'todos', 'items', 'feishu', 'experience', 'sessions', 'settings'];
    // 监听群聊（G2/G3）分类筛选里「未分配」的哨兵值；分类 id 约束是 [a-z0-9_-]，不会撞上
    var CLASS_FILTER_NONE = '__unassigned__';

    var CATEGORY_LIST = [
      { key: 'bug', label: '报错故障' },
      { key: 'ask', label: '提问求助' },
      { key: 'need', label: '需求排期' },
      { key: 'notice', label: '通知同步' },
      { key: 'other', label: '其他' },
    ];

    function categoryLabel(key) {
      for (var i = 0; i < CATEGORY_LIST.length; i++) {
        if (CATEGORY_LIST[i].key === key) return CATEGORY_LIST[i].label;
      }
      return '其他';
    }

    // 写请求排队，免得连点两次互相盖掉。
    var writeQueue = Promise.resolve();

    /** 调本机工作台接口（/ai-workbench/api 下的那套）。 */
    function api(pathname, body) {
      var options = { headers: {} };
      if (body !== undefined) {
        options.method = 'POST';
        options.headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(body);
      }
      var run = writeQueue.then(function () {
        return fetch(API_BASE + pathname, options);
      });
      if (body !== undefined) {
        writeQueue = run.then(
          function () {},
          function () {},
        );
      }
      return run.then(function (response) {
        return response.text().then(function (text) {
          var payload = null;
          try {
            payload = text ? JSON.parse(text) : null;
          } catch (error) {
            payload = null;
          }
          if (!response.ok) throw new Error((payload && payload.error) || '接口出错：' + response.status);
          return payload;
        });
      });
    }

    /**
     * 调 dsh-feishu 插件的本机接口（/dsh-feishu/api，同源代理到宿主）。
     * 没装该插件时路由不存在（404）或返回非 JSON，这里统一抛出可读错误；
     * 飞书长连接与凭证由 dsh-feishu 统一管理，工作台只读写它的状态。
     */
    function feishuApi(pathname, body) {
      var options = { headers: {} };
      if (body !== undefined) {
        options.method = 'POST';
        options.headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(body);
      }
      return fetch('/dsh-feishu/api' + pathname, options).then(function (response) {
        return response.text().then(function (text) {
          var payload = null;
          try {
            payload = text ? JSON.parse(text) : null;
          } catch (error) {
            payload = null;
          }
          if (!response.ok) {
            throw new Error((payload && payload.error) || 'feishu 插件未安装或未启用（/dsh-feishu/api ' + response.status + '）');
          }
          return payload;
        });
      });
    }

    function openUrl(url) {
      if (!url) return;
      try {
        window.open(url, '_blank', 'noopener,noreferrer');
      } catch (error) {
        location.href = url;
      }
    }

    /** 工作台数据：进面板读一次，之后每 60 秒静默刷新（飞书那边来了新消息会自己冒出来）。 */
    function useWorkbenchData() {
      var [state, setState] = useState({ status: 'loading', data: null, error: '' });
      var alive = useRef(true);
      var load = useCallback(function (quiet) {
        return api('/state')
          .then(function (payload) {
            if (!alive.current) return;
            setState({ status: 'ready', data: payload, error: '' });
          })
          .catch(function (error) {
            if (!alive.current) return;
            var message = String(error && error.message ? error.message : error);
            setState(function (prev) {
              if (quiet && prev.data) return Object.assign({}, prev, { error: message });
              return { status: 'error', data: null, error: message };
            });
          });
      }, []);
      useEffect(
        function () {
          alive.current = true;
          load(false);
          var timer = setInterval(function () {
            load(true);
          }, 60000);
          return function () {
            alive.current = false;
            clearInterval(timer);
          };
        },
        [load],
      );
      return {
        state: state,
        reload: function () {
          return load(false);
        },
      };
    }

    // 主题：仅深空（deepspace）。DC 为固定颜色 + 结构令牌，组件只读 DC；不再有多主题切换。
    var MONO_FONT = 'ui-monospace, SFMono-Regular, Consolas, monospace';
    var DC = {
      ok: '#7fd8a8', error: '#ff9f8a', running: '#9fc6ff',
      text: '#e2e8f5', dim: '#b0bcd2', dimmer: '#8a96af',
      border: 'rgba(159,198,255,0.16)', soft: 'rgba(159,198,255,0.09)', edge: 'rgba(159,198,255,0.28)',
      card: 'rgba(11,14,22,0.72)', card2: 'rgba(18,22,35,0.82)',
      mono: 'rgba(159,198,255,0.08)', link: '#9fc6ff', hover: 'rgba(159,198,255,0.08)',
      accent: '#9fc6ff', accentSoft: 'rgba(159,198,255,0.13)', warn: '#e8c98a',
      page: '#05060a',
      glow: '0 0 0 1px rgba(159,198,255,0.08), 0 18px 50px rgba(0,0,0,0.5)',
      glass: 'inset 0 1px 0 rgba(255,255,255,0.03)',
      grad: 'linear-gradient(90deg,#9fc6ff,#6f9fd8)',
      monoFont: MONO_FONT,
      pageImage: 'radial-gradient(900px 420px at 12% -8%, rgba(45,80,160,0.10), transparent)',
      topbarBg: 'rgba(8,10,17,0.6)', topbarBlur: 'blur(8px)',
      digitFont: MONO_FONT, digitWeight: 700, digitGlow: '0 0 14px rgba(159,198,255,0.22)',
      displayFont: 'inherit',
      radius: 14, radiusSm: 8, edgeW: 1, cardEdge: 'rgba(159,198,255,0.09)',
      shadow: '0 10px 28px rgba(0,0,0,0.32)',
      pillMode: 'soft', navMode: 'underline',
      topbarText: null, topbarActive: null, btnBorder: '1px solid rgba(159,198,255,0.16)', btnText: null,
      searchRadius: 999, ink: 'rgba(159,198,255,0.16)', onInk: '#0a0e16', hi: '#9fc6ff',
      rowLine: 'rgba(159,198,255,0.09)', aiBg: 'rgba(159,198,255,0.13)',
      catBug: '#ff9f8a', catAsk: '#e8c98a', catNeed: '#9fc6ff', catNotice: '#7fd8c0',
    };
    // 深空组件增强层：仅注入 CSS（动画 / 辉光 / 光条 / 扫光），不改任何业务逻辑。
    function ensureDeepspaceStyles() {
      if (typeof document === 'undefined' || !document || typeof document.getElementById !== 'function' || !document.head || typeof document.createElement !== 'function') return;
      if (document.getElementById('aiw-deepspace-css')) return;
      var el = document.createElement('style');
      el.id = 'aiw-deepspace-css';
      el.textContent =
        '@keyframes aiwPulse{0%,100%{box-shadow:0 0 0 0 rgba(159,198,255,.5);opacity:1}50%{box-shadow:0 0 0 4px rgba(159,198,255,0);opacity:.6}}' +
        '@keyframes aiwRowIn{from{opacity:0;transform:translateX(-8px)}to{opacity:1;transform:none}}' +
        '@keyframes aiwSecIn{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}' +
        '@keyframes aiwShimmer{0%{transform:translateX(-100%)}60%,100%{transform:translateX(100%)}}' +
        '.aiw-live{animation:aiwPulse 2s ease-in-out infinite}' +
        '.aiw-stagger>*{animation:aiwRowIn .38s ease backwards}' +
        '.aiw-stagger>*:nth-child(1){animation-delay:0ms}.aiw-stagger>*:nth-child(2){animation-delay:45ms}.aiw-stagger>*:nth-child(3){animation-delay:90ms}.aiw-stagger>*:nth-child(4){animation-delay:135ms}.aiw-stagger>*:nth-child(5){animation-delay:180ms}.aiw-stagger>*:nth-child(6){animation-delay:225ms}.aiw-stagger>*:nth-child(7){animation-delay:270ms}.aiw-stagger>*:nth-child(8){animation-delay:315ms}.aiw-stagger>*:nth-child(9){animation-delay:360ms}.aiw-stagger>*:nth-child(10){animation-delay:405ms}.aiw-stagger>*:nth-child(11){animation-delay:450ms}.aiw-stagger>*:nth-child(12){animation-delay:495ms}' +
        '.aiw-row{position:relative;transition:background .15s}' +
        '.aiw-row::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;border-radius:2px;background:var(--c,transparent);opacity:.55;transition:opacity .15s,box-shadow .15s}' +
        '.aiw-row:hover::before{opacity:1;box-shadow:0 0 8px var(--c,transparent)}' +
        '.aiw-stripe{filter:drop-shadow(0 0 4px rgba(159,198,255,.35))}' +
        '.aiw-tile{position:relative;overflow:hidden;transition:transform .18s ease,border-color .18s,box-shadow .18s}' +
        '.aiw-tile::before{content:"";position:absolute;top:0;right:0;width:40px;height:40px;background:radial-gradient(circle at top right,rgba(159,198,255,.16),transparent 70%);pointer-events:none}' +
        '.aiw-tile:hover{transform:translateY(-2px);box-shadow:0 8px 24px rgba(0,0,0,.4),0 0 14px rgba(159,198,255,.12)}' +
        '.aiw-card{transition:border-color .18s,box-shadow .18s}' +
        '.aiw-card:hover{box-shadow:0 10px 30px rgba(0,0,0,.4)}' +
        '.aiw-ai{position:relative;overflow:hidden}' +
        '.aiw-ai::after{content:"";position:absolute;inset:0;background:linear-gradient(100deg,transparent 32%,rgba(159,198,255,.10) 50%,transparent 68%);transform:translateX(-100%);animation:aiwShimmer 2.8s ease-in-out infinite;pointer-events:none}' +
        '.aiw-sec{animation:aiwSecIn .4s ease backwards}' +
        '@media (prefers-reduced-motion: reduce){.aiw-live,.aiw-ai::after,.aiw-stagger>*,.aiw-sec{animation:none}.aiw-tile,.aiw-card,.aiw-row{transition:none}}';
      document.head.appendChild(el);
    }
    ensureDeepspaceStyles();

    // 设计令牌：字号 / 间距 / 圆角统一收敛，改密度或主题一处生效（新组件优先用这些）。
    var TYPE = { xs: 10.5, sm: 11.5, md: 12.5, lg: 13.5, xl: 15, hero: 24 };
    var SPACE = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 };
    var RADIUS = { sm: Math.max(4, DC.radiusSm - 2), md: Math.max(6, DC.radius - 3), lg: DC.radius, pill: 999 };
    // 列表密度：紧凑 / 舒适，localStorage 记忆；行内边距统一走这里。
    function isDense() {
      try { return localStorage.getItem('aiw.dense') === '1'; } catch (e) { return false; }
    }
    function rowPadY() { return isDense() ? 4 : 9; }

    /** 把任意主题色按比例调成半透明，替代 color + '33' 这类无效写法。 */
    function colorMix(color, percent) {
      return 'color-mix(in srgb, ' + color + ' ' + percent + '%, transparent)';
    }

    // 工具栏下拉统一样式（消息 / 待办 / 事项工具栏共用，别各写一套字号圆角）
    function TOOL_SELECT_STYLE() {
      return {
        fontSize: 11.5,
        background: DC.card2,
        color: DC.dim,
        border: '1px solid ' + DC.border,
        borderRadius: DC.radiusSm,
        padding: '4px 7px',
        fontFamily: 'inherit',
        cursor: 'pointer',
        maxWidth: 190,
        flex: '0 0 auto',
      };
    }

    // ---------------------------------------------------------------- 小组件

    function DarkEmptyState(props) {
      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 6,
            padding: '26px 16px',
            border: '1px dashed ' + DC.soft,
            borderRadius: DC.radius,
            background: DC.card,
          },
        },
        h('span', { style: { fontSize: 12.5, color: DC.dim } }, props.title || '这里还空着'),
        props.hint
          ? h(
              'span',
              {
                style: { fontSize: 11.5, color: DC.dimmer, textAlign: 'center', lineHeight: 1.8, maxWidth: 440 },
              },
              props.hint,
            )
          : null,
        props.actionLabel && typeof props.onAction === 'function'
          ? h(GhostButton, { onClick: props.onAction, active: true }, props.actionLabel)
          : null,
      );
    }

    /** 取数中的骨架：几条灰条，别让视图先闪一下「空了」再跳出内容。 */
    function LoadingBlock(props) {
      var rows = props && props.rows ? props.rows : 4;
      var bars = [];
      for (var i = 0; i < rows; i++) {
        bars.push(
          h('div', {
            key: i,
            style: {
              height: i === 0 ? 16 : 34,
              borderRadius: 8,
              background: DC.soft,
              opacity: 0.55 - i * 0.06,
            },
          }),
        );
      }
      return h(
        'div',
        {
          role: 'status',
          style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 2px', minWidth: 0 },
        },
        h('div', { style: { fontSize: 11.5, color: DC.dimmer } }, (props && props.label) || '正在加载…'),
        bars,
      );
    }

    /** 取数失败：错误文案 + 重试。重试回调由各视图传（reload / reloadShared）。 */
    function LoadErrorState(props) {
      return h(
        'div',
        {
          role: 'alert',
          style: {
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 8,
            padding: '22px 16px',
            border: '1px dashed ' + colorMix(DC.error, 28),
            borderRadius: DC.radius,
            background: colorMix(DC.error, 6),
            minWidth: 0,
          },
        },
        h('span', { style: { fontSize: 12.5, color: DC.error, textAlign: 'center' } }, props.title || '数据读不出来'),
        props.message
          ? h(
              'span',
              { style: { fontSize: 11.5, color: DC.dimmer, textAlign: 'center', lineHeight: 1.75, maxWidth: 460, overflowWrap: 'anywhere' } },
              String(props.message),
            )
          : null,
        props.onRetry
          ? h(
              GhostButton,
              { onClick: props.onRetry, title: props.retryHint || '再读一次' },
              props.retryLabel || '重试',
            )
          : null,
      );
    }

    function Card(props) {
      var collapsible = props.collapsible !== false && !!props.title;
      var [open, setOpen] = useState(props.open !== false);
      return h(
        'section',
        {
          className: 'aiw-card',
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            border: DC.edgeW + 'px solid ' + DC.cardEdge,
            borderRadius: RADIUS.lg,
            background: DC.card,
            boxShadow: DC.shadow !== 'none' ? DC.shadow : DC.glass,
            padding: '12px 14px',
            minWidth: 0,
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 7, minHeight: 20, paddingBottom: 8, borderBottom: '1px solid ' + DC.rowLine } },
          props.icon ? h('span', { style: { color: DC.accent, display: 'inline-flex' } }, props.icon) : null,
          h('span', { style: { fontSize: 12.5, fontWeight: 650, color: DC.text, letterSpacing: '0.3px', fontFamily: DC.displayFont } }, props.title),
          h('span', { style: { flex: '1 1 auto' } }),
          props.extra || null,
          collapsible
            ? h(
                'button',
                {
                  onClick: function () {
                    setOpen(!open);
                  },
                  title: open ? '收起' : '展开',
                  style: {
                    border: 'none',
                    background: 'transparent',
                    color: DC.dimmer,
                    cursor: 'pointer',
                    padding: 2,
                    display: 'flex',
                    alignItems: 'center',
                  },
                },
                h(IconChevron, { size: 12, open: open }),
              )
            : null,
        ),
        open ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } }, props.children) : null,
      );
    }

    function GhostButton(props) {
      var [hover, setHover] = useState(false);
      var danger = props.tone === 'danger';
      var color = props.disabled ? DC.dimmer : danger ? DC.error : props.active ? DC.accent : (DC.btnText || DC.dim);
      return h(
        'button',
        {
          title: props.title || '',
          disabled: !!props.disabled,
          onClick: props.disabled ? undefined : props.onClick,
          onMouseEnter: function () {
            setHover(true);
          },
          onMouseLeave: function () {
            setHover(false);
          },
          style: {
            border: DC.btnBorder,
            borderRadius: DC.radiusSm,
            background: props.active ? DC.accentSoft : hover && !props.disabled ? DC.hover : 'transparent',
            color: color,
            fontSize: 11.5,
            fontFamily: 'inherit',
            padding: '5px 10px',
            cursor: props.disabled ? 'default' : 'pointer',
            whiteSpace: 'nowrap',
            transition: 'background .15s ease, color .15s ease',
          },
        },
        props.children,
      );
    }

    /** 引用块：回复/话题消息里被引用的原消息，左竖线 + 淡底，嵌在正文上方。 */
    function QuoteBlock(props) {
      var q = props && props.quote;
      if (!q || (!q.text && !q.senderName)) return null;
      var limit = props.limit || 160;
      return h(
        'div',
        {
          style: {
            borderLeft: '2px solid ' + DC.edge,
            background: DC.card2,
            borderRadius: '0 6px 6px 0',
            padding: '4px 9px',
            marginBottom: 5,
            fontSize: 11,
            lineHeight: 1.55,
            color: DC.dim,
          },
        },
        h('span', { style: { color: DC.dimmer, marginRight: 4 } }, '↪ ' + (q.senderName || '引用') + '：'),
        h('span', { style: { whiteSpace: 'pre-wrap' } }, String(q.text || '').slice(0, limit)),
      );
    }

    /** 文件夹路径输入：本地草稿，失焦/回车才写回（避免逐键打服务端）。外部值变化时同步草稿。 */
    function CwdInput(props) {
      var [val, setVal] = useState(props.value || '');
      useEffect(function () { setVal(props.value || ''); }, [props.value]);
      return h('input', {
        value: val,
        type: 'text',
        placeholder: props.placeholder || '',
        spellCheck: false,
        onChange: function (event) { setVal(event.target.value); },
        onBlur: function () { if (val !== (props.value || '')) props.onCommit(val); },
        onKeyDown: function (event) { if (event.key === 'Enter') event.target.blur(); },
        style: {
          border: DC.edgeW + 'px solid ' + DC.cardEdge,
          borderRadius: 8,
          background: DC.card2,
          color: DC.text,
          fontSize: 12,
          fontFamily: 'inherit',
          padding: '6px 9px',
          outline: 'none',
          boxSizing: 'border-box',
          width: '100%',
        },
      });
    }

    function TextInput(props) {
      return h('input', {
        value: props.value === undefined || props.value === null ? '' : props.value,
        type: props.type || 'text',
        placeholder: props.placeholder || '',
        spellCheck: false,
        onChange: function (event) {
          if (props.onChange) props.onChange(event.target.value);
        },
        onKeyDown: props.onKeyDown,
        style: Object.assign(
          {
            border: DC.edgeW + 'px solid ' + DC.cardEdge,
            borderRadius: 8,
            background: DC.card2,
            color: DC.text,
            fontSize: 12,
            fontFamily: 'inherit',
            padding: '6px 9px',
            outline: 'none',
            boxSizing: 'border-box',
          },
          props.style || {},
        ),
      });
    }

    function Icon(props) {
      var size = props.size || 14;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: props.color || 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block', flex: '0 0 auto' },
        },
        props.path,
      );
    }

    function IconSearch(props) {
      return h(
        'svg',
        {
          width: props.size || 14,
          height: props.size || 14,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: props.color || 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block', flex: '0 0 auto' },
        },
        h('circle', { cx: 11, cy: 11, r: 6.4 }),
        h('path', { d: 'M16 16 21 21' }),
      );
    }

    function IconGrid(props) {
      return h(
        'svg',
        {
          width: props.size || 14,
          height: props.size || 14,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: props.color || 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block', flex: '0 0 auto' },
        },
        h('rect', { x: 3.4, y: 3.4, width: 7.2, height: 7.2, rx: 1.8 }),
        h('rect', { x: 13.4, y: 3.4, width: 7.2, height: 7.2, rx: 1.8 }),
        h('rect', { x: 3.4, y: 13.4, width: 7.2, height: 7.2, rx: 1.8 }),
        h('rect', { x: 13.4, y: 13.4, width: 7.2, height: 7.2, rx: 1.8 }),
      );
    }

    function IconChat(props) {
      return h(
        'svg',
        {
          width: props.size || 14,
          height: props.size || 14,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: props.color || 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block', flex: '0 0 auto' },
        },
        h('path', { d: 'M20.5 12.2c0 3.9-3.8 7-8.5 7-1 0-2-.14-2.9-.4L4 21l1.3-3.5A6.5 6.5 0 0 1 3.5 12.2c0-3.9 3.8-7 8.5-7s8.5 3.1 8.5 7Z' }),
      );
    }

    function IconCheck(props) {
      return h(
        'svg',
        {
          width: props.size || 14,
          height: props.size || 14,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: props.color || 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block', flex: '0 0 auto' },
        },
        h('path', { d: 'M4.5 12.5 9.5 17.5 19.5 7' }),
      );
    }

    function IconNote(props) {
      return h(
        'svg',
        {
          width: props.size || 14,
          height: props.size || 14,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: props.color || 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block', flex: '0 0 auto' },
        },
        h('path', { d: 'M6 3.5h8.5L19 8v12.5H6z' }),
        h('path', { d: 'M14 3.6V8h4.4' }),
      );
    }

    function IconLock(props) {
      return h(
        'svg',
        {
          width: props.size || 14,
          height: props.size || 14,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: props.color || 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block', flex: '0 0 auto' },
        },
        h('rect', { x: 4.6, y: 10.4, width: 14.8, height: 9.6, rx: 2.2 }),
        h('path', { d: 'M8.2 10.2V7.6a3.8 3.8 0 0 1 7.6 0v2.6' }),
      );
    }

    function IconPlus(props) {
      return h(
        'svg',
        {
          width: props.size || 14,
          height: props.size || 14,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: props.color || 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block', flex: '0 0 auto' },
        },
        h('path', { d: 'M12 5.5v13M5.5 12h13' }),
      );
    }

    function IconChevron(props) {
      var open = props.open !== false;
      return h(
        'svg',
        {
          width: props.size || 12,
          height: props.size || 12,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: props.color || 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block', flex: '0 0 auto', transform: open ? 'rotate(90deg)' : 'none', transition: 'transform .15s ease' },
        },
        h('path', { d: 'M9.5 5.5 16 12l-6.5 6.5' }),
      );
    }

    // 飞书的「鸟」轮廓，够像就行。
    function IconFeishu(props) {
      return h(
        'svg',
        {
          width: props.size || 14,
          height: props.size || 14,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: props.color || 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block', flex: '0 0 auto' },
        },
        h('path', { d: 'M3.6 13.4c3.2-.5 5.4-2.2 7-4.9 1.6-2.7 4.2-4 8.2-3.6-1 3.9-2.7 6.7-5.2 8.4-2.3 1.6-4.9 2.1-7.8 1.5Z' }),
        h('path', { d: 'M4 19.4c4.2.8 7.6-.2 10.2-3' }),
      );
    }

    function IconBook(props) {
      return h(
        'svg',
        {
          width: props.size || 14,
          height: props.size || 14,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: props.color || 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block', flex: '0 0 auto' },
        },
        h('path', { d: 'M4 5.2c0-.7.6-1.2 1.3-1.1L11 4.6v15l-5.7-.5A1.3 1.3 0 0 1 4 17.8z' }),
        h('path', { d: 'M20 5.2c0-.7-.6-1.2-1.3-1.1L13 4.6v15l5.7-.5a1.3 1.3 0 0 0 1.3-1.3z' }),
      );
    }

    function SectionTitle(props) {
      return h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 7, margin: '2px 0 0' } },
        h('span', { style: { fontSize: 11.5, fontWeight: 620, color: DC.dimmer, letterSpacing: '0.4px' } }, props.title),
        h('span', { style: { flex: '1 1 auto', height: 1, background: DC.soft } }),
        props.extra || null,
      );
    }

    function TodoRow(props) {
      var item = props.item || {};
      var [hover, setHover] = useState(false);
      return h(
        'div',
        {
          onMouseEnter: function () {
            setHover(true);
          },
          onMouseLeave: function () {
            setHover(false);
          },
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '5px 6px',
            borderRadius: 7,
            background: hover ? DC.hover : 'transparent',
          },
        },
        h(
          'button',
          {
            onClick: function () {
              props.onToggle(item);
            },
            title: item.done ? '标记为没做完' : '标记为做完',
            style: {
              width: 15,
              height: 15,
              flex: '0 0 auto',
              borderRadius: 5,
              border: '1px solid ' + (item.done ? DC.ok : DC.edge),
              background: item.done ? DC.ok : 'transparent',
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 0,
            },
          },
          item.done ? h(IconCheck, { size: 10, color: '#fff' }) : null,
        ),
        h(
          'span',
          {
            style: {
              flex: '1 1 auto',
              minWidth: 0,
              fontSize: 12,
              color: item.done ? DC.dimmer : DC.text,
              textDecoration: item.done ? 'line-through' : 'none',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
          },
          item.text,
        ),
        hover && props.onDelete
          ? h(
              'button',
              {
                onClick: function () {
                  props.onDelete(item);
                },
                style: { border: 'none', background: 'transparent', color: DC.dimmer, cursor: 'pointer', fontSize: 11 },
              },
              '删',
            )
          : null,
      );
    }

    // ========================================================== 概览大屏（全部）
    //
    // 「全部」入口的大屏：顶部状态条 → 六个统计磁贴 → 业务模块卡片网格 → 重要事项 / 闭环待处理。
    // 数据来自 /state（父级传入）+ 三个只读接口，进面板读一次，之后静默刷新。

    // 闭环活跃态：和 ModuleView / 待办卡上的胶囊同一套（含 opening/running），
    // 否则大屏「闭环待处理」会比模块页少算待开/正在跑的
    var DASH_LOOP_STATES = ['notified', 'opening', 'running', 'review'];

    /** 大屏统计磁贴：一个大数字 + 一句小标签。 */
    function StatTile(props) {
      return h(
        'div',
        {
          className: 'aiw-tile',
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
            minWidth: 0,
            padding: '12px 14px 11px',
            border: DC.edgeW + 'px solid ' + DC.cardEdge,
            borderRadius: DC.radius,
            background: DC.card,
            boxShadow: DC.shadow,
          },
        },
        h(
          'div',
          {
            style: {
              fontSize: 30,
              fontWeight: DC.digitWeight,
              fontFamily: DC.digitFont,
              textShadow: DC.digitGlow,
              lineHeight: 1.1,
              color: props.tone || DC.text,
              fontVariantNumeric: 'tabular-nums',
              letterSpacing: '-0.5px',
            },
          },
          props.value,
        ),
        h(
          'div',
          {
            style: {
              fontSize: 11,
              color: DC.dimmer,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            },
          },
          props.label,
        ),
      );
    }

    /** 业务模块卡：整卡可点，进该模块的飞书消息。 */
    function ModuleTile(props) {
      var module = props.module || {};
      var [hover, setHover] = useState(false);
      var preset = module.preset || module.triagePreset || '';
      var unread = Number(props.unread) || 0;
      var metric = function (label, value, tone) {
        return h(
          'span',
          { style: { display: 'inline-flex', alignItems: 'baseline', gap: 3, whiteSpace: 'nowrap' } },
          h('b', { style: { fontSize: 13, fontWeight: 700, color: tone || DC.text, fontVariantNumeric: 'tabular-nums' } }, String(value)),
          h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, label),
        );
      };
      return h(
        'div',
        {
          onClick: props.onClick,
          onMouseEnter: function () { setHover(true); },
          onMouseLeave: function () { setHover(false); },
          title: module.name || module.id,
          style: {
            position: 'relative',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            minWidth: 0,
            padding: '11px 12px',
            borderRadius: DC.radius,
            border: '1px solid ' + (hover ? colorMix(DC.accent, 34) : DC.soft),
            background: hover ? DC.card2 : DC.card,
            cursor: 'pointer',
            transition: 'background .15s ease, border-color .15s ease',
          },
        },
        unread
          ? h(
              'span',
              {
                title: '未读 ' + unread + ' 条',
                style: {
                  position: 'absolute',
                  top: 9,
                  right: 10,
                  minWidth: 18,
                  height: 18,
                  padding: '0 5px',
                  borderRadius: 999,
                  background: DC.error,
                  color: '#fff',
                  fontSize: 10.5,
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  boxSizing: 'border-box',
                },
              },
              unread > 99 ? '99+' : String(unread),
            )
          : null,
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, paddingRight: unread ? 26 : 0 } },
          h(
            'span',
            { style: { fontSize: 13.5, fontWeight: 650, color: DC.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            module.name || module.id,
          ),
          preset ? h(Pill, { text: preset, color: DC.accent, size: 9.6 }) : null,
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' } },
          metric('待办', props.todos, props.todos ? DC.text : DC.dimmer),
          metric('事项', props.items, props.items ? DC.text : DC.dimmer),
          metric('闭环', props.loop, props.loop ? DC.accent : DC.dimmer),
        ),
      );
    }

    /** 事项归属模块：和宿主 listItems(module) 同一套规则（显式绑定 > 会话名关键词 > general，
     *  落到 general 时再按 AI 判的业务线提升），共享 /items 快照按它分发给各模块视图。 */
    function moduleIdOfItem(row, modules) {
      var chatId = String((row && row.chatId) || '');
      var chatName = String((row && row.chatName) || '').toLowerCase();
      var found = null;
      (modules || []).forEach(function (m) {
        if (found || !m) return;
        if ((m.chats || []).map(String).indexOf(chatId) >= 0) found = m;
      });
      if (!found && chatName) {
        (modules || []).forEach(function (m) {
          if (found || !m) return;
          if ((m.match || []).some(function (token) { return chatName.indexOf(String(token).toLowerCase()) >= 0; })) found = m;
        });
      }
      var id = found ? found.id : 'general';
      var biz = String((row && row.biz) || '');
      if (id === 'general' && biz) {
        var promoted = null;
        (modules || []).forEach(function (m) {
          if (!promoted && m && m.id === biz) promoted = m;
        });
        if (promoted) id = promoted.id;
      }
      return id;
    }

    function DashboardView(props) {
      var data = props.data || {};
      var feishu = data.feishu || {};
      var todos = Array.isArray(data.todos) ? data.todos : [];
      var moduleCounts = feishu.moduleCounts || {};
      var modules = ((data.modules && data.modules.modules) || [])
        .filter(function (m) {
          return m && m.enabled !== false;
        })
        .sort(function (a, b) {
          return (a.order || 0) - (b.order || 0);
        });

      // 共享数据（WorkbenchHome 顶层单一轮询后传下来）：有就订阅，没有再自取，保证本视图可独立渲染。
      // items/loop 用数组/对象判空；auto 可能是 null（还没读到），用「props 里有没有这个键」判断是否已由顶层接管
      var sharedItems = Array.isArray(props.items) ? props.items : null;
      var sharedLoop = props.loop && Array.isArray(props.loop.actions) ? props.loop.actions : null;
      var hasSharedAuto = Object.prototype.hasOwnProperty.call(props, 'auto');
      var sharedAuto = hasSharedAuto ? props.auto : null;
      var [ownItems, setItems] = useState([]);
      var [ownLoop, setLoopActions] = useState([]);
      var [ownAuto, setAuto] = useState(null);
      // 自取两态：/items 只在没订阅共享快照时才自取，就按它的状态给骨架 / 错误 + 重试
      var [ownItemsState, setOwnItemsState] = useState({ status: 'idle', error: '' });
      var items = sharedItems || ownItems;
      var loopActions = sharedLoop || ownLoop;
      var auto = hasSharedAuto ? sharedAuto : ownAuto;
      // 事项的加载 / 错误态：订阅了顶层共享快照就看父级给的，否则看自己那次 /items
      var itemsLoading = sharedItems ? !!props.itemsLoading : ownItemsState.status === 'loading' || ownItemsState.status === 'idle';
      var itemsError = sharedItems ? props.itemsError || '' : ownItemsState.status === 'error' ? ownItemsState.error : '';
      var [nowMs, setNowMs] = useState(function () {
        return Date.now();
      });
      // alive 管全组件的异步回写：卸载后任何接口再回来都不 setState
      var alive = useRef(true);

      var loadItems = useCallback(function () {
        // idle = 首次还没回来，给骨架而不是空态
        setOwnItemsState(function (prev) {
          return prev.status === 'error' ? prev : { status: 'loading', error: '' };
        });
        return api('/items?module=')
          .then(function (payload) {
            if (!alive.current) return;
            setItems(payload && Array.isArray(payload.items) ? payload.items : []);
            setOwnItemsState({ status: 'ready', error: '' });
          })
          .catch(function (error) {
            if (!alive.current) return;
            setOwnItemsState({ status: 'error', error: String(error && error.message ? error.message : error) });
          });
      }, []);
      var loadLoop = useCallback(function () {
        return api('/loop/state')
          .then(function (payload) {
            if (!alive.current || !payload || payload.ok === false) return;
            setLoopActions(Array.isArray(payload.actions) ? payload.actions : []);
          })
          .catch(function () {});
      }, []);
      var loadAuto = useCallback(function () {
        return api('/feishu/auto')
          .then(function (payload) {
            if (!alive.current || !payload || !payload.ok) return;
            setAuto(payload.auto || null);
          })
          .catch(function () {});
      }, []);

      // 缺什么自取什么：顶层已集中轮询的接口不再重复轮询（无 props 时才回落自轮询）
      var needItems = !sharedItems;
      var needLoop = !sharedLoop;
      var needAuto = !hasSharedAuto;
      useEffect(
        function () {
          alive.current = true;
          if (needItems) {
            loadItems();
            var itemsTimer = setInterval(loadItems, 60000);
            return function () {
              alive.current = false;
              clearInterval(itemsTimer);
            };
          }
          return function () {
            alive.current = false;
          };
        },
        [needItems, loadItems],
      );
      useEffect(
        function () {
          if (!needLoop && !needAuto) return undefined;
          if (needLoop) loadLoop();
          if (needAuto) loadAuto();
          var timer = setInterval(function () {
            if (needLoop) loadLoop();
            if (needAuto) loadAuto();
          }, 12000);
          return function () {
            clearInterval(timer);
          };
        },
        [needLoop, needAuto, loadLoop, loadAuto],
      );
      // 让顶部时钟自己走：12 秒/60 秒的刷新不一定按时到，日期时间不能跟着卡住
      useEffect(function () {
        var timer = setInterval(function () {
          setNowMs(Date.now());
        }, 30000);
        return function () {
          clearInterval(timer);
        };
      }, []);

      var iso = new Date().toISOString().slice(0, 10);
      // 和侧栏角标 / 待办「待处理」视图同一口径：done 标记优先，done/cancelled 终态排除
      var openTodos = todos.filter(function (row) {
        return row && !row.done && row.status !== 'done' && row.status !== 'cancelled';
      });
      var dueToday = openTodos.filter(function (row) {
        return row.due && row.due === iso;
      });
      var p0Todos = openTodos.filter(function (row) {
        return row.priority === 'P0';
      });
      var loopActive = loopActions.filter(function (action) {
        return action && DASH_LOOP_STATES.indexOf(action.state) >= 0;
      });
      // 新闭环没有 failed 态：review（待验收）才是真正要人动手的那批，用它给大屏磁贴变色
      var loopFailed = loopActive.filter(function (action) {
        return action.state === 'review';
      }).length;

      var moduleById = function (id) {
        var found = null;
        modules.forEach(function (m) {
          if (m.id === id) found = m;
        });
        return found;
      };
      var moduleLabel = function (id) {
        var m = id ? moduleById(id) : null;
        if (m) return m.name || m.id;
        return id ? id : '通用';
      };
      // 只认精确的模块 id：general / 已停用的模块不猜，交给调用方提示，别跳错业务线
      var resolveModule = function (id) {
        if (!id || id === 'general') return null;
        return moduleById(id);
      };
      var openItemsOf = function (id) {
        var target = resolveModule(id);
        if (!target) {
          if (props.notify) props.notify('这条事项还没归入启用的业务线，先到「设置」里归属它');
          return;
        }
        if (props.goItems) props.goItems(target.id);
      };
      var openTodosOf = function (id) {
        var target = resolveModule(id);
        if (!target) {
          if (props.notify) props.notify('这条待办还没归入启用的业务线，先到「设置」里归属它');
          return;
        }
        if (props.goTodos) props.goTodos(target.id);
      };
      var openTodosOfModule = function (id) {
        return openTodos.filter(function (row) {
          var key = String(row.biz || '');
          if (id === 'general') return !key || key === 'general';
          return key === id;
        }).length;
      };
      // 事项归属：和宿主 listItems(module) 同一套规则（显式绑定 > 会话名关键词 > general，
      // 落到 general 时再按 AI 判的业务线提升），模块卡上的「事项」才等于点进去的条数
      var moduleOfItem = function (row) {
        return moduleIdOfItem(row, modules);
      };
      var itemsOfModule = function (id) {
        return items.filter(function (row) {
          return moduleOfItem(row) === id;
        }).length;
      };
      var loopOfModule = function (id) {
        return loopActive.filter(function (action) {
          return action && action.module === id;
        }).length;
      };
      // 权威计数：宿主 buildModuleStats 已按统一口径算好，客户端不再自己按列表分组；
      // 老宿主没返回 moduleStats 时才回落到上面的本地算法
      var moduleStats = data.moduleStats && typeof data.moduleStats === 'object' ? data.moduleStats : null;
      var statOf = function (id) {
        var row = moduleStats ? moduleStats[id] : null;
        return row && typeof row === 'object' ? row : null;
      };
      var statValue = function (id, key) {
        var row = statOf(id);
        return row && typeof row[key] === 'number' ? row[key] : null;
      };
      var openTodosFor = function (id) {
        var value = statValue(id, 'open');
        return value === null ? openTodosOfModule(id) : value;
      };
      var itemsFor = function (id) {
        var value = statValue(id, 'items');
        return value === null ? itemsOfModule(id) : value;
      };
      var loopFor = function (id) {
        var value = statValue(id, 'loop');
        return value === null ? loopOfModule(id) : value;
      };
      var unreadFor = function (id) {
        var value = statValue(id, 'unread');
        return value === null ? Number(moduleCounts[id] || 0) : value;
      };
      var allOpenTodos = statValue('all', 'open');
      if (allOpenTodos === null) allOpenTodos = openTodos.length;

      var importantAll = items.filter(function (row) {
        return row && row.important;
      });
      var importantRows = importantAll
        .slice()
        .sort(function (a, b) {
          return (b.time || 0) - (a.time || 0);
        })
        .slice(0, 8);
      var todoById = {};
      todos.forEach(function (row) {
        if (row && row.id) todoById[row.id] = row;
      });
      var loopRows = loopActive
        .slice()
        .sort(function (a, b) {
          return (b.updatedAt || 0) - (a.updatedAt || 0);
        })
        .slice(0, 8);

      var refreshAll = function () {
        if (props.reload) props.reload();
        // 顶层接管的数据走共享刷新（一次请求喂全部订阅方），自己兜底的才单独拉
        if (props.reloadShared) props.reloadShared();
        if (needItems) loadItems();
        if (needLoop) loadLoop();
        if (needAuto) loadAuto();
      };

      var header = h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '2px 2px 0' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', minWidth: 0 } },
          h('span', { style: { fontSize: 20, fontWeight: 700, color: DC.text, letterSpacing: '-0.2px' } }, 'AI 工作台'),
          h('span', { style: { fontSize: 11.5, color: DC.dimmer, fontVariantNumeric: 'tabular-nums' } }, dateText() + ' · ' + clockOf(nowMs)),
        ),
        h('span', { style: { flex: '1 1 auto' } }),
        h(FeishuStatusChip, {
          enabled: !!feishu.enabled,
          status: feishu.lastError ? { error: { kind: 'other', message: feishu.lastError } } : {},
          lastPollAt: feishu.lastPollAt,
          tooltip: '飞书采集状态',
        }),
        auto && auto.enabled
          ? h(
              'span',
              {
                title: 'AI 自动分析：每采集到新消息就自动分析并生成待办',
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: 11,
                  color: auto.running || auto.pending ? DC.accent : DC.dim,
                  background: auto.running || auto.pending ? DC.accentSoft : DC.soft,
                  border: DC.edgeW + 'px solid ' + DC.cardEdge,
                  borderRadius: 999,
                  padding: '2px 8px',
                  whiteSpace: 'nowrap',
                },
              },
              h('span', {
                style: {
                  width: 6,
                  height: 6,
                  borderRadius: 999,
                  background: auto.running || auto.pending ? DC.accent : DC.ok,
                },
              }),
              auto.running ? '自动分诊 · 分析中…' : auto.pending ? '自动分诊 · 待分析 ' + auto.pending : '自动分诊 · 已同步 ' + (auto.analyzed || 0),
            )
          : null,
        h(GhostButton, { onClick: refreshAll, title: '立即重读概览数据' }, '刷新'),
      );

      var stats = h(
        'div',
        { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(132px, 100%), 1fr))', gap: 10 } },
        h(StatTile, { label: '未读消息', value: feishu.unread || 0, tone: feishu.unread ? DC.accent : DC.text }),
        h(StatTile, { label: '未完成待办', value: allOpenTodos }),
        h(StatTile, { label: '今日到期', value: dueToday.length, tone: dueToday.length ? DC.warn : DC.text }),
        h(StatTile, { label: 'P0 待办', value: p0Todos.length, tone: p0Todos.length ? DC.error : DC.text }),
        h(StatTile, { label: '事项总数', value: items.length }),
        h(StatTile, {
          label: '闭环待处理',
          value: loopActive.length,
          tone: loopFailed ? DC.error : loopActive.length ? DC.warn : DC.text,
        }),
      );

      var moduleSection = h(
        Card,
        {
          title: '业务模块',
          icon: h(IconGrid, { size: 13 }),
          collapsible: false,
          open: true,
          extra: modules.length ? h(Pill, { text: modules.length + ' 个启用', color: DC.dimmer }) : null,
        },
        modules.length
          ? h(
              'div',
              { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(220px, 100%), 1fr))', gap: 10 } },
              modules.map(function (m) {
                return h(ModuleTile, {
                  key: m.id,
                  module: m,
                  unread: unreadFor(m.id),
                  todos: openTodosFor(m.id),
                  items: itemsFor(m.id),
                  loop: loopFor(m.id),
                  onClick: function () {
                    if (props.goModule) props.goModule(m.id);
                  },
                });
              }),
            )
          : h(DarkEmptyState, {
              title: '还没有业务模块',
              hint: '去左侧「设置」新建一个业务模块，这里会按模块汇总未读、待办、事项和闭环',
            }),
      );

      var rowStyle = {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '6px 6px',
        borderRadius: 8,
        borderBottom: '1px solid ' + DC.rowLine,
        cursor: 'pointer',
        minWidth: 0,
        background: 'transparent',
      };
      var hoverOn = function (event) {
        event.currentTarget.style.background = DC.hover;
      };
      var hoverOff = function (event) {
        event.currentTarget.style.background = 'transparent';
      };

      var importantPanel = h(
        Card,
        {
          title: '重要事项',
          icon: h(IconGrid, { size: 13, color: DC.accent }),
          collapsible: false,
          open: true,
          extra: importantAll.length ? h(Pill, { text: '近 ' + importantRows.length + ' / ' + importantAll.length, color: DC.dimmer }) : null,
        },
        itemsError && !items.length
          ? h(LoadErrorState, {
              title: '事项读不出来',
              message: itemsError,
              onRetry: refreshAll,
            })
          : itemsLoading && !items.length
            ? h(LoadingBlock, { label: '正在读重要事项…', rows: 3 })
            : importantRows.length
              ? h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column' } },
                  importantRows.map(function (row) {
                    return h(
                      'div',
                      {
                        key: row.messageId || row.chatId + ':' + row.time,
                        onClick: function () {
                          openItemsOf(row.biz);
                        },
                        onMouseEnter: hoverOn,
                        onMouseLeave: hoverOff,
                        style: rowStyle,
                      },
                      h('span', {
                        title: '紧急度 ' + (row.urgency || 'P2'),
                        style: {
                          width: 7,
                          height: 7,
                          flex: '0 0 auto',
                          borderRadius: 999,
                          background: urgColor(row.urgency) || DC.dimmer,
                        },
                      }),
                      h(
                        'span',
                        {
                          title: row.summary || '',
                          style: {
                            flex: '1 1 auto',
                            minWidth: 0,
                            fontSize: 12.2,
                            color: DC.text,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          },
                        },
                        clip(row.summary || '（没有要点）', 64),
                      ),
                      h(
                        'span',
                        {
                          style: {
                            flex: '0 0 auto',
                            maxWidth: 110,
                            fontSize: 10.5,
                            color: DC.dimmer,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          },
                        },
                        row.bizLabel || moduleLabel(row.biz),
                      ),
                      h(
                        'span',
                        { style: { flex: '0 0 auto', fontSize: 10.5, color: DC.dimmer, fontVariantNumeric: 'tabular-nums' } },
                        clockOf(row.time),
                      ),
                    );
                  }),
                )
              : h(DarkEmptyState, {
                  title: '暂无重要事项',
                  hint: '分诊判为报错 / 需求 / 提问，或紧急度 P0 / P1 的事项会出现在这里',
                }),
      );

      var loopPanel = h(
        Card,
        {
          title: '闭环待处理',
          icon: h(IconCheck, { size: 13, color: DC.warn }),
          collapsible: false,
          open: true,
          extra: loopActive.length ? h(Pill, { text: '近 ' + loopRows.length + ' / ' + loopActive.length, color: DC.warn }) : null,
        },
        loopRows.length
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column' } },
              loopRows.map(function (action) {
                var meta = loopMeta(action.state);
                var todoRow = todoById[action.todoId];
                var title = (todoRow && (todoRow.text || todoRow.title)) || '（待办已删除）';
                return h(
                  'div',
                  {
                    key: action.id || action.todoId || String(action.updatedAt),
                    onClick: function () {
                      openTodosOf(action.module);
                    },
                    onMouseEnter: hoverOn,
                    onMouseLeave: hoverOff,
                    style: rowStyle,
                  },
                  h(
                    'span',
                    {
                      title: title,
                      style: {
                        flex: '1 1 auto',
                        minWidth: 0,
                        fontSize: 12.2,
                        color: DC.text,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      },
                    },
                    clip(title, 64),
                  ),
                  h(
                    'span',
                    {
                      style: {
                        flex: '0 0 auto',
                        maxWidth: 100,
                        fontSize: 10.5,
                        color: DC.dimmer,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      },
                    },
                    action.module ? moduleLabel(action.module) : '通用',
                  ),
                  h(Pill, { text: meta.label, color: meta.color, size: 10 }),
                );
              }),
            )
          : h(DarkEmptyState, {
              title: '没有待处理的闭环',
              hint: '飞书卡片发出后，待确认 / 待开会话 / 处理中 / 待验收 的动作会汇总到这里；验收在飞书卡片上点按钮完成',
            }),
      );

      var lower = h(
        'div',
        { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(320px, 100%), 1fr))', gap: 14, alignItems: 'start' } },
        importantPanel,
        loopPanel,
      );

      var recentSessions = (props.sessions || []).slice(0, 5);
      var sessionsBar = recentSessions.length
        ? h(
            Card,
            { title: '最近会话', icon: h(IconChat, { size: 13 }), collapsible: false, open: true },
            h(
              'div',
              { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(220px, 100%), 1fr))', gap: 6 } },
              recentSessions.map(function (row) {
                return h(
                  'button',
                  {
                    key: row.id,
                    onClick: function () {
                      if (props.openSession) props.openSession(row.id);
                    },
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      minWidth: 0,
                      padding: '6px 8px',
                      border: DC.edgeW + 'px solid ' + DC.cardEdge,
                      borderRadius: 8,
                      background: DC.card,
                      color: DC.text,
                      fontFamily: 'inherit',
                      fontSize: 11.8,
                      textAlign: 'left',
                      cursor: 'pointer',
                    },
                  },
                  h(
                    'span',
                    { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                    row.displayTitle || row.title || '没有标题的对话',
                  ),
                  h('span', { style: { flex: '0 0 auto', fontSize: 10.5, color: DC.dimmer, fontVariantNumeric: 'tabular-nums' } }, clockOf(row.updatedAt)),
                );
              }),
            ),
          )
        : null;

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 } },
        header,
        stats,
        moduleSection,
        lower,
        sessionsBar,
      );
    }

    // =============================================================== 飞书消息

    function FeishuToggle(props) {
      var on = !!(props.value !== undefined ? props.value : props.on);
      return h(
        'button',
        {
          onClick: function () {
            if (props.onChange) props.onChange(!on);
          },
          title: props.title || '',
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 7,
            border: '1px solid ' + (on ? DC.accent : DC.soft),
            background: on ? DC.accentSoft : 'transparent',
            color: on ? DC.accent : DC.dim,
            borderRadius: 999,
            padding: '3px 10px 3px 4px',
            fontFamily: 'inherit',
            fontSize: 11.5,
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          },
        },
        h('span', {
          style: {
            width: 26,
            height: 15,
            borderRadius: 999,
            background: on ? DC.accent : DC.edge,
            position: 'relative',
            display: 'inline-block',
            transition: 'background .15s ease',
          },
        }, h('span', {
          style: {
            position: 'absolute',
            top: 2,
            left: on ? 13 : 2,
            width: 11,
            height: 11,
            borderRadius: 999,
            background: '#fff',
            transition: 'left .15s ease',
          },
        })),
        props.label || (on ? '开着' : '关着'),
      );
    }

    // ================================================== 飞书消息（分诊工作台）
    //
    // 版式参考经典三栏邮件客户端 + Superhuman 的键盘分诊：
    //   L1 会话栏 264px / L2 消息列表 388px / L3 阅读窗 flex / L4 AI 面板 336px
    // 三处计数不再打架：会话栏、分类 chips、状态条各管一层，数字来源一致。

    var CAT_ORDER = ['bug', 'ask', 'need', 'notice', 'other'];

    function catColor(key) {
      var m = { bug: DC.catBug, ask: DC.catAsk, need: DC.catNeed, notice: DC.catNotice, other: DC.dimmer };
      return m[key] || m.other;
    }

    function urgColor(key) {
      return key === 'P0' ? DC.error : key === 'P1' ? DC.warn : key === 'P2' ? DC.dimmer : undefined;
    }

    function dayGap(ms) {
      var value = Number(ms) || 0;
      if (!value) return '';
      var diff = Date.now() - value;
      if (diff < 60000) return '刚刚';
      if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
      if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
      return Math.floor(diff / 86400000) + ' 天前';
    }

    function cleanPlaceholders(text) {
      return String(text || '')
        .replace(/\[img\]/gi, '图片')
        .replace(/\[media\]/gi, '视频')
        .replace(/\[图片\]/g, '图片')
        .replace(/\[文件\]/g, '文件')
        .replace(/\[语音\]/g, '语音')
        .replace(/\[视频\]/g, '视频')
        .replace(/\[表情\]/g, '表情')
        .replace(/\[卡片\]/g, '卡片')
        .replace(/\[富文本\]/g, '富文本消息')
        .replace(/\[(image|file|audio|sticker|interactive|share_chat|share_user|system|post)\]/gi, '消息');
    }

    /** 消息性质标签：AI 判过用 AI 的（sum.n），否则按分类/会话/关键词兜底。 */
    function sceneOf(row, sum) {
      if (sum && sum.n) return sum.n;
      var cat = row && row.category;
      if (cat === 'notice') return '通知';
      if (cat === 'bug' || cat === 'ask' || cat === 'need') return '事务';
      var text = String((row && row.text) || '');
      if (row && row.chatType === 'p2p' && /(哈哈|呵呵|游戏|电影|吃饭|周末|玩|段子|搞笑|🎮|😄)/.test(text)) return '娱乐';
      if (row && row.chatType === 'group') return '事务';
      return '闲聊';
    }

    function messageTitle(row) {
      var raw = String((row && row.text) || '').replace(/^\s*@\S+\s*/g, '').replace(/\s+$/, '');
      var line = raw.split('\n')[0] || '';
      line = cleanPlaceholders(line);
      return line.length > 64 ? line.slice(0, 64) + '…' : line || '（无正文）';
    }

    function senderOf(row) {
      return (row && (row.senderName || (row.mentions && row.mentions[0] && row.mentions[0].name))) || '未知';
    }

    function isMeRow(row, meId) {
      return !!(meId && row && row.senderId && row.senderId === meId);
    }

    function mentionsMe(row, meId, botId) {
      var list = (row && row.mentions) || [];
      return list.some(function (item) {
        var raw = item && item.id;
        var id = raw && typeof raw === 'object' ? raw.open_id || raw.id || '' : raw || '';
        return (meId && id === meId) || (botId && id === botId);
      });
    }

    /** 行主标签：私聊看对方（会话即对方），群聊看发送人；我发的群消息显示「我」。 */
    function mainNameOf(row, meId) {
      if (!row) return '未知';
      if (row.chatType === 'p2p') return row.chatName || row.chatId || '私聊';
      return isMeRow(row, meId) ? '我' : senderOf(row);
    }

    /** 行副标签：私聊标方向，群聊标群名。 */
    function subNameOf(row, meId) {
      if (!row) return '';
      if (row.chatType === 'p2p') return isMeRow(row, meId) ? '我发出' : '私聊';
      return row.chatName || row.chatId || '';
    }

    function initialOf(name) {
      var text = String(name || '').trim();
      if (!text) return '?';
      // 中文取首字，英文取首字母
      var first = text.slice(0, 1);
      if (/[a-zA-Z]/.test(first)) return first.toUpperCase();
      return first;
    }

    /** 头像圆点：参考图里每行左侧的彩色圆形。 */
    function Avatar(props) {
      var size = props.size || 30;
      var color = props.color || DC.accent;
      return h(
        'span',
        {
          style: {
            width: size,
            height: size,
            flex: '0 0 auto',
            borderRadius: 999,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: Math.round(size * 0.42),
            fontWeight: 600,
            color: color,
            background: colorMix(color, 12),
            border: '1px solid ' + colorMix(color, 20),
          },
        },
        initialOf(props.name),
      );
    }

    /** 小药丸标签（分类 / 紧急度 / 计数）。 */
    function Pill(props) {
      var color = props.color || DC.dimmer;
      var skin = DC.pillMode === 'ink'
        ? { borderRadius: 4, border: '1.5px solid ' + DC.ink, background: props.solid ? color : DC.card, fontWeight: 700 }
        : DC.pillMode === 'chip'
          ? { borderRadius: 6, border: 'none', background: props.solid ? color : DC.card2 }
          : { borderRadius: 999, border: '1px solid ' + (props.solid ? color : colorMix(color, 34)), background: props.solid ? color : colorMix(color, 10) };
      return h(
        'span',
        {
          style: Object.assign({
            flex: '0 0 auto',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            fontSize: props.size || 9.6,
            lineHeight: '15px',
            padding: '0 6px',
            color: props.solid ? '#fff' : color,
            whiteSpace: 'nowrap',
          }, skin),
        },
        props.children || props.text,
      );
    }

    /**
     * 就地反馈行：保存中（灰）/ 成功（绿 ✓）/ 失败（红）。
     * 弹窗里的操作别只发全局 toast——toast 通常渲染在遮罩背后看不见。
     */
    function InlineFeedback(props) {
      var status = props && props.status;
      if (!status || !status.text) return null;
      var kind = status.kind === 'ok' ? 'ok' : status.kind === 'err' ? 'err' : 'saving';
      var color = kind === 'err' ? DC.error : kind === 'ok' ? DC.ok : DC.dim;
      return h(
        'div',
        {
          role: 'status',
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 5,
            fontSize: 11.5,
            lineHeight: 1.6,
            padding: '5px 8px',
            borderRadius: 7,
            minWidth: 0,
            color: color,
            background: kind === 'saving' ? DC.soft : 'color-mix(in srgb, ' + color + ' 12%, transparent)',
            border: '1px solid ' + (kind === 'saving' ? DC.soft : 'color-mix(in srgb, ' + color + ' 22%, transparent)'),
          },
        },
        kind === 'ok' ? '✓ ' : null,
        h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, status.text),
      );
    }

    /** 消息列表的日期分组标题（今天 / 昨天 / 具体日期）。 */
    function dateGroupLabel(ms) {
      var value = Number(ms) || 0;
      if (!value) return '更早';
      var now = new Date();
      var day = new Date(value);
      var startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      var startOfDay = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
      var gap = Math.round((startOfToday - startOfDay) / 86400000);
      if (gap <= 0) return '今天';
      if (gap === 1) return '昨天';
      if (gap < 7) return gap + ' 天前';
      return day.getMonth() + 1 + '月' + day.getDate() + '日';
    }

    /** 把毫秒数或 ISO 字符串统一成毫秒时间戳；解析不出来返回 0。 */
    function stampOf(value) {
      var n = Number(value);
      if (n > 0) return n;
      if (typeof value === 'string' && value) {
        var parsed = Date.parse(value);
        if (!isNaN(parsed)) return parsed;
      }
      return 0;
    }

    function FeishuStatusChip(props) {
      var status = props.status || {};
      var label = props.lastPollAt ? dayGap(props.lastPollAt) : '未同步';
      var bad = !!(status.error && status.error.kind);
      return h(
        'span',
        {
          title: props.tooltip || '',
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            fontSize: 11,
            color: bad ? DC.error : DC.dimmer,
            background: DC.soft,
            border: DC.edgeW + 'px solid ' + DC.cardEdge,
            padding: '2px 8px',
            borderRadius: 999,
          },
        },
        h('span', {
          className: 'aiw-live',
          style: {
            width: 6,
            height: 6,
            borderRadius: 999,
            background: props.enabled ? (bad ? DC.error : DC.ok) : DC.dimmer,
          },
        }),
        props.enabled ? '采集中 · ' + label : '已暂停',
        props.nextPollAt ? h('span', { style: { color: DC.dimmer } }, ' / 下次 ' + dayGap(props.nextPollAt) + '后') : null,
      );
    }

    function loadTreeState() {
      try {
        var raw = localStorage.getItem('aiw.feishu.tree.v1');
        if (raw) return Object.assign({ root: true }, JSON.parse(raw) || {});
      } catch (error) {}
      return { root: true };
    }

    function mediaUrlOf(row, m) {
      return API_BASE + '/feishu/media?id=' + encodeURIComponent(row.id) + '&key=' + encodeURIComponent(m.key || '') + '&kind=' + encodeURIComponent(m.kind || 'image');
    }

    function useInView() {
      var ref = useRef(null);
      var pair = useState(false);
      var inView = pair[0];
      var setInView = pair[1];
      useEffect(
        function () {
          var node = ref.current;
          if (!node) return undefined;
          if (typeof IntersectionObserver !== 'function') {
            setInView(true);
            return undefined;
          }
          var obs = new IntersectionObserver(
            function (entries) {
              entries.forEach(function (en) {
                if (en.isIntersecting) {
                  setInView(true);
                  obs.disconnect();
                }
              });
            },
            { rootMargin: '160px' },
          );
          obs.observe(node);
          return function () {
            obs.disconnect();
          };
        },
        [],
      );
      return [ref, inView];
    }

    // 图片缩略图：进视口才请求，失败给重试卡片
    function Thumb(props) {
      var pair = useInView();
      var ref = pair[0];
      var inView = pair[1];
      var stFail = useState(false);
      var failed = stFail[0];
      var setFailed = stFail[1];
      var stRetry = useState(0);
      var retryN = stRetry[0];
      var setRetryN = stRetry[1];
      var m = props.m;
      var row = props.row;
      var fluid = !!props.fluid;
      var box = {
        position: 'relative',
        width: fluid ? '100%' : props.maxW,
        height: fluid ? 'auto' : props.maxH,
        maxHeight: props.maxH,
        minHeight: fluid ? 60 : undefined,
        minWidth: 0,
        borderRadius: props.radius || 8,
        overflow: 'hidden',
        background: DC.card2,
        border: DC.edgeW + 'px solid ' + DC.cardEdge,
        flex: fluid ? '1 1 auto' : '0 0 auto',
      };
      var inner;
      if (failed) {
        inner = h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 4, width: '100%', height: '100%' } },
          h('span', { style: { fontSize: 9.6, color: DC.dimmer } }, '图片加载失败'),
          h(
            'button',
            {
              onClick: function (ev) {
                ev.stopPropagation();
                setFailed(false);
                setRetryN(retryN + 1);
              },
              style: { fontSize: 9.6, color: DC.accent, background: 'transparent', border: 'none', cursor: 'pointer' },
            },
            '重试',
          ),
        );
      } else if (!inView) {
        inner = h('span', { style: { position: 'absolute', inset: 0, background: 'linear-gradient(90deg, transparent, rgba(127,127,127,0.16), transparent)' } });
      } else {
        inner = h('img', {
          src: mediaUrlOf(row, m) + (retryN ? '&r=' + retryN : ''),
          alt: '飞书图片',
          loading: 'lazy',
          onError: function () {
            setFailed(true);
          },
          onClick: function (ev) {
            ev.stopPropagation();
            if (props.onOpen) props.onOpen();
          },
          style: { width: '100%', height: fluid ? 'auto' : '100%', maxHeight: props.maxH, objectFit: fluid ? 'contain' : 'cover', display: 'block', cursor: 'zoom-in' },
        });
      }
      return h('div', { ref: ref, style: box }, inner);
    }

    var LB_BTN = {
      fontSize: 11.5,
      color: '#e8e8e8',
      background: 'rgba(255,255,255,0.10)',
      border: '1px solid rgba(255,255,255,0.22)',
      borderRadius: 6,
      padding: '3px 10px',
      cursor: 'pointer',
    };

    // Lightbox：滚轮缩放 / 双击还原 / 方向键切换 / ESC 关闭
    function Lightbox(props) {
      var items = props.items || [];
      var index = Math.max(0, Math.min(props.index, items.length - 1));
      var item = items[index];
      var stScale = useState(1);
      var scale = stScale[0];
      var setScale = stScale[1];
      useEffect(
        function () {
          var onKey = function (ev) {
            if (ev.key === 'Escape') {
              ev.preventDefault();
              ev.stopPropagation();
              props.onClose();
            } else if (ev.key === 'ArrowLeft') {
              ev.preventDefault();
              ev.stopPropagation();
              if (index > 0) {
                props.onIndex(index - 1);
                setScale(1);
              }
            } else if (ev.key === 'ArrowRight') {
              ev.preventDefault();
              ev.stopPropagation();
              if (index < items.length - 1) {
                props.onIndex(index + 1);
                setScale(1);
              }
            }
          };
          var node = document.getElementById('wb-lightbox');
          var onWheel = function (ev) {
            ev.preventDefault();
            setScale(function (s) {
              return Math.min(4, Math.max(0.5, s + (ev.deltaY < 0 ? 0.15 : -0.15)));
            });
          };
          window.addEventListener('keydown', onKey, true);
          if (node) node.addEventListener('wheel', onWheel, { passive: false });
          return function () {
            window.removeEventListener('keydown', onKey, true);
            if (node) node.removeEventListener('wheel', onWheel);
          };
        },
        [index, items.length],
      );
      if (!item) return null;
      var src = mediaUrlOf(item.row, item.m);
      return h(
        'div',
        {
          id: 'wb-lightbox',
          onClick: props.onClose,
          style: { position: 'fixed', inset: 0, zIndex: 90, background: 'rgba(8,10,14,0.88)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12 },
        },
        h(
          'div',
          { style: { position: 'absolute', top: 16, right: 20, display: 'flex', gap: 8, alignItems: 'center', color: '#e8e8e8', fontSize: 12 } },
          h('span', null, index + 1 + ' / ' + items.length),
          h('button', { onClick: function (ev) { ev.stopPropagation(); openUrl(src + '&name=' + encodeURIComponent(item.m.name || 'feishu-image')); }, style: LB_BTN }, '下载'),
          h('button', { onClick: function (ev) { ev.stopPropagation(); openUrl(src); }, style: LB_BTN }, '打开原图'),
          h('button', { onClick: function (ev) { ev.stopPropagation(); setScale(1); }, style: LB_BTN }, '还原'),
          h('button', { onClick: function (ev) { ev.stopPropagation(); props.onClose(); }, style: LB_BTN }, '关闭 ✕'),
        ),
        h('img', {
          src: src,
          alt: '飞书原图',
          onClick: function (ev) { ev.stopPropagation(); },
          onDoubleClick: function (ev) {
            ev.stopPropagation();
            setScale(1);
          },
          style: { maxWidth: '86vw', maxHeight: '78vh', objectFit: 'contain', borderRadius: 8, transform: 'scale(' + scale + ')', transition: 'transform 80ms linear' },
        }),
        h(
          'div',
          { style: { color: '#9aa0a6', fontSize: 11 } },
          (item.row.chatName || '') + ' · ' + clockOf(item.row.time) + ' · 滚轮缩放 · ←/→ 切换 · 双击还原 · ESC 关闭',
        ),
      );
    }

    function FeishuRow(props) {
      var row = props.row;
      var done = row.status === 'done';
      var unread = !row.read && !done && !isMeRow(row, props.meId);
      var color = catColor(row.category);
      // hover 由行自己管：父组件持有 hoverId 的话，鼠标每移一行都要整页重渲染几十行
      var hoverPair = useState(false);
      var selfHover = hoverPair[0];
      var setSelfHover = hoverPair[1];
      var hovered = props.hovered === undefined ? selfHover : !!props.hovered;
      var action = function (event, fn) {
        event.stopPropagation();
        fn();
      };
      return h(
        'div',
        {
          onClick: props.onClick,
          onMouseEnter: function () {
            setSelfHover(true);
            if (props.onHover) props.onHover();
          },
          onMouseLeave: function () {
            setSelfHover(false);
            if (props.onHoverOut) props.onHoverOut();
          },
          style: {
            position: 'relative',
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            padding: '12px 12px 12px 16px',
            margin: '2px 8px',
            minHeight: 64,
            borderRadius: 10,
            cursor: 'pointer',
            opacity: 1,
            background: props.selected ? DC.accentSoft : hovered ? DC.hover : 'transparent',
            border: '1px solid ' + (props.selected ? colorMix(DC.accent, 27) : 'transparent'),
          },
        },
        // 分类色条
        h('span', {
          className: 'aiw-stripe',
          style: {
            position: 'absolute',
            left: 2,
            top: 16,
            bottom: 16,
            width: 2.5,
            borderRadius: 2,
            background: done ? DC.ok : color,
          },
        }),
        h(Avatar, { name: mainNameOf(row, props.meId), color: isMeRow(row, props.meId) ? DC.accent : color, size: 34 }),
        h(
          'div',
          { style: { flex: 1, minWidth: 0 } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h(
              'span',
              {
                style: {
                  fontSize: 12.6,
                  fontWeight: unread ? 650 : 500,
                  color: done ? DC.dim : DC.text,
                  maxWidth: 168,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
              },
              mainNameOf(row, props.meId),
            ),
            unread ? h('span', { style: { width: 5.5, height: 5.5, borderRadius: 999, background: DC.accent, flex: '0 0 auto' } }) : null,
            row.closedBy ? h(Pill, { text: '已回复', color: DC.ok }) : done ? h(Pill, { text: '已处理', color: DC.ok }) : null,
            h(Pill, { text: sceneOf(row, props.sum), color: DC.dimmer }),
            row.todoCreated ? h(Pill, { text: '待办', color: DC.accent }) : null,
            mentionsMe(row, props.meId, props.botId) ? h(Pill, { text: '@我', color: DC.error }) : null,
            props.sum && (props.sum.u === 'P0' || props.sum.u === 'P1') ? h(Pill, { text: props.sum.u, color: props.sum.u === 'P0' ? DC.error : DC.warn }) : null,
            h('div', { style: { flex: 1 } }),
            row.dupCount > 1
              ? h(
                  'span',
                  {
                    style: { fontSize: 9.6, fontWeight: 700, color: DC.dimmer, flex: '0 0 auto', border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: 8, padding: '0 5px' },
                    title: '同结论连续 ' + row.dupCount + ' 条，已折叠',
                  },
                  '×' + row.dupCount,
                )
              : null,
            h('span', { style: { fontSize: 10.4, color: DC.dimmer, flex: '0 0 auto' } }, clockOf(row.time)),
          ),
          h(
            'div',
            {
              style: {
                fontSize: 10.4,
                color: isMeRow(row, props.meId) ? DC.accent : DC.dimmer,
                marginTop: 2,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              },
            },
            subNameOf(row, props.meId),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 } },
            props.sum && props.sum.s ? h('span', { style: { color: DC.accent, fontSize: 10, flex: '0 0 auto' } }, '✦') : null,
            h(
              'span',
              {
                style: {
                  flex: 1,
                  minWidth: 0,
                  fontSize: 12,
                  lineHeight: 1.5,
                  color: DC.dim,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
              },
              props.sum && props.sum.s ? props.sum.s : (isMeRow(row, props.meId) ? '我: ' : '') + messageTitle(row),
            ),
            props.images && props.images.length
              ? h(
                  'div',
                  { style: { display: 'flex', gap: 8, marginTop: 8 } },
                  props.images.map(function (m, i) {
                    return h(Thumb, { key: i, row: row, m: m, maxW: 160, maxH: 88, onOpen: function () { if (props.onImage) props.onImage(row, m); } });
                  }),
                )
              : null,
          ),
        ),
        hovered
          ? h(
              'div',
              {
                style: {
                  position: 'absolute',
                  right: 8,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  display: 'flex',
                  gap: 3,
                  padding: 2,
                  borderRadius: 8,
                  background: DC.card2,
                  border: DC.edgeW + 'px solid ' + DC.cardEdge,
                },
              },
              [
                ['e', done ? '↺' : '✓', done ? '撤销处理（e）' : '标记已处理（e）', function () { props.onToggleDone(row); }],
                ['a', 'AI', '交给 AI（a）', function () { props.onAsk(row); }],
                ['o', '↗', '打开飞书（o）', function () { props.onOpen(row); }],
              ].map(function (item) {
                return h(
                  'button',
                  {
                    key: item[0],
                    title: item[2],
                    onClick: function (event) {
                      action(event, item[3]);
                    },
                    style: {
                      minWidth: 22,
                      height: 22,
                      padding: '0 4px',
                      borderRadius: 6,
                      border: 'none',
                      background: 'transparent',
                      color: DC.dim,
                      fontSize: 10.5,
                      cursor: 'pointer',
                    },
                  },
                  item[1],
                );
              }),
            )
          : null,
        props.checked
          ? h('span', { style: { width: 12, height: 12, borderRadius: 3, background: DC.accent, marginRight: 4, flex: '0 0 auto' } })
          : null,
      );
    }

    function FocusCard(props) {
      var rows = props.rows || [];
      if (!rows.length) return null;
      var open = props.open !== false;
      var sums = props.sums || {};
      return h(
        'div',
        {
          style: {
            margin: '8px 4px 0',
            padding: open ? '8px 12px' : '5px 12px',
            borderRadius: DC.radius,
            background: DC.accentSoft,
            border: DC.edgeW + 'px solid ' + DC.cardEdge,
            display: 'flex',
            flexDirection: 'column',
            gap: open ? 5 : 0,
            flex: '0 0 auto',
          },
        },
        h(
          'div',
          {
            onClick: props.onToggle,
            title: open ? '收起焦点' : '展开焦点',
            style: { fontSize: 11, fontWeight: 700, color: DC.text, display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' },
          },
          h('span', { style: { fontSize: 9, color: DC.dimmer, flex: '0 0 auto' } }, open ? '\u25be' : '\u25b8'),
          '今日焦点',
          h('span', { style: { fontSize: 10, color: DC.dimmer, fontWeight: 400, flex: '0 0 auto' } }, rows.length + ' 条要你处理'),
          !open
            ? h(
                'span',
                { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 400, fontSize: 10.5, color: DC.dim } },
                rows
                  .map(function (r) {
                    return (sums[r.id] || {}).s || r.text || '';
                  })
                  .join(' · '),
              )
            : null,
        ),
        open
          ? rows.map(function (row) {
              var u = (sums[row.id] || {}).u || '';
              return h(
                'div',
                {
                  key: row.id,
                  onClick: function () {
                    if (props.onPick) props.onPick(row);
                  },
                  style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 11.5, color: DC.dim, cursor: 'pointer', padding: '3px 4px', borderRadius: 6 },
                },
                u ? h('span', { style: { fontSize: 9.4, fontWeight: 700, color: u === 'P0' ? DC.error : DC.warn, flex: '0 0 auto' } }, u) : null,
                h('span', { style: { flex: '0 0 auto', maxWidth: 110, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: DC.text, fontWeight: 600 } }, mainNameOf(row, props.meId)),
                h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, (sums[row.id] || {}).s || row.text || ''),
              );
            })
          : null,
      );
    }

    function FeishuView(props) {
      var [state, setState] = useState({ status: 'loading', data: null, error: '' });
      var savedTree = loadTreeState();
      // 模块视图下把上次记住的选中节点重置到根：那个 chat/cat 不一定属于本模块
      var [view, setView] = useState(savedTree.view || 'queue'); // queue | all | unread
      var [msgPage, setMsgPage] = useState(0);
      // 消息列表服务端分页：本页 rows 与 total / 分类、会话、状态计数都来自 /messages
      var [msgState, setMsgState] = useState({
        status: 'loading',
        rows: [],
        total: 0,
        page: 0,
        pageSize: 30,
        catCounts: {},
        chatCounts: {},
        viewCounts: {},
        catTotal: 0,
        archCount: 0,
        error: '',
      });
      var [debouncedQuery, setDebouncedQuery] = useState('');
      // 定位单条消息（从事项/待办跳过来）时单独按 id 补一把，避免它不在当前页就显示成第一条
      var [pinRow, setPinRow] = useState(null);
      var pinIdRef = useRef('');
      var listRefreshRef = useRef(null);

      var [sel, setSel] = useState(function () {
        if (props.moduleFilter) return { t: 'root' };
        return savedTree.sel && savedTree.sel.t ? savedTree.sel : { t: 'root' };
      });
      var [sort, setSort] = useState(savedTree.sort || 'desc');
      var [listMode, setListMode] = useState(savedTree.mode === 'chat' ? 'chat' : 'msg');
      var [openCards, setOpenCards] = useState({});
      var [query, setQuery] = useState('');
      var [selectedId, setSelectedId] = useState('');
      var [msgWrapRef, msgWrapWidth] = useMeasuredWidth();
      var msgNarrow = msgWrapWidth > 0 && msgWrapWidth < 760;
      // hover 高亮交给 FeishuRow 自己（一行一个轻量 state），父层再存 hoverId 会整列表重渲染
      var [checked, setChecked] = useState({});
      var [ai, setAi] = useState({ status: 'idle', triage: null, error: '', messageId: '' });
      var [batch, setBatch] = useState({ status: 'idle', items: [], error: '' });
      var [toast, setToast] = useState(null);
      var [aiTab, setAiTab] = useState('analysis');
      var [aiMobileOpen, setAiMobileOpen] = useState(false);
      // 兼容旧调用：AI 助手已常驻右栏，所谓「打开」就是切到「分析」页签
      var setAiOpen = function (val) {
        if (val !== false) setAiTab('analysis');
      };
      var [draftCount, setDraftCount] = useState(0);
      var [ignoreArm, setIgnoreArm] = useState('');
      var [presets, setPresets] = useState([]);
      var [preset, setPreset] = useState('workbench-analyst');
      var [autoInfo, setAutoInfo] = useState(null);
      // 顶层已接管 /feishu/auto 时（传了 props.auto），直接用它，本组件不再自取
      var hasShellAuto = Object.prototype.hasOwnProperty.call(props, 'auto');
      var shellAuto = hasShellAuto ? props.auto : null;
      var autoShown = hasShellAuto ? shellAuto : autoInfo;
      var [clockTick, setClockTick] = useState(0);
      var [lightbox, setLightbox] = useState(null);
      var [members, setMembers] = useState({});
      var [membersOpen, setMembersOpen] = useState('');
      var searchWrapRef = useRef(null);
      var alive = useRef(true);
      var undoRef = useRef(null);
      var listRef = useRef(null);
      var notify = function (message) {
        if (props.notify) props.notify(message);
      };

      var load = function (quiet) {
        return api('/feishu/state')
          .then(function (payload) {
            if (!alive.current) return payload;
            setState({ status: 'ready', data: payload, error: '' });
            return payload;
          })
          .catch(function (error) {
            if (!alive.current) return null;
            setState(function (prev) {
              return { status: prev.data ? 'ready' : 'error', data: prev.data, error: String(error && error.message ? error.message : error) };
            });
            return null;
          });
      };

      var refresh = function () {
        return api('/feishu/refresh', {})
          .then(function () {
            if (listRefreshRef.current) listRefreshRef.current();
            return load(true);
          })
          .catch(function (error) {
            notify(String(error && error.message ? error.message : error));
          });
      };

      // 服务端分页的第一页摘要也随 /messages 一起读；relay 时序上 triage 摘要可能在 /feishu/state 之后才落盘，
      // 45 秒的静默刷新会重拉 /feishu/state 的 summaries，这里保持两路互不依赖。
      var msgSeqRef = useRef(0);
      var loadMessages = function (quiet) {
        var seq = ++msgSeqRef.current;
        var cat = sel && sel.t === 'cat' ? sel.k : '';
        var chatId = sel && sel.t === 'chat' ? String(sel.cid || '') : '';
        var viewKey = sel && sel.t === 'arch' ? 'arch' : view;
        var params = [];
        params.push('page=' + encodeURIComponent(String(msgPage)));
        params.push('pageSize=30');
        params.push('view=' + encodeURIComponent(viewKey));
        if (props.moduleFilter) params.push('scope=business', 'module=' + encodeURIComponent(props.moduleFilter));
        if (cat) params.push('cat=' + encodeURIComponent(cat));
        if (chatId) params.push('chatId=' + encodeURIComponent(chatId));
        if (debouncedQuery) params.push('q=' + encodeURIComponent(debouncedQuery));
        if (sort === 'asc') params.push('sort=asc');
        // 换页/换筛选后旧行已不代表本页：进加载态给骨架；静默刷新才保留当前页内容
        if (!quiet) {
          setMsgState(function (prev) {
            return Object.assign({}, prev, { status: 'loading', error: '' });
          });
        }
        return api('/messages?' + params.join('&'))
          .then(function (payload) {
            if (!alive.current || seq !== msgSeqRef.current) return;
            setMsgState({
              status: 'ready',
              rows: payload && Array.isArray(payload.rows) ? payload.rows : [],
              total: Number((payload && payload.total) || 0),
              page: Number((payload && payload.page) || 0),
              pageSize: Number((payload && payload.pageSize) || 30),
              catCounts: (payload && payload.catCounts) || {},
              chatCounts: (payload && payload.chatCounts) || {},
              viewCounts: (payload && payload.viewCounts) || {},
              catTotal: Number((payload && payload.catTotal) || 0),
              archCount: Number((payload && payload.archCount) || 0),
              error: '',
            });
          })
          .catch(function (error) {
            if (!alive.current || seq !== msgSeqRef.current) return;
            var message = String(error && error.message ? error.message : error);
            setMsgState(function (prev) {
              return Object.assign({}, prev, { status: prev.rows.length ? 'ready' : 'error', error: message });
            });
          });
      };

      useEffect(
        function () {
          alive.current = true;
          load();
          api('/feishu/presets')
            .then(function (payload) {
              if (!alive.current) return;
              var list = (payload && payload.presets) || [];
              setPresets(list);
              var preferred = (payload && payload.triagePreset) || (payload && payload.assistant && payload.assistant.preset) || 'workbench-analyst';
              var hit = list.find(function (item) {
                return item.id === preferred;
              });
              setPreset(hit ? hit.id : 'workbench-analyst');
            })
            .catch(function () {});
          api('/feishu/drafts')
            .then(function (payload) {
              if (!alive.current) return;
              var list = (payload && payload.drafts) || [];
              setDraftCount(
                list.filter(function (row) {
                  return row.status === 'pending' || row.status === 'running' || row.liveStatus === 'running';
                }).length,
              );
            })
            .catch(function () {});
          // /feishu/auto 已由顶层 WorkbenchHome 统一轮询：传了 props.auto 就用它，没传才自取
          var ownAuto = !hasShellAuto;
          var loadAuto = function () {
            api('/feishu/auto')
              .then(function (payload) {
                if (!alive.current || !payload || !payload.ok) return;
                setAutoInfo(payload.auto || null);
              })
              .catch(function () {});
          };
          if (ownAuto) {
            loadAuto();
            var autoTimer = setInterval(loadAuto, 12000);
          }
          var timer = setInterval(function () {
            if (document.visibilityState === 'hidden') return;
            load(true);
            setClockTick(function (n) {
              return n + 1;
            });
            // 列表跟着共享刷新走（新消息/AI 摘要落盘后本页要及时变）
            if (listRefreshRef.current) listRefreshRef.current();
          }, 45000);
          return function () {
            alive.current = false;
            clearInterval(timer);
            if (ownAuto) clearInterval(autoTimer);
          };
        },
        [],
      );

      useEffect(
        function () {
          var init = props.init;
          if (!init || !init.nonce) return;
          if (init.cat) setSel({ t: 'cat', k: init.cat });
          if (init.chatId) setSel({ t: 'chat', k: '*', cid: init.chatId });
          if (init.openPicker) {
            // 原来的「展开筛选树」入口改成聚焦工具栏搜索框
            setTimeout(function () {
              try {
                var input = searchWrapRef.current && searchWrapRef.current.querySelector('input');
                if (input) input.focus();
              } catch (error) {}
            }, 0);
          }
          if (init.openSettings || init.toggleSettings) {
            // 采集设置已并入右上角设置页，这里只引导过去，不再在消息列表里展开
            if (props.go) props.go('settings');
          }
          if (init.messageId) {
            setSel({ t: 'root' });
            setView('all');
            setListMode('msg');
            setQuery('');
            setSelectedId(init.messageId);
          }
          if (init.cat || init.chatId) setView('all');
          if (init.toggleSettings) return;
        },
        [props.init],
      );

      useEffect(function () { setMsgPage(0); }, [sel, view, sort, listMode]);

      // 选中/视图/排序 刷新后保持（模块视图独立，不覆盖全局记忆）
      useEffect(
        function () {
          if (props.moduleFilter) return;
          try {
            localStorage.setItem('aiw.feishu.tree.v1', JSON.stringify({ sel: sel, view: view, sort: sort, mode: listMode }));
          } catch (error) {}
        },
        [sel, view, sort, listMode],
      );

      var data = (state.data && state.data) || {};
      var feishu = data || {};
      var sums = feishu.summaries || {};
      var config = feishu.config || {};
      var status = feishu.status || {};
      var allChats = feishu.chats || [];
      var meId = (feishu.me && feishu.me.openId) || '';
      var botId = (feishu.bot && feishu.bot.openId) || '';

      // ------------------------------------------------------ 列表（服务端分页）
      // 本页 rows / total / 分类、会话、状态计数全部来自 /messages；不再从 /feishu/state 取全量消息。
      var chatMap = {};
      allChats.forEach(function (item) {
        chatMap[item.chatId] = item;
      });

      // 当前页行补上会话名/类型（宿主已按同一规则补过，缺 session 元数据时兜底）
      var pageRows = (msgState.rows || []).map(function (row) {
        var chat = chatMap[row.chatId] || {};
        return Object.assign({}, row, { chatName: row.chatName || chat.name || row.chatId, chatType: row.chatType || chat.type || 'group' });
      });
      // 补读出来的定位行不在本页时，也让它出现在列表顶部（选中高亮跟得上）
      if (pinRow && !pageRows.some(function (row) { return row.id === pinRow.id; })) {
        pageRows = [pinRow].concat(pageRows);
      }
      // 键盘上下移动按「当前页行」走（折叠后的页内顺序与服务端一致）
      var listed = pageRows;
      var collapsed = pageRows;
      var pagedCollapsed = pageRows;
      var msgPageSafe = msgState.page || 0;
      var totalMessages = msgState.total || 0;
      // 计数：全部来自服务端 facet，和点进去的实际列表同源
      var counts = {
        queue: (msgState.viewCounts && msgState.viewCounts.queue) || 0,
        unread: (msgState.viewCounts && msgState.viewCounts.unread) || 0,
        all: (msgState.viewCounts && msgState.viewCounts.all) || 0,
      };
      var archCount = msgState.archCount || 0;
      var catBaseLen = msgState.catTotal || 0;
      var catCounts = msgState.catCounts || {};
      var chatCounts = msgState.chatCounts || {};
      var listLoading = msgState.status === 'loading';
      var listError = msgState.error || '';

      // 按天分组（今天 / 昨天 / 更早），参考图里的日期分隔
      var groups = [];
      pagedCollapsed.forEach(function (row) {
        var label = dateGroupLabel(row.time);
        var last = groups[groups.length - 1];
        if (!last || last.label !== label) {
          groups.push({ label: label, rows: [] });
          last = groups[groups.length - 1];
        }
        last.rows.push(row);
      });

      // 选中项：优先保持用户点的那条；不在当前页时用单条补读的结果顶上，避免阅读窗跳到第一条
      var current = collapsed.find(function (row) {
        return row.id === selectedId;
      });
      // 模块视图默认打开第一条：消息频道第一次加载后自动选中首条，省一次多余点击
      useEffect(function () {
        if (!props.moduleFilter || selectedId || !collapsed.length) return;
        setSelectedId(collapsed[0].id);
      }, [props.moduleFilter, selectedId, collapsed.length && collapsed[0] && collapsed[0].id]);
      if (!current && pinRow && pinRow.id === selectedId) current = pinRow;
      if (!current) current = collapsed[0] || null;
      var currentSum = current ? sums[current.id] || null : null;
      // 阅读窗同会话上下文 / 图片灯箱的数据源：以当前页里这个会话的消息为准（服务端已按会话分页）
      var enriched = collapsed;

      // 搜索防抖：敲字时不要每个字符都打一次服务端；新词落定时和页码归零一起提交（同一次渲染只打一条请求）
      useEffect(
        function () {
          var timer = setTimeout(function () {
            var next = query.trim();
            setMsgPage(0);
            setDebouncedQuery(next);
          }, 250);
          return function () {
            clearTimeout(timer);
          };
        },
        [query],
      );

      // 列表查询：筛选/页码/排序变化都重查对应页；筛选变化由上面的 setMsgPage(0) 归零
      useEffect(
        function () {
          if (!alive.current) return;
          loadMessages(false);
        },
        [msgPage, sel, view, debouncedQuery, sort, props.moduleFilter],
      );
      // 页码越界（筛选后 total 变小）：服务端已夹到最后一页，这里把本地页码同步回去，避免重复请求错页
      useEffect(
        function () {
          if (msgState.status === 'ready' && msgState.page !== msgPage) setMsgPage(msgState.page);
        },
        [msgState.page, msgState.status],
      );
      // 写操作后（标记已处理/分诊/建待办）本页数据要跟着变：重查同一页，页码不跳
      listRefreshRef.current = function () {
        if (alive.current) loadMessages(true);
      };

      // 定位单条（从事项/待办跳过来）时，如果它不在当前页，单条补读一把放进阅读窗
      useEffect(
        function () {
          if (!selectedId) {
            setPinRow(null);
            pinIdRef.current = '';
            return;
          }
          var inPage = (msgState.rows || []).some(function (row) {
            return row.id === selectedId || (row.dupIds || []).indexOf(selectedId) >= 0;
          });
          if (inPage || pinIdRef.current === selectedId) return;
          pinIdRef.current = selectedId;
          api('/messages?id=' + encodeURIComponent(selectedId) + businessQuery(props.moduleFilter))
            .then(function (payload) {
              if (!alive.current) return;
              var hit = payload && payload.rows && payload.rows[0];
              setPinRow(hit || null);
            })
            .catch(function () {
              /* 补读失败就用当前页第一条，不阻塞阅读窗 */
            });
        },
        [selectedId, msgState.rows],
      );

      // 同会话上下文：优先直读飞书拿完整对话（含我自己发的/对方回复），失败回落本地采集
      var [chatCtx, setChatCtx] = useState({ chatId: '', rows: [] });
      useEffect(
        function () {
          var cid = current && current.chatId;
          if (!cid) return;
          if (chatCtx.chatId === cid && chatCtx.rows.length) return;
          var anchor = current && current.time;
          var loadLocal = function () {
            var params = ['chatId=' + encodeURIComponent(cid), 'view=all', 'pageSize=100'];
            if (props.moduleFilter) params.push('scope=business', 'module=' + encodeURIComponent(props.moduleFilter));
            return api('/messages?' + params.join('&')).then(function (payload) {
              if (!alive.current) return;
              setChatCtx({ chatId: cid, rows: payload && Array.isArray(payload.rows) ? payload.rows : [] });
            });
          };
          api('/messages/live-context?chatId=' + encodeURIComponent(cid) + '&time=' + encodeURIComponent(anchor || '') + '&span=10800000')
            .then(function (payload) {
              if (!alive.current) return;
              if (payload && payload.ok && Array.isArray(payload.rows) && payload.rows.length) {
                setChatCtx({ chatId: cid, rows: payload.rows });
              } else {
                return loadLocal();
              }
            })
            .catch(function () { return loadLocal(); });
        },
        [current && current.chatId],
      );

      // 老消息没登记附件时，宿主侧补登一次（按时间窗重拉飞书原文），完成后重载数据
      var mediaRepairRef = useRef({});
      useEffect(
        function () {
          if (!current) return;
          var txt = String(current.text || '').trim();
          if (!/^\[(图片|文件|语音|视频|表情包|img|image|file|video|media|audio|voice)\]$/i.test(txt)) return;
          if (current.media && current.media.length) return;
          if (mediaRepairRef.current[current.id]) return;
          mediaRepairRef.current[current.id] = true;
          api('/feishu/media/repair', { ids: [current.id] })
            .then(function (r) {
              if (r && r.fixed) {
                showToast('附件信息已补登，正在刷新');
                props.reload && props.reload();
              }
            })
            .catch(function () {});
        },
        [current && current.id],
      );

      // 只是「打开一条消息 = 标已读」这种轻写：合并成一次静默刷新，连翻十几条也只打一轮。
      // ref + 清理 effect 必须在下面的提前 return 之前声明，hook 数量不能随加载态变化。
      var quietReloadTimer = useRef(null);
      useEffect(function () {
        return function () {
          if (quietReloadTimer.current) clearTimeout(quietReloadTimer.current);
          quietReloadTimer.current = null;
        };
      }, []);

      // 三态自检：首次取数失败给「错误 + 重试」，还没回来给骨架，别先闪一屏空列表。
      // 这里之后没有 hook，可以提前 return。
      if (!state.data && state.status === 'error') {
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
          h(LoadErrorState, {
            title: '飞书消息读不出来',
            message: state.error,
            onRetry: function () { load(false); },
            retryHint: '重新读一次 /feishu/state',
          }),
        );
      }
      if (!state.data) {
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
          h(LoadingBlock, { label: '正在读飞书消息…', rows: 5 }),
        );
      }

      var sessionImages = function (row) {
        var out = [];
        var pool = chatCtx.chatId && row && chatCtx.chatId === row.chatId ? chatCtx.rows : enriched;
        pool.forEach(function (r) {
          if (r.chatId !== row.chatId) return;
          (r.media || []).forEach(function (m) {
            if (m.kind === 'image') out.push({ row: r, m: m });
          });
        });
        return out;
      };

      var openLightbox = function (row, m) {
        var items = sessionImages(row);
        var idx = -1;
        items.forEach(function (it, i) {
          if (idx < 0 && it.row.id === row.id && it.m.key === m.key) idx = i;
        });
        setLightbox({ items: items, index: idx < 0 ? 0 : idx });
      };

      var toggleMembers = function (cid) {
        if (membersOpen === cid) {
          setMembersOpen('');
          return;
        }
        setMembersOpen(cid);
        if (members[cid]) return;
        setMembers(function (prev) {
          return Object.assign({}, prev, { [cid]: { loading: true } });
        });
        api('/feishu/members?chatId=' + encodeURIComponent(cid))
          .then(function (r) {
            setMembers(function (prev) {
              return Object.assign({}, prev, { [cid]: r && r.ok ? { count: r.count, names: r.names || [] } : { error: (r && r.error) || '拉取失败' } });
            });
          })
          .catch(function (error) {
            setMembers(function (prev) {
              return Object.assign({}, prev, { [cid]: { error: String((error && error.message) || error) } });
            });
          });
      };

      // ------------------------------------------------------------- 动作
      var showToast = function (text, undo, ms) {
        setToast({ text: text, undo: undo || null });
        setTimeout(function () {
          if (!alive.current) return;
          setToast(function (prev) {
            return prev && prev.text === text ? null : prev;
          });
        }, ms || 5200);
      };

      // 读/写状态变化后：共享 /feishu/state（摘要、角标）+ 当前页列表都要刷
      var reloadAll = function () {
        load(true);
        if (listRefreshRef.current) listRefreshRef.current();
      };

      // 只是「打开一条消息 = 标已读」这种轻写：合并成一次静默刷新，连翻十几条也只打一轮
      var scheduleQuietReload = function () {
        if (quietReloadTimer.current) return;
        quietReloadTimer.current = setTimeout(function () {
          quietReloadTimer.current = null;
          if (!alive.current) return;
          reloadAll();
        }, 800);
      };

      var mark = function (ids, patch, undoPatch, label) {
        var list = Array.isArray(ids) ? ids : [ids];
        if (!list.length) return;
        api('/feishu/seen', { ids: list, read: true, status: patch.status })
          .then(function () {
            showToast(label, function () {
              api('/feishu/seen', { ids: list, read: undoPatch.read, status: undoPatch.status }).then(function () {
                reloadAll();
              });
            });
            reloadAll();
          })
          .catch(function (error) {
            notify(String(error && error.message ? error.message : error));
          });
      };

      var toggleDone = function (row) {
        if (row.status === 'done') mark(row.dupIds || row.id, { status: 'todo' }, { status: 'done' }, '已恢复为待处理');
        else mark(row.dupIds || row.id, { status: 'done' }, { status: 'todo' }, '已标记处理');
      };

      var nextRow = function (row) {
        var index = collapsed.findIndex(function (item) {
          return item.id === row.id;
        });
        var next = collapsed[index + 1] || null;
        setSelectedId(next ? next.id : '');
      };

      var doneAndNext = function (row) {
        if (!row) return;
        mark(row.dupIds || row.id, { status: 'done' }, { status: 'todo' }, '已处理，按 e 撤销');
        nextRow(row);
      };

      var runTriage = function (row, force) {
        if (!row) return;
        setAiOpen(true);
        setAi({ status: 'running', triage: null, error: '', messageId: row.id });
        api('/feishu/triage', { id: row.id, preset: preset, force: !!force })
          .then(function (result) {
            if (!alive.current) return;
            if (!result || !result.ok) {
              setAi({ status: 'error', triage: null, error: (result && result.error) || '处理失败', messageId: row.id });
              return;
            }
            setAi({ status: 'ready', triage: result.triage, error: '', messageId: row.id });
            reloadAll();
          })
          .catch(function (error) {
            if (!alive.current) return;
            setAi({ status: 'error', triage: null, error: String(error && error.message ? error.message : error), messageId: row.id });
          });
      };

      var cachedTriage = function (row) {
        if (!row) return null;
        if (ai.triage && ai.triage.messageId === row.id) return ai.triage;
        return null;
      };

      var openRow = function (row) {
        if (!row) return;
        setSelectedId(row.id);
        if (!row.read) {
          // 本地先标已读（键盘 j/k 连翻未读时不至于每行都等一次往返才亮）
          setMsgState(function (prev) {
            var changed = false;
            var rows = (prev.rows || []).map(function (r) {
              if (r.id !== row.id || r.read) return r;
              changed = true;
              return Object.assign({}, r, { read: true });
            });
            return changed ? Object.assign({}, prev, { rows: rows }) : prev;
          });
          api('/feishu/seen', { ids: row.dupIds || [row.id], read: true })
            .then(function () {
              scheduleQuietReload();
            })
            .catch(function () {});
        }
      };

      var commitTodo = function (row, triage) {
        var candidate = (triage && triage.todo) || { title: messageTitle(row), priority: 'P2', due: '' };
        api('/todos/commit', { messageId: row.id, candidate: candidate })
          .then(function (result) {
            if (result && result.ok) {
              showToast(result.merged ? '已合并到同类待办' : '已加入待办');
              reloadAll();
              props.reload && props.reload();
            } else {
              notify((result && result.error) || '加待办失败');
            }
          })
          .catch(function (error) {
            notify(String(error && error.message ? error.message : error));
          });
      };

      var startBatch = function () {
        var ids = Object.keys(checked).filter(function (id) {
          return checked[id];
        });
        if (!ids.length) {
          ids = listed
            .filter(function (row) {
              return row.status !== 'done';
            })
            .slice(0, 15)
            .map(function (row) {
              return row.id;
            });
        }
        if (!ids.length) {
          notify('没有待处理消息了');
          return;
        }
        setAiOpen(true);
        setBatch({ status: 'running', items: [], error: '' });
        api('/feishu/triage/batch', { ids: ids.slice(0, 15), preset: preset })
          .then(function (result) {
            if (!alive.current) return;
            if (!result || !result.ok) {
              setBatch({ status: 'error', items: [], error: (result && result.error) || '批量处理失败' });
              return;
            }
            setBatch({ status: 'ready', items: result.items || [], error: '' });
            reloadAll();
          })
          .catch(function (error) {
            if (!alive.current) return;
            setBatch({ status: 'error', items: [], error: String(error && error.message ? error.message : error) });
          });
      };

      var confirmQueue = function (item, action) {
        api('/feishu/triage/queue', { id: item.id, action: action, candidate: item.triage && item.triage.todo })
          .then(function () {
            setBatch(function (prev) {
              return {
                status: prev.status,
                error: prev.error,
                items: prev.items.map(function (row) {
                  return row.id === item.id || row.messageId === item.messageId ? Object.assign({}, row, { queuedAction: action }) : row;
                }),
              };
            });
            reloadAll();
            props.reload && props.reload();
          })
          .catch(function (error) {
            notify(String(error && error.message ? error.message : error));
          });
      };

      // ------------------------------------------------------------- 键盘
      var onKey = function (event) {
        var target = event.target || {};
        var tag = String(target.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select') {
          if (event.key === 'Escape' && target.blur) target.blur();
          return;
        }
        var index = listed.findIndex(function (row) {
          return row.id === (current && current.id);
        });
        var step = function (delta) {
          var next = listed[index + delta];
          if (next) {
            setSelectedId(next.id);
            openRow(next);
          }
        };
        var key = event.key;
        if (key === 'j' || key === 'ArrowDown') {
          event.preventDefault();
          step(1);
        } else if (key === 'k' || key === 'ArrowUp') {
          event.preventDefault();
          step(-1);
        } else if (key === 'Enter') {
          event.preventDefault();
          if (current) openRow(current);
        } else if (key === 'e') {
          event.preventDefault();
          if (Object.keys(checked).filter(function (id) { return checked[id]; }).length > 1) {
            var ids = Object.keys(checked).filter(function (id) { return checked[id]; });
            mark(ids, { status: 'done' }, { status: 'todo' }, '已批量处理 ' + ids.length + ' 条');
            setChecked({});
          } else {
            doneAndNext(current);
          }
        } else if (key === 'u') {
          event.preventDefault();
          if (current) mark(current.id, { status: 'todo' }, { status: 'done' }, '已恢复为待处理');
        } else if (key === 'a') {
          event.preventDefault();
          if (current) runTriage(current);
        } else if (key === 'o') {
          event.preventDefault();
          if (current && current.link) openUrl(current.link);
        } else if (key === 'x') {
          event.preventDefault();
          if (current)
            setChecked(function (prev) {
              var next = Object.assign({}, prev);
              var on = !prev[current.id];
              (current.dupIds || [current.id]).forEach(function (id) {
                next[id] = on;
              });
              return next;
            });
        } else if (key === '/') {
          event.preventDefault();
          var input = searchWrapRef.current && searchWrapRef.current.querySelector('input');
          if (input) input.focus();
        } else if (key === 'Escape') {
          setChecked({});
        }
      };

      // ------------------------------------------------------------- 渲染
      var header = h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 8, paddingBottom: 8, borderBottom: '1px solid ' + DC.rowLine } },
        h('span', { style: { fontSize: 12.5, fontWeight: 600 } }, '飞书消息'),
        h(FeishuStatusChip, { enabled: config.enabled, status: status, lastPollAt: status.lastPollAt, nextPollAt: status.nextPollAt }),
        autoShown && autoShown.enabled
          ? h(
              'span',
              {
                title: 'AI 自动分析：每采集到新消息就分析并生成待办',
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: 10.5,
                  color: autoShown.pending ? DC.accent : DC.dimmer,
                  background: autoShown.pending ? DC.accentSoft : DC.soft,
                  borderRadius: 999,
                  padding: '2px 8px',
                },
              },
              h('span', {
                style: {
                  width: 6,
                  height: 6,
                  borderRadius: 999,
                  background: autoShown.running ? DC.accent : autoShown.pending ? DC.accent : DC.ok,
                },
              }),
              autoShown.running
                ? 'AI 分析中…'
                : autoShown.pending
                  ? 'AI 待分析 ' + autoShown.pending
                  : 'AI 已同步 · ' + (autoShown.analyzed || 0),
            )
          : null,
        h('div', { style: { flex: 1 } }),
        h(GhostButton, { onClick: refresh, title: '立刻拉一次' }, '同步'),
      );

      var statusError = status.error && status.error.kind ? status.error : null;
      var errorBanner = statusError
        ? h(
            'div',
            {
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                fontSize: 11.5,
                color: DC.error,
                background: colorMix(DC.error, 10),
                border: '1px solid ' + colorMix(DC.error, 28),
                borderRadius: 8,
                padding: '6px 10px',
                marginTop: 8,
              },
            },
            h('span', { style: { flex: 1 } }, statusError.message || '采集失败'),
            statusError.applyUrl
              ? h(
                  'button',
                  {
                    onClick: function () { openUrl(statusError.applyUrl); },
                    style: { fontSize: 11, color: DC.error, background: 'transparent', border: '1px solid ' + colorMix(DC.error, 40), borderRadius: 6, padding: '2px 8px', cursor: 'pointer' },
                  },
                  '去申请权限',
                )
              : null,
          )
        : null;

      // 采集设置已并入右上角「设置」页（SettingsView），这里不再重复渲染
      // 会话下拉的数据源：服务端 chatCounts（基准 = 模块 + 搜索词 + 当前状态视图），
      // 和分类下拉同口径；点某个会话后列表条数就等于这里显示的数字
      var chatNodes = (function () {
        return Object.keys(chatCounts)
          .map(function (chatId) {
            var chat = chatMap[chatId] || {};
            return { chatId: chatId, name: chat.name || chatId, type: chat.type || 'p2p', n: chatCounts[chatId] || 0 };
          })
          .sort(function (a, b) { return String(a.name).localeCompare(String(b.name), 'zh-CN'); });
      })();

      // 顶部紧凑工具栏：分类 / 会话 / 状态 三个下拉 + 搜索框，替代原来的 300px 筛选树
      var toolSelectStyle = TOOL_SELECT_STYLE();
      var catOptions = CAT_ORDER.map(function (key) {
        return { key: key, label: categoryLabel(key), n: catCounts[key] || 0 };
      });
      var catSelectValue = sel && sel.t === 'cat' ? sel.k : 'root';
      var chatSelectValue = sel && sel.t === 'chat' ? String(sel.cid || '') : '';
      var viewSelectValue = sel && sel.t === 'arch' ? 'arch' : view;
      var toolbar = h(
        'div',
        {
          ref: searchWrapRef,
          style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', rowGap: 6, padding: '8px 2px 2px' },
        },
        h(
          'select',
          {
            value: catSelectValue,
            title: '按问题分类筛选',
            onChange: function (ev) {
              var v = ev.target.value;
              setSel(v === 'root' ? { t: 'root' } : { t: 'cat', k: v });
            },
            style: toolSelectStyle,
          },
          h('option', { key: 'root', value: 'root' }, '总消息 ' + catBaseLen),
          catOptions.map(function (c) {
            return h('option', { key: c.key, value: c.key }, c.label + ' ' + c.n);
          }),
        ),
        h(
          'select',
          {
            value: chatSelectValue,
            title: '按会话筛选',
            onChange: function (ev) {
              var cid = ev.target.value;
              setSel(cid ? { t: 'chat', k: '*', cid: cid } : { t: 'root' });
            },
            style: toolSelectStyle,
          },
          h('option', { key: 'all', value: '' }, '全部会话'),
          chatNodes.map(function (c) {
            return h('option', { key: c.chatId, value: c.chatId }, c.name + ' ' + c.n);
          }),
        ),
        h(
          'select',
          {
            value: viewSelectValue,
            title: '按处理状态筛选',
            onChange: function (ev) {
              var v = ev.target.value;
              if (v === 'arch') {
                setSel({ t: 'arch' });
                setView('all');
              } else {
                if (sel && sel.t === 'arch') setSel({ t: 'root' });
                setView(v);
              }
            },
            style: toolSelectStyle,
          },
          [
            ['queue', '待处理 ' + counts.queue],
            ['all', '全部 ' + counts.all],
            ['unread', '未读 ' + counts.unread],
          ].map(function (item) {
            return h('option', { key: item[0], value: item[0] }, item[1]);
          }),
          archCount ? h('option', { key: 'arch', value: 'arch' }, '已归档 ' + archCount) : null,
        ),
        h(TextInput, {
          value: query,
          placeholder: '搜消息、会话…（/ 聚焦）',
          onChange: function (value) { setQuery(value); },
          style: { flex: '1 1 150px', minWidth: 0, fontSize: 11.5 },
        }),
      );

      var listHead = h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 8, rowGap: 6, flexWrap: 'wrap', padding: '10px 10px 6px' } },
        h(
          GhostButton,
          { onClick: function () { setListMode(listMode === 'msg' ? 'chat' : 'msg'); }, title: '逐条消息 / 按会话聚合两种列表' },
          listMode === 'msg' ? '按会话' : '逐条',
        ),
        h(
          'select',
          {
            value: sort,
            onChange: function (ev) { setSort(ev.target.value); },
            title: '排序',
            style: toolSelectStyle,
          },
          h('option', { value: 'desc' }, '新→旧'),
          h('option', { value: 'asc' }, '旧→新'),
        ),
        h(GhostButton, { onClick: startBatch, title: 'AI 处理全部待处理' }, 'AI 全处理'),
      );

      var batchBar = Object.keys(checked).some(function (id) { return checked[id]; })
        ? h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 10.8, color: DC.dimmer, paddingBottom: 6 } },
            h('span', null, '已选 ' + Object.keys(checked).filter(function (id) { return checked[id]; }).length + ' 条'),
            h(GhostButton, { onClick: function () { var ids = Object.keys(checked).filter(function (id) { return checked[id]; }); mark(ids, { status: 'done' }, { status: 'todo' }, '已批量处理 ' + ids.length + ' 条'); setChecked({}); } }, '批量已处理（e）'),
            h(GhostButton, { onClick: startBatch }, '批量 AI 分诊'),
            h(GhostButton, { onClick: function () { setChecked({}); } }, '清空'),
          )
        : null;

      // ------------------------------------------------------- 今日焦点卡（前三条、可收缩、数据由上层传入）+ 会话聚合
      var focusCard = h(FocusCard, {
        rows: props.focusRows || [],
        sums: sums,
        meId: meId,
        open: props.focusOpen,
        onToggle: props.onFocusToggle,
        onPick: function (row) {
          setSel({ t: 'root' });
          setView('all');
          setListMode('msg');
          setSelectedId(row.id);
        },
      });

      var chatCards = [];
      pagedCollapsed.forEach(function (row) {
        var last = chatCards[chatCards.length - 1];
        if (!last || last.chatId !== row.chatId) {
          last = { chatId: row.chatId, name: row.chatName || row.chatId, type: row.chatType, rows: [] };
          chatCards.push(last);
        }
        last.rows.push(row);
      });
      var chatCardsNode = chatCards.map(function (card) {
        var open = !!openCards[card.chatId];
        var pending = card.rows.filter(function (r) { return r.status !== 'done'; }).length;
        var topSum = (sums[card.rows[0].id] || {}).s || card.rows[0].text || '';
        return h(
          'div',
          { key: card.chatId, style: { margin: '6px 8px', borderRadius: DC.radius, border: DC.edgeW + 'px solid ' + DC.cardEdge, background: DC.card2, overflow: 'hidden' } },
          h(
            'div',
            {
              onClick: function () {
                setOpenCards(function (prev) {
                  var next = Object.assign({}, prev);
                  next[card.chatId] = !open;
                  return next;
                });
              },
              style: { display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px', cursor: 'pointer' },
            },
            h('span', { style: { fontSize: 10, color: DC.dimmer, flex: '0 0 auto' } }, card.type === 'p2p' ? '私' : '#'),
            h('span', { style: { fontWeight: 600, fontSize: 12, color: DC.text, flex: '0 1 auto', maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, card.name),
            pending ? h('span', { style: { fontSize: 9.6, fontWeight: 700, color: DC.error, flex: '0 0 auto' } }, '未处理 ' + pending) : null,
            h('span', { style: { flex: 1, minWidth: 0, fontSize: 11, color: DC.dimmer, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, String(topSum).slice(0, 60)),
            h('span', { style: { fontSize: 10, color: DC.dimmer, flex: '0 0 auto' } }, card.rows.length + ' 条 ' + (open ? '▾' : '▸')),
          ),
          open
            ? h(
                'div',
                { style: { borderTop: '1px solid ' + DC.rowLine } },
                card.rows.map(function (row) {
                  return h(FeishuRow, {
                    key: row.id,
                    row: row,
                    meId: meId,
                    botId: botId,
                    sum: sums[row.id] || null,
                    images: (row.media || [])
                      .filter(function (m) { return m.kind === 'image'; })
                      .slice(0, 3),
                    onImage: openLightbox,
                    selected: current && current.id === row.id,
                    checked: !!checked[row.id],
                    onClick: function () { setSelectedId(row.id); openRow(row); },
                    onToggleDone: toggleDone,
                    onAsk: function (target) { setSelectedId(target.id); runTriage(target); },
                    onOpen: function (target) { if (target.link) openUrl(target.link); },
                  });
                }),
              )
            : null,
        );
      });

      var list = h(
        'div',
        { style: { flex: msgNarrow && selectedId ? '1 1 auto' : '0 0 380px', minWidth: 'min(330px, 100%)', display: msgNarrow && selectedId ? 'none' : 'flex', flexDirection: 'column', borderRight: '1px solid ' + DC.soft, minHeight: 0, background: DC.card, boxSizing: 'border-box' } },
        h('div', { style: { padding: '0 8px', flex: '0 0 auto' } }, toolbar, listHead, batchBar),
        h(
          'div',
          { ref: listRef, className: 'aiw-stagger', style: { flex: 1, overflowY: 'auto', minHeight: 0, paddingBottom: 8 } },
          listError
            ? h(LoadErrorState, {
                title: '消息列表读不出来',
                message: listError,
                onRetry: function () { loadMessages(false); },
                retryHint: '重查当前页 /messages',
              })
            : listLoading && !pageRows.length
              ? h(LoadingBlock, { label: '正在读这一页消息…', rows: 5 })
              : listMode === 'chat' ? chatCardsNode : groups.map(function (group) {
            return h(
              'div',
              { key: group.label },
              h(
                'div',
                {
                  style: {
                    position: 'sticky',
                    top: 0,
                    zIndex: 2,
                    padding: '9px 14px 5px',
                    fontSize: 10.2,
                    letterSpacing: 0.6,
                    color: DC.dimmer,
                    background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.06))',
                    backdropFilter: 'blur(8px)',
                  },
                },
                group.label,
                h('span', { style: { marginLeft: 6, opacity: 0.7 } }, String(group.rows.length)),
              ),
              group.rows.map(function (row) {
                return h(FeishuRow, {
                  key: row.id,
                  row: row,
                  meId: meId,
                  botId: botId,
                  sum: sums[row.id] || null,
                  images: (row.media || [])
                    .filter(function (m) { return m.kind === 'image'; })
                    .slice(0, 3),
                  onImage: openLightbox,
                  selected: current && current.id === row.id,
                  checked: !!checked[row.id],
                  onClick: function () { setSelectedId(row.id); openRow(row); },
                  onToggleDone: toggleDone,
                  onAsk: function (target) { setSelectedId(target.id); runTriage(target); },
                  onOpen: function (target) { if (target.link) openUrl(target.link); },
                });
              }),
            );
          }),
                    listed.length || listError || listLoading ? null : h(DarkEmptyState, { title: '这里空了', hint: view === 'queue' ? '待处理队列清空了，休息一下' : '换个筛选条件看看' }),
        ),
        h('div', { style: { flex: '0 0 auto' } }, h(Pager, { page: msgPageSafe, total: totalMessages, size: 30, onPage: setMsgPage })),
      );

      // ------------------------------------------------------- L3 阅读窗
      // 同会话其他消息优先用按会话单独拉的一页（chatCtx），当前页里没有这个会话时也能看到上下文
      var chatCtxRows = (chatCtx.chatId && current && chatCtx.chatId === current.chatId ? chatCtx.rows : []).length
        ? chatCtx.rows
        : enriched;
      var neighbors = current
        ? chatCtxRows
            .filter(function (row) {
              return row.chatId === current.chatId && row.id !== current.id;
            })
            .slice(0, 6)
        : [];

      var reader = h(
        'div',
        { style: { flex: '1 1 auto', display: msgNarrow && !selectedId ? 'none' : 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, borderRight: '1px solid ' + DC.soft } },
        msgNarrow && selectedId
          ? h('div', { style: { flex: '0 0 auto', padding: '8px 16px 0' } },
              h(GhostButton, { onClick: function () { setSelectedId(''); setAiOpen(false); } }, '‹ 返回列表'))
          : null,
        current
          ? h(
              'div',
              { style: { flex: 1, overflowY: 'auto', overflowX: 'hidden', minHeight: 0, padding: '16px 24px' } },
              h(
                'div',
                { style: { maxWidth: '100%', margin: '0 auto', width: '100%', display: 'flex', flexDirection: 'column', gap: 12 } },
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    padding: '12px 16px',
                    borderRadius: DC.radius,
                    background: DC.card,
                    border: DC.edgeW + 'px solid ' + DC.cardEdge,
                  },
                },
                h(Avatar, { name: mainNameOf(current, meId), color: isMeRow(current, meId) ? DC.accent : catColor(current.category), size: 36 }),
                h(
                  'div',
                  { style: { flex: 1, minWidth: 0 } },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', rowGap: 4 } },
                    h('span', { style: { fontSize: 13, fontWeight: 650 } }, mainNameOf(current, meId)),
                    isMeRow(current, meId) ? h(Pill, { text: '我发出', color: DC.accent }) : null,
                    mentionsMe(current, meId, botId) ? h(Pill, { text: '@我', color: DC.error }) : null,
                    h(Pill, { text: categoryLabel(current.category), color: catColor(current.category) }),
                    h(Pill, { text: current.bizLabel || '通用', color: DC.dimmer }),
                    current.chatType === 'group' ? h(Pill, { text: current.chatName || '群聊', color: DC.accent }) : null,
                    h(Pill, { text: sceneOf(current, currentSum), color: DC.dimmer }),
                    current.closedBy ? h(Pill, { text: '已回复', color: DC.ok }) : current.status === 'done' ? h(Pill, { text: '已处理', color: DC.ok }) : null,
                  ),
                  h(
                    'div',
                    { style: { fontSize: 10.6, color: DC.dimmer, marginTop: 2 } },
                    (current.chatType === 'p2p' ? (isMeRow(current, meId) ? '私聊 · 我发给 ' : '私聊 · ') : '群聊 · ') +
                      (current.chatName || current.chatId) +
                      ' · ' +
                      clockOf(current.time),
                  ),
                ),
                current.link
                  ? h(GhostButton, { onClick: function () { openUrl(current.link); }, title: '在飞书里打开这条原消息' }, '原消息 ↗')
                  : null,
                current.chatType !== 'p2p'
                  ? h(
                      GhostButton,
                      { onClick: function () { toggleMembers(current.chatId); }, title: '查看群成员' },
                      '成员' + ((members[current.chatId] || {}).count ? ' ' + members[current.chatId].count : '') + (membersOpen === current.chatId ? ' ▴' : ' ▾'),
                    )
                  : null,
              ),
              membersOpen && current && current.chatId === membersOpen
                ? h(
                    'div',
                    { style: { background: DC.card, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: DC.radius, padding: '10px 16px' } },
                    (members[current.chatId] || {}).loading
                      ? h('div', { style: { fontSize: 11.5, color: DC.dimmer } }, '成员加载中…')
                      : (members[current.chatId] || {}).error
                        ? h('div', { style: { fontSize: 11.5, color: DC.dimmer } }, '成员不可用：' + members[current.chatId].error)
                        : h('div', { style: { fontSize: 11.8, lineHeight: 1.7, color: DC.dim } }, ((members[current.chatId] || {}).names || []).join('、') || '（空）'),
                  )
                : null,
              currentSum && currentSum.s
                ? h(
                    'div',
                    {
                      onClick: function () { setAiOpen(true); },
                      title: 'AI 分析结果，点击展开 AI 面板',
                      style: {
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                        fontSize: 12,
                        lineHeight: 1.5,
                        color: DC.dim,
                        background: DC.accentSoft,
                        border: '1px solid ' + colorMix(DC.accent, 20),
                        borderRadius: DC.radius,
                        padding: '10px 14px',
                        cursor: 'pointer',
                        overflow: 'hidden',
                      },
                    },
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'flex-start', gap: 6, flexWrap: 'wrap' } },
                      h('span', { style: { color: DC.accent, flex: '0 0 auto' } }, '✦'),
                      h('span', { style: { flex: 1, minWidth: 0, overflowWrap: 'anywhere' } }, currentSum.s),
                      currentSum.u === 'P0' || currentSum.u === 'P1' ? h(Pill, { text: currentSum.u, color: currentSum.u === 'P0' ? DC.error : DC.warn }) : null,
                    ),
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'flex-start', gap: 6 } },
                      h('span', { style: { flex: '0 0 auto', fontSize: 10.5, fontWeight: 700, color: DC.accent, letterSpacing: 0.4 } }, '你要做'),
                      h(
                        'span',
                        { style: { flex: 1, minWidth: 0, fontSize: 12.2, color: DC.text, fontWeight: 600 } },
                        currentSum.t ? currentSum.t : currentSum.r ? '可以直接回复：' + currentSum.r : '不用行动，知悉即可',
                      ),
                    ),
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                      currentSum.c ? h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, categoryLabel(currentSum.c)) : null,
                      currentSum.z ? h('span', { style: { fontSize: 10.5, color: DC.dimmer, flex: 1, minWidth: 0 } }, '判断依据：' + currentSum.z) : null,
                      currentSum.t && (!current.todoCreated || !(props.todoByMessage && props.todoByMessage[current.id]))
                        ? h(
                            GhostButton,
                            {
                              onClick: function (ev) {
                                ev.stopPropagation();
                                var tri = cachedTriage(current);
                                var candidate = (tri && tri.todo) || { title: currentSum.t, priority: currentSum.u || 'P2', due: '' };
                                commitTodo(current, { todo: candidate });
                              },
                            },
                            current.todoCreated ? '重新加入待办' : '转待办',
                          )
                        : null,
                      current.todoCreated && props.todoByMessage && props.todoByMessage[current.id]
                        ? h(
                            GhostButton,
                            {
                              onClick: function (ev) {
                                ev.stopPropagation();
                                props.goTodo && props.goTodo(props.todoByMessage[current.id]);
                              },
                            },
                            '查看待办 ↗',
                          )
                        : null,
                    ),
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                      h('span', { style: { fontSize: 10, color: DC.dimmer } }, '判错了？'),
                      CAT_ORDER.map(function (key) {
                        var active = currentSum.c === key;
                        return h(
                          'button',
                          {
                            key: key,
                            title: categoryLabel(key),
                            onClick: function (ev) {
                              ev.stopPropagation();
                              if (active) return;
                              api('/feishu/triage/correct', { messageId: current.id, category: key })
                                .then(function () {
                                  showToast('已记下纠正，之后同类消息会类比判断');
                                  props.reload && props.reload();
                                })
                                .catch(function () {
                                  showToast('纠正失败');
                                });
                            },
                            style: {
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 4,
                              cursor: 'pointer',
                              border: '1px solid ' + (active ? DC.accent : DC.soft),
                              background: active ? DC.accentSoft : 'transparent',
                              borderRadius: 999,
                              padding: '2px 8px',
                              fontSize: 10,
                              color: active ? DC.accent : DC.dimmer,
                            },
                          },
                          h('span', { style: { width: 6, height: 6, borderRadius: 999, background: catColor(key), flex: '0 0 auto' } }),
                          categoryLabel(key),
                        );
                      }),
                    ),
                  )
                : current
                  ? h(
                      'div',
                      {
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          fontSize: 11.5,
                          color: DC.dimmer,
                          background: DC.card,
                          border: '1px dashed ' + DC.soft,
                          borderRadius: DC.radius,
                          padding: '8px 14px',
                        },
                      },
                      h('span', { style: { flex: 1 } }, '这条还没 AI 分析'),
                      h(
                        GhostButton,
                        {
                          onClick: function () {
                            setAiOpen(true);
                            runTriage(current);
                          },
                        },
                        '分析这条',
                      ),
                    )
                  : null,
              current.quote ? h(QuoteBlock, { quote: current.quote, limit: 300 }) : null,
              h(
                'div',
                {
                  style: {
                    fontSize: 13.6,
                    lineHeight: 1.62,
                    whiteSpace: 'pre-wrap',
                    color: DC.text,
                    background: DC.card,
                    border: DC.edgeW + 'px solid ' + DC.cardEdge,
                    borderRadius: DC.radius,
                    padding: '14px 16px',
                    boxShadow: '0 8px 24px rgba(0,0,0,0.06)',
                  },
                },
                cleanPlaceholders(String(current.text || '')) || '（无正文）'
                  .split(/\n{2,}/)
                  .map(function (para, i, arr) {
                    return h('div', { key: i, style: { whiteSpace: 'pre-wrap', marginBottom: i < arr.length - 1 ? 12 : 0 } }, para);
                  }),
              ),
              (current.media && current.media.length)
                ? h(
                    'div',
                    { style: { display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-start', width: '100%', maxWidth: '100%' } },
                    current.media.map(function (m, i) {
                      var src = mediaUrlOf(current, m);
                      if (m.kind === 'image') {
                        return h(Thumb, { key: i, row: current, m: m, fluid: true, maxW: 420, maxH: 320, onOpen: function () { openLightbox(current, m); } });
                      }
                      return h(
                        'div',
                        { key: i, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px', background: DC.card, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: 10 } },
                        h('span', { style: { fontSize: 16 } }, m.kind === 'audio' ? '🎙' : m.kind === 'video' ? '🎬' : '📎'),
                        h(
                          'span',
                          { style: { flex: 1, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                          m.name || (m.kind === 'audio' ? '语音消息' : m.kind === 'video' ? '视频' : '文件'),
                        ),
                        h(GhostButton, { onClick: function () { openUrl(src + '&name=' + encodeURIComponent(m.name || 'feishu-file')); } }, '下载 ↗'),
                      );
                    }),
                  )
                : null,
              h(
                'div',
                {
                  style: {
                    background: DC.card,
                    border: DC.edgeW + 'px solid ' + DC.cardEdge,
                    borderRadius: DC.radius,
                    padding: '12px 16px',
                  },
                },
                h(SectionTitle, { title: '同会话上下文', extra: h('span', { style: { fontSize: 10, color: DC.dimmer } }, '只读预览，回复请去飞书') }),
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                  neighbors.length
                    ? neighbors.map(function (row) {
                        var mine = isMeRow(row, meId);
                        return h(
                          'div',
                          {
                            key: row.id,
                            onClick: function () { openRow(row); },
                            style: { fontSize: 12, lineHeight: 1.6, color: DC.dim, background: mine ? colorMix(DC.accent, 8) : DC.card2, border: '1px solid ' + (mine ? colorMix(DC.accent, 25) : 'transparent'), borderRadius: 8, padding: '8px 10px', cursor: 'pointer' },
                          },
                          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 } },
                            h('span', { style: { width: 6, height: 6, borderRadius: 999, background: mine ? DC.accent : DC.dimmer, flex: '0 0 auto' } }),
                            h('span', { style: { fontWeight: 600, color: mine ? DC.accent : DC.text, fontSize: 11.5 } }, mine ? '我' : (row.senderName || senderOf(row))),
                            h('span', { style: { fontSize: 10, color: DC.dimmer, marginLeft: 'auto' } }, dayGap(row.time))),
                          row.quote ? h(QuoteBlock, { quote: row.quote, limit: 120 }) : null,
                          h('div', { style: { overflowWrap: 'anywhere' } }, String(row.text || '').slice(0, 200)),
                          (row.media || []).some(function (m) { return m.kind === 'image'; })
                            ? h(
                                'div',
                                { style: { display: 'flex', gap: 8, marginTop: 6, width: '100%' } },
                                (row.media || [])
                                  .filter(function (m) { return m.kind === 'image'; })
                                  .slice(0, 3)
                                  .map(function (m, mi) {
                                    return h(Thumb, { key: mi, row: row, m: m, fluid: true, maxW: 220, maxH: 160, onOpen: function () { openLightbox(row, m); } });
                                  }),
                              )
                            : null,
                        );
                      })
                    : h('div', { style: { fontSize: 11, color: DC.dimmer } }, '这个会话暂时没有其他消息'),
                ),
              ),
              ),
            )
          : h(DarkEmptyState, { title: '选一条消息', hint: 'j / k 上下移动，Enter 打开，e 处理掉' }),
        current
          ? h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '12px 16px',
                  borderTop: '1px solid ' + DC.rowLine,
                  background: DC.card,
                },
              },
              h(GhostButton, { onClick: function () { doneAndNext(current); }, title: '已处理（e）' }, '已处理'),
              h(GhostButton, { onClick: function () { runTriage(current); }, title: '交给 AI（a）' }, '交给 AI'),
              h(GhostButton, { onClick: function () { if (current.link) openUrl(current.link); }, title: '打开飞书（o）' }, '打开飞书'),
              h(GhostButton, { onClick: function () { var link = current.link || ''; if (link) navigator.clipboard && navigator.clipboard.writeText(link); showToast('链接已复制'); } }, '复制链接'),
              h('div', { style: { flex: 1 } }),
              h('span', { style: { fontSize: 10, color: DC.dimmer } }, 'j/k 移动 · e 处理 · u 撤回 · a 交 AI · o 打开 · x 多选'),
            )
          : null,
      );

      // ------------------------------------------------------- L4 AI 面板
      var triage = current ? cachedTriage(current) : null;
      var aiBody = null;
      if (batch.status !== 'idle') {
        aiBody = h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('span', { style: { fontSize: 11.5, fontWeight: 600 } }, '批量分诊队列'),
            h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, batch.status === 'running' ? '正在逐条分析…' : batch.items.length + ' 条建议'),
            h('div', { style: { flex: 1 } }),
            h(GhostButton, { onClick: function () { setBatch({ status: 'idle', items: [], error: '' }); } }, '收起'),
          ),
          batch.error ? h('div', { style: { fontSize: 11, color: DC.error } }, batch.error) : null,
          batch.items.map(function (item) {
            var t = (item && item.triage) || {};
            return h(
              'div',
              { key: item.messageId || item.id, style: { border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: 8, padding: '6px 8px', background: DC.card } },
              h('div', { style: { fontSize: 11.5, fontWeight: 600, marginBottom: 2 } }, t.summary || item.error || '分析失败'),
              h(
                'div',
                { style: { fontSize: 10.5, color: DC.dimmer, display: 'flex', gap: 6, alignItems: 'center' } },
                h('span', { style: { color: catColor(t.category) } }, t.categoryLabel || ''),
                h('span', null, t.urgency || ''),
                t.todo ? h('span', { style: { color: DC.accent } }, '· 待办：' + t.todo.title) : null,
              ),
              item.queuedAction
                ? h('div', { style: { fontSize: 10.5, color: DC.ok, marginTop: 4 } }, item.queuedAction === 'skip' ? '已跳过' : '已执行')
                : h(
                    'div',
                    { style: { display: 'flex', gap: 4, marginTop: 6 } },
                    h(GhostButton, { onClick: function () { confirmQueue(item, 'accept'); } }, '同意并处理'),
                    t.todo ? h(GhostButton, { onClick: function () { confirmQueue(item, 'todo'); } }, '加入待办') : null,
                    h(GhostButton, { onClick: function () { confirmQueue(item, 'skip'); } }, '跳过'),
                  ),
            );
          }),
        );
      } else if (!current) {
        aiBody = h(DarkEmptyState, { title: 'AI 助手', hint: '选中一条消息，我给它摘要、定级、起回复草稿' });
      } else if (ai.status === 'running' && ai.messageId === current.id) {
        aiBody = h(
          'div',
          { style: { fontSize: 11.5, color: DC.dimmer, display: 'flex', alignItems: 'center', gap: 6 } },
          h('span', { style: { width: 8, height: 8, borderRadius: 999, background: DC.accent } }),
          '正在分析这条消息…（约 20-40 秒）',
        );
      } else if (ai.status === 'error' && ai.messageId === current.id) {
        aiBody = h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('div', { style: { fontSize: 11.5, color: DC.error } }, ai.error),
          h(GhostButton, { onClick: function () { runTriage(current, true); } }, '重试'),
        );
      } else if (triage) {
        aiBody = h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('span', { style: { fontSize: 10, color: DC.dimmer, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: 4, padding: '0 4px' } }, 'AI 生成'),
            h('span', { style: { fontSize: 10.5, color: catColor(triage.category) } }, triage.categoryLabel),
            h('span', { style: { fontSize: 10.5, color: urgColor(triage.urgency) || DC.dimmer } }, triage.urgency),
            h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, triage.ruledBy === 'rule' ? '· 命中规则' : ''),
          ),
          h('div', { style: { fontSize: 13, fontWeight: 600, lineHeight: 1.45 } }, triage.summary || '（无摘要）'),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'flex-start', gap: 6, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: 8, padding: 8, background: DC.card } },
            h('span', { style: { flex: '0 0 auto', fontSize: 10.5, fontWeight: 700, color: DC.accent, letterSpacing: 0.4 } }, '你要做'),
            h(
              'span',
              { style: { flex: 1, minWidth: 0, fontSize: 12, fontWeight: 600, lineHeight: 1.5 } },
              (currentSum && currentSum.t) ||
                (triage.todo ? String(triage.todo.title || '') : '') ||
                (triage.reply ? '可以直接回复：' + triage.reply : '不用行动，知悉即可'),
            ),
          ),
          triage.reason ? h('div', { style: { fontSize: 11, color: DC.dimmer } }, '判断依据：' + triage.reason) : null,
          triage.reply
            ? h(
                'div',
                { style: { border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: 8, padding: 8, background: DC.card } },
                h('div', { style: { fontSize: 10.5, color: DC.dimmer, marginBottom: 4 } }, '建议回复'),
                h('div', { style: { fontSize: 12, lineHeight: 1.55, whiteSpace: 'pre-wrap' } }, triage.reply),
                h(
                  'div',
                  { style: { display: 'flex', gap: 4, marginTop: 6 } },
                  h(GhostButton, { onClick: function () { navigator.clipboard && navigator.clipboard.writeText(triage.reply); showToast('回复已复制'); } }, '复制'),
                  h(GhostButton, { onClick: function () { api('/feishu/draft/create', { messageId: current.id, text: triage.reply, preset: preset }).then(function (result) { if (result && result.ok) { setDraftCount(function (n) { return n + 1; }); showToast('已存入草稿箱'); } else { showToast((result && result.error) || '存草稿失败'); } }).catch(function (error) { showToast(String(error && error.message ? error.message : error)); }); } }, '存草稿'),
                  h(GhostButton, { onClick: function () { var link = current.link || ''; if (link) openUrl(link); } }, '去飞书发'),
                ),
              )
            : null,
          triage.todo
            ? h(
                'div',
                { style: { border: '1px solid ' + colorMix(DC.accent, 27), borderRadius: 8, padding: 8, background: DC.accentSoft } },
                h('div', { style: { fontSize: 10.5, color: DC.dimmer, marginBottom: 4 } }, '建议待办'),
                h('div', { style: { fontSize: 12, fontWeight: 600 } }, triage.todo.title),
                h(
                  'div',
                  { style: { fontSize: 10.5, color: DC.dimmer, display: 'flex', gap: 8, marginTop: 2 } },
                  h('span', null, triage.todo.priority),
                  triage.todo.due ? h('span', null, '截止 ' + triage.todo.due) : null,
                  triage.todo.type ? h('span', null, triage.todo.type) : null,
                ),
                current.todoCreated
                  ? h('div', { style: { fontSize: 10.5, color: DC.ok, marginTop: 6 } }, '已加入待办')
                  : h(
                      'div',
                      { style: { display: 'flex', gap: 4, marginTop: 6 } },
                      h(GhostButton, { onClick: function () { commitTodo(current, triage); } }, '加入待办'),
                      h(GhostButton, {
                        onClick: function () {
                          if (ignoreArm !== current.id) {
                            setIgnoreArm(current.id);
                            setTimeout(function () {
                              setIgnoreArm(function (prev) {
                                return prev === current.id ? '' : prev;
                              });
                            }, 3000);
                            return;
                          }
                          setIgnoreArm('');
                          api('/rules/add', { kind: 'todo-ignore', match: triage.summary }).then(function () {
                            showToast('已记下：同类消息不再建待办');
                          });
                        },
                      }, ignoreArm === current.id ? '再点一次确认' : '以后忽略同类'),
                    ),
              )
            : null,
          h(
            'div',
            { style: { display: 'flex', gap: 4, flexWrap: 'wrap' } },
            h(GhostButton, { onClick: function () { runTriage(current, true); } }, '重新分析'),
            h(
              GhostButton,
              {
                title: '把当前分类存成关键词规则，之后含这段文字的消息直接按此分类',
                onClick: function () {
                  var cat = (currentSum && currentSum.c) || triage.category || 'other';
                  var snippet = String(current.text || '').slice(0, 20);
                  if (!snippet) {
                    showToast('这条消息没有可提取的关键词');
                    return;
                  }
                  api('/rules/add', { kind: 'category', match: snippet, value: cat }).then(function () {
                    showToast('已存为分类规则：「' + snippet + '」→ ' + categoryLabel(cat));
                  });
                },
              },
              '存为关键词规则',
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 10, color: DC.dimmer } }, '判错了？'),
            CAT_ORDER.map(function (key) {
              var active = ((currentSum && currentSum.c) || triage.category) === key;
              return h(
                'button',
                {
                  key: key,
                  title: categoryLabel(key),
                  onClick: function () {
                    if (active) return;
                    api('/feishu/triage/correct', { messageId: current.id, category: key }).then(function () {
                      showToast('已记下纠正，之后同类消息会类比判断');
                      props.reload && props.reload();
                    });
                  },
                  style: {
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    cursor: 'pointer',
                    border: '1px solid ' + (active ? DC.accent : DC.soft),
                    background: active ? DC.accentSoft : 'transparent',
                    borderRadius: 999,
                    padding: '2px 8px',
                    fontSize: 10,
                    color: active ? DC.accent : DC.dimmer,
                  },
                },
                h('span', { style: { width: 6, height: 6, borderRadius: 999, background: catColor(key), flex: '0 0 auto' } }),
                categoryLabel(key),
              );
            }),
          ),
        );
      } else {
        aiBody = h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          h('div', { style: { fontSize: 11.5, color: DC.dimmer } }, '还没分析这条消息。AI 会给摘要、定级、回复草稿，并判断有没有要你做的事。'),
          h(GhostButton, { onClick: function () { runTriage(current); } }, '分析这条（a）'),
          h('div', { style: { fontSize: 10, color: DC.dimmer } }, '当前预设：' + preset),
        );
      }

      // AI 助手常驻：宽屏右侧固定栏；窄屏改底部抽屉（aiMobileOpen 控制），不挤占阅读区
      var aiPanel = h(
        'div',
        { style: msgNarrow
            ? { position: 'absolute', left: 0, right: 0, bottom: 0, height: '56%', display: aiMobileOpen ? 'flex' : 'none', flexDirection: 'column', minHeight: 0, borderTop: '1px solid ' + DC.border, background: DC.card, zIndex: 9, boxShadow: '0 -8px 24px rgba(0,0,0,0.25)' }
            : { flex: '0 0 auto', width: 'min(340px, 36%)', minWidth: 260, display: 'flex', flexDirection: 'column', minHeight: 0, borderLeft: '1px solid ' + DC.soft, background: DC.card } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '10px 12px', borderBottom: '1px solid ' + DC.rowLine, flex: '0 0 auto' } },
          h(Avatar, { name: 'AI', color: DC.accent, size: 24 }),
          h('span', { style: { fontSize: 12, fontWeight: 650 } }, 'AI 助手'),
          autoShown && autoShown.running ? h('span', { style: { fontSize: 10, color: DC.accent } }, '分析中') : null,
          h('div', { style: { flex: 1 } }),
          h(GhostButton, { onClick: startBatch, title: '批量 AI 分诊' }, '批量'),
          msgNarrow ? h(GhostButton, { onClick: function () { setAiMobileOpen(false); }, title: '收起 AI 助手' }, '收起') : null,
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 4, padding: '8px 12px 0', flex: '0 0 auto' } },
          [['analysis', '分析'], ['drafts', '草稿' + (draftCount ? ' ' + draftCount : '')]].map(function (tab) {
            var active = aiTab === tab[0];
            return h('button', {
              key: tab[0],
              onClick: function () { setAiTab(tab[0]); },
              style: { fontSize: 11.5, padding: '4px 12px', borderRadius: 999, cursor: 'pointer', fontFamily: 'inherit', border: '1px solid ' + (active ? colorMix(DC.accent, 40) : DC.soft), background: active ? DC.accentSoft : 'transparent', color: active ? DC.accent : DC.dim },
            }, tab[1]);
          }),
        ),
        aiTab === 'drafts'
          ? h('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '10px 12px' } },
              h(FeishuDrafts, { presets: presets, notify: notify, onCount: setDraftCount, embedded: true }))
          : h('div', { style: { flex: 1, overflowY: 'auto', padding: '10px 12px', minHeight: 0 } }, aiBody),
      );

      var aiStrip = null;

      // 后台刷新失败（已有数据）也别闷着：顶部一条可重试的提示
      var staleError = state.status === 'ready' && state.error && state.data
        ? h(
            'div',
            {
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                marginTop: 6,
                padding: '5px 10px',
                borderRadius: 8,
                fontSize: 11,
                color: DC.error,
                background: colorMix(DC.error, 8),
                border: '1px solid ' + colorMix(DC.error, 24),
              },
            },
            h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, '刷新失败：' + state.error + '（显示的是上次数据）'),
            h(GhostButton, { onClick: function () { load(false); }, title: '重新读一次' }, '重试'),
          )
        : null;

      return h(
        'div',
        {
          tabIndex: 0,
          onKeyDown: onKey,
          style: { display: 'flex', flexDirection: 'column', height: '100%', flex: 1, minHeight: 0, outline: 'none' },
        },
        errorBanner,
        staleError,
        h(
          'div',
          {
            style: {
              flex: 1,
              display: 'flex',
              minHeight: 0,
              marginTop: 8,
              border: DC.edgeW + 'px solid ' + DC.cardEdge,
              borderRadius: 14,
              overflow: 'hidden',
              background: DC.page,
              boxShadow: '0 12px 34px rgba(0,0,0,0.06)',
            },
          },
          h(
            'div',
            { style: { flex: '1 1 auto', display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0 } },
            focusCard,
            h(
              'div',
              { ref: msgWrapRef, style: { position: 'relative', flex: 1, display: 'flex', minHeight: 0, minWidth: 0, overflow: 'hidden' } },
              list,
              h(
                'div',
                { style: { position: 'relative', flex: '1 1 auto', display: 'flex', minWidth: 0, minHeight: 0 } },
                reader,
              ),
              msgNarrow && !aiMobileOpen
                ? h('button', {
                    onClick: function () { setAiMobileOpen(true); },
                    title: '展开 AI 助手',
                    style: { position: 'absolute', right: 12, bottom: 12, zIndex: 8, border: '1px solid ' + DC.border, background: DC.card, color: DC.accent, borderRadius: 999, padding: '6px 14px', cursor: 'pointer', fontSize: 12, boxShadow: '0 4px 14px rgba(0,0,0,0.25)' },
                  }, 'AI 助手')
                : null,
              aiPanel,
            ),
          ),
        ),
        toast
          ? h(
              'div',
              {
                style: {
                  position: 'fixed',
                  right: 24,
                  bottom: 22,
                  zIndex: 60,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  fontSize: 11.5,
                  color: DC.text,
                  background: DC.card2,
                  border: '1px solid ' + DC.border,
                  borderRadius: 8,
                  padding: '7px 12px',
                  boxShadow: '0 6px 20px rgba(0,0,0,0.28)',
                },
              },
              toast.text,
              toast.undo
                ? h(
                    'button',
                    {
                      onClick: function () {
                        toast.undo();
                        setToast(null);
                      },
                      style: { fontSize: 11, color: DC.accent, background: 'transparent', border: 'none', cursor: 'pointer' },
                    },
                    '撤销',
                  )
                : null,
            )
          : null,
        lightbox
          ? h(Lightbox, {
              items: lightbox.items,
              index: lightbox.index,
              onIndex: function (next) {
                setLightbox(function (prev) {
                  return prev ? Object.assign({}, prev, { index: next }) : prev;
                });
              },
              onClose: function () { setLightbox(null); },
            })
          : null,
      );
    }

    /**
     * 草稿面板：AI 跑完的结果到这里，人可以先改再发。
     * 发送 = 以机器人身份把内容作为话题回复发回原会话。
     */
    function FeishuDrafts(props) {
      var [state, setState] = useState({ status: 'loading', drafts: [], error: '' });
      var [edits, setEdits] = useState({});
      var [busy, setBusy] = useState('');
      // 发送身份：auto 先用户后机器人；user / bot 显式指定，失败不偷偷换身份
      var [sendAs, setSendAs] = useState('auto');
      var alive = useRef(true);

      var load = function () {
        return api('/feishu/drafts')
          .then(function (payload) {
            if (!alive.current) return;
            var drafts = (payload && payload.drafts) || [];
            setState({ status: 'ready', drafts: drafts, error: '' });
            if (props.onCount) {
              props.onCount(
                drafts.filter(function (row) {
                  return row.status === 'pending' || row.status === 'running' || row.liveStatus === 'running';
                }).length,
              );
            }
          })
          .catch(function (error) {
            if (!alive.current) return;
            setState({ status: 'error', drafts: [], error: String(error && error.message ? error.message : error) });
          });
      };

      var running = state.drafts.some(function (row) {
        return row.status === 'running' || row.liveStatus === 'running';
      });

      useEffect(
        function () {
          alive.current = true;
          load();
          var timer = setInterval(load, running ? 4000 : 30000);
          return function () {
            alive.current = false;
            clearInterval(timer);
          };
        },
        [running],
      );

      var textOf = function (draft) {
        if (Object.prototype.hasOwnProperty.call(edits, draft.id)) return edits[draft.id];
        if (draft.text) return draft.text;
        return draft.liveText || '';
      };

      var send = function (draft) {
        setBusy(draft.id);
        return api('/feishu/draft/send', { id: draft.id, text: textOf(draft), as: sendAs })
          .then(function (result) {
            setBusy('');
            if (!result || !result.ok) {
              props.notify((result && result.error) || '发送失败');
              return;
            }
            props.notify('已发到 ' + (draft.chatName || '原会话') + (result.draft && result.draft.sentAsUser === false ? '（机器人身份）' : '（你的身份）'));
            load();
          })
          .catch(function (error) {
            setBusy('');
            props.notify(String(error && error.message ? error.message : error));
          });
      };

      var discard = function (draft) {
        setBusy(draft.id);
        return api('/feishu/draft/discard', { id: draft.id })
          .then(function () {
            setBusy('');
            load();
          })
          .catch(function (error) {
            setBusy('');
            props.notify(String(error && error.message ? error.message : error));
          });
      };

      var save = function (draft) {
        setBusy(draft.id);
        return api('/feishu/draft/save', { id: draft.id, text: textOf(draft) })
          .then(function () {
            setBusy('');
            props.notify('草稿已保存');
          })
          .catch(function (error) {
            setBusy('');
            props.notify(String(error && error.message ? error.message : error));
          });
      };

      if (state.status === 'error') {
        return h(LoadErrorState, { title: '草稿读不出来', message: state.error, onRetry: load });
      }
      if (state.status === 'loading') {
        return h(LoadingBlock, { label: '正在读草稿箱…', rows: 3 });
      }
      var rows = state.drafts.filter(function (row) {
        return row.status !== 'discarded';
      });

      if (!rows.length) {
        return h(DarkEmptyState, {
          title: '还没有草稿',
          hint: '去「收集箱」挑一条消息，点「交给 AI 处理」，选好预设；处理完结果会出现在这里，你改完再点发送。',
        });
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 9 } },
        rows.slice(0, 60).map(function (draft) {
          var isRunning = draft.status === 'running' || draft.liveStatus === 'running';
          var failed = draft.status === 'error' || draft.liveStatus === 'error';
          var sent = draft.status === 'sent';
          var tagColor = draft.category === 'bug' ? DC.error : draft.category === 'ask' ? DC.accent : DC.dimmer;
          var value = textOf(draft);
          return h(
            'div',
            {
              key: draft.id,
              style: {
                display: 'flex',
                flexDirection: 'column',
                border: '1px solid ' + (sent ? DC.soft : DC.border),
                borderRadius: 11,
                background: DC.card,
                opacity: sent || failed ? 0.7 : 1,
                overflow: 'hidden',
              },
            },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', fontSize: 11, padding: '8px 11px 0', color: DC.dim } },
              h(
                'span',
                {
                  style: {
                    fontSize: 10.5,
                    color: tagColor,
                    border: DC.edgeW + 'px solid ' + DC.cardEdge,
                    borderRadius: 999,
                    padding: '1px 8px',
                  },
                },
                categoryLabel(draft.category),
              ),
              h(
                'span',
                { style: { fontWeight: 600, color: DC.text } },
                (draft.number ? '#' + draft.number + ' ' : '') + (draft.title || '草稿').slice(0, 70),
              ),
              h('span', { style: { flex: '1 1 auto' } }),
              h('span', { style: { color: DC.dimmer } }, draft.chatName || ''),
              sent ? h('span', { style: { color: DC.ok } }, '已发送') : null,
              isRunning ? h('span', { style: { color: DC.accent } }, 'AI 处理中…') : null,
              failed ? h('span', { style: { color: DC.error } }, '失败') : null,
              h('span', { style: { color: DC.dimmer } }, clockOf(draft.createdAt)),
            ),
            failed
              ? h('div', { style: { padding: '5px 11px 0', fontSize: 11.5, color: DC.error, lineHeight: 1.7 } }, draft.error || '处理失败')
              : null,
            draft.question
              ? h(
                  'div',
                  {
                    style: {
                      margin: '6px 11px 0',
                      padding: '6px 9px',
                      borderLeft: '2px solid ' + DC.soft,
                      fontSize: 11.5,
                      color: DC.dimmer,
                      lineHeight: 1.7,
                      whiteSpace: 'pre-wrap',
                      maxHeight: 92,
                      overflow: 'auto',
                    },
                  },
                  draft.question,
                )
              : null,
            isRunning
              ? h(
                  'div',
                  { style: { padding: '7px 11px 9px', fontSize: 11.5, color: DC.dim, lineHeight: 1.75, whiteSpace: 'pre-wrap' } },
                  value || '正在等 AI 出结果…',
                )
              : h('textarea', {
                  value: value,
                  placeholder: sent ? '' : 'AI 的答复会出现在这里，可以直接改',
                  readOnly: sent,
                  rows: Math.min(12, Math.max(4, Math.ceil((value || '').length / 90))),
                  onChange: function (event) {
                    var next = event.target.value;
                    setEdits(function (prev) {
                      var patch = Object.assign({}, prev);
                      patch[draft.id] = next;
                      return patch;
                    });
                  },
                  style: {
                    margin: '7px 11px 0',
                    border: DC.edgeW + 'px solid ' + DC.cardEdge,
                    borderRadius: 8,
                    background: DC.card2,
                    color: DC.text,
                    fontFamily: 'inherit',
                    fontSize: 12,
                    lineHeight: 1.75,
                    padding: '8px 10px',
                    resize: 'vertical',
                    whiteSpace: 'pre-wrap',
                  },
                }),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '8px 11px', flexWrap: 'wrap' } },
              draft.link
                ? h(
                    'button',
                    {
                      onClick: function () {
                        openUrl(draft.link);
                      },
                      style: {
                        border: 'none',
                        background: 'transparent',
                        color: DC.accent,
                        cursor: 'pointer',
                        fontSize: 11.5,
                        padding: '2px 4px',
                        borderRadius: 6,
                      },
                    },
                    '打开原消息 ↗',
                  )
                : null,
              h('span', { style: { flex: '1 1 auto' } }),
              sent
                ? null
                : h('select', {
                    value: sendAs,
                    onChange: function (event) { setSendAs(event.target.value); },
                    title: '用哪个身份发送：自动＝先我的身份，失败再机器人；也可以显式指定',
                    style: { fontSize: 11, background: DC.card2, color: DC.dim, border: '1px solid ' + DC.border, borderRadius: 6, padding: '3px 6px', cursor: 'pointer', fontFamily: 'inherit' },
                  },
                    h('option', { value: 'auto' }, '身份：自动'),
                    h('option', { value: 'user' }, '身份：我'),
                    h('option', { value: 'bot' }, '身份：机器人')),
              sent
                ? null
                : h(
                    GhostButton,
                    {
                      disabled: busy === draft.id,
                      onClick: function () {
                        return discard(draft);
                      },
                    },
                    '忽略',
                  ),
              sent
                ? null
                : h(
                    GhostButton,
                    {
                      disabled: busy === draft.id || isRunning || !value.trim(),
                      onClick: function () {
                        return save(draft);
                      },
                    },
                    '保存草稿',
                  ),
              sent
                ? null
                : h(
                    GhostButton,
                    {
                      active: true,
                      disabled: busy === draft.id || isRunning || !value.trim(),
                      onClick: function () {
                        return send(draft);
                      },
                      title: '以你的身份发回原会话（未登录飞书则用机器人身份）',
                    },
                    busy === draft.id ? '发送中…' : '发送到飞书',
                  ),
            ),
          );
        }),
      );
    }
    /**
     * 用谁的飞书身份读消息：
     * - 机器人身份：只能看见机器人进的群 + 和机器人的私聊；
     * - 我的身份：机器人这个 app 以你本人授权一次，就能列你全部会话、读全部群与私聊。
     */
    function FeishuIdentity(props) {
      var data = props.data || {};
      var config = data.config || {};
      var user = data.user || {};
      var [link, setLink] = useState('');
      var [code, setCode] = useState('');
      var [busy, setBusy] = useState('');
      var [note, setNote] = useState('');
      var alive = useRef(true);

      useEffect(
        function () {
          alive.current = true;
          if (user.pending && user.pending.url && !link) {
            setLink(user.pending.url);
            setCode(user.pending.userCode || '');
          }
          return function () {
            alive.current = false;
          };
        },
        [],
      );

      var quietPoll = function () {
        return api('/feishu/login/poll', {})
          .then(function (result) {
            if (!alive.current) return;
            if (result && result.ok) {
              setLink('');
              setCode('');
              setBusy('');
              setNote('已登录：' + ((result.me && result.me.name) || '') + '（采集已切到你的身份）');
              if (props.onLogin) props.onLogin();
              return;
            }
            if (result && !result.pending && result.error) {
              setLink('');
              setCode('');
              setBusy('');
              setNote(result.error);
            }
          })
          .catch(function () {});
      };

      // 有未完成的授权就每 5 秒自己查一次：授权一完成立即切换，不用再点按钮
      useEffect(
        function () {
          if (!link) return undefined;
          var timer = setInterval(function () {
            quietPoll();
          }, 5000);
          return function () {
            clearInterval(timer);
          };
        },
        [link],
      );

      var start = function () {
        setBusy('start');
        setNote('');
        return api('/feishu/login/start', {})
          .then(function (result) {
            if (!alive.current) return;
            setBusy('');
            if (!result || !result.ok) {
              setNote((result && result.error) || '发起登录失败');
              return;
            }
            setLink(result.url || '');
            setCode(result.userCode || '');
            setNote('在浏览器打开链接、手机确认授权，然后回来点「我已完成授权」');
          })
          .catch(function (error) {
            setBusy('');
            setNote(String(error && error.message ? error.message : error));
          });
      };

      var poll = function () {
        setBusy('poll');
        return api('/feishu/login/poll', {})
          .then(function (result) {
            if (!alive.current) return;
            setBusy('');
            if (result && result.ok) {
              setLink('');
              setCode('');
              setNote('已登录：' + ((result.me && result.me.name) || '') + '（采集已切到你的身份）');
              if (props.onLogin) props.onLogin();
              return;
            }
            if (result && result.pending) {
              setNote('还在等授权，确认完再点一次');
              return;
            }
            setNote((result && result.error) || '登录失败');
          })
          .catch(function (error) {
            setBusy('');
            setNote(String(error && error.message ? error.message : error));
          });
      };

      var logout = function () {
        setBusy('logout');
        return api('/feishu/logout', {})
          .then(function () {
            if (!alive.current) return;
            setBusy('');
            setLink('');
            setCode('');
            setNote('已退出，改用机器人身份');
            if (props.onLogin) props.onLogin();
          })
          .catch(function (error) {
            setBusy('');
            setNote(String(error && error.message ? error.message : error));
          });
      };

      var pick = function (scope) {
        if (config.scope === scope) return;
        return props.saveConfig({ scope: scope });
      };

      var tab = function (scope, label, hint) {
        var active = (config.scope || 'bot') === scope;
        return h(
          'button',
          {
            key: scope,
            title: hint,
            onClick: function () {
              return pick(scope);
            },
            style: {
              border: '1px solid ' + (active ? DC.soft : 'transparent'),
              background: active ? DC.accentSoft : 'transparent',
              color: active ? DC.accent : DC.dimmer,
              borderRadius: 999,
              fontFamily: 'inherit',
              fontSize: 11.5,
              padding: '3px 11px',
              cursor: 'pointer',
            },
          },
          label,
        );
      };

      return h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 9,
            flexWrap: 'wrap',
            border: DC.edgeW + 'px solid ' + DC.cardEdge,
            borderRadius: 10,
            background: DC.card,
            padding: rowPadY() + 'px 11px',
            fontSize: 11.5,
            color: DC.dim,
          },
        },
        h('span', null, '读谁的会话'),
        tab('bot', '机器人身份', '只能看见机器人进的群、以及别人私聊机器人'),
        tab('user', '我的身份', '以你本人授权一次，可读你全部会话与群；需要你在飞书里确认'),
        user.logged
          ? h(
              'span',
              { style: { display: 'flex', alignItems: 'center', gap: 6, color: DC.ok } },
              '已登录 ' + (user.name || user.openId || ''),
              h(
                GhostButton,
                {
                  disabled: busy === 'logout',
                  onClick: function () {
                    return logout();
                  },
                },
                '退出',
              ),
            )
          : (config.scope || 'bot') === 'user'
            ? h(
                GhostButton,
                {
                  active: true,
                  disabled: busy === 'start',
                  onClick: function () {
                    return start();
                  },
                },
                busy === 'start' ? '正在要链接…' : '用我的飞书身份登录',
              )
            : null,
        link
          ? h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', flex: '1 1 100%' } },
              h(
                'button',
                {
                  onClick: function () {
                    openUrl(link);
                  },
                  style: {
                    border: DC.edgeW + 'px solid ' + DC.cardEdge,
                    background: DC.accentSoft,
                    color: DC.accent,
                    borderRadius: 8,
                    padding: '3px 10px',
                    fontSize: 11,
                    fontFamily: 'inherit',
                    cursor: 'pointer',
                    maxWidth: 420,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  },
                  title: link,
                },
                '打开授权页面',
              ),
              h('span', { style: { color: DC.dimmer } }, '或手动打开：' + link.slice(0, 72) + '…'),
              code ? h('span', { style: { color: DC.dimmer } }, '短码 ' + code) : null,
              h(
                GhostButton,
                {
                  active: true,
                  disabled: busy === 'poll',
                  onClick: function () {
                    return poll();
                  },
                },
                busy === 'poll' ? '检查中…' : '我已完成授权',
              ),
            )
          : null,
        note ? h('div', { style: { flex: '1 1 100%', fontSize: 11, color: DC.dimmer, lineHeight: 1.7 } }, note) : null,
      );
    }

    function ListRow(props) {
      return h(
        'button',
        {
          onClick: props.onClick,
          title: props.title,
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            width: '100%',
            textAlign: 'left',
            background: 'transparent',
            border: 'none',
            borderRadius: 7,
            padding: '5px 6px',
            cursor: 'pointer',
            color: DC.text,
            opacity: props.dim ? 0.55 : 1,
          },
          onMouseEnter: function (event) {
            event.currentTarget.style.background = DC.hover;
          },
          onMouseLeave: function (event) {
            event.currentTarget.style.background = 'transparent';
          },
        },
        h(
          'span',
          { style: { width: 4, height: 4, borderRadius: 999, background: DC.edge, flex: '0 0 auto' } },
        ),
        h(
          'span',
          {
            style: {
              fontSize: 12,
              flex: '1 1 auto',
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
          },
          props.title,
        ),
        props.hint
          ? h(
              'span',
              {
                style: {
                  fontSize: 10,
                  color: DC.dimmer,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  flex: '0 1 auto',
                  marginLeft: 'auto',
                  minWidth: 0,
                  maxWidth: '46%',
                },
              },
              props.hint,
            )
          : null,
        props.right
          ? h('span', { style: { fontSize: 10.5, color: DC.dimmer, whiteSpace: 'nowrap', flex: '0 0 auto' } }, props.right)
          : null,
      );
    }

    /** 卡片底部那种「＋ 写点什么，回车保存」的一行输入。 */
    function QuickAdd(props) {
      var [value, setValue] = useState('');
      var submit = function () {
        var text = value.trim();
        if (!text) return;
        props.onSubmit(text);
        setValue('');
      };
      return h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            border: '1px dashed ' + DC.soft,
            borderRadius: 8,
            padding: '4px 8px',
            background: DC.card2,
          },
        },
        h('span', { style: { fontSize: 13, color: DC.dimmer, lineHeight: 1 } }, '+'),
        h('input', {
          value: value,
          placeholder: props.placeholder || '写点什么，回车保存',
          onChange: function (event) {
            setValue(event.target.value);
          },
          onKeyDown: function (event) {
            if (event.key === 'Enter') submit();
          },
          style: {
            flex: '1 1 auto',
            minWidth: 0,
            border: 'none',
            outline: 'none',
            background: 'transparent',
            fontSize: 12,
            color: DC.text,
            padding: '3px 0',
          },
        }),
      );
    }

    function dateText() {
      var now = new Date();
      var week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][now.getDay()];
      return now.getMonth() + 1 + ' 月 ' + now.getDate() + ' 日 ' + week;
    }

    // -------------------------------------------------------------- 我的待办
    //
    // 待办是飞书分诊的下游：AI 提取的候选取用户确认后才落到这里，
    // 每条都带出处，可一键回到原消息。

    // 视图和侧栏角标同一口径：默认「待处理」= 未完成待办，和第一列角标、Dashboard 模块卡一致
    var TODO_VIEWS = [
      ['todo', '待处理'],
      ['today', '今天'],
      ['overdue', '逾期'],
      ['week', '本周'],
      ['all', '全部'],
      ['done', '已完成'],
    ];

    function dueLabel(due) {
      if (!due) return { text: '无期限', color: DC.dimmer };
      var today = new Date().toISOString().slice(0, 10);
      if (due < today) return { text: '逾期 ' + due, color: DC.error };
      if (due === today) return { text: '今天到期', color: DC.warn };
      return { text: due, color: DC.dimmer };
    }

    // ------------------------------------------------------ 飞书处理闭环（UI 侧）

    // 活跃态：有待办卡上要显示胶囊/按钮的状态；sent/dismissed 是终态，只留「再发起」入口。
    // 状态机在 lib/action-loop.js：notified → opening → running → review → sent | dismissed
    // （旧的 reviewing/clarifying/failed 已废弃，渲染一律走 loopMeta 的兜底分支）
    var LOOP_ACTIVE_STATES = ['notified', 'opening', 'running', 'review'];
    var LOOP_STATE_META = {
      notified: ['待处理', DC.dim],
      opening: ['正在准备会话', DC.accent],
      running: ['处理中', DC.accent],
      review: ['待确认', DC.warn],
      sent: ['已完成', DC.ok],
      dismissed: ['已忽略', DC.dimmer],
    };

    function loopMeta(state, action) {
      var row = state === 'running' && action && !action.startedAt ? ['会话已就绪', DC.accent] : (LOOP_STATE_META[state] || [state || '未知', DC.dimmer]);
      return { label: row[0], color: row[1], active: LOOP_ACTIVE_STATES.indexOf(state) >= 0 };
    }

    /** 闭环状态：进面板读一次，之后 12 秒静默刷新（宿主处理中是异步推进的）。
     *  传了 sharedLoop（顶层共享 /loop/state 快照）就直接订阅它、不再自轮询，按模块 id 过滤；
     *  没传才回落自取，保证单独渲染也能用。 */
    function useLoopState(moduleId, sharedLoop) {
      var [loop, setLoop] = useState({ actions: [], notifyChat: '', ready: false, error: '' });
      var alive = useRef(true);
      var load = useCallback(
        function () {
          var suffix = moduleId ? '?module=' + encodeURIComponent(moduleId) : '';
          return api('/loop/state' + suffix)
            .then(function (payload) {
              if (!alive.current || !payload || payload.ok === false) return;
              setLoop({
                actions: Array.isArray(payload.actions) ? payload.actions : [],
                notifyChat: payload.notifyChat || '',
                ready: true,
                error: '',
              });
            })
            .catch(function (error) {
              if (!alive.current) return;
              setLoop(function (prev) {
                return Object.assign({}, prev, { error: String(error && error.message ? error.message : error) });
              });
            });
        },
        [moduleId],
      );
      useEffect(
        function () {
          if (sharedLoop) {
            alive.current = false;
            return function () {};
          }
          alive.current = true;
          load();
          var timer = setInterval(load, 12000);
          return function () {
            alive.current = false;
            clearInterval(timer);
          };
        },
        [sharedLoop, load],
      );
      if (sharedLoop) {
        var sharedActions = Array.isArray(sharedLoop.actions) ? sharedLoop.actions : [];
        // 和宿主 loopStore.list(moduleId) 同口径：按 action.module 精确过滤
        if (moduleId) {
          sharedActions = sharedActions.filter(function (action) {
            return String((action && action.module) || '') === moduleId;
          });
        }
        return {
          loop: {
            actions: sharedActions,
            notifyChat: sharedLoop.notifyChat || '',
            ready: !!sharedLoop.ready,
            error: sharedLoop.error || '',
          },
          // 共享数据由顶层 reloadShared 刷新，这里只留个空实现兜住旧调用
          reloadLoop: function () {},
        };
      }
      return { loop: loop, reloadLoop: load };
    }

    // ------------------------------------------- 闭环待开请求（客户端开新会话 + 预填）
    //
    // 宿主把「去完成」/「发起处理」落成 opening 态的 pendingOpen（GET /loop/pending），客户端在这里串行消费：
    //   sessions.create({cwd}) → remote.agentPresets.select(sessionId, preset) → uiWorkspace.openSession(sessionId)
    //   → 等 binding / composer 输入口就绪 → conversation.input.for(binding.ctx).setDraft(prompt)+focus()
    //   → POST /loop/track {actionId, sessionId}（opening → running）
    // 只预填不自动发送：用户确认后自己点发送（这是「用户确认场景」，别替用户提交）。

    var PENDING_POLL_MS = 2000; // 面板打开时取 /loop/pending 的间隔
    var PENDING_WAIT_MS = 8000; // 等 binding + 输入口就绪的总超时
    var PENDING_WAIT_STEP = 250; // 就绪轮询步长
    var PENDING_IDLE_TIMEOUT_MS = 60000; // 等「工作台可见 + 设置弹窗关闭」的总超时，超时就放弃这条
    var PENDING_IDLE_STEP_MS = 250; // 等 UI 空闲的轮询步长
    // actionId → { phase: 'opening' | 'done' | 'failed', sessionId, error, attempts, at }
    // 放模块级而不是组件里：面板被 openSession 关掉再打开时，同一条待开请求不能再建一次会话。
    var pendingRecords = Object.create(null);
    // 串行闸口：同时来多条待开请求也不并发建会话（每条会各自切一次主视图）
    var pendingChain = Promise.resolve();

    /** 记一条待开请求的处理进度；顺带把老记录裁掉，常开面板不会无限攒。 */
    function recordPending(actionId, patch) {
      var prev = pendingRecords[actionId] || { phase: 'opening', sessionId: '', error: '', attempts: 0, at: 0 };
      var next = Object.assign({}, prev, patch || {}, { at: Date.now() });
      pendingRecords[actionId] = next;
      var keys = Object.keys(pendingRecords);
      if (keys.length > 100) {
        keys
          .sort(function (a, b) {
            return (pendingRecords[a].at || 0) - (pendingRecords[b].at || 0);
          })
          .slice(0, keys.length - 100)
          .forEach(function (key) {
            delete pendingRecords[key];
          });
      }
      return next;
    }

    /** 这条 actionId 还要不要再排一次：已排队/已成功/已建过会话（哪怕后来失败）都不再重来，
     *  只有「会话都没建出来」的失败允许有限重试（否则宿主 opening 态会一直挂着没人消费）。 */
    function pendingSkip(actionId) {
      var record = pendingRecords[actionId];
      if (!record) return false;
      if (record.phase !== 'failed') return true;
      if (record.sessionId) return true;
      return (record.attempts || 0) >= 3;
    }

    // ---- 面板可见性 / 设置弹窗守卫
    //
    // 设置是宿主 settings-general 用 createPortal(document.body) 挂的全局遮罩，打开期间工作台仍挂载，
    // 它自己的 2s /loop/pending 定时器若照常开会话（uiWorkspace.openSession → layout.selectPanel(null)），
    // 就会把设置顶掉露出对话页；宿主还会在「主会话是空白会话」时把 onboarding 当新出现、主动 close() 设置。
    // 所以闭环消费必须同时满足：工作台是当前主面板 + 没有设置弹窗在场。

    /** 当前主面板 id；layout 服务缺失/读不到时返回 null。 */
    function readActivePanelId() {
      try {
        var layout = RUNTIME && RUNTIME.layout;
        var info = layout && layout.panelInfo;
        var snapshot = info && typeof info.getSnapshot === 'function' ? info.getSnapshot() : null;
        return snapshot && typeof snapshot.activePanelId === 'string' ? snapshot.activePanelId : null;
      } catch (error) {
        return null;
      }
    }

    /**
     * 工作台是不是当前主面板。读不到 layout 源（老外壳）时按「是」处理：WorkbenchHome 能渲染
     * 本身就说明它是主面板条目，不能因为缺少可观测的 panelInfo 就永远不消费待开请求。
     */
    function workbenchPanelVisible() {
      var layout = RUNTIME && RUNTIME.layout;
      var info = layout && layout.panelInfo;
      if (!info || typeof info.getSnapshot !== 'function') return true;
      return readActivePanelId() === WORKBENCH_PANEL_ID;
    }

    /**
     * 设置弹窗是否在场。选择器依据宿主实现：
     * dsh-client-ui-settings-general/lib/client.js:290 给设置面板挂 `data-shortcut-modal="settings"`
     * （同一个属性也用于快捷键编辑弹窗 dsh-client-ui-shortcuts/lib/client.js:396 与通用 Modal
     * dsh-client-ui-primitives/lib/index.js:5226），所以按值精确匹配，不用模糊的 `[data-shortcut-modal]`
     * ——否则快捷键编辑弹窗开着也会白白跳过一轮。React 的 `data-*` 渲染成同名 HTML 属性，querySelector 可直查。
     */
    var SETTINGS_MODAL_SELECTOR = '[data-shortcut-modal="settings"]';
    function isSettingsModalOpen() {
      try {
        if (typeof document === 'undefined' || !document || typeof document.querySelector !== 'function') return false;
        return !!document.querySelector(SETTINGS_MODAL_SELECTOR);
      } catch (error) {
        return false;
      }
    }

    /**
     * 现在是否适合消费待开请求（建会话 / 切面板）：没有设置弹窗压着，
     * 且主面板要么是工作台、要么本来就是对话页（activePanelId === null）。
     * 放行 null 是为了串行队列：第一条 openSession 后主面板就切回对话（WorkbenchHome 卸载），
     * 同批的第二条若还死等工作台可见会一直等到超时；而「切到对话」正是这条链本来要做的事。
     * 真正不能动的是别的全局面板（activePanelId 是其他 id）与设置弹窗。
     */
    function pendingUiIdle() {
      if (isSettingsModalOpen()) return false;
      var panelId = readActivePanelId();
      return panelId === null || panelId === WORKBENCH_PANEL_ID;
    }

    /** React 侧订阅 layout.panelInfo.activePanelId（源缺失时返回 null = 未知/老外壳）。 */
    var pickPanelActiveId = function (info) {
      return info && typeof info.activePanelId === 'string' ? info.activePanelId : null;
    };
    function usePanelActiveId() {
      var source = (RUNTIME && RUNTIME.layout && RUNTIME.layout.panelInfo) || EMPTY_SOURCE;
      return useSource(source, pickPanelActiveId);
    }

    /**
     * 测量元素宽度做容器查询：面板宽度（不是浏览器窗口）决定「左列表 + 右详情」还是单栏切换。
     * 返回 [ref, width]；宿主没提供 ResizeObserver 时回落 window resize。
     */
    function useMeasuredWidth() {
      var ref = useRef(null);
      var [width, setWidth] = useState(0);
      useEffect(function () {
        var node = ref.current;
        if (!node || typeof node.getBoundingClientRect !== 'function') return undefined;
        var update = function () {
          var w = Math.round(node.getBoundingClientRect().width);
          setWidth(function (prev) { return prev === w ? prev : w; });
        };
        update();
        if (typeof ResizeObserver === 'function') {
          var ro = new ResizeObserver(update);
          ro.observe(node);
          return function () { ro.disconnect(); };
        }
        window.addEventListener('resize', update);
        return function () { window.removeEventListener('resize', update); };
      }, []);
      return [ref, width];
    }

    /** 详情未选中时的右栏占位：给布局一个稳定宽度，不闪跳。 */
    function DetailPlaceholder(props) {
      return h(
        'div',
        { style: { flex: '1 1 auto', minWidth: 0, border: '1px dashed ' + DC.soft, borderRadius: DC.radius, background: 'transparent', padding: '24px 16px', display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 0, boxSizing: 'border-box' } },
        h(DarkEmptyState, { title: props.title || '点一条记录看详情', hint: props.hint || '' }),
      );
    }

    /* ---- 统一的详情设计语言：所有记录详情共用同一套标题/分区/标签/卡片样式，
       参考 Linear / Jira 的 master-detail：标题大而清晰、状态徽标、元信息小字、
       主操作突出、分区标签统一小号大写灰字、内容卡片同一圆角与底色。 ---- */
    function DETAIL_TITLE_STYLE() { return { fontSize: 15, fontWeight: 650, color: DC.text, lineHeight: 1.4, overflowWrap: 'anywhere', fontFamily: DC.displayFont }; }
    function DETAIL_META_STYLE() { return { fontSize: 11, color: DC.dimmer, lineHeight: 1.5 }; }
    function DETAIL_LABEL_STYLE() { return { fontSize: 10.5, color: DC.dimmer, letterSpacing: 0.6, marginBottom: 6, fontWeight: 600 }; }
    function DETAIL_CARD_STYLE() { return { fontSize: 12, color: DC.dim, lineHeight: 1.7, background: DC.card2, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: DC.radiusSm, padding: '9px 12px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }; }
    function DETAIL_PANEL_STYLE() { return { flex: '1 1 auto', minWidth: 0, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: DC.radius, background: DC.card, boxShadow: DC.shadow, padding: '16px 18px', overflowY: 'auto', minHeight: 0, boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: 12 }; }

    function DetailSection(props) {
      return h('div', { style: { display: 'flex', flexDirection: 'column' } },
        h('div', { style: DETAIL_LABEL_STYLE() }, props.label),
        props.children,
      );
    }

    /** 快捷键帮助（? 键）：列出常用快捷键。 */
    function HelpOverlay(props) {
      if (!props.open) return null;
      var rows = [
        ['Ctrl / ⌘ + K', '命令面板'],
        ['?', '打开 / 关闭本帮助'],
        ['Esc', '关闭面板 / 清空搜索'],
        ['Enter（搜索框）', '跳到搜索结果'],
        ['a（消息阅读窗）', '分析这条'],
        ['e（消息列表）', '标记已处理'],
      ];
      return h('div', { onClick: props.onClose, style: { position: 'fixed', inset: 0, zIndex: 95, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center' } },
        h('div', { onClick: function (e) { e.stopPropagation(); }, style: { width: 'min(420px, 92vw)', background: DC.card, border: '1px solid ' + DC.border, borderRadius: DC.radius, padding: '14px 16px', boxShadow: '0 18px 50px rgba(0,0,0,0.35)' } },
          h('div', { style: { display: 'flex', alignItems: 'center', marginBottom: 8 } },
            h('span', { style: { fontSize: 14, fontWeight: 700, flex: 1 } }, '快捷键'),
            h(GhostButton, { onClick: props.onClose }, '关闭')),
          rows.map(function (r, i) {
            return h('div', { key: i, style: { display: 'flex', gap: 10, padding: '6px 0', borderTop: '1px solid ' + DC.rowLine, fontSize: 12 } },
              h('code', { style: { flex: '0 0 130px', fontFamily: 'monospace', fontSize: 11, background: DC.card2, borderRadius: 5, padding: '2px 6px', color: DC.accent } }, r[0]),
              h('span', { style: { color: DC.dim } }, r[1]));
          })));
    }

    /** 通知中心：把采集失败 / 自动分诊报错 / 闭环待确认 汇总成一个铃铛。 */
    function NotificationBell(props) {
      var [open, setOpen] = useState(false);
      var items = [];
      if (props.feishuError) items.push({ kind: 'err', text: '飞书采集：' + props.feishuError, act: props.onGoSettings, actLabel: '去设置' });
      if (props.autoError) items.push({ kind: 'err', text: '自动分诊：' + props.autoError, act: props.onGoSettings, actLabel: '去设置' });
      if (props.reviewCount) items.push({ kind: 'warn', text: props.reviewCount + ' 条闭环待确认', act: props.onGoReview, actLabel: '去确认' });
      return h('div', { style: { position: 'relative' } },
        h('button', {
          onClick: function () { setOpen(function (v) { return !v; }); },
          title: '通知中心',
          style: { position: 'relative', border: '1px solid ' + DC.border, background: DC.card, color: items.length ? DC.warn : DC.dim, borderRadius: 7, padding: '5px 9px', cursor: 'pointer', fontSize: 12 },
        }, '🔔' + (items.length ? ' ' + items.length : '')),
        open
          ? h('div', { style: { position: 'absolute', right: 0, top: '110%', zIndex: 60, width: 280, background: DC.card, border: '1px solid ' + DC.border, borderRadius: 10, boxShadow: '0 12px 32px rgba(0,0,0,0.3)', overflow: 'hidden' } },
              items.length
                ? items.map(function (it, i) {
                    return h('div', { key: i, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px', borderTop: i ? '1px solid ' + DC.soft : 0, fontSize: 11.5, color: DC.text } },
                      h('span', { style: { flex: 1, minWidth: 0, overflowWrap: 'anywhere', color: it.kind === 'err' ? DC.error : DC.warn } }, it.text),
                      it.act ? h(GhostButton, { onClick: function () { setOpen(false); it.act(); } }, it.actLabel) : null);
                  })
                : h('div', { style: { padding: '10px', fontSize: 11.5, color: DC.dimmer } }, '没有待处理通知'))
          : null);
    }

    /** 命令面板（Ctrl+K）：输入过滤命令，回车执行第一条，Esc 关闭。 */
    function CommandPalette(props) {
      var [q, setQ] = useState('');
      var inputRef = useRef(null);
      useEffect(function () {
        if (props.open && inputRef.current) inputRef.current.focus();
        if (!props.open) setQ('');
      }, [props.open]);
      if (!props.open) return null;
      var needle = q.trim().toLowerCase();
      var recent = [];
      try { recent = JSON.parse(localStorage.getItem('aiw.cmdRecent') || '[]'); } catch (e) {}
      var list = (props.commands || []).filter(function (c) {
        return !needle || String(c.label).toLowerCase().indexOf(needle) >= 0 || String(c.hint || '').toLowerCase().indexOf(needle) >= 0;
      });
      if (!needle) {
        list = list.slice().sort(function (a, b) {
          var ia = recent.indexOf(a.label), ib = recent.indexOf(b.label);
          return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
        });
      }
      var run = function (c) {
        try {
          var r = [c.label].concat(recent.filter(function (x) { return x !== c.label; })).slice(0, 6);
          localStorage.setItem('aiw.cmdRecent', JSON.stringify(r));
        } catch (e) {}
        props.onClose();
        if (c && typeof c.run === 'function') c.run();
      };
      return h('div', {
        onClick: props.onClose,
        style: { position: 'fixed', inset: 0, zIndex: 90, background: 'rgba(0,0,0,0.4)', display: 'flex', justifyContent: 'center', paddingTop: '12vh' },
      },
        h('div', {
          onClick: function (e) { e.stopPropagation(); },
          style: { width: 'min(520px, 92vw)', maxHeight: '60vh', display: 'flex', flexDirection: 'column', background: DC.card, border: '1px solid ' + DC.border, borderRadius: DC.radius, overflow: 'hidden', boxShadow: '0 18px 50px rgba(0,0,0,0.35)' },
        },
          h('input', {
            ref: inputRef,
            value: q,
            placeholder: '输入命令…（回车执行，Esc 关闭）',
            onChange: function (e) { setQ(e.target.value); },
            onKeyDown: function (e) {
              if (e.key === 'Escape') { props.onClose(); return; }
              if (e.key === 'Enter' && list.length) { e.preventDefault(); run(list[0]); }
            },
            style: { border: 0, borderBottom: '1px solid ' + DC.rowLine, background: 'transparent', color: DC.text, fontSize: 13, padding: '12px 14px', outline: 'none', fontFamily: 'inherit' },
          }),
          h('div', { style: { overflowY: 'auto', minHeight: 0 } },
            list.length
              ? list.map(function (c, i) {
                  return h('button', {
                    key: c.label + i,
                    onClick: function () { run(c); },
                    style: { display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', border: 0, borderBottom: '1px solid ' + DC.rowLine, background: 'transparent', color: DC.text, padding: '9px 14px', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5 },
                  },
                    h('span', { style: { flex: 1 } }, c.label),
                    c.hint ? h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, c.hint) : null);
                })
              : h('div', { style: { padding: '14px', fontSize: 12, color: DC.dimmer } }, '没有匹配的命令')),
        ));
    }

    function DetailTabs(props) {
      return h('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap', borderBottom: '1px solid ' + DC.rowLine, paddingBottom: 8 } },
        props.tabs.map(function (t) {
          var active = props.active === t[0];
          return h('button', {
            key: t[0],
            onClick: function () { props.onChange(t[0]); },
            style: {
              fontSize: 11.5, padding: '4px 12px', borderRadius: 999, cursor: 'pointer', fontFamily: 'inherit',
              border: '1px solid ' + (active ? colorMix(DC.accent, 40) : 'transparent'),
              background: active ? DC.accentSoft : 'transparent',
              color: active ? DC.accent : DC.dim,
            },
          }, t[1]);
        }),
      );
    }

    function DETAIL_FIELD_STYLE() { return { width: '100%', boxSizing: 'border-box', fontSize: 12, fontFamily: 'inherit', color: DC.text, background: DC.card2, border: '1px solid ' + DC.border, borderRadius: 7, padding: '7px 9px', resize: 'vertical', lineHeight: 1.6 }; }

    /** 「收藏为经验」弹层：结构化字段，预填可信内容，确认才 POST /experience/save。 */
    function SaveExperienceDialog(props) {
      var [form, setForm] = useState(function () {
        var seed = props.seed || {};
        return { title: seed.title || '', symptom: seed.symptom || '', rootCause: seed.rootCause || '', steps: seed.steps || '', verified: false, verifyNote: '' };
      });
      var [busy, setBusy] = useState(false);
      var [error, setError] = useState('');
      var [done, setDone] = useState(null);
      var set = function (key, value) { setForm(function (prev) { return Object.assign({}, prev, { [key]: value }); }); };
      var submit = function () {
        if (busy) return;
        if (!form.title.trim() || !form.symptom.trim() || !form.steps.trim()) { setError('标题、适用场景和处理步骤都要填'); return; }
        setBusy(true);
        setError('');
        api('/experience/save?source=workbench' + businessQuery(props.moduleId), {
          title: form.title, symptom: form.symptom, rootCause: form.rootCause, steps: form.steps,
          verified: form.verified, verifyNote: form.verifyNote,
        }).then(function (result) {
          setBusy(false);
          if (!result || result.ok === false) { setError((result && result.error) || '保存失败'); return; }
          setDone(result);
          if (props.notify) props.notify(result.existing ? '已有同样的经验卡，未重复创建' : '已收藏为经验');
          if (props.onSaved) props.onSaved(result);
        }).catch(function (err) { setBusy(false); setError(String(err && err.message ? err.message : err)); });
      };
      return h('div', { style: { position: 'fixed', inset: 0, zIndex: 80, background: 'rgba(0,0,0,0.36)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }, onClick: props.close },
        h('div', { onClick: function (e) { e.stopPropagation(); }, style: { width: 'min(560px, 100%)', maxHeight: '88vh', overflowY: 'auto', background: 'var(--dsw-alias-bg-layer-1, #202226)', border: '1px solid ' + DC.border, borderRadius: 14, padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 10, color: DC.text } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('span', { style: { fontSize: 14, fontWeight: 700, flex: 1 } }, '收藏为经验'),
            h(GhostButton, { onClick: props.close }, '关闭')),
          h('div', { style: { fontSize: 11, color: DC.dimmer } }, '只保存可复用的要点，不复制整段聊天原文；保存后人工经验不会被 AI 覆盖。'),
          done
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
                h('div', { style: { fontSize: 12.5, color: DC.ok } }, done.existing ? '这条经验已存在，没有重复创建。' : '已保存为经验卡：' + String(done.path || '')),
                h(GhostButton, { onClick: props.close }, '完成'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 9 } },
                DetailSection({ label: '标题', children: h('input', { style: DETAIL_FIELD_STYLE(), value: form.title, maxLength: 100, onChange: function (e) { set('title', e.target.value); } }) }),
                DetailSection({ label: '适用场景（什么情况下复用）', children: h('textarea', { style: DETAIL_FIELD_STYLE(), rows: 2, value: form.symptom, onChange: function (e) { set('symptom', e.target.value); } }) }),
                DetailSection({ label: '关键判断 / 根因（可留空）', children: h('textarea', { style: DETAIL_FIELD_STYLE(), rows: 2, value: form.rootCause, onChange: function (e) { set('rootCause', e.target.value); } }) }),
                DetailSection({ label: '处理步骤', children: h('textarea', { style: DETAIL_FIELD_STYLE(), rows: 4, value: form.steps, onChange: function (e) { set('steps', e.target.value); } }) }),
                h('label', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: DC.dim } },
                  h('input', { type: 'checkbox', checked: form.verified, onChange: function (e) { set('verified', e.target.checked); } }), '结果已验证'),
                form.verified ? h('input', { style: DETAIL_FIELD_STYLE(), placeholder: '验证方式 / 结果（可留空）', value: form.verifyNote, onChange: function (e) { set('verifyNote', e.target.value); } }) : null,
                error ? h('div', { style: { fontSize: 11.5, color: DC.error } }, error) : null,
                h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8 } },
                  h(GhostButton, { onClick: props.close }, '取消'),
                  h(GhostButton, { onClick: submit, disabled: busy }, busy ? '保存中…' : '保存'))),
        ));
    }

    var nowFn = function () {
      return Date.now();
    };

    /**
     * 等 UI 空闲（见 pendingUiIdle）。设置页开着 / 面板被切走时一直等，最多 PENDING_IDLE_TIMEOUT_MS。
     * @returns Promise<boolean> 空闲了 resolve(true)，超时 resolve(false)——调用方负责 mark failed。
     */
    function whenUiIdle(options) {
      var opts = options || {};
      var timeoutMs = Number(opts.timeoutMs) >= 0 ? Number(opts.timeoutMs) : PENDING_IDLE_TIMEOUT_MS;
      var stepMs = Number(opts.stepMs) > 0 ? Number(opts.stepMs) : PENDING_IDLE_STEP_MS;
      var isIdle = typeof opts.isIdle === 'function' ? opts.isIdle : pendingUiIdle;
      var deadline = nowFn() + timeoutMs;
      return new Promise(function (resolve) {
        var attempt = function () {
          var idle = false;
          try {
            idle = !!isIdle();
          } catch (error) {
            idle = false;
          }
          if (idle) {
            resolve(true);
            return;
          }
          if (nowFn() >= deadline) {
            resolve(false);
            return;
          }
          setTimeout(attempt, stepMs);
        };
        attempt();
      });
    }

    /** 闭环开会话时挂预设用的 Remote namespace：用 ctx.get 拿，老外壳没挂时优雅降级（跳过预设，不拖垮整条链）。 */
    function agentPresetsRemote() {
      try {
        if (RUNTIME && typeof RUNTIME.get === 'function') {
          var direct = RUNTIME.get('remote.agentPresets');
          if (direct) return direct;
        }
      } catch (error) {}
      try {
        return (RUNTIME && RUNTIME.remote && RUNTIME.remote.agentPresets) || null;
      } catch (error) {
        return null;
      }
    }

    /**
     * 等会话的输入口就绪。openSession 之后 sessions.binding(sessionId) 才是可借的，
     * composer 也要先物化（conversation.input.for 要求 retained Session scope）；
     * 没就绪时 for() 会抛，按「再等等」处理，超时才报错。
     */
    function waitForSessionInput(sessionId) {
      var deadline = Date.now() + PENDING_WAIT_MS;
      return new Promise(function (resolve, reject) {
        var lastError = '';
        var attempt = function () {
          try {
            var sessions = RUNTIME && RUNTIME.sessions;
            var conversation = RUNTIME && RUNTIME.conversation;
            var binding = sessions && typeof sessions.binding === 'function' ? sessions.binding(sessionId) : null;
            if (binding && binding.ctx && conversation && conversation.input && typeof conversation.input.for === 'function') {
              var input = conversation.input.for(binding.ctx);
              if (input && typeof input.setDraft === 'function') {
                resolve(input);
                return;
              }
            }
            lastError = '输入框还没就绪';
          } catch (error) {
            lastError = String((error && error.message) || error);
          }
          if (Date.now() >= deadline) {
            reject(new Error(lastError || '等会话输入框超时'));
            return;
          }
          setTimeout(attempt, PENDING_WAIT_STEP);
        };
        attempt();
      });
    }

    /** 预填提示词 + 聚焦；focus 在编辑器还没挂 DOM 时会抛，吞掉即可（草稿已经写进去了）。 */
    function prefillSessionInput(input, prompt) {
      var text = String(prompt || '');
      if (!text) return;
      input.setDraft(text);
      try {
        input.focus();
      } catch (error) {}
      // Composer 挂载时会按「持久化草稿」回填，可能盖掉刚写的：两次复查，只在自己还空着时补写，
      // 绝不覆盖用户已经敲进去的字
      [700, 1800].forEach(function (delay) {
        setTimeout(function () {
          try {
            var state = input.state && typeof input.state.getSnapshot === 'function' ? input.state.getSnapshot() : null;
            if (state && !String(state.draft || '').trim()) {
              input.setDraft(text);
              try {
                input.focus();
              } catch (error) {}
            }
          } catch (error) {}
        }, delay);
      });
    }

    /**
     * 消费一条待开请求（整条链；失败只记结果，不抛给调用方）。
     * @param item 宿主 pendingOpen。
     * @param options 仅测试用：{ idleTimeoutMs, idleStepMs, isIdle } 覆写等 UI 空闲的参数。
     */
    function openPendingItem(item, options) {
      var opts = options || {};
      var actionId = String((item && item.actionId) || '');
      if (!actionId) return Promise.resolve({});
      var sessions = RUNTIME && RUNTIME.sessions;
      if (!sessions || typeof sessions.create !== 'function') {
        var unsupported = '当前外壳不支持新建会话';
        recordPending(actionId, { phase: 'failed', error: unsupported });
        return Promise.resolve({ error: unsupported, item: item });
      }
      // attempts：只用来给「建会话都没成」的失败做有限重试，成功/建过会话的一律不再重排
      recordPending(actionId, { phase: 'opening', error: '', attempts: ((pendingRecords[actionId] && pendingRecords[actionId].attempts) || 0) + 1 });
      var sessionId = '';
      var warning = '';
      var idleWait = function () {
        return whenUiIdle({
          timeoutMs: opts.idleTimeoutMs,
          stepMs: opts.idleStepMs,
          isIdle: opts.isIdle,
        });
      };
      return Promise.resolve()
        // 建会话之前也要等：设置弹窗开着时 sessions.create 先把主会话换成新的空白会话，
        // 宿主 settings-general 就会把 onboarding 当新出现并 close() 设置（闪烁的更狠一层）。
        // 先等 UI 空闲，既不建会话也不切面板。
        .then(idleWait)
        .then(function (idle) {
          if (!idle) throw new Error('工作台一直不可见或有设置弹窗挡着，已放弃这条待开请求');
          // 工作区优先：session.create 不允许 workspaceId 与 cwd 同传；
          // 都没配时交 { } 给外壳默认工作区
          var workspaceId = String(item.workspaceId || '');
          return sessions.create(workspaceId ? { workspaceId: workspaceId } : (item.cwd ? { cwd: String(item.cwd) } : {}));
        })
        .then(function (id) {
          // ISessions.create 解出的是 sessionId 字符串；兼容老外壳返回 {sessionId} 的形状
          sessionId = String(id && id.sessionId ? id.sessionId : id || '');
          if (!sessionId) throw new Error('新建会话没有返回 id');
          recordPending(actionId, { sessionId: sessionId });
          var preset = String(item.preset || '');
          if (!preset) return null;
          var presets = agentPresetsRemote();
          if (!presets || typeof presets.select !== 'function') {
            warning = '外壳没挂预设服务，已按默认预设开会话';
            return null;
          }
          return Promise.resolve(presets.select(sessionId, preset)).then(function (result) {
            if (result && result.ok === false) {
              var reason = (result.error && (result.error.message || result.error.code)) || '未知错误';
              // 挂预设失败不拦开会话：否则会留下一个没人打开的空会话
              warning = '挂预设 ' + preset + ' 失败：' + reason;
            }
            return result;
          });
        })
        .then(function () {
          // 设置弹窗开着时不要开会话：openSession → layout.selectPanel(null) 会把设置遮罩顶掉露出对话页。
          // 统一走 whenUiIdle：设置页开着就一直等，关掉后自动继续（最多 60s，超时按失败收尾）。
          return idleWait().then(function (idle) {
            if (!idle) throw new Error('工作台一直不可见或有设置弹窗挡着，已放弃打开这条会话');
            if (opts.canReveal && !opts.canReveal()) {
              warning = '已切换业务线，会话已保留，请回到原业务线打开';
              return;
            }
            if (RUNTIME.uiWorkspace && typeof RUNTIME.uiWorkspace.openSession === 'function') RUNTIME.uiWorkspace.openSession(sessionId);
            // openSession('reveal') 内部通常已经 selectPanel(null) 切回对话；只有它没切、主面板还占着时才补一刀
            if (readActivePanelId() !== null && RUNTIME.layout && typeof RUNTIME.layout.selectPanel === 'function') {
              RUNTIME.layout.selectPanel(null);
            }
          });
        })
        .then(function () {
          // 预填失败不算整条链失败：会话已经开好，仍然要 track（否则动作卡在 opening，turn/end 也收不到）。
          // 用户至少能看到会话开着，只是需要自己贴提示词。
          return waitForSessionInput(sessionId)
            .then(function (input) {
              prefillSessionInput(input, item.prompt);
            })
            .catch(function (error) {
              warning = '会话已打开，但预填提示词失败：' + String((error && error.message) || error);
            });
        })
        .then(function () {
          return api('/loop/track', { actionId: actionId, sessionId: sessionId });
        })
        .then(function (result) {
          if (result && result.ok === false) throw new Error((result && result.error) || '回报会话失败');
          recordPending(actionId, { phase: 'done', error: '' });
          return { ok: true, sessionId: sessionId, item: item, warning: warning };
        })
        .catch(function (error) {
          var message = String((error && error.message) || error);
          // 预填阶段已经给出 warning 的，把 warning 也带上，别让用户以为一切正常
          recordPending(actionId, { phase: 'failed', error: [message].concat(warning ? [warning] : []).join('；') });
          return { error: message, warning: warning, sessionId: sessionId, item: item };
        });
    }

    /** 消费一批待开请求：串行排队，前一条开完会话/预填完才处理下一条；已处理过的 actionId 一律跳过。 */
    function consumePending(list, onResult, canReveal) {
      var tasks = [];
      (list || []).forEach(function (item) {
        var actionId = String((item && item.actionId) || '');
        if (!actionId) return;
        // 已排队/已成功/建过会话的失败都跳过：轮询绝不能重复建会话。
        // 排队时就先记一笔，否则 2 秒后的下一轮轮询会把还在队列里的同一条再排一次。
        if (pendingSkip(actionId)) return;
        recordPending(actionId, { phase: 'opening', error: '' });
        tasks.push(item);
      });
      tasks.forEach(function (item) {
        pendingChain = pendingChain.then(function () {
          if (canReveal && !canReveal()) {
            delete pendingRecords[item.actionId];
            return null;
          }
          return openPendingItem(item, { canReveal: canReveal }).then(function (result) {
            try {
              if (onResult) onResult(result, item);
            } catch (error) {}
            return result;
          });
        });
      });
      return pendingChain;
    }

    function TodoLine(props) {
      var item = props.item;
      var due = dueLabel(item.due);
      var done = item.status === 'done' || item.done;
      var priority = item.priority || '';
      var sumLine = String(item.summary || (item.source && item.source.quote) || '').trim();
      var loopAction = props.loopAction || null;
      var loopInfo = loopAction ? loopMeta(loopAction.state, loopAction) : null;
      var loopBusy = !!props.loopBusy;
      var [hover, setHover] = useState(false);
      var [confirmDel, setConfirmDel] = useState(false);
      var delTimer = useRef(null);
      useEffect(function () {
        return function () {
          if (delTimer.current) clearTimeout(delTimer.current);
        };
      }, []);
      var askDelete = function () {
        if (confirmDel) {
          if (delTimer.current) clearTimeout(delTimer.current);
          setConfirmDel(false);
          props.onDelete(item);
          return;
        }
        setConfirmDel(true);
        delTimer.current = setTimeout(function () { setConfirmDel(false); }, 3000);
      };
      return h(
        'div',
        {
          onClick: function (ev) {
            if (!props.onSelect) return;
            if (ev.target && ev.target.closest && ev.target.closest('input,select,button')) return;
            props.onSelect();
          },
          onMouseEnter: function () { setHover(true); },
          onMouseLeave: function () { setHover(false); },
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: rowPadY() + 'px 12px ' + rowPadY() + 'px 18px',
            borderBottom: '1px solid ' + DC.rowLine,
            opacity: done ? 0.55 : 1,
            position: 'relative',
            cursor: props.onSelect ? 'pointer' : 'default',
            background: props.selected ? DC.accentSoft : hover ? DC.hover : 'transparent',
            transition: 'background 120ms ease',
          },
        },
        h('span', { className: 'aiw-stripe', style: { position: 'absolute', left: 8, top: 12, bottom: 12, width: 2, borderRadius: 2, background: catColor(item.cat || 'other') } }),
        h('input', {
          type: 'checkbox',
          checked: !!done,
          onChange: function () { props.onStatus(item, done ? 'todo' : 'done'); },
          title: done ? '标记为未完成' : '标记为完成',
          style: { cursor: 'pointer', accentColor: DC.accent },
        }),
        priority === 'P0' || priority === 'P1'
          ? h('span', {
              title: '优先级 ' + priority,
              style: {
                fontSize: 10,
                fontWeight: 700,
                color: urgColor(priority) || DC.dimmer,
                border: '1px solid ' + colorMix(urgColor(priority) || DC.dimmer, 34),
                borderRadius: 4,
                padding: '0 4px',
                flex: '0 0 auto',
                fontVariantNumeric: 'tabular-nums',
              },
            }, priority)
          : null,
        h(
          'div',
          { style: { flex: 1, minWidth: 0 } },
          h(
            'div',
            {
              style: {
                fontSize: 12.6,
                textDecoration: done ? 'line-through' : 'none',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              },
            },
            item.text || '（无标题）',
          ),
          sumLine && sumLine !== item.text
            ? h('div', { style: { fontSize: 11, color: DC.dimmer, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, sumLine)
            : null,
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 10.5, color: DC.dimmer, marginTop: 1 } },
            item.cat
              ? h('span', { style: { color: catColor(item.cat || 'other') } }, categoryLabel(item.cat))
              : null,
            item.bizLabel ? h('span', null, item.bizLabel) : null,
            item.status === 'doing'
              ? h('span', { style: { color: DC.accent } }, '进行中')
              : null,
            item.bump > 0
              ? h(
                  'span',
                  {
                    title: '同一事项被重复提交 ' + (item.bump + 1) + ' 次，已合并并提升优先级',
                    style: { color: DC.error, border: '1px solid ' + colorMix(DC.error, 40), borderRadius: 4, padding: '0 4px', fontWeight: 700 },
                  },
                  '加急 ×' + (item.bump + 1),
                )
              : null,
            item.source && item.source.chatName
              ? h(
                  'span',
                  {
                    title: '跳回飞书消息定位这条',
                    onClick: function () {
                      if (item.source.messageId && props.onOpenMessage) props.onOpenMessage(item.source.messageId);
                      else if (item.source.link) openUrl(item.source.link);
                    },
                    style: { cursor: item.source.link ? 'pointer' : 'default', color: item.source.link ? DC.accent : DC.dimmer },
                  },
                  '来源：' + item.source.chatName,
                )
              : null,
          ),
          loopInfo && loopInfo.active
            ? h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 5, marginTop: 4, flexWrap: 'wrap' } },
                // 待验收时把「去哪验收」也挂在胶囊上，鼠标悬停就能看
                h(
                  'span',
                  { title: loopAction.state === 'review' ? '完成卡片已发到通知群，去飞书卡片上点「已处理 / 使用AI回答」验收' : '飞书处理闭环：' + loopInfo.label },
                  h(Pill, { text: loopInfo.label, color: loopInfo.color, size: 10 }),
                ),
                // 验收动作只在飞书卡片上做：工作台只提示去哪，不提供自动发送入口
                loopAction.state === 'review'
                  ? h(
                      'span',
                      { style: { fontSize: 10.5, color: DC.dimmer } },
                      '去飞书卡片验收',
                    )
                  : null,
                loopAction.state === 'notified' || loopAction.state === 'opening' || loopAction.state === 'running' || loopAction.state === 'review'
                  ? h(GhostButton, { onClick: function () { if (props.onLoopDismiss) props.onLoopDismiss(item, loopAction); }, disabled: loopBusy, title: '忽略这一轮，不再处理' }, '忽略')
                  : null,
              )
            : null,
        ),
        h('span', { style: { fontSize: 10.5, color: due.color, flex: '0 0 auto', fontVariantNumeric: 'tabular-nums' } }, due.text),
        // 没发起过 / 已结束（已发送、已忽略）的待办给「发起处理」；活跃中的按钮在第二行，不重复
        !done && item.status !== 'cancelled' && !(loopInfo && loopInfo.active) && props.onLoopStart
          ? h(GhostButton, { onClick: function () { props.onLoopStart(item, loopAction); }, disabled: loopBusy, title: '跳过飞书确认，直接生成待开请求（工作台随后自动开新会话并预填提示词）' }, '发起处理')
          : null,
        h(
          'span',
          {
            style: {
              flex: '0 0 auto',
              opacity: hover || confirmDel ? 1 : 0,
              pointerEvents: hover || confirmDel ? 'auto' : 'none',
              transition: 'opacity 120ms ease',
            },
          },
          h(GhostButton, {
            tone: 'danger',
            active: confirmDel,
            onClick: askDelete,
            title: confirmDel ? '再点一次确认删除' : '删除',
          }, confirmDel ? '确认删除' : '×'),
        ),
      );
    }

    function Pager(props) {
      var total = props.total || 0;
      var size = props.size || 30;
      var pages = Math.max(1, Math.ceil(total / size));
      if (total <= size) return null;
      var cur = Math.min(props.page || 0, pages - 1);
      return h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', borderTop: '1px solid ' + DC.rowLine, flex: '0 0 auto' } },
        h(GhostButton, { onClick: function () { props.onPage(Math.max(0, cur - 1)); } }, '上一页'),
        h('span', { style: { fontSize: 11.5, color: DC.dim } }, (cur + 1) + ' / ' + pages + ' 页 · 共 ' + total + ' 条'),
        h(GhostButton, { onClick: function () { props.onPage(Math.min(pages - 1, cur + 1)); } }, '下一页'),
      );
    }

    function TodosView(props) {
      // 待办列表走服务端分页（/todos/list?page&view&cat&biz&q&module），不再从 /state 取全量
      var [todoState, setTodoState] = useState({
        status: 'loading',
        rows: [],
        total: 0,
        page: 0,
        viewCounts: {},
        catCounts: {},
        bizCounts: {},
        catTotal: 0,
        doneTotal: 0,
        error: '',
      });
      var [debouncedTodoQuery, setDebouncedTodoQuery] = useState('');
      var [boardPage, setBoardPage] = useState(0);
      var [detailTodo, setDetailTodo] = useState(null);
      var todoRefreshRef = useRef(null);
      var detailReqRef = useRef('');
      var [view, setView] = useState('todo');
      var [mode, setMode] = useState('list');
      var [wrapRef, wrapWidth] = useMeasuredWidth();
      var narrow = wrapWidth > 0 && wrapWidth < 720;
      var [syncDone, setSyncDone] = useState(function () {
        try {
          return localStorage.getItem('aiw.todo.syncdone.v1') !== '0';
        } catch (error) {
          return true;
        }
      });
      var [draft, setDraft] = useState('');
      var [catF, setCatF] = useState('');
      var [bizF, setBizF] = useState('');
      var [query, setQuery] = useState('');
      var [todoPage, setTodoPage] = useState(0);
      // 换视图/筛选时回第一页；搜索词在防抖落定时和页码一起归零，避免敲字时多打一条旧页请求
      useEffect(function () { setTodoPage(0); }, [view, catF, bizF, mode]);
      var [selTodo, setSelTodo] = useState('');
      // 详情/列表分栏宽度可拖拽 + 记忆
      var [listW, setListW] = useState(function () {
        try { var v = Number(localStorage.getItem('aiw.todoListW')); return v >= 260 && v <= 640 ? v : 380; } catch (e) { return 380; }
      });
      var dragRef = useRef(null);
      var onSplitDown = function (e) {
        e.preventDefault();
        var startX = e.clientX;
        var startW = listW;
        var move = function (ev) {
          var w = Math.max(260, Math.min(640, startW + (ev.clientX - startX)));
          dragRef.current = w;
          setListW(w);
        };
        var up = function () {
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', up);
          try { localStorage.setItem('aiw.todoListW', String(dragRef.current || startW)); } catch (err) {}
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
      };
      var [detailTab, setDetailTab] = useState('overview');
      useEffect(function () { setDetailTab('overview'); }, [selTodo]);
      var [saveExpOpen, setSaveExpOpen] = useState(false);
      // 乐观更新：{todoId: {status, done, completedAt, priority, due, _deleted}} 叠在服务端行上渲染，
      // checkbox 即时响应；写成功后静默重查当前页再清理 patch，失败回滚（去掉 patch）并 notify。
      var [localPatch, setLocalPatch] = useState({});
      var patchGenRef = useRef({});
      var alive = useRef(true);

      // 搜索防抖：敲字时不要每个字符都打一次服务端；新词落定时一并回第一页（同一次渲染只发一条请求）
      useEffect(
        function () {
          var timer = setTimeout(function () {
            var next = query.trim();
            setTodoPage(0);
            setDebouncedTodoQuery(next);
          }, 250);
          return function () {
            clearTimeout(timer);
          };
        },
        [query],
      );

      // 乐观 patch：写请求发出时先改本地，服务端确认后静默重查当前页；重查成功再清 patch，
      // 失败（请求本身失败）回滚 patch 并提示。_pending / _deleted 是内部标记，不参与渲染字段。
      var patchTodo = function (id, patch) {
        var key = String(id || '');
        if (!key) return 0;
        var gen = (patchGenRef.current[key] || 0) + 1;
        patchGenRef.current[key] = gen;
        setLocalPatch(function (prev) {
          var next = Object.assign({}, prev);
          next[key] = Object.assign({}, prev[key] || {}, patch || {}, { _gen: gen, _pending: true });
          return next;
        });
        return gen;
      };
      // 只清自己那一代：连点时后来的乐观态不能被先返回的请求抹掉
      var clearTodoPatch = function (id, gen) {
        var key = String(id || '');
        if (!key) return;
        if (gen !== undefined && patchGenRef.current[key] !== gen) return;
        delete patchGenRef.current[key];
        setLocalPatch(function (prev) {
          if (prev[key] === undefined) return prev;
          var next = Object.assign({}, prev);
          delete next[key];
          return next;
        });
      };
      // 服务端已落库：把这一代标成 settled，等本页重查回来由 reconcilePatches 统一清
      var settlePatch = function (id, gen) {
        var key = String(id || '');
        if (patchGenRef.current[key] !== gen) return;
        patchGenRef.current[key] = gen;
        setLocalPatch(function (prev) {
          var entry = prev[key];
          if (!entry) return prev;
          var next = Object.assign({}, prev);
          next[key] = Object.assign({}, entry, { _pending: false });
          return next;
        });
      };
      // 本页数据回来后：pending 的保留（写还没回），settled 的清掉（服务端数据已是最新，对齐不闪）
      var reconcilePatches = function () {
        setLocalPatch(function (prev) {
          var keys = Object.keys(prev);
          if (!keys.length) return prev;
          var next = {};
          var changed = false;
          keys.forEach(function (k) {
            if (prev[k] && prev[k]._pending) next[k] = prev[k];
            else changed = true;
          });
          return changed ? next : prev;
        });
      };
      var todoRowWithPatch = function (row) {
        var p = row && localPatch[row.id];
        if (!p) return row;
        if (p._deleted) return null;
        return Object.assign({}, row, {
          status: p.status !== undefined ? p.status : row.status,
          done: p.done !== undefined ? p.done : row.done,
          completedAt: p.completedAt !== undefined ? p.completedAt : row.completedAt,
          priority: p.priority !== undefined ? p.priority : row.priority,
          due: p.due !== undefined ? p.due : row.due,
        });
      };

      var todoSeqRef = useRef(0);
      var loadTodos = function (quiet) {
        var seq = ++todoSeqRef.current;
        var params = [];
        if (mode === 'board') {
          // 看板要「全部待办」而不是当前视图的一页
          params.push('view=all', 'pageSize=100', 'page=' + encodeURIComponent(String(boardPage)));
        } else {
          params.push('page=' + encodeURIComponent(String(todoPage)), 'pageSize=30', 'view=' + encodeURIComponent(view));
          if (catF) params.push('cat=' + encodeURIComponent(catF));
          if (bizF) params.push('biz=' + encodeURIComponent(bizF));
          if (debouncedTodoQuery) params.push('q=' + encodeURIComponent(debouncedTodoQuery));
        }
        if (props.moduleFilter) params.push('scope=business', 'module=' + encodeURIComponent(props.moduleFilter));
        // 换页/换筛选后旧行已不代表本页：进加载态给骨架；静默刷新才保留当前页内容
        if (!quiet) {
          setTodoState(function (prev) {
            return Object.assign({}, prev, { status: 'loading', error: '' });
          });
        }
        return api('/todos/list?' + params.join('&'))
          .then(function (payload) {
            if (!alive.current || seq !== todoSeqRef.current) return false;
            var counts = (payload && payload.viewCounts) || {};
            setTodoState(function (prev) {
              return {
                status: 'ready',
                rows: payload && Array.isArray(payload.rows) ? payload.rows : [],
                total: Number((payload && payload.total) || 0),
                page: Number((payload && payload.page) || 0),
                // 看板只取了全部视图，视图标签计数沿用上一次（切回列表会立刻重查）
                viewCounts: mode === 'board' ? prev.viewCounts : counts,
                catCounts: (payload && payload.catCounts) || prev.catCounts,
                bizCounts: (payload && payload.bizCounts) || prev.bizCounts,
                catTotal: Number((payload && payload.catTotal) || 0),
                doneTotal: Number((payload && payload.doneTotal) || 0),
                error: '',
              };
            });
            reconcilePatches();
            return true;
          })
          .catch(function (error) {
            if (!alive.current || seq !== todoSeqRef.current) return false;
            var message = String(error && error.message ? error.message : error);
            setTodoState(function (prev) {
              return Object.assign({}, prev, { status: prev.rows.length ? 'ready' : 'error', error: message });
            });
            return false;
          });
      };
      useEffect(
        function () {
          if (!alive.current) return;
          loadTodos(false);
        },
        [todoPage, view, catF, bizF, debouncedTodoQuery, props.moduleFilter, mode],
      );
      // 看板翻页单独重查（列表模式下不看 boardPage）
      useEffect(
        function () {
          if (mode !== 'board' || !alive.current) return;
          loadTodos(true);
        },
        [boardPage],
      );
      // 写操作后（完成/删除/加急）本页数据要跟着变：重查同一页，页码不跳
      todoRefreshRef.current = function () {
        if (alive.current) loadTodos(true);
      };
      // 页码越界（删除/筛选后 total 变小）：服务端已夹到最后一页，把本地页码同步回来
      useEffect(
        function () {
          if (todoState.status !== 'ready') return;
          if (mode === 'board') {
            if (todoState.page !== boardPage) setBoardPage(todoState.page);
          } else if (todoState.page !== todoPage) {
            setTodoPage(todoState.page);
          }
        },
        [todoState.page, todoState.status, mode],
      );

      // 详情面板：当前页没有这条待办时按 id 单条补读
      useEffect(
        function () {
          if (!selTodo) {
            setDetailTodo(null);
            detailReqRef.current = '';
            return;
          }
          var inPage = (todoState.rows || []).some(function (row) {
            return row.id === selTodo;
          });
          if (inPage) {
            setDetailTodo(null);
            detailReqRef.current = '';
            return;
          }
          if (detailReqRef.current === selTodo) return;
          detailReqRef.current = selTodo;
          api('/todos/list?id=' + encodeURIComponent(selTodo) + businessQuery(props.moduleFilter))
            .then(function (payload) {
              if (!alive.current) return;
              var hit = payload && payload.todos && payload.todos[0];
              setDetailTodo(hit || null);
            })
            .catch(function () {});
        },
        [selTodo, todoState.rows],
      );

      useEffect(function () {
        alive.current = true;
        return function () { alive.current = false; };
      }, []);

      useEffect(function () {
        try {
          localStorage.setItem('aiw.todo.syncdone.v1', syncDone ? '1' : '0');
        } catch (error) {}
      }, [syncDone]);

      useEffect(
        function () {
          if (props.init && props.init.id) setSelTodo(props.init.id);
        },
        [props.init],
      );

      // 详情面板的同会话上下文：按会话单独查一页消息（/feishu/state 已不再返回 400 条 messages）
      var [todoChatCtx, setTodoChatCtx] = useState({ chatId: '', rows: [] });
      // 外壳工作区列表（待办级「处理工作区」下拉用）：RUNTIME.workspaces.list 是 {getSnapshot, subscribe} 源
      var [wsOptions, setWsOptions] = useState([]);
      useEffect(function () {
        var source = RUNTIME && RUNTIME.workspaces && RUNTIME.workspaces.list;
        if (!source || typeof source.getSnapshot !== 'function') return undefined;
        var readList = function () {
          if (!alive.current) return;
          var snapshot = null;
          try { snapshot = source.getSnapshot(); } catch (error) { return; }
          var items = snapshot && Array.isArray(snapshot.items) ? snapshot.items : [];
          setWsOptions(items.filter(function (row) { return row && row.workspaceId; }).map(function (row) {
            return { value: String(row.workspaceId), label: String(row.title || row.path || row.workspaceId), path: String(row.path || '') };
          }));
        };
        readList();
        if (typeof source.subscribe !== 'function') return undefined;
        var unsubscribe = null;
        try { unsubscribe = source.subscribe(readList); } catch (error) { return undefined; }
        return function () { if (typeof unsubscribe === 'function') unsubscribe(); };
      }, []);
      useEffect(
        function () {
          if (!selTodo) return;
          var srcChat = '';
          var srcTime = 0;
          (todoState.rows || []).forEach(function (row) {
            if (!srcChat && row.id === selTodo && row.source) { srcChat = String(row.source.chatId || ''); srcTime = Number(row.source.time || 0); }
          });
          if (!srcChat && detailTodo && detailTodo.id === selTodo && detailTodo.source) { srcChat = String(detailTodo.source.chatId || ''); srcTime = Number(detailTodo.source.time || 0); }
          if (!srcChat || todoChatCtx.chatId === srcChat) return;
          var loadLocal = function () {
            return api('/messages?chatId=' + encodeURIComponent(srcChat) + '&view=all&pageSize=100' + businessQuery(props.moduleFilter))
              .then(function (payload) {
                if (!alive.current) return;
                setTodoChatCtx({ chatId: srcChat, rows: payload && Array.isArray(payload.rows) ? payload.rows : [] });
              });
          };
          api('/messages/live-context?chatId=' + encodeURIComponent(srcChat) + '&time=' + encodeURIComponent(srcTime || '') + '&span=10800000')
            .then(function (payload) {
              if (!alive.current) return;
              if (payload && payload.ok && Array.isArray(payload.rows) && payload.rows.length) setTodoChatCtx({ chatId: srcChat, rows: payload.rows });
              else return loadLocal();
            })
            .catch(function () { return loadLocal(); });
        },
        [selTodo, todoState.rows, detailTodo],
      );

      // 单条接口写回：不再整表 PUT，避免与宿主自动分诊流水线并发时互相覆盖丢数据。
      // opts.scope 说明这次写动了什么，只刷真正受影响的共享快照：
      //   'status'  状态/字段变更 → 当前页 + /state（moduleStats 角标）
      //   'remove'  删除会清消息上的 todoId、影响事项归属 → 再加 /items
      //   'create'  新建待办（无来源消息）→ 当前页 + 角标
      // 返回刷新当前页的 Promise（成功后调用方清乐观 patch），失败返回 null。
      var afterWrite = function (result, opts) {
        if (result && result.ok === false) {
          props.notify && props.notify(result.error || '操作失败');
          return null;
        }
        var scope = (opts && opts.scope) || 'status';
        if (scope === 'remove' && props.reloadShared) props.reloadShared('items');
        if (props.reload) props.reload();
        if (todoRefreshRef.current) return Promise.resolve(todoRefreshRef.current());
        return Promise.resolve(true);
      };
      var writeError = function (error) {
        props.notify && props.notify(String(error && error.message ? error.message : error));
      };

      // ---- 飞书处理闭环：action 按 todoId 建索引（活跃最新一条优先，终态兜底给「再发起」）
      // 顶层传了 loop（共享 /loop/state 快照）就订阅它，否则回落自轮询
      var loopData = useLoopState(props.moduleFilter || '', props.loop);
      var loopByTodo = {};
      // 回填 AI 结果按 todoId 索引：todoId 全局唯一，不能因 action.module 与当前线不一致而丢
      // （群卡片闭环的 action.module 可能为空/通用），所以合并未过滤的共享快照一起索引。
      var loopActions = (loopData.loop.actions || []).concat(
        props.loop && Array.isArray(props.loop.actions) ? props.loop.actions : []
      );
      loopActions.forEach(function (action) {
        if (!action || !action.todoId) return;
        var prev = loopByTodo[action.todoId];
        if (!prev) {
          loopByTodo[action.todoId] = action;
          return;
        }
        var prevActive = loopMeta(prev.state).active;
        var nextActive = loopMeta(action.state).active;
        if (nextActive && !prevActive) loopByTodo[action.todoId] = action;
        else if (nextActive === prevActive && (action.updatedAt || 0) > (prev.updatedAt || 0)) loopByTodo[action.todoId] = action;
      });
      var [loopBusy, setLoopBusy] = useState('');
      // 键盘导航：j/k 上下条、Enter 打开/关闭详情（输入框内不拦截）
      useEffect(function () {
        var onKey = function (e) {
          var tag = (e.target && e.target.tagName || '').toLowerCase();
          if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
          var list = todos || [];
          if (!list.length) return;
          var idx = list.findIndex(function (r) { return r.id === selTodo; });
          if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); setSelTodo(list[Math.min(list.length - 1, idx + 1)].id); }
          else if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); setSelTodo(list[Math.max(0, idx - 1)].id); }
        };
        window.addEventListener('keydown', onKey);
        return function () { window.removeEventListener('keydown', onKey); };
      }, [todos, selTodo]);

      var runLoop = function (kind, item, action) {
        if (loopBusy) return;
        var busyKey = kind + ':' + (item && item.id);
        setLoopBusy(busyKey);
        // 只剩两种写操作：start 生成待开请求（客户端 /loop/pending 开工），dismiss 忽略一轮
        var request =
          kind === 'start'
            ? api('/loop/start?source=workbench' + businessQuery(props.moduleFilter), { todoId: item.id })
            : api('/loop/dismiss?source=workbench' + businessQuery(props.moduleFilter), { actionId: action.id });
        request
          .then(function (result) {
            setLoopBusy('');
            if (!result || result.ok === false) {
              props.notify && props.notify((result && result.error) || '操作失败');
              return;
            }
            props.notify &&
              props.notify(kind === 'start' ? '已生成待开请求，工作台会自动开新会话并预填提示词' : '已忽略这一轮');
            // 只动闭环：刷共享 /loop/state（闭环胶囊）+ 角标；待办状态没变，本页列表不必重查
            loopData.reloadLoop();
            if (props.reloadShared) props.reloadShared('loop');
            if (props.reload) props.reload();
          })
          .catch(function (error) {
            setLoopBusy('');
            writeError(error);
          });
      };

      var setStatus = function (item, status) {
        if (!item || !item.id) return;
        var gen = patchTodo(item.id, {
          status: status,
          done: status === 'done',
          completedAt: status === 'done' ? new Date().toISOString() : '',
        });
        // 完成时同步把源消息标成已处理（可关），由服务端 syncMessage 统一处理
        api('/todos/update', { id: item.id, status: status, syncMessage: status === 'done' && syncDone })
          .then(function (result) {
            var refresh = afterWrite(result, { scope: 'status' });
            if (!refresh) {
              // 服务端拒绝：回滚乐观态
              clearTodoPatch(item.id, gen);
              return false;
            }
            settlePatch(item.id, gen);
            return refresh.then(function (ok) {
              // 没刷成（网络/接口错）就保留乐观态，等下一次刷新自愈，别闪回旧状态
              if (ok) clearTodoPatch(item.id, gen);
              return true;
            });
          })
          .catch(function (error) {
            clearTodoPatch(item.id, gen);
            writeError(error);
          });
      };

      var remove = function (item) {
        if (!item || !item.id) return;
        var gen = patchTodo(item.id, { _deleted: true });
        setSelTodo(function (prev) {
          return prev === item.id ? '' : prev;
        });
        api('/todos/delete', { id: item.id })
          .then(function (result) {
            var refresh = afterWrite(result, { scope: 'remove' });
            if (!refresh) {
              clearTodoPatch(item.id, gen);
              return false;
            }
            settlePatch(item.id, gen);
            if (item.source && item.source.messageId) {
              // 删掉自动建的待办 = 一次纠正信号：告诉分析器这类消息别再建待办
              api('/feishu/triage/correct', { messageId: item.source.messageId, dropTodo: true, todoTitle: item.text || '' }).catch(function () {});
            }
            return refresh.then(function (ok) {
              if (ok) clearTodoPatch(item.id, gen);
              return true;
            });
          })
          .catch(function (error) {
            clearTodoPatch(item.id, gen);
            writeError(error);
          });
      };

      // 详情面板字段（优先级/截止）同样乐观：先改本地再写，失败回滚
      var updateField = function (item, patch) {
        if (!item || !item.id) return;
        var gen = patchTodo(item.id, patch);
        api('/todos/update', Object.assign({ id: item.id }, patch))
          .then(function (result) {
            var refresh = afterWrite(result, { scope: 'status' });
            if (!refresh) {
              clearTodoPatch(item.id, gen);
              return false;
            }
            settlePatch(item.id, gen);
            return refresh.then(function (ok) {
              if (ok) clearTodoPatch(item.id, gen);
              return true;
            });
          })
          .catch(function (error) {
            clearTodoPatch(item.id, gen);
            writeError(error);
          });
      };

      var add = function () {
        var text = draft.trim();
        if (!text) return;
        setDraft('');
        api('/todos/create?source=workbench' + businessQuery(props.moduleFilter), { text: text })
          .then(function (result) {
            afterWrite(result, { scope: 'create' });
          })
          .catch(writeError);
      };

      var today = new Date().toISOString().slice(0, 10);
      var weekEnd = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
      var moduleFilter = props.moduleFilter || '';
      // 服务端行 + 乐观 patch 叠加；删除的（_deleted）直接不进列表
      var pagedFiltered = (todoState.rows || [])
        .map(todoRowWithPatch)
        .filter(Boolean);
      var todoPageSafe = todoState.page || 0;
      var filteredTotal = todoState.total || 0;
      // 视图标签计数：服务端 viewCounts（和 rowsForView 同口径）
      var countOf = function (key) {
        var counts = todoState.viewCounts || {};
        return Number(counts[key] || 0);
      };
      // 待办列表数据；详情面板/看板兜底用
      var todos = pagedFiltered;
      // 默认打开第一条：本页有数据且当前没选中/选中的不在本页（跳转未命中）时自动选第一条
      useEffect(function () {
        if (props.moduleFilter === undefined) return;
        if (!todos.length) return;
        if (selTodo && todos.some(function (row) { return row.id === selTodo; })) return;
        var first = todos[0].id;
        if (first && first !== selTodo) setSelTodo(first);
      }, [todos[0] && todos[0].id, selTodo]);
      // 看板列取「全部视图」的一页（已含 open+done，cancelled 单列）
      var boardRows = pagedFiltered.filter(function (row) {
        return row.status !== 'cancelled';
      });
      // 分类/业务线下拉计数：服务端 facet（基准 = 当前视图，与旧版 viewRows 一致）
      var todoCatCounts = todoState.catCounts || {};
      var todoBizCounts = todoState.bizCounts || {};
      var viewRowsLen = todoState.catTotal || 0;
      var doneTotalCount = todoState.doneTotal || 0;
      var bizLabels = Object.keys(todoBizCounts).sort(function (a, b) { return String(a).localeCompare(String(b), 'zh-CN'); });
      var todoListLoading = todoState.status === 'loading';
      var todoListError = todoState.error || '';
      // 工具栏下拉统一样式（与消息视图共用一份）
      var toolSelectStyle = TOOL_SELECT_STYLE();

      var dedupeBusy = useRef(false);
      var dedupeRun = function () {
        if (dedupeBusy.current) return;
        dedupeBusy.current = true;
        props.notify && props.notify('AI 正在分析重复待办…');
        api('/todos/dedupe', {})
          .then(function (json) {
            dedupeBusy.current = false;
            if (json && json.ok) props.notify && props.notify(json.merged ? '已合并 ' + json.merged + ' 组同事项待办，优先级已提升' : '没发现同事项待办');
            else props.notify && props.notify('合并失败：' + String((json && json.error) || '未知错误'));
            // 合并会重写待办、可能带走事项归属：共享 items/loop 也刷一遍，别等下一次轮询
            if (props.reloadShared) props.reloadShared(['items', 'loop']);
            if (props.reload) props.reload();
            if (todoRefreshRef.current) todoRefreshRef.current();
          })
          .catch(function (error) {
            dedupeBusy.current = false;
            props.notify && props.notify(String((error && error.message) || error));
          });
      };

      // 处理完的待办不消失：其他视图底部给一条「已完成 N 条，点这里看」的入口
      var doneFooter =
        mode === 'list' && view !== 'all' && view !== 'done' && doneTotalCount
          ? h(
              'div',
              {
                onClick: function () {
                  setView('done');
                },
                style: {
                  marginTop: 8,
                  padding: '7px 10px',
                  borderRadius: 8,
                  background: DC.card,
                  border: '1px dashed ' + DC.soft,
                  fontSize: 11,
                  color: DC.dim,
                  cursor: 'pointer',
                  display: 'flex',
                  gap: 6,
                  alignItems: 'center',
                },
              },
              h('span', { style: { color: DC.ok } }, '✓'),
              h('span', null, '已完成 ' + doneTotalCount + ' 条'),
              h('span', { style: { color: DC.dimmer } }, '· 只是状态变了，记录都在这，点这里查看'),
            )
          : null;

      var boardColumns = [        ['todo', '待处理'],
        ['doing', '进行中'],
        ['done', '已完成'],
      ];

      // 列表体：先给加载/错误态，再给本页内容；总数与页码来自服务端
      var listBody =
        mode === 'list'
          ? h(
              'div',
              // 列表自己滚动：flex 撑满剩余高度 + minHeight:0，overflowY 才真的生效（原来 overflow:hidden 会把后面的待办裁掉）
              { style: { flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: 10, boxSizing: 'border-box' } },
              todoListError
                ? h(LoadErrorState, {
                    title: '待办列表读不出来',
                    message: todoListError,
                    onRetry: function () { loadTodos(false); },
                    retryHint: '重查当前页 /todos/list',
                  })
                : todoListLoading && !pagedFiltered.length
                  ? h(LoadingBlock, { label: '正在读这一页待办…', rows: 4 })
                  : pagedFiltered.length
                ? (function () {
                    // 和消息同一套分类：外层消息分类（色点+名称），内层再按日期分组。
                    var dateGroups = function (rows) {
                      var groups = [];
                      var indexOf = {};
                      for (var gi = 0; gi < rows.length; gi++) {
                        var row = rows[gi];
                        var rowDone = row.status === 'done' || row.done;
                        var stamp = stampOf(rowDone ? row.completedAt || row.updatedAt : row.createdAt);
                        var label = dateGroupLabel(stamp);
                        if (indexOf[label] === undefined) {
                          indexOf[label] = groups.length;
                          groups.push({ label: label, rows: [] });
                        }
                        groups[indexOf[label]].rows.push(row);
                      }
                      return groups.map(function (group) {
                        return h(
                          'div',
                          { key: group.label },
                          h(
                            'div',
                            {
                              style: {
                                padding: '6px 10px 3px',
                                fontSize: 9.8,
                                letterSpacing: 0.5,
                                color: DC.dimmer,
                                display: 'flex',
                                gap: 6,
                                alignItems: 'center',
                              },
                            },
                            h('span', { style: { fontWeight: 600 } }, group.label),
                            h('span', null, group.rows.length + ' 条'),
                          ),
                          group.rows.map(function (item) {
                            return h(TodoLine, { key: item.id, item: item, onStatus: setStatus, onDelete: remove, onOpenMessage: props.onOpenMessage, onSelect: function () { setSelTodo(selTodo === item.id ? '' : item.id); }, selected: selTodo === item.id, loopAction: loopByTodo[item.id] || null, loopBusy: !!loopBusy, onLoopStart: function (row, action) { runLoop('start', row, action); }, onLoopDismiss: function (row, action) { runLoop('dismiss', row, action); } });
                          }),
                        );
                      });
                    };
                    var catGroups = [];
                    CAT_ORDER.forEach(function (ck) {
                      var rows = pagedFiltered.filter(function (row) {
                        return (row.cat || 'other') === ck;
                      });
                      if (rows.length) catGroups.push({ key: ck, rows: rows });
                    });
                    if (!catGroups.length) return dateGroups(pagedFiltered);
                    return catGroups.map(function (cg) {
                      return h(
                        'div',
                        { key: cg.key },
                        h(
                          'div',
                          {
                            style: {
                              padding: '8px 10px 5px',
                              fontSize: 10.4,
                              letterSpacing: 0.5,
                              color: DC.dim,
                              background: DC.soft,
                              display: 'flex',
                              gap: 6,
                              alignItems: 'center',
                            },
                          },
                          h('span', { style: { width: 7, height: 7, borderRadius: 999, background: catColor(cg.key) } }),
                          h('span', { style: { fontWeight: 700 } }, categoryLabel(cg.key)),
                          h('span', { style: { color: DC.dimmer } }, cg.rows.length + ' 条'),
                        ),
                        dateGroups(cg.rows),
                      );
                    });
                  })()
                : h('div', { style: { padding: 16, fontSize: 11.5, color: DC.dimmer } }, '这个视图里没有待办'),
              doneFooter,
            )
          : h(
              'div',
              // 看板同样自己滚：撑满剩余高度再 overflowY，列多了才能往下翻
              { style: { flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden', display: 'flex', gap: 10, alignItems: 'flex-start' } },
              boardColumns.map(function (column) {
                // 看板取「全部视图」的一页（服务端已按模块过滤），再用和列表一致的 done 判定
                var items = boardRows.filter(function (row) {
                  var isDone = (row.status === 'done' || row.done) && row.status !== 'cancelled';
                  var s = isDone ? 'done' : row.status === 'cancelled' ? 'cancelled' : row.status || 'todo';
                  return s === column[0];
                });
                return h(
                  'div',
                  { key: column[0], style: { flex: 1, minWidth: 0, background: DC.card, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: 10, padding: 8 } },
                  h(
                    'div',
                    { style: { fontSize: 11, color: DC.dimmer, display: 'flex', gap: 6, marginBottom: 6 } },
                    h('span', null, column[1]),
                    h('span', { style: { opacity: 0.7 } }, String(items.length)),
                  ),
                  items.length
                    ? items.map(function (item) {
                        return h(TodoLine, { key: item.id, item: item, onStatus: setStatus, onDelete: remove, onOpenMessage: props.onOpenMessage, onSelect: function () { setSelTodo(selTodo === item.id ? '' : item.id); }, selected: selTodo === item.id, loopAction: loopByTodo[item.id] || null, loopBusy: !!loopBusy, onLoopStart: function (row, action) { runLoop('start', row, action); }, onLoopDismiss: function (row, action) { runLoop('dismiss', row, action); } });
                      })
                    : h('div', { style: { fontSize: 10.5, color: DC.dimmer, padding: 4 } }, '空'),
                );
              }),
            );

      var dsec = function (label, node) {
        return h('div', { style: { marginTop: 12 } }, h('div', { style: { fontSize: 10.2, color: DC.dimmer, letterSpacing: 0.6, marginBottom: 4 } }, label), node);
      };
      // 相似历史经验：只在详情面板打开一条待办时按需查一次（不随列表行发多余请求）。
      // 文案参数用 id + summary：text 走服务端语义，id 用于切换待办时取消过期结果。
      var [relatedExp, setRelatedExp] = useState({ todoId: '', status: 'idle', rows: [], error: '' });
      // 连点两条待办时旧请求可能后到：只用「当前最新待办」的结果，避免把 A 的经验显示在 B 下面
      var relatedReqRef = useRef('');
      useEffect(
        function () {
          if (!selTodo) {
            relatedReqRef.current = '';
            setRelatedExp({ todoId: '', status: 'idle', rows: [], error: '' });
            return;
          }
          var hit = null;
          todos.forEach(function (r) {
            if (r.id === selTodo) hit = r;
          });
          if (!hit && detailTodo && detailTodo.id === selTodo) hit = todoRowWithPatch(detailTodo);
          if (!hit) return;
          var text = String(hit.summary || hit.text || '').trim();
          if (!text) {
            relatedReqRef.current = '';
            setRelatedExp({ todoId: selTodo, status: 'ready', rows: [], error: '' });
            return;
          }
          var target = selTodo;
          relatedReqRef.current = target;
          setRelatedExp({ todoId: target, status: 'loading', rows: [], error: '' });
          api('/experience/related?todoId=' + encodeURIComponent(target) + '&text=' + encodeURIComponent(text.slice(0, 200)) + '&limit=3' + businessQuery(props.moduleFilter))
            .then(function (payload) {
              if (relatedReqRef.current !== target) return;
              setRelatedExp({
                todoId: target,
                status: 'ready',
                rows: payload && Array.isArray(payload.rows) ? payload.rows : [],
                error: '',
              });
            })
            .catch(function (error) {
              if (relatedReqRef.current !== target) return;
              // 经验库不可用只在这个小卡片里提示，不打断待办详情
              setRelatedExp({ todoId: target, status: 'error', rows: [], error: String((error && error.message) || error) });
            });
        },
        [selTodo, detailTodo],
      );
      var detailPanel = (function () {
        var item = null;
        todos.forEach(function (r) {
          if (r.id === selTodo) item = r;
        });
        // 当前页没有这条（从消息/事项跳过来、或翻页后）：用按 id 补读的结果（同样叠乐观 patch）
        if (!item && detailTodo && detailTodo.id === selTodo) item = todoRowWithPatch(detailTodo);
        if (!item) return null;
        var ctx = [];
        var srcQuote = null;
        if (item.source && item.source.messageId && todoChatCtx.chatId === String(item.source.chatId || '')) {
          var idx = -1;
          todoChatCtx.rows.forEach(function (m, i) {
            if (m.id === item.source.messageId) {
              idx = i;
              if (m.quote) srcQuote = m.quote;
            }
          });
          if (idx >= 0) ctx = todoChatCtx.rows.slice(Math.max(0, idx - 3), idx + 4);
        }
        var due2 = dueLabel(item.due);
        var action = loopByTodo[item.id];
        var report = action && action.report;
        var status = loopMeta(action ? action.state : item.done ? 'sent' : 'notified', action);
        var metaBits = [
          item.source && item.source.senderName,
          item.source && item.source.chatName && item.source.chatName !== (item.source && item.source.senderName) ? item.source.chatName : '',
          item.createdAt ? clockOf(item.createdAt) : '',
        ].filter(Boolean);
        // 主操作按闭环状态决定（参考 QHR：一个主按钮 + 少量次操作）
        var primaryBtn = action && action.sessionId && props.openSession
          ? h(GhostButton, { onClick: function () { props.openSession(action.sessionId); } }, '打开会话')
          : !item.done && item.status !== 'cancelled' && (!action || action.state === 'notified' || action.state === 'dismissed')
            ? h(GhostButton, { disabled: !!loopBusy, onClick: function () { runLoop('start', item, action); } }, '开始处理')
            : null;
        var statusButtons = h(
          'div',
          { style: { display: 'flex', gap: 4 } },
          ['todo', 'doing', 'done', 'cancelled'].map(function (st) {
            var active = (item.status || (item.done ? 'done' : 'todo')) === st;
            var label = st === 'todo' ? '待处理' : st === 'doing' ? '进行中' : st === 'done' ? '已完成' : '已取消';
            return h('button', {
              key: st,
              onClick: function () { setStatus(item, st); },
              style: {
                flex: 1, fontSize: 11, padding: '4px 0', borderRadius: 6,
                border: '1px solid ' + (active ? DC.accent : DC.soft),
                background: active ? DC.accentSoft : 'transparent',
                color: active ? DC.accent : DC.dim, cursor: 'pointer',
                transition: 'background 120ms ease, color 120ms ease',
              },
            }, label);
          }),
        );
        var overviewBody = h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
          statusButtons,
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 11, color: DC.dimmer } }, '优先级'),
            h('select', {
              value: item.priority || 'P2',
              onChange: function (e) { updateField(item, { priority: e.target.value }); },
              style: { fontSize: 11, background: DC.card2, color: DC.dim, border: '1px solid ' + DC.border, borderRadius: 6, padding: '2px 6px', cursor: 'pointer' },
            }, h('option', { value: 'P0' }, 'P0'), h('option', { value: 'P1' }, 'P1'), h('option', { value: 'P2' }, 'P2')),
            h('span', { style: { fontSize: 11, color: DC.dimmer, marginLeft: 4 } }, '截止'),
            h('input', {
              type: 'date',
              value: item.due || '',
              onChange: function (e) { updateField(item, { due: e.target.value }); },
              style: { fontSize: 11, background: DC.card2, color: DC.dim, border: '1px solid ' + DC.border, borderRadius: 6, padding: '2px 6px', colorScheme: 'light dark', fontFamily: 'inherit' },
            }),
          ),
          dsec(
            '处理工作区',
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
              h(
                'select',
                {
                  value: item.workspaceId || '',
                  onChange: function (e) { updateField(item, { workspaceId: e.target.value, cwd: '' }); },
                  style: { fontSize: 11.5, background: DC.card2, color: DC.dim, border: '1px solid ' + DC.border, borderRadius: 6, padding: '4px 7px', cursor: 'pointer', fontFamily: 'inherit' },
                  title: '「发起处理」开会话落在这个工作区；空=跟随模块配置',
                },
                h('option', { value: '' }, '跟随模块（默认）'),
                wsOptions.map(function (w) { return h('option', { key: w.value, value: w.value, title: w.path || '' }, w.label); }),
                item.workspaceId && !wsOptions.some(function (w) { return w.value === item.workspaceId; })
                  ? h('option', { value: item.workspaceId }, item.workspaceId + '（工作区已不存在）')
                  : null,
              ),
              h(CwdInput, {
                value: item.cwd || '',
                placeholder: '或自定义文件夹路径（没选工作区时生效）',
                onCommit: function (v) { updateField(item, { cwd: v, workspaceId: '' }); },
              }),
              h('span', { style: { fontSize: 10.5, color: DC.dimmer, lineHeight: 1.5 } }, '选了工作区就以它为准；自定义文件夹只在没选工作区时生效；都不填则跟随模块配置。'),
            ),
          ),
          item.summary ? dsec('AI 摘要', h('div', { style: { fontSize: 12, color: DC.dim, lineHeight: 1.6 } }, item.summary)) : null,
          item.reason ? dsec('判断依据', h('div', { style: { fontSize: 11.6, color: DC.dimmer, lineHeight: 1.6 } }, item.reason)) : null,
          item.reply ? dsec('建议回复', h('div', { style: { fontSize: 12, color: DC.dim, lineHeight: 1.6 } }, item.reply)) : null,
          item.done && action && (action.answer || (action.report && action.report.conclusion))
            ? h('div', { className: 'aiw-ai', style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '8px 10px', borderRadius: 8, background: DC.aiBg, border: '1px solid ' + colorMix(DC.accent, 30) } },
                h('span', { style: { fontSize: 11.5, color: DC.dim, flex: 1, minWidth: 120 } }, '已完成。要把结论回复给原会话吗？'),
                h(GhostButton, {
                  active: true,
                  disabled: loopBusy === 'reply:' + item.id,
                  onClick: function () {
                    if (loopBusy) return;
                    setLoopBusy('reply:' + item.id);
                    api('/loop/reply-draft', { actionId: action.id, text: action.report ? action.report.conclusion : action.answer })
                      .then(function (result) {
                        setLoopBusy('');
                        if (!result || result.ok === false) { if (props.notify) props.notify((result && result.error) || '生成草稿失败'); return; }
                        if (props.notify) props.notify('已生成回复草稿，可在消息页「草稿」里发给飞书');
                      })
                      .catch(function (error) { setLoopBusy(''); if (props.notify) props.notify(String((error && error.message) || error)); });
                  },
                }, loopBusy === 'reply:' + item.id ? '生成中…' : '生成回复草稿'))
            : null,
          h(GhostButton, { tone: 'danger', onClick: function () { remove(item); setSelTodo(''); }, title: '删除这条待办' }, '删除待办'),
        );
        var aiBody = report || (action && action.answer)
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
              h('div', { style: { fontSize: 12.4, color: DC.text, lineHeight: 1.7, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', background: DC.card2, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: 9, padding: '10px 12px' } }, report ? report.conclusion : action.answer),
              report && report.evidence && report.evidence.length
                ? dsec('证据', h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5 } }, report.evidence.map(function (e, i) {
                    return h('div', { key: i, style: { fontSize: 11.6, color: DC.dim, background: DC.card2, borderRadius: 8, padding: '6px 9px', lineHeight: 1.5 } },
                      h('div', null, e.claim),
                      h('div', { style: { fontSize: 10.5, color: DC.dimmer, marginTop: 2 } }, e.source));
                  })))
                : null,
              report && report.questions && report.questions.length
                ? dsec('待确认问题', h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5 } }, report.questions.map(function (q, i) {
                    return h('div', { key: i, style: { fontSize: 11.6, color: q.blocking ? DC.warn : DC.dim, background: DC.card2, borderRadius: 8, padding: '6px 9px', lineHeight: 1.5 } }, (q.blocking ? '阻塞 · ' : '') + q.question);
                  })))
                : null,
              action
                ? h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', paddingTop: 6, borderTop: '1px solid ' + DC.rowLine } },
                    h(GhostButton, {
                      active: true,
                      disabled: loopBusy === 'reply:' + item.id,
                      title: '把这条结论变成草稿，编辑后以你的身份发回原会话',
                      onClick: function () {
                        if (loopBusy) return;
                        setLoopBusy('reply:' + item.id);
                        api('/loop/reply-draft', { actionId: action.id, text: report ? report.conclusion : action.answer })
                          .then(function (result) {
                            setLoopBusy('');
                            if (!result || !result.ok) { if (props.notify) props.notify((result && result.error) || '生成草稿失败'); return; }
                            if (props.notify) props.notify('已生成回复草稿，可在消息页「草稿」里发给飞书');
                          })
                          .catch(function (error) { setLoopBusy(''); if (props.notify) props.notify(String((error && error.message) || error)); });
                      },
                    }, loopBusy === 'reply:' + item.id ? '生成中…' : '生成回复草稿'),
                    action.state === 'review'
                      ? h(GhostButton, {
                          active: true,
                          disabled: loopBusy === 'send:' + item.id,
                          title: '与飞书卡片「已处理 / 使用AI回答」同语义：把答复发回原会话，待办标完成',
                          onClick: function () {
                            if (loopBusy) return;
                            if (!window.confirm('确认把这条答复发回原会话？')) return;
                            setLoopBusy('send:' + item.id);
                            api('/loop/send' + businessQuery(props.moduleFilter), { actionId: action.id })
                              .then(function (result) {
                                setLoopBusy('');
                                if (!result || result.ok === false) { if (props.notify) props.notify((result && result.error) || '发送失败'); return; }
                                if (props.notify) props.notify('已发回原会话');
                                loopData.reloadLoop();
                                if (props.reloadShared) props.reloadShared('loop');
                                if (props.reload) props.reload();
                              })
                              .catch(function (error) { setLoopBusy(''); if (props.notify) props.notify(String((error && error.message) || error)); });
                          },
                        }, loopBusy === 'send:' + item.id ? '发送中…' : '发送答复')
                      : null,
                    h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, '草稿发出时默认使用你的飞书身份，未登录则用机器人身份'))
                : null,
            )
          : h(DarkEmptyState, { title: '还没有 AI 分析结果', hint: action ? '会话还没产出结论，点「打开会话」继续' : '点「开始处理」发起 AI 分析' });
        var sourceBody = h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
          item.source && item.source.quote
            ? dsec('来源消息', h('div', null,
                srcQuote ? h(QuoteBlock, { quote: srcQuote, limit: 200 }) : null,
                h('div', { style: { fontSize: 12, color: DC.dim, lineHeight: 1.6, background: DC.card2, borderRadius: 8, padding: '8px 10px' } }, item.source.quote),
                h('div', { style: { display: 'flex', gap: 8, marginTop: 6, fontSize: 10.5, color: DC.dimmer, flexWrap: 'wrap', alignItems: 'center' } },
                  item.source.senderName ? h('span', null, item.source.senderName) : null,
                  item.source.chatName && item.source.chatName !== item.source.senderName ? h('span', null, item.source.chatName) : null,
                  item.source.time ? h('span', null, new Date(item.source.time).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })) : null,
                  item.source.messageId && props.onOpenMessage ? h(GhostButton, { onClick: function () { props.onOpenMessage(item.source.messageId); } }, '定位消息') : null,
                  item.source.link ? h(GhostButton, { onClick: function () { openUrl(item.source.link); } }, '打开飞书 ↗') : null,
                ),
              ))
            : null,
          (item.sources || []).length
            ? dsec('其他来源（同事项合并 ' + item.sources.length + ' 条）', h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5 } }, item.sources.map(function (s, i) {
                return h('div', { key: i, style: { fontSize: 11.6, color: DC.dim, background: DC.card2, borderRadius: 8, padding: '6px 9px', lineHeight: 1.5, display: 'flex', gap: 6, alignItems: 'center' } },
                  h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, (s.senderName || '？') + '：' + String(s.quote || '').slice(0, 80)),
                  s.messageId && props.onOpenMessage ? h(GhostButton, { onClick: function () { props.onOpenMessage(s.messageId); } }, '定位') : null,
                );
              })))
            : null,
          ctx.length
            ? dsec('同会话上下文', h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5 } }, ctx.map(function (m) {
                return h('div', { key: m.id, style: { fontSize: 11.6, color: m.id === item.source.messageId ? DC.accent : DC.dim, background: DC.card2, borderRadius: 8, padding: '6px 9px', lineHeight: 1.5 } },
                  m.quote ? h(QuoteBlock, { quote: m.quote, limit: 100 }) : null,
                  h('span', { style: { color: DC.dimmer } }, (m.senderName || '？') + '：'),
                  String(m.text || '').slice(0, 120),
                );
              })))
            : null,
          !(item.source && item.source.quote) && !(item.sources || []).length && !ctx.length
            ? h(DarkEmptyState, { title: '没有来源信息', hint: '这条待办是手动建的，没有关联飞书消息' })
            : null,
        );
        var expBody = h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          h(GhostButton, {
            onClick: function () {
              setSaveExpOpen(true);
            },
            title: '把这条待办的可复用处理沉淀成经验卡',
            style: { alignSelf: 'flex-start' },
          }, '收藏为经验'),
          relatedExp.status === 'loading'
          ? h('div', { style: { fontSize: 11.5, color: DC.dimmer } }, '正在找相似经验…')
          : relatedExp.status === 'error'
            ? h('div', { style: { fontSize: 11.5, color: DC.dimmer } }, '经验库暂时读不出来：' + relatedExp.error)
            : !relatedExp.rows.length
              ? h(DarkEmptyState, { title: '没有找到相似的历史经验', hint: '处理完并验收后，这条会沉淀进经验库' })
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5 } }, relatedExp.rows.map(function (exp) {
                  return h('button', {
                    key: exp.id,
                    onClick: function () { if (props.goExperience) props.goExperience(exp.id); },
                    title: '在经验库打开这条经验',
                    style: { display: 'flex', flexDirection: 'column', gap: 2, width: '100%', textAlign: 'left', border: DC.edgeW + 'px solid ' + DC.cardEdge, background: DC.card2, borderRadius: 8, padding: '6px 9px', cursor: 'pointer', color: DC.text, fontFamily: 'inherit' },
                  },
                    h('span', { style: { fontSize: 11.8, fontWeight: 600, lineHeight: 1.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, exp.title || '(没标题)'),
                    h('span', { style: { fontSize: 10.5, color: DC.dimmer, display: 'flex', gap: 6, flexWrap: 'wrap' } },
                      h(Pill, { color: DC.running }, exp.module || 'general'),
                      h(Pill, { color: DC.dim }, categoryLabel(exp.category)),
                      Number(exp.recur_count) > 1 ? h(Pill, { color: DC.accent }, '复发 ×' + exp.recur_count) : null,
                    ),
                  );
                }),
          ),
        );
        var tabDefs = [['overview', '概览'], ['ai', 'AI 结果'], ['source', '来源'], ['exp', '经验']];
        var tabBody = detailTab === 'ai' ? aiBody : detailTab === 'source' ? sourceBody : detailTab === 'exp' ? expBody : overviewBody;
        var saveDialog = saveExpOpen
          ? h(SaveExperienceDialog, {
              moduleId: props.moduleFilter,
              notify: props.notify,
              close: function () { setSaveExpOpen(false); },
              onSaved: function () {
                setSaveExpOpen(false);
                if (props.notify) props.notify('经验已保存，可在「经验」页查看');
              },
              seed: {
                title: (item.text || '').slice(0, 100),
                symptom: [item.summary, item.source && item.source.quote ? '来源：' + String(item.source.quote).slice(0, 300) : ''].filter(Boolean).join('\n\n'),
                rootCause: item.reason || (report && report.conclusion) || (action && action.answer ? String(action.answer).slice(0, 800) : ''),
                steps: '',
              },
            })
          : null;
        return h(
          'div',
          { className: 'aiw-sec aiw-card', style: DETAIL_PANEL_STYLE() },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'flex-start', gap: 8 } },
            h('span', { style: { width: 3, alignSelf: 'stretch', borderRadius: 2, background: catColor(item.cat || 'other'), flex: '0 0 auto' } }),
            h('div', { style: Object.assign({ flex: 1, minWidth: 0 }, DETAIL_TITLE_STYLE()) }, item.text || '（无标题）'),
            h(GhostButton, { onClick: function () { setSelTodo(''); } }, narrow ? '‹ 返回列表' : '关闭'),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
            h(Pill, { text: status.label, color: status.color }),
            h(Pill, { text: categoryLabel(item.cat || 'other'), color: catColor(item.cat || 'other') }),
            h(Pill, { text: item.bizLabel || '通用', color: DC.dimmer }),
            item.priority ? h(Pill, { text: item.priority, color: item.priority === 'P0' ? DC.error : DC.warn }) : null,
            due2.text ? h(Pill, { text: due2.text, color: due2.color }) : null,
          ),
          metaBits.length ? h('div', { style: DETAIL_META_STYLE() }, metaBits.join(' · ')) : null,
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            primaryBtn,
            !item.done && item.status !== 'cancelled'
              ? h(GhostButton, { onClick: function () { setStatus(item, 'done'); } }, '标记完成')
              : null,
            action && (action.state === 'notified' || action.state === 'opening' || action.state === 'running' || action.state === 'review')
              ? h(GhostButton, { onClick: function () { runLoop('dismiss', item, action); }, disabled: !!loopBusy }, '忽略')
              : null,
          ),
          h(DetailTabs, { tabs: tabDefs, active: detailTab, onChange: setDetailTab }),
          h('div', { style: { flex: 1, minHeight: 0 } }, tabBody),
          saveDialog,
        );
      })();

      return h(
        'div',
        { style: { display: 'flex', minHeight: 0, minWidth: 0, flex: 1, overflow: 'hidden' } },
        h(
          'div',
          { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0, padding: '4px 0 0 14px' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', rowGap: 6, flex: '0 0 auto' } },
          h(
            'select',
            {
              value: catF,
              onChange: function (ev) { setCatF(ev.target.value); },
              title: '按分类筛选待办',
              style: toolSelectStyle,
            },
            h('option', { key: 'all', value: '' }, '全部分类 ' + viewRowsLen),
            CAT_ORDER.map(function (ck) {
              var n = todoCatCounts[ck] || 0;
              return h('option', { key: ck, value: ck }, categoryLabel(ck) + ' ' + n);
            }),
          ),
          !props.moduleFilter && bizLabels.length
            ? h(
                'select',
                {
                  value: bizF,
                  onChange: function (ev) { setBizF(ev.target.value); },
                  title: '按业务线筛选待办',
                  style: toolSelectStyle,
                },
                h('option', { key: 'allbiz', value: '' }, '全部业务线 ' + viewRowsLen),
                bizLabels.map(function (bk) {
                  return h('option', { key: bk, value: bk }, bk + ' ' + (todoBizCounts[bk] || 0));
                }),
              )
            : null,
          h(TextInput, {
            value: query,
            placeholder: '搜待办标题、AI 摘要…',
            onChange: function (value) { setQuery(value); },
            style: { flex: '1 1 150px', minWidth: 0, fontSize: 11.5 },
          }),
          TODO_VIEWS.map(function (item) {
            var active2 = view === item[0];
            var n2 = countOf(item[0]);
            return h(
              'button',
              {
                key: item[0],
                onClick: function () { setView(item[0]); },
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 5,
                  fontSize: 12,
                  padding: '5px 12px',
                  borderRadius: 999,
                  cursor: 'pointer',
                  border: '1px solid ' + (active2 ? colorMix(DC.accent, 40) : DC.soft),
                  background: active2 ? DC.accentSoft : 'transparent',
                  color: active2 ? DC.accent : DC.dim,
                },
              },
              item[1],
              h('span', { style: { fontSize: 10.5, color: active2 ? DC.accent : DC.dimmer } }, String(n2)),
            );
          }),
          h('div', { style: { flex: 1 } }),
          h(GhostButton, { onClick: dedupeRun, title: 'AI 分析未完成待办，同事项合并成一条并加急' }, '合并重复待办'),
          h(GhostButton, { onClick: function () { setMode(mode === 'list' ? 'board' : 'list'); } }, mode === 'list' ? '看板视图' : '列表视图'),
          h(
            'label',
            { style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 10.5, color: DC.dimmer } },
            h('input', {
              type: 'checkbox',
              checked: syncDone,
              onChange: function () { setSyncDone(!syncDone); },
            }),
            '完成时同步飞书消息',
          ),
        ),
        !countOf('todo') && !todoState.total
          ? countOf('done') || doneTotalCount
            ? h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '9px 12px', borderRadius: 10, border: '1px dashed ' + DC.soft, fontSize: 11.5, color: DC.dim, flex: '0 0 auto', minWidth: 0 } },
                h('span', { style: { color: DC.accent } }, '✓'),
                '没有未完成的待办 · 下面 ' + doneTotalCount + ' 条已完成记录',
                view !== 'done' ? h(GhostButton, { onClick: function () { setView('done'); } }, '只看已完成') : null,
              )
            : h(DarkEmptyState, { title: props.moduleFilter ? '这个模块还没有待办' : '待办清空了', hint: '飞书消息里 AI 提取的待办会出现在这里' })
          : null,
        h(
          'div',
          // 父行拉伸到剩余高度：里面的 listBody 才有确定高度可滚，别用 flex-start 让列表被内容撑高后裁掉
          { ref: wrapRef, style: { display: 'flex', gap: 14, minHeight: 0, flex: 1, alignItems: 'stretch', overflow: 'hidden' } },
          h('div', { style: { flex: narrow ? '1 1 auto' : '0 0 ' + listW + 'px', minWidth: 0, minHeight: 0, display: narrow && detailPanel ? 'none' : 'flex', flexDirection: 'column', gap: 10, overflow: 'hidden' } },
        listBody,
        mode === 'list'
          ? h('div', { style: { flex: '0 0 auto' } }, h(Pager, { page: todoPageSafe, total: filteredTotal, size: 30, onPage: setTodoPage }))
          : h('div', { style: { flex: '0 0 auto' } }, h(Pager, { page: todoPageSafe, total: filteredTotal, size: 100, onPage: setBoardPage })),
        h(
          'div',
          { style: { display: 'flex', gap: 6, alignItems: 'center', flex: '0 0 auto' } },
          h(TextInput, {
            value: draft,
            placeholder: '加一条待办，回车保存',
            onChange: function (value) { setDraft(value); },
            onKeyDown: function (event) {
              if (event.key === 'Enter') add();
            },
            style: { flex: 1 },
          }),
          h(GhostButton, { onClick: add }, '添加'),
        ),
        ),
        !narrow && detailPanel
          ? h('div', {
              onMouseDown: onSplitDown,
              title: '拖动调整列表宽度',
              style: { flex: '0 0 6px', cursor: 'col-resize', background: 'transparent', borderRadius: 3, alignSelf: 'stretch' },
              onMouseEnter: function (e) { e.currentTarget.style.background = DC.soft; },
              onMouseLeave: function (e) { e.currentTarget.style.background = 'transparent'; },
            })
          : null,
        detailPanel || (!narrow && props.moduleFilter && mode === 'list' && todos.length ? h(DetailPlaceholder, { title: '点一条待办看详情', hint: '状态、AI 结果与来源都在这里' }) : null),
        ),
        ),
      );
    }

    // -------------------------------------------------------------- 我的笔记

    function NotesView(props) {
      var notes = props.data.notes || [];
      var [picked, setPicked] = useState(null);
      var [draftName, setDraftName] = useState('');
      var [content, setContent] = useState('');
      var [loaded, setLoaded] = useState(false);
      var [editing, setEditing] = useState(false);

      useEffect(
        function () {
          if (props.pendingNote) {
            open(props.pendingNote);
            if (props.onConsumedPending) props.onConsumedPending();
          }
        },
        [props.pendingNote],
      );

      var open = function (name) {
        api('/notes/get?name=' + encodeURIComponent(name))
          .then(function (json) {
            setPicked(json.name);
            setDraftName(json.name);
            setContent(json.content || '');
            setLoaded(true);
            setEditing(false);
          })
          .catch(function (error) {
            props.notify(error.message);
          });
      };

      var startNew = function () {
        setPicked('new');
        setDraftName('');
        setContent('');
        setLoaded(true);
        setEditing(true);
      };

      var save = function () {
        if (!draftName.trim()) {
          props.notify('给笔记起个名字');
          return;
        }
        api('/notes/save', { name: draftName, content: content })
          .then(function (json) {
            setPicked(json.name);
            props.reload();
            props.notify('存好了');
          })
          .catch(function (error) {
            props.notify(error.message);
          });
      };

      var remove = function (name) {
        api('/notes/delete', { name: name })
          .then(function () {
            if (picked === name) {
              setPicked(null);
              setLoaded(false);
            }
            props.reload();
          })
          .catch(function (error) {
            props.notify(error.message);
          });
      };

      return h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'stretch', minHeight: 480, minWidth: 0 } },
        h(
          'div',
          { className: 'aiw-card', style: { flex: '0 1 300px', minWidth: 220, display: 'flex', flexDirection: 'column', background: DC.card, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: DC.radius, overflow: 'hidden' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px', borderBottom: '1px solid ' + DC.rowLine } },
            h(IconNote, { size: 13, color: DC.accent }),
            h('span', { style: { fontSize: 13, fontWeight: 650, flex: 1 } }, '笔记'),
            h(Pill, { text: notes.length + ' 篇', color: DC.dimmer, size: 9.6 }),
            h(GhostButton, { onClick: startNew }, '+ 写一篇')),
          h('div', { className: 'aiw-stagger', style: { flex: 1, minHeight: 0, overflowY: 'auto' } },
            notes.length
              ? notes.map(function (note) {
                  var on = picked === note.name;
                  return h(
                    'button',
                    { key: note.name, type: 'button', className: 'aiw-row', onClick: function () { open(note.name); },
                      style: { '--c': on ? DC.accent : DC.dimmer, display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', background: on ? DC.accentSoft : 'transparent', border: 0, borderTop: '1px solid ' + DC.rowLine, padding: '8px 12px 8px 16px', cursor: 'pointer', color: DC.text, fontFamily: 'inherit' } },
                    h('span', { style: { flex: 1, minWidth: 0, fontSize: 12.2, fontWeight: on ? 650 : 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, note.name),
                    h('span', { style: { fontSize: 10, color: DC.dimmer, flex: '0 0 auto' } }, dayLabel(note.updatedAt)),
                  );
                })
              : h('div', { style: { padding: '14px 12px', fontSize: 11.5, color: DC.dimmer } }, '还一篇都没有')),
        ),
        h(
          'div',
          { className: 'aiw-card aiw-sec', style: { flex: '1 1 320px', minWidth: 260, display: 'flex', flexDirection: 'column', background: DC.card, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: DC.radius, overflow: 'hidden' } },
          loaded
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px', borderBottom: '1px solid ' + DC.rowLine, flexWrap: 'wrap' } },
                  h(IconNote, { size: 13, color: DC.accent }),
                  h('span', { style: { fontSize: 13, fontWeight: 650, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, editing ? '编辑' : (draftName || picked)),
                  picked && picked !== 'new' ? h(GhostButton, { onClick: function () { remove(picked); }, tone: 'danger' }, '删掉') : null,
                  h(GhostButton, { onClick: function () { setEditing(function (v) { return !v; }); } }, editing ? '阅读' : '编辑'),
                  editing ? h(GhostButton, { onClick: save, active: true }, '保存') : null),
                editing
                  ? h(TextInput, { value: draftName, placeholder: '笔记标题，会变成文件名', onChange: setDraftName, style: { width: '100%', boxSizing: 'border-box', margin: '10px 12px 0' } })
                  : null,
                editing
                  ? h('textarea', {
                      value: content,
                      onChange: function (event) { setContent(event.target.value); },
                      placeholder: '随便写。Markdown 格式，存在 ~/.dsh/ai-workbench/notes/ 下面。',
                      spellCheck: false,
                      style: { flex: 1, minHeight: 320, resize: 'none', fontSize: 12.5, lineHeight: 1.6, color: DC.text, background: DC.card2, border: 0, borderTop: '1px solid ' + DC.rowLine, padding: '12px 14px', outline: 'none', fontFamily: 'inherit', boxSizing: 'border-box', width: '100%' },
                    })
                  : h('div', { style: { flex: 1, minHeight: 320, overflowY: 'auto', background: DC.card2, padding: '12px 14px', boxSizing: 'border-box' } },
                      renderMarkdown(content || '（空笔记）')),
              )
            : h(DarkEmptyState, { title: '左边选一篇，或者右上角写一篇', hint: 'AI 踩过的坑、跑通的命令、结论，都值得记一笔' }),
        ),
      );
    }

    // -------------------------------------------------------------- 会话记录

    function SessionsView(props) {
      var sessions = props.sessions || [];
      var [keyword, setKeyword] = useState('');
      var [picked, setPicked] = useState(null);

      // 有些会话的标题是提示词本身（You are a … / 你是一个…），混在列表里很吵，默认收起来。
      var isBoilerplate = function (row) {
        var title = String(row.displayTitle || row.title || '').trim();
        return /^(you are (a|an)\b|act as\b|你是一个|你是一位|你是|扮演)/i.test(title);
      };
      var [hideBoiler, setHideBoiler] = useState(true);
      var boilerCount = sessions.filter(isBoilerplate).length;
      var shown = sessions.filter(function (row) {
        if (props.sessionFilter && String(row.id).indexOf(props.sessionFilter) !== 0) return false;
        if (hideBoiler && isBoilerplate(row)) return false;
        if (!keyword.trim()) return true;
        var text = [row.displayTitle, row.title, row.cwd].join(' ').toLowerCase();
        return text.indexOf(keyword.trim().toLowerCase()) >= 0;
      });

      // 时间维度分组：今天 / 昨天 / N 天前 / 月日，组内按更新时间倒序。
      var sorted = shown.slice().sort(function (a, b) {
        return stampOf(b.updatedAt) - stampOf(a.updatedAt);
      });
      var groupList = [];
      var groupIndex = {};
      for (var i = 0; i < sorted.length; i++) {
        var key = dateGroupLabel(stampOf(sorted[i].updatedAt));
        if (groupIndex[key] === undefined) {
          groupIndex[key] = groupList.length;
          groupList.push({ label: key, rows: [] });
        }
        groupList[groupIndex[key]].rows.push(sorted[i]);
      }
      var active = picked || (shown.length ? shown[0].id : null);
      var activeRow = null;
      for (var m = 0; m < shown.length; m++) {
        if (shown[m].id === active) activeRow = shown[m];
      }
      var activeCwd = (activeRow && activeRow.cwd) || '';

      return h(
        'div',
        { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(260px, 100%), 1fr))', gap: 12, alignItems: 'start' } },
        h(
          Card,
          {
            title: props.sessionFilter ? '本模块的处理会话' : '所有工作区的处理会话',
            icon: h(IconChat, { size: 13 }),
            extra: h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6 } },
              h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, shown.length),
              boilerCount
                ? h(
                    GhostButton,
                    {
                      onClick: function () {
                        setHideBoiler(!hideBoiler);
                      },
                      title: '标题是提示词本身的会话（模板/子任务）',
                    },
                    hideBoiler ? '模板 ' + boilerCount : '隐藏模板',
                  )
                : null,
            ),
          },
          h(TextInput, { value: keyword, placeholder: '搜对话标题或文件夹', onChange: setKeyword }),
          !shown.length
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start', padding: '14px 4px' } },
                h('span', { style: { fontSize: 12.5, fontWeight: 650, color: DC.text } }, '还没有处理会话'),
                h('span', { style: { fontSize: 11.5, color: DC.dimmer, lineHeight: 1.7 } }, '处理会话是闭环「去完成」时创建的 AI 工作会话。在待办里点「去完成」发起一条闭环，这里就会出现对应会话；不是 bug，只是还没跑过。'),
                props.onGoTodos ? h(GhostButton, { onClick: props.onGoTodos, active: true }, '去待办发起闭环') : null)
            : null,
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            groupList.map(function (group) {
              return h(
                'div',
                { key: group.label, style: { display: 'flex', flexDirection: 'column', gap: 1 } },
                h(
                  'div',
                  {
                    style: {
                      fontSize: 10.5,
                      color: DC.dimmer,
                      padding: '2px 4px',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                    },
                  },
                  h('span', { style: { fontWeight: 600, color: DC.dim } }, group.label),
                  h('span', {}, group.rows.length),
                ),
                group.rows.slice(0, 12).map(function (row) {
                  var selected = row.id === active;
                  return h(
                    'button',
                    {
                      key: row.id,
                      onClick: function () {
                        setPicked(row.id);
                      },
                      style: {
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        textAlign: 'left',
                        background: selected ? DC.accentSoft : 'transparent',
                        border: 'none',
                        borderRadius: 7,
                        padding: '4px 7px',
                        cursor: 'pointer',
                        color: selected ? DC.accent : DC.text,
                      },
                    },
                    h(
                      'span',
                      {
                        style: {
                          fontSize: 12,
                          flex: '1 1 auto',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          fontWeight: selected ? 600 : 400,
                        },
                      },
                      row.displayTitle || row.title || '没有标题',
                    ),
                    h('span', { style: { fontSize: 10, color: DC.dimmer, whiteSpace: 'nowrap', maxWidth: 90, overflow: 'hidden', textOverflow: 'ellipsis' } }, shortPath(row.cwd)),
                    h('span', { style: { fontSize: 10, color: DC.dimmer, whiteSpace: 'nowrap' } }, clockOf(row.updatedAt)),
                  );
                }),
                group.rows.length > 12
                  ? h('div', { style: { fontSize: 10, color: DC.dimmer, padding: '2px 7px' } }, '还有 ' + (group.rows.length - 12) + ' 条 · 用上面搜索找')
                  : null,
              );
            }),
          ),
        ),
        active ? h(SessionDigest, { sessionId: active, cwd: activeCwd, onOpenSession: props.openSession }) : h(DarkEmptyState, { title: '没有匹配的对话', hint: '换个关键词试试' }),
      );
    }

    function shortPath(path) {
      if (!path) return '';
      var parts = String(path).split(/[\\/]+/).filter(Boolean);
      if (parts.length <= 2) return path;
      return '…' + parts.slice(-2).join('/');
    }

    /** 一段对话的「干了啥」摘要；和会话里的工作台 tab 用同一套归纳逻辑。 */
    /** 对话事件源：用外壳 uiConversation 绑定拿对话快照；绑定解析放到 effect（不阻塞渲染、避免渲染期抛错）。 */
    function useSessionFeed(sessionId) {
      var [feed, setFeed] = useState({ source: SILENT, status: 'empty' });
      useEffect(function () {
        var resolved = { source: SILENT, status: 'empty' };
        try {
          var sessions = RUNTIME && RUNTIME.sessions;
          var uiConversation = RUNTIME && RUNTIME.uiConversation;
          if (sessionId && sessions && typeof sessions.binding === 'function' && uiConversation && typeof uiConversation.binding === 'function') {
            var binding = sessions.binding(sessionId);
            var conversation = binding ? uiConversation.binding(binding) : null;
            var snapshot = conversation && conversation.snapshot;
            if (snapshot && typeof snapshot.subscribe === 'function' && typeof snapshot.getSnapshot === 'function') {
              var cached;
              resolved = {
                source: {
                  subscribe: function (listener) {
                    return snapshot.subscribe(function () { cached = undefined; listener(); });
                  },
                  getSnapshot: function () {
                    if (cached === undefined) cached = snapshot.getSnapshot();
                    return cached;
                  },
                },
                status: 'ok',
              };
            }
          }
        } catch (error) {
          resolved = { source: SILENT, status: 'empty' };
        }
        setFeed(resolved);
      }, [sessionId]);
      return feed;
    }

    function SessionDigest(props) {
      var feed = useSessionFeed(props.sessionId);
      var snapshot = useSource(feed.source);
      var liveNodes = (snapshot && snapshot.eventNodes) || [];
      // 外壳只对「当前打开的会话」给实时快照；历史会话回落到宿主归档馈源 /session/events。
      var [archive, setArchive] = useState(null);
      // 换会话先清空：否则新会话的首屏会短暂显示上一个会话的记录/AI 归纳结果
      useEffect(
        function () {
          setArchive(null);
        },
        [props.sessionId],
      );
      useEffect(
        function () {
          if (liveNodes.length || !props.sessionId) return undefined;
          var alive = true;
          api('/session/events?sessionId=' + encodeURIComponent(props.sessionId))
            .then(function (res) {
              if (!alive) return;
              setArchive(res && res.ok && Array.isArray(res.nodes) ? res.nodes : []);
            })
            .catch(function () {
              if (alive) setArchive([]);
            });
          return function () {
            alive = false;
          };
        },
        [props.sessionId, liveNodes.length],
      );
      var allNodes = liveNodes.length ? liveNodes : archive || [];
      var cappedNodes = allNodes.length > 800;
      var nodes = cappedNodes ? allNodes.slice(-800) : allNodes;

      var turns = useMemo(
        function () {
          return buildTurns(nodes);
        },
        [nodes],
      );

      var dead = useMemo(
        function () {
          return deletedBasenames(turns);
        },
        [turns],
      );

      var stat = useMemo(
        function () {
          return summarize(turns, dead);
        },
        [turns, dead],
      );

      var [analysis, setAnalysis] = useState(null);
      var [analyzing, setAnalyzing] = useState(false);
      var [analysisErr, setAnalysisErr] = useState('');
      // 换会话时旧的 AI 归纳不能跟着显示（它是上一个会话的结论）
      useEffect(
        function () {
          setAnalysis(null);
          setAnalysisErr('');
          setAnalyzing(false);
        },
        [props.sessionId],
      );
      var runAnalysis = function () {
        if (analyzing) return;
        setAnalyzing(true);
        setAnalysisErr('');
        var transcript = turns.map(function (t) {
          var u = String(t.prompt || '').trim();
          var a = (t.texts || []).join(' ').trim();
          return (u ? '【用户】' + u : '') + (a ? '\n【助手】' + a.slice(0, 1500) : '');
        }).filter(Boolean).join('\n\n').slice(0, 24000);
        api('/session/analyze', { sessionId: props.sessionId, transcript: transcript, eventCount: allNodes.length })
          .then(function (r) {
            if (r && r.ok) setAnalysis(r.analysis);
            else setAnalysisErr((r && r.error) || '归纳失败');
          })
          .catch(function (e) { setAnalysisErr(String((e && e.message) || e)); })
          .finally(function () { setAnalyzing(false); });
      };

      if (feed.status === 'error') {
        return h(DarkEmptyState, { title: '这段对话读不出来', hint: String(feed.error || '') });
      }
      if (!nodes.length) {
        return h(DarkEmptyState, { title: '这段对话还没有记录', hint: '可能是空对话，或者记录还没加载出来' });
      }

      var cwd = props.cwd || '';
      var points = function (turn) {
        try {
          return featurePoints(turn) || [];
        } catch (error) {
          return [];
        }
      };

      var featureCount = 0;
      for (var fc = 0; fc < turns.length; fc += 1) {
        featureCount += points(turns[fc]).length;
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('span', { style: { fontSize: 12.5, color: DC.text, fontWeight: 600 } }, stat.turns + ' 轮 · 做了 ' + featureCount + ' 件事'),
          cappedNodes ? h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, '对话太长 · 只看最近 800 条记录') : null,
          h('span', { style: { fontSize: 11, color: DC.dimmer } }, stat.changedCount ? '动了 ' + stat.changedCount + ' 个文件' : '没改文件'),
          stat.failed ? h('span', { style: { fontSize: 11, color: DC.error } }, '失败 ' + stat.failed + ' 次') : null,
          h('span', { style: { flex: '1 1 auto' } }),
          h(
            GhostButton,
            { onClick: runAnalysis, title: 'AI 归纳这个会话：类型 / 总结 / 申请清单 / 进展 / 业务线' },
            analyzing ? '归纳中…' : analysis ? '重新归纳' : 'AI 归纳',
          ),
          props.onOpenSession
            ? h(
                GhostButton,
                {
                  onClick: function () {
                    props.onOpenSession(props.sessionId);
                  },
                },
                '打开这个对话',
              )
            : null,
        ),
        analysis
          ? h(
              'div',
              { className: 'aiw-ai', style: { background: DC.aiBg, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: DC.radius, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 } },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' } },
                h(Pill, { text: analysis.type || '其他', color: DC.accent }),
                h(Pill, { text: analysis.biz || '通用', color: DC.dimmer }),
                analysis.outcome ? h('span', { style: { fontSize: 11, color: DC.dim } }, analysis.outcome) : null,
              ),
              analysis.summary ? h('div', { style: { fontSize: 12, color: DC.text, lineHeight: 1.6 } }, analysis.summary) : null,
              analysis.requests && analysis.requests.length
                ? h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
                    h('div', { style: { fontSize: 10.5, color: DC.dimmer, fontWeight: 600 } }, '本会话的申请 / 请求（' + analysis.requests.length + '）'),
                    analysis.requests.map(function (req, i) {
                      return h('div', { key: 'req-' + i, style: { fontSize: 11.5, color: DC.dim, lineHeight: 1.5 } }, '· ' + req);
                    }),
                  )
                : null,
            )
          : null,
        analysisErr ? h('div', { style: { fontSize: 11, color: DC.error } }, analysisErr) : null,
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          turns.slice(-6).map(function (turn) {
            return h(
              'div',
              {
                key: 'digest-' + turn.index,
                style: {
                  background: DC.card,
                  border: DC.edgeW + 'px solid ' + DC.cardEdge,
                  borderRadius: DC.radius,
                  padding: rowPadY() + 'px 11px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                },
              },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 7 } },
                h(
                  'span',
                  {
                    style: {
                      fontSize: 10,
                      color: DC.accent,
                      background: DC.accentSoft,
                      borderRadius: 999,
                      padding: '1px 7px',
                      fontWeight: 600,
                    },
                  },
                  '第 ' + turn.index + ' 轮',
                ),
                h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, clockOf(turn.start)),
              ),
              turn.prompt
                ? h(
                    'div',
                    {
                      style: {
                        fontSize: 11.5,
                        color: DC.dim,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      },
                      title: turn.prompt,
                    },
                    '你说：' + clip(String(turn.prompt).replace(/\s+/g, ' ').trim(), 60),
                  )
                : null,
              points(turn).length
                ? h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
                    points(turn).map(function (line, i) {
                      return h(
                        'div',
                        { key: 'p' + i, style: { display: 'flex', gap: 6, fontSize: 11.5, color: DC.dim, lineHeight: 1.55 } },
                        h(
                          'span',
                          {
                            style: {
                              flex: '0 0 auto',
                              width: 14,
                              height: 14,
                              marginTop: 2,
                              borderRadius: 999,
                              background: DC.accentSoft,
                              color: DC.accent,
                              fontSize: 9,
                              fontWeight: 700,
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                            },
                          },
                          String(i + 1),
                        ),
                        h('span', { style: { minWidth: 0, wordBreak: 'break-word', overflowWrap: 'anywhere', color: DC.text } }, line),
                      );
                    }),
                  )
                : h('div', { style: { fontSize: 11.5, color: DC.dimmer } }, '这一轮只是在回答问题'),
            );
          }),
        ),
      );
    }

    // -------------------------------------------------------------- 经验库
    //
    // 闭环 sent 后自动沉淀的经验（文件在经验库根目录，索引在 workbench.db）。
    // 这一版是只读浏览 + 检索 + 标记过时/删除 + 根目录配置，编辑留给阶段 2。

    var EXP_CATEGORIES = [
      { key: 'bug', label: '报错故障' },
      { key: 'ask', label: '提问求助' },
      { key: 'need', label: '需求排期' },
      { key: 'notice', label: '通知同步' },
      { key: 'other', label: '其他' },
    ];

    function ExperienceView(props) {
      var notify = function (message) {
        if (props.notify) props.notify(message);
      };
      var [state, setState] = useState({
        status: 'loading',
        rows: [],
        total: 0,
        page: 0,
        pages: 0,
        root: (props.data && props.data.experienceRoot) || '',
        modules: (props.data && props.data.modules && props.data.modules.modules) || [], // moduleStore.read() 的 {modules:[...]}
        error: '',
      });
      var [moduleF, setModuleF] = useState('');
      var [categoryF, setCategoryF] = useState('');
      var [dateF, setDateF] = useState('');
      var [query, setQuery] = useState('');
      var [debounced, setDebounced] = useState('');
      var [page, setPage] = useState(0);
      var [picked, setPicked] = useState(null); // { id, title, content, path, folder, row }
      var [expWrapRef, expWrapWidth] = useMeasuredWidth();
      var expNarrow = expWrapWidth > 0 && expWrapWidth < 760;
      var [detailStatus, setDetailStatus] = useState('idle');
      var [feedback, setFeedback] = useState(null); // { kind, text }
      var [rootDraft, setRootDraft] = useState('');
      var [configOpen, setConfigOpen] = useState(false);
      var [busy, setBusy] = useState('');
      // 从「待办详情」的相似经验块跳过来时指定的经验 id：列表加载完自动打开它
      var [focusId, setFocusId] = useState(String(props.openId || ''));
      var alive = useRef(true);
      var seqRef = useRef(0);
      var pickedRef = useRef('');

      // 换筛选/敲字落定：回第一页
      useEffect(function () {
        setPage(0);
      }, [moduleF, categoryF, dateF, debounced]);
      useEffect(
        function () {
          var timer = setTimeout(function () {
            setDebounced(query.trim());
          }, 260);
          return function () {
            clearTimeout(timer);
          };
        },
        [query],
      );

      var load = useCallback(
        function (quiet) {
          var seq = ++seqRef.current;
          var params = ['page=' + encodeURIComponent(String(page)), 'pageSize=30'];
          if (props.moduleId) params.push('scope=business', 'module=' + encodeURIComponent(props.moduleId));
          else if (moduleF) params.push('module=' + encodeURIComponent(moduleF));
          if (categoryF) params.push('category=' + encodeURIComponent(categoryF));
          if (dateF) params.push('date=' + encodeURIComponent(dateF));
          if (debounced) params.push('q=' + encodeURIComponent(debounced));
          if (!quiet) {
            setState(function (prev) {
              return Object.assign({}, prev, { status: 'loading', error: '' });
            });
          }
          return api('/experience/list?' + params.join('&'))
            .then(function (payload) {
              if (!alive.current || seq !== seqRef.current) return null;
              setState({
                status: 'ready',
                rows: (payload && Array.isArray(payload.rows) ? payload.rows : []).map(function (row) {
                  return Object.assign({}, row, { date: row.date || '' });
                }),
                total: Number((payload && payload.total) || 0),
                page: Number((payload && payload.page) || 0),
                pages: Number((payload && payload.pages) || 0),
                root: String((payload && payload.root) || ''),
                modules: (payload && payload.modules) || [],
                error: '',
              });
              if (!rootDraft && payload && payload.root) setRootDraft(String(payload.root));
              return payload;
            })
            .catch(function (error) {
              if (!alive.current || seq !== seqRef.current) return null;
              var message = String((error && error.message) || error);
              setState(function (prev) {
                return Object.assign({}, prev, { status: prev.rows.length ? 'ready' : 'error', error: message });
              });
              return null;
            });
        },
        [page, moduleF, categoryF, dateF, debounced],
      );

      useEffect(
        function () {
          alive.current = true;
          load(false);
          return function () {
            alive.current = false;
          };
        },
        [load],
      );

      var openRow = function (row) {
        if (!row || !row.id) return;
        pickedRef.current = row.id;
        setPicked({ id: row.id, title: row.title || '', content: '', path: row.path || '', folder: '', row: row });
        setDetailStatus('loading');
        api('/experience/file?id=' + encodeURIComponent(row.id) + businessQuery(props.moduleId))
          .then(function (payload) {
            if (pickedRef.current !== row.id) return;
            if (!payload || !payload.ok) {
              setDetailStatus('error');
              setPicked(function (prev) {
                return prev ? Object.assign({}, prev, { error: (payload && payload.error) || '读不出来' }) : prev;
              });
              return;
            }
            setDetailStatus('ready');
            setPicked({
              id: row.id,
              title: (payload.row && payload.row.title) || row.title || '',
              content: String(payload.content || ''),
              path: String(payload.path || row.path || ''),
              folder: String(payload.folder || ''),
              absolutePath: String(payload.absolutePath || ''),
              row: payload.row || row,
            });
          })
          .catch(function (error) {
            if (pickedRef.current !== row.id) return;
            setDetailStatus('error');
            setPicked(function (prev) {
              return prev ? Object.assign({}, prev, { error: String((error && error.message) || error) }) : prev;
            });
          });
      };

      // 从待办详情跳进来的 target id：当前筛选/分页里找不到时按 id 单条补读（GET /experience/file）
      var focusReqRef = useRef('');
      // 模块视图默认打开第一条经验（没指定聚焦、用户也还没选、列表已就绪时）
      useEffect(
        function () {
          if (!props.moduleId || picked || focusId || state.status !== 'ready' || !state.rows.length) return;
          openRow(state.rows[0]);
        },
        [props.moduleId, picked, focusId, state.status, state.rows.length && state.rows[0] && state.rows[0].id],
      );
      // 已挂载时再次导航过来（props.openId 变化）：同步到 focusId，由下面的 effect 打开
      useEffect(
        function () {
          if (props.openId) {
            focusReqRef.current = '';
            setFocusId(String(props.openId));
          }
        },
        [props.openId],
      );
      useEffect(
        function () {
          if (!focusId) return;
          if (alive.current === false) return;
          var inPage = false;
          (state.rows || []).forEach(function (row) {
            if (row.id === focusId) inPage = true;
          });
          if (inPage) {
            var hit = (state.rows || []).filter(function (row) { return row.id === focusId; })[0];
            if (hit && pickedRef.current !== focusId) openRow(hit);
            setFocusId('');
            return;
          }
          // 列表还没加载完（loading）就等下一轮；加载完仍没有 → 按 id 补读一次
          if (state.status !== 'ready' || focusReqRef.current === focusId) return;
          focusReqRef.current = focusId;
          api('/experience/file?id=' + encodeURIComponent(focusId) + businessQuery(props.moduleId))
            .then(function (payload) {
              if (!payload || !payload.ok || !payload.row) {
                setFocusId('');
                if (props.notify) props.notify('这条经验已不存在或读不出来');
                return;
              }
              var row = payload.row;
              pickedRef.current = row.id;
              setDetailStatus('ready');
              setPicked({
                id: row.id,
                title: row.title || '',
                content: String(payload.content || ''),
                path: String(payload.path || ''),
                folder: String(payload.folder || ''),
                absolutePath: String(payload.absolutePath || ''),
                row: row,
              });
              setFocusId('');
            })
            .catch(function () {
              setFocusId('');
            });
        },
        [focusId, state.rows, state.status],
      );

      var setStale = function (row, stale) {
        if (!row || !row.id) return;
        setBusy('stale:' + row.id);
        setFeedback(null);
        api('/experience/stale?source=workbench' + businessQuery(props.moduleId), { id: row.id, stale: !!stale })
          .then(function (payload) {
            if (!payload || !payload.ok) throw new Error((payload && payload.error) || '标记失败');
            setFeedback({ kind: 'ok', text: stale ? '已标记为过时，检索时不再召回' : '已恢复为可用经验' });
            setState(function (prev) {
              return Object.assign({}, prev, {
                rows: prev.rows.map(function (item) {
                  return item.id === row.id ? Object.assign({}, item, { stale: stale ? 1 : 0 }) : item;
                }),
              });
            });
            setPicked(function (prev) {
              return prev && prev.id === row.id ? Object.assign({}, prev, { row: Object.assign({}, prev.row, { stale: stale ? 1 : 0 }) }) : prev;
            });
          })
          .catch(function (error) {
            setFeedback({ kind: 'err', text: String((error && error.message) || error) });
          })
          .then(function () {
            setBusy('');
          });
      };

      var removeRow = function (row) {
        if (!row || !row.id) return;
        setBusy('del:' + row.id);
        setFeedback(null);
        api('/experience/delete?source=workbench' + businessQuery(props.moduleId), { id: row.id })
          .then(function (payload) {
            if (!payload || !payload.ok) throw new Error((payload && payload.error) || '删除失败');
            setFeedback({ kind: 'ok', text: '已删除文件与索引' });
            if (picked && picked.id === row.id) {
              pickedRef.current = '';
              setPicked(null);
              setDetailStatus('idle');
            }
            load(true);
          })
          .catch(function (error) {
            setFeedback({ kind: 'err', text: String((error && error.message) || error) });
          })
          .then(function () {
            setBusy('');
          });
      };

      var runReindex = function () {
        setBusy('reindex');
        setFeedback({ kind: 'saving', text: '正在扫目录重建索引…' });
        api('/experience/reindex', {})
          .then(function (payload) {
            if (!payload || !payload.ok) throw new Error((payload && payload.error) || '重建失败');
            setFeedback({
              kind: 'ok',
              text: '索引已重建：扫到 ' + (payload.files || 0) + ' 个文件，更新 ' + (payload.indexed || 0) + ' 条，清理 ' + (payload.pruned || 0) + ' 条',
            });
            load(true);
          })
          .catch(function (error) {
            setFeedback({ kind: 'err', text: String((error && error.message) || error) });
          })
          .then(function () {
            setBusy('');
          });
      };

      var saveRoot = function () {
        var next = String(rootDraft || '').trim();
        if (!next) {
          setFeedback({ kind: 'err', text: '经验库目录不能为空' });
          return;
        }
        setBusy('config');
        setFeedback({ kind: 'saving', text: '正在切换目录并重建索引…' });
        api('/experience/config', { root: next })
          .then(function (payload) {
            if (!payload || !payload.ok) throw new Error((payload && payload.error) || '切换失败');
            setFeedback({ kind: 'ok', text: '经验库目录已改为 ' + payload.root });
            setConfigOpen(false);
            setPicked(null);
            setDetailStatus('idle');
            load(false);
          })
          .catch(function (error) {
            setFeedback({ kind: 'err', text: String((error && error.message) || error) });
          })
          .then(function () {
            setBusy('');
          });
      };

      var moduleName = function (id) {
        var list = state.modules || [];
        for (var i = 0; i < list.length; i += 1) if (list[i].id === id) return list[i].name || id;
        return id || '通用';
      };
      var categoryLabelOf = function (key) {
        for (var i = 0; i < EXP_CATEGORIES.length; i += 1) if (EXP_CATEGORIES[i].key === key) return EXP_CATEGORIES[i].label;
        return key || '其他';
      };
      var dayOfRow = function (row) {
        if (row.date) return row.date;
        if (!row.created_at) return '';
        try {
          var d = new Date(row.created_at);
          return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
        } catch (error) {
          return '';
        }
      };
      // 来源列：闭环沉淀 / 飞书对话（dsh-feishu bot 回答定稿后自动写入）
      var sourceOfRow = function (row) {
        var key = String((row && row.source) || 'loop');
        if (key === 'feishu-bridge') return { label: '飞书对话', color: DC.accent };
        if (key === 'manual') return { label: '人工收藏', color: DC.ok };
        return { label: '闭环', color: DC.dimmer };
      };

      var [reviewOnly, setReviewOnly] = useState(false);
      var toolbar = h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', rowGap: 6 } },
        props.moduleId ? null : h(
          'select',
          {
            value: moduleF,
            onChange: function (ev) { setModuleF(ev.target.value); },
            title: '按业务模块筛选经验',
            style: TOOL_SELECT_STYLE(),
          },
          h('option', { key: 'all', value: '' }, '全部模块'),
          (state.modules || []).map(function (mod) {
            return h('option', { key: mod.id, value: mod.id }, mod.name || mod.id);
          }),
        ),
        h(
          'select',
          {
            value: categoryF,
            onChange: function (ev) { setCategoryF(ev.target.value); },
            title: '按问题类型筛选经验',
            style: TOOL_SELECT_STYLE(),
          },
          h('option', { key: 'all', value: '' }, '全部类型'),
          EXP_CATEGORIES.map(function (cat) {
            return h('option', { key: cat.key, value: cat.key }, cat.label);
          }),
        ),
        h(TextInput, {
          value: dateF,
          type: 'date',
          onChange: function (value) { setDateF(value); },
          title: '按天筛选（目录里的 YYYY-MM-DD）',
          style: { width: 138, fontSize: 11.5 },
        }),
        h(TextInput, {
          value: query,
          placeholder: '搜标题、现象、解法、标签…',
          onChange: function (value) { setQuery(value); },
          style: { flex: '1 1 170px', minWidth: 0, fontSize: 11.5 },
        }),
        dateF ? h(GhostButton, { onClick: function () { setDateF(''); } }, '清空日期') : null,
        h('button', {
          onClick: function () { setReviewOnly(!reviewOnly); },
          title: '只看旧档（飞书对话/闭环自动沉淀），逐条确认移出召回或保留',
          style: { fontSize: 11, padding: '4px 10px', borderRadius: 999, cursor: 'pointer', fontFamily: 'inherit', border: '1px solid ' + (reviewOnly ? colorMix(DC.warn, 40) : DC.soft), background: reviewOnly ? colorMix(DC.warn, 10) : 'transparent', color: reviewOnly ? DC.warn : DC.dim },
        }, '旧档复核'),
        h('span', { style: { fontSize: 10.5, color: DC.dimmer, whiteSpace: 'nowrap' } }, '共 ' + state.total + ' 条'),
      );

      var rootBar = h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
            rowGap: 6,
            padding: '7px 10px',
            borderRadius: 10,
            border: DC.edgeW + 'px solid ' + DC.cardEdge,
            background: DC.card,
            fontSize: 11.5,
          },
        },
        h(IconBook, { size: 13, color: DC.accent }),
        h('span', { style: { color: DC.dimmer, flex: '0 0 auto' } }, '经验库根目录'),
        h(
          'span',
          {
            title: state.root || '',
            style: { color: DC.dim, fontFamily: 'monospace', fontSize: 11.5, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 200px' },
          },
          state.root || '（读不到配置）',
        ),
        h(GhostButton, {
          onClick: function () { setConfigOpen(!configOpen); setRootDraft(state.root || rootDraft); },
          active: configOpen,
          title: '修改经验库根目录（改完会重建索引）',
        }, '修改目录'),
        h(GhostButton, { onClick: runReindex, disabled: busy === 'reindex', title: '重新扫一遍经验库目录，按 mtime 增量更新索引' }, busy === 'reindex' ? '重建中…' : '重建索引'),
        configOpen
          ? h(
              'div',
              { style: { display: 'flex', gap: 6, alignItems: 'center', flex: '1 1 100%', flexWrap: 'wrap' } },
              h(TextInput, {
                value: rootDraft,
                placeholder: '例如 E:/knowledge',
                onChange: setRootDraft,
                onKeyDown: function (event) { if (event.key === 'Enter') saveRoot(); },
                style: { flex: '1 1 240px', minWidth: 0, fontSize: 11.5, fontFamily: 'monospace' },
              }),
              h(GhostButton, { onClick: saveRoot, disabled: busy === 'config', active: true }, busy === 'config' ? '切换中…' : '保存并重建'),
            )
          : null,
      );

      var listPanel = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0, minHeight: 0, flex: '1 1 auto' } },
        toolbar,
        h(InlineFeedback, { status: feedback }),
        state.status === 'error'
          ? h(LoadErrorState, { title: '经验库读不出来', message: state.error, onRetry: function () { load(false); } })
          : state.status === 'loading' && !state.rows.length
            ? h(LoadingBlock, { label: '正在读经验库…', rows: 4 })
            : null,
        state.status !== 'error' && !state.rows.length
          ? h(DarkEmptyState, {
              title: state.total ? '这一页没有内容' : '还没有经验',
              hint: state.total ? '回到第一页试试' : '闭环处理完待办、把答复发回原会话后，会自动沉淀一条经验到经验库目录',
            })
          : null,
        (state.rows || []).length
          ? h(
              'div',
              {
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 2,
                  flex: '1 1 auto',
                  minHeight: 0,
                  overflowY: 'auto',
                  paddingRight: 2,
                },
              },
              (reviewOnly ? state.rows.filter(function (row) { return row.source !== 'manual'; }) : state.rows).map(function (row) {
                var active = picked && picked.id === row.id;
                var stale = !!row.stale;
                // 复核模式：不需要点开也能就地移出召回/恢复，列表够密
                var reviewToggle = reviewOnly
                  ? h('span', {
                      role: 'button',
                      title: stale ? '恢复到召回' : '移出召回（不删文件，可恢复）',
                      onClick: function (e) { e.stopPropagation(); setStale(row, !stale); },
                      style: { flex: '0 0 auto', alignSelf: 'center', fontSize: 10.5, padding: '3px 9px', borderRadius: 999, cursor: 'pointer', color: stale ? DC.ok : DC.warn, border: '1px solid ' + (stale ? colorMix(DC.ok, 40) : colorMix(DC.warn, 40)), background: 'transparent', whiteSpace: 'nowrap' },
                    }, stale ? '恢复' : '移出召回')
                  : null;
                return h(
                  'button',
                  {
                    key: row.id,
                    onClick: function () { openRow(row); },
                    title: row.path || row.title,
                    style: {
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 9,
                      width: '100%',
                      textAlign: 'left',
                      border: '1px solid ' + (active ? colorMix(DC.accent, 30) : DC.soft),
                      background: active ? DC.accentSoft : DC.card,
                      borderRadius: 10,
                      padding: '8px 10px',
                      cursor: 'pointer',
                      color: DC.text,
                      fontFamily: 'inherit',
                      opacity: stale ? 0.6 : 1,
                    },
                  },
                  h(
                    'div',
                    { style: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 } },
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' } },
                      h('span', { style: { fontSize: 12.5, fontWeight: 620, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' } }, row.title || '(没标题)'),
                      row.stale
                        ? h(Pill, { color: DC.warn }, '已过时')
                        : null,
                      Number(row.recur_count) > 1 ? h(Pill, { color: DC.accent }, '复发 ×' + row.recur_count) : null,
                    ),
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 10.5, color: DC.dimmer } },
                      h(Pill, { color: DC.running }, moduleName(row.module)),
                      h(Pill, { color: DC.dim }, categoryLabelOf(row.category)),
                      h(Pill, { color: sourceOfRow(row).color }, sourceOfRow(row).label),
                      row.bizLabel && row.bizLabel !== moduleName(row.module) ? h(Pill, { color: DC.dimmer }, row.bizLabel) : null,
                      h('span', null, dayOfRow(row)),
                      h('span', null, row.path || ''),
                    ),
                    row.excerpt
                      ? h('div', { style: { fontSize: 11.5, color: DC.dim, lineHeight: 1.55, overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' } }, row.excerpt)
                      : null,
                  ),
                  h(IconChevron, { size: 12, open: active }),
                  reviewToggle,
                );
              }),
              h(Pager, {
                total: state.total,
                size: 30,
                page: state.page,
                onPage: function (next) { setPage(next); },
              }),
            )
          : null,
      );
      var detailPanel = h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            minWidth: 0,
            minHeight: 0,
            border: DC.edgeW + 'px solid ' + DC.cardEdge,
            borderRadius: DC.radius,
            background: DC.card,
            padding: '10px 12px',
          },
        },
        picked
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 8, minHeight: 0 } },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'flex-start', gap: 8, flexWrap: 'wrap' } },
                h(
                  'div',
                  { style: { flex: '1 1 200px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 } },
                  h('span', { style: { fontSize: 13, fontWeight: 700, lineHeight: 1.4 } }, picked.title || '(没标题)'),
                  h('span', { style: { fontSize: 10.5, color: DC.dimmer, fontFamily: 'monospace', overflowWrap: 'anywhere' } }, picked.path || ''),
                ),
                h(
                  'div',
                  { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                  h(GhostButton, {
                    onClick: function () {
                      api('/experience/feedback', { id: picked.id, vote: 1 }).then(function (r) {
                        if (r && r.ok) { if (props.notify) props.notify('已标记有用'); load(true); }
                        else if (props.notify) props.notify((r && r.error) || '反馈失败');
                      });
                    },
                    active: Number(picked.row && picked.row.feedback) > 0,
                    title: '这条经验帮上忙了',
                  }, '有用'),
                  h(GhostButton, {
                    onClick: function () {
                      api('/experience/feedback', { id: picked.id, vote: -1 }).then(function (r) {
                        if (r && r.ok) { if (props.notify) props.notify('已标记没用并移出召回'); load(true); }
                        else if (props.notify) props.notify((r && r.error) || '反馈失败');
                      });
                    },
                    active: Number(picked.row && picked.row.feedback) < 0,
                    title: '这条经验没用/过时，移出召回',
                  }, '没用'),
                  h(GhostButton, {
                    onClick: function () { setStale(picked.row, !(picked.row && picked.row.stale)); },
                    disabled: busy === 'stale:' + picked.id,
                    active: !(picked.row && picked.row.stale),
                  }, picked.row && picked.row.stale ? '取消过时' : '标记过时'),
                  h(GhostButton, {
                    onClick: function () {
                      try {
                        if (navigator.clipboard) navigator.clipboard.writeText(picked.folder || picked.absolutePath || picked.path || '');
                        notify('文件夹路径已复制：' + (picked.folder || picked.path || ''));
                      } catch (error) {
                        notify(picked.folder || picked.path || '');
                      }
                    },
                    title: '只显示路径并复制，不调用系统文件管理器',
                  }, '打开所在文件夹'),
                  h(GhostButton, {
                    tone: 'danger',
                    onClick: function () { removeRow(picked.row); },
                    disabled: busy === 'del:' + picked.id,
                  }, busy === 'del:' + picked.id ? '删除中…' : '删除'),
                  h(GhostButton, { onClick: function () { pickedRef.current = ''; setPicked(null); setDetailStatus('idle'); } }, expNarrow ? '‹ 返回列表' : '关闭'),
                ),
              ),
              picked.folder
                ? h('div', { style: { fontSize: 10.5, color: DC.dimmer, fontFamily: 'monospace', overflowWrap: 'anywhere' } }, picked.folder)
                : null,
              detailStatus === 'loading'
                ? h(LoadingBlock, { label: '正在读 Markdown…', rows: 3 })
                : detailStatus === 'error'
                  ? h(LoadErrorState, { title: '这条经验读不出来', message: picked.error || '', onRetry: function () { openRow(picked.row); } })
                  : h('div', {
                      style: {
                        margin: 0,
                        flex: '1 1 auto',
                        minHeight: 260,
                        maxHeight: 'none',
                        overflow: 'auto',
                        wordBreak: 'break-word',
                        background: DC.card2,
                        border: DC.edgeW + 'px solid ' + DC.cardEdge,
                        borderRadius: 9,
                        padding: '10px 14px',
                        boxSizing: 'border-box',
                      },
                    }, renderMarkdown(picked.content || '')),
            )
          : h(DarkEmptyState, {
              title: '左侧点一条经验看全文',
              hint: '文件是真身：可以直接用编辑器改、用 git 管；改完点「重建索引」按 mtime 增量同步',
            }),
      );

      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
            flex: '1 1 auto',
            minHeight: 0,
          },
        },
        rootBar,
        h(
          'div',
          {
            ref: expWrapRef,
            className: 'aiw-experience-grid aiw-stagger',
            style: {
              display: 'grid',
              gridTemplateColumns: expNarrow ? 'minmax(0, 1fr)' : 'minmax(min(340px, 40%), 2fr) minmax(min(380px, 55%), 3fr)',
              gap: 12,
              alignItems: 'stretch',
              flex: '1 1 auto',
              minHeight: 0,
            },
          },
          expNarrow && picked ? null : listPanel,
          expNarrow && !picked ? null : detailPanel,
        ),
      );
    }

    // -------------------------------------------------------------- 密码保险箱

    function VaultView(props) {
      var vault = (props.data && props.data.vault) || { exists: false, unlocked: false, count: 0 };
      var [password, setPassword] = useState('');
      var [items, setItems] = useState(null);
      var [busy, setBusy] = useState(false);
      var [error, setError] = useState('');
      var [reveal, setReveal] = useState({});
      var [draft, setDraft] = useState({ name: '', account: '', password: '', url: '', note: '' });

      var unlock = function () {
        if (!password) {
          setError('先输主密码');
          return;
        }
        setBusy(true);
        setError('');
        api('/vault/unlock', { password: password })
          .then(function (json) {
            setItems(json.items || []);
            setPassword('');
            props.reload();
          })
          .catch(function (err) {
            setError(err.message);
          })
          .then(function () {
            setBusy(false);
          });
      };

      var persist = function (next) {
        api('/vault/items', { items: next })
          .then(function () {
            setItems(next);
            props.reload();
          })
          .catch(function (err) {
            setError(err.message);
          });
      };

      var addItem = function () {
        if (!draft.name.trim()) {
          setError('至少给个名字');
          return;
        }
        persist((items || []).concat([Object.assign({}, draft, { id: String(Date.now()) })]));
        setDraft({ name: '', account: '', password: '', url: '', note: '' });
        setError('');
      };

      var removeItem = function (item) {
        persist(
          (items || []).filter(function (row) {
            return row.id !== item.id;
          }),
        );
      };

      var copy = function (text) {
        try {
          var done = navigator.clipboard && navigator.clipboard.writeText(text);
          if (done && typeof done.catch === 'function') {
            done.catch(function (err) {
              props.notify('复制失败：' + String((err && err.message) || err));
            });
          }
          props.notify('复制好了');
        } catch (err) {
          props.notify('复制失败：' + String((err && err.message) || err));
        }
      };

      if (!vault.unlocked) {
        return h(
          'div',
          { style: { maxWidth: 560 } },
          h(
            Card,
            {
              title: '密码保险箱',
              icon: h(IconLock, { size: 13 }),
            },
            h(
              'div',
              { style: { fontSize: 12, color: DC.dim, lineHeight: 1.6 } },
              vault.exists
                ? '输入主密码解锁。主密码不会存进任何文件，只用来算出解密密钥。'
                : '第一次用：现在设一个主密码，以后就用它解锁。忘了谁也找不回，记在脑子里。',
            ),
            h(
              'div',
              { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
              h(TextInput, {
                value: password,
                type: 'password',
                placeholder: '主密码',
                onChange: setPassword,
                onKeyDown: function (event) {
                  if (event.key === 'Enter') unlock();
                },
                style: { width: 220 },
              }),
              h(GhostButton, { onClick: unlock, disabled: busy, active: true }, busy ? '处理中…' : vault.exists ? '解锁' : '创建并解锁'),
            ),
            error ? h('span', { style: { fontSize: 11.5, color: DC.error } }, error) : null,
          ),
        );
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 720 } },
        h(
          Card,
          {
            title: '账号密码',
            icon: h(IconLock, { size: 13 }),
            extra: h(
              'span',
              { style: { display: 'inline-flex', alignItems: 'center', gap: 8 } },
              h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, (items || []).length + ' 条 · DSH 重启后自动上锁'),
              h(
                GhostButton,
                {
                  onClick: function () {
                    api('/vault/lock', {})
                      .then(function () {
                        setItems(null);
                        props.reload();
                      })
                      .catch(function (err) {
                        setError(err.message);
                      });
                  },
                },
                '锁上',
              ),
            ),
          },
          (items || []).length
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                items.map(function (item) {
                  var open = !!reveal[item.id];
                  return h(
                    'div',
                    {
                      key: item.id,
                      style: {
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        border: DC.edgeW + 'px solid ' + DC.cardEdge,
                        background: DC.card2,
                        borderRadius: 8,
                        padding: '6px 8px',
                        flexWrap: 'wrap',
                      },
                    },
                    h(
                      'div',
                      { style: { flex: '1 1 180px', minWidth: 0 } },
                      h('div', { style: { fontSize: 12.5, fontWeight: 600, color: DC.text } }, item.name),
                      h(
                        'div',
                        { style: { fontSize: 11, color: DC.dimmer, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                        (item.account ? item.account + ' · ' : '') + (item.url || item.note || ''),
                      ),
                    ),
                    h(
                      'code',
                      {
                        style: {
                          fontSize: 11.5,
                          color: DC.text,
                          background: DC.card,
                          border: DC.edgeW + 'px solid ' + DC.cardEdge,
                          borderRadius: 6,
                          padding: '2px 7px',
                          minWidth: 110,
                          textAlign: 'center',
                        },
                      },
                      open ? item.password : '••••••••',
                    ),
                    h(GhostButton, { onClick: function () { setReveal(Object.assign({}, reveal, { [item.id]: !open })); } }, open ? '藏起来' : '看一下'),
                    h(GhostButton, { onClick: function () { copy(item.password || ''); } }, '复制'),
                    h(GhostButton, { onClick: function () { removeItem(item); }, tone: 'danger' }, '删'),
                  );
                }),
              )
            : h('div', { style: { fontSize: 12, color: DC.dimmer } }, '还一条都没有'),
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid ' + DC.rowLine, paddingTop: 8 } },
            h(
              'div',
              { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
              h(TextInput, {
                value: draft.name,
                placeholder: '这是哪个系统',
                onChange: function (value) {
                  setDraft(Object.assign({}, draft, { name: value }));
                },
                style: { width: 150 },
              }),
              h(TextInput, {
                value: draft.account,
                placeholder: '账号',
                onChange: function (value) {
                  setDraft(Object.assign({}, draft, { account: value }));
                },
                style: { width: 150 },
              }),
              h(TextInput, {
                value: draft.password,
                placeholder: '密码',
                onChange: function (value) {
                  setDraft(Object.assign({}, draft, { password: value }));
                },
                style: { width: 150 },
              }),
              h(TextInput, {
                value: draft.url,
                placeholder: '登录地址（可不填）',
                onChange: function (value) {
                  setDraft(Object.assign({}, draft, { url: value }));
                },
                style: { flex: '1 1 180px' },
              }),
              h(GhostButton, { onClick: addItem, active: true }, '存进去'),
            ),
            error ? h('span', { style: { fontSize: 11.5, color: DC.error } }, error) : null,
          ),
        ),
      );
    }

    function Placeholder(props) {
      return h(
        Card,
        { title: props.title, icon: h(IconGrid, { size: 13 }) },
        h('div', { style: { fontSize: 12, color: DC.dimmer, lineHeight: 1.7 } }, props.body || '还没做，先占个位置。'),
      );
    }

    /** 全局搜索：本地数据都已经在手上，先做关键词过滤，够用。 */
    function SearchView(props) {
      var [localKeyword, setLocalKeyword] = useState('');
      var controlled = typeof props.query === 'string';
      var keyword = controlled ? props.query : localKeyword;
      var setKeyword = controlled ? props.onQuery || function () {} : setLocalKeyword;
      var data = props.data || {};
      var todos = data.todos || [];
      var notes = data.notes || [];
      var sessions = props.sessions || [];
      var feishu = (data.feishu && data.feishu.recent) || [];
      var needle = keyword.trim().toLowerCase();
      var [businessResults, setBusinessResults] = useState(null);
      useEffect(function () {
        if (!props.moduleId || !needle) return;
        var alive = true;
        var timer = setTimeout(function () {
          api('/search?q=' + encodeURIComponent(needle) + businessQuery(props.moduleId)).then(function (result) {
            if (alive) setBusinessResults({ module: props.moduleId, query: needle, result: result });
          }).catch(function (error) {
            if (alive) setBusinessResults({ module: props.moduleId, query: needle, error: String(error.message || error) });
          });
        }, 220);
        return function () { alive = false; clearTimeout(timer); };
      }, [props.moduleId, needle]);
      var scoped = businessResults && businessResults.module === props.moduleId && businessResults.query === needle ? businessResults : null;
      if (props.moduleId) {
        todos = (scoped && scoped.result && scoped.result.todos) || [];
        feishu = (scoped && scoped.result && scoped.result.messages) || [];
        notes = [];
        sessions = [];
      }
      if (props.moduleId && needle && !scoped) return h(LoadingBlock, { label: '正在搜索当前业务线…', rows: 3 });
      if (scoped && scoped.error) return h(DarkEmptyState, { title: '搜索失败', hint: scoped.error });

      var hit = function (text) {
        return String(text || '').toLowerCase().indexOf(needle) >= 0;
      };

      var feishuHits = needle
        ? feishu.filter(function (row) {
            return hit(row.text) || hit(row.chatName) || hit(row.senderName);
          })
        : [];
      var sessionHits = needle
        ? sessions.filter(function (row) {
            return hit(row.displayTitle) || hit(row.title) || hit(row.cwd);
          })
        : [];
      var todoHits = needle
        ? todos.filter(function (row) {
            return hit(row.text);
          })
        : [];
      var noteHits = needle
        ? notes.filter(function (row) {
            return hit(row.name) || hit(row.title);
          })
        : [];

      var empty = !feishuHits.length && !sessionHits.length && !todoHits.length && !noteHits.length;

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 860 } },
        controlled
          ? null
          : h(TextInput, {
              value: keyword,
              placeholder: '搜飞书消息、对话、待办、笔记…',
              onChange: setKeyword,
              style: { width: '100%', fontSize: 13, padding: '8px 10px' },
            }),
        needle
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
              feishuHits.length
                ? h(
                    Card,
                    {
                      title: '飞书消息',
                      icon: h(IconFeishu, { size: 13 }),
                      extra: h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, String(feishuHits.length)),
                    },
                    feishuHits.slice(0, 10).map(function (row) {
                      return h(ListRow, {
                        key: row.id,
                        title: (row.chatName || '飞书') + ' · ' + String(row.text || '').slice(0, 40),
                        hint: categoryLabel(row.category),
                        right: clockOf(row.time),
                        onClick: function () {
                          // 按这条消息真实归属跳，别落到「最忙的模块」上
                          if (props.goMessage) props.goMessage(row.id);
                          else if (props.go) props.go('feishu');
                        },
                      });
                    }),
                  )
                : null,
              sessionHits.length
                ? h(
                    Card,
                    {
                      title: '对话',
                      icon: h(IconChat, { size: 13 }),
                      extra: h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, String(sessionHits.length)),
                    },
                    sessionHits.slice(0, 8).map(function (row) {
                      return h(ListRow, {
                        key: row.id,
                        title: row.displayTitle || row.title || '没有标题',
                        hint: shortPath(row.cwd || ''),
                        right: clockOf(row.updatedAt),
                        onClick: function () {
                          props.openSession(row.id);
                        },
                      });
                    }),
                  )
                : null,
              todoHits.length
                ? h(
                    Card,
                    {
                      title: '待办',
                      icon: h(IconCheck, { size: 13 }),
                      extra: h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, String(todoHits.length)),
                    },
                    todoHits.slice(0, 8).map(function (row) {
                      return h(ListRow, {
                        key: row.id,
                        title: row.text,
                        hint: row.done ? '已做完' : '没做完',
                        dim: !!row.done,
                        onClick: function () {
                          // 按这条待办真实归属跳，通用待办留在当前线并提示
                          if (props.goTodoById) props.goTodoById(row.id);
                          else if (props.go) props.go('todos');
                        },
                      });
                    }),
                  )
                : null,
              noteHits.length
                ? h(
                    Card,
                    {
                      title: '笔记',
                      icon: h(IconNote, { size: 13 }),
                      extra: h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, String(noteHits.length)),
                    },
                    noteHits.slice(0, 8).map(function (row) {
                      return h(ListRow, {
                        key: row.name,
                        title: row.name,
                        onClick: function () {
                          if (props.openNote) props.openNote(row.name);
                        },
                      });
                    }),
                  )
                : null,
              empty ? h(DarkEmptyState, { title: '没搜到', hint: '换个词试试' }) : null,
            )
          : h(DarkEmptyState, { title: '想找什么？', hint: '上面那条搜索框输入关键字，回车就出结果' }),
      );
    }
    // -------------------------------------------------------------- 业务模块

    /** 模块事项专区：模块内被分诊出的消息要点，重要优先；60 秒静默刷新一次。
     *  传了 props.items（顶层共享 /items 快照）就按模块过滤后直接用，不再自轮询；
     *  没有才回落自取，保证本视图单独渲染也能用。 */
    function ItemsView(props) {
      var moduleId = props.moduleId || '';
      // 事项列表走服务端分页（/items?module&filter&page&pageSize），total 与过滤标签计数都用服务端 facet；
      // 顶层共享 /items 快照仍供给概览大屏的磁贴，这里不再依赖它。
      var [state, setState] = useState({
        status: 'loading',
        items: [],
        total: 0,
        page: 0,
        counts: { important: 0, all: 0, todo: 0 },
        error: '',
      });
      var [filter, setFilter] = useState(props.actionable ? 'actionable' : 'important');
      var [selectedItem, setSelectedItem] = useState(null);
      var [itemError, setItemError] = useState('');
      var [itemSaveExp, setItemSaveExp] = useState(false);
      var [itemWrapRef, itemWrapWidth] = useMeasuredWidth();
      var itemNarrow = itemWrapWidth > 0 && itemWrapWidth < 720;
      // 关联待办的处理记录：选中事项时按需读一次（同线 /loop/state），右栏直接展示 AI 结论
      var [linkedAction, setLinkedAction] = useState({ todoId: '', action: null, loading: false });
      useEffect(function () {
        var todoId = selectedItem && selectedItem.todoId;
        if (!todoId || !moduleId) { setLinkedAction({ todoId: '', action: null, loading: false }); return undefined; }
        var aliveLink = true;
        setLinkedAction({ todoId: todoId, action: null, loading: true });
        api('/loop/state?module=' + encodeURIComponent(moduleId)).then(function (payload) {
          if (!aliveLink) return;
          var hit = null;
          (payload && payload.actions || []).forEach(function (a) {
            if (a.todoId === todoId && (!hit || (a.updatedAt || 0) > (hit.updatedAt || 0))) hit = a;
          });
          setLinkedAction({ todoId: todoId, action: hit, loading: false });
        }).catch(function () { if (aliveLink) setLinkedAction({ todoId: todoId, action: null, loading: false }); });
        return function () { aliveLink = false; };
      }, [selectedItem && selectedItem.todoId, moduleId]);
      // 来源消息原文：选中事项时按 messageId 补读一条（同线），让详情能看到原始诉求而不是只有摘要
      var [srcMsg, setSrcMsg] = useState({ messageId: '', row: null, loading: false });
      useEffect(function () {
        var messageId = selectedItem && selectedItem.messageId;
        if (!messageId || !moduleId) { setSrcMsg({ messageId: '', row: null, loading: false }); return undefined; }
        var aliveSrc = true;
        setSrcMsg({ messageId: messageId, row: null, loading: true });
        api('/messages?id=' + encodeURIComponent(messageId) + businessQuery(moduleId)).then(function (payload) {
          if (!aliveSrc) return;
          setSrcMsg({ messageId: messageId, row: (payload && payload.rows && payload.rows[0]) || null, loading: false });
        }).catch(function () { if (aliveSrc) setSrcMsg({ messageId: messageId, row: null, loading: false }); });
        return function () { aliveSrc = false; };
      }, [selectedItem && selectedItem.messageId, moduleId]);
      // 同会话上下文：优先直读飞书拿完整对话（含中间来回），失败回落本地采集
      var [itemCtx, setItemCtx] = useState({ chatId: '', rows: [], open: false });
      useEffect(function () {
        var chatId = srcMsg.row && srcMsg.row.chatId;
        if (!chatId || !moduleId) { setItemCtx({ chatId: '', rows: [], open: false }); return undefined; }
        var aliveCtx = true;
        var anchor = srcMsg.row && srcMsg.row.time;
        var apply = function (rows) {
          if (!aliveCtx) return;
          setItemCtx(function (prev) { return { chatId: chatId, rows: rows || [], open: prev.chatId === chatId ? prev.open : false }; });
        };
        var loadLocal = function () {
          return api('/messages?chatId=' + encodeURIComponent(chatId) + '&view=all&pageSize=8' + businessQuery(moduleId)).then(function (payload) {
            apply((payload && payload.rows) || []);
          });
        };
        api('/messages/live-context?chatId=' + encodeURIComponent(chatId) + '&time=' + encodeURIComponent(anchor || '') + '&span=10800000')
          .then(function (payload) {
            if (payload && payload.ok && Array.isArray(payload.rows) && payload.rows.length) apply(payload.rows);
            else return loadLocal();
          })
          .catch(function () { return loadLocal(); });
        return function () { aliveCtx = false; };
      }, [srcMsg.row && srcMsg.row.chatId, moduleId]);
      useEffect(function () {
        if (!props.openId) return;
        var alive = true;
        api('/items?id=' + encodeURIComponent(props.openId) + businessQuery(moduleId)).then(function (result) {
          if (alive) { setItemError(''); setSelectedItem(result.rows[0] || null); }
        }).catch(function (error) { if (alive) setItemError(String(error.message || error)); });
        return function () { alive = false; };
      }, [props.openId, moduleId]);
      var [page, setPage] = useState(0);
      var alive = useRef(true);
      var listRefreshRef = useRef(null);
      var itemSeqRef = useRef(0);
      var load = useCallback(
        function (quiet) {
          var seq = ++itemSeqRef.current;
          var params = ['page=' + encodeURIComponent(String(page)), 'pageSize=30'];
          if (moduleId) params.push('scope=business', 'module=' + encodeURIComponent(moduleId));
          if (filter === 'important') params.push('filter=important');
          else if (filter === 'todo') params.push('filter=todo');
          else if (filter === 'actionable') params.push('filter=actionable');
          // 换页/换过滤后旧行已不代表本页：进加载态给骨架；静默刷新才保留当前页内容
          if (!quiet) {
            setState(function (prev) {
              return Object.assign({}, prev, { status: 'loading', error: '' });
            });
          }
          return api('/items?' + params.join('&'))
            .then(function (payload) {
              if (!alive.current || seq !== itemSeqRef.current) return;
              setState({
                status: 'ready',
                items: payload && Array.isArray(payload.items) ? payload.items : [],
                total: Number((payload && payload.total) || 0),
                page: Number((payload && payload.page) || 0),
                counts: (payload && payload.counts) || { important: 0, all: 0, todo: 0 },
                error: '',
              });
            })
            .catch(function (error) {
              if (!alive.current || seq !== itemSeqRef.current) return;
              var message = String(error && error.message ? error.message : error);
              setState(function (prev) {
                if (quiet && prev.items.length) return Object.assign({}, prev, { error: message });
                return { status: 'error', items: [], total: 0, page: prev.page, counts: prev.counts, error: message };
              });
            });
        },
        [moduleId, filter, page],
      );
      useEffect(
        function () {
          alive.current = true;
          setPage(0);
          return function () {
            alive.current = false;
          };
        },
        [moduleId],
      );
      useEffect(
        function () {
          if (!alive.current) return;
          load(false);
        },
        [load],
      );
      // 60 秒静默刷新：只看当前页，别把整份事项搬回浏览器
      useEffect(
        function () {
          var timer = setInterval(function () {
            if (document.visibilityState === 'hidden') return;
            if (listRefreshRef.current) listRefreshRef.current();
          }, 60000);
          return function () {
            clearInterval(timer);
          };
        },
        [],
      );
      listRefreshRef.current = function () {
        if (alive.current) load(true);
      };
      // 页码越界（过滤/数据变化）：服务端已夹到最后一页，把本地页码同步回来
      useEffect(
        function () {
          if (state.status === 'ready' && state.page !== page) setPage(state.page);
        },
        [state.page, state.status],
      );
      // 父级共享 /items 快照刷新（事项挂了待办 / 转待办后）也让本页重查一次。
      // 挂载时快照可能已经是 ready（长度有值），那一次不算「变化」，否则首屏会重复打两条 /items。
      var sharedItemsStamp = props.items ? props.items.length : -1;
      var sharedStampRef = useRef(null);
      useEffect(
        function () {
          if (sharedItemsStamp < 0) return;
          if (sharedStampRef.current === null) {
            sharedStampRef.current = sharedItemsStamp;
            return;
          }
          if (sharedStampRef.current === sharedItemsStamp) return;
          sharedStampRef.current = sharedItemsStamp;
          if (listRefreshRef.current) listRefreshRef.current();
        },
        [sharedItemsStamp],
      );
      var items = state.items || [];
      // 默认打开第一条：本页有数据且还没选中时自动选首条
      useEffect(function () {
        if (!moduleId || selectedItem || !items.length) return;
        setItemError('');
        setSelectedItem(items[0]);
      }, [moduleId, selectedItem, items.length && items[0] && (items[0].messageId || items[0].id)]);
      var status = state.status;
      var loadError = state.error;
      var counts = state.counts || { important: 0, all: 0, todo: 0 };
      var shown = items;
      var filters = (props.actionable ? [['actionable', '可行动']] : []).concat([
        ['important', '重要'],
        ['all', '全部'],
        ['todo', '已建待办'],
      ]);

      var list = null;
      if (status === 'loading' && !items.length) {
        list = h(LoadingBlock, { label: '正在读这个模块的事项…', rows: 4 });
      } else if (status === 'error') {
        list = h(LoadErrorState, {
          title: '事项读不出来',
          message: loadError,
          onRetry: function () { load(false); },
          retryHint: '重查当前页 /items',
        });
      } else if (!counts.all && !loadError) {
        // 这个模块一条事项都没有（不是当前过滤/当前页空）
        list = h(DarkEmptyState, {
          title: '这个模块还没有事项',
          hint: '这个模块里的群消息被分诊出要点后，会逐一收进这里',
        });
      } else if (!items.length) {
        list = h(DarkEmptyState, {
          title: filter === 'todo' ? '还没有建过待办' : '这个过滤下没有事项',
          hint: filter === 'important' ? '当前没有重要事项，点「全部」看看' : '换个过滤试试',
        });
      } else {
        list = h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          shown.map(function (row) {
            var meta = [row.chatName, row.senderName, clockOf(row.time)]
              .filter(Boolean)
              .join(' · ');
            return h(
              'div',
              {
                key: row.messageId || row.chatId + ':' + row.time,
                style: {
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 9,
                  border: DC.edgeW + 'px solid ' + DC.cardEdge,
                  borderRadius: 10,
                  background: DC.card,
                  padding: rowPadY() + 'px 11px',
                  minWidth: 0,
                },
              },
              h('span', {
                title: '紧急度 ' + (row.urgency || 'P2'),
                style: {
                  flex: '0 0 auto',
                  width: 7,
                  height: 7,
                  marginTop: 6,
                  borderRadius: 999,
                  background: urgColor(row.urgency) || DC.dimmer,
                },
              }),
              h(
                'div',
                { style: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 } },
                h(
                  'div',
                  {
                    title: row.summary || '',
                    style: {
                      fontSize: 12.6,
                      color: DC.text,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    },
                  },
                  h('button', { type: 'button', onClick: function () { setItemError(''); setSelectedItem(row); }, style: { color: 'inherit', font: 'inherit', cursor: 'pointer', textAlign: 'left', background: 'transparent', border: 0, padding: 0 } }, row.summary || '（没有要点）'),
                ),
                h(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      flexWrap: 'wrap',
                      fontSize: 10.5,
                      color: DC.dimmer,
                    },
                  },
                  h(
                    'span',
                    { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 260 } },
                    meta,
                  ),
                  h(Pill, { text: row.categoryLabel || categoryLabel(row.category), color: catColor(row.category) }),
                  row.todoId ? h(Pill, { text: '已建待办', color: DC.ok }) : h(Pill, { text: '未建待办', color: DC.dimmer }),
                  row.watch ? h(Pill, { text: '监听', color: DC.dimmer }) : null,
                ),
              ),
              h(
                'div',
                { style: { flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: 6 } },
                props.openMessage
                  ? h(
                      GhostButton,
                      {
                        onClick: function () {
                          props.openMessage({ messageId: row.messageId });
                        },
                        title: '回到消息里定位这一条',
                      },
                      '看原文',
                    )
                  : null,
                row.todoId && props.goTodo
                  ? h(
                      GhostButton,
                      {
                        onClick: function () {
                          props.goTodo(row.todoId);
                        },
                        title: '打开由这条消息建的待办',
                      },
                      '去待办',
                    )
                  : null,
              ),
            );
          }),
        );
      }

      return h(
        'div',
        // 事项是长列表：根容器撑满高度，列表区自己滚动（overflowY:auto + minHeight:0），不然模块视图 overflow:hidden 会裁掉后面的事项
        { style: { display: 'flex', flexDirection: 'column', gap: 10, flex: 1, minHeight: 0, minWidth: 0 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', flex: '0 0 auto' } },
          filters.map(function (item) {
            var active = filter === item[0];
            var count = counts[item[0]] || 0;
            return h(
              'button',
              {
                key: item[0],
                onClick: function () {
                  if (filter === item[0]) return;
                  setFilter(item[0]);
                  setPage(0); // 换过滤回到第一页，避免停在上一过滤的页码
                },
                style: {
                  fontSize: 11.5,
                  padding: '4px 11px',
                  borderRadius: 999,
                  cursor: 'pointer',
                  fontFamily: 'inherit',
                  border: '1px solid ' + (active ? colorMix(DC.accent, 40) : DC.soft),
                  background: active ? DC.accentSoft : 'transparent',
                  color: active ? DC.accent : DC.dim,
                },
              },
              item[1] + (count ? ' ' + count : ''),
            );
          }),
          h('span', { style: { flex: 1 } }),
          status === 'ready' && loadError
            ? h('span', { style: { fontSize: 10.5, color: DC.error } }, loadError)
            : null,
        ),
        h(
          'div',
          { ref: itemWrapRef, style: { display: 'flex', gap: 14, flex: 1, minHeight: 0, minWidth: 0, alignItems: 'stretch', overflow: 'hidden' } },
          h(
            'div',
            { style: { flex: itemNarrow ? '1 1 auto' : '0 0 380px', minWidth: 0, minHeight: 0, display: itemNarrow && (selectedItem || itemError) ? 'none' : 'flex', flexDirection: 'column', gap: 8 } },
            h(
              'div',
              { style: { flex: 1, minHeight: 0, minWidth: 0, overflowY: 'auto', overflowX: 'hidden', paddingRight: 2 } },
              list,
            ),
            h('div', { style: { flex: '0 0 auto' } }, h(Pager, { page: state.page || 0, total: state.total || 0, size: 30, onPage: setPage })),
          ),
          (function () {
            if (!selectedItem && !itemError) {
              return !itemNarrow && items.length ? h(DetailPlaceholder, { title: '点一条事项看详情', hint: '要点、AI 结论与来源都在这里' }) : null;
            }
            var action = linkedAction.todoId && selectedItem && linkedAction.todoId === selectedItem.todoId ? linkedAction.action : null;
            var report = action && action.report;
            var st = loopMeta(action ? action.state : 'notified', action);
            return h(
              'div',
              { className: 'aiw-sec aiw-card', style: DETAIL_PANEL_STYLE() },
              itemNarrow ? h('div', { style: { marginBottom: 8 } }, h(GhostButton, { onClick: function () { setSelectedItem(null); setItemError(''); } }, '‹ 返回列表')) : null,
              itemError
                ? h(LoadErrorState, { title: '事项暂不可用', message: itemError, onRetry: function () { setItemError(''); setSelectedItem(null); } })
                : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'flex-start', gap: 8 } },
                      h('span', { style: { width: 3, alignSelf: 'stretch', borderRadius: 2, background: urgColor(selectedItem.urgency) || DC.dimmer, flex: '0 0 auto' } }),
                      h('div', { style: Object.assign({ flex: 1, minWidth: 0 }, DETAIL_TITLE_STYLE()) }, selectedItem.summary || '（没有要点）'),
                      h(GhostButton, { onClick: function () { setSelectedItem(null); } }, '关闭'),
                    ),
                    h(
                      'div',
                      { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                      h(Pill, { text: selectedItem.categoryLabel || categoryLabel(selectedItem.category), color: catColor(selectedItem.category) }),
                      selectedItem.urgency ? h(Pill, { text: selectedItem.urgency, color: urgColor(selectedItem.urgency) || DC.dimmer }) : null,
                      selectedItem.todoId ? h(Pill, { text: st.label, color: st.color }) : h(Pill, { text: '未建待办', color: DC.dimmer }),
                    ),
                    h('div', { style: { fontSize: 11, color: DC.dimmer } }, [selectedItem.chatName, selectedItem.senderName, clockOf(selectedItem.time)].filter(Boolean).join(' · ')),
                    selectedItem.reason
                      ? h('div', { style: { fontSize: 11.8, lineHeight: 1.7, color: DC.dim, background: DC.card2, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: 9, padding: '9px 12px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, selectedItem.reason)
                      : null,
                    h(
                      'div',
                      { style: { borderTop: '1px solid ' + DC.rowLine, paddingTop: 10 } },
                      h('div', { style: { fontSize: 10.2, color: DC.dimmer, letterSpacing: 0.6, marginBottom: 6 } }, '原始消息'),
                      srcMsg.loading
                        ? h('div', { style: { fontSize: 11.5, color: DC.dimmer } }, '正在读原始消息…')
                        : srcMsg.row
                          ? h('div', null,
                              srcMsg.row.quote ? h(QuoteBlock, { quote: srcMsg.row.quote, limit: 200 }) : null,
                              h('div', { style: { fontSize: 12, color: DC.dim, lineHeight: 1.7, background: DC.card2, borderRadius: 8, padding: '8px 10px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, srcMsg.row.text || '（空消息）'),
                              h('div', { style: { fontSize: 10.5, color: DC.dimmer, marginTop: 5 } }, [srcMsg.row.senderName, srcMsg.row.chatName, clockOf(srcMsg.row.time)].filter(Boolean).join(' · ')),
                            )
                          : h('div', { style: { fontSize: 11.5, color: DC.dimmer } }, '原始消息不在采集范围或已清理，点「查看原消息」去飞书看'),
                    ),
                    itemCtx.rows.length
                      ? h(
                          'div',
                          { style: { borderTop: '1px solid ' + DC.rowLine, paddingTop: 10 } },
                          h('button', {
                            onClick: function () { setItemCtx(function (prev) { return Object.assign({}, prev, { open: !prev.open }); }); },
                            style: { border: 0, background: 'transparent', color: DC.dimmer, fontSize: 10.2, letterSpacing: 0.6, cursor: 'pointer', padding: 0, fontFamily: 'inherit' },
                          }, (itemCtx.open ? '▾ ' : '▸ ') + '同会话上下文（' + itemCtx.rows.length + '）'),
                          itemCtx.open
                            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5, marginTop: 6 } },
                                itemCtx.rows.map(function (m) {
                                  return h('div', { key: m.id, style: { fontSize: 11.6, color: m.id === (srcMsg.row && srcMsg.row.id) ? DC.accent : DC.dim, background: DC.card2, borderRadius: 8, padding: '6px 9px', lineHeight: 1.5 } },
                                    h('span', { style: { color: DC.dimmer } }, (m.senderName || '？') + '：'),
                                    String(m.text || '').slice(0, 120));
                                }))
                            : null,
                        )
                      : null,
                    selectedItem.todoId
                      ? h(
                          'div',
                          { style: { borderTop: '1px solid ' + DC.rowLine, paddingTop: 10 } },
                          h('div', { style: { fontSize: 10.2, color: DC.dimmer, letterSpacing: 0.6, marginBottom: 6 } }, 'AI 分析结果'),
                          linkedAction.loading
                            ? h('div', { style: { fontSize: 11.5, color: DC.dimmer } }, '正在读处理记录…')
                            : !action
                              ? h('div', { style: { fontSize: 11.5, color: DC.dimmer } }, '这条待办还没发起 AI 处理，去待办页点「发起处理」')
                              : h('div', { style: { fontSize: 11.8, lineHeight: 1.7, color: DC.dim, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } },
                                  report ? report.conclusion : (action.answer || '（会话还没有产出结论）'),
                                  report && report.evidence && report.evidence.length
                                    ? h('ul', { style: { margin: '6px 0 0', paddingLeft: 18 } }, report.evidence.map(function (e, i) { return h('li', { key: i }, e.claim + ' · ' + e.source); }))
                                    : null,
                                  report && report.questions && report.questions.length
                                    ? h('ul', { style: { margin: '6px 0 0', paddingLeft: 18 } }, report.questions.map(function (q, i) { return h('li', { key: i }, (q.blocking ? '阻塞：' : '') + q.question); }))
                                    : null),
                        )
                      : null,
                    h(
                      'div',
                      { style: { display: 'flex', gap: 8, flexWrap: 'wrap', borderTop: '1px solid ' + DC.rowLine, paddingTop: 10 } },
                      props.openMessage ? h(GhostButton, { onClick: function () { props.openMessage({ messageId: selectedItem.messageId }); } }, '查看原消息') : null,
                      selectedItem.todoId && props.goTodo ? h(GhostButton, { onClick: function () { props.goTodo(selectedItem.todoId); } }, '去待办处理') : null,
                      h(GhostButton, { onClick: function () { setItemSaveExp(true); }, title: '把这条事项的可复用处理沉淀成经验卡' }, '收藏为经验'),
                    ),
                    itemSaveExp && selectedItem
                      ? h(SaveExperienceDialog, {
                          moduleId: moduleId,
                          notify: props.notify,
                          close: function () { setItemSaveExp(false); },
                          seed: {
                            title: String(selectedItem.summary || '').slice(0, 100),
                            symptom: String(selectedItem.reason || selectedItem.summary || ''),
                            rootCause: '',
                            steps: '',
                          },
                        })
                      : null,
                  ),
            );
          })(),
        ),
      );
    }

    /** 模块内容的壳：顶部 slim header（模块名 / preset / 闭环状态），子菜单交给左侧第二列。 */
    function ModuleView(props) {
      var module = props.module || {};
      var sub = props.sub || 'feishu';
      var preset = module.preset || module.triagePreset || '';

      // 模块闭环状态条：只看本模块的 action，counts 里排除终态（已发送/已忽略）
      // 顶层传了 loop 就订阅共享快照（不再各模块自轮询 /loop/state）
      var loopData = useLoopState(module.id || '', props.loop);
      var loopActions = loopData.loop.actions || [];
      var loopActiveRows = loopActions.filter(function (action) {
        return loopMeta(action.state).active;
      });
      var loopLatest = loopActiveRows.slice().sort(function (a, b) {
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      })[0] || null;
      var loopLatestInfo = loopLatest ? loopMeta(loopLatest.state, loopLatest) : null;
      // 「待我处理」= 待验收（review）：其余活跃态都是机器/用户在会话里推进，不需要在这里点
      var loopLimit = loopActiveRows.filter(function (action) {
        return action.state === 'review';
      }).length;
      var loopWarn = module.loop && !loopData.loop.notifyChat;
      var loopBar = null;
      if (module.loop || loopActions.length) {
        loopBar = h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
              padding: '5px 10px',
              border: '1px solid ' + (loopWarn ? colorMix(DC.error, 34) : DC.soft),
              borderRadius: 9,
              background: loopWarn ? colorMix(DC.error, 8) : DC.card,
              fontSize: 11.5,
              color: loopWarn ? DC.error : DC.dim,
            },
          },
          h('span', { style: { fontWeight: 620 } }, '飞书闭环'),
          h('span', null, '活跃 ' + loopActiveRows.length + ' 条' + (loopLimit ? ' · 待我处理 ' + loopLimit : '')),
          loopLatestInfo
            ? h(
                'span',
                { title: loopLatest.state === 'review' ? '去飞书卡片验收（更新于 ' + clockOf(loopLatest.updatedAt) + '）' : '最近更新 ' + clockOf(loopLatest.updatedAt) },
                h(Pill, { text: loopLatestInfo.label, color: loopLatestInfo.color, size: 10 }),
              )
            : h('span', null, '暂无进行中的处理'),
          loopWarn
            ? h(
                'span',
                {
                  onClick: function () {
                    if (props.openModuleAdmin) props.openModuleAdmin();
                    else if (props.onSettings) props.onSettings();
                  },
                  style: { color: DC.error, cursor: 'pointer', textDecoration: 'underline' },
                },
                '闭环已开但未配通知群，去设置配置（群 + 飞书通道）',
              )
            : null,
        );
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', height: '100%', flex: 1, minHeight: 0 } },
        h(
          'div',
          { style: { flex: '0 0 auto', display: 'flex', flexDirection: 'column', gap: 8, padding: '2px 2px 8px' } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 15, fontWeight: 700, color: DC.text } }, module.name || module.id),
            props.onSettings && sub !== 'settings' ? h(GhostButton, { onClick: props.onSettings }, '业务线设置') : null,
            preset ? h(Pill, { text: preset, color: DC.accent, size: 10 }) : null,
          ),
          loopBar,
        ),
        h(
          'div',
          {
            style: {
              flex: 1,
              minHeight: 0,
              display: 'flex',
              flexDirection: 'column',
              overflowY: sub === 'feishu' || sub === 'todos' ? 'hidden' : 'auto',
              paddingBottom: sub === 'feishu' || sub === 'todos' ? 0 : 12,
            },
          },
          props.children,
        ),
      );
    }

    /** 模块设置表单：保存即写 /modules/save，采集端下次路由就按新配置走。
     *  群归属由「群分类映射」决定，这里只读展示映射到本模块的群，不再手动绑群。 */
    function ModuleSettings(props) {
      var module = props.module || {};
      // 采集设置：本页自取 /feishu/state（只在设置页打开时轮询这一份，不影响消息列表）
      var [collect, setCollect] = useState({ config: null, presets: [], triagePreset: '', error: '' });
      var [collectReload, setCollectReload] = useState(0);
      var [pollDraft, setPollDraft] = useState('300');
      var [pollCustomDraft, setPollCustomDraft] = useState('');
      var [backfillDraft, setBackfillDraft] = useState('');
      var [collectStatus, setCollectStatus] = useState(null);
      useEffect(function () {
        if (!props.showCollect) return undefined;
        var aliveCollect = true;
        Promise.all([api('/state'), api('/feishu/presets')]).then(function (results) {
          if (!aliveCollect) return;
          var feishu = (results[0] && results[0].feishu) || results[0] || {};
          var config = feishu.config || {};
          var presetPayload = results[1] || {};
          var list = Array.isArray(presetPayload.presets) ? presetPayload.presets : [];
          var current = String(config.triagePreset || presetPayload.triagePreset || '');
          setCollect({ config: config, presets: list, triagePreset: current, error: '' });
          var seconds = Number(config.pollSeconds) > 0 ? Math.round(Number(config.pollSeconds)) : 0;
          if (seconds) {
            if ([15, 30, 60, 300].indexOf(seconds) >= 0) { setPollDraft(String(seconds)); setPollCustomDraft(''); }
            else { setPollDraft('custom'); setPollCustomDraft(String(Math.max(10, Math.min(3600, seconds)))); }
          } else {
            var mins = Math.max(1, Number(config.pollMinutes) || 5);
            if (mins === 1 || mins === 5) { setPollDraft(String(mins * 60)); setPollCustomDraft(''); }
            else { setPollDraft('custom'); setPollCustomDraft(String(Math.max(10, Math.min(3600, mins * 60)))); }
          }
          setBackfillDraft(String(config.backfillHours || 24));
        }).catch(function (error) {
          if (aliveCollect) setCollect({ config: null, presets: [], triagePreset: '', error: String((error && error.message) || error) });
        });
        return function () { aliveCollect = false; };
      }, [props.showCollect, collectReload]);
      var collectConfig = collect.config || {};
      var applyFeishuConfig = function (patch, doneText) {
        setCollectStatus({ kind: 'saving', text: '正在保存…' });
        api('/feishu/config', patch).then(function (result) {
          if (!result || result.ok === false) {
            setCollectStatus({ kind: 'err', text: (result && result.error) || '保存失败' });
            return;
          }
          setCollectStatus({ kind: 'ok', text: doneText || '已保存' });
          setCollectReload(function (n) { return n + 1; });
          if (props.reload) props.reload();
        }).catch(function (error) {
          setCollectStatus({ kind: 'err', text: String((error && error.message) || error) });
        });
      };
      var [form, setForm] = useState(function () {
        return {
          id: module.id || '',
          name: module.name || '',
          enabled: module.enabled !== false,
          matchText: (module.match || []).join(', '),
          watchAll: !!module.watchAll,
          preset: module.preset || '',
          triagePreset: module.triagePreset || '',
          autoTodo: module.autoTodo !== false,
          items: module.items !== false,
          loop: !!module.loop,
          // 闭环开会话落在哪个工作区（空=不指定，交给外壳默认工作区）
          workspaceId: module.workspaceId || '',
          cwd: module.cwd || '',
          provider: module.provider || '',
          model: module.model || '',
        };
      });
      var [meta, setMeta] = useState({ chats: [], presets: [], mappedChats: [] });
      // 外壳工作区列表（RUNTIME.workspaces.list 是 {getSnapshot, subscribe} 源）
      var [workspaces, setWorkspaces] = useState([]);
      var [advanced, setAdvanced] = useState(false);
      var [saving, setSaving] = useState(false);
      var [armDelete, setArmDelete] = useState(false);
      // 保存 / 删除就地反馈：全局 toast 在遮罩背后看不见
      var [saveStatus, setSaveStatus] = useState(null);
      var [deleteStatus, setDeleteStatus] = useState(null);
      var alive = useRef(true);

      // 映射群随分类分配变化：进页面、保存后都重取一次，保证看到的是最新映射
      var loadMeta = function () {
        // /modules 回 chats（查群名）、presets、全量 modules（每项带 mappedChats）
        return api('/modules')
          .then(function (payload) {
            if (!alive.current) return;
            if (!payload || payload.ok === false) return;
            var list = Array.isArray(payload.modules) ? payload.modules : [];
            var self = null;
            list.forEach(function (row) {
              if (row && row.id === form.id) self = row;
            });
            setMeta({
              chats: payload.chats || [],
              presets: payload.presets || [],
              mappedChats: self && Array.isArray(self.mappedChats) ? self.mappedChats.map(String) : [],
            });
          })
          .catch(function () {});
      };

      useEffect(function () {
        alive.current = true;
        loadMeta();
        return function () { alive.current = false; };
      }, []);

      // 工作区列表：WorkspaceSnapshot.items（WorkspaceView[]）。源可能还没就绪，
      // 拿不到就保持空列表（下拉只剩「默认（不指定）」），不阻塞表单。
      useEffect(function () {
        alive.current = true;
        var source = RUNTIME && RUNTIME.workspaces && RUNTIME.workspaces.list;
        if (!source || typeof source.getSnapshot !== 'function') return undefined;
        var readList = function () {
          if (!alive.current) return;
          var snapshot = null;
          try { snapshot = source.getSnapshot(); } catch (error) { return; }
          var items = snapshot && Array.isArray(snapshot.items) ? snapshot.items : [];
          setWorkspaces(items.filter(function (row) { return row && row.workspaceId; }));
        };
        readList();
        if (typeof source.subscribe !== 'function') return undefined;
        var unsubscribe = null;
        try { unsubscribe = source.subscribe(readList); } catch (error) { return undefined; }
        return function () {
          alive.current = false;
          if (typeof unsubscribe === 'function') unsubscribe();
        };
      }, []);

      var setField = function (key, value) {
        setForm(function (prev) {
          var next = Object.assign({}, prev);
          next[key] = value;
          return next;
        });
      };
      var notify = function (message) {
        if (props.notify) props.notify(message);
      };

      var save = function () {
        if (saving) return;
        var name = String(form.name || '').trim();
        if (!name) {
          setSaveStatus({ kind: 'err', text: '给模块起个名字' });
          notify('给模块起个名字');
          return;
        }
        setSaving(true);
        setSaveStatus({ kind: 'saving', text: '正在保存…' });
        var payload = {
          id: form.id,
          name: name,
          enabled: !!form.enabled,
          match: String(form.matchText || '')
            .split(/[,，、\s]+/)
            .map(function (s) { return s.trim().toLowerCase(); })
            .filter(Boolean),
          watchAll: !!form.watchAll,
          preset: form.preset || '',
          triagePreset: form.triagePreset || '',
          autoTodo: !!form.autoTodo,
          items: !!form.items,
          loop: !!form.loop,
          workspaceId: String(form.workspaceId || '').trim(),
          cwd: String(form.cwd || '').trim(),
          provider: String(form.provider || '').trim(),
          model: String(form.model || '').trim(),
        };
        api('/modules/save', { module: payload })
          .then(function (result) {
            setSaving(false);
            if (!result || result.ok === false) {
              setSaveStatus({ kind: 'err', text: (result && result.error) || '保存失败' });
              notify((result && result.error) || '保存失败');
              return;
            }
            setSaveStatus({ kind: 'ok', text: '已保存，即时生效' });
            notify('已保存，即时生效');
            // 保存不改群归属（绑定由分类映射决定），但重取一次让映射群列表保持最新
            loadMeta();
            if (props.reload) props.reload();
          })
          .catch(function (error) {
            setSaving(false);
            var message = String(error && error.message ? error.message : error);
            setSaveStatus({ kind: 'err', text: message });
            notify(message);
          });
      };

      var remove = function () {
        if (!armDelete) {
          setArmDelete(true);
          return;
        }
        setDeleteStatus({ kind: 'saving', text: '正在删除…' });
        api('/modules/delete', { id: form.id })
          .then(function (result) {
            if (!result || result.ok === false) {
              setDeleteStatus({ kind: 'err', text: (result && result.error) || '删除失败' });
              notify((result && result.error) || '删除失败');
              return;
            }
            setDeleteStatus({ kind: 'ok', text: '模块已删除' });
            notify('模块已删除');
            if (props.reload) props.reload();
          })
          .catch(function (error) {
            var message = String(error && error.message ? error.message : error);
            setDeleteStatus({ kind: 'err', text: message });
            notify(message);
          });
      };

      var labelStyle = { fontSize: 11.5, color: DC.dimmer, flex: '0 0 88px', paddingTop: 6 };
      var groupTitle = function (text) {
        return h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 10.5, letterSpacing: 0.6, color: DC.accent, fontWeight: 600, margin: '10px 0 2px', paddingTop: 8, borderTop: '1px solid ' + DC.rowLine } },
          h('span', { style: { width: 3, height: 10, borderRadius: 2, background: DC.grad !== 'none' ? DC.grad : DC.accent } }), text);
      };
      var fieldRow = function (label, control) {
        return h(
          'div',
          { style: { display: 'flex', alignItems: 'flex-start', gap: 8 } },
          h('span', { style: labelStyle }, label),
          h('div', { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 } }, control),
        );
      };
      // 下拉样式必须先于 collectCard 定义：collectCard 是立即求值表达式，晚定义会拿到 undefined 变原生灰面板
      var selectStyle = { fontSize: 12, background: DC.card2, color: DC.dim, border: '1px solid ' + DC.border, borderRadius: 8, padding: '5px 7px', fontFamily: 'inherit', maxWidth: 320, cursor: 'pointer', colorScheme: 'dark' };
      // 采集两个下拉：与工作区下拉同款，仅收为内容宽不占满
      var collectSelectStyle = Object.assign({}, selectStyle, { width: 'auto', alignSelf: 'flex-start' });
      var collectCard = props.showCollect
        ? h(
            Card,
            { title: '飞书采集设置', icon: h(IconFeishu, { size: 13 }) },
            collect.error ? h('div', { style: { fontSize: 11.5, color: DC.error } }, '采集配置读不出来：' + collect.error) : null,
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
              fieldRow('采集间隔', h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
                h('select', {
                  value: pollDraft,
                  onChange: function (event) {
                    var value = event.target.value;
                    setPollDraft(value);
                    if (value === 'custom' && !pollCustomDraft) setPollCustomDraft('30');
                  },
                  style: collectSelectStyle,
                },
                  [
                    { value: '15', label: '15 秒（准实时）' },
                    { value: '30', label: '30 秒' },
                    { value: '60', label: '1 分钟' },
                    { value: '300', label: '5 分钟' },
                    { value: 'custom', label: '自定义秒数' },
                  ].map(function (item) { return h('option', { key: item.value, value: item.value }, item.label); })),
                pollDraft === 'custom' ? h(TextInput, { value: pollCustomDraft, onChange: setPollCustomDraft, style: { width: 64 } }) : null,
                pollDraft === 'custom' ? h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, '秒（10–3600）') : null,
              )),
              fieldRow('首次回填（小时）', h(TextInput, { value: backfillDraft, onChange: setBackfillDraft, style: { width: 72 } })),
              fieldRow('采集开关', h(
                'div',
                { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } },
                h(FeishuToggle, { on: !!collectConfig.matchMe, label: '群消息只看 @我/@机器人', onChange: function (next) { applyFeishuConfig({ matchMe: next }, '已保存'); } }),
                h(FeishuToggle, { on: collectConfig.autoTriage !== false, label: '新消息自动分析', onChange: function (next) { applyFeishuConfig({ autoTriage: next }, next ? '已开启自动分析' : '已关闭自动分析'); } }),
                h(FeishuToggle, { on: collectConfig.autoTodo !== false, label: '自动生成待办', onChange: function (next) { applyFeishuConfig({ autoTodo: next }, '已保存'); } }),
              )),
              fieldRow('AI 默认预设', h(
                'select',
                {
                  value: collect.triagePreset,
                  onChange: function (event) { applyFeishuConfig({ triagePreset: event.target.value }, '分析预设已切换：' + event.target.value); },
                  style: collectSelectStyle,
                },
                collect.presets.length
                  ? collect.presets.map(function (item) { return h('option', { key: item.id, value: item.id }, item.name || item.id); })
                  : h('option', { value: '' }, '（未接入预设置服务，用全局默认）'),
              )),
              fieldRow('维护操作', h(
                'div',
                { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                h(GhostButton, {
                  title: '对最近没有业务线标记的消息跑一轮轻量 AI 归类',
                  onClick: function () { api('/feishu/biz/backfill', { limit: 24 }).then(function (r) { if (props.notify) props.notify(r && r.ok ? '已开始补析 ' + (r.started || 0) + ' 条' : (r && r.error) || '补析没启动'); }); },
                }, '补析业务线'),
                h(GhostButton, {
                  title: '把各会话更早的消息拉回来给 AI 分类当上下文',
                  onClick: function () { api('/feishu/history', { pages: 10 }).then(function (r) { if (props.notify) props.notify(r && r.ok ? '历史补拉已开始' : (r && r.error) || '历史补拉没启动'); }); },
                }, '补拉历史'),
                h(GhostButton, {
                  title: '补回被引用的原消息，作废受影响旧分析',
                  onClick: function () { api('/feishu/thread/repair', {}).then(function (r) { if (props.notify) props.notify(r && r.ok ? '已补 ' + r.added + ' 条原消息' : (r && r.error) || '补拉没启动'); }); },
                }, '补被引用原消息'),
                h(GhostButton, {
                  title: 'AI 汇总本周消息与完成待办，写进笔记',
                  onClick: function () { api('/feishu/digest', {}).then(function (r) { if (props.notify) props.notify(r && r.ok ? '周报已写进笔记：' + r.note : (r && r.error) || '周报没生成'); }); },
                }, '生成周报'),
              )),
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                h(GhostButton, {
                  active: true,
                  onClick: function () {
                    var seconds = pollDraft === 'custom' ? Math.round(Number(pollCustomDraft)) : Number(pollDraft);
                    if (!Number.isFinite(seconds)) seconds = 300;
                    seconds = Math.max(10, Math.min(3600, seconds));
                    var minuteTier = pollDraft === '60' || pollDraft === '300';
                    var payload = minuteTier
                      ? { pollSeconds: null, pollMinutes: seconds === 60 ? 1 : 5 }
                      : { pollSeconds: seconds, pollMinutes: Math.max(1, Math.ceil(seconds / 60)) };
                    payload.backfillHours = Math.max(1, Math.min(720, Number(backfillDraft) || 24));
                    applyFeishuConfig(payload, minuteTier ? '采集间隔已保存（每 ' + payload.pollMinutes + ' 分钟）' : '采集间隔已保存（每 ' + seconds + ' 秒）');
                  },
                }, '保存间隔与回填'),
                collectStatus ? h(InlineFeedback, { status: collectStatus }) : null,
              ),
              h('div', { style: { fontSize: 10.5, lineHeight: 1.6, color: DC.dimmer } },
                '采集用你的飞书身份（scope=user），无需把机器人拉进业务群。间隔越短越实时，注意飞书接口频率。'),
            ),
          )
        : null;

      // 工作区下拉选项：标题重复时附路径区分；已保存但已被删除的工作区也留一个占位项，免得下拉显示空白
      var workspaceTitleCount = {};
      workspaces.forEach(function (row) {
        var key = String(row.title || row.path || row.workspaceId);
        workspaceTitleCount[key] = (workspaceTitleCount[key] || 0) + 1;
      });
      var workspaceOptions = workspaces.map(function (row) {
        var title = String(row.title || row.path || row.workspaceId);
        var label = workspaceTitleCount[title] > 1 && row.path ? title + ' — ' + row.path : title;
        return { value: String(row.workspaceId), label: label, path: String(row.path || ''), title: title };
      });
      var missingWorkspace = !!form.workspaceId && !workspaceOptions.some(function (row) { return row.value === form.workspaceId; });
      if (missingWorkspace) {
        workspaceOptions = workspaceOptions.concat([{ value: String(form.workspaceId), label: String(form.workspaceId) + '（工作区已不存在）', path: '', title: '' }]);
      }

      // —— 映射群聊（只读）——
      // 群归属由「群分类 → 模块」映射决定：宿主 /modules 为每个模块现算 mappedChats。
      // 这里只展示，不再手动绑群；要调整去「监听群聊」改群分类或分类映射。
      var chatIndex = {};
      meta.chats.forEach(function (row) {
        if (row && row.chatId) chatIndex[String(row.chatId)] = row;
      });
      var mappedRows = (meta.mappedChats || []).map(String).map(function (chatId) {
        var row = chatIndex[chatId] || null;
        return {
          chatId: chatId,
          name: row && row.name ? String(row.name) : '',
          unread: row && row.unread ? Number(row.unread) : 0,
          missing: !row,
        };
      });
      // 去「监听群聊」的分组面板：宿主在渲染时传 openClasses（导航）；单测直接渲染时缺省就 no-op
      var openClasses = function () {
        if (typeof props.openClasses === 'function') props.openClasses();
      };

      // 每个映射群一行：群名（没采到的显示 chatId）+ 未读数；不可勾选，只读
      var mappedRow = function (item) {
        return h(
          'div',
          {
            key: 'mapped:' + item.chatId,
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 7,
              minWidth: 0,
              padding: '4px 8px',
              borderRadius: 7,
              border: DC.edgeW + 'px solid ' + DC.cardEdge,
              background: 'transparent',
              fontSize: 11.8,
              color: DC.dim,
            },
          },
          h('span', { style: { width: 16, flex: '0 0 auto', fontSize: 10, color: DC.dimmer } }, item.missing ? '?' : '#'),
          h(
            'span',
            {
              title: item.chatId,
              style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            },
            item.name || item.chatId,
          ),
          item.missing ? h(Pill, { text: '未采集', color: DC.warn, size: 9 }) : null,
          item.unread ? h('span', { style: { fontSize: 10, color: DC.error } }, String(item.unread)) : null,
        );
      };

      if (props.onlyCollect) return collectCard;
      return h(
        'div',
        // 宽面板上两栏并排（采集设置在左、模块设置在右），窄面板自动叠成一列；不再把内容锁在中间一条
        { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(440px, 100%), 1fr))', gap: 14, width: '100%', alignItems: 'start' } },
        collectCard,
        h(
        Card,
        {
          title: '模块设置',
          icon: h(IconGrid, { size: 13 }),
          extra: h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h(Pill, { text: form.id, color: DC.dimmer, size: 10 }),
            h(GhostButton, { onClick: save, active: true, disabled: saving, title: '保存后立即生效，不用重启' }, saving ? '保存中…' : '保存'),
            h(GhostButton, {
              title: '把当前配置导出为 JSON（复制到剪贴板）',
              onClick: function () {
                try {
                  navigator.clipboard.writeText(JSON.stringify(form, null, 2));
                  notify('配置已复制到剪贴板');
                } catch (e) { notify('复制失败：' + String(e && e.message || e)); }
              },
            }, '导出'),
            h(GhostButton, {
              title: '粘贴 JSON 覆盖当前表单（仍需点保存生效）',
              onClick: function () {
                var raw = window.prompt('粘贴配置 JSON：');
                if (!raw) return;
                try {
                  var parsed = JSON.parse(raw);
                  setForm(function (prev) { return Object.assign({}, prev, parsed, { id: prev.id }); });
                  notify('已导入表单，点保存生效');
                } catch (e) { notify('JSON 解析失败：' + String(e && e.message || e)); }
              },
            }, '导入'),
          ),
        },
        saveStatus ? h(InlineFeedback, { status: saveStatus }) : null,
        fieldRow('名称', h(TextInput, { value: form.name, placeholder: '模块名，显示在导航里', onChange: function (v) { setField('name', v); } })),
        fieldRow(
          '匹配关键词',
          h(TextInput, { value: form.matchText, placeholder: '逗号分隔，如 qhr, 缺陷系统；会话名包含即归入', onChange: function (v) { setField('matchText', v); } }),
        ),
        fieldRow(
          '开关',
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
            h(FeishuToggle, { on: !!form.enabled, label: '启用', title: '关掉后这个模块不再出现在导航里，消息回落到通用', onChange: function (v) { setField('enabled', v); } }),
            // watchAll 跟着映射走：全量监听映射到本模块的群（宿主按分类映射现算，旧绑定仍兼容）
            h(FeishuToggle, { on: !!form.watchAll, label: 'watchAll 全量监听', title: '映射到本模块的群不再等 @ 我，消息全部采集（注意 token 消耗）', onChange: function (v) { setField('watchAll', v); } }),
            h(FeishuToggle, { on: !!form.autoTodo, label: '自动建待办', title: 'AI 分析后自动把需要行动的消息转成待办', onChange: function (v) { setField('autoTodo', v); } }),
            h(FeishuToggle, { on: !!form.items, label: '事项专区', title: '在模块里展示消息要点卡片', onChange: function (v) { setField('items', v); } }),
            h(FeishuToggle, { on: !!form.loop, label: '飞书闭环', title: '处理完由飞书卡片确认发送', onChange: function (v) { setField('loop', v); } }),
          ),
        ),
        groupTitle('路由与监听'),
        fieldRow(
          '映射群聊',
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
            // 群归属由分类映射决定：宿主按 group-classes 的 assign→moduleId 现算 mappedChats，这里只读展示
            h('span', { style: { fontSize: 10.8, color: DC.dimmer, lineHeight: 1.7 } },
              '群归属由「群分类 → 模块」映射决定，这里只读展示；要调整去「监听群聊」把群分到分类、再把分类映射到本模块。'),
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              h('span', { style: { fontSize: 11.5, fontWeight: 620, color: DC.dim } }, '映射群聊 (' + mappedRows.length + ')'),
              h(GhostButton, {
                onClick: openClasses,
                title: '打开「监听群聊」：管理群分类与分类映射',
              }, '去「监听群聊」管理'),
            ),
            mappedRows.length
              ? h(
                  'div',
                  {
                    style: {
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(min(220px, 100%), 1fr))',
                      gap: 3,
                      maxHeight: 300,
                      overflowY: 'auto',
                      paddingRight: 2,
                    },
                  },
                  mappedRows.map(mappedRow),
                )
              : null,
            !mappedRows.length
              ? h(
                  'div',
                  {
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap',
                      padding: '6px 8px',
                      borderRadius: 8,
                      border: '1px dashed ' + DC.border,
                      fontSize: 11.5,
                      color: DC.dimmer,
                      lineHeight: 1.6,
                    },
                  },
                  h('span', { style: { flex: '1 1 200px', minWidth: 0 } }, form.id === 'general'
                    ? '暂无映射群。通用收未分类消息：没被其他模块分类或关键词命中的群会自动落到这里。'
                    : '暂无映射群，去「监听群聊」把群分类并映射到本模块',
                  ),
                  form.id === 'general'
                    ? null
                    : h(GhostButton, { onClick: openClasses, active: true, title: '打开「监听群聊」' }, '去「监听群聊」'),
                )
              : null,
          ),
        ),
        groupTitle('AI 预设'),
        fieldRow(
          '处理预设',
          h(
            'select',
            { value: form.preset, onChange: function (event) { setField('preset', event.target.value); }, style: selectStyle },
            h('option', { value: '' }, '跟随全局'),
            meta.presets.map(function (item) {
              return h('option', { key: item.id, value: item.id }, item.name || item.id);
            }),
          ),
        ),
        fieldRow(
          '分析预设',
          h(
            'select',
            { value: form.triagePreset, onChange: function (event) { setField('triagePreset', event.target.value); }, style: selectStyle },
            h('option', { value: '' }, '跟随全局'),
            meta.presets.map(function (item) {
              return h('option', { key: item.id, value: item.id }, item.name || item.id);
            }),
          ),
        ),
        groupTitle('会话工作区'),
        fieldRow(
          '工作区',
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            h(
              'select',
              {
                value: form.workspaceId || '',
                onChange: function (event) { setField('workspaceId', event.target.value); },
                style: selectStyle,
                title: '闭环「去完成」时在这个工作区里开会话',
              },
              h('option', { value: '' }, '默认（不指定）'),
              workspaceOptions.map(function (item) {
                return h('option', { key: item.value, value: item.value, title: item.path || '' }, item.label);
              }),
            ),
            h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, '选了工作区，开会话就以它为准；cwd 只在没选工作区时回落'),
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h(GhostButton, { onClick: function () { setAdvanced(!advanced); } }, advanced ? '收起高级' : '高级设置'),
          h('span', { style: { flex: 1 } }),
          h(
            GhostButton,
            { tone: 'danger', active: armDelete, onClick: remove, title: armDelete ? '再点一次确认删除' : '删除这个模块' },
            armDelete ? '再点一次确认删除' : '删除模块',
          ),
        ),
        deleteStatus ? h(InlineFeedback, { status: deleteStatus }) : null,
        advanced
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 4, borderTop: '1px solid ' + DC.rowLine } },
              fieldRow('cwd', h(TextInput, { value: form.cwd, placeholder: '没选工作区时开会话的工作目录（空=全局）', onChange: function (v) { setField('cwd', v); } })),
              fieldRow('provider', h(TextInput, { value: form.provider, placeholder: '空=全局', onChange: function (v) { setField('provider', v); } })),
              fieldRow('model', h(TextInput, { value: form.model, placeholder: '空=全局', onChange: function (v) { setField('model', v); } })),
            )
          : null,
        ),
        );
    }

    /**
     * 监听群聊分组（G2）：手动分类管理 + 群分配。
     * 取数 GET /group-classes（classes + assign + chats），每个写操作成功后整份重取，
     * 保证分类计数、未分配群、映射模块名都是同一个快照。
     */
    /** 全局设置：分析文件存储文件夹（经验库根目录）。分析沉淀的经验 md 文件存这里，可指定任意文件夹。 */
    function AnalysisStorageSetting(props) {
      var [root, setRoot] = useState('');
      var [resolved, setResolved] = useState('');
      var [status, setStatus] = useState(null);
      var [loaded, setLoaded] = useState(false);
      useEffect(function () {
        var alive = true;
        api('/experience/config').then(function (p) {
          if (!alive) return;
          if (p && p.ok) { setRoot(p.root || ''); setResolved(p.resolvedRoot || p.root || ''); }
          setLoaded(true);
        }).catch(function () { if (alive) setLoaded(true); });
        return function () { alive = false; };
      }, []);
      var commit = function (next) {
        var dir = String(next || '').trim();
        if (!dir) { setStatus({ kind: 'err', text: '文件夹不能为空' }); return; }
        if (dir === root) return;
        setStatus({ kind: 'saving', text: '正在切换目录并重建索引…' });
        api('/experience/config', { root: dir }).then(function (p) {
          if (!p || !p.ok) throw new Error((p && p.error) || '切换失败');
          setRoot(p.root || dir);
          setResolved(p.root || dir);
          setStatus({ kind: 'ok', text: '分析文件存储文件夹已改为 ' + (p.root || dir) });
          if (props.notify) props.notify('分析文件存储文件夹已改为 ' + (p.root || dir));
        }).catch(function (e) {
          setStatus({ kind: 'err', text: String((e && e.message) || e) });
        });
      };
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '10px 12px', border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: 10, background: DC.card } },
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' } },
          h('span', { style: { fontSize: 12.5, fontWeight: 700, color: DC.text } }, '分析文件存储文件夹'),
          h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, '分析沉淀的经验文件（经验库）存这里，可指定任意文件夹')),
        h(CwdInput, { value: root, placeholder: loaded ? '例如 E:/knowledge' : '读取中…', onCommit: commit }),
        resolved ? h('span', { style: { fontSize: 10.5, color: DC.dim, fontFamily: 'monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: resolved }, '当前：' + resolved) : null,
        status ? h('span', { style: { fontSize: 11, color: status.kind === 'err' ? DC.error : status.kind === 'ok' ? DC.ok : DC.dimmer } }, status.text) : null);
    }

    /** 统一设置页：上=当前模块设置，下=全局设置（飞书采集 + 模块注册 / 通知机器人）。 */
    function SettingsView(props) {
      var mod = props.module || null;
      var sectionHead = function (title, hint) {
        return h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, margin: '4px 0 2px' } },
          h('span', { style: { fontSize: 13.5, fontWeight: 700, color: DC.text } }, title),
          hint ? h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, hint) : null);
      };
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 12, width: '100%', minWidth: 0 } },
        sectionHead('模块设置', mod ? (mod.name || mod.id) : '未选择业务线'),
        mod
          ? h(ModuleSettings, { module: mod, reload: props.reload, notify: props.notify, showCollect: false, openClasses: props.openClasses })
          : h(DarkEmptyState, { title: '先选一条业务线', hint: '模块设置针对当前业务线；全局设置在下方' }),
        sectionHead('全局设置', '飞书采集 / 模块注册 / 通知机器人 / 分析文件存储'),
        h(ModuleSettings, { showCollect: true, onlyCollect: true, reload: props.reload, notify: props.notify }),
        h(ModuleAdmin, { data: props.data, notify: props.notify, reload: props.reload, go: props.go, close: props.close }),
        h(AnalysisStorageSetting, { notify: props.notify }),
      );
    }

    function GroupClassesPanel(props) {
      var [state, setState] = useState({ status: 'loading', classes: [], assign: {}, chats: [], modules: [], error: '' });
      // filter：'' 全部 / CLASS_FILTER_NONE 通用（未分类） / 具体分类 id
      var [filter, setFilter] = useState('');
      var [query, setQuery] = useState('');
      var [newName, setNewName] = useState('');
      var [newModule, setNewModule] = useState('');
      var [renaming, setRenaming] = useState('');
      var [renameValue, setRenameValue] = useState('');
      var [selected, setSelected] = useState({});
      var [batchTarget, setBatchTarget] = useState('');
      // 业务线卡片视角：openModule=null 看卡片网格；'general' 看未分类；否则看该模块绑定群
      var [openModule, setOpenModule] = useState(null);
      var [addOpen, setAddOpen] = useState(false);
      var [addQuery, setAddQuery] = useState('');
      var [showClasses, setShowClasses] = useState(false);
      var [showAllGroups, setShowAllGroups] = useState(false);
      var [armDelete, setArmDelete] = useState('');
      var [busy, setBusy] = useState(false);
      var [status, setStatus] = useState(null);
      var [refreshing, setRefreshing] = useState(false);
      var alive = useRef(true);

      var load = useCallback(function () {
        return Promise.all([
          api('/group-classes'),
          // 模块名只用来给人看（分类行映射回显、映射下拉），拿不到不阻塞分类本身
          api('/modules').catch(function () {
            return null;
          }),
        ])
          .then(function (results) {
            if (!alive.current) return;
            var payload = results && results[0];
            if (!payload || payload.ok === false) {
              setState(function (prev) {
                return Object.assign({}, prev, { status: 'error', error: String((payload && payload.error) || '接口没有返回分类数据') });
              });
              return;
            }
            var modulesPayload = results[1];
            setState({
              status: 'ready',
              classes: Array.isArray(payload.classes) ? payload.classes : [],
              assign: payload.assign && typeof payload.assign === 'object' ? payload.assign : {},
              chats: Array.isArray(payload.chats) ? payload.chats : [],
              modules: modulesPayload && Array.isArray(modulesPayload.modules) ? modulesPayload.modules : [],
              error: '',
            });
          })
          .catch(function (error) {
            if (!alive.current) return;
            setState(function (prev) {
              return Object.assign({}, prev, { status: 'error', error: String(error && error.message ? error.message : error) });
            });
          });
      }, []);

      useEffect(function () {
        alive.current = true;
        load();
        return function () {
          alive.current = false;
        };
      }, [load]);

      // 写操作统一走这里：就地反馈 + 成功后重取；busy 期间拒绝连点
      var runAction = function (pathname, body, okText) {
        if (busy) return Promise.resolve(false);
        setBusy(true);
        setStatus({ kind: 'saving', text: '正在保存…' });
        return api(pathname, body)
          .then(function (result) {
            if (!result || result.ok === false) {
              setStatus({ kind: 'err', text: String((result && result.error) || '操作失败') });
              return false;
            }
            setStatus({ kind: 'ok', text: okText });
            return load().then(function () {
              return true;
            });
          })
          .catch(function (error) {
            setStatus({ kind: 'err', text: String(error && error.message ? error.message : error) });
            return false;
          })
          .then(function (value) {
            if (alive.current) setBusy(false);
            return value;
          });
      };

      // 让宿主立刻采一轮飞书：新拉进机器人的群才会出现在群分配列表里
      var refreshGroups = function () {
        if (refreshing) return false;
        setRefreshing(true);
        setStatus({ kind: 'saving', text: '正在刷新群列表…' });
        return api('/feishu/refresh', {})
          .then(function (result) {
            if (result && result.ok === false) {
              setStatus({ kind: 'err', text: String(result.error || '刷新失败') });
              return load();
            }
            return load().then(function () {
              if (alive.current) setStatus({ kind: 'ok', text: '群列表已刷新' });
            });
          })
          .catch(function (error) {
            if (alive.current) setStatus({ kind: 'err', text: String(error && error.message ? error.message : error) });
          })
          .then(function () {
            if (alive.current) setRefreshing(false);
          });
      };

      var classes = state.classes
        .filter(function (cls) {
          return cls && cls.id;
        })
        .slice()
        .sort(function (a, b) {
          var ao = a.id === 'general' ? 9999 : Number.isFinite(a.order) ? a.order : 999;
          var bo = b.id === 'general' ? 9999 : Number.isFinite(b.order) ? b.order : 999;
          return ao - bo;
        });
      var classIndex = {};
      classes.forEach(function (cls) {
        classIndex[cls.id] = cls;
      });
      var moduleNameById = {};
      state.modules.forEach(function (mod) {
        if (mod && mod.id) moduleNameById[mod.id] = String(mod.name || mod.id);
      });
      var moduleOptions = state.modules.filter(function (mod) {
        return mod && mod.id && mod.id !== 'general';
      });
      var groups = state.chats.filter(function (row) {
        return row && row.type === 'group';
      });
      // 分类归属：assign 里指向不存在分类的 chatId 视为未分配（宿主 normalize 也会清掉）；
      // 老宿主没在 chats 行上补 classId 时回落 assign 映射
      var classIdOfChat = function (row) {
        var cid = String((row && (row.classId || state.assign[String(row.chatId)])) || '');
        return cid && classIndex[cid] ? cid : '';
      };
      var classNameOf = function (cid) {
        return cid && classIndex[cid] ? classIndex[cid].name : '通用';
      };
      var countOfClass = function (cid) {
        return groups.filter(function (row) {
          return classIdOfChat(row) === cid;
        }).length;
      };
      // 未分类 / 显式归「通用」/ 指向已删分类，都按「通用」口径统计
      var unassignedCount = groups.filter(function (row) {
        var cid = classIdOfChat(row);
        return !cid || cid === 'general';
      }).length;

      var keyword = query.trim().toLowerCase();
      var selectedIds = Object.keys(selected).filter(function (id) {
        return !!selected[id];
      });

      var selectStyle = {
        fontSize: 11.5,
        background: DC.card2,
        color: DC.dim,
        border: '1px solid ' + DC.border,
        borderRadius: 8,
        padding: '4px 7px',
        fontFamily: 'inherit',
        maxWidth: 190,
        cursor: 'pointer',
      };
      var smallGhost = function (label, onClick, opts) {
        return h(
          GhostButton,
          Object.assign(
            {
              onClick: onClick,
              disabled: busy || !!(opts && opts.disabled),
              active: !!(opts && opts.active),
              title: (opts && opts.title) || '',
            },
            opts && opts.tone ? { tone: opts.tone } : {},
          ),
          label,
        );
      };

      // —— 分类管理（新增 / 改名 / 映射模块 / 删除）——
      var classRow = function (cls) {
        var isGeneral = cls.id === 'general';
        var isRenaming = renaming === cls.id;
        var mapped = cls.moduleId ? moduleNameById[cls.moduleId] || cls.moduleId : '';
        // 通用分类的口径与前缀一致：未分类 + 显式归通用都算它的人
        var count = isGeneral ? unassignedCount : countOfClass(cls.id);
        return h(
          'div',
          {
            key: 'class:' + cls.id,
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              flexWrap: 'wrap',
              padding: '5px 7px',
              borderRadius: 8,
              border: '1px solid ' + (isGeneral ? DC.soft : colorMix(DC.accent, 16)),
              background: isGeneral ? 'transparent' : DC.accentSoft,
              minWidth: 0,
            },
          },
          isRenaming
            ? h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 5, flex: '1 1 220px', minWidth: 0 } },
                h(TextInput, { value: renameValue, placeholder: '新的分类名', onChange: setRenameValue, style: { flex: 1, minWidth: 0 }, onKeyDown: function (event) {
                  if (event.key === 'Enter') doRename(cls);
                  if (event.key === 'Escape') setRenaming('');
                } }),
                smallGhost('保存', function () { doRename(cls); }, { active: true, disabled: !renameValue.trim() }),
                smallGhost('取消', function () { setRenaming(''); }),
              )
            : h(
                'span',
                { style: { fontSize: 12.2, fontWeight: 640, color: isGeneral ? DC.dim : DC.text, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                cls.name || cls.id,
              ),
          h(Pill, { text: mapped ? '→ ' + mapped : '→ 通用', color: mapped ? DC.accent : DC.dimmer, size: 9.4 }),
          h(Pill, { text: String(count) + ' 群', color: DC.dimmer, size: 9.4 }),
          h('span', { style: { flex: 1 } }),
          !isRenaming
            ? h(
                'select',
                {
                  value: cls.moduleId || '',
                  // 「通用」本身是兜底分类，不参与业务路由，别让人误映射
                  disabled: busy || isGeneral,
                  title: isGeneral ? '「通用」是兜底分类，不参与业务路由' : '这个分类的群路由到哪个业务模块（空 = 通用，不进业务路由）',
                  onChange: function (event) {
                    runAction('/group-classes/set-module', { id: cls.id, moduleId: event.target.value }, '已更新「' + (cls.name || cls.id) + '」的映射模块');
                  },
                  style: selectStyle,
                },
                h('option', { value: '' }, '映射：通用'),
                moduleOptions.map(function (mod) {
                  return h('option', { key: 'mod:' + cls.id + ':' + mod.id, value: mod.id }, '映射：' + (mod.name || mod.id));
                }),
              )
            : null,
          !isRenaming
            ? smallGhost('改名', function () {
                setRenaming(cls.id);
                setRenameValue(String(cls.name || cls.id));
              })
            : null,
          !isRenaming
            ? smallGhost(armDelete === cls.id ? '确认删除' : '删除', function () {
                if (isGeneral) return;
                if (armDelete !== cls.id) {
                  setArmDelete(cls.id);
                  return;
                }
                runAction('/group-classes/remove', { id: cls.id }, '已删除分类「' + (cls.name || cls.id) + '」').then(function (ok) {
                  if (ok && alive.current) setArmDelete('');
                });
              }, {
                tone: isGeneral ? undefined : 'danger',
                active: armDelete === cls.id,
                disabled: isGeneral,
                title: isGeneral ? '「通用」是兜底分类，不可删除' : armDelete === cls.id ? '再点一次确认删除，组会回到未分配' : '删除这个分类（组回到未分配）',
              })
            : null,
        );
      };
      var doRename = function (cls) {
        var name = renameValue.trim();
        if (!name) return;
        runAction('/group-classes/rename', { id: cls.id, name: name }, '已改名为「' + name + '」').then(function (ok) {
          if (ok && alive.current) setRenaming('');
        });
      };
      var addClass = function () {
        var name = newName.trim();
        if (!name) return;
        runAction('/group-classes/add', { name: name, moduleId: newModule }, '已新增分类「' + name + '」').then(function (ok) {
          if (!ok || !alive.current) return;
          setNewName('');
          setNewModule('');
        });
      };

      var classListCard = h(
        Card,
        {
          title: '分类管理',
          icon: h(IconGrid, { size: 13 }),
          extra: h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h(Pill, { text: classes.length + ' 个分类', color: DC.dimmer, size: 9.6 }),
            smallGhost('重取', load),
          ),
        },
        h('span', { style: { fontSize: 10.6, color: DC.dimmer, lineHeight: 1.65 } },
          '分类决定路由：映射到业务模块后，这个分类下的群归该模块（优先于关键词）；映射「通用」的分类不进业务路由。'),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
          classes.map(classRow),
          classes.length ? null : h('div', { style: { fontSize: 11.5, color: DC.dimmer, padding: 6 } }, '还没有分类，先在下面新增一个'),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', paddingTop: 6, borderTop: '1px solid ' + DC.rowLine } },
          h(TextInput, {
            value: newName,
            placeholder: '新分类名称，如 密码策略',
            onChange: setNewName,
            onKeyDown: function (event) {
              if (event.key === 'Enter') addClass();
            },
            style: { flex: '1 1 150px', minWidth: 120 },
          }),
          h(
            'select',
            { value: newModule, disabled: busy, title: '可选：把这个分类的群路由到某个业务模块', onChange: function (event) { setNewModule(event.target.value); }, style: selectStyle },
            h('option', { value: '' }, '映射：通用（不映射）'),
            moduleOptions.map(function (mod) {
              return h('option', { key: 'newmod:' + mod.id, value: mod.id }, '映射：' + (mod.name || mod.id));
            }),
          ),
          smallGhost('新增分类', addClass, { active: true, disabled: !newName.trim() }),
        ),
      );

      // —— 群分配：按分类分区块（通用 = 未分类）——
      // 未分类（assign 无）/ 显式归「通用」/ 指向已删分类的群，统一落在「通用」区块。
      // 区块内每行一个群，右侧下拉直接改分类；勾选后可批量改。
      var groupSections = classes.map(function (cls) {
        return { id: cls.id, name: cls.name || cls.id, moduleId: cls.moduleId || '', isGeneral: cls.id === 'general', rows: [] };
      });
      var sectionById = {};
      groupSections.forEach(function (sec) {
        sectionById[sec.id] = sec;
      });
      if (!sectionById.general) {
        var generalSection = { id: 'general', name: '通用', moduleId: '', isGeneral: true, rows: [] };
        sectionById.general = generalSection;
        groupSections.push(generalSection);
      }
      groups.forEach(function (row) {
        var sec = sectionById[classIdOfChat(row)] || sectionById.general;
        sec.rows.push(row);
      });
      groupSections.forEach(function (sec) {
        sec.rows.sort(function (x, y) { return String(x.name || x.chatId).localeCompare(String(y.name || y.chatId)); });
      });
      // 筛选：'' 全部 / CLASS_FILTER_NONE 只看通用 / 具体分类；搜索跨区块（群名 + chat_id）
      var rowsOfSection = function (sec) {
        if (!filter) return sec.rows;
        if (filter === CLASS_FILTER_NONE && !sec.isGeneral) return [];
        if (filter !== CLASS_FILTER_NONE && sec.id !== filter) return [];
        return sec.rows;
      };
      var visibleSectionRows = 0;
      var renderSections = groupSections.filter(function (sec) {
        var rows = rowsOfSection(sec);
        if (keyword) {
          rows = rows.filter(function (row) {
            return (
              String(row.name || '').toLowerCase().indexOf(keyword) >= 0 ||
              String(row.chatId || '').toLowerCase().indexOf(keyword) >= 0
            );
          });
        }
        sec.visibleRows = rows;
        visibleSectionRows += rows.length;
        // 空分类不占版面；「通用」在未筛选/未搜索时始终保留（为空也提示未分类群归这里），
        // 筛了别的分类或正在搜索时就不硬塞空区块。
        if (rows.length > 0) return true;
        if (!sec.isGeneral) return false;
        return !keyword && (!filter || filter === CLASS_FILTER_NONE);
      });

      var toggleSelected = function (chatId) {
        setSelected(function (prev) {
          var next = Object.assign({}, prev);
          if (next[chatId]) delete next[chatId];
          else next[chatId] = true;
          return next;
        });
      };
      var assignChat = function (chatId, classId) {
        runAction('/group-classes/assign', { chatId: chatId, classId: classId }, classId ? '已归入「' + classNameOf(classId) + '」' : '已取消分配，回到通用');
      };
      var assignSelected = function () {
        if (!selectedIds.length) return;
        runAction(
          '/group-classes/batch-assign',
          { chatIds: selectedIds.slice(), classId: batchTarget },
          batchTarget ? '已把 ' + selectedIds.length + ' 个群归入「' + classNameOf(batchTarget) + '」' : '已取消 ' + selectedIds.length + ' 个群的分配，回到通用',
        ).then(function (ok) {
          if (ok && alive.current) setSelected({});
        });
      };

      // —— 业务线视角：模块 -> 其分类 -> 绑定群 ——
      var classIdsOfModule = function (mid) {
        return classes.filter(function (c) { return c.moduleId === mid; }).map(function (c) { return c.id; });
      };
      var moduleOfChat = function (row) {
        var cid = classIdOfChat(row);
        if (!cid || cid === 'general') return '';
        var cls = classIndex[cid];
        return (cls && cls.moduleId) || '';
      };
      var boundGroupsOf = function (mid) {
        if (mid === 'general') return groups.filter(function (r) { return !moduleOfChat(r); });
        return groups.filter(function (r) { return moduleOfChat(r) === mid; });
      };
      var unboundGroups = groups.filter(function (r) { return !moduleOfChat(r); });
      var moduleCards = moduleOptions.map(function (mod) {
        return { id: mod.id, name: moduleNameById[mod.id] || mod.id, count: boundGroupsOf(mod.id).length };
      });
      moduleCards.push({ id: 'general', name: '通用 / 未分类', count: unboundGroups.length });

      var boundRow = function (row) {
        var chatId = String(row.chatId || '');
        var cid = classIdOfChat(row);
        return h(
          'div',
          { key: 'bound:' + chatId, className: 'aiw-row', style: { '--c': cid ? catColor('need') : DC.dimmer, display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px 8px 16px', borderTop: '1px solid ' + DC.rowLine, minWidth: 0 } },
          h('span', { style: { flex: 1, minWidth: 0, fontSize: 12.2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.name || row.chatName || chatId),
          h('span', { style: { fontSize: 10, color: DC.dimmer, flex: '0 0 auto', maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, classNameOf(cid)),
          smallGhost('解绑', function () { assignChat(chatId, ''); }, { tone: 'danger', title: '取消分配，回到通用' }),
        );
      };

      // 添加群聊弹窗：把未绑定群批量绑到当前业务线（无分类时先建一个）
      var bindSelected = function (mid) {
        var ids = selectedIds.slice();
        if (!ids.length || mid === 'general') return;
        var doAssign = function (classId) {
          runAction('/group-classes/batch-assign', { chatIds: ids, classId: classId }, '已绑定 ' + ids.length + ' 个群到「' + (moduleNameById[mid] || mid) + '」').then(function (ok) {
            if (ok && alive.current) { setSelected({}); setAddOpen(false); setAddQuery(''); }
          });
        };
        var cid = classIdsOfModule(mid)[0];
        if (cid) return doAssign(cid);
        setBusy(true);
        setStatus({ kind: 'saving', text: '该业务线还没有分类，先创建…' });
        api('/group-classes/add', { name: moduleNameById[mid] || mid, moduleId: mid })
          .then(function (res) {
            if (!res || res.ok === false) { setBusy(false); setStatus({ kind: 'err', text: (res && res.error) || '创建分类失败' }); return null; }
            return api('/group-classes').then(function (p) {
              setBusy(false);
              var fresh = ((p && p.classes) || []).filter(function (c) { return c.moduleId === mid; });
              if (fresh[0] && fresh[0].id) doAssign(fresh[0].id);
              else setStatus({ kind: 'err', text: '分类创建后未找到，请重试' });
            });
          })
          .catch(function (error) { setBusy(false); setStatus({ kind: 'err', text: String(error && error.message ? error.message : error) }); });
      };
      var addKw = addQuery.trim().toLowerCase();
      var addCandidates = unboundGroups.filter(function (r) {
        if (!addKw) return true;
        return (String(r.name || r.chatName || '') + ' ' + String(r.chatId || '')).toLowerCase().indexOf(addKw) >= 0;
      });
      var addModal = addOpen && openModule && openModule !== 'general'
        ? h(
            'div',
            { style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 60, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 } },
            h(
              'div',
              { style: { width: 'min(520px, 94vw)', maxHeight: '72vh', display: 'flex', flexDirection: 'column', background: DC.card, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: DC.radius, boxShadow: DC.glow, overflow: 'hidden' } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '12px 14px', borderBottom: '1px solid ' + DC.rowLine } },
                h('span', { style: { fontSize: 13, fontWeight: 700, flex: 1 } }, '添加群聊到「' + (moduleNameById[openModule] || openModule) + '」'),
                smallGhost('关闭', function () { setAddOpen(false); setSelected({}); })),
              h('div', { style: { padding: '10px 14px 0' } },
                h('input', { value: addQuery, onChange: function (e) { setAddQuery(e.target.value); }, placeholder: '搜索未绑定群名 / chat_id…', style: { width: '100%', boxSizing: 'border-box', background: DC.card2, color: DC.text, border: '1px solid ' + DC.border, borderRadius: 8, padding: '6px 10px', fontSize: 12, fontFamily: 'inherit' } })),
              h('div', { className: 'aiw-stagger', style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '8px 14px' } },
                addCandidates.length
                  ? addCandidates.map(function (r) {
                      var chatId = String(r.chatId || '');
                      var checked = !!selected[chatId];
                      return h(
                        'label',
                        { key: 'add:' + chatId, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 4px', cursor: 'pointer', fontSize: 12, color: DC.text } },
                        h('input', { type: 'checkbox', checked: checked, onChange: function () { toggleSelected(chatId); } }),
                        h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, r.name || r.chatName || chatId),
                        h('span', { style: { fontSize: 10, color: DC.dimmer, flex: '0 0 auto' } }, chatId),
                      );
                    })
                  : h('div', { style: { fontSize: 11.5, color: DC.dimmer, padding: '10px 4px' } }, addKw ? '没有匹配的未绑定群' : '没有未绑定的群了')),
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', borderTop: '1px solid ' + DC.rowLine } },
                h('span', { style: { fontSize: 11, color: DC.dimmer, flex: 1 } }, '已选 ' + selectedIds.length + ' 个'),
                smallGhost('绑定选中', function () { bindSelected(openModule); }, { active: true, disabled: !selectedIds.length })),
            ),
          )
        : null;

      var moduleCardsGrid = h(
        'div',
        { className: 'aiw-stagger', style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(220px, 100%), 1fr))', gap: 10 } },
        moduleCards.map(function (mc) {
          return h(
            'button',
            { key: 'mc:' + mc.id, type: 'button', className: 'aiw-tile', onClick: function () { setOpenModule(mc.id); setSelected({}); },
              style: { display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start', textAlign: 'left', background: DC.card, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: DC.radius, padding: '12px 14px', cursor: 'pointer', color: DC.text, fontFamily: 'inherit' } },
            h('span', { style: { fontSize: 13, fontWeight: 700 } }, mc.name),
            h('span', { style: { fontSize: 11, color: DC.dimmer } }, mc.count + ' 个绑定群'),
            h('span', { style: { fontSize: 10.5, color: DC.accent } }, '查看绑定群 ›'),
          );
        }),
      );

      var boundDetail = openModule
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              smallGhost('‹ 返回卡片', function () { setOpenModule(null); setSelected({}); }),
              h('span', { style: { fontSize: 13, fontWeight: 700, flex: 1 } }, openModule === 'general' ? '通用 / 未分类' : (moduleNameById[openModule] || openModule)),
              h(Pill, { text: boundGroupsOf(openModule).length + ' 群', color: DC.dimmer, size: 9.6 }),
              openModule !== 'general' ? smallGhost('+ 添加群聊', function () { setAddOpen(true); setAddQuery(''); setSelected({}); }, { active: true }) : null),
            h(
              'div',
              { className: 'aiw-card', style: { background: DC.card, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: DC.radius, overflow: 'hidden' } },
              boundGroupsOf(openModule).length
                ? h('div', { className: 'aiw-stagger', style: { display: 'flex', flexDirection: 'column' } }, boundGroupsOf(openModule).map(boundRow))
                : h('div', { style: { padding: '16px 14px', fontSize: 11.5, color: DC.dimmer } }, openModule === 'general' ? '没有未分类的群' : '这个业务线还没绑定群，点「+ 添加群聊」'),
            ),
          )
        : null;

      var groupRow = function (row) {
        var chatId = String(row.chatId || '');
        var cid = classIdOfChat(row);
        var checked = !!selected[chatId];
        var mapped = cid && classIndex[cid] && classIndex[cid].moduleId
          ? moduleNameById[classIndex[cid].moduleId] || classIndex[cid].moduleId
          : '';
        return h(
          'div',
          {
            key: 'grp:' + chatId,
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '4px 6px',
              borderRadius: 7,
              border: '1px solid ' + (checked ? colorMix(DC.accent, 30) : 'transparent'),
              background: checked ? DC.accentSoft : 'transparent',
              minWidth: 0,
            },
          },
          h(
            'button',
            {
              type: 'button',
              onClick: function () {
                toggleSelected(chatId);
              },
              title: checked ? '取消选择' : '选择这个群',
              style: {
                width: 18,
                height: 18,
                flex: '0 0 auto',
                padding: 0,
                borderRadius: 5,
                border: '1px solid ' + (checked ? DC.accent : DC.border),
                background: checked ? DC.accentSoft : 'transparent',
                color: checked ? DC.accent : DC.dimmer,
                cursor: 'pointer',
                fontFamily: 'inherit',
                fontSize: 11,
                lineHeight: 1,
              },
            },
            checked ? '✓' : '',
          ),
          h(
            'span',
            { title: chatId, style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 11.8, color: DC.dim } },
            row.name || chatId,
          ),
          mapped ? h(Pill, { text: '→ ' + mapped, color: DC.accent, size: 9 }) : null,
          h(
            'select',
            {
              value: cid,
              disabled: busy,
              title: '改这个群的分类（选「通用（未分类）」= 取消分配，回到通用）',
              onChange: function (event) {
                assignChat(chatId, event.target.value);
              },
              style: selectStyle,
            },
            h('option', { value: '' }, '通用（未分类）'),
            classes
              .filter(function (cls) { return cls.id !== 'general'; })
              .map(function (cls) {
                return h('option', { key: 'grpcls:' + chatId + ':' + cls.id, value: cls.id }, cls.name || cls.id);
              }),
            cid === 'general' ? h('option', { value: 'general' }, '通用') : null,
          ),
        );
      };

      var groupSectionBlock = function (sec) {
        var rows = sec.visibleRows || [];
        var mappedName = sec.moduleId ? moduleNameById[sec.moduleId] || sec.moduleId : '';
        return h(
          'div',
          {
            key: 'gsec:' + sec.id,
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
              border: '1px solid ' + (sec.isGeneral ? DC.soft : colorMix(DC.accent, 16)),
              borderRadius: 8,
              background: sec.isGeneral ? 'transparent' : DC.accentSoft,
              padding: '4px 6px',
            },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', padding: '1px 2px 3px' } },
            h('span', { style: { fontSize: 11.4, fontWeight: 640, color: sec.isGeneral ? DC.dim : DC.text } }, sec.name),
            h(Pill, { text: mappedName ? '→ ' + mappedName : '→ 通用', color: mappedName ? DC.accent : DC.dimmer, size: 9.2 }),
            h(Pill, { text: rows.length + ' 群', color: DC.dimmer, size: 9.2 }),
            h('span', { style: { flex: 1 } }),
            sec.isGeneral
              ? h('span', { style: { fontSize: 9.8, color: DC.dimmer } }, '未分类的群都在这里')
              : null,
            h(
              'button',
              {
                type: 'button',
                onClick: function () { setFilter(sec.isGeneral ? CLASS_FILTER_NONE : sec.id); },
                title: '只显示这个分类的群',
                style: { padding: '1px 5px', border: 'none', borderRadius: 6, background: 'transparent', color: DC.dimmer, cursor: 'pointer', fontFamily: 'inherit', fontSize: 9.8 },
              },
              '只看「' + sec.name + '」',
            ),
          ),
          rows.length
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } }, rows.map(groupRow))
            : h(
                'div',
                { style: { fontSize: 10.6, color: DC.dimmer, padding: '2px 6px 4px', lineHeight: 1.6 } },
                sec.isGeneral
                  ? '没有未分类的群；所有群都已分到具体分类。'
                  : '这个分类下还没有群，在「通用」区块把群改分类，或批量选中后归到这里。',
              ),
        );
      };

      var groupListCard = h(
        Card,
        {
          title: '群分配',
          icon: h(IconChat, { size: 13 }),
          extra: h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h(Pill, { text: visibleSectionRows + ' / ' + groups.length + ' 群', color: DC.dimmer, size: 9.6 }),
            smallGhost(refreshing ? '刷新中…' : '刷新群列表', refreshGroups, { disabled: refreshing, title: '让宿主立刻采一轮飞书，新拉进机器人的群就会出现' }),
          ),
        },
        h(
          'div',
          { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', minWidth: 0 } },
          h(TextInput, { value: query, placeholder: '搜群名 / chat_id', onChange: setQuery, style: { flex: '1 1 150px', minWidth: 110 } }),
          h(
            'select',
            {
              value: filter,
              onChange: function (event) {
                setFilter(event.target.value);
              },
              title: '按分类筛选群',
              style: selectStyle,
            },
            h('option', { value: '' }, '全部分类（' + groups.length + '）'),
            h('option', { value: CLASS_FILTER_NONE }, '通用 / 未分类（' + unassignedCount + '）'),
            classes
              .filter(function (cls) { return cls.id !== 'general'; })
              .map(function (cls) {
                return h('option', { key: 'filter:' + cls.id, value: cls.id }, (cls.name || cls.id) + '（' + countOfClass(cls.id) + '）');
              }),
          ),
          filter
            ? smallGhost('看全部分类', function () { setFilter(''); })
            : null,
        ),
        selectedIds.length
          ? h(
              'div',
              { className: 'aiw-ai', style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', padding: '5px 7px', borderRadius: 8, background: DC.aiBg, border: '1px solid ' + colorMix(DC.accent, 24) } },
              h('span', { style: { fontSize: 11, color: DC.accent } }, '已选 ' + selectedIds.length + ' 个'),
              h(
                'select',
                { value: batchTarget, disabled: busy, title: '批量把这些群归到哪个分类', onChange: function (event) { setBatchTarget(event.target.value); }, style: selectStyle },
                h('option', { value: '' }, '目标：通用（取消分配）'),
                classes
                  .filter(function (cls) { return cls.id !== 'general'; })
                  .map(function (cls) {
                    return h('option', { key: 'batch:' + cls.id, value: cls.id }, '目标：' + (cls.name || cls.id));
                  }),
              ),
              smallGhost('分配到选中分类', assignSelected, { active: true }),
              smallGhost('清空选择', function () { setSelected({}); }),
            )
          : null,
        groups.length
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 460, overflowY: 'auto', paddingRight: 2 } },
              renderSections.map(groupSectionBlock),
              !visibleSectionRows && keyword
                ? h('div', { style: { fontSize: 11.5, color: DC.dimmer, padding: 6 } }, '没有群匹配当前的搜索')
                : null,
            )
          : h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '8px', border: '1px dashed ' + DC.border, borderRadius: 8, fontSize: 11.5, color: DC.dimmer } },
              h('span', { style: { flex: '1 1 200px', minWidth: 0 } }, '还没有采集到群聊，点「刷新群列表」让宿主采一轮飞书后再来。'),
              smallGhost('刷新群列表', refreshGroups, { disabled: refreshing, active: true }),
            ),
      );

      if (state.status === 'loading') {
        return h(
          Card,
          { title: '监听群聊', icon: h(IconChat, { size: 13 }) },
          h(LoadingBlock, { label: '正在读群聊分类…', rows: 4 }),
        );
      }
      if (state.status === 'error') {
        return h(LoadErrorState, {
          title: '群聊分类读不出来',
          message: state.error,
          onRetry: load,
          retryLabel: '重试',
        });
      }
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h(IconChat, { size: 15, color: DC.accent }),
          h('span', { style: { fontSize: 13.5, fontWeight: 700 } }, '监听群聊分组'),
          h('span', { style: { fontSize: 10.8, color: DC.dimmer, flex: 1, minWidth: 0 } }, '按业务线管理绑定群；路由顺序为 模块绑定 > 群分类映射 > 关键词 > 通用'),
          smallGhost(refreshing ? '刷新中…' : '刷新群列表', refreshGroups, { disabled: refreshing }),
          smallGhost(showClasses ? '收起分类管理' : '分类管理', function () { setShowClasses(function (v) { return !v; }); }, { active: showClasses }),
          smallGhost(showAllGroups ? '收起全部群' : '全部群分配', function () { setShowAllGroups(function (v) { return !v; }); }, { active: showAllGroups }),
        ),
        status ? h(InlineFeedback, { status: status }) : null,
        boundDetail || moduleCardsGrid,
        showClasses ? classListCard : null,
        showAllGroups ? groupListCard : null,
        addModal,
      );
    }

    /** 模块管理：注册表总览 + 新增模块 + 全局通知配置。 */
    function ModuleAdmin(props) {
      var [reg, setReg] = useState(null);
      var [newId, setNewId] = useState('');
      var [newName, setNewName] = useState('');
      var [busy, setBusy] = useState(false);
      var [notifyQuery, setNotifyQuery] = useState('');
      var [notifyManual, setNotifyManual] = useState('');
      var [notifyPicking, setNotifyPicking] = useState(false);
      var [refreshing, setRefreshing] = useState(false);
      // 通知群保存的弹窗内联反馈（toast 在遮罩背后看不见，必须就地显示）
      var [notifyStatus, setNotifyStatus] = useState(null);
      // 新增模块 / 模块开关的内联反馈，同样不能只依赖遮罩背后的 toast
      var [createStatus, setCreateStatus] = useState(null);
      var [moduleStatus, setModuleStatus] = useState(null);
      // 删除业务线二次确认：delTarget 为待删模块对象
      var [delTarget, setDelTarget] = useState(null);
      // 通知机器人（由 dsh-feishu 插件统一持有）：凭证输入 + 长连接状态；secret 只写不读，接口只回 configured
      var [notifyAppId, setNotifyAppId] = useState('');
      var [notifyAppSecret, setNotifyAppSecret] = useState('');
      var [notifyBotStatus, setNotifyBotStatus] = useState(null);
      var [botState, setBotState] = useState({ configured: false, connected: false, error: '', ready: false, managed: true });
      var alive = useRef(true);
      var notify = function (message) {
        if (props.notify) props.notify(message);
      };

      var load = function () {
        return api('/modules')
          .then(function (payload) {
            if (!alive.current || !payload || payload.ok === false) return;
            setReg(payload);
          })
          .catch(function () {});
      };

      // 长连接状态来自 dsh-feishu 插件：GET /dsh-feishu/api/state → { configured, connected, error, botOpenId }
      // 插件没装（404）时标记 managed=false，状态条提示去安装，而不是把整块卡报错。
      var loadBotState = function () {
        return feishuApi('/state')
          .then(function (payload) {
            if (!alive.current || !payload) return;
            setBotState({
              configured: !!payload.configured,
              connected: !!payload.connected,
              error: String(payload.error || ''),
              ready: true,
              managed: true,
            });
          })
          .catch(function (error) {
            if (!alive.current) return;
            setBotState(function (prev) {
              return Object.assign({}, prev, {
                ready: true,
                managed: false,
                configured: false,
                connected: false,
                error: String(error && error.message ? error.message : error),
              });
            });
          });
      };

      useEffect(function () {
        alive.current = true;
        load();
        loadBotState();
        // 状态条自己 8 秒刷一次：重启长连接后「已连接」要自己亮起来
        var timer = setInterval(loadBotState, 8000);
        return function () {
          alive.current = false;
          clearInterval(timer);
        };
      }, []);

      var modules = (reg && reg.modules) || (props.data && props.data.modules && props.data.modules.modules) || [];
      var chats = (reg && reg.chats) || [];
      var groups = chats.filter(function (row) {
        return row && row.type === 'group';
      });
      var notifyChat = reg ? reg.notifyChat || '' : '';
      var p2pRouting = reg ? reg.p2pRouting || 'ai' : 'ai';
      var selectStyle = { fontSize: 11.5, background: DC.card2, color: DC.dim, border: '1px solid ' + DC.border, borderRadius: 8, padding: '5px 7px', fontFamily: 'inherit', maxWidth: 320, cursor: 'pointer' };
      // 群列表检索：群名和 chat_id 都参与匹配；通知群可能还没被采集到，单独兜底显示
      var notifyKeyword = notifyQuery.trim().toLowerCase();
      var notifyGroups = groups.filter(function (row) {
        if (!notifyKeyword) return true;
        return (
          String(row.name || '').toLowerCase().indexOf(notifyKeyword) >= 0 ||
          String(row.chatId || '').toLowerCase().indexOf(notifyKeyword) >= 0
        );
      });
      var notifyRow = null;
      groups.some(function (row) {
        if (row.chatId === notifyChat) {
          notifyRow = row;
          return true;
        }
        return false;
      });
      var notifyKnown = !!notifyRow;

      // 模块保存（启用开关等）：就地给反馈，成功/失败都能在弹窗里看见
      var saveModule = function (module) {
        setModuleStatus({ kind: 'saving', text: '正在保存 ' + (module && (module.name || module.id) || '模块') + '…' });
        return api('/modules/save', { module: module })
          .then(function (result) {
            if (!result || result.ok === false) {
              setModuleStatus({ kind: 'err', text: (result && result.error) || '保存失败' });
              notify((result && result.error) || '保存失败');
              return false;
            }
            setModuleStatus({ kind: 'ok', text: '已保存：' + (module && (module.name || module.id) || '模块') });
            load();
            if (props.reload) props.reload();
            return true;
          })
          .catch(function (error) {
            var message = String(error && error.message ? error.message : error);
            setModuleStatus({ kind: 'err', text: message });
            notify(message);
            return false;
          });
      };

      var createModule = function () {
        if (busy) return;
        var id = newId.trim().toLowerCase();
        var name = newName.trim();
        if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id)) {
          setCreateStatus({ kind: 'err', text: '模块 id 只能用小写字母、数字、下划线、连字符' });
          notify('模块 id 只能用小写字母、数字、下划线、连字符');
          return;
        }
        if (!name) {
          setCreateStatus({ kind: 'err', text: '给模块起个名字' });
          notify('给模块起个名字');
          return;
        }
        setBusy(true);
        setCreateStatus({ kind: 'saving', text: '正在创建…' });
        saveModule({ id: id, name: name }).then(function (ok) {
          setBusy(false);
          if (!ok) return;
          setCreateStatus({ kind: 'ok', text: '模块已创建：' + name });
          notify('模块已创建');
          setNewId('');
          setNewName('');
          if (props.close) props.close();
          if (props.go) props.go('mod:' + id);
        });
      };

      var saveConfig = function (patch) {
        api('/modules/config', patch)
          .then(function (result) {
            if (!result || result.ok === false) {
              notify((result && result.error) || '保存失败');
              return;
            }
            load();
            if (props.reload) props.reload();
            notify('已保存');
          })
          .catch(function (error) {
            notify(String(error && error.message ? error.message : error));
          });
      };

      // 设通知群：就地给反馈（保存中→成功/失败），不依赖遮罩背后的 toast
      var selectNotifyChat = function (chatId) {
        var value = String(chatId || '').trim();
        setNotifyStatus({ kind: 'saving', text: '正在保存…' });
        api('/modules/config', { notifyChat: value })
          .then(function (result) {
            if (!alive.current) return;
            if (!result || result.ok === false) {
              setNotifyStatus({ kind: 'err', text: (result && result.error) || '保存失败' });
              return;
            }
            setNotifyStatus({ kind: 'ok', text: value ? '已设为通知群' : '已清除通知群' });
            setNotifyPicking(false);
            setNotifyQuery('');
            load();
            if (props.reload) props.reload();
          })
          .catch(function (error) {
            if (!alive.current) return;
            setNotifyStatus({ kind: 'err', text: String(error && error.message ? error.message : error) });
          });
      };

      // 保存飞书凭证：写到 dsh-feishu（~/.dsh/dsh-feishu/config.json）并重启它持有的长连接。
      // 两项都要填；清空请用「清除」。
      var saveNotifyBot = function () {
        var appId = notifyAppId.trim();
        var appSecret = notifyAppSecret.trim();
        if (!appId || !appSecret) {
          setNotifyBotStatus({ kind: 'err', text: 'App ID 和 App Secret 都要填（要清除请点「清除」）' });
          return;
        }
        setNotifyBotStatus({ kind: 'saving', text: '正在保存到 feishu 插件并重启长连接…' });
        feishuApi('/credentials', { appId: appId, appSecret: appSecret })
          .then(function (result) {
            if (!alive.current) return;
            if (!result || result.ok === false) {
              setNotifyBotStatus({ kind: 'err', text: (result && result.error) || '保存失败' });
              return;
            }
            setNotifyBotStatus({ kind: 'ok', text: '已保存到 feishu 插件，长连接正在建立' });
            setNotifyAppId('');
            setNotifyAppSecret('');
            loadBotState();
          })
          .catch(function (error) {
            if (!alive.current) return;
            setNotifyBotStatus({ kind: 'err', text: String(error && error.message ? error.message : error) });
          });
      };
      // 清除凭证：dsh-feishu 的 HTTP 没有 clear 接口，但它的服务对象有 clearCredentials()；
      // 工作台通过自己的 /notify/clear 中转调用（通道未装时降级报错）。
      var clearNotifyBot = function () {
        setNotifyBotStatus({ kind: 'saving', text: '正在清除…' });
        api('/notify/clear', {})
          .then(function (result) {
            if (!alive.current) return;
            if (!result || result.ok === false) {
              setNotifyBotStatus({ kind: 'err', text: (result && result.error) || '清除失败' });
              return;
            }
            setNotifyBotStatus({ kind: 'ok', text: '已清除飞书凭证（闭环降级为不发卡）' });
            setNotifyAppId('');
            setNotifyAppSecret('');
            loadBotState();
          })
          .catch(function (error) {
            if (!alive.current) return;
            setNotifyBotStatus({ kind: 'err', text: String(error && error.message ? error.message : error) });
          });
      };

      // 让宿主立刻采一轮：新拉进机器人的群、手动贴的通知群都会重新写库
      var refreshGroups = function () {
        if (refreshing) return;
        setRefreshing(true);
        api('/feishu/refresh', {})
          .then(function (result) {
            if (result && result.ok === false) {
              notify((result && result.error) || '刷新失败');
              return load();
            }
            return load().then(function () {
              notify('群列表已刷新');
            });
          })
          .catch(function (error) {
            notify(String(error && error.message ? error.message : error));
          })
          .then(function () {
            if (alive.current) setRefreshing(false);
          });
      };

      var setManualNotifyChat = function () {
        var value = notifyManual.trim();
        if (!value) {
          setNotifyStatus({ kind: 'err', text: '先贴一个群 chat_id' });
          return;
        }
        selectNotifyChat(value);
        setNotifyManual('');
      };

      // 通知群：搜索 + 刷新 + 可点列表 + 手动贴 chat_id（纯 select 装不下新群）
      // 通知群：默认只回显当前选择，点「更换/选择」才展开候选列表，避免一上来铺满所有群
      var notifyExpanded = notifyPicking || !!notifyKeyword;
      var notifyPicker = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, width: '100%', maxWidth: 560 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap', padding: '5px 8px', borderRadius: 7, background: notifyChat ? DC.accentSoft : DC.card2, border: DC.edgeW + 'px solid ' + DC.cardEdge } },
          h('span', { style: { flex: 1, minWidth: 0, fontSize: 11.5, color: notifyChat ? DC.accent : DC.dimmer, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            notifyChat ? '当前通知群：' + (notifyKnown ? notifyRow.name || notifyRow.chatId : notifyChat) : '尚未设置通知群'),
          notifyChat ? h(GhostButton, { onClick: function () { selectNotifyChat(''); }, title: '清掉通知群设置' }, '清除') : null,
          h(GhostButton, { onClick: function () { setNotifyPicking(!notifyPicking); }, title: '展开群列表挑选' }, notifyExpanded ? '收起' : (notifyChat ? '更换' : '选择通知群')),
        ),
        notifyExpanded
          ? h(
              'div',
              { style: { display: 'flex', gap: 6, alignItems: 'center', minWidth: 0 } },
              h(TextInput, { value: notifyQuery, placeholder: '搜群名 / chat_id', onChange: setNotifyQuery, style: { flex: 1, minWidth: 0 } }),
              h(GhostButton, { onClick: refreshGroups, disabled: refreshing, title: '让宿主立刻采一轮飞书，新拉进机器人的群就会出现' }, refreshing ? '刷新中…' : '刷新群列表'),
            )
          : null,
        notifyExpanded
          ? h(
              'div',
              { style: { maxHeight: 180, overflowY: 'auto', border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: 8, padding: 4, display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 } },
              notifyGroups.length
                ? notifyGroups.map(function (row) {
                    var selected = !!notifyChat && row.chatId === notifyChat;
                    return h(
                      'button',
                      {
                        key: 'notify:' + row.chatId,
                        onClick: function () { selectNotifyChat(row.chatId); },
                        title: row.chatId,
                        style: {
                          display: 'flex', alignItems: 'center', gap: 7, width: '100%', minWidth: 0,
                          padding: '4px 7px', borderRadius: 7, cursor: selected ? 'default' : 'pointer',
                          fontFamily: 'inherit', textAlign: 'left',
                          border: '1px solid ' + (selected ? colorMix(DC.accent, 34) : 'transparent'),
                          borderLeft: '2px solid ' + (selected ? DC.accent : 'transparent'),
                          background: selected ? DC.accentSoft : 'transparent',
                          color: selected ? DC.accent : DC.dim, fontSize: 11.8,
                        },
                      },
                      h('span', { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 } },
                        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.name || row.chatId),
                        h('span', { style: { fontSize: 10, color: DC.dimmer, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.chatId),
                      ),
                      row.lastTime ? h('span', { style: { fontSize: 10, color: DC.dimmer, flex: '0 0 auto', fontVariantNumeric: 'tabular-nums' } }, clockOf(row.lastTime)) : null,
                      h('span', { style: { width: 12, flex: '0 0 auto', fontSize: 10, color: selected ? DC.accent : 'transparent' } }, '✓'),
                    );
                  })
                : h('div', { style: { fontSize: 11.5, color: DC.dimmer, padding: 6, lineHeight: 1.7 } },
                    notifyKeyword ? '没有匹配的群，换个词或清空搜索' : '没有已知群，把机器人拉进群后点刷新，或下面手动贴 chat_id'),
            )
          : null,
        notifyExpanded
          ? h(
              'div',
              { style: { display: 'flex', gap: 6, alignItems: 'center', minWidth: 0 } },
              h(TextInput, {
                value: notifyManual,
                placeholder: '手动贴群 chat_id（oc_ 开头）',
                onChange: setNotifyManual,
                onKeyDown: function (event) { if (event.key === 'Enter') setManualNotifyChat(); },
                style: { flex: 1, minWidth: 0 },
              }),
              h(GhostButton, { onClick: setManualNotifyChat }, '设为通知群'),
            )
          : null,
        notifyStatus ? h(InlineFeedback, { status: notifyStatus }) : null,
      );

      // 内置业务线不可删除；其余可删（二次确认）
      var PROTECTED_MODULES = ['qhr', 'msg', 'todo', 'qmi', 'general'];
      var confirmDeleteModule = function () {
        var m = delTarget;
        if (!m || busy) return;
        setBusy(true);
        setModuleStatus({ kind: 'saving', text: '正在删除…' });
        api('/modules/delete', { id: m.id })
          .then(function (res) {
            if (!res || res.ok === false) { setModuleStatus({ kind: 'err', text: (res && res.error) || '删除失败' }); return; }
            setModuleStatus({ kind: 'ok', text: '已删除「' + (m.name || m.id) + '」' });
            setDelTarget(null);
            return load();
          })
          .catch(function (e) { setModuleStatus({ kind: 'err', text: String(e && e.message ? e.message : e) }); })
          .then(function () { if (alive.current) setBusy(false); });
      };
      var delModal = delTarget
        ? h(
            'div',
            { style: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 60, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 } },
            h(
              'div',
              { style: { width: 'min(420px, 94vw)', background: DC.card, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: DC.radius, boxShadow: DC.glow, padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 10 } },
              h('span', { style: { fontSize: 14, fontWeight: 700, color: DC.text } }, '删除业务线「' + (delTarget.name || delTarget.id) + '」？'),
              h('span', { style: { fontSize: 11.5, color: DC.dim, lineHeight: 1.7 } }, '删除后该业务线的消息 / 待办 / 事项会回落到「通用」，绑定群分类映射一并失效。此操作不可撤销。'),
              moduleStatus ? h(InlineFeedback, { status: moduleStatus }) : null,
              h(
                'div',
                { style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
                h(GhostButton, { onClick: function () { setDelTarget(null); }, disabled: busy }, '取消'),
                h(GhostButton, { onClick: confirmDeleteModule, tone: 'danger', active: true, disabled: busy }, busy ? '删除中…' : '确认删除'),
              ),
            ),
          )
        : null;

      return h(
        'div',
        // 模块卡片与飞书通知/机器人配置并排，宽屏两栏、窄屏叠列
        { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(420px, 100%), 1fr))', gap: 12, width: '100%', alignItems: 'start' } },
        h(
          Card,
          { title: '业务模块', icon: h(IconGrid, { size: 13 }), extra: h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, String(modules.length) + ' 个') },
          modules.length
            ? modules.map(function (m) {
                return h(
                  'div',
                  { key: m.id, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '5px 4px', borderBottom: '1px solid ' + DC.rowLine } },
                  h('span', { style: { fontSize: 12.5, fontWeight: 600, color: DC.text, minWidth: 80 } }, m.name || m.id),
                  h('span', { style: { fontSize: 10.5, color: DC.dimmer, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, m.id + (m.match && m.match.length ? ' · ' + m.match.join('、') : '')),
                  h(FeishuToggle, {
                    on: m.enabled !== false,
                    label: m.enabled !== false ? '启用' : '停用',
                    onChange: function (next) {
                      saveModule({ id: m.id, enabled: next });
                    },
                  }),
                  h(
                    'div',
                    { style: { flex: '0 0 60px', display: 'flex', alignItems: 'center', justifyContent: 'flex-end' } },
                    PROTECTED_MODULES.indexOf(m.id) >= 0
                      ? h(GhostButton, { disabled: true, title: '内置业务线，不可删除' }, '内置')
                      : h(GhostButton, { onClick: function () { setDelTarget(m); }, tone: 'danger', title: '删除该业务线（需二次确认）' }, '删除'),
                  ),
                );
              })
            : h(DarkEmptyState, { title: '还没有业务模块', hint: '下面填个 id 和名称就能建一个' }),
          moduleStatus ? h(InlineFeedback, { status: moduleStatus }) : null,
        ),
        h(
          Card,
          { title: '新增模块', icon: h(IconPlus, { size: 13 }) },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
            h(TextInput, { value: newId, placeholder: 'id（小写，如 qhr）', onChange: setNewId, style: { width: 170 } }),
            h(TextInput, { value: newName, placeholder: '显示名称', onChange: setNewName, style: { width: 170 } }),
            h(GhostButton, { onClick: createModule, active: true, disabled: busy }, busy ? '创建中…' : '创建并配置'),
          ),
          createStatus ? h(InlineFeedback, { status: createStatus }) : null,
        ),
        h(
          Card,
          { title: '通知与私聊路由', icon: h(IconFeishu, { size: 13 }) },
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              h('span', { style: { fontSize: 11.5, color: DC.dimmer } }, '通知群'),
              h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, '点群名设为通知群；找不到就刷新或手贴 chat_id'),
            ),
            notifyPicker,
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 11.5, color: DC.dimmer } }, '私聊路由'),
            h(
              'select',
              {
                value: p2pRouting,
                onChange: function (event) { saveConfig({ p2pRouting: event.target.value }); },
                style: selectStyle,
              },
              h('option', { value: 'ai' }, 'AI 判定（默认）'),
              h('option', { value: 'keyword' }, '只看关键词'),
            ),
          ),
          h(
            'div',
            { style: { fontSize: 11, color: DC.dimmer, lineHeight: 1.7 } },
            '通知群只拉自己和机器人，回复不要 @ 机器人。新建群后把机器人拉进去点「刷新群列表」，或直接贴 chat_id；设成通知群后它的消息会全量采集，处理结果发回这里等你确认。',
          ),
        ),
        // 通知机器人：由 dsh-feishu 插件统一持有长连接，凭证也在它那边（~/.dsh/dsh-feishu/config.json）
        h(
          Card,
          {
            title: '飞书通道（dsh-feishu）',
            icon: h(IconFeishu, { size: 13 }),
            extra: !botState.ready
              ? null
              : !botState.managed
                ? h(Pill, { text: '未安装', color: DC.dimmer })
                : botState.configured
                  ? h(Pill, { text: botState.connected ? '已连接' : '未连接', color: botState.connected ? DC.ok : DC.warn })
                  : h(Pill, { text: '未配置', color: DC.dimmer }),
          },
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, maxWidth: 560 } },
            h(
              'div',
              { style: { fontSize: 11, color: DC.dimmer, lineHeight: 1.7 } },
              '飞书长连接（消息接收 + 卡片按钮回调）由 feishu 插件（dsh-feishu）统一持有，全宿主只有一条；凭证也保存在它的配置里（~/.dsh/dsh-feishu/config.json）。这里只是入口。',
            ),
            !botState.managed
              ? h('div', { style: { fontSize: 11, color: DC.warn, lineHeight: 1.7 } }, '未检测到 feishu 插件：装好 dsh-feishu 并重载后，这里会显示连接状态；在此之前交互卡片闭环降级为不发卡，其余功能照常。')
              : null,
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              h(TextInput, { value: notifyAppId, placeholder: 'App ID（cli_ 开头）', onChange: setNotifyAppId, style: { width: 220 } }),
              h(TextInput, { value: notifyAppSecret, type: 'password', placeholder: 'App Secret', onChange: setNotifyAppSecret, style: { width: 220 } }),
              h(GhostButton, { onClick: saveNotifyBot, active: true, disabled: !botState.managed }, '保存到 feishu 插件'),
              botState.configured
                ? h(GhostButton, { onClick: clearNotifyBot, tone: 'danger', title: '清除凭证后闭环降级为不发卡，工作台仍可手动发起' }, '清除')
                : null,
            ),
            notifyBotStatus ? h(InlineFeedback, { status: notifyBotStatus }) : null,
            h(
              'div',
              { style: { fontSize: 10.5, color: DC.dimmer, lineHeight: 1.7 } },
              '状态：' +
                (!botState.managed ? 'feishu 插件未安装或未启用' : botState.configured ? '凭证已保存' : '未保存凭证') +
                ' · ' +
                (botState.connected ? '长连接已建立，卡片可以收发' : '长连接未建立') +
                (botState.error ? ' · 错误：' + botState.error : '') +
                '（secret 只写不读，保存后输入框清空是正常的）',
            ),
          ),
        ),
        delModal,
      );
    }

    // -------------------------------------------------------------- 页面外壳

    // 宿主 console.error 噪音（会话引用释放 / 外壳 binding 报错）不进 client-errors.log，避免淹没本插件真实报错
    var CLIENT_ERROR_NOISE = /Session reference .*is released|uiConversation\.binding: unknown session|dynamicCordisRunner\/syncInspectManifest failed/;
    function shouldReportClientError(message, stack) {
      var text = String(message || '');
      if (CLIENT_ERROR_NOISE.test(text)) return false;
      if (String(stack || '').indexOf('dsh-ai-workbench') >= 0) return true;
      return false;
    }

    // 渲染出错时把现场送到宿主日志（~/.dsh/ai-workbench/client-errors.log）
    var lastReport = 0;
    function reportClientError(error, where) {
      var now = Date.now();
      if (now - lastReport < 1500) return;
      lastReport = now;
      try {
        var payload = {
          message: (where ? '[' + where + '] ' : '') + String((error && error.message) || error || ''),
          stack: String((error && error.stack) || ''),
        };
        if (typeof fetch !== 'function') return;
        fetch('/ai-workbench/api/client-error', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        }).catch(function () {});
      } catch (ignored) {}
    }

    // 某个标签渲染炸了别把整个面板炸黑，就地显示错误
    var TabBoundary = (function () {
      function Boundary(props) {
        react.Component.call(this, props);
        this.state = { error: null };
      }
      Boundary.prototype = Object.create(react.Component.prototype);
      Boundary.prototype.constructor = Boundary;
      Boundary.getDerivedStateFromError = function (error) {
        return { error: error };
      };
      Boundary.prototype.componentDidCatch = function (error, info) {
        try {
          console.error('[ai-workbench] render error', error, info);
          reportClientError(error, this.props.tab);
        } catch (ignored) {}
      };
      Boundary.prototype.componentDidUpdate = function (prev) {
        if (prev.tab !== this.props.tab && this.state.error) this.setState({ error: null });
      };
      Boundary.prototype.render = function () {
        if (this.state.error) {
          var message = String((this.state.error && this.state.error.message) || this.state.error || '未知错误');
          return h(
            'div',
            { style: { padding: '18px 4px', fontSize: 12, color: DC.error, lineHeight: 1.7 } },
            '这个标签页渲染出错了：',
            h(
              'div',
              { style: { marginTop: 6, color: DC.dim, fontFamily: 'ui-monospace, monospace', whiteSpace: 'pre-wrap' } },
              message.slice(0, 600),
            ),
          );
        }
        return this.props.children;
      };
      return Boundary;
    })();

    /**
     * 轻量 Markdown 渲染（经验详情用）：标题、列表、有序列表、代码块、行内代码、粗体、
     * 引用、分割线、简单表格。全部走文本节点，不注入 HTML，避免经验文件里的内容被执行。
     */
    function renderMarkdown(md) {
      var src = String(md || '');
      var fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(src);
      if (fm) src = src.slice(fm[0].length);
      var inline = function (text, keyBase) {
        var out = [];
        var rest = text;
        var push = function (node) { out.push(node); };
        // 行内代码 → 粗体 → 链接纯文字
        var re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[[^\]]+\]\([^)]+\))/g;
        var last = 0;
        var m;
        var k = 0;
        while ((m = re.exec(rest))) {
          if (m.index > last) push(rest.slice(last, m.index));
          if (m[1]) push(h('code', { key: keyBase + ':c' + k++, style: { fontFamily: 'monospace', fontSize: '0.92em', background: DC.mono, borderRadius: 4, padding: '1px 5px' } }, m[1].slice(1, -1)));
          else if (m[2]) push(h('strong', { key: keyBase + ':b' + k++ }, m[2].slice(2, -2)));
          else if (m[3]) push(h('span', { key: keyBase + ':l' + k++, style: { color: DC.accent, textDecoration: 'underline' } }, m[3].replace(/\[([^\]]+)\].*/, '$1')));
          last = re.lastIndex;
        }
        if (last < rest.length) push(rest.slice(last));
        return out;
      };
      var lines = src.split(/\r?\n/);
      var blocks = [];
      var i = 0;
      var key = 0;
      while (i < lines.length) {
        var line = lines[i];
        // 代码块
        if (/^```/.test(line)) {
          var code = [];
          i += 1;
          while (i < lines.length && !/^```/.test(lines[i])) { code.push(lines[i]); i += 1; }
          i += 1;
          blocks.push(h('pre', { key: 'p' + key++, style: { margin: '6px 0', padding: '10px 12px', background: DC.mono, borderRadius: 8, overflowX: 'auto', fontSize: 11.8, lineHeight: 1.6, fontFamily: 'monospace', whiteSpace: 'pre' } }, code.join('\n')));
          continue;
        }
        // 表格（| a | b | + 分隔行）
        if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
          var head = line.split('|').map(function (c) { return c.trim(); }).filter(function (_, idx, arr) { return !(idx === 0 && arr[0] === '') && !(idx === arr.length - 1 && arr[arr.length - 1] === ''); });
          i += 2;
          var rows = [];
          while (i < lines.length && /^\s*\|/.test(lines[i])) {
            rows.push(lines[i].split('|').map(function (c) { return c.trim(); }).filter(function (_, idx, arr) { return !(idx === 0 && arr[0] === '') && !(idx === arr.length - 1 && arr[arr.length - 1] === ''); }));
            i += 1;
          }
          blocks.push(h('div', { key: 't' + key++, style: { overflowX: 'auto', margin: '6px 0' } },
            h('table', { style: { borderCollapse: 'collapse', fontSize: 11.8, width: '100%' } },
              h('thead', null, h('tr', null, head.map(function (c, ci) { return h('th', { key: ci, style: { textAlign: 'left', padding: '5px 9px', borderBottom: '1px solid ' + DC.border, color: DC.dim } }, inline(c, 'th' + ci)); }))),
              h('tbody', null, rows.map(function (r, ri) { return h('tr', { key: ri }, r.map(function (c, ci) { return h('td', { key: ci, style: { padding: '5px 9px', borderBottom: '1px solid ' + DC.rowLine, color: DC.text } }, inline(c, 'td' + ri + ci)); })); })))));
          continue;
        }
        var hm = /^(#{1,4})\s+(.*)$/.exec(line);
        if (hm) {
          var level = hm[1].length;
          var sizes = { 1: 16, 2: 14, 3: 12.8, 4: 12 };
          blocks.push(h('div', { key: 'h' + key++, style: { fontSize: sizes[level] || 12.5, fontWeight: 700, margin: level <= 2 ? '14px 0 6px' : '10px 0 4px', color: DC.text } }, hm[2]));
          i += 1;
          continue;
        }
        // 列表（- / * / 1.）
        if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
          var ordered = /^\s*\d+\./.test(line);
          var lis = [];
          while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) {
            lis.push(lines[i].replace(/^\s*([-*]|\d+\.)\s+/, ''));
            i += 1;
          }
          blocks.push(h(ordered ? 'ol' : 'ul', { key: 'l' + key++, style: { margin: '4px 0', paddingLeft: 20, display: 'flex', flexDirection: 'column', gap: 3 } },
            lis.map(function (li, li2) { return h('li', { key: li2, style: { fontSize: 12, color: DC.text, lineHeight: 1.6 } }, inline(li, 'li' + li2)); })));
          continue;
        }
        if (/^>\s?/.test(line)) {
          blocks.push(h('blockquote', { key: 'q' + key++, style: { margin: '6px 0', padding: '6px 12px', borderLeft: '3px solid ' + DC.accent, color: DC.dim, fontSize: 12, background: DC.card2, borderRadius: 6 } }, inline(line.replace(/^>\s?/, ''), 'bq')));
          i += 1;
          continue;
        }
        if (/^\s*(---|\*\*\*)\s*$/.test(line)) {
          blocks.push(h('hr', { key: 'hr' + key++, style: { border: 0, borderTop: '1px solid ' + DC.rowLine, margin: '10px 0' } }));
          i += 1;
          continue;
        }
        if (!line.trim()) { i += 1; continue; }
        // 段落：连续非空行合成一段
        var para = [line];
        i += 1;
        while (i < lines.length && lines[i].trim() && !/^\s*([-*]|\d+\.)\s+|^#{1,4}\s|^```|^>|^\s*\|/.test(lines[i])) { para.push(lines[i]); i += 1; }
        blocks.push(h('p', { key: 'p' + key++, style: { margin: '4px 0', fontSize: 12.2, color: DC.text, lineHeight: 1.75 } }, inline(para.join(' '), 'pg')));
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column' } }, blocks);
    }

    function businessQuery(moduleId) {
      return moduleId ? '&scope=business&module=' + encodeURIComponent(moduleId) : '';
    }

    function StatTile(props) {
      var clickable = typeof props.onClick === 'function';
      return h(
        clickable ? 'button' : 'div',
        {
          type: clickable ? 'button' : undefined,
          onClick: props.onClick,
          title: clickable ? '点击查看对应列表' : undefined,
          className: 'aiw-tile',
          style: { flex: '1 1 120px', minWidth: 110, padding: '12px 14px', borderRadius: RADIUS.lg, border: DC.edgeW + 'px solid ' + DC.cardEdge, background: DC.card, boxShadow: DC.shadow !== 'none' ? DC.shadow : DC.glass, display: 'flex', flexDirection: 'column', gap: 2, textAlign: 'left', cursor: clickable ? 'pointer' : 'default', fontFamily: 'inherit', color: 'inherit', transition: 'transform .12s ease, box-shadow .12s ease' },
        },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          props.icon ? h('span', { style: { color: props.color || DC.accent, display: 'inline-flex', opacity: 0.9 } }, props.icon) : null,
          h('div', { style: { fontSize: TYPE.hero, fontWeight: DC.digitWeight, lineHeight: 1.15, color: props.color || DC.accent, fontVariantNumeric: 'tabular-nums', fontFamily: DC.digitFont !== 'inherit' ? DC.digitFont : DC.monoFont, textShadow: DC.digitGlow } }, String(props.value))),
        h('div', { style: { fontSize: 11, color: DC.dimmer } }, props.label),
      );
    }

    /** 统计页语义小图标（纯 SVG，14px，currentColor）。 */
    function SIcon(name) {
      var paths = {
        loop: 'M12 3a9 9 0 1 0 9 9M12 7v5l3 3',
        send: 'M3 11l18-8-8 18-2-8-8-2z',
        todo: 'M4 6h16M4 12h16M4 18h10',
        exp: 'M9 18h6M10 21h4M12 3a6 6 0 0 1 4 10c-.8.7-1 1.5-1 2h-6c0-.5-.2-1.3-1-2a6 6 0 0 1 4-10z',
        recall: 'M6 3v7a6 6 0 0 0 12 0V3M6 3h4M14 3h4',
        adopt: 'M7 11v9M7 11l4-8c1.5 0 2.5 1 2.5 2.5L13 9h5c1 0 2 1 1.8 2l-1.5 7c-.2 1-1 2-2 2H7',
        warn: 'M12 3l10 18H2L12 3zM12 10v4M12 17.5v.5',
        trend: 'M3 17l6-6 4 4 8-8M15 7h6v6',
        backlog: 'M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01',
      };
      return h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: paths[name] || paths.todo }));
    }

    /** 近 7 天趋势小柱图（纯 SVG，无依赖）。 */
    function Sparkline(props) {
      var days = props.days || [];
      var max = Math.max(1, ...days.map(function (d) { return d.count; }));
      var w = 168, hgt = 44, bw = w / Math.max(1, days.length);
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
        h('svg', { width: w, height: hgt, role: 'img', 'aria-label': '近7天完成趋势' },
          h('line', { x1: 0, y1: hgt - 1, x2: w, y2: hgt - 1, stroke: DC.soft, strokeWidth: 1 }),
          days.map(function (d, i) {
            var bh = Math.max(2, Math.round((d.count / max) * (hgt - 8)));
            return h('rect', { key: i, x: i * bw + 2, y: hgt - 1 - bh, width: bw - 4, height: bh, rx: 2, fill: DC.accent, opacity: 0.35 + 0.65 * (d.count / max) });
          }),
          h('text', { x: w - 2, y: 8, textAnchor: 'end', fontSize: 8, fill: DC.dimmer }, '峰值 ' + max)),
        h('div', { style: { display: 'flex', justifyContent: 'space-between', width: w, fontSize: 8, color: DC.dimmer } },
          days.map(function (d, i) { return h('span', { key: i }, i === 0 || i === days.length - 1 ? d.day : ''); })));
    }

    /** 统计/健康页：进化度量 + 趋势 + backlog（建议/报障）驱动迭代。 */
    function StatsView(props) {
      var [m, setM] = useState(null);
      var [backlog, setBacklog] = useState([]);
      var [draft, setDraft] = useState('');
      var [kind, setKind] = useState('idea');
      var [rev, setRev] = useState(0);
      useEffect(function () {
        var alive = true;
        Promise.all([api('/workbench/metrics'), api('/evolution/backlog')]).then(function (r) {
          if (!alive) return;
          setM(r[0] && r[0].ok ? r[0] : null);
          setBacklog((r[1] && r[1].items) || []);
        }).catch(function () { if (alive) setM(null); });
        return function () { alive = false; };
      }, [rev]);
      var submit = function () {
        var text = draft.trim();
        if (!text) return;
        api('/evolution/backlog', { text: text, kind: kind }).then(function (r) {
          if (r && r.ok) { setDraft(''); setRev(function (n) { return n + 1; }); if (props.notify) props.notify('已记入进化 backlog'); }
          else if (props.notify) props.notify((r && r.error) || '提交失败');
        });
      };
      var setStatus = function (id, status) {
        api('/evolution/backlog/status', { id: id, status: status }).then(function () { setRev(function (n) { return n + 1; }); });
      };
      if (!m) return h(LoadingBlock, { label: '正在读统计…', rows: 4 });
      var card = { border: DC.edgeW + 'px solid ' + DC.cardEdge, background: DC.card, borderRadius: DC.radius, boxShadow: DC.shadow, padding: '12px 14px' };
      var label = { fontSize: 10.5, color: DC.dimmer, letterSpacing: 0.6, marginBottom: 6 };
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto', minHeight: 0 } },
        h('div', { style: { display: 'flex', gap: 10, flexWrap: 'wrap' } },
          h(StatTile, { label: '闭环成功率', value: m.loop.successRate + '%', icon: h(SIcon, { name: 'loop' }) }),
          h(StatTile, { label: '已发送', value: m.loop.sent, icon: h(SIcon, { name: 'send' }) }),
          h(StatTile, { label: '待办完成', value: m.todos.done + '/' + m.todos.total, icon: h(SIcon, { name: 'todo' }) }),
          h(StatTile, { label: '经验总数', value: m.experience.total, icon: h(SIcon, { name: 'exp' }) }),
          h(StatTile, { label: '已验证经验', value: m.experience.verified, icon: h(SIcon, { name: 'exp' }) }),
          h(StatTile, { label: '被召回经验', value: m.experience.recalled, icon: h(SIcon, { name: 'recall' }) }),
          h(StatTile, { label: '采纳反馈', value: m.experience.adopted, color: DC.ok, icon: h(SIcon, { name: 'adopt' }) }),
          h(StatTile, { label: '负反馈', value: m.experience.negative, color: m.experience.negative ? DC.warn : undefined, icon: h(SIcon, { name: 'warn' }) })),
        h('div', { style: card },
          h('div', { style: Object.assign({}, label, { display: 'flex', alignItems: 'center', gap: 6 }) }, h(SIcon, { name: 'trend' }), '近 7 天完成趋势'),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 12 } },
            h(Sparkline, { days: m.trend }),
            h('span', { style: { fontSize: 11, color: DC.dimmer } }, '平均处理时长 ' + (m.loop.avgResolveMs ? Math.round(m.loop.avgResolveMs / 60000) + ' 分钟' : '—')))),
        h('div', { style: card },
          h('div', { style: Object.assign({}, label, { display: 'flex', alignItems: 'center', gap: 6 }) }, h(SIcon, { name: 'backlog' }), '进化 backlog（建议 / 报障）'),
          h('div', { style: { display: 'flex', gap: 6, marginBottom: 8, flexWrap: 'wrap' } },
            h('input', { value: draft, placeholder: '写一条建议或报障，回车提交', onChange: function (e) { setDraft(e.target.value); }, onKeyDown: function (e) { if (e.key === 'Enter') submit(); }, style: { flex: '1 1 200px', minWidth: 0, background: DC.card2, border: '1px solid ' + DC.border, borderRadius: 7, padding: '6px 9px', color: DC.text, fontSize: 12, fontFamily: 'inherit' } }),
            h('select', { value: kind, onChange: function (e) { setKind(e.target.value); }, style: { background: DC.card2, color: DC.dim, border: '1px solid ' + DC.border, borderRadius: 7, padding: '6px 7px', fontSize: 12 } },
              h('option', { value: 'idea' }, '建议'), h('option', { value: 'bug' }, '报障')),
            h(GhostButton, { onClick: submit, active: true }, '提交')),
          backlog.length
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5 } }, backlog.slice(0, 30).map(function (b) {
                return h('div', { key: b.id, style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: b.status === 'done' || b.status === 'dropped' ? DC.dimmer : DC.text, borderTop: '1px solid ' + DC.rowLine, paddingTop: 6 } },
                  h(Pill, { text: b.kind === 'bug' ? '报障' : '建议', color: b.kind === 'bug' ? DC.error : DC.accent, size: 10 }),
                  h('span', { style: { flex: 1, minWidth: 0, overflowWrap: 'anywhere' } }, b.text),
                  h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, b.status),
                  b.status === 'open' ? h(GhostButton, { onClick: function () { setStatus(b.id, 'done'); } }, '标记完成') : null);
              }))
            : h('div', { style: { fontSize: 12, color: DC.dimmer } }, '还没有 backlog 条目')),
      );
    }

    /** 决策卡片队列：review 就地看答复/改/发回飞书；due 项开始处理/标记完成；j/k/Enter/e/x 键盘流。 */
    function DecisionQueue(props) {
      var [focusIdx, setFocusIdx] = useState(0);
      var [openKey, setOpenKey] = useState('');
      var [edits, setEdits] = useState({});
      var [confirmKey, setConfirmKey] = useState('');
      var [busy, setBusy] = useState('');
      var [doneKeys, setDoneKeys] = useState({});
      var [showStale, setShowStale] = useState(false);
      var [err, setErr] = useState('');
      var decisions = (props.decisions || []).filter(function (d) { return !doneKeys[d.key]; });
      var stale = (props.stale || []).filter(function (d) { return !doneKeys[d.key]; });
      var all = decisions.concat(showStale ? stale : []);
      var notify = props.notify || function () {};
      var finish = function (key, message) {
        setDoneKeys(function (prev) { var next = Object.assign({}, prev); next[key] = true; return next; });
        setOpenKey('');
        setConfirmKey('');
        setErr('');
        if (message) notify(message);
        props.onReload();
      };
      var sendBack = function (d) {
        var key = d.key;
        if (busy) return;
        if (confirmKey !== key) { setConfirmKey(key); return; }
        setBusy(key);
        var text = edits[key] !== undefined ? edits[key] : (d.action && d.action.answer) || '';
        api('/loop/send' + businessQuery(props.moduleId), { actionId: d.actionId, text: text })
          .then(function (result) {
            setBusy('');
            if (!result || result.ok === false) { setErr((result && result.error) || '发送失败'); return; }
            finish(key, '已发回飞书');
          })
          .catch(function (error) { setBusy(''); setErr(String(error.message || error)); });
      };
      var reopen = function (d) {
        if (busy) return;
        setBusy(d.key);
        api('/loop/reopen' + businessQuery(props.moduleId), { actionId: d.actionId })
          .then(function (result) {
            setBusy('');
            if (!result || result.ok === false) { setErr((result && result.error) || '重新处理失败'); return; }
            finish(d.key, '已重新发起处理，工作台会自动开会话');
          })
          .catch(function (error) { setBusy(''); setErr(String(error.message || error)); });
      };
      var dismiss = function (d) {
        if (busy || !d.actionId) return;
        setBusy(d.key);
        api('/loop/dismiss' + businessQuery(props.moduleId), { actionId: d.actionId })
          .then(function (result) {
            setBusy('');
            if (!result || result.ok === false) { setErr((result && result.error) || '忽略失败'); return; }
            finish(d.key, '已忽略');
          })
          .catch(function (error) { setBusy(''); setErr(String(error.message || error)); });
      };
      var startLoop = function (d) {
        if (busy) return;
        setBusy(d.key);
        api('/loop/start?source=workbench' + businessQuery(props.moduleId), { todoId: d.todoId })
          .then(function (result) {
            setBusy('');
            if (!result || result.ok === false) { setErr((result && result.error) || '发起失败'); return; }
            finish(d.key, '已发起处理，工作台会自动开会话并预填提示词');
          })
          .catch(function (error) { setBusy(''); setErr(String(error.message || error)); });
      };
      var markDone = function (d) {
        if (busy) return;
        setBusy(d.key);
        api('/todos/update', { id: d.todoId, status: 'done' })
          .then(function (result) {
            setBusy('');
            if (!result || result.ok === false) { setErr((result && result.error) || '标记失败'); return; }
            finish(d.key, '已完成');
          })
          .catch(function (error) { setBusy(''); setErr(String(error.message || error)); });
      };
      var primary = function (d) {
        if (d.kind === 'review') return sendBack(d);
        if (d.kind === 'review-empty') return reopen(d);
        if (d.kind === 'running') return d.action && d.action.sessionId && props.openSession ? props.openSession(d.action.sessionId) : reopen(d);
        if (d.actionId && d.action && (d.action.state === 'notified')) return startLoop(d);
        if (d.actionId) return startLoop(d);
        return markDone(d);
      };
      useEffect(function () {
        var onKey = function (e) {
          var tag = (e.target && e.target.tagName || '').toLowerCase();
          if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
          if (e.ctrlKey || e.metaKey || e.altKey) return;
          if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); setFocusIdx(function (i) { return Math.min(Math.max(0, all.length - 1), i + 1); }); }
          else if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); setFocusIdx(function (i) { return Math.max(0, i - 1); }); }
          else if (e.key === 'Enter') {
            var d = all[focusIdx];
            if (!d) return;
            e.preventDefault();
            setOpenKey(function (cur) { return cur === d.key ? '' : d.key; });
          } else if (e.key === 'e') {
            var cur = all[focusIdx];
            if (cur) { e.preventDefault(); primary(cur); }
          } else if (e.key === 'x') {
            var x = all[focusIdx];
            if (x && x.actionId && (x.kind === 'review' || x.kind === 'review-empty' || x.kind === 'running')) { e.preventDefault(); dismiss(x); }
          } else if (e.key === 'Escape') {
            setOpenKey(''); setConfirmKey('');
          }
        };
        window.addEventListener('keydown', onKey);
        return function () { window.removeEventListener('keydown', onKey); };
      }, [all, focusIdx, busy, confirmKey, edits]);
      var kindMeta = {
        review: ['待确认', DC.warn],
        'review-empty': ['待重跑', DC.dimmer],
        running: ['处理中', DC.accent],
        overdue: ['逾期', DC.error],
        'due-today': ['今日到期', DC.warn],
        'due-soon': ['即将到期', DC.dim],
      };
      var renderRow = function (d, idx) {
        var meta = kindMeta[d.kind] || ['待办', DC.dim];
        var focused = idx === focusIdx;
        var expanded = openKey === d.key && d.kind === 'review';
        var confirming = confirmKey === d.key;
        return h('div', { key: d.key, className: 'aiw-dec-row', role: 'listitem',
          style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '10px 14px 10px 17px', borderTop: '1px solid ' + DC.rowLine, position: 'relative', '--c': meta[1], outline: focused ? '2px solid ' + colorMix(DC.accent, 60) : 'none', outlineOffset: -2 } },
          h('button', { type: 'button', onClick: function () { setFocusIdx(idx); setOpenKey(expanded ? '' : d.key); },
            style: { display: 'flex', alignItems: 'flex-start', gap: 8, width: '100%', textAlign: 'left', background: 'transparent', border: 0, padding: 0, cursor: 'pointer', color: DC.text, fontFamily: 'inherit' } },
            h(Pill, { text: meta[0], color: meta[1], size: 10 }),
            h('span', { style: { flex: 1, minWidth: 0, fontSize: 12.6, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, d.todo.text || '（无标题）'),
            d.todo.priority ? h(Pill, { text: d.todo.priority, color: d.todo.priority === 'P0' ? DC.error : DC.warn, size: 10 }) : null),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 10.5, color: DC.dimmer } },
            d.source && d.source.chatName ? h('span', null, d.source.chatName) : null,
            d.source && d.source.senderName ? h('span', null, '· ' + d.source.senderName) : null,
            d.ageMs ? h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, '· ' + clockOf(Date.now() - d.ageMs)) : null,
            d.todo.due ? h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, '· 截止 ' + d.todo.due) : null),
          expanded
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                h('textarea', { 'aria-label': '答复正文（可编辑后发回飞书）', value: edits[d.key] !== undefined ? edits[d.key] : (d.action && d.action.answer) || '', onChange: function (e) { setEdits(function (prev) { var next = Object.assign({}, prev); next[d.key] = e.target.value; return next; }); },
                  rows: 6, style: { width: '100%', boxSizing: 'border-box', fontSize: 12.2, color: DC.text, background: DC.card2, border: DC.edgeW + 'px solid ' + DC.cardEdge, borderRadius: 8, padding: '8px 10px', resize: 'vertical', lineHeight: 1.7, fontFamily: 'inherit' } }),
                d.action && d.action.report && d.action.report.questions && d.action.report.questions.length
                  ? h('div', { style: { fontSize: 11, color: DC.warn } }, '待确认：' + d.action.report.questions.map(function (q) { return q.question; }).join('；'))
                  : null,
                h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                  h(GhostButton, { active: true, disabled: !!busy, onClick: function () { sendBack(d); } },
                    confirming ? '确认发送到「' + ((d.source && d.source.chatName) || '原会话') + '」？' : (busy === d.key ? '发送中…' : '发回飞书')),
                  confirming ? h(GhostButton, { onClick: function () { setConfirmKey(''); } }, '取消') : null,
                  h(GhostButton, { disabled: !!busy, onClick: function () { reopen(d); } }, '重新处理'),
                  h(GhostButton, { disabled: !!busy, onClick: function () { dismiss(d); } }, '忽略')))
            : h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                d.kind === 'review'
                  ? h(GhostButton, { active: true, onClick: function () { setFocusIdx(idx); setOpenKey(d.key); } }, '查看答复')
                  : null,
                d.kind === 'review-empty'
                  ? h(GhostButton, { active: true, disabled: !!busy, onClick: function () { reopen(d); } }, '重新处理')
                  : null,
                d.kind === 'running'
                  ? h(GhostButton, { active: true, disabled: !!busy, onClick: function () { primary(d); } }, d.action && d.action.sessionId ? '打开会话' : '等待中…')
                  : null,
                (d.kind === 'overdue' || d.kind === 'due-today' || d.kind === 'due-soon')
                  ? [
                      h(GhostButton, { key: 'go', active: true, disabled: !!busy, onClick: function () { startLoop(d); } }, '开始处理'),
                      h(GhostButton, { key: 'done', disabled: !!busy, onClick: function () { markDone(d); } }, '标记完成'),
                    ]
                  : null,
                (d.kind === 'review' || d.kind === 'review-empty') ? h(GhostButton, { disabled: !!busy, onClick: function () { dismiss(d); } }, '忽略') : null),
        );
      };
      return h('div', { className: 'aiw-card', role: 'list', 'aria-label': '今天待你决定', style: { flex: '1 1 auto', border: DC.edgeW + 'px solid ' + DC.cardEdge, background: DC.card, borderRadius: DC.radius, boxShadow: DC.shadow, display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '12px 14px', borderBottom: '1px solid ' + DC.rowLine, flex: '0 0 auto' } },
          h('span', { style: { fontSize: 13.5, fontWeight: 650, flex: 1 } }, '今天待你决定'),
          h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, decisions.length ? decisions.length + ' 条' : '')),
        err ? h('div', { role: 'alert', style: { margin: '8px 14px 0', padding: '6px 10px', borderRadius: 8, fontSize: 11.5, color: DC.error, background: colorMix(DC.error, 8), border: '1px solid ' + colorMix(DC.error, 30) } }, err) : null,
        h('div', { className: 'aiw-stagger', role: 'list', style: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column' } },
          decisions.length
            ? decisions.map(function (d, i) { return renderRow(d, i); })
            : h('div', { style: { padding: '18px 14px', fontSize: 12, color: DC.dimmer } }, '今天没有待你决定的事'),
          stale.length
            ? h('button', { type: 'button', onClick: function () { setShowStale(function (v) { return !v; }); }, style: { border: 0, borderTop: '1px solid ' + DC.rowLine, background: 'transparent', color: DC.dimmer, fontSize: 11, padding: '8px 14px', textAlign: 'left', cursor: 'pointer' } }, showStale ? '收起陈旧项' : '陈旧项 ' + stale.length + ' 条（已停滞，点开处理）')
            : null,
          showStale ? stale.map(function (d, i) { return renderRow(d, decisions.length + i); }) : null,
        ));
    }

    /** 候选区：未到期的未完成待办，点一条跳到待办详情。 */
    function CandidateList(props) {
      return h('div', { className: 'aiw-card', style: { flex: '1 1 auto', border: DC.edgeW + 'px solid ' + DC.cardEdge, background: DC.card, borderRadius: DC.radius, boxShadow: DC.shadow, display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '12px 14px', borderBottom: '1px solid ' + DC.rowLine, flex: '0 0 auto' } },
          h('span', { style: { fontSize: 13.5, fontWeight: 650, flex: 1 } }, '候选'),
          props.candidates.length ? h('span', { style: { fontSize: 10.5, color: DC.dimmer } }, props.candidates.length + ' 条待办') : null),
        h('div', { className: 'aiw-stagger', style: { flex: '1 1 auto', minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column' } },
          props.candidates.length
            ? props.candidates.map(function (c) {
                return h('button', { key: c.todoId, type: 'button', onClick: function () { props.openTodo(c.todoId); },
                  style: { display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', background: 'transparent', border: 0, borderTop: '1px solid ' + DC.rowLine, padding: '8px 14px', cursor: 'pointer', color: DC.text, fontFamily: 'inherit', fontSize: 12.2 } },
                  h(Pill, { text: c.step === 'notified' ? '已通知' : (c.cat ? categoryLabel(c.cat) : '待办'), color: c.step === 'notified' ? DC.accent : catColor(c.cat || 'other'), size: 10 }),
                  h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, c.text || '（无标题）'),
                  c.due ? h('span', { style: { fontSize: 10.5, color: DC.dimmer, flex: '0 0 auto', fontVariantNumeric: 'tabular-nums' } }, c.due.slice(5)) : null);
              })
            : h('div', { style: { padding: '18px 14px', display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start' } },
                h('span', { style: { fontSize: 12, color: DC.dimmer } }, '没有候着的待办了'),
                props.onGoTab ? h(GhostButton, { onClick: function () { props.onGoTab('todos'); } }, '去看全部待办') : null)));
    }

    /** 首次配置引导：未完成的配置项逐条给入口。 */
    function OnboardingCard(props) {
      var routeOf = function (action) {
        if (action === 'classes') return { kind: 'util', id: 'classes' };
        return { kind: 'util', id: 'admin' };
      };
      return h('div', { className: 'aiw-card', style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '12px 14px', border: DC.edgeW + 'px solid ' + DC.cardEdge, background: DC.card, borderRadius: DC.radius, boxShadow: DC.shadow, flex: '0 0 auto' } },
        h('div', { style: { fontSize: 12.5, fontWeight: 650 } }, '先把工作台配齐（还差 ' + props.items.filter(function (i) { return !i.done; }).length + ' 项）'),
        props.items.map(function (it) {
          return h('div', { key: it.key, style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: it.done ? DC.dimmer : DC.text } },
            h('span', { 'aria-hidden': true, style: { color: it.done ? DC.ok : DC.dimmer } }, it.done ? '✓' : '○'),
            h('span', { style: { flex: 1, textDecoration: it.done ? 'line-through' : 'none' } }, it.label),
            !it.done && props.go ? h(GhostButton, { onClick: function () { props.go(routeOf(it.action).kind, routeOf(it.action).id); } }, '去配置') : null);
        }));
    }

    /** 决策首页：顶部晨报 + 「今天待你决定」队列（左）+ 候选区（右），全部来自 /workbench/decisions。 */
    function BusinessHome(props) {
      var [snapshot, setSnapshot] = useState({ decisions: [], stale: [], candidates: [], checklist: [], loading: true });
      var [revision, retry] = useState(0);
      var [homeRef, homeWidth] = useMeasuredWidth();
      var homeNarrow = homeWidth > 0 && homeWidth < 860;
      useEffect(function () {
        var alive = true;
        setSnapshot(function (prev) { return Object.assign({}, prev, { loading: true, error: '' }); });
        api('/workbench/decisions?module=' + encodeURIComponent(props.moduleId))
          .then(function (payload) {
            if (!alive) return;
            if (!payload || payload.ok === false) { setSnapshot({ decisions: [], stale: [], candidates: [], checklist: [], loading: false, error: (payload && payload.error) || '读取失败' }); return; }
            setSnapshot({ decisions: payload.decisions || [], stale: payload.stale || [], candidates: payload.candidates || [], checklist: payload.checklist || [], greeting: payload.greeting || null, loading: false });
          })
          .catch(function (error) { if (alive) setSnapshot({ decisions: [], stale: [], candidates: [], checklist: [], loading: false, error: String(error.message || error) }); });
        return function () { alive = false; };
      }, [props.moduleId, revision]);
      if (snapshot.loading) return h(LoadingBlock, { label: '正在读取当前业务线…', rows: 4 });
      if (snapshot.error) return h(LoadErrorState, { title: props.moduleName + '读取失败', message: snapshot.error, onRetry: function () { retry(revision + 1); }, retryLabel: '重试' });
      var reload = function () { retry(revision + 1); if (props.reloadShared) props.reloadShared('loop'); };
      return h(
        'div',
        { ref: homeRef, style: { display: 'flex', flexDirection: 'column', gap: 12, flex: 1, minHeight: 0, minWidth: 0, overflowY: 'auto', paddingRight: 2 } },
        snapshot.greeting && snapshot.greeting.line
          ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', borderRadius: DC.radius, border: DC.edgeW + 'px solid ' + DC.cardEdge, background: DC.card, boxShadow: DC.shadow, flex: '0 0 auto' } },
              h(SIcon, { name: 'trend' }),
              h('span', { style: { fontSize: 13, fontWeight: 600, color: DC.text } }, snapshot.greeting.line))
          : null,
        snapshot.checklist && snapshot.checklist.length
          ? h(OnboardingCard, { items: snapshot.checklist, go: props.go })
          : null,
        h('div', { style: { display: 'flex', gap: 14, flex: 1, minHeight: 0, flexDirection: homeNarrow ? 'column' : 'row', alignItems: 'stretch' } },
          h('div', { style: { flex: '3 1 0', minWidth: 0, display: 'flex' } },
            h(DecisionQueue, {
              decisions: snapshot.decisions,
              stale: snapshot.stale,
              candidates: snapshot.candidates,
              moduleId: props.moduleId,
              notify: props.notify,
              openSession: props.openSession,
              openTodo: props.openTodo,
              onReload: reload,
            })),
          h('div', { style: { flex: '2 1 0', minWidth: 0, display: 'flex' } },
            h(CandidateList, { candidates: snapshot.candidates, openTodo: props.openTodo, onGoTab: props.onGoTab }))),
      );
    }

    /** 工作台：顶部切换业务线与分类，内容区独立滚动。 */
    function WorkbenchHome(props) {
      var [focusSearch, setFocusSearch] = useState(false);
      var searchRef = useRef(null);
      var [paletteOpen, setPaletteOpen] = useState(false);
      var [helpOpen, setHelpOpen] = useState(false);
      useEffect(function () {
        var onKey = function (event) {
          var key = String(event.key || '').toLowerCase();
          var tag = (event.target && event.target.tagName || '').toLowerCase();
          var typing = tag === 'input' || tag === 'textarea' || tag === 'select';
          if ((event.ctrlKey || event.metaKey) && key === 'k') {
            event.preventDefault();
            setPaletteOpen(function (v) { return !v; });
            return;
          }
          if (!typing && (key === '?' || (event.shiftKey && key === '/'))) {
            event.preventDefault();
            setHelpOpen(function (v) { return !v; });
          }
        };
        window.addEventListener('keydown', onKey, true);
        return function () {
          window.removeEventListener('keydown', onKey, true);
        };
      }, []);
      // 双列导航：sel = 第一列选中（业务线 'all'/模块 id，或工具 search/notes/vault），sub = 模块子菜单
      var [sel, setSel] = useState(function () {
        try {
          var saved = JSON.parse(localStorage.getItem('aiw.nav.v3') || 'null');
          var savedSel = saved && saved.sel;
          if (savedSel && (savedSel.kind === 'line' || savedSel.kind === 'util') && typeof savedSel.id === 'string' && savedSel.id) {
            return { kind: savedSel.kind, id: savedSel.id };
          }
        } catch (err) {}
        return { kind: 'line', id: 'all' };
      });
      var [sub, setSub] = useState(function () {
        try {
          var saved = JSON.parse(localStorage.getItem('aiw.nav.v3') || 'null');
          // 模块线优先用它记住的子菜单（无记忆时默认「消息」）；「全部」/工具沿用上次的 sub
          var savedSel = saved && saved.sel;
          var stored = saved && saved.lineSubs;
          if (savedSel && savedSel.kind === 'line' && savedSel.id && savedSel.id !== 'all' && stored && typeof stored === 'object') {
            if (SUB_KEYS.indexOf(stored[savedSel.id]) >= 0) return stored[savedSel.id];
          }
          if (saved && SUB_KEYS.indexOf(saved.sub) >= 0) return saved.sub;
        } catch (err) {}
        return 'home';
      });
      var [lineOpen, setLineOpen] = useState(function () {
        try {
          var saved = JSON.parse(localStorage.getItem('aiw.nav.v3') || 'null');
          return !(saved && saved.lineOpen === false);
        } catch (err) {
          return true;
        }
      });
      // 每条业务线各自记住上次停在哪个子菜单：切走再回来恢复，没记忆默认「消息」
      var [lineSubs, setLineSubs] = useState(function () {
        try {
          var saved = JSON.parse(localStorage.getItem('aiw.nav.v3') || 'null');
          var stored = saved && saved.lineSubs;
          var out = {};
          if (stored && typeof stored === 'object') {
            Object.keys(stored).forEach(function (key) {
              if (key && SUB_KEYS.indexOf(stored[key]) >= 0) out[key] = stored[key];
            });
          }
          return out;
        } catch (err) {
          return {};
        }
      });
      // 运行时也留一份 ref：navigate 里要同步读「上一条线的子菜单」，不能等 state 更新
      var lineSubsRef = useRef(lineSubs);
      lineSubsRef.current = lineSubs;
      var rememberSub = function (moduleId, nextSub) {
        if (!moduleId || moduleId === 'all' || SUB_KEYS.indexOf(nextSub) < 0) return;
        if (lineSubsRef.current[moduleId] === nextSub) return;
        var next = Object.assign({}, lineSubsRef.current);
        next[moduleId] = nextSub;
        lineSubsRef.current = next;
        setLineSubs(next);
      };
      useEffect(function () {
        try {
          localStorage.setItem('aiw.nav.v3', JSON.stringify({ sel: sel, sub: sub, lineOpen: lineOpen, lineSubs: lineSubs }));
        } catch (err) {}
      }, [sel, sub, lineOpen, lineSubs]);
      var [adminOpen, setAdminOpen] = useState(false);
      var [toast, setToast] = useState('');
      var [search, setSearch] = useState('');
      var [feishuInit, setFeishuInit] = useState({ nonce: 0 });
      var [todoInit, setTodoInit] = useState(null);
      var [itemInit, setItemInit] = useState('');
      // 经验库定位：从待办详情的「相似历史经验」跳过来时带经验 id，经验库页加载后自动打开
      var [experienceInit, setExperienceInit] = useState('');
      var [autoShell, setAutoShell] = useState(null);
      var [sharedItems, setSharedItems] = useState([]);
      var [sharedItemsReady, setSharedItemsReady] = useState(false);
      var [sharedItemsError, setSharedItemsError] = useState('');
      var [sharedLoop, setSharedLoop] = useState({ actions: [], notifyChat: '', ready: false, error: '' });
      // 顶层单一轮询：/feishu/auto、/items、/loop/state 只在这里各拉一遍，组件经 props 订阅同一份快照。
      // alive 用 ref：定时器 / 手动刷新回调都读它，卸载后回来的结果一律不 setState。
      var sharedAlive = useRef(true);
      var sharedTimers = useRef([]);
      var loadShellAuto = useCallback(function () {
        return api('/feishu/auto')
          .then(function (payload) {
            if (!sharedAlive.current || !payload || !payload.ok) return;
            setAutoShell(payload.auto || null);
          })
          .catch(function () {});
      }, []);
      var loadShellItems = useCallback(function () {
        return api('/items?module=')
          .then(function (payload) {
            if (!sharedAlive.current) return;
            setSharedItems(payload && Array.isArray(payload.items) ? payload.items : []);
            setSharedItemsReady(true);
            setSharedItemsError('');
          })
          .catch(function (error) {
            if (!sharedAlive.current) return;
            // 失败也要结束骨架，但把错误留给事项视图显示「错误 + 重试」
            setSharedItemsReady(true);
            setSharedItemsError(String(error && error.message ? error.message : error));
          });
      }, []);
      var loadShellLoop = useCallback(function () {
        return api('/loop/state')
          .then(function (payload) {
            if (!sharedAlive.current || !payload || payload.ok === false) return;
            setSharedLoop({
              actions: Array.isArray(payload.actions) ? payload.actions : [],
              notifyChat: payload.notifyChat || '',
              ready: true,
              error: '',
            });
          })
          .catch(function (error) {
            if (!sharedAlive.current) return;
            var message = String(error && error.message ? error.message : error);
            setSharedLoop(function (prev) {
              return Object.assign({}, prev, { error: message });
            });
          });
      }, []);
      // 操作后（合并重复待办 / 闭环发起 / 发送 / 忽略 / 写待办等）统一刷共享快照，各视图同帧对齐。
      // scope 只刷真正被这次操作影响的那几路：'items' | 'loop' | 'auto'，可传数组；不传 = 全刷。
      // 状态切换只影响 /state 角标，调用方就别再拉 items/loop/auto 三份了。
      var reloadShared = useCallback(
        function (scope) {
          var only = scope === undefined || scope === null ? null : Array.isArray(scope) ? scope : [scope];
          var all = !only;
          if (all || only.indexOf('items') >= 0) loadShellItems();
          if (all || only.indexOf('loop') >= 0) loadShellLoop();
          if (all || only.indexOf('auto') >= 0) loadShellAuto();
        },
        [loadShellItems, loadShellLoop, loadShellAuto],
      );
      useEffect(function () {
        sharedAlive.current = true;
        loadShellAuto();
        loadShellItems();
        loadShellLoop();
        sharedTimers.current = [
          setInterval(loadShellAuto, 12000),
          setInterval(loadShellLoop, 12000),
          setInterval(loadShellItems, 60000),
        ];
        return function () {
          sharedAlive.current = false;
          sharedTimers.current.forEach(function (timer) { clearInterval(timer); });
          sharedTimers.current = [];
        };
      }, [loadShellAuto, loadShellItems, loadShellLoop]);
      // 闭环待开请求：面板打开时每 2 秒取一次 /loop/pending，按顺序把 opening 态落成「新会话 + 预设 + 预填」。
      // 单独一条定时器（不和 12s 的共享轮询混），因为卡片点了「去完成」后要尽快开会话。
      // WorkbenchHome 在切到其他主面板/打开设置时仍然挂载，所以定时器只在「工作台是当前主面板」时才开：
      // 设置是全局遮罩，底下的工作台若照常开会话会把设置顶掉（见 openPendingItem 里的 whenUiIdle）。
      var panelActiveId = usePanelActiveId();
      var workbenchVisible =
        !RUNTIME || !RUNTIME.layout || !RUNTIME.layout.panelInfo || panelActiveId === WORKBENCH_PANEL_ID;
      var pendingAlive = useRef(true);
      var pendingModule = useRef('');
      var pendingTimer = useRef(null);
      var flash = function (message) {
        if (!pendingAlive.current || !message) return;
        setToast(message);
        setTimeout(function () {
          if (pendingAlive.current) setToast('');
        }, 3800);
      };
      var loadPending = useCallback(
        function () {
          // 设置弹窗开着时整轮跳过：不取 /loop/pending，更不消费（消费会 openSession 顶掉设置，
          // 宿主随后还会把空白主会话当 onboarding 主动 close 设置 → 界面在设置/对话之间闪）。
          if (isSettingsModalOpen()) return Promise.resolve();
          var requestedModule = pendingModule.current;
          return api('/loop/pending' + (requestedModule ? '?source=workbench' + businessQuery(requestedModule) : ''))
            .then(function (payload) {
              if (!pendingAlive.current || !requestedModule || pendingModule.current !== requestedModule || !payload || payload.ok === false) return;
              var list = Array.isArray(payload.pending) ? payload.pending.filter(function (row) { return row.module === requestedModule; }) : [];
              if (!list.length) return;
              return consumePending(list, function (result) {
                if (!pendingAlive.current) return;
                if (result && result.error) {
                  flash('闭环开会话失败：' + result.error);
                  return;
                }
                if (result && result.warning) flash(result.warning);
                // 会话已切过去（openSession 会关掉面板），这里只需把共享快照对齐
                loadShellLoop();
              }, function () { return pendingAlive.current && pendingModule.current === requestedModule; });
            })
            .catch(function () {});
        },
        [loadShellLoop],
      );
      useEffect(
        function () {
          if (!workbenchVisible) {
            // 主面板被切走：清掉计时器也不消费，回来时 effect 重跑会立刻补一次
            pendingAlive.current = false;
            if (pendingTimer.current) clearInterval(pendingTimer.current);
            pendingTimer.current = null;
            return undefined;
          }
          pendingAlive.current = true;
          loadPending();
          pendingTimer.current = setInterval(loadPending, PENDING_POLL_MS);
          return function () {
            pendingAlive.current = false;
            if (pendingTimer.current) clearInterval(pendingTimer.current);
            pendingTimer.current = null;
          };
        },
        [loadPending, workbenchVisible],
      );
      var [focusOpenState, setFocusOpenState] = useState(function () {
        try {
          return localStorage.getItem('aiw.focus.open') !== '0';
        } catch (err) {
          return true;
        }
      });
      var toggleFocusOpen = function () {
        setFocusOpenState(function (prev) {
          var next = !prev;
          try {
            localStorage.setItem('aiw.focus.open', next ? '1' : '0');
          } catch (err) {}
          return next;
        });
      };
      var data = useWorkbenchData();

      var list = useSource((RUNTIME.sessions && RUNTIME.sessions.list) || EMPTY_SOURCE);
      var sessions = useMemo(
        function () {
          var ids = list && list.ids ? list.ids : [];
          var byId = (list && list.byId) || {};
          var rows = [];
          for (var i = 0; i < ids.length; i++) {
            var row = byId[ids[i]];
            if (!row) continue;
            if (row.blank) continue;
            if (row.origin === 'subagent') continue;
            rows.push(row);
          }
          rows.sort(function (a, b) {
            return (b.updatedAt || 0) - (a.updatedAt || 0);
          });
          return rows;
        },
        [list],
      );

      var notify = function (message) {
        setToast(message || '');
        if (message) {
          setTimeout(function () {
            setToast('');
          }, 2600);
        }
      };

      var openSession = function (sessionId) {
        try {
          if (RUNTIME.uiWorkspace && RUNTIME.uiWorkspace.openSession) RUNTIME.uiWorkspace.openSession(sessionId);
          if (RUNTIME.layout && RUNTIME.layout.selectPanel) RUNTIME.layout.selectPanel(null);
        } catch (error) {
          notify('打不开这个对话：' + (error && error.message ? error.message : error));
        }
      };

      var [pendingNote, setPendingNote] = useState(null);

      var openNote = function (name) {
        setSel({ kind: 'util', id: 'notes' });
        setSearch('');
        setPendingNote(name);
      };

      // 待办的增删改统一走 TodosView（自带乐观更新和精简刷新）；这里保留旧入口给外部调用，
      // 只是把「失败不提示」的 addTodo 补上提示，别再静默失败。
      var addTodo = function (text) {
        api('/todos/create', { text: text })
          .then(function (result) {
            if (result && result.ok === false) notify(result.error || '添加失败');
            else data.reload();
          })
          .catch(function (error) { notify(String((error && error.message) || error)); });
      };

      var toggleTodo = function (item) {
        api('/todos/update', { id: item.id, status: item.done ? 'todo' : 'done' })
          .then(function (result) {
            if (result && result.ok === false) notify(result.error || '更新失败');
            else data.reload();
          })
          .catch(function (error) { notify(error.message); });
      };

      var deleteTodo = function (item) {
        api('/todos/delete', { id: item.id })
          .then(function (result) {
            if (result && result.ok === false) notify(result.error || '删除失败');
            else data.reload();
          })
          .catch(function (error) { notify(error.message); });
        var srcId = item && item.source && item.source.messageId;
        if (srcId) {
          // 删掉自动建的待办 = 一次纠正信号：告诉分析器这类消息别再建待办
          api('/feishu/triage/correct', { messageId: srcId, dropTodo: true, todoTitle: item.text || '' }).catch(function () {});
        }
      };

      var S = data.state.data || {};
      var fsum = S.feishu || {};
      // 业务模块注册表：/state 里的 modules 是注册表对象，模块数组在 .modules 里
      var modules = (S.modules && S.modules.modules) || [];
      // 导航里可选「通用」：它有独立的筛选口径（没有明确归属的消息/待办），不参与关键词路由
      var lineModules = modules
        .filter(function (m) {
          return m && m.enabled !== false;
        })
        .sort(function (a, b) {
          return (a.order || 0) - (b.order || 0);
        })
        .map(function (m) {
          return m.id === 'general' ? Object.assign({}, m, { name: m.name || '通用' }) : m;
        });
      // 归属判定用的模块表：不包含 general，避免未归属的群被「通用」的关键词/绑定吸走
      var enabledModules = lineModules.filter(function (m) {
        return m.id !== 'general';
      });
      var todoRows = S.todos || [];
      var todoByMessage = {};
      todoRows.forEach(function (row) {
        if (row.source && row.source.messageId) todoByMessage[row.source.messageId] = row.id;
        (row.sources || []).forEach(function (s) {
          if (s && s.messageId && !todoByMessage[s.messageId]) todoByMessage[s.messageId] = row.id;
        });
      });

      // 业务线 / 模块 / 待办的查找小工具
      var moduleById = function (id) {
        var found = null;
        lineModules.forEach(function (m) {
          if (m.id === id) found = m;
        });
        return found;
      };
      var todoRowById = function (id) {
        var row = null;
        todoRows.forEach(function (r) {
          if (r && r.id === id) row = r;
        });
        return row;
      };

      var [lastLine, setLastLine] = useState('');
      var lineId = sel.kind === 'line' ? sel.id : lastLine;
      var activeModule = moduleById(lineId) || lineModules[0] || null;
      pendingModule.current = activeModule ? activeModule.id : '';
      var isModuleLine = sel.kind === 'line' && !!activeModule;
      useEffect(function () {
        if (sel.kind === 'line' && activeModule && lineId !== activeModule.id) {
          setSel({ kind: 'line', id: activeModule.id });
          setSub('home');
        }
      }, [sel.kind, lineId, activeModule && activeModule.id]);
      // 在模块线里直接点时也记一笔，刷新后能回到同一个子菜单（navigate 只覆盖「切走」这一半）
      useEffect(function () {
        if (activeModule && sub) rememberSub(activeModule.id, sub);
      }, [activeModule && activeModule.id, sub]);

      // 找消息 / 待办真正归属的模块，跳转按这个来，别再「挑最忙的模块」猜
      var messageRowById = function (id) {
        var rows = (fsum && fsum.recent) || [];
        var found = null;
        rows.forEach(function (row) {
          if (row && row.id === id) found = row;
        });
        return found;
      };
      // 消息在完整快照里带 module；/state 的 recent 只有 bizAi，按同一套归属规则（绑定 > 关键词 > AI 业务线）还原
      var moduleIdOfMessageRow = function (row) {
        if (!row) return '';
        if (row.module) return String(row.module);
        return moduleIdOfItem({ chatId: row.chatId, chatName: row.chatName, biz: row.bizAi || row.biz }, enabledModules);
      };
      // 待办的模块归属：module 字段优先，被整表回存洗掉时回退 rule 里的 module:<id> 镜像
      var todoModuleIdOf = function (row) {
        if (!row) return '';
        var direct = String(row.module || '');
        if (direct) return direct;
        var rule = String(row.rule || '');
        if (rule.indexOf('module:') === 0) return rule.slice('module:'.length);
        return '';
      };
      var moduleOfMessage = function (messageId) {
        if (!messageId) return '';
        var moduleId = moduleIdOfMessageRow(messageRowById(messageId));
        if (!moduleId) {
          // 消息不在 recent 窗口里时，借它建出来的待办反查归属
          var todoId = todoByMessage[messageId];
          var todoRow = todoId ? todoRowById(todoId) : null;
          moduleId = todoModuleIdOf(todoRow) || String((todoRow && todoRow.biz) || '');
        }
        return moduleId || 'general';
      };
      // 「通用」或模块已停用/不存在：要么留在当前模块线，要么提示，不强行跳到别的业务线
      // 归属判定：「通用」也是可选业务线；只有模块不存在/停用才返回 null
      var targetModuleOrNull = function (moduleId) {
        if (!moduleId) return null;
        return moduleById(moduleId);
      };

      // 统一导航入口：sel = 第一列选中（业务线/工具），sub = 模块子菜单
      // keepInit：goFeishu / goTodo 自己刚写好定位参数，别被换线时的清空盖掉
      var navigate = function (targetSel, targetSub, opts) {
        if (!targetSel) return;
        // 非 keepInit 的跳转统一清定位参数：即便目标已选中（不再走下面的 changed 分支）也要清，
        // 否则上一条待办带过来的经验 openId 会残留到下一次打开经验库。
        if (!(opts && opts.keepInit)) {
          setExperienceInit('');
          setTodoInit(null);
          setItemInit('');
          setFeishuInit({ nonce: Date.now() });
        }
        var changed = !sel || targetSel.kind !== sel.kind || targetSel.id !== sel.id;
        // 离开某条模块线时，记住它停在哪个子菜单；切回来再恢复
        if (activeModule) rememberSub(activeModule.id, sub);
        var nextSub = sub;
        if (targetSub) {
          nextSub = SUB_KEYS.indexOf(targetSub) >= 0 ? targetSub : 'feishu';
        } else if (changed && targetSel.kind === 'line') {
          var remembered = targetSel.id !== 'all' ? lineSubsRef.current[targetSel.id] : '';
          nextSub = SUB_KEYS.indexOf(remembered) >= 0 ? remembered : 'feishu';
        }
        if (activeModule) setLastLine(activeModule.id);
        setSel(targetSel);
        if (nextSub !== sub) setSub(nextSub);
        if (targetSel.kind === 'line' && targetSel.id !== 'all') rememberSub(targetSel.id, nextSub);
      };

      var openModuleAdmin = function () {
        navigate({ kind: 'util', id: 'admin' });
      };

      var goTodo = function (id) {
        var target = activeModule;
        var row = id ? todoRowById(id) : null;
        var moduleId = todoModuleIdOf(row) || String((row && row.biz) || '');
        var resolved = targetModuleOrNull(moduleId);
        if (!target) { notify('请先选择业务线'); return; }
        if (resolved && resolved.id !== target.id) { notify('这条待办不属于当前业务线'); return; }
        if (id) setTodoInit({ id: id, nonce: Date.now() });
        navigate({ kind: 'line', id: target.id }, 'todos', { keepInit: true });
      };

      var goExperience = function (id) {
        if (!activeModule) return;
        setExperienceInit(String(id || ''));
        navigate({ kind: 'line', id: activeModule.id }, 'experience', { keepInit: true });
      };

      var goFeishu = function (patch) {
        var target = activeModule;
        var messageId = patch && patch.messageId;
        if (messageId) {
          var resolved = targetModuleOrNull(moduleOfMessage(messageId));
          if (resolved && target && resolved.id !== target.id) { notify('这条消息不属于当前业务线'); return; }
          if (!target) {
            notify('这条消息属于通用，还没归入业务线');
            return;
          }
        } else if (!target && patch && patch.toggleSettings) {
          // 顶栏「设置」是全局入口，没有定位目标时落到第一个启用模块（顺序确定，不按未读数猜）
          target = lineModules[0] || null;
          if (!target) {
            notify('先在「设置」里建一个业务模块');
            return;
          }
        } else if (!target) {
          notify('先在左侧选一条业务线，再看它的消息');
          return;
        }
        if (patch) setFeishuInit(Object.assign({}, patch, { nonce: Date.now() }));
        navigate({ kind: 'line', id: target.id }, 'feishu', { keepInit: true });
      };

      // 兼容各视图旧的 props.go('feishu'|'todos'|'home'|'search'|'notes'|'vault'|'mod:xx') 调用
      var goById = function (id) {
        var key = String(id || '');
        if (key === 'home') return activeModule && navigate({ kind: 'line', id: activeModule.id }, 'home');
        if (key === 'experience') return goExperience();
        if (key === 'search' || key === 'notes' || key === 'vault' || key === 'classes') return navigate({ kind: 'util', id: key });
        if (key === 'feishu') return goFeishu();
        if (key === 'todos') return goTodo();
        if (key === 'items' || key === 'points') return navigate({ kind: 'util', id: 'points' });
        if (key === 'sessions') {
          var target = activeModule || lineModules[0] || null;
          if (!target) {
            notify('先在「设置」里建一个业务模块');
            return;
          }
          return navigate({ kind: 'line', id: target.id }, 'sessions');
        }
        if (key.indexOf('mod:') === 0) return navigate({ kind: 'line', id: key.slice(4) }, 'feishu');
      };

      var tabKey = sel.kind + ':' + sel.id + (isModuleLine ? ':' + sub : '');
      // 模块视图自己管滚动（消息/待办要撑满三栏），外层别再套一层滚动条；
      // 经验库同样是「左列表撑满、右详情自己滚」的布局，也交给视图自己管。
      var subScrolls = isModuleLine || (sel.kind === 'util' && sel.id === 'experience');

      // 模块管理面板：全局注册表（新增模块、通知群、私聊路由）
      // 模块管理已改为独立页面（util 'admin'），不再用弹窗
      var adminPanel = null;

      var body = null;
      if (data.state.status === 'error') {
        body = h(LoadErrorState, {
          title: '工作台的数据读不出来',
          message: data.state.error + '。本机接口要重启一次 DSH 才会生效；如果不是这个原因，把这句话发给我看看。',
          onRetry: data.reload,
          retryLabel: '重试',
        });
      } else if (!data.state.data) {
        body = h(LoadingBlock, { label: '正在读本地数据…', rows: 5 });
      } else if (sel.kind === 'util') {
        if (sel.id === 'search') {
          body = activeModule ? h(SearchView, {
            key: 'search:' + activeModule.id,
            moduleId: activeModule.id,
            query: search,
            onQuery: setSearch,
            go: goById,
            // 按结果真实归属跳转：消息按 module 解析，待办按 todo.module 解析
            goMessage: function (id) { goFeishu({ messageId: id }); },
            goTodoById: function (id) { goTodo(id); },
            openSession: openSession,
            openNote: openNote,
          }) : h(DarkEmptyState, { title: '请选择业务线' });
        } else if (sel.id === 'classes') {
          // 监听群聊分组：独立管理面板，不需要第二列
          body = h(GroupClassesPanel, { key: 'group-classes' });
        } else if (sel.id === 'experience') {
          // openId：从待办详情的「相似历史经验」跳过来时要自动打开的那一条
          body = activeModule ? h(ExperienceView, { key: 'experience:' + activeModule.id, moduleId: activeModule.id, notify: notify, openId: experienceInit }) : h(DarkEmptyState, { title: '请选择业务线' });
        } else if (sel.id === 'admin') {
          body = h(SettingsView, {
            module: activeModule || lineModules[0] || null,
            data: S,
            notify: notify,
            reload: data.reload,
            go: goById,
            openClasses: function () { navigate({ kind: 'util', id: 'classes' }); },
          });
        } else if (sel.id === 'points') {
          body = h(ItemsView, { key: 'points', moduleId: activeModule ? activeModule.id : '', actionable: true, openId: itemInit, notify: notify, goTodo: goTodo, openMessage: function (patch) { goFeishu(patch); } });
        } else if (sel.id === 'stats') {
          body = h(StatsView, { notify: notify });
        } else if (sel.id === 'notes') {
          body = h(NotesView, {
            data: data.state.data,
            reload: data.reload,
            notify: notify,
            pendingNote: pendingNote,
            onConsumedPending: function () {
              setPendingNote(null);
            },
          });
        } else if (sel.id === 'vault') {
          body = h(VaultView, { data: data.state.data, reload: data.reload, notify: notify });
        } else {
          body = h(DarkEmptyState, { title: '请选择业务线' });
        }
      } else if (activeModule) {
        var mod = activeModule;
        // 模块事项视图的数据：共享 /items 全量快照按本模块归属过滤（和 DashboardView 磁贴同口径）
        var itemsOfModuleSnapshot = function (moduleId) {
          return (sharedItems || []).filter(function (row) {
            return moduleIdOfItem(row, enabledModules) === moduleId;
          });
        };
        var content = null;
        if (sub === 'experience') {
          content = h(ExperienceView, { key: 'experience:' + mod.id, moduleId: mod.id, notify: notify, openId: experienceInit });
        } else if (sub === 'home' || lineId !== mod.id) {
          content = h(BusinessHome, { key: 'home:' + mod.id, moduleId: mod.id, moduleName: mod.name || mod.id, openTodo: goTodo, openMessage: function (id) { goFeishu({ messageId: id }); }, openExperience: goExperience, openItem: function (id) { setItemInit(id); navigate({ kind: 'util', id: 'points' }, null, { keepInit: true }); },
            onTile: function (key) {
              if (key === 'today') { setTodoInit(null); navigate({ kind: 'line', id: mod.id }, 'todos'); }
              else navigate({ kind: 'line', id: mod.id }, 'todos');
            },
            onGoTab: function (tab) { navigate({ kind: 'line', id: mod.id }, tab); },
            openSession: openSession,
            notify: notify,
            reloadShared: reloadShared,
            go: function (kind, id) { navigate({ kind: kind, id: id }); },
          });
        } else if (sub === 'feishu') {
          content = h(FeishuView, {
            key: 'feishu:' + mod.id,
            notify: notify,
            reload: data.reload,
            // 自动分诊状态用顶层共享快照，避免这里再开一条 12 秒轮询
            auto: autoShell,
            init: feishuInit,
            go: goById,
            todoByMessage: todoByMessage,
            goTodo: goTodo,
            // 今日焦点是全局视角，模块里不展示，免得点开的是别的模块的消息
            focusRows: [],
            focusOpen: focusOpenState,
            onFocusToggle: toggleFocusOpen,
            moduleFilter: mod.id,
          });
        } else if (sub === 'items') {
          content = h(ItemsView, {
            key: 'items:' + mod.id,
            openId: itemInit,
            moduleId: mod.id,
            // 共享 /items 快照只用来触发子视图重查（大屏磁贴仍用它）；列表本页自取分页数据
            items: itemsOfModuleSnapshot(mod.id),
            openMessage: function (patch) {
              setFeishuInit(Object.assign({}, patch, { nonce: Date.now() }));
              setSub('feishu');
            },
            goTodo: function (id) {
              setTodoInit({ id: id, nonce: Date.now() });
              setSub('todos');
            },
          });
        } else if (sub === 'todos') {
          content = h(TodosView, {
            key: 'todos:' + mod.id,
            data: data.state.data,
            addTodo: addTodo,
            toggleTodo: toggleTodo,
            deleteTodo: deleteTodo,
            reload: data.reload,
            reloadShared: reloadShared,
            loop: sharedLoop,
            notify: notify,
            onOpenMessage: function (id) {
              setFeishuInit({ messageId: id, nonce: Date.now() });
              setSub('feishu');
            },
            init: todoInit,
            moduleFilter: mod.id,
            openSession: openSession,
            // 待办详情里的「相似历史经验」：点一条跳到经验库并打开该条
            goExperience: goExperience,
          });
        } else if (sub === 'sessions') {
          content = h(SessionsView, {
            key: 'sessions:' + mod.id,
            sessions: sessions,
            openSession: openSession,
            sessionFilter: 'ai-workbench:' + mod.id + ':',
            onGoTodos: function () { navigate({ kind: 'line', id: mod.id }, 'todos'); },
          });
        } else {
          // 设置页：上=模块设置，下=全局设置（采集 + 注册/通知），合并为一页
          content = h(SettingsView, {
            key: 'settings:' + mod.id,
            module: mod,
            data: S,
            reload: data.reload,
            notify: notify,
            go: goById,
            // 「映射群聊」空的跳转按钮：切到「监听群聊」分组面板
            openClasses: function () { navigate({ kind: 'util', id: 'classes' }); },
          });
        }
        body = h(
          ModuleView,
          {
            key: 'mod:' + mod.id,
            module: mod,
            sub: sub,
            openModuleAdmin: openModuleAdmin,
            onSettings: function () { setSub('settings'); },
            // 闭环状态条订阅顶层共享 /loop/state，不再每开一个模块就自轮询一遍
            loop: sharedLoop,
            reloadShared: reloadShared,
          },
          content,
        );
      } else {
        body = h(DarkEmptyState, { title: '模块不存在', hint: '可能已被删除，刷新一下' });
      }

      return h(
        TabBoundary,
        { tab: 'shell:' + tabKey },
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden', color: DC.text, boxSizing: 'border-box', background: DC.page, backgroundImage: DC.pageImage } },
          h('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, padding: '8px 16px', borderBottom: '1px solid ' + DC.border, boxShadow: DC.glass, background: DC.topbarBg, backdropFilter: DC.topbarBlur } },
            h('select', { 'aria-label': '切换业务线', value: activeModule ? activeModule.id : '', onChange: function (e) { setSearch(''); navigate({ kind: 'line', id: e.target.value }, isModuleLine && SUB_KEYS.indexOf(sub) < 5 ? sub : 'home'); }, style: { background: DC.card, color: DC.text, border: '1px solid ' + DC.border, borderRadius: 7, padding: '5px 8px' } },
              !activeModule ? h('option', { value: '', disabled: true }, '选择业务线') : null,
              lineModules.map(function (m) {
                var st = S.moduleStats && S.moduleStats[m.id];
                var open = st && typeof st.open === 'number' ? st.open : 0;
                return h('option', { key: m.id, value: m.id }, (m.name || m.id) + (open ? '（' + open + '）' : ''));
              })),
            h('nav', { 'aria-label': '工作台导航', style: { display: 'flex', gap: 4, maxWidth: '100%', overflowX: 'auto' } },
              [['home', '首页'], ['todos', '待办'], ['feishu', '消息'], ['experience', '经验']].map(function (entry) {
                var current = isModuleLine && sub === entry[0];
                return h('button', { key: entry[0], type: 'button', disabled: !activeModule, 'aria-current': current ? 'page' : undefined,
                  style: DC.navMode === 'block'
                    ? { border: 0, borderRadius: 6, padding: '6px 10px', whiteSpace: 'nowrap', fontWeight: current ? 700 : 400, color: current ? DC.onInk : (DC.topbarText || DC.text), background: current ? DC.hi : 'transparent', cursor: activeModule ? 'pointer' : 'default' }
                    : { border: 0, borderBottom: '2px solid ' + (current ? DC.accent : 'transparent'), padding: '8px 10px', whiteSpace: 'nowrap', color: current ? DC.accent : (DC.topbarText || DC.text), background: 'transparent', cursor: activeModule ? 'pointer' : 'default' },
                  onClick: function () { navigate({ kind: 'line', id: activeModule.id }, entry[0]); } }, entry[1]);
              })),
            h('nav', { 'aria-label': '工具导航', style: { display: 'flex', gap: 2, marginLeft: 'auto', overflowX: 'auto' } },
              [
                { key: 'notes', label: '笔记', kind: 'util', global: true },
                { key: 'points', label: 'AI 要点', kind: 'util', global: true },
                { key: 'stats', label: '统计', kind: 'util', global: true },
                { key: 'classes', label: '监听群聊', kind: 'util', global: true },
                { key: 'sessions', label: '处理会话', kind: 'line' },
                { key: 'settings', label: '设置', kind: 'line' },
              ].map(function (entry) {
                var disabled = !entry.global && !activeModule;
                var current = entry.kind === 'util' ? (sel.kind === 'util' && sel.id === entry.key) : (isModuleLine && sub === entry.key);
                return h('button', {
                  key: entry.key, type: 'button', disabled: disabled, 'aria-current': current ? 'page' : undefined,
                  title: disabled ? '先选一条业务线' : entry.label,
                  style: { border: 0, borderBottom: '2px solid ' + (current && DC.navMode !== 'block' ? (DC.topbarActive || DC.accent) : 'transparent'), padding: '8px 9px', whiteSpace: 'nowrap', fontSize: 12, color: current ? (DC.topbarActive || DC.accent) : (disabled ? DC.dimmer : (DC.topbarText || DC.dim)), background: 'transparent', cursor: disabled ? 'default' : 'pointer' },
                  onClick: function () {
                    if (entry.kind === 'util') navigate({ kind: 'util', id: entry.key });
                    else if (activeModule) navigate({ kind: 'line', id: activeModule.id }, entry.key);
                  },
                }, entry.label);
              }))),
          h(
            'div',
            { style: { padding: '12px 16px 0' } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', rowGap: 8, minHeight: 42, overflow: 'visible' } },
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    flex: '1 1 240px',
                    minWidth: 0,
                    height: 38,
                    padding: '0 14px',
                    borderRadius: DC.searchRadius,
                    background: DC.card,
                    border: (DC.pillMode === 'ink' ? '2px solid ' : '1px solid ') + (focusSearch ? DC.accent : DC.pillMode === 'ink' ? DC.ink : DC.border),
                    boxShadow: focusSearch ? '0 0 0 3px ' + DC.accentSoft : DC.pillMode === 'soft' ? '0 4px 14px ' + colorMix(DC.accent, 8) : 'none',
                    transition: 'border-color .15s ease, box-shadow .15s ease',
                  },
                },
                h(IconSearch, { size: 15, color: focusSearch ? DC.accent : DC.dim }),
                h('input', {
                  ref: searchRef,
                  value: search,
                  placeholder: '搜索当前业务线的消息和待办…',
                  onChange: function (event) {
                    setSearch(event.target.value);
                  },
                  onFocus: function () {
                    setFocusSearch(true);
                  },
                  onBlur: function () {
                    setFocusSearch(false);
                  },
                  onKeyDown: function (event) {
                    if (event.key === 'Escape') {
                      setSearch('');
                      event.currentTarget.blur();
                      return;
                    }
                    if (event.key === 'Enter' && search.trim()) {
                      navigate({ kind: 'util', id: 'search' });
                      event.currentTarget.blur();
                    }
                  },
                  style: {
                    flex: '1 1 auto',
                    minWidth: 0,
                    border: 'none',
                    outline: 'none',
                    background: 'transparent',
                    fontSize: 13,
                    color: DC.text,
                  },
                }),
                search
                  ? h(
                      'button',
                      {
                        onClick: function () {
                          setSearch('');
                        },
                        style: { border: 'none', background: 'transparent', color: DC.dimmer, cursor: 'pointer', fontSize: 11.5 },
                      },
                      '清空',
                    )
                  : h('span', { style: { fontSize: 10.5, color: DC.dimmer, whiteSpace: 'nowrap' } }, 'Ctrl + K'),
              ),
              h(FeishuToggle, {
                on: !!fsum.enabled,
                label: '飞书采集',
                title: '全局开关：开着就定时拉取飞书 @我 的群消息和私聊，任何标签页下都可切换',
                onChange: function (next) {
                  api('/feishu/config', { enabled: next }).then(function () {
                    data.reload();
                    notify(next ? '飞书采集已开' : '飞书采集已暂停');
                  });
                },
              }),
              h(FeishuStatusChip, {
                enabled: !!fsum.enabled,
                status: fsum.lastError ? { error: { kind: 'other', message: fsum.lastError } } : {},
                lastPollAt: fsum.lastPollAt,
                tooltip: '飞书采集状态',
              }),
              autoShell && autoShell.enabled
                ? h(
                    'span',
                    {
                      title: 'AI 自动分析：每采集到新消息就分析并生成待办',
                      style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 10.5, color: autoShell.pending ? DC.accent : DC.dimmer, background: autoShell.pending ? DC.accentSoft : DC.soft, borderRadius: 999, padding: '2px 8px', whiteSpace: 'nowrap' },
                    },
                    h('span', { style: { width: 6, height: 6, borderRadius: 999, background: autoShell.running ? DC.accent : autoShell.pending ? DC.accent : DC.ok } }),
                    autoShell.running ? 'AI 分析中…' : autoShell.pending ? 'AI 待分析 ' + autoShell.pending : 'AI 已同步 · ' + (autoShell.analyzed || 0),
                  )
                : null,
              toast ? h('span', { style: { fontSize: 11.5, color: DC.accent, whiteSpace: 'nowrap' } }, toast) : null,
              h('span', { style: { fontSize: 11, color: DC.dimmer, whiteSpace: 'nowrap' }, title: '当前主题：深空' }, '深空'),
              h(GhostButton, {
                onClick: function () {
                  try { localStorage.setItem('aiw.dense', isDense() ? '0' : '1'); } catch (e) {}
                  setHelpOpen(function (v) { return v; }); // 触发重渲染以应用新密度
                  data.reload();
                },
                title: '切换列表密度（紧凑 / 舒适）',
              }, isDense() ? '紧凑' : '舒适'),
              h(NotificationBell, {
                feishuError: fsum.lastError || '',
                autoError: (autoShell && autoShell.lastError) || '',
                reviewCount: (sharedLoop.actions || []).filter(function (a) { return a.state === 'review'; }).length,
                onGoReview: function () { if (activeModule) navigate({ kind: 'line', id: activeModule.id }, 'todos'); },
                onGoSettings: function () { navigate({ kind: 'util', id: 'admin' }); },
              }),
              h(GhostButton, {
                onClick: function () {
                  api('/feishu/refresh', {}).catch(function () {}).then(function () { data.reload(); notify('已刷新'); });
                },
                title: '拉一次飞书消息并重读本地数据',
              }, '刷新'),
            ),
          ),
          h(
            'div',
            { style: { flex: 1, minHeight: 0, display: 'flex', marginTop: 10 } },
            h(
              'div',
              { style: { flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', padding: '10px 16px 16px 14px', overflow: 'hidden', boxSizing: 'border-box' } },
              h(
                TabBoundary,
                { tab: tabKey },
                h(
                  'div',
                  {
                    style: {
                      flex: 1,
                      minHeight: 0,
                      display: 'flex',
                      flexDirection: 'column',
                      overflowY: subScrolls ? 'hidden' : 'auto',
                    },
                  },
                  body,
                ),
              ),
            ),
          ),
        ),
        h(CommandPalette, {
          open: paletteOpen,
          onClose: function () { setPaletteOpen(false); },
          commands: (function () {
            var cmds = [];
            var lineId = activeModule ? activeModule.id : '';
            [['home', '首页'], ['todos', '待办'], ['items', '事项'], ['feishu', '消息'], ['experience', '经验']].forEach(function (t) {
              cmds.push({ label: '去 ' + t[1], hint: '当前业务线', run: function () { if (lineId) navigate({ kind: 'line', id: lineId }, t[0]); } });
            });
            lineModules.forEach(function (m) {
              cmds.push({ label: '切换业务线：' + (m.name || m.id), hint: m.id, run: function () { navigate({ kind: 'line', id: m.id }, 'home'); } });
            });
            cmds.push({ label: '搜索消息 / 待办', hint: '聚焦搜索框', run: function () { if (searchRef.current) { searchRef.current.focus(); searchRef.current.select(); } } });
            cmds.push({ label: '笔记', hint: '工具', run: function () { navigate({ kind: 'util', id: 'notes' }); } });
            cmds.push({ label: '监听群聊', hint: '工具', run: function () { navigate({ kind: 'util', id: 'classes' }); } });
            cmds.push({ label: '全局设置', hint: '工具', run: function () { navigate({ kind: 'util', id: 'admin' }); } });
            if (lineId) cmds.push({ label: '业务线设置', hint: lineId, run: function () { navigate({ kind: 'line', id: lineId }, 'settings'); } });
            cmds.push({ label: '刷新数据', hint: '拉飞书 + 重读本地', run: function () { api('/feishu/refresh', {}).catch(function () {}).then(function () { data.reload(); }); } });
            return cmds;
          })(),
        }),
        h(HelpOverlay, { open: helpOpen, onClose: function () { setHelpOpen(false); } }),
        adminPanel,
      );
    }

    /** 注册全局工作台：左上角侧栏图标 + 中间的主面板。 */
    function applyWorkbenchHome(ctx) {
      try {
        ctx.slots.inject('main', function () {
          return ctx.slots.register(
            {
              name: 'main',
              key: WORKBENCH_PANEL_ID,
              inject: function () {
                return {};
              },
            },
            WorkbenchHome,
          );
        });
      } catch (error) {
        console.error('[ai-workbench] 注册主面板失败：', error);
      }

      try {
        ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: WORKBENCH_PANEL_ID,
              order: -100,
              label: '工作台',
            },
            WorkbenchPanelIcon,
          );
        });
      } catch (error) {
        console.error('[ai-workbench] 注册侧栏入口失败：', error);
      }
    }

    var WORKBENCH_PANEL_ID = 'ai-workbench';

    /** 侧栏里的那一格图标。 */
    function WorkbenchPanelIcon(props) {
      var size = (props && props.size) || 18;
      var active = !!(props && props.active);
      var color = active ? COLORS.accent : COLORS.dim;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: color,
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block' },
        },
        h('rect', { x: 3.2, y: 3.2, width: 7.4, height: 7.4, rx: 1.8 }),
        h('rect', { x: 13.4, y: 3.2, width: 7.4, height: 7.4, rx: 1.8 }),
        h('rect', { x: 3.2, y: 13.4, width: 7.4, height: 7.4, rx: 1.8 }),
        h('rect', { x: 13.4, y: 13.4, width: 7.4, height: 7.4, rx: 1.8 }),
      );
    }

    // ---------------------------------------------------------------- 注册

    function apply(ctx) {
      RUNTIME = ctx;
      applyWorkbenchHome(ctx);
      // 工作区 id→路径 同步给服务端：经验库按会话 cwd 认工作区，需要把 workspaceId 解析成路径。
      // 外壳工作区列表只有客户端拿得到，这里订阅快照防抖同步（面板没开也同步）。
      try {
        var wsSource = ctx.workspaces && ctx.workspaces.list;
        if (wsSource && typeof wsSource.getSnapshot === 'function') {
          var wsSyncTimer = null;
          var syncWorkspaces = function () {
            var snap = null;
            try { snap = wsSource.getSnapshot(); } catch (error) { return; }
            var items = snap && Array.isArray(snap.items) ? snap.items : [];
            var list = items
              .filter(function (r) { return r && r.workspaceId && r.path; })
              .map(function (r) { return { workspaceId: String(r.workspaceId), path: String(r.path), title: String(r.title || '') }; });
            api('/workspaces/sync', { workspaces: list }).catch(function () {});
          };
          var scheduleWsSync = function () {
            if (wsSyncTimer) clearTimeout(wsSyncTimer);
            wsSyncTimer = setTimeout(syncWorkspaces, 400);
          };
          scheduleWsSync();
          if (typeof wsSource.subscribe === 'function') {
            try { wsSource.subscribe(scheduleWsSync); } catch (error) {}
          }
        }
      } catch (error) {}
      // 兜底：面板里任何未捕获的异常都记一笔，别再无声黑屏
      try {
        window.addEventListener('error', function (event) {
          if (event && event.error) reportClientError(event.error, 'window');
        });
        window.addEventListener('unhandledrejection', function (event) {
          if (event && event.reason) reportClientError(event.reason, 'promise');
        });
        // 宿主 React boundary 吞掉的错误只会 console.error，转发一份到我们的日志，黑屏不再无声
        var nativeConsoleError = console.error.bind(console);
        console.error = function () {
          nativeConsoleError.apply(console, arguments);
          try {
            var err = null;
            for (var i = 0; i < arguments.length; i++) {
              var arg = arguments[i];
              if (arg && typeof arg === 'object' && typeof arg.stack === 'string') {
                err = arg;
                break;
              }
            }
            if (!err) {
              var text = Array.prototype.map
                .call(arguments, function (a) {
                  try {
                    if (typeof a === 'string') return a;
                    if (a && a.message) return String(a.message);
                    return JSON.stringify(a);
                  } catch (e) {
                    return String(a);
                  }
                })
                .join(' ');
              if (!/error|unmount|boundary/i.test(text)) return;
              err = { message: text.slice(0, 500), stack: text.slice(0, 1200) };
            }
            if (!shouldReportClientError(err.message || text, err.stack || '')) return;
            reportClientError(err, 'console');
          } catch (ignored) {}
        };
      } catch (ignored) {}
    }

    exports.apply = apply;
    // conversation：闭环预填要用 conversation.input.for(binding.ctx).setDraft/focus（dsh-client-ui-conversation 提供）；
    // 挂预设走 remote.agentPresets.select，但那是 Remote namespace（remote.<ns> 服务），用 ctx.get 按名取、
    // 拿不到就跳过预设，不把整个插件卡在 inject 上。
    exports.inject = ['slots', 'sessions', 'uiConversation', 'conversation', 'workspaces', 'uiWorkspace', 'layout'];
    exports.__internal = {
      buildTurns: buildTurns,
      describeAction: describeAction,
      summarize: summarize,
      FeishuView: FeishuView,
      TodosView: TodosView,
      ItemsView: ItemsView,
      Pager: Pager,
      // 闭环：待开请求消费 + 状态胶囊（vm 桩测试直接调，别为了测试再造入口）
      consumePending: consumePending,
      openPendingItem: openPendingItem,
      pendingRecords: pendingRecords,
      pendingSkip: pendingSkip,
      // 设置闪烁守卫（纯函数，vm 桩测试直接调）：面板可见性 / 设置弹窗 / 等 UI 空闲
      readActivePanelId: readActivePanelId,
      workbenchPanelVisible: workbenchPanelVisible,
      isSettingsModalOpen: isSettingsModalOpen,
      pendingUiIdle: pendingUiIdle,
      whenUiIdle: whenUiIdle,
      SETTINGS_MODAL_SELECTOR: SETTINGS_MODAL_SELECTOR,
      shouldReportClientError: shouldReportClientError,
      loopMeta: loopMeta,
      TodoLine: TodoLine,
      ModuleAdmin: ModuleAdmin,
      // vm 桩测试直接渲染这几个组件，别再为了测试造入口
      ModuleSettings: ModuleSettings,
      GroupClassesPanel: GroupClassesPanel,
      DashboardView: DashboardView,
      NotesView: NotesView,
      ExperienceView: ExperienceView,
      SessionsView: SessionsView,
      SearchView: SearchView,
      VaultView: VaultView,
      FeishuDrafts: FeishuDrafts,
      WorkbenchHome: WorkbenchHome,
      DecisionQueue: DecisionQueue,
    };
    return module.exports;
  },
});
