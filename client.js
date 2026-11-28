window.__ModuleLoader__.load({
  id: 'dsh-feishu',
  // 浏览器端占位：本插件当前是纯宿主插件（长连接在宿主进程里）。
  // 设置页（凭证/连接状态）留给后续任务，这里只保证 package.json 的
  // exports["./client"] 有实体 bundle，客户端模块图不会因为缺文件而组装失败。
  factory: () => {
    const module = { exports: {} }

    module.exports.inject = []
    module.exports.apply = () => {
      // 没有浏览器端逻辑。
    }

    return module.exports
  },
})
