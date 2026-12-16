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
import time
import uuid
import urllib.request
import urllib.parse
import warnings


REPO = Path(__file__).resolve().parents[2]
DEFAULT_TELEGRAM_API_ROOT = json.loads((REPO / "src/telegram-defaults.json").read_text(encoding="utf-8"))["apiRoot"]
DEFAULT_DATA = Path.home() / ".config" / "telepi"
APP = "telepi"
PM2_VERSION = "7.1.2"
ENV_KEYS = ("TELEGRAM_API_ROOT", "TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_IDS", "TELEPI_WORKSPACE", "PI_MODEL", "PI_SESSION_PATH", "TELEPI_COMPAT_SDK_ENTRY", "TELEPI_HISTORY_TOPICS", "TELEPI_PM2_MANAGED")
ACTIONS = ("menu", "setup", "pm2-menu", "pm2-shell", "pm2-update", "configure", "build", "check", "login", "extensions", "start", "topics-check", "topics-enable", "topics-managed", "pm2-start", "pm2-restart", "pm2-stop", "pm2-status", "health-probe", "pm2-logs", "pm2-kill")


ANSI_ENABLED = os.name != "nt"
COLORS = {"green": "92", "red": "91", "cyan": "96", "yellow": "93", "blue": "94", "gray": "90"}
SEPARATOR = "-" * 60


def configure_colors():
    """仅为当前交互终端启用 ANSI, 重定向和 NO_COLOR 环境保持纯文本"""
    global ANSI_ENABLED
    if not sys.stdout.isatty() or "NO_COLOR" in os.environ or os.name != "nt":
        return
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GetStdHandle.argtypes = [wintypes.DWORD]
    kernel.GetStdHandle.restype = wintypes.HANDLE
    kernel.GetConsoleMode.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel.SetConsoleMode.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    handle = kernel.GetStdHandle(-11 & 0xFFFFFFFF)
    mode = wintypes.DWORD()
    ANSI_ENABLED = bool(kernel.GetConsoleMode(handle, ctypes.byref(mode)) and kernel.SetConsoleMode(handle, mode.value | 4))


def colored(text, color):
    if ANSI_ENABLED and sys.stdout.isatty() and "NO_COLOR" not in os.environ:
        return f"\033[{COLORS[color]}m{text}\033[0m"
    return text


def show_options(options):
    for text in options:
        print(colored(text, "cyan"))


def run(arguments, **kwargs):
    """不调用 shell, 用户输入只作为配置数据处理"""
    return subprocess.run([str(item) for item in arguments], check=True, **kwargs)


def confirm(text, default=True):
    hint = "Y/n" if default else "y/N"
    answer = input(f"{text} [{hint}]: ").strip().lower()
    return default if not answer else answer == "y"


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
    if not confirm("保存本机配置?", default=True):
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
            # Windows 的环境键可能全为大写, 仍需清除父进程的 PM2 入口和工作目录
            upper = key.upper()
            if upper.startswith(("PM2_", "PM_")) or upper in ("OVER_HOME", "NODE_OPTIONS", "NODE_APP_INSTANCE") or re.search(r"TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL", key, re.I):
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
    if stamp.get("dependencies") != deps_hash or not compiler.is_file() or not pm2_available():
        require_stopped(data, node)
        print("按 package-lock.json 安装依赖, 不执行依赖安装脚本")
        run([node, npm_cli(node), "ci", "--ignore-scripts", "--no-fund"], cwd=REPO)
        stamp = {"dependencies": deps_hash}
    source_hash = file_hash([*list((REPO / "src").rglob("*.ts")), *list((REPO / "src").rglob("*.json")), REPO / "tsconfig.json", REPO / "package.json", lock])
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
    telegram_api_root(values.get("TELEGRAM_API_ROOT", ""))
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
    if not confirm("安装 Figma 和 Chrome 扩展? 安装后将显示本机授权步骤"):
        return
    cli = REPO / "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"
    for package in ("npm:pi-mono-figma@0.2.2", "npm:pi-chrome@0.15.57"):
        run([node, cli, "install", package], cwd=Path.home(), env=child_env(data))
    print("扩展已安装; 在需要使用的 Pi 或 Telegram 会话执行 /reload 加载, 无需重启整个 TelePi")
    print("本机授权步骤 (主菜单 5 可打开 Pi):")
    print("Figma: 已配置则无需重复授权. 否则在 Figma Settings > Security > Personal access tokens 创建只读文件 Token, 在本机 Pi 执行 /figma-auth 安全输入, 不要发到 Telegram")
    print("Figma Token 默认保存在 ~/.pi/agent/auth.json 的 figma.token, 同一系统用户共享; 当前扩展不会自动跟随 PI_CODING_AGENT_DIR")
    print("Chrome: 在本机 Pi 执行 /chrome onboard, 复制显示的配套扩展目录; Chrome 打开 chrome://extensions, 开启开发者模式, 选择加载已解压的扩展并选中该目录")
    print("然后执行 /chrome authorize 授权当前会话, /chrome doctor 检查连接; 完成后可用 /chrome revoke 撤销")
    print("Chrome 默认授权 15 分钟且按会话生效, 本机 Pi 的授权不等于所有 Telegram 会话已授权. 完整步骤见 docs/windows.md")


