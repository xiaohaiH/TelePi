"""直接运行已检出的 TelePi 源码, 不下载源码、不执行 Git 操作、不应用源码补丁"""

import argparse
import csv
import getpass
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import warnings


REPO = Path(__file__).resolve().parents[2]
DEFAULT_DATA = Path.home() / ".config" / "telepi"
APP = "telepi"
PM2_VERSION = "7.1.2"
ENV_KEYS = ("TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_IDS", "TELEPI_WORKSPACE", "PI_MODEL", "PI_SESSION_PATH", "TELEPI_COMPAT_SDK_ENTRY", "TELEPI_HISTORY_TOPICS")
ACTIONS = ("menu", "configure", "build", "check", "login", "extensions", "start", "topics-check", "topics-enable", "topics-managed", "pm2-start", "pm2-restart", "pm2-stop", "pm2-status", "pm2-logs", "pm2-kill")


def run(arguments, **kwargs):
    """不调用 shell, 用户输入只作为配置数据处理"""
    return subprocess.run([str(item) for item in arguments], check=True, **kwargs)


def confirm(text):
    return input(f"{text} [y/N]: ").strip().lower() == "y"


def node_runtime():
    node = shutil.which("node")
    if not node:
        raise RuntimeError("缺少 Node.js, 请通过 telepi.bat 检查并安装环境")
    version = run([node, "--version"], capture_output=True, text=True).stdout.strip()
    match = re.fullmatch(r"v(\d+)\.(\d+)\.(\d+)", version)
    if not match or tuple(map(int, match.groups())) < (22, 19, 0):
        raise RuntimeError("Node.js 需要 >=22.19.0, 推荐 24 LTS")
    return Path(node)


def npm_cli(node):
    """通过 Node 调用 npm 的 JavaScript 入口, 不运行 .cmd shell 包装器"""
    candidates = [node.parent / "node_modules/npm/bin/npm-cli.js"]
    for command in ("npm", "npm.cmd"):
        shim = shutil.which(command)
        if not shim:
            continue
        shim = Path(shim)
        candidates.append(shim.parent / "node_modules/npm/bin/npm-cli.js")
        for file in (shim, shim.with_suffix("")):
            if file.is_file():
                match = re.search(r"^# cmd-shim-target=(.+)$", file.read_text(encoding="utf-8", errors="replace"), re.MULTILINE)
                if match:
                    candidates.append(Path(match.group(1).strip()))
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()
    raise RuntimeError("找不到 npm-cli.js, 请使用包含 npm 的官方 Node.js 安装包")


def data_directory(value):
    """凭据和运行状态必须放在仓库外, 避免随 Git 或 ZIP 公开"""
    root = Path(value).expanduser().resolve()
    if root.is_relative_to(REPO.resolve()) or any(char in str(root) for char in "\r\n"):
        raise ValueError("运行数据目录必须在源码仓库外, 路径不能包含换行")
    return root


def protect_directory(data):
    data.mkdir(parents=True, exist_ok=True)
    result = run(["whoami", "/user", "/fo", "csv", "/nh"], capture_output=True)
    try:
        sid = next(csv.reader([result.stdout.decode("ascii", errors="replace").strip()]))[1]
    except (StopIteration, IndexError, csv.Error):
        raise RuntimeError("无法解析 Windows 用户身份, 未保存凭据") from None
    if not re.fullmatch(r"S-1-[0-9-]+", sid):
        raise RuntimeError("无法确认 Windows 用户身份, 未保存凭据")
    run(["icacls", data, "/inheritance:r", "/grant:r", f"*{sid}:(OI)(CI)F", "*S-1-5-18:(OI)(CI)F"], capture_output=True)


def validate_token(value):
    if not re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+", value):
        raise ValueError("Bot Token 格式无效")
    return value


