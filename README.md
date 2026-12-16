# TelePi

在 Telegram 中继续本机 Pi 编码会话, 支持独立会话窗口、消息队列、附件收发、完成通知及 Windows PM2 后台运行

基于 [benedict2310/TelePi](https://github.com/benedict2310/TelePi) 开发

## Windows 快速开始

1. Clone [xiaohaiH/TelePi](https://github.com/xiaohaiH/TelePi), 或下载源码 ZIP 并解压
2. 双击根目录 **`telepi.bat`**
3. 首次自动进入初始化向导; 已有配置可选 **1 初始化/重新配置向导**
4. 按需完成 Pi `/login`、Telegram 会话窗口设置和扩展安装
5. 选择前台或 PM2 后台启动

需要 **Python 3.11+、Node.js 22.19+ (推荐 24 LTS) 和 npm**. 缺少环境且有 winget 时, 可经确认安装, 不要求 Git

日常后台管理双击 **`telepi-pm2.bat`**, 通过「启动/重启」自动判断状态, 也可停止或查看日志; 启动时若尚未安装依赖会自动安装, 重启仅调用 PM2, 更新源码后选「3 编译TelePi并启动/重启」. `telepi.bat` 用于初始化、前台启动及配置管理. 入口保留已有配置, 不下载源码、不执行 Git 操作、不修改依赖清单或锁文件

需要自定义命令时双击 **`telepi-pm2-env.bat`**, 在已配置隔离环境的窗口中直接运行 `pm2` 等命令, 输入 `exit` 退出

完整步骤、升级和故障排查见 **[Windows 使用文档](docs/windows.md)**

## 主要功能

- **会话窗口**: `/sessions` 支持搜索、项目筛选和分页, 在绑定窗口中继续对应会话; `/resume` 共用选择器
- **历史记录**: `/history` 展示当前分支的用户/助手可见文字, 不展示系统提示、思考或工具结果
- **队列与中止**: `/queue`、`/removequeue 实际ID`、`/clearqueue`、`/abort`
- **远程重启**: PM2 托管时可用 `/restart`, 不依赖模型, 确认后重启并向原聊天/话题发送成功回执
- **应用健康**: `/health` 或 PM2 菜单 5 查看独立心跳、收发和任务进展; 手动按钮或菜单 7 才探测模型, 可能计费, 不把进程在线当作模型可用
- **附件收发**: 普通文件支持多附件排队, 单文件最多 20 MiB, 不自动解压或执行; `telegram_send_file` 经本次明确确认后上传本机文件
- **完成通知**: `/notifications` 支持全局默认与会话级开关
- **Pi 命令**: 中文菜单、模型/思考参数、图片输入及兼容扩展参数; `/new` 默认当前目录新建, `/new --workspace` 选择工作目录

固定绑定的窗口不能随意改换会话或工作目录. 无法关联的旧话题需通过 `/sessions` 重选, 原消息不会自动重放. Telegram 回调不能强制客户端切换窗口

完整命令与授权边界见 [Pi 命令说明](docs/pi-commands.md)

## 配置与安全

- Windows 默认运行数据位于 `%USERPROFILE%\.config\telepi/`, 包含 `config.env`、日志、PM2 状态及会话映射; 重启回执位于其 `.tg/restart-request.json`
- Pi 认证、设置和会话使用 `~/.pi/agent`, 或显式配置的 `PI_CODING_AGENT_DIR`
- 配置向导首次默认使用仓库下被 Git 忽略的 `.tg` 作为工作目录; **工作目录不是沙箱, 白名单用户可操作本机编码工具**
- Token 仅在本机隐藏输入, 不写入命令行或 PM2 ecosystem; 不要公开配置、认证文件或日志
- 话题权限变更、扩展安装和敏感外发均需明确确认
- 等待队列保存在内存中, 重启会丢失; PM2 后台运行不等于开机自启
- 同一数据目录通过进程锁防重复启动, 不保证跨目录或电脑检测同 Token 冲突

## 开发与更新

```sh
npm ci --ignore-scripts
npm run build
npm test
python -B -X utf8 -W error -m unittest discover -s test/windows -v
```

自行执行 `git pull` 或下载新版源码 ZIP 后, 通过入口安装锁定依赖并构建, 空闲后手动重启机器人生效. `npm ci` 和构建会重建 `node_modules`、`dist`, 请勿在生成目录中维护修改

npm 包名为 `@xiaohaih/telepi`, 仅用于构建后的 CLI 运行; **`telepi.bat` 需要完整源码仓库**. 实际 npm 发布需明确确认目标和版本, GitHub workflow 不自动发布

## 更多文档

- [Windows 使用、配置与故障排查](docs/windows.md)
- [Pi 命令说明](docs/pi-commands.md)
- [上游 macOS/Linux 与语音说明](docs/upstream-readme.md)