def telegram_api_root(value=""):
    """校验服务根地址, 不在错误中回显配置值"""
    root = value.strip() or DEFAULT_TELEGRAM_API_ROOT
    try:
        url = urllib.parse.urlsplit(root)
        if url.scheme not in ("http", "https") or not url.hostname or url.username or url.password or url.query or url.fragment:
            raise ValueError()
        url.port
        return root.rstrip("/")
    except ValueError:
        raise ValueError("TELEGRAM_API_ROOT 必须是无凭据、查询参数和片段的 HTTP(S) 服务根地址") from None


def telegram_call(token, method, arguments, api_root=""):
    """只调用固定 Telegram 配置 API, 不重试不确定的变更, 错误不能暴露 URL/令牌"""
    if method not in ("getMe", "setMySettings"):
        raise ValueError("不支持的配置 API")
    request = urllib.request.Request(telegram_api_root(api_root) + "/bot" + token + "/" + method,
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
    root = telegram_api_root(values.get("TELEGRAM_API_ROOT", ""))

    def call(method, arguments):
        if root == DEFAULT_TELEGRAM_API_ROOT:
            return telegram_call(token, method, arguments)
        return telegram_call(token, method, arguments, root)

    if action == "topics-check":
        me = call("getMe", {})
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
    me = call("getMe", {})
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
        if call("setMySettings", changes) is not True:
            raise RuntimeError("云端未确认设置成功, 未修改本地配置, 请只读检查后再操作")
        checked = call("getMe", {})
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


def pm2_available():
    """构建缓存不能替代对管理工具实际文件的检查"""
    package = REPO / "node_modules/pm2/package.json"
    try:
        return json.loads(package.read_text(encoding="utf-8")).get("version") == PM2_VERSION and (package.parent / "bin/pm2").is_file()
    except (OSError, ValueError):
        return False


def pm2_cli():
    cli = REPO / "node_modules/pm2/bin/pm2"
    if not cli.is_file():
        raise RuntimeError("当前目录无法调用 PM2. 请打开 telepi-pm2.bat, 选择 6 修复依赖/构建. 若服务仍在运行, 请先用原启动目录的入口停止, 不要删除锁或使用全局 PM2")
    return cli


def prepare_pm2_environment(data, node):
    """只验证客户端和守护入口的隔离环境, 不启动守护进程"""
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
    return cli, env


def run_pm2(data, node, arguments, **kwargs):
    cli, env = prepare_pm2_environment(data, node)
    return run([node, cli, *arguments], cwd=REPO, env=env, **kwargs)


def pm2_shell(data, node):
    """打开当前数据目录的 PM2 命令行, 不加载凭据或隐式执行管理操作"""
    local_bin = REPO / "node_modules/.bin"
    if not (local_bin / "pm2.cmd").is_file():
        raise RuntimeError("缺少本地 pm2.cmd, 请先通过 telepi-pm2.bat 的 6 修复依赖/构建, 不使用全局 PM2")
    _, env = prepare_pm2_environment(data, node)
    env["PATH"] = os.pathsep.join((str(local_bin), str(node.parent), env.get("PATH", "")))
    env["PROMPT"] = "[TelePi PM2] $P$G "
    print(SEPARATOR)
    print(f"TelePi PM2 命令行\n源码: {REPO}\n运行数据: {data}")
    print("本窗口已配置本地 PM2 和独立通信端点, 不自动启动或停止服务, 不加载 config.env 中的凭据")
    print("可直接运行任意命令, 例如 pm2 ls、pm2 logs telepi、pm2 restart telepi. 修改类命令会立即影响服务")
    print("请勿改写 PM2_HOME、NODE_OPTIONS 或切换到其他 PM2 版本, 输入 exit 退出")
    print(SEPARATOR, flush=True)
    run([env.get("COMSPEC", "cmd.exe"), "/D", "/K"], cwd=REPO, env=env)


def pm2_config(data, node):
    (data / "logs").mkdir(parents=True, exist_ok=True)
    value = {"apps": [{"name": APP, "script": str(REPO / "scripts/windows/runtime.mjs"), "cwd": str(data),
        "interpreter": str(node), "exec_mode": "fork", "instances": 1, "autorestart": True,
        "watch": False, "restart_delay": 5000, "min_uptime": "30s", "max_restarts": 5,
        "kill_timeout": 10000, "time": True, "merge_logs": True,
        "out_file": str(data / "logs/telepi.out.log"), "error_file": str(data / "logs/telepi.err.log"),
        "env": {"TELEPI_DATA_DIR": str(data), "TELEPI_CONFIG": str(data / "config.env"), "TELEPI_PM2_MANAGED": "1"}}]}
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


def pm2_app_status(data, node):
    """只提取目标应用状态, 不打印可能包含凭据的进程环境"""
    result = run_pm2(data, node, ["jlist", "--silent"], capture_output=True)
    try:
        apps = json.loads(result.stdout)
        if not isinstance(apps, list):
            raise ValueError("无效进程列表")
        matches = [app for app in apps if app.get("name") == APP]
        if not matches:
            return None
        if len(matches) != 1:
            raise ValueError("同名应用不唯一")
        status = matches[0]["pm2_env"]["status"]
        if status not in ("online", "stopping", "stopped", "launching", "errored", "waiting restart", "one-launch-status"):
            raise ValueError("未知进程状态")
        return status
    except (ValueError, TypeError, KeyError, AttributeError):
        raise RuntimeError("无法确认 TelePi 的 PM2 状态, 未启动或停止机器人, 请先查看状态和日志") from None


def read_health(data):
    """读取有界本机快照, 不依赖 PM2、Telegram 或模型服务"""
    file = data / "health.json"
    if file.is_symlink() or not file.is_file() or file.stat().st_size > 1024 * 1024:
        raise RuntimeError("没有有效健康快照, 旧版本需构建并重启后才会产生")
    value = json.loads(file.read_text(encoding="utf-8"))
    if not isinstance(value, dict) or value.get("schema") != 1 or not isinstance(value.get("pid"), int) or value["pid"] <= 0:
        raise RuntimeError("健康快照格式无效, 不能判定可用")
    if not isinstance(value.get("heartbeatAt"), (int, float)) or not isinstance(value.get("tasks"), list):
        raise RuntimeError("健康快照不完整, 不能判定可用")
    return value


def health_process_alive(pid):
    """Windows 只查询进程, 不使用可能终止进程的 os.kill"""
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel.OpenProcess(0x1000, False, pid)
        if not handle:
            return False if ctypes.get_last_error() == 87 else None
        try:
            code = wintypes.DWORD()
            return code.value == 259 if kernel.GetExitCodeProcess(handle, ctypes.byref(code)) else None
        finally:
            kernel.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return None


def health_matches_lock(data, snapshot):
    try:
        file = data / "instance-lock.json"
        if file.is_symlink() or file.stat().st_size > 4096:
            return False
        lock = json.loads(file.read_text(encoding="utf-8"))
        return lock.get("pid") == snapshot["pid"] and lock.get("nonce") == snapshot.get("instance")
    except (OSError, ValueError, TypeError, AttributeError):
        return False


def health_text(value):
    """终端不解释外部字符串中的控制字符"""
    return re.sub(r"[\x00-\x1f\x7f-\x9f]", "", str(value))[:180]


def health_age(value):
    return "未记录" if not isinstance(value, (int, float)) else f"{max(0, int((time.time() * 1000 - value) / 1000))} 秒前"


PROBE_LABELS = {"ok": "本次小请求成功", "timeout": "20 秒内未完成, 不等于永久不可用", "cancelled": "已取消",
    "busy": "仍有请求或任务运行, 未重复探测", "changed": "模型或会话变化, 未探测", "unavailable": "没有已加载模型会话",
    "authentication": "认证或权限失败", "rate_limit": "限流或额度限制", "network": "网络失败", "provider_error": "提供方请求失败",
    "empty_response": "未取得有效文本", "output_limit": "触及输出预算, 未证实完整回复"}


def show_health(data):
    try:
        snapshot = read_health(data)
    except (OSError, ValueError, RuntimeError):
        print("应用健康: 未知, 没有有效快照. 旧版本请在任务结束后选择 3 编译TelePi并启动/重启")
        return None
    fresh = 0 <= time.time() * 1000 - snapshot["heartbeatAt"] <= 15000
    alive = health_process_alive(snapshot["pid"])
    matched = health_matches_lock(data, snapshot)
    print("TelePi 应用健康 (只读, 不调用模型)")
    print(f"进程: {snapshot['pid']}, 存活: {alive}, 与实例锁一致: {matched}")
    print(f"阶段: {health_text(snapshot.get('state'))}, 心跳: {health_age(snapshot['heartbeatAt'])}")
    if not fresh or alive is not True or not matched or snapshot.get("state") in ("stopped", "failed"):
        print("警告: 心跳过期、进程退出或归属未确认, 不能以 PM2 online 判定正常")
    tg = snapshot.get("telegram", {})
    for key, label in (("pollOkAt", "TG 轮询成功"), ("updateAt", "TG 收到授权用户更新"), ("sendOkAt", "TG 主接口发送成功")):
        print(f"{label}: {health_age(tg.get(key))}")
    if not isinstance(tg.get("pollOkAt"), (int, float)) or time.time() * 1000 - tg["pollOkAt"] > 90000:
        print("TG 轮询尚未确认或超过 90 秒没有成功记录")
    for key in ("pollError", "sendError"):
        if isinstance(tg.get(key), dict):
            print(f"最近 TG 错误: {health_text(tg[key].get('code'))}, {health_age(tg[key].get('at'))}")
    phases = {"initializing": "初始化会话", "model_wait": "等待模型/下一段输出", "model_output": "收到模型输出", "tool": "执行工具", "retry": "等待模型重试", "compacting": "压缩上下文", "sending": "发送/收尾回复", "idle": "空闲"}
    print("模型当前可用性: 未实时验证, 最近成功只代表当时; 手机是否显示不由接口成功证明")
    for task in sorted(snapshot["tasks"], key=lambda task: (not task.get("active"), -task.get("progressAt", 0))):
        print(f"会话 {health_text(task.get('key'))}: {phases.get(task.get('phase'), '未知')}, 排队 {health_text(task.get('queued'))}, 阶段开始 {health_age(task.get('phaseAt'))}, 最后进展 {health_age(task.get('progressAt'))}")
        print(f"  模型: {health_text(task.get('model', '未加载'))}, 最近完整响应 {health_age(task.get('lastModelOkAt'))}")
        if task.get("tools"):
            print("  工具: " + ", ".join(health_text(name) for name in task["tools"][:10]))
        if task.get("active") and time.time() * 1000 - task.get("progressAt", 0) > 120000:
            print("  超过 120 秒无新事件, 需留意, 不自动判定死锁或重启")
        if isinstance(task.get("lastError"), dict):
            print(f"  最近任务错误: {health_text(task['lastError'].get('code'))}, {health_age(task['lastError'].get('at'))}")
    for probe in snapshot.get("probes", [])[-3:]:
        print(f"探测 {health_text(probe.get('model'))}: {PROBE_LABELS.get(probe.get('code'), '进行中/结果未知')}, {health_age(probe.get('endedAt', probe.get('startedAt')))}")
    return snapshot


def request_health_probe(data):
    """用户确认后向当前实例提交固定格式请求, 不经 Telegram, 不直接加载认证或运行模型"""
    snapshot = show_health(data)
    if not snapshot or snapshot.get("state") != "polling" or not health_matches_lock(data, snapshot) or health_process_alive(snapshot["pid"]) is not True or not 0 <= time.time() * 1000 - snapshot["heartbeatAt"] <= 15000:
        raise RuntimeError("当前实例未就绪或心跳过期, 未提交收费探测")
    tasks = [task for task in snapshot["tasks"] if task.get("model") and not task.get("active")]
    if not tasks:
        print("没有空闲且已加载的模型会话, 请先在目标窗口用 /session 加载会话, 或等当前任务结束")
        return
    for number, task in enumerate(tasks, 1):
        print(f"{number} {health_text(task['key'])}: {health_text(task['model'])}")
    choice = input("选择待探测会话编号, 0 取消: ").strip()
    if choice == "0":
        return
    if not choice.isdecimal() or not 1 <= int(choice) <= len(tasks):
        raise ValueError("会话编号无效, 未探测")
    task = tasks[int(choice) - 1]
    if not confirm("发起一次当前模型小请求? 可能计费, 不附带聊天历史、不调用工具、不自动重试"):
        return
    request = {"id": str(uuid.uuid4()), "instance": snapshot["instance"], "key": task["key"], "model": task["model"], "createdAt": int(time.time() * 1000)}
    request_file = data / "health-probe-request.json"
    descriptor, temporary = tempfile.mkstemp(prefix="health-request-", suffix=".tmp", dir=data)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as file:
            json.dump(request, file, ensure_ascii=False)
        # 同目录硬链接是不可覆盖的原子发布, 不让服务读到半份 JSON
        os.link(temporary, request_file)
    except FileExistsError:
        raise RuntimeError("已有本机探测请求待处理, 未覆盖, 请稍后查看健康状态") from None
    finally:
        Path(temporary).unlink(missing_ok=True)
    print("探测请求已提交, 等待当前实例处理; 不依赖 Telegram 是否在线", flush=True)
    deadline = time.monotonic() + 35
    while time.monotonic() < deadline:
        time.sleep(0.5)
        latest = read_health(data)
        if latest.get("instance") != request["instance"]:
            raise RuntimeError("服务实例已变化, 本次结果未知, 不自动重试")
        result = next((probe for probe in latest.get("probes", []) if probe.get("id") == request["id"] and probe.get("endedAt")), None)
        if result:
            print(PROBE_LABELS.get(result.get("code"), "结果未知"))
            print("结果仅代表本次小请求, 不保证长上下文、工具链和未来任务可用")
            return
    raise RuntimeError("未收到探测结果, 可能仍在执行, 请查看状态, 不要自动重复提交")


def manage_pm2(data, node, action):
    if action in ("pm2-start", "pm2-restart", "pm2-update"):
        if not (REPO / "node_modules").is_dir():
            print("尚未安装依赖, 将按锁文件安装并构建当前源码")
            print("将运行第三方代码, 要求机器人已停止")
            require_stopped(data, node)
            prepare(data, node)
        status = pm2_app_status(data, node)
        active = status not in (None, "stopped", "errored")
        operation = "重启" if active else "启动"
        print(f"当前状态: {status or '未创建'}, 将{operation}机器人")
        if action == "pm2-update":
            print("将按需安装锁定依赖并重编译当前源码后启动/重启, 不拉取更新; 运行中的任务会中断, 等待队列会丢失")
        elif active:
            print("正在重启, 运行中的任务会中断, 等待队列会丢失")
        else:
            print("正在启动, 请勿在其他入口同时使用同一 Bot Token")
        if active and action != "pm2-update":
            run_pm2(data, node, ["restart", APP])
        else:
            if status is not None:
                run_pm2(data, node, ["stop", APP])
            require_stopped(data, node)
            if action == "pm2-update" or not (REPO / "dist/index.js").is_file():
                prepare(data, node)
            validate_start(data, background=True)
            run_pm2(data, node, ["startOrRestart", pm2_config(data, node), "--only", APP, "--update-env"])
        print(f"{operation}请求已接受, 请核对本轮就绪日志和 Telegram 实际回复")
    elif action == "pm2-status":
        show_health(data)
        try:
            run_pm2(data, node, ["list"], timeout=10)
        except subprocess.TimeoutExpired:
            print("PM2 状态查询超时, 上面的独立健康快照仍可用于排查, 未执行重启")
    elif action == "pm2-logs":
        print("Ctrl+C 只退出日志查看, 不停止后台机器人")
        run_pm2(data, node, ["logs", APP, "--lines", "100"])
    elif action in ("pm2-stop", "pm2-kill"):
        if confirm("停止服务? 将退出此数据目录的 TelePi 和 PM2 管理进程, 中断未完成任务并丢失等待队列, 不影响其他数据目录", default=True):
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
        if choice == "2":
            manage_pm2(data, node, "pm2-restart")
        else:
            start(data, node)


def first_run(data, node):
    print("初始化/重新配置: 安装依赖、构建、填写配置, 再按需登录和设置. 已有配置可回车保留")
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


def menu_action(action, data, node):
    """执行原菜单操作并输出分隔线, 不创建额外操作页"""
    print(f"\n{SEPARATOR}", flush=True)
    try:
        execute(action, data, node)
    except KeyboardInterrupt:
        print("\n已退出当前操作, 前台模式请核对进程是否停止")
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError, getpass.GetPassWarning) as error:
        print(f"操作未完成: {error}")
    finally:
        print(SEPARATOR, flush=True)


