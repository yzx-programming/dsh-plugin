/**
 * 飞书通道适配层：复用 dsh-feishu 插件暴露的 cordis 服务 `feishuChannel`。
 *
 * 为什么不在 exports.inject 里写 feishuChannel：没装 dsh-feishu 时工作台必须照常
 * 加载（采集走 REST 轮询，不依赖长连接），把服务写进 inject 会让整个插件在缺依赖
 * 时不加载。所以只在 apply 时用 ctx.get 取一次，取不到就监听 cordis 的
 * `internal/service` 事件 + 定时重试，等 dsh-feishu 装上/重载后自动接上。
 *
 * 取到通道后：
 * - 订阅卡片按钮回调与消息推送（服务被替换时自动退订重订，dispose 时全部退订）；
 * - sendCard 转发到 channel.sendCard；通道缺失/未连接时抛错，由调用方记 action.error；
 * - state() 原样返回通道状态，缺失时返回降级状态（configured/connected=false）。
 */
const DEGRADED_ERROR = 'feishu 插件（dsh-feishu）未安装或未启用';
const DEFAULT_RETRY_MS = 5000;
const DEFAULT_RETRIES = 20;

/** 从宿主上下文取服务：优先 ctx.get，其次 ctx.reflect.get，最后 ctx.feishuChannel。 */
function lookupChannel(ctx) {
  if (!ctx) return null;
  let value = null;
  try {
    if (typeof ctx.get === 'function') value = ctx.get('feishuChannel');
  } catch {
    /* 老宿主 ctx.get 可能抛「服务不存在」，按未装处理 */
  }
  if (!value) {
    try {
      if (typeof ctx.reflect?.get === 'function') value = ctx.reflect.get('feishuChannel', false);
    } catch {
      /* 同样按未装处理 */
    }
  }
  if (!value) value = ctx.feishuChannel ?? null;
  return value && typeof value === 'object' ? value : null;
}

/**
 * 创建通道适配器。
 * @param {object} ctx 宿主 cordis 上下文（可为空，空就永远降级）
 * @param {object} [options]
 * @param {(payload: object) => any} [options.onCard] 卡片按钮回调（dsh-feishu 拍平形状）
 * @param {(message: object) => any} [options.onMessage] 消息推送回调（dsh-feishu 拍平形状）
 * @param {(channel: object) => void} [options.onReady] 拿到通道时调用（注入预设路由等）
 * @param {number} [options.retryMs] 取不到服务时的重试间隔（0 关闭重试）
 * @param {number} [options.retries] 最多重试几次（0 表示不限）
 */