def validate_ids(value):
    values = [item.strip() for item in value.split(",")]
    if not values or any(not re.fullmatch(r"[1-9][0-9]*", item) for item in values):
        raise ValueError("请输入正整数用户 ID, 多个用英文逗号分隔")
    if any(int(item) > 9007199254740991 for item in values):
        raise ValueError("用户 ID 超出安全整数范围")
    return ",".join(dict.fromkeys(values))


def validate_workspace(value):
    value = value.strip().strip('"')
    if not value:
        raise ValueError("工作目录不能为空")
    directory = Path(value).expanduser().resolve(strict=True)
    if not directory.is_dir() or any(char in directory.as_posix() for char in '\r\n"'):
        raise ValueError("工作目录无效或包含不支持的字符")
    return directory


def read_config(data):
    file = data / "config.env"
    if file.is_symlink():
        raise ValueError("配置文件不能是链接")
    values = {}
    if file.exists():
        for line in file.read_text(encoding="utf-8-sig").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
                value = value[1:-1]
            values.setdefault(key.strip(), value)
    return values


def config_bytes(data):
    file = data / "config.env"
    if file.is_symlink():
        raise ValueError("配置文件不能是链接")
    return file.read_bytes() if file.exists() else None


def save_config(data, updates, before):
    """保留其他设置, 拒绝并发覆盖, 临时文件继承受限目录权限"""
    protect_directory(data)
    if config_bytes(data) != before:
        raise RuntimeError("配置已被其他操作修改, 本次未覆盖")
    lines = (before or b"").decode("utf-8-sig").splitlines()
    kept = [line for line in lines if line.split("=", 1)[0].strip() not in updates]
    for key, value in updates.items():
        if value is not None:
            if "\n" in value or "\r" in value:
                raise ValueError("配置值不能包含换行")
            kept.append(f"{key}={value}")
    descriptor, temporary = tempfile.mkstemp(prefix="config-", suffix=".tmp", dir=data)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as output:
            output.write("\n".join(kept) + "\n")
        if config_bytes(data) != before:
            raise RuntimeError("配置发生并发变化, 本次未覆盖")
        os.replace(temporary, data / "config.env")
    finally:
        Path(temporary).unlink(missing_ok=True)


def configure(data):
    if not sys.stdin.isatty():
        raise RuntimeError("凭据必须在本机交互终端输入, 不接受管道输入")
    before = config_bytes(data)
    old = read_config(data)
    print("Bot Token 只在本窗口隐藏输入, 不要发送到聊天或截图中")
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        token = getpass.getpass("Bot Token (已有配置可回车保留): ").strip() or old.get("TELEGRAM_BOT_TOKEN", "")
    token = validate_token(token)
    ids = input("允许使用的 Telegram 数字用户 ID (多个用英文逗号分隔, 已有值可回车保留): ").strip()
    ids = validate_ids(ids or old.get("TELEGRAM_ALLOWED_USER_IDS", ""))
    default_workspace = old.get("TELEPI_WORKSPACE", str(REPO / ".tg"))
    requested_workspace = input(f"工作目录 [回车保留 {default_workspace}]: ") or default_workspace
    if Path(requested_workspace) == REPO / ".tg":
        (REPO / ".tg").mkdir(parents=True, exist_ok=True)
    workspace = validate_workspace(requested_workspace)
    model = input("可选模型 provider/id (回车保留, 输入 - 清除覆盖): ").strip()
    if model and model != "-" and ("/" not in model or any(char.isspace() or char in "\"'\\" for char in model)):
        raise ValueError("模型须为不含空白、引号或反斜线的 provider/id")
    print("白名单用户可操作本机编码工具, 工作目录不是文件系统沙箱")
    if not confirm("保存本机配置?"):
        print("已取消, 未保存 Token")
        return False
    updates = {"TELEGRAM_BOT_TOKEN": token, "TELEGRAM_ALLOWED_USER_IDS": ids,
               "TELEPI_WORKSPACE": f'"{workspace.as_posix()}"'}
    if "TOOL_VERBOSITY" not in old:
        updates["TOOL_VERBOSITY"] = "summary"
    if model:
        updates["PI_MODEL"] = None if model == "-" else model
    save_config(data, updates, before)
    print("本机配置已保存, 没有修改源码")
    return True


