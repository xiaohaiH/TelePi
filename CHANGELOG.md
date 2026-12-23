# 更新日志

## 0.1.5

### 新增

- 新增 `/quote` 引用回复, 默认开启, 按聊天保存并在重启后保留, 排队任务和 SDK 异步回调引用各自的来源消息
- 原生菜单、斜杠候选和 `/commands` 统一使用 Emoji 分类、短描述及组内顺序, 完整参数和风险说明集中到 `/help`
- 新增 `/scoped_models` 入口, 映射到 SDK 的 `scoped-models`, 保留原有确认流程及手动入口

### 调整

- `/showthinking` 替换为 `/thoughts`, 不保留旧命令
- `/thoughts` 与 `/quote` 无参数切换, `s/status` 查询, `on/off` 设置, 不接受 `true/false`
- `/cancelattachments`、`/notifications`、`/removequeue`、`/clearqueue` 分别替换为 `/cancel_files`、`/notify`、`/dequeue`、`/clear_queue`, 不保留旧命令, 同步队列回执和复制命令
- 与 `@xiaohaih/pi-notify`、`@xiaohaih/pi-ask-user` 统一升级为 `0.1.5`, 三个包联动发布

### 测试与维护

- 归并菜单和队列测试, 移除重复用例, 完善测试任务清理并修正模拟数据类型
- 捕获并断言预期格式化错误, 避免测试输出被故意触发的异常堆栈干扰
- Docker 构建上下文排除测试与覆盖率目录, 发布包包含独立更新日志
