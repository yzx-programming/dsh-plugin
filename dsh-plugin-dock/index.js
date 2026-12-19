/**
 * dsh-plugin-dock —— 宿主端。
 *
 * 这个插件的能力全部在浏览器里（client.js），宿主端只负责占一个 Loader 条目，
 * 让 bundle 的 cordis.patch.yml 能在 profile 里被识别、启用与停用。
 */
export const name = 'plugin-dock'

export const inject = []

export function apply() {
  // 没有宿主侧逻辑：不注册 webServer 路由、不写文件、不开定时器。
}