def child_env(data, pm2=False):
    env = os.environ.copy()
    for key in ENV_KEYS:
        env.pop(key, None)
    if pm2:
        for key in tuple(env):
            if key.startswith(("PM2_", "pm_")) or key in ("OVER_HOME", "NODE_OPTIONS", "NODE_APP_INSTANCE") or re.search(r"TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL", key, re.I):
                env.pop(key)
        env["PM2_HOME"] = str(data.resolve() / "pm2-state")
        env["PM2_DISABLE_VERSION_CHECK"] = "true"
        env["PM2_NO_INTERACTION"] = "true"
        env["NODE_OPTIONS"] = "--require " + json.dumps((REPO / "scripts/windows/pm2-isolation.cjs").as_posix(), ensure_ascii=False)
    env["TELEPI_DATA_DIR"] = str(data)
    env["TELEPI_CONFIG"] = str(data / "config.env")
    return env


def running(data, node):
    result = subprocess.run([str(node), str(REPO / "scripts/windows/runtime.mjs"), "--lock-status"],
                            env=child_env(data), capture_output=True)
    if result.returncode not in (0, 3):
        raise RuntimeError("无法确认进程锁状态, 请先检查运行数据目录")
    return result.returncode == 3


def require_stopped(data, node):
    if running(data, node):
        raise RuntimeError("此数据目录的机器人仍在运行, 请在任务结束后先停止再更新依赖或构建")


def file_hash(files):
    result = hashlib.sha256()
    for file in sorted(files, key=lambda file: file.relative_to(REPO).as_posix()):
        result.update(file.relative_to(REPO).as_posix().encode())
        result.update(b"\0")
        result.update(file.read_bytes())
    return result.hexdigest()


def build_outputs():
    """记录所有编译产物, 缺失、篡改或增加文件都应重新构建"""
    output = REPO / "dist"
    if output.is_symlink() or not (output / "index.js").is_file():
        return None
    try:
        files = {}
        for file in output.rglob("*"):
            if file.is_symlink():
                return None
            if file.is_file():
                files[file.relative_to(output).as_posix()] = hashlib.sha256(file.read_bytes()).hexdigest()
        return files
    except OSError:
        return None


