# TelePi

在 Telegram 中继续本机 Pi 编码会话, 支持独立会话窗口、消息队列、附件收发、完成通知及 Windows PM2 后台运行

此 fork 基于 [benedict2310/TelePi](https://github.com/benedict2310/TelePi), 功能直接维护在 `src/`, 测试维护在 `test/`. **不再依赖外部补丁包, 启动脚本不下载源码、不拉代码、不应用源码补丁**

## Windows 快速开始

1. 自行 clone [xiaohaiH/TelePi](https://github.com/xiaohaiH/TelePi), 或下载 GitHub 源码 ZIP 并解压
2. 双击根目录 **`telepi.bat`**
3. 首次运行会引导检查环境、安装锁定依赖、构建、填写本机配置
4. 按需完成 Pi `/login`、Telegram 会话窗口设置和扩展安装
5. 选择前台或 PM2 后台启动

需要 Python 3.11+、Node.js 22.19+ (推荐 24 LTS) 和 npm. 缺少环境且有 winget 时, 入口会在你确认后安装, 不要求 Git, 不修改系统执行策略

已有配置保留, 后续双击进入同一个菜单. 只有依赖或源码输入改变时重新安装/构建. 软件安装、配置保存、云端权限变更、扩展安装和中断任务等操作会明确询问, 不会双击后默默全部启用

完整步骤、升级和故障排查见 **[Windows 使用文档](docs/windows.md)**

## 统一入口有哪些操作

| 菜单 | 操作 |
| --- | --- |
| 前台启动 | 构建检查后使用当前检出的源码启动, Ctrl+C 停止 |
| PM2 后台启动 | 使用锁定版本、独立状态目录和通信端点, Windows 不仅依赖 PM2_HOME |
| 本机配置 | 隐藏输入 Token, 配置白名单、工作目录及可选模型, 保留其他设置 |
| Pi 登录 | 打开随附 Pi, 用户执行 `/login` |
| 会话窗口设置 | 只读检查云端状态、显式开启话题模式、管理话题权限或关闭本地窗口功能 |
| 扩展安装 | 经确认安装 Figma/Chrome, 不自动授予浏览器访问或传入 Figma Token |
| 本地检查 | 检查构建、已配置扩展和当前认证可用模型, 不调用模型或轮询 Telegram |
| 依赖/构建 | `npm ci --ignore-scripts` 和 TypeScript 编译, 不改锁文件或业务源码 |
| PM2 管理 | 状态、日志、重启、停止机器人、停止专属守护进程 |

CLI 入口为 `python -B -X utf8 scripts/windows/launcher.py --help`, 不保留 `enable-history`、`repair-topic-routing` 或复制维护资产之类的补丁升级命令

## Telegram 中的主要功能

- `/sessions`: 独立会话列表, 最近排序、搜索、项目筛选、分页及显式修复入口
- 选择会话后创建或复用绑定的聊天窗口, 在窗口中回复会继续对应 SDK 会话, 不把所有带话题 ID 的消息当作只读
- 会话窗口模式下, 无法关联的旧话题只提示 `无法关联到会话, 请重新打开窗口`, 不自动创建会话、提交模型或下载附件; 请通过 `/sessions` 重选, 原消息不会自动重放
- 普通打开已有窗口不追加历史, 新窗口未显示记录时首次展示; `/history` 或明确选择刷新历史才更新记录
- 历史仅显示当前分支的用户/助手可见文字, 不执行历史命令、不展示系统提示、思考或工具结果
- `/queue`、`/removequeue 实际ID`、`/clearqueue`、`/abort`: 当前会话的文字队列和中止操作, 文字不设排队条数上限
- 普通文件多附件排队、保存回执及元数据提交, 单文件最多 20 MiB, 不自动解压或执行
- `telegram_send_file`: 经本次明确确认后上传本机文件, 核对名称、大小和 SHA-256
- `/notifications`: 全局默认及会话三态开关, 会话设置优先, 未设置时跟随全局
- 整轮完成且最终正文送达后通知同一聊天主消息区, 通知的查看会话与刷新历史分开, 不依赖跳转 URL
- 中文命令菜单, Pi 1.7 内置命令适配、模型/思考参数、图片输入及兼容的 Pi 扩展动态参数
- `/resume` 与 `/sessions` 共用选择器; `/new` 默认当前目录新建, 原工作目录选择保留为 `/new --workspace`
- 登录、授权和敏感外发引导本机, 导出保存和发送分别确认. 完整范围见 [Pi 命令说明](docs/pi-commands.md)

固定绑定窗口禁止随意改换其 Pi 会话或工作目录. Telegram 的回调不能强制客户端切页, 需要从客户端话题列表选择窗口. “全部”视图可能聚合消息, 不保证每种客户端行为一致

## 配置和隐私

默认运行数据在仓库外:

```text
%USERPROFILE%\.config\telepi/
├── config.env                  本机 Token、白名单及工作目录
├── instance-lock.json          当前入口的进程锁
├── ecosystem.config.cjs        本机 PM2 启动配置, 不含 Token
├── pm2-state/                  独立 PM2 状态
├── logs/                       可能包含隐私的运行日志
└── ...                         会话窗口映射和通知偏好
```

仅配置向导首次配置时默认使用源码仓库下的 `.tg` 作为工作目录, 自动创建且被 Git 忽略. 非向导启动的工作目录逻辑不变. 旧版 `telepi-windows` 数据目录的迁移步骤见 [Windows 文档](docs/windows.md).

Pi 认证、设置和会话继续使用 `~/.pi/agent`, 或用户明确配置的 `PI_CODING_AGENT_DIR`. 不将这些数据放进仓库、发布包或截图

- 白名单用户可操作本机编码工具, 工作目录不是沙箱
- Bot Token 只在本机隐藏输入, 不放入命令行或 PM2 ecosystem
- 开启机器人统一话题管理会同时关闭用户手动新建和删除话题权限, 必须明确确认, 不删除已有话题
- PM2 后台运行不等于开机自启, 本项目不自动创建 Windows 服务、计划任务或调用 PM2 save/resurrect
- 同一数据目录的前台/后台入口使用进程锁防重复启动, 不能跨旧脚本、数据目录或电脑检测同 Token 冲突
- 文字和附件等待队列在内存中, 重启会丢失等待任务; 已保存文件和 Pi 历史不因此删除
- 新源码构建通过不代表正在运行的机器人已热加载, 空闲后手动重启才生效

## 开发与更新

```sh
npm ci --ignore-scripts
npm run build
npm test
python -B -X utf8 -W error -m unittest discover -s test/windows -v
```

本 fork 的三个 Earendil Pi 核心包使用 `^1.7.0`, 精确版本由锁文件决定; PM2 固定 `7.1.2`. `typebox` 直接依赖用于适配 Pi 1.7 的 schema 导入接口. 只通过源码和锁文件维护功能, 不在启动时改写依赖版本. 保留 `parakeet-coreml` 和 `sherpa-onnx-node` 可选依赖, npm 按平台尝试安装, 可选包失败不代表整体安装失败. 语音模型和 ffmpeg 仍需另行配置, 声明依赖不等于语音功能已可用

更新由用户自行执行 `git pull` 或下载新版源码 ZIP, 入口只安装该版本锁文件并构建. 未提交的源码不会被入口覆盖, 但 `npm ci` 会重建 `node_modules`, 构建会重建 `dist`, 请勿把手工修改放在生成目录里

迁移来源和已知限制见 [迁移说明](docs/source-migration.md), 上游 macOS/Linux、语音和命令说明保留在 [上游历史文档](docs/upstream-readme.md). 上游文档中的包发布/补丁式操作不适用于此 Windows 入口

npm 包名为 `@xiaohaih/telepi`, 已取消 private 限制并配置 public 发布. 打包只包含编译产物、运行所需扩展/模板、配置样例、README 和许可证, 不包含本机配置、会话或 PM2 状态. 实际发布仍需确认版本及 npm 权限, 当前 GitHub workflow 仍只手动构建, 不自动发布

npm 包用于构建后的 CLI 运行, 不替代完整源码仓库的 Windows 入口. 使用 telepi.bat 请下载完整源码, 依赖锁文件和开发构建工具不随 npm 运行包交付