export function createFeishuChannelBridge(ctx, options = {}) {
  let current = null;
  let unsubscribers = [];
  let retryTimer = null;
  let attempts = 0;
  let disposed = false;
  const retryMs = Number.isFinite(options.retryMs) ? Math.max(0, options.retryMs) : DEFAULT_RETRY_MS;
  const maxRetries = Number.isFinite(options.retries) ? Math.max(0, options.retries) : DEFAULT_RETRIES;

  function unsubscribeAll() {
    const offs = unsubscribers;
    unsubscribers = [];
    for (const off of offs) {
      try {
        off();
      } catch {
        /* 退订失败不影响后续 */
      }
    }
  }

  /** 释放时把注入给 dsh-feishu 的路由清掉（预设 + 经验召回），避免插件停用后还回调工作台。 */
  function clearPresetResolver(channel) {
    if (!channel) return;
    if (typeof channel.setPresetResolver === 'function') {
      try {
        channel.setPresetResolver(null);
      } catch {
        /* 插件已卸载/重启：忽略 */
      }
    }
    if (typeof channel.setExperienceResolver === 'function') {
      try {
        channel.setExperienceResolver(null);
      } catch {
        /* 同上 */
      }
    }
    if (typeof channel.setExperienceRecorder === 'function') {
      try {
        channel.setExperienceRecorder(null);
      } catch {
        /* 同上 */
      }
    }
  }

  function bind(channel) {
    if (disposed || channel === current) return;
    const previous = current;
    unsubscribeAll();
    if (previous && previous !== channel) clearPresetResolver(previous);
    current = channel && typeof channel === 'object' ? channel : null;
    if (!current) return;
    const offs = [];
    if (typeof options.onCard === 'function' && typeof current.onCardAction === 'function') {
      try {
        const off = current.onCardAction(function (payload) {
          try {
            return Promise.resolve(options.onCard(payload)).catch(function () {});
          } catch {
            return undefined;
          }
        });
        if (typeof off === 'function') offs.push(off);
      } catch {
        /* 订阅失败：通道仍可用于发送 */
      }
    }
    if (typeof options.onMessage === 'function' && typeof current.onMessage === 'function') {
      try {
        const off = current.onMessage(function (message) {
          try {
            return Promise.resolve(options.onMessage(message)).catch(function () {});
          } catch {
            return undefined;
          }
        });
        if (typeof off === 'function') offs.push(off);
      } catch {
        /* 同上 */
      }
    }
    unsubscribers = offs;
    if (typeof options.onReady === 'function') {
      try {
        options.onReady(current);
      } catch {
        /* 回调失败不影响通道本身 */
      }
    }
  }

  function stopRetry() {
    if (!retryTimer) return;
    clearInterval(retryTimer);
    retryTimer = null;
  }

  function scheduleRetry() {
    if (disposed || retryTimer || !(retryMs > 0)) return;
    retryTimer = setInterval(function () {
      attempts += 1;
      if (get()) {
        stopRetry();
        return;
      }
      if (maxRetries > 0 && attempts >= maxRetries) stopRetry();
    }, retryMs);
    if (typeof retryTimer.unref === 'function') retryTimer.unref();
  }

  /** 当前通道；首次调用会惰性查一次上下文（事件没到也能用）。 */
  function get() {
    if (disposed) return null;
    if (!current) {
      const found = lookupChannel(ctx);
      if (found) bind(found);
    }
    return current;
  }

  // cordis 服务注册事件：dsh-feishu 启用/重载后自动接上，卸载（value 空）后自动降级。
  let offService = null;
  try {
    const off = ctx?.on?.('internal/service', function (name, value) {
      if (name !== 'feishuChannel') return;
      if (value) {
        bind(value);
        stopRetry();
      } else {
        bind(null);
        scheduleRetry();
      }
    });
    if (typeof off === 'function') offService = off;
  } catch {
    /* 旧宿主没有 internal/service 事件：只靠下面的定时重试 */
  }
  if (!get()) scheduleRetry();

  /** 给 HTTP 用的状态：没装插件时返回降级形状，不抛错。 */
  function state() {
    const channel = get();
    if (!channel) return { configured: false, connected: false, error: DEGRADED_ERROR };
    try {
      const snapshot = typeof channel.state === 'function' ? channel.state() : null;
      if (snapshot && typeof snapshot === 'object') return { ...snapshot };
    } catch {
      /* 状态读不出来按降级 */
    }
    return { configured: false, connected: false, error: '无法读取 feishu 插件状态' };
  }

  /** 发交互卡片；通道缺失/未连接直接抛错，由调用方记 action.error。 */
  async function sendCard(chatId, card, opts) {
    const channel = get();
    if (!channel || typeof channel.sendCard !== 'function') {
      throw new Error(DEGRADED_ERROR + '，无法发送交互卡片');
    }
    return channel.sendCard(chatId, card, opts);
  }

  /** 重启 dsh-feishu 的长连接（凭证变更后由它的 HTTP 接口触发；这里给工作台 UI 兜底）。 */
  async function restart() {
    const channel = get();
    if (!channel || typeof channel.restart !== 'function') throw new Error(DEGRADED_ERROR + '，无法重启飞书长连接');
    return channel.restart();
  }

  /** 清除 dsh-feishu 的凭证（它没有对应的 HTTP 路由，工作台经服务对象调用）。 */
  async function clearCredentials() {
    const channel = get();
    if (!channel || typeof channel.clearCredentials !== 'function') {
      throw new Error(DEGRADED_ERROR + '，无法清除飞书凭证');
    }
    return channel.clearCredentials();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    stopRetry();
    if (offService) {
      try {
        offService();
      } catch {
        /* 忽略 */
      }
      offService = null;
    }
    const previous = current;
    unsubscribeAll();
    current = null;
    clearPresetResolver(previous);
  }

  return { get, state, sendCard, restart, clearCredentials, dispose };
}

export { DEGRADED_ERROR };
