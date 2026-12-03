# Windows 统一入口

## 入口只运行本目录源码

先自己 clone 仓库或下载 GitHub 源码 ZIP 并完整解压, 再双击根目录 `telepi.bat`

不需要提前全局安装 TelePi、Pi 或 PM2, 也不需要 Git 才能使用 ZIP. 入口不会下载源码、执行 git clone/pull/reset、生成源码补丁、覆盖业务实现或修改 package-lock.json

Python 3.11+、Node.js 22.19+ 和 npm 是必需环境, 推荐 Node.js 24 LTS. 缺少且有 winget 时, PowerShell 引导会在明确确认后安装 Python 3.13 和 Node.js LTS. 没有 winget 时手动安装:

- https://www.python.org/downloads/windows/ , 安装时启用添加到 PATH
- https://nodejs.org/ , 使用包含 npm 的官方安装包

安装环境后仍找不到命令时, 关闭窗口重新运行, 必要时重新登录 Windows. PowerShell 的 ExecutionPolicy Bypass 仅用于本次启动进程, 不修改系统策略

## 首次运行

首次没有 `config.env` 时按顺序引导:

1. 确认安装依赖并构建, 将执行此仓库的第三方代码
2. 使用 `npm ci --ignore-scripts` 按锁文件安装, 不执行依赖安装脚本
3. 类型检查通过后重建 `dist`, 不修改 `src` 或锁文件
4. 隐藏输入 Bot Token, 填写本人的数字用户 ID 白名单和工作目录
5. 可选填写 `provider/model-id`, 不确定可留空
6. 确认保存到仓库外的本机目录
7. 可选打开随附 Pi, 执行 `/login` 完成认证
8. 可选配置 Telegram 会话窗口模式和扩展安装
9. 选择前台、PM2 后台或暂不启动