def prepare(data, node):
    """使用锁文件安装本目录依赖, 只在输入变化时编译, 不拉取或改写源码"""
    lock = REPO / "package-lock.json"
    if not lock.is_file():
        raise RuntimeError("缺少 package-lock.json, 请使用完整的仓库或 GitHub ZIP")
    protect_directory(data)
    node_version = run([node, "--version"], capture_output=True, text=True).stdout.strip()
    deps_hash = file_hash([REPO / "package.json", lock]) + ":" + node_version + ":" + sys.platform
    stamp_file = REPO / "node_modules/.telepi-windows-state.json"
    try:
        stamp = json.loads(stamp_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        stamp = {}
    compiler = REPO / "node_modules/typescript/bin/tsc"
    if stamp.get("dependencies") != deps_hash or not compiler.is_file():
        require_stopped(data, node)
        print("按 package-lock.json 安装依赖, 不执行依赖安装脚本")
        run([node, npm_cli(node), "ci", "--ignore-scripts", "--no-fund"], cwd=REPO)
        stamp = {"dependencies": deps_hash}
    source_hash = file_hash([*list((REPO / "src").rglob("*.ts")), REPO / "tsconfig.json", REPO / "package.json", lock])
    outputs = build_outputs()
    if stamp.get("source") != source_hash or outputs is None or stamp.get("outputs") != outputs:
        require_stopped(data, node)
        print("编译本目录中的完整源码, 不应用任何补丁")
        run([node, compiler, "--noEmit"], cwd=REPO)
        run([node, REPO / "scripts/clean.mjs", "--build-only"], cwd=REPO)
        run([node, compiler], cwd=REPO)
        outputs = build_outputs()
        if outputs is None:
            raise RuntimeError("编译未生成有效入口或产物包含链接, 未记录构建成功")
        stamp["source"] = source_hash
        stamp["outputs"] = outputs
    stamp_file.write_text(json.dumps(stamp), encoding="utf-8")
    print("依赖和构建检查完成")


def validate_start(data, background=False):
    values = read_config(data)
    validate_token(values.get("TELEGRAM_BOT_TOKEN", ""))
    validate_ids(values.get("TELEGRAM_ALLOWED_USER_IDS", ""))
    validate_workspace(values.get("TELEPI_WORKSPACE", ""))
    agent = Path(os.environ.get("PI_CODING_AGENT_DIR", str(Path.home() / ".pi/agent"))).expanduser()
    configured_key = any(key.endswith("_API_KEY") and value.strip() for key, value in values.items())
    inherited_key = not background and any(key.endswith("_API_KEY") and value.strip() for key, value in os.environ.items())
    if not (agent / "auth.json").is_file() and not configured_key and not inherited_key:
        raise RuntimeError("缺少 Pi 认证, 请先从菜单完成 Pi 登录或按文档配置 API Key")


def login(data, node):
    prepare(data, node)
    print("进入随附 Pi, 请执行 /login 完成认证. 退出后可返回菜单")
    run([node, REPO / "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"], cwd=Path.home(), env=child_env(data))


def install_extensions(data, node):
    prepare(data, node)
    print("将为当前用户安装 Figma 和 Chrome 扩展, 扩展可执行本机代码并修改共享 Pi 扩展声明")
    if not confirm("安装扩展? 浏览器和 Figma 授权仍需单独完成"):
        return
    cli = REPO / "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"
    for package in ("npm:pi-mono-figma@0.2.2", "npm:pi-chrome@0.15.57"):
        run([node, cli, "install", package], cwd=Path.home(), env=child_env(data))
    print("扩展已安装, 此操作不代表已授权或已在运行进程中加载")


def telegram_call(token, method, arguments):
    """只调用固定 Telegram 配置 API, 不重试不确定的变更, 错误不能暴露 URL/令牌"""
    if method not in ("getMe", "setMySettings"):
        raise ValueError("不支持的配置 API")
    request = urllib.request.Request("https://api.telegram.org/bot" + token + "/" + method,
        data=json.dumps(arguments).encode("utf-8"), headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=25) as response:
            body = response.read(1024 * 1024 + 1)
        if len(body) > 1024 * 1024:
            raise ValueError("响应过大")
        result = json.loads(body)
        if result.get("ok") is not True:
            raise ValueError("配置接口未确认成功")
        return result["result"]
    except Exception:
        raise RuntimeError("Telegram 配置请求未确认成功, 云端状态可能已变化, 请只读检查后再操作, 不要盲目重试") from None


def topics(data, node, action):
    before = config_bytes(data)
    values = read_config(data)
    if config_bytes(data) != before:
        raise RuntimeError("配置发生并发变化, 未请求 Telegram")
    token = validate_token(values.get("TELEGRAM_BOT_TOKEN", ""))
    if action == "topics-check":
        me = telegram_call(token, "getMe", {})
        print("云端会话模式: " + str(me.get("has_topics_enabled") is True))
        print("允许用户手动新建/删除话题: " + str(me.get("allows_users_to_create_topics")))
        print("本地会话窗口配置: " + str(values.get("TELEPI_HISTORY_TOPICS") == "1"))
        return
    if action not in ("topics-enable", "topics-managed"):
        raise ValueError("不支持的会话设置操作")
    managed_only = action == "topics-managed"
    if managed_only and values.get("TELEPI_HISTORY_TOPICS") != "1":
        raise RuntimeError("本地会话窗口尚未开启, 请先选择开启会话窗口, 未修改云端设置")
    require_stopped(data, node)
    print("不安装功能、不改源码、不删除已有会话或话题, 不修改侧边栏设置")
    if managed_only:
        prompt = "已停止其他电脑/旧版本实例, 并同意仅关闭用户手动新建和删除话题, 改由机器人统一管理? 不开启云端模式或改本地配置"
    else:
        prompt = "已停止其他电脑/旧版本实例, 并同意开启会话窗口、同时关闭用户手动新建和删除话题, 改由机器人统一管理?"
    if not confirm(prompt):
        return
    if config_bytes(data) != before:
        raise RuntimeError("配置发生并发变化, 未请求 Telegram")
    me = telegram_call(token, "getMe", {})
    if not isinstance(me, dict):
        raise RuntimeError("云端机器人信息无效, 未修改设置")
    if managed_only and me.get("has_topics_enabled") is not True:
        raise RuntimeError("云端话题模式尚未开启, 请先选择开启会话窗口, 未修改云端设置")
    changes = {}
    if not managed_only and me.get("has_topics_enabled") is not True:
        changes["has_topics_enabled"] = True
    if me.get("allows_users_to_create_topics") is not False:
        changes["allows_users_to_create_topics"] = False
    if changes:
        if telegram_call(token, "setMySettings", changes) is not True:
            raise RuntimeError("云端未确认设置成功, 未修改本地配置, 请只读检查后再操作")
        checked = telegram_call(token, "getMe", {})
        if not isinstance(checked, dict) or checked.get("has_topics_enabled") is not True or checked.get("allows_users_to_create_topics") is not False:
            raise RuntimeError("云端回读与目标不符, 未修改本地配置, 请人工检查")
        if any(field in me and checked.get(field) != me[field] for field in ("id", "has_topic_sidebar")):
            raise RuntimeError("云端机器人身份或侧边栏设置发生变化, 未修改本地配置, 请人工检查")
    if managed_only:
        if config_bytes(data) != before:
            raise RuntimeError("配置在请求期间变化, 云端权限可能已修改, 未覆盖本地配置, 请人工检查")
        print("话题权限已确认, 未开启其他模式或改写本地配置. 权限修改可能即时影响客户端")
    else:
        save_config(data, {"TELEPI_HISTORY_TOPICS": "1"}, before)
        print("会话窗口和机器人统一管理已确认. 本地开关需重启生效, 云端修改可能即时影响客户端")


def pm2_cli():
    package = REPO / "node_modules/pm2/package.json"
    if not package.is_file() or json.loads(package.read_text(encoding="utf-8")).get("version") != PM2_VERSION:
        raise RuntimeError("缺少锁定版本的本地 PM2, 请先从菜单构建环境")
    return package.parent / "bin/pm2"


def run_pm2(data, node, arguments, **kwargs):
    if not (REPO / "scripts/windows/pm2-isolation.cjs").is_file():
        raise RuntimeError("缺少 PM2 通信隔离入口, 拒绝连接任何守护进程")
    cli = pm2_cli()
    env = child_env(data, pm2=True)
    # 预检在预加载阶段退出, 不启动守护进程, 确认客户端和实际守护入口都使用独立端点
    expected_channels = None
    for entry in (cli, cli.parent.parent / "lib/Daemon.js"):
        probe = run([node, entry, "--telepi-check-isolation"], cwd=REPO, env=env, capture_output=True, timeout=20)
        try:
            report = json.loads(probe.stdout)
            home = Path(report["home"]).resolve()
            channels = [report[key] for key in ("rpc", "pub", "interactor")]
            if not all(isinstance(channel, str) for channel in channels):
                raise ValueError("无效通信端点")
            if home != (data / "pm2-state").resolve() or len(set(channels)) != 3 or (expected_channels is not None and channels != expected_channels):
                raise ValueError("命名空间不一致")
            expected_channels = channels
            if sys.platform == "win32":
                if not all(channel.startswith(r"\\.\pipe\telepi-") for channel in channels):
                    raise ValueError("不是独立管道")
            elif channels != [str(home / name) for name in ("rpc.sock", "pub.sock", "interactor.sock")]:
                raise ValueError("不是独立套接字")
        except (ValueError, TypeError, KeyError):
            raise RuntimeError("PM2 通信隔离预检失败, 拒绝操作守护进程") from None
    return run([node, cli, *arguments], cwd=REPO, env=env, **kwargs)


def pm2_config(data, node):
    (data / "logs").mkdir(parents=True, exist_ok=True)
    value = {"apps": [{"name": APP, "script": str(REPO / "scripts/windows/runtime.mjs"), "cwd": str(data),
        "interpreter": str(node), "exec_mode": "fork", "instances": 1, "autorestart": True,
        "watch": False, "restart_delay": 5000, "min_uptime": "30s", "max_restarts": 5,
        "kill_timeout": 10000, "time": True, "merge_logs": True,
        "out_file": str(data / "logs/telepi.out.log"), "error_file": str(data / "logs/telepi.err.log"),
        "env": {"TELEPI_DATA_DIR": str(data), "TELEPI_CONFIG": str(data / "config.env")}}]}
    file = data / "ecosystem.config.cjs"
    file.write_text("// 自动生成的本机运行配置, 不包含 Token\nmodule.exports = " + json.dumps(value, indent=2) + ";\n", encoding="utf-8")
    return file


def start(data, node, background=False):
    require_stopped(data, node)
    prepare(data, node)
    validate_start(data, background=background)
    print("请勿与旧电脑或旧启动脚本同时使用同一 Bot Token")
    if background:
        if not confirm("确认已停止其他实例, 后台启动?"):
            return
        file = pm2_config(data, node)
        run_pm2(data, node, ["startOrRestart", file, "--only", APP, "--update-env"])
        print("后台启动请求已接受, 请检查状态、日志和 Telegram 实际回复, 不等于开机自启")
    else:
        print("正在前台启动, Ctrl+C 停止后返回菜单", flush=True)
        run([node, REPO / "scripts/windows/runtime.mjs"], cwd=REPO, env=child_env(data))


def manage_pm2(data, node, action):
    if action == "pm2-start":
        start(data, node, background=True)
    elif action == "pm2-restart":
        if not confirm("会中断任务并丢失等待队列, 确认已空闲并重启此安装的机器人?"):
            return
        run_pm2(data, node, ["stop", APP])
        prepare(data, node)
        validate_start(data, background=True)
        run_pm2(data, node, ["startOrRestart", pm2_config(data, node), "--only", APP, "--update-env"])
        print("重启请求已接受, 请核对本轮就绪日志")
    elif action == "pm2-status":
        run_pm2(data, node, ["list"])
    elif action == "pm2-logs":
        print("Ctrl+C 只退出日志查看, 不停止后台机器人")
        run_pm2(data, node, ["logs", APP, "--lines", "100"])
    elif action == "pm2-stop":
        if confirm("停止此数据目录的机器人? 未完成任务和等待队列会中断"):
            run_pm2(data, node, ["stop", APP])
    elif action == "pm2-kill":
        if confirm("停止此数据目录的机器人和专属 PM2 守护进程? 不影响其他 PM2_HOME"):
            run_pm2(data, node, ["kill"])


def check(data, node):
    prepare(data, node)
    values = read_config(data)
    workspace = validate_workspace(values.get("TELEPI_WORKSPACE", str(Path.home())))
    if values:
        validate_token(values.get("TELEGRAM_BOT_TOKEN", ""))
        validate_ids(values.get("TELEGRAM_ALLOWED_USER_IDS", ""))
    run([node, REPO / "scripts/windows/verify.mjs", workspace], cwd=REPO, env=child_env(data))


def choose_start(data, node):
    choice = input("启动方式: 1 前台, 2 PM2 后台, 0 暂不启动: ").strip()
    if choice in ("1", "2"):
        start(data, node, background=choice == "2")


def first_run(data, node):
    print("首次配置: 使用当前目录源码, 不下载、不拉取、不应用补丁, 不自动设置开机启动")
    if not confirm("继续安装锁定依赖并构建? 将运行本仓库中的第三方代码"):
        return False
    prepare(data, node)
    if not configure(data):
        return False
    if confirm("现在进入 Pi 完成 /login?"):
        login(data, node)
    if confirm("现在配置 Telegram 原生会话窗口模式?"):
        topics(data, node, "topics-enable")
    if confirm("现在安装 Figma/Chrome 扩展? 授权另行配置"):
        install_extensions(data, node)
    choose_start(data, node)
    return True


def menu(data, node):
    if not (data / "config.env").exists():
        try:
            if not first_run(data, node):
                return
        except KeyboardInterrupt:
            print("\n已退出首次操作, 不会继续自动启动")
            if not (data / "config.env").exists():
                return
        except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError, getpass.GetPassWarning) as error:
            print(f"首次配置未全部完成: {error}")
            if not (data / "config.env").exists():
                return
    actions = {"1": "start", "2": "pm2-start", "3": "configure", "4": "login", "5": "topic-menu",
               "6": "extensions", "7": "check", "8": "build", "9": "pm2-menu"}
    while True:
        print(f"\nTelePi 本地源码入口\n源码: {REPO}\n运行数据: {data}")
        print("1 前台启动   2 PM2 后台启动   3 本机配置   4 Pi 登录\n5 会话窗口设置   6 扩展安装   7 本地检查   8 依赖/构建   9 PM2 管理   0 退出")
        choice = input("请选择: ").strip()
        if choice == "0":
            return
        action = actions.get(choice)
        if action == "topic-menu":
            selected = input("1 只读检查云端, 2 开启会话窗口, 3 机器人管理话题权限, 4 关闭本地窗口功能, 0 返回: ").strip()
            if selected == "4":
                if confirm("仅关闭本地窗口功能? 不删除话题、不修改云端权限, 重启生效"):
                    save_config(data, {"TELEPI_HISTORY_TOPICS": "0"}, config_bytes(data))
                continue
            action = {"1": "topics-check", "2": "topics-enable", "3": "topics-managed"}.get(selected)
        elif action == "pm2-menu":
            selected = input("1 状态, 2 日志, 3 重启, 4 停止机器人, 5 停止专属守护进程, 0 返回: ").strip()
            action = {"1": "pm2-status", "2": "pm2-logs", "3": "pm2-restart", "4": "pm2-stop", "5": "pm2-kill"}.get(selected)
        if action:
            try:
                execute(action, data, node)
            except KeyboardInterrupt:
                print("\n已退出当前操作, 前台模式请检查进程是否停止, 后台日志退出不会停止机器人")
            except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError, getpass.GetPassWarning) as error:
                print(f"操作未完成: {error}")


def execute(action, data, node):
    if action == "menu":
        menu(data, node)
    elif action == "configure":
        configure(data)
    elif action == "build":
        prepare(data, node)
    elif action == "check":
        check(data, node)
    elif action == "login":
        login(data, node)
    elif action == "extensions":
        install_extensions(data, node)
    elif action == "start":
        start(data, node)
    elif action.startswith("topics-"):
        topics(data, node, action)
    elif action.startswith("pm2-"):
        manage_pm2(data, node, action)


def main(argv=None):
    parser = argparse.ArgumentParser(description="运行已下载的 TelePi 源码, 不下载源码或应用补丁")
    parser.add_argument("action", nargs="?", default="menu", choices=ACTIONS)
    parser.add_argument("--data-dir", type=Path, default=DEFAULT_DATA, help="仓库外的本机配置/运行数据目录")
    args = parser.parse_args(argv)
    if os.name != "nt":
        raise RuntimeError("此统一入口仅支持 Windows, Linux/macOS 请使用项目 CLI")
    data = data_directory(args.data_dir)
    execute(args.action, data, node_runtime())


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\n已取消")
        sys.exit(130)
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError, getpass.GetPassWarning) as error:
        print(f"错误: {error}", file=sys.stderr)
        sys.exit(1)
