# 监听群聊分组（手动分类）方案

> 状态：提案→实施。取代 R6 自动关键词归类（用户反馈不准）。等 R7 工作区落地后实施（同文件）。

## 目标

用户手动管理群聊分类（镜像其飞书侧边栏分组），驱动监听路由与绑群选择：
1. 业务线下加「监听群聊分组」管理：分类列表（预建已有业务线分类 + 通用），支持新增/改名/删除分类。
2. 手动把群分配到分类（未分配→通用）。后续用户自行维护。
3. 分类可映射到业务模块（class.moduleId），路由优先用手动分类（取代关键词猜测）。
4. 填群的地方（模块绑群）加分类筛选：选「某分类全部」或跨分类手动挑群。

## 数据模型（~/.dsh/ai-workbench/group-classes.json）

```json
{
  "classes": [
    {"id":"qhr","name":"QHR","moduleId":"qhr","order":1},
    {"id":"msg","name":"消息中台","moduleId":"msg","order":2},
    {"id":"todo","name":"待办中台","moduleId":"todo","order":3},
    {"id":"qmi","name":"Q蜜","moduleId":"qmi","order":4},
    {"id":"lr700a","name":"LR700A","moduleId":"lr700a","order":5},
    {"id":"general","name":"通用","moduleId":"","order":99}
  ],
  "assign": {"oc_xxx":"qhr"}
}
```

- 预建分类 = 现有业务模块名 + 通用（用户可加「密码策略」等自定义分类，moduleId 可空或指向某模块）。
- assign：chatId→classId，用户手动维护；未 assign 的群归通用。
- class.moduleId：该分类的群路由到哪个业务模块（空=通用）。

## 路由优先级（moduleOfChat 增强）

显式模块 chats 绑定 > **手动群分类 assign[chatId]→class.moduleId** > 会话名关键词 > general。
手动分类优先于关键词，解决自动归类不准。

## 任务

- **G1 宿主**：lib/group-classes.js（createGroupClassStore：classes/assign CRUD、预建种子、classOfChat、moduleIdOfClass）；modules.js moduleOfChat 接入手动分类优先；api.js /group-classes GET/POST（增删改分类、分配群、批量分配）；/modules chats 带 classId。
- **G2 客户端管理 UI**：业务线导航下「监听群聊分组」入口→管理面板：分类列表（新增/改名/删除/映射模块）、群分配（按分类筛选群、勾选分配到类、未分配归通用）。
- **G3 绑群分类筛选**：ModuleSettings 绑群区加分类下拉（全部/各分类）+「选当前分类全部」按钮 + 跨分类挑群；群行显示所属分类。

## 约束

- 预建分类幂等（存量 group-classes.json 不覆盖用户已建分类/分配）。
- 手动分类与模块 chats 绑定共存（绑定优先）。
- 保持 R6 区块显示可改为按手动分类分组（更准）。