Bot Token 从 Telegram [@BotFather](https://t.me/BotFather) 创建机器人获得, 本人的数字 ID 可通过 [@userinfobot](https://t.me/userinfobot) 查询. 不要填写用户名、机器人 ID, 不要把真实 Token 发到聊天或截图中

首次任一步取消不会自动继续启动. 已完成的依赖和已确认保存的配置保留, 重新运行可继续设置, 不要求删除已安装依赖

## 再次运行

已有配置时直接进入同一个菜单. 前台、PM2 启动和直接运行 runtime.mjs 都会清除继承的 TELEPI_HISTORY_TOPICS, 再从该数据目录的 config.env 加载, 避免旧终端环境覆盖本地窗口开关

菜单包括:

- 前台启动
- PM2 后台启动
- 本机配置
- Pi 登录
- 会话窗口设置
- 扩展安装
- 本地检查
- 依赖/构建
- PM2 管理
- 退出

进入菜单本身不写云端配置、不安装扩展或重启机器人. 选择启动时会检查锁文件和构建状态, 没变化则跳过重复安装和编译

### 修改本机配置

Token、白名单和工作目录可回车保留. 仅配置向导首次配置的默认工作目录为源码仓库下的 `.tg`, 回车使用时自动创建, 已加入 Git 忽略名单. 非向导启动保持原逻辑: Docker 使用 `/workspace`, 其他环境优先使用 `TELEPI_WORKSPACE`, 未设置时使用进程当前目录. 已有 `TELEPI_WORKSPACE` 和手动指定的 `PI_SESSION_PATH` 原样保留, 不自动切换旧会话. 可选模型输入 `-` 清除覆盖. 其他已有字段和注释保留, 包括通知/话题标记、转写配置或手动添加的 API Key

保存前明确确认, 有并发修改时拒绝覆盖. Windows 目录权限会移除继承权限并向当前用户及 SYSTEM 授权, 已存在的显式权限项不被擅自删除. 这不能防止当前用户运行的其他程序读取凭据

### Pi 登录与 API Key

Pi 认证、设置和会话使用 `~/.pi/agent`, 或显式设置的 `PI_CODING_AGENT_DIR`, 与同一用户的其他 Pi 入口共享

通过菜单打开 Pi 后执行 `/login`, 完成后退出回到菜单. 若使用 API Key, 按 Pi 支持的方式保存凭据, 或在仓库外的 `config.env` 配置相应字段, 不要修改仓库内的 `.env.example`

前台可使用父终端的 API Key, 但 PM2 会过滤常见密钥环境变量以减少管理快照泄露, 所以后台请使用本机 Pi 凭据存储或受限的 `config.env`, 不依赖临时导出的密钥

存在认证文件不代表认证有效, 本地检查也不保证服务端允许每个模型. 具体模型通过 Pi 或 Telegram `/model` 选择

### 会话窗口设置究竟做什么

会话窗口、历史和路由代码已经完整存在于 `src/`, 不是在此菜单中才安装

这个菜单只负责:

1. 只读检查 Telegram 云端话题能力及本地开关
2. 经完整确认开启云端话题模式、统一关闭用户手动新建和删除话题, 再保存 `TELEPI_HISTORY_TOPICS=1`
3. 对已经启用本地和云端话题模式的机器人, 经确认仅关闭用户手动新建和删除权限, 不开启其他模式、不改写本地配置
4. 只关闭本地窗口功能, 不删除已有话题或关闭云端布局

开启会话窗口会同时启用机器人统一管理, 与旧安装入口保持一致. 确认提示会明确说明关闭用户手动新建和删除话题, 不再提供默默保留该权限的默认分支

机器人统一管理会同时禁止用户手动新建和删除话题, Bot API 不提供将这两项分开控制的选项. 独立权限管理要求本地和云端话题模式已经开启, 不满足时拒绝并提示先使用开启入口, 不顺便开启模式. 不自动删除过去的 `/sessions` 标签、消息或 Pi 会话

变更云端设置前应停止旧实例和其他电脑的同 Token 实例. 只控制指定开关, 不修改侧栏等其他配置, 请求结果不明确时不自动重试. 云端设置可能即时影响客户端, 本地窗口开关需要重新启动机器人后加载

`/sessions` 在专用列表窗口操作, 选中会话后创建或复用聊天窗口. 固定窗口中的文字和附件继续其绑定的 Pi 会话, 不允许通过 `/new`、`/switch` 或分支/工作目录操作任意改变绑定

启用会话窗口模式 (TELEPI_HISTORY_TOPICS=1) 时, 既没有持久化绑定、也没有当前进程内有效关联的私聊话题只提示 `无法关联到会话, 请重新打开窗口`, 不会自动新建 Pi 会话、提交模型、下载或转写附件. 旧按钮同样不能绕过保护. 请回主聊天通过 /sessions 选择会话, 再进入新创建或已绑定的窗口; 提示前的原消息不会被自动重放

未绑定话题中的真实 /sessions 或 /resume 命令仍可打开选择列表, 但只借用根上下文查询目录, 不会顺便把旧话题关联到任意会话. 根聊天、群组和已有关联的窗口保持正常流程. 未开启会话窗口模式时保留原有普通话题逻辑, 不进行内容匹配或自动恢复未知绑定

普通打开已有窗口不追加历史. 新窗口尚未显示记录时首次展示. 选中会话后, 列表原位提示已准备哪个窗口. 如果话题列表没有显示对应窗口, 点「没看到窗口? 强行打开会话」, 在对应话题补发一页历史, 不新建 Pi 会话. 只有 Telegram 明确确认旧话题不存在时才允许重建话题. 通知的刷新历史、`/history` 和 `/sessions --repair` 仍可主动刷新. Telegram 不能强制客户端切页, 请从话题列表进入窗口

### Pi 1.7 命令

当前仓库使用 Pi `^1.7.0`, 全局 Pi 升级不会自动替换在线机器人的内嵌 SDK. `/commands` 从当前 SDK 和会话资源生成目录, 不保证终端功能都可远程执行. 详细适配、参数、确认与限制见 [Pi 命令说明](pi-commands.md)

`/resume` 与 `/sessions` 共用选择流程. 裸 `/new` 在当前目录新建, 旧工作目录选择改为显式 `/new --workspace`. `/model`、`/thinking` 接受真实参数; `/name`、`/copy`、`/compact`、`/reload`、分支和导入导出走 SDK 处理, 不作为普通问题发送模型

`/compact` 可能请求模型摘要并产生费用. `/reload` 在确认后按已有包配置重新加载, 可能补装缺失依赖. `/settings` 和 `/scoped-models` 保存前提示共享配置影响. 登录、项目授权、敏感分享及 `/figma-auth` 明确引导本机, 不在聊天收 Token

编译后可运行 `node scripts/windows/verify.mjs "D:/work/project" --commands-only`, 离线检查本地资源和命令分类, 跳过认证与模型目录, 不初始化会话、不轮询 Telegram、不提交模型任务. 缺失包不会在检查时静默安装, 也不把加载成功当成浏览器或实机验证

`/sync` 可在确认后关闭当前 SDK 会话并重新打开原 .jsonl, 不重启整个机器人、不改变窗口绑定. 请先退出其他正在写同一文件的 Pi 实例, 再执行同步. 不同于 `/reload`, 同步会重读会话状态并清除旧菜单和重试缓存; 未落盘会话、忙碌状态和身份变化会拒绝

### 扩展安装

菜单可经确认安装 `pi-mono-figma@0.2.2` 和 `pi-chrome@0.15.57`, 使用随附 Pi 的包管理器. 此操作可能执行扩展安装脚本并更新共享 Pi 扩展声明

Figma Token 和 Chrome 浏览器连接/授权仍需在本机通过扩展流程配置. 不把 Chrome 命令成功注册当成浏览器已授权. 安装后旧运行进程不会自动加载新扩展

## 前台与 PM2

### 前台

菜单选择前台启动, 保持窗口打开. `Ctrl+C` 停止后可返回菜单. 如仍显示运行锁, 先核对进程确实停止, 不盲目删除锁

### 后台

PM2 7.1.2 已包含在仓库锁文件中, 不要求全局 PM2, 不再有单独 pm2-install 或一组独立 .bat 文件

1. 确认旧电脑和旧启动入口的同 Token 机器人已停止
2. 菜单选择 PM2 后台启动并确认
3. 在 PM2 管理菜单查看状态和日志
4. 在 Telegram 发送 `/start` 和普通任务验证真实回复

PM2 使用当前数据目录下的 `pm2-state`, 应用名为 `telepi`. 进程参数和 ecosystem 不写入 Bot Token

**Windows 上仅设置 PM2_HOME 不足以隔离 PM2.** PM2 7.1.2 默认使用固定通信管道. 本仓库通过 scripts/windows/pm2-isolation.cjs 在初始化前为 RPC、PUB、INTERACTOR 分配独立端点, Windows 按当前用户 SID 和真实状态目录生成管道命名空间, 其他平台使用各自状态目录中的套接字

所有管理操作都先检查客户端和守护入口的通信端点是否一致且属于当前状态目录. 预检不会启动守护进程; 适配层缺失、版本变化、目录或端点不符时拒绝操作, 不退回默认管道. 适配只改变内存中的路径工厂, 不修改 node_modules 文件, 不开启 PM2 云端管理

**请使用统一入口管理, 不要用裸 pm2 命令代替.** 即便手动设置了 PM2_HOME, Windows 的普通 PM2 命令也不会自动使用本工具的独立管道. 升级或移动源码前先停止专属守护进程, 不只停止机器人, 避免后台仍引用旧适配文件

这解决的是管理通信串线, 不是安全沙箱, 也不能跨电脑阻止相同 Bot Token 的第二个实例

- 状态 online 只代表进程存在, 不代表 Telegram 或模型已经就绪. 手机可在主聊天发送 /help 验证收发, 没回复不能仅凭消息勾选状态区分主机离线或网络故障
- 日志查看时 Ctrl+C 只退出日志, 不停止机器人
- 停止机器人保留 PM2 守护进程
- 停止专属守护进程只影响这个数据目录
- 重启会明确确认中断任务及丢失等待队列, 先停止再检查/构建并启动, 构建失败保持停止且明确报错, 不偷偷启动旧代码
- 异常短时连续退出最多重试 5 次, 避免无限错误重启
- 当前没有自动日志轮转, 日志和状态可能含隐私, 请定期在停止后归档/清理

**后台不等于 Windows 开机自启**. 不创建服务/计划任务, 不执行 PM2 startup/save/resurrect. 注销、重启后需要重新启动, 如需要自启应另行明确设计同一用户身份和数据目录的任务

### 防重复启动

前台与 PM2 共用 `scripts/windows/runtime.mjs`, 在数据目录建立实例锁. 正在运行时拒绝该目录的第二个入口, 旧进程已不存在时恢复过期锁. 无法确定旧进程状态或锁损坏时拒绝猜测启动

PID 被其他进程重新占用可能导致保守拒绝, 请人工核对, 不自动结束陌生进程. 无法跨数据目录、旧版本脚本或电脑检测 Token 冲突, 仍需手动停止旧实例

## 源码和运行数据分离

默认目录为 `%USERPROFILE%\.config\telepi`, 数据路径可以通过 CLI 的 `--data-dir` 指定, 必须在仓库外. 此目录存放配置和运行状态, 与仓库下的默认工作目录 `.tg` 不同

```powershell
python -B -X utf8 scripts/windows/launcher.py menu --data-dir "D:\TelePiData"
```

后续每次都使用同一个参数, 也可用自己的快捷方式固定此参数. 根目录双击入口使用默认目录, 不自动扫描并迁移其他电脑或旧安装的配置

旧版默认目录为 `%USERPROFILE%\.config\telepi-windows`. 更新前先用旧入口停止前台和 PM2 实例, 备份旧目录. 目标 `telepi` 目录不存在时可将旧目录重命名为 `telepi`; 目标已存在时不要覆盖, 应人工核对合并或继续通过 `--data-dir` 指向旧目录. 迁移后用新入口重新创建 PM2 启动配置, 不复用旧路径的 PM2 状态启动进程. 本次代码变更不会自动搬动本机数据或重启机器人.

运行数据包括 config.env、话题映射、通知偏好、进程锁、PM2 状态和日志. 附件仍按接收模块规则保存在用户目录下的 `~/.config/telepi/attachments`, 不是源码仓库, 不会自动删除

构建产物 `dist`、依赖 `node_modules` 和增量状态标记放在仓库内且被 Git 忽略. 源码/锁文件变化时重新构建, 不在生成目录手工维护功能

## 接回旧 telepi 数据时需要哪些文件

以下是文件用途, 不是自动复制清单. 迁移前必须停止旧实例并备份, 使用同一机器人及授权用户. 不修改 Pi 会话文件位置, 窗口绑定的身份还与其路径相关

| 位置 | 内容 | 迁移处理 |
| --- | --- | --- |
| config.env | Bot Token、用户白名单、工作目录、工具输出级别、窗口开关, 以及可选模型/API 配置 | 接回并保密, 不进入仓库或发布包 |
| session-windows-<botId>.json | 列表窗口位置、聊天窗口和 Pi 会话身份绑定、历史预览消息 ID | 接回, 保留现有窗口关联 |
| private-history-topics-<botId>.json | 旧版交互历史窗口的绑定、源窗口和预览消息 ID | 有旧窗口时保留, 不因名称旧而删除 |
| task-notifications.json | 每个聊天的全局通知开关及单会话覆盖 | 存在时接回, 不存在则使用默认全局开启、单会话跟随全局 |
| attachments/ | 已下载的附件文件 | 按需保留, 路径固定为用户目录下 .config/telepi/attachments, 不随新数据目录自动改变 |
| windows/pm2-resume.json | 本机手动指定的一个启动会话文件路径 | 可选, 新入口不直接读取, 如需要改用正式的 PI_SESSION_PATH 配置 |
| ecosystem.config.cjs、pm2-entry.mjs、pm2-state/ | 原安装的进程入口、PM2 管理和恢复状态, 包含旧路径 | 不作为业务数据原样搬迁, 由新入口重建, 不直接恢复旧 PM2 快照 |
| logs/、测试日志、旧源码和维护脚本 | 诊断历史、旧程序及一次性维护文件 | 可以留作备份, 新程序不依赖它们 |

Pi 自身的数据通常在 ~/.pi/agent, 不在 telepi 数据目录: auth.json 是认证, settings.json 是设置和扩展声明, models.json 是可选模型配置, sessions/ 下的 .jsonl 才是真正的会话历史. 同一 Windows 用户继续使用同一个 Pi agent 目录时可复用, 不复制进代码或发布包. 扩展自己的授权可能另存在其他本机目录

### pm2-resume.json 的恢复究竟指什么

旧本机入口读取其中的 sessionFile 路径, 放进 PI_SESSION_PATH. 它不是 PM2 通用的任务恢复文件, 也不是完整会话备份

TelePi 启动后第一次创建 Pi 会话服务时, 用该路径打开现有 .jsonl, 读取已有历史、当前分支及会话状态, 供后续消息继续上下文. 此路径只消费一次, 不为每个聊天和窗口指定相同会话, 也没有指定某个 chatId 或 threadId

这不会重发最后一条请求、自动续跑中断中的模型请求或工具、恢复内存等待队列、强制切换 Telegram 手机界面. 已绑定窗口仍应按自己的窗口映射定位会话, 不依赖这一个全局启动路径来恢复所有窗口

没有固定启动会话需求时可不用它, 正常通过 /sessions 和窗口绑定继续已有会话即可. 需要时在仓库外 config.env 配置 PI_SESSION_PATH="D:/UserData/Pi/sessions/session.jsonl", 不把本机旧恢复脚本打进新仓库

## 更新源码

1. 等当前任务结束, 排空或明确清空文字及附件等待队列
2. 停止机器人, 必要时先在 Telegram `/abort`
3. 自己执行 git pull, 或下载新版源码 ZIP 到新目录
4. 运行统一入口的依赖/构建
5. 继续使用仓库外原数据目录, 检查后启动

脚本不执行任何 Git 操作. 如存在未提交改动, 由你处理 Git 合并, 入口不会 reset、clean 或用远程内容覆盖

npm ci 会重建 node_modules, 不能在依赖中手工保留改动. 源码输入变化时重建 dist, 不因此删除 artifacts 中已有发布产物. 每次检查会核对上次成功构建的全部产物文件及内容哈希, JS、声明或 source map 缺失、被修改或多出文件时自动重建. 旧缓存没有产物清单时会重建一次, 不因此重新安装依赖. 机器人运行锁存在时不更新依赖或重建, 防止运行中替换模块

## 旧补丁式安装如何迁移

本项目不再维护补丁包, 不调用旧版 enable-history、repair-topic-routing、helpers 或各类 apply_* 函数. 这些功能已经存在于源码

为避免误改当前正在运行的安装, 不自动读取或迁移 `%USERPROFILE%\.config\telepi` 中的 Token、状态和 PM2 配置, 不自动切换旧机器人

建议先停旧实例, 保留其数据和备份, 再在新入口使用新的仓库外数据目录重新配置. Pi 登录可复用同一用户的共享认证, 话题映射与通知偏好是否迁移需要明确核对 Bot 和用户身份

如明确选择旧数据目录, 必须先停止旧守护进程并备份, 新 PM2 配置将引用新的源码路径. 旧脚本没有本项目的实例锁, 不应认为新入口能自动识别和停止它

## CLI 与本机补发文件

```powershell
python -B -X utf8 scripts/windows/launcher.py --help
python -B -X utf8 scripts/windows/launcher.py build
python -B -X utf8 scripts/windows/launcher.py check
python -B -X utf8 scripts/windows/launcher.py configure
python -B -X utf8 scripts/windows/launcher.py topics-check
python -B -X utf8 scripts/windows/launcher.py pm2-status
```

明确授权的运维补发仍可直接使用源码构建得到的工具, 不另做补丁式封装:

```powershell
$hash = (Get-FileHash -Algorithm SHA256 'D:\Builds\app.apk').Hash.ToLower()
node dist/send-file.js "$env:USERPROFILE\.config\telepi\config.env" '你的白名单数字ID' 'D:\Builds\app.apk' $hash
```

仅支持已授权白名单私聊, 不启动第二个轮询实例, 参数只包含配置路径而不包含 Token. 上传前检查文件类型、20 MiB 上限及哈希, 不自动重试. API 成功不代表用户已下载或安装

## 安全和已知限制

- 工作目录不是沙箱, Telegram 白名单应只允许明确可信用户
- 配置文件权限保护不防同一用户运行的恶意程序
- 安装和运行第三方代码仍有风险, 固定依赖和 ignore-scripts 不是安全性证明
- 仍有上游运行和开发依赖的 npm audit 告警, 不自动 audit fix --force, 查看 `npm audit --omit=dev` 及迁移说明
- 本地检查会加载已配置的扩展代码, 但不调用模型、不下载 Telegram 附件、不发起浏览器/Figma 操作
- 保留上游可选语音依赖, `npm ci` 默认按平台尝试安装, `--ignore-scripts` 不运行安装脚本. `parakeet-coreml` 面向 Apple Silicon, Windows 的 Sherpa 原生包仍需单独确认可加载; 模型、ffmpeg 和云端转写认证另行配置, 不能把 npm 整体成功当作语音已可用
- 文字和接收附件的等待队列不设条数上限. 附件仍按每个话题串行、全局最多 3 个并发下载, 不额外限制接收文件大小, 仍受 Telegram 云端 Bot API 的下载上限约束. Telegram 明确拒绝超大文件时单独提示 20 MB 下载上限, 不把其他错误误报为超限
- 等待队列在内存中, 会占用进程内存, 重启不恢复等待任务. 已保存文件与 Pi 会话仍保留
- 不自动签名、安装或执行用户上传的 IPA/ZIP, 附件只保存并按任务交给工具读取
- 全新 Windows 引导安装、真实 Token 首配、Telegram 手机端显示和模型请求仍需实际验证, 不把模拟测试当端到端验证
