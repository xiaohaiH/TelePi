# Windows 使用指南

## 快速开始

需要 **Python 3.11+、Node.js 22.19+ (推荐 24 LTS) 和 npm**. 无需全局安装 TelePi、Pi 或 PM2

1. Clone 仓库或下载源码 ZIP 并完整解压
2. 双击根目录 `telepi.bat`, 首次自动进入初始化向导; 已有配置时选 **1 初始化/重新配置向导**
3. 按引导安装锁定依赖并构建
4. 隐藏输入 Bot Token, 填写本人的数字用户 ID 白名单及工作目录
5. 按需完成 Pi 登录、会话窗口设置和扩展安装
6. 选择前台或 PM2 后台启动

Bot Token 从 [@BotFather](https://t.me/BotFather) 获取, 数字用户 ID 可通过 [@userinfobot](https://t.me/userinfobot) 查询. 不要填写用户名或机器人 ID, 不要公开 Token

缺少环境且有 winget 时, 入口可经确认安装 Python 和 Node.js. 否则手动安装 [Python](https://www.python.org/downloads/windows/) (勾选添加到 PATH) 和 [Node.js](https://nodejs.org/). 安装后找不到命令时, 关闭窗口重新运行, 必要时重新登录 Windows

入口不下载源码、不执行 Git 操作、不修改依赖清单或锁文件, 也不修改系统执行策略. 取消引导不会自动启动, 已确认保存的配置和已安装依赖保留

## 菜单与配置

再次运行进入主菜单: **1 初始化/重新配置、2 前台启动、3 PM2 管理**, 其他项用于配置、登录、扩展和检查. 初始化向导可重复运行, 已有配置可回车保留. 启动时检查依赖和构建, 未变化则跳过重复安装和编译

所有确认提示统一默认 Y, 回车继续, 输入 `n` 取消, 包括环境安装、初始化、扩展安装、话题权限变更和配置保存. 仅浏览菜单不会自动执行这些操作

操作完成、取消、报错或中断后重新显示所属菜单, 不新增「再次执行」页. 主菜单操作后仍显示主菜单; PM2 和会话窗口设置操作后仍显示各自子菜单, 选择 `0` 才返回

### 本机配置

- Token、白名单和工作目录可回车保留; 首次必须填写数字用户 ID, 多个用英文逗号分隔
- 最后保存确认默认 Y, 回车保存, 输入 `n` 取消
- 首次配置默认工作目录为仓库下的 `.tg`, 自动创建且被 Git 忽略; 工作目录不是沙箱
- 可选模型填写 `provider/model-id`, 留空保留, 输入 `-` 清除覆盖
- 其他已有配置字段和注释保留, 检测到并发修改时拒绝覆盖

Pi 认证、设置和会话使用 `~/.pi/agent`, 或显式配置的 `PI_CODING_AGENT_DIR`. 菜单打开 Pi 后执行 `/login`, 完成后退出返回菜单

API Key 请按 Pi 支持的方式保存, 或配置在仓库外的 `config.env`. **PM2 会过滤常见密钥环境变量, 后台运行不要依赖终端临时导出的 API Key**. 模型可通过 Pi 或 Telegram `/model` 选择

### 会话窗口

菜单支持只读检查状态、开启会话窗口、管理话题权限或仅关闭本地窗口功能. 每次选择后, 执行内容前后均显示分隔线; 完成、取消或报错后留在当前设置页, 选择 `0` 才返回首页

开启时会明确确认: 启用 Telegram 云端话题模式、同时禁止用户手动新建和删除话题, 并保存 `TELEPI_HISTORY_TOPICS=1`. 单独管理权限要求本地和云端话题模式均已开启. 关闭本地窗口功能不会删除话题或关闭云端布局

变更前请停止其他使用同一 Token 的实例. 云端设置可能即时生效, 本地开关需重启机器人加载

使用要点:

- `/sessions` 打开列表, 选择会话后创建或复用绑定窗口, 在窗口内继续任务
- 固定窗口不能通过 `/new`、`/switch` 或工作目录操作任意改变绑定
- 提示 `无法关联到会话, 请重新打开窗口` 时, 通过 `/sessions` 重选; 原消息不会自动重放, 附件也不会自动下载或转写
- 已有窗口默认不追加历史; `/history`、刷新历史或 `/sessions --repair` 可主动刷新
- 看不到窗口时可点「没看到窗口? 强行打开会话」补发历史; 仅确认旧话题不存在时才重建
- Telegram 不能强制客户端切页, 请从话题列表进入窗口

### 命令与扩展

完整参数和确认规则见 [Pi 命令说明](pi-commands.md). `/commands` 查看当前 SDK 和会话资源支持的命令, 不代表所有终端功能都能远程执行

- `/resume` 与 `/sessions` 共用选择器; `/new` 在当前目录新建, `/new --workspace` 选择目录
- `/retry` 会重新提交上一条任务, 不是断点恢复, 可能重复操作并产生费用
- `/compact` 可能请求模型摘要; `/reload` 可能安装缺失依赖, 均需注意相应确认
- `/sync` 经确认重新读取当前会话文件, 不改变窗口绑定; 使用前先退出其他正在写同一文件的 Pi 实例
- 登录、项目授权和敏感分享引导本机处理, 不在聊天中收 Token

扩展菜单可经确认安装 Figma 和 Chrome 扩展, 可能执行安装脚本并修改共享 Pi 配置. 安装后会显示以下授权步骤. 在需要使用的 Pi 或 Telegram 会话执行 `/reload` 即可加载, 无需重启整个 TelePi; 其他已打开的会话需分别执行 `/reload`

#### Figma 授权

1. 在 Figma 的 Settings > Security > Personal access tokens 创建 Token, 仅授予文件内容读取权限, 并确保账号有权访问目标文件
2. 通过主菜单 **5 Pi 登录** 打开本机 Pi, 已打开时先执行 `/reload`
3. 执行 `/figma-auth`, 按本机安全输入提示保存 Token, 不要发到 Telegram 或普通聊天中

当前扩展默认将 Token 保存在 `~/.pi/agent/auth.json` 的 `figma.token`, 同一系统用户下的 Pi 和 TelePi 会话共享, 已配置时无需逐会话授权. 这不是所有系统用户或电脑之间的共享. 当前扩展并不自动跟随 `PI_CODING_AGENT_DIR`; `FIGMA_TOKEN` 环境变量可覆盖文件配置, 仅对继承该变量的进程生效

#### Chrome 连接与授权

1. 在本机 Pi 执行 `/chrome onboard`, 复制提示中的浏览器配套扩展目录
2. Chrome 打开 `chrome://extensions`, 开启「开发者模式」, 点「加载已解压的扩展」并选择该目录
3. 回到 Pi 执行 `/chrome authorize`, 确认授权当前会话访问浏览器; 默认有效期 15 分钟
4. 执行 `/chrome doctor` 检查连接和权限, 用完可执行 `/chrome revoke` 撤销

Chrome 授权按会话生效, 本机 Pi 授权不等于所有 Telegram 会话自动获得权限. 浏览器中已有登录状态可能被工具读取或操作, 只授权可信任务; 安装成功或命令已注册不等于目标会话已连接并授权

## 前台与 PM2 后台

前台运行需保持窗口打开, `Ctrl+C` 停止后返回菜单

日常后台管理直接双击根目录 **`telepi-pm2.bat`**, 不必进入主菜单. 主菜单和 PM2 菜单的选项统一使用青色. 执行内容前后以 60 个 `-` 分隔, 取消、报错或中断也会显示结束分隔线. 重定向输出、不支持颜色的终端或设置 `NO_COLOR` 时使用纯文本

菜单选项:

| 选项 | 操作 |
| --- | --- |
| 1 | 启动/重启, 回车默认选择; 未运行则启动, 运行中直接执行 PM2 重启 |
| 2 | 停止服务, 同时退出当前数据目录的 TelePi 和 PM2 管理进程 |
| 3 | 编译TelePi并启动/重启, 选择后直接执行; 停止后按需安装锁定依赖并构建当前源码, 不拉取更新 |
| 4 / 5 | 日志 / 状态 |
| 6 | 修复依赖/构建, 已停止时直接执行; 运行中才确认并停止服务, 构建后不自动启动 |

选项 1 启动/重启和选项 3 只显示提示, 不二次确认; 停止服务及运行中执行依赖修复的确认默认 Y, 输入 `n` 取消. 启动时只用 `node_modules` 是否存在判断是否安装过依赖, 不逐项核验依赖或版本; 不存在时提示后自动安装并构建, 缺少构建入口时自动构建. 重启直接调用 PM2, 不检查 SDK、配置或构建产物, 不安装、不编译

PM2 随锁文件安装, 无需全局安装. 首次配置 Token 和 Pi 登录仍通过 `telepi.bat` 初始化

**请使用统一入口或下述专用 PM2 环境窗口管理, 不要在普通终端直接运行裸 `pm2` 命令代替**. Windows 仅设置 `PM2_HOME` 不能隔离通信管道, 本入口使用独立状态目录和通信端点. PM2 管理进程负责监控和重启机器人, 不是 Windows 系统服务. 暂停运行或移动源码前请选择「停止服务」

- `online` 只代表进程存在; 请在 Telegram 发送 `/help` 和普通任务验证实际收发
- 查看日志时 `Ctrl+C` 仅退出日志, 不停止机器人
- 「停止服务」后再选「启动/重启」恢复, 不影响其他数据目录的 PM2 或 Windows 系统服务
- 重启会中断任务并丢失等待队列; 普通重启使用当前 `dist`, 源码更新后请选择 **3 编译TelePi并启动/重启**, 构建失败保持停止
- 日志可能含隐私且不自动轮转, 请定期在停止后归档或清理
- **后台不等于开机自启**, 不自动创建服务、计划任务或保存 PM2 恢复快照

前台和后台共用数据目录中的实例锁, 无法确认进程状态时拒绝启动. 不要盲目删除锁或结束陌生进程. 锁不能跨数据目录或电脑防止同 Token 重复运行

### 自定义 PM2 命令行

双击 **`telepi-pm2-env.bat`**, 打开配置好本地 PM2、`PM2_HOME` 和隔离通信端点的 CMD 窗口, 可直接运行任意命令:

```bat
pm2 ls
pm2 describe telepi
pm2 logs telepi
pm2 restart telepi
```

入口仅准备环境, 不启动或停止服务、不安装依赖、不编译, 也不加载 `config.env` 中的 Token. 缺少本地 PM2 命令或隔离校验失败时拒绝打开窗口, 不退回全局 PM2. 命令中的修改操作会直接生效, 不经过菜单确认或构建保护, 请留意运行任务

窗口提示符带 `[TelePi PM2]`, 输入 `exit` 退出. 不要手动改写 `PM2_HOME`、`NODE_OPTIONS` 或切换 PM2 版本. 自定义数据目录可使用:

```powershell
python -B -X utf8 scripts/windows/launcher.py pm2-shell --data-dir "D:\TelePiData"
```

## Telegram 远程重启

白名单用户可发送 `/restart`, 点击「确认重启」后重启 TelePi, 不调用模型, 模型服务不可用时也可操作. 机器人本身必须仍能接收 Telegram 更新; 完全掉线时无法通过聊天自救

- 仅本项目 PM2 托管实例支持, 前台运行不会收到命令就退出
- 中断所有会话的运行任务并丢失内存等待队列, Pi 历史和已保存文件保留
- 重启确认仅限发起用户在原聊天/话题操作, 一分钟过期
- 确认后将回执目标保存在仓库外数据目录中的 `.tg/restart-request.json`, 退出当前进程, PM2 自动拉起, 不停止 PM2 管理进程
- 新进程启动轮询后向发起命令的同一聊天/话题发送「TelePi 重启成功」, 不代表模型服务已恢复
- 启动失败不报成功; 回执十分钟过期, 无权用户或其他机器人的回执不发送, 发送失败不跨话题回退

已有实例首次启用此功能, 请在本机选 **3 编译TelePi并启动/重启**, 以加载命令并更新 PM2 托管标记; 仅 `/reload` 不会更新机器人自身代码. 后续 `/restart` 只重启, 不安装依赖、不编译或拉取更新

## 思考内容显示

- `/showthinking` 查看当前状态, 下方按状态显示切换按钮: 开启时显示 `关闭思考显示`, 关闭时显示 `开启思考显示`; 点击后保存设置并更新原消息, 不调用模型
- 也可用 `/showthinking true` 开启, `/showthinking false` 关闭, 默认 `true`
- 开关按 Telegram 聊天保存, 同一聊天的所有话题共用, 重启后保留; 运行中的任务沿用开始时的设置
- 开启时先发送 `💭 思考中…` 占位, 再发送正文, 后续分别编辑同一条思考消息和正文消息, 交错事件不拆散正文
- 仅展示模型接口实际返回的思考文本, 不生成或补写思考; 没有思考时任务结束后删除占位
- 思考实时预览限制为前 3400 个文字单位, 超长时显示省略提示, 完整内容可在开启状态下用 `/history` 分页查看
- `/history` 和会话窗口历史预览按打开时的开关生成快照; 改变开关后旧分页按钮失效, 请重新 `/history`, 已发出的历史消息不会自动删除
- `/thinking` 仍只调整模型思考级别; `edit README.md`、`$ python ...` 是工具执行信息, 不属于思考内容
- 设置文件读取异常时不展示思考; 思考内容可能含敏感信息, 请仅在可信聊天开启

按钮交互验证: `npm run build` 通过, `npm test -- --maxWorkers=2` 834 项通过、3 项跳过, Windows unittest 114 项通过. 未进行 Telegram 手机端验证, 未重启运行中的机器人

思考流式首轮验证: `npm run build` 通过, `npm test` 833 项通过、3 项跳过, Windows unittest 114 项通过. 覆盖率首轮触发已有 prompt-inbox 的 25ms 等待断言失败, 使用 `npm run test:coverage -- --maxWorkers=2` 重跑通过, 行覆盖率 88.61%. 未进行 Telegram 手机端或真实模型接口验证, 未重启运行中的机器人

## 完成通知

Telegram `/notifications` 控制全局默认和会话级通知. 正常完成且最终正文送达后, TelePi 向主聊天发送提醒; 中断、模型错误或正文未送达时不报完成

桌面通知由可选扩展 `@xiaohaih/pi-notify` 提供, 与 Telegram 通知独立, 不由 `pi-ask-user` 提供. 在 TelePi 使用的同一用户和 Pi 配置环境安装后重启 TelePi, Pi 终端可用 `/reload` 加载并通过 `/notify-demo` 检查横幅

桌面通知显示在运行 TelePi 的电脑, 不等待 Telegram 正文送达, 关闭 `/notifications` 也不会关闭它. 不需要时禁用或移除该扩展

Windows 需已登录的交互桌面, Linux 需 `notify-send` 和桌面会话, macOS 使用 `osascript`. 系统权限、勿扰、锁屏、SSH 或服务环境可能影响显示. 通知摘要可能出现在锁屏, 且不支持点击打开会话

## 数据目录

默认运行数据位于 `%USERPROFILE%\.config\telepi`, 与工作目录 `.tg` 不同:

| 内容 | 用途 |
| --- | --- |
| `config.env` | Token、白名单、工作目录及可选配置 |
| `session-windows-<botId>.json` | 会话窗口绑定和预览记录 |
| `private-history-topics-<botId>.json` | 已有历史窗口绑定, 不要随意删除 |
| `task-notifications.json` | 通知偏好 |
| `show-thinking.json` | 按聊天保存的思考显示偏好 |
| `ecosystem.config.cjs`、`pm2-state/` | PM2 启动配置与状态 |
| `logs/`、实例锁 | 日志与防重复启动状态 |
| `.tg/restart-request.json` | 远程重启回执目标, 与仓库下的 `.tg` 工作目录不同 |

附件保存在 `~/.config/telepi/attachments`, 不随自定义数据目录改变. Pi 的认证和真正的会话历史仍在 Pi agent 目录, 不要放进仓库或发布包

自定义数据目录必须在仓库外, 后续每次使用相同参数:

```powershell
python -B -X utf8 scripts/windows/launcher.py menu --data-dir "D:\TelePiData"
```

通常通过 `/sessions` 继续会话即可. 如需指定一个初始会话, 在 `config.env` 设置 `PI_SESSION_PATH="D:/UserData/Pi/sessions/session.jsonl"`. 此路径仅消费一次, 不为所有窗口指定同一会话, 不重发请求或恢复中断任务

## 更新源码

1. 等任务结束, 排空或明确清空等待队列, 停止机器人
2. 自行 `git pull` 或下载新版源码, 保留并处理自己的修改
3. 通过入口安装依赖并构建, 使用原仓库外数据目录检查后启动

构建不会热加载到运行中的机器人, 需手动重启. `npm ci` 会重建 `node_modules`, 构建会重建 `dist`, 不要在生成目录维护修改. 机器人运行时拒绝更新依赖或重建

## CLI 与排查

```powershell
python -B -X utf8 scripts/windows/launcher.py --help
python -B -X utf8 scripts/windows/launcher.py check
python -B -X utf8 scripts/windows/launcher.py build
python -B -X utf8 scripts/windows/launcher.py pm2-status
```

已有 `node_modules` 但调用 PM2 失败时, 可选择 `telepi-pm2.bat` 的 **6 修复依赖/构建**. 普通启动不会检查或修复已存在目录中的依赖. 选项 6 先判断状态, 已停止时不二次确认, 运行中确认后停止当前数据目录的服务再构建. 如果本地 PM2 不可用且机器人仍在运行, 请先用原启动目录的管理入口停止, 不要删除锁或改用全局 PM2; 修复不会强行覆盖运行中的依赖

本地检查会加载已配置的扩展代码, 但不调用模型、不轮询 Telegram, 也不验证浏览器授权. 认证文件存在、编译成功或进程在线均不代表真实请求可用

经明确授权后, 可补发本机文件:

```powershell
$hash = (Get-FileHash -Algorithm SHA256 'D:\Builds\app.apk').Hash.ToLower()
node dist/send-file.js "$env:USERPROFILE\.config\telepi\config.env" '你的白名单数字ID' 'D:\Builds\app.apk' $hash
```

仅支持白名单私聊, 检查文件类型及哈希, 不在本地按大小拒绝上传, 不自动重试. 只有服务端明确拒绝文件大小时才提示上限: 官方云端 50 MB, 显式指定本地模式的发送器为 2000 MB (约 2 GB). 服务根地址通过配置文件中的 `TELEGRAM_API_ROOT` 统一指定, 默认 `https://api.telegram.org` (唯一默认值定义在 `src/telegram-defaults.json`, TypeScript 和 Python 共用, 编译时自动复制到 `dist`), 例如 `http://127.0.0.1:8081` 或带反向代理前缀的 `https://bot.example/proxy`. 不包含 `/bot<TOKEN>`, 不允许地址内凭据、查询参数或片段; 该地址会收到机器人 Token, 仅使用可信服务. 主机器人、独立附件发送、运维补发、图片/语音/附件 HTTP 下载和 Windows 会话设置检查均使用此配置, 修改后重启生效. Windows 向导不新增问题, 请手动修改仓库外的 `config.env`, 未知字段会保留. 此配置只切换地址, 不开启或识别服务端 `--local`, 当前入口仍按云端模式提示上传上限. 本次尚未支持本地模式 `getFile` 返回的绝对路径, 不会读取 API Server 的本地文件, 不应视为完整本地模式支持. 文件快照仍占用内存, 实际可发送大小也受本机资源和网络超时影响. API 成功不代表用户已下载或安装

## 安全与限制

- 白名单用户可操作本机工具, 工作目录不是沙箱; 配置权限不能防止同一用户运行的恶意程序读取凭据
- 第三方依赖和扩展有执行风险, 锁定版本和 `--ignore-scripts` 不等于安全保证; 可用 `npm audit --omit=dev` 检查依赖, 不盲目强制修复
- 等待队列在内存中且不设条数上限, 重启会丢失等待任务, 已保存文件和 Pi 历史保留
- 接收附件仍受 Telegram Bot API 下载限制, 不自动解压、安装或执行
- 语音需要另行配置模型、ffmpeg 或转写认证, 可选依赖安装成功不代表可用
- 模拟测试、本地检查和构建不能替代 Telegram 手机端、真实模型请求或桌面通知验证