def menu(data, node):
    if not (data / "config.env").exists():
        menu_action("setup", data, node)
        if not (data / "config.env").exists():
            return
    actions = {"1": "setup", "2": "start", "3": "pm2-menu", "4": "configure", "5": "login",
               "6": "topic-menu", "7": "extensions", "8": "check", "9": "build"}
    while True:
        print(f"\nTelePi 本地源码入口\n源码: {REPO}\n运行数据: {data}")
        show_options([
            "1 初始化/重新配置向导 (首次使用选这里)",
            "2 前台启动", "3 PM2 后台管理 (也可双击 telepi-pm2.bat)",
            "4 本机配置", "5 Pi 登录", "6 会话窗口设置", "7 扩展安装",
            "8 本地检查", "9 依赖/构建", "0 退出",
        ])
        choice = input("请选择: ").strip()
        if choice == "0":
            return
        action = actions.get(choice)
        if action in ("topic-menu", "pm2-menu"):
            execute(action, data, node)
        elif action:
            menu_action(action, data, node)


def topics_menu(data, node):
    """操作完成或失败后留在会话窗口设置页, 仅选择返回时退出"""
    actions = {"1": "topics-check", "2": "topics-enable", "3": "topics-managed", "4": "topics-disable"}
    while True:
        print("\nTelePi 会话窗口设置")
        show_options([
            "1 只读检查云端", "2 开启会话窗口", "3 机器人管理话题权限",
            "4 关闭本地窗口功能", "0 返回",
        ])
        choice = input("请选择: ").strip()
        if choice == "0":
            return
        action = actions.get(choice)
        if not action:
            continue
        print(f"\n{SEPARATOR}", flush=True)
        try:
            if action == "topics-disable":
                if confirm("仅关闭本地窗口功能? 不删除话题、不修改云端权限, 重启生效"):
                    save_config(data, {"TELEPI_HISTORY_TOPICS": "0"}, config_bytes(data))
            else:
                topics(data, node, action)
        except KeyboardInterrupt:
            print("\n已退出当前操作, 返回会话窗口设置")
        except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError, getpass.GetPassWarning) as error:
            print(f"操作未完成: {error}")
        finally:
            print(SEPARATOR, flush=True)


def pm2_menu(data, node):
    """独立管理服务, 启动时提示并补齐依赖和构建产物"""
    actions = {"1": "pm2-restart", "2": "pm2-stop", "3": "pm2-update", "4": "pm2-logs",
               "5": "pm2-status", "6": "build", "7": "health-probe"}
    while True:
        print(f"\nTelePi PM2 管理\n源码: {REPO}\n运行数据: {data}")
        show_options([
            "1 启动/重启", "2 停止服务", "3 编译TelePi并启动/重启",
            "4 日志", "5 健康状态", "6 修复依赖/构建", "7 手动探测模型 (可能计费)", "0 返回/退出",
        ])
        if not (REPO / "node_modules").is_dir():
            print("尚未安装依赖, 选择 1 将自动安装并构建; 未配置时请先通过 telepi.bat 初始化")
        choice = input("请选择 [1]: ").strip() or "1"
        if choice == "0":
            return
        action = actions.get(choice)
        if action:
            print(f"\n{SEPARATOR}", flush=True)
            try:
                if action == "build":
                    has_pm2 = (REPO / "node_modules/pm2/bin/pm2").is_file()
                    status = pm2_app_status(data, node) if has_pm2 else None
                    active = status not in (None, "stopped", "errored") or running(data, node)
                    if active:
                        if not confirm("将按锁文件安装依赖并重新构建且会停止服务", default=True):
                            continue
                    else:
                        print("服务已停止, 将按锁文件安装依赖并重新构建")
                    if has_pm2:
                        run_pm2(data, node, ["kill"])
                    require_stopped(data, node)
                execute(action, data, node)
            except KeyboardInterrupt:
                print("\n已退出当前操作, 退出日志不会停止机器人")
            except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
                print(f"操作未完成: {error}")
            finally:
                print(SEPARATOR, flush=True)


def execute(action, data, node):
    if action == "menu":
        menu(data, node)
    elif action == "setup":
        first_run(data, node)
    elif action == "pm2-menu":
        pm2_menu(data, node)
    elif action == "pm2-shell":
        pm2_shell(data, node)
    elif action == "topic-menu":
        topics_menu(data, node)
    elif action == "configure":
        configure(data)
    elif action == "build":
        prepare(data, node)
    elif action == "check":
        check(data, node)
    elif action == "health-probe":
        request_health_probe(data)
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
    configure_colors()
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
