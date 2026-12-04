"""检查真实 PM2 通信隔离, 仅使用临时占位程序, 不连接 Telegram 或模型"""

import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("isolation_launcher", ROOT / "scripts/windows/launcher.py")
tool = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(tool)
NODE = shutil.which("node")
PM2 = ROOT / "node_modules/pm2"
PRELOAD = ROOT / "scripts/windows/pm2-isolation.cjs"


@unittest.skipUnless(NODE and (PM2 / "package.json").is_file(), "需要 Node 和仓库锁定的 PM2")
class NamespaceTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="telepi-pipes-测试 ")
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        self.data = self.base / "数据 A"
        self.other = self.base / "数据 B"
        self.data.mkdir()
        self.other.mkdir()

    def node(self, data, script, extra=None):
        env = tool.child_env(data, pm2=True)
        env.update(extra or {})
        return subprocess.run([NODE, "-e", script], env=env, capture_output=True, timeout=30)

    def inspect(self, data, daemon=False):
        entry = PM2 / ("lib/Daemon.js" if daemon else "bin/pm2")
        result = subprocess.run([NODE, str(entry), "--telepi-check-isolation"], env=tool.child_env(data, pm2=True), capture_output=True, check=True, timeout=30)
        return json.loads(result.stdout)

    def test_namespace_is_stable_and_shared_by_client_and_daemon(self):
        first = self.inspect(self.data)
        self.assertEqual(first, self.inspect(self.data))
        self.assertEqual(first, self.inspect(self.data, daemon=True))
        if os.name == "nt":
            self.assertEqual(first, self.inspect(Path(str(self.data).upper())))
        self.assertFalse((self.data / "pm2-state/pm2.pid").exists())

    def test_shell_environment_preflight_never_starts_daemon(self):
        cli, env = tool.prepare_pm2_environment(self.data, Path(NODE))
        self.assertEqual(cli, PM2 / "bin/pm2")
        self.assertEqual(Path(env["PM2_HOME"]), self.data / "pm2-state")
        self.assertIn("pm2-isolation.cjs", env["NODE_OPTIONS"])
        self.assertFalse((self.data / "pm2-state/pm2.pid").exists())

    @unittest.skipUnless(os.name == "nt", "本地命令垫片验证需要 Windows CMD")
    def test_pm2_shell_uses_local_shim_and_isolated_channels(self):
        actual_run = tool.run
        reports = []
        def command(arguments, **kwargs):
            if list(arguments[1:]) == ["/D", "/K"]:
                result = actual_run([arguments[0], "/D", "/C", "pm2 --telepi-check-isolation"], capture_output=True, timeout=30, **kwargs)
                reports.append(json.loads(result.stdout))
                return result
            return actual_run(arguments, **kwargs)
        with patch.object(tool, "run", side_effect=command), patch("builtins.print"):
            tool.pm2_shell(self.data, Path(NODE))
        self.assertEqual(len(reports), 1)
        self.assertEqual(Path(reports[0]["home"]), (self.data / "pm2-state").resolve())
        self.assertTrue(reports[0]["rpc"].startswith(r"\\.\pipe\telepi-"))
        self.assertFalse((self.data / "pm2-state/pm2.pid").exists())

    def test_preload_path_with_spaces_and_unicode_is_supported(self):
        alternate = self.base / "工具 目录/pm2-isolation.cjs"
        alternate.parent.mkdir()
        alternate.write_bytes(PRELOAD.read_bytes())
        env = tool.child_env(self.data, pm2=True)
        env["NODE_OPTIONS"] = "--require " + json.dumps(alternate.as_posix(), ensure_ascii=False)
        result = subprocess.run([NODE, str(PM2 / "bin/pm2"), "--telepi-check-isolation"], env=env, capture_output=True, check=True, timeout=30)
        self.assertEqual(json.loads(result.stdout), self.inspect(self.data))
        self.assertFalse((self.data / "pm2-state/pm2.pid").exists())

    def test_all_three_endpoints_are_distinct_between_directories(self):
        first = self.inspect(self.data)
        other = self.inspect(self.other)
        self.assertEqual(len({first[key] for key in ("rpc", "pub", "interactor")}), 3)
        for key in ("rpc", "pub", "interactor"):
            self.assertNotEqual(first[key], other[key])
            if os.name == "nt":
                self.assertTrue(first[key].startswith(r"\\.\pipe\telepi-"))
                self.assertNotEqual(first[key], "\\\\.\\pipe\\" + key + ".sock")
        self.assertFalse((self.data / "pm2-state/pm2.pid").exists())

    def test_wrong_home_and_late_install_fail_without_connecting(self):
        load = "const hook=require(" + json.dumps(str(PRELOAD)) + ");"
        package = json.dumps(str(PM2))
        paths = json.dumps(str(PM2 / "paths.js"))
        script = load + "hook.install(" + package + ");require(" + paths + ")(" + json.dumps(str(self.other / "pm2-state")) + ");"
        self.assertNotEqual(self.node(self.data, script).returncode, 0)
        script = load + "require(" + json.dumps(str(PM2 / "constants.js")) + ");hook.install(" + package + ");"
        self.assertNotEqual(self.node(self.data, script).returncode, 0)
        self.assertFalse((self.data / "pm2-state/pm2.pid").exists())

    def test_over_home_and_unsupported_version_are_rejected(self):
        script = "require(" + json.dumps(str(PRELOAD)) + ").install(" + json.dumps(str(PM2)) + ");"
        self.assertNotEqual(self.node(self.data, script, {"OVER_HOME": str(self.other)}).returncode, 0)
        fake = self.base / "unsupported"
        fake.mkdir()
        (fake / "package.json").write_text('{"name":"pm2","version":"0.0.0"}', encoding="utf-8")
        script = "require(" + json.dumps(str(PRELOAD)) + ").install(" + json.dumps(str(fake)) + ");"
        self.assertNotEqual(self.node(self.data, script).returncode, 0)

    def test_preload_does_not_edit_dependency_or_affect_normal_node_tools(self):
        paths = PM2 / "paths.js"
        before = paths.read_bytes()
        self.inspect(self.data)
        self.assertEqual(paths.read_bytes(), before)
        result = self.node(self.data, 'console.log("NORMAL_NODE_OK")')
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.decode().strip(), "NORMAL_NODE_OK")

    @unittest.skipUnless((ROOT / "dist/bot/restart.js").is_file(), "需要当前重启模块的构建产物")
    def test_remote_restart_respawns_and_sends_receipt_to_original_topic(self):
        script = self.data / "restart-fixture.mjs"
        script.write_text(
            'import fs from "node:fs";\n'
            + 'import { createRestartController } from ' + json.dumps((ROOT / "dist/bot/restart.js").as_uri()) + ';\n'
            + 'setInterval(() => {}, 1000);\n'
            + 'const messages = [];\n'
            + 'const api = { async sendMessage(chat, text, options) { messages.push({chat, text, options}); if (text === "TelePi 重启成功") fs.writeFileSync("receipt.json", JSON.stringify({pid:process.pid, chat, text, options})); return {message_id:1}; } };\n'
            + 'const controller = createRestartController({allowedUserIds:new Set([100]), stateFile:".tg/restart-request.json"});\n'
            + 'if (fs.existsSync("first-pid.json")) { await controller.notifyReady(api, 5); }\n'
            + 'else {\n'
            + 'fs.writeFileSync("first-pid.json", JSON.stringify(process.pid));\n'
            + 'let command, callback; controller.register({api, command(name, handler) {command=handler;}, callbackQuery(pattern, handler) {callback=handler;}});\n'
            + 'const ctx = {chat:{id:100},from:{id:100},me:{id:5},message:{message_thread_id:77}};\n'
            + 'await command(ctx); const token = messages.at(-1).options.reply_markup.inline_keyboard[0][0].callback_data.split("_").at(-1);\n'
            + 'await callback({...ctx,message:undefined,callbackQuery:{message:{message_thread_id:77}},match:["","yes",token],answerCallbackQuery:async()=>{}});\n'
            + '}\n', encoding="utf-8")
        config = tool.pm2_config(self.data, Path(NODE))
        value = json.loads(config.read_text(encoding="utf-8").split("module.exports = ", 1)[1].removesuffix(";\n"))
        value["apps"][0].update({"script": str(script), "restart_delay": 200})
        config.write_text("module.exports = " + json.dumps(value) + ";\n", encoding="utf-8")
        try:
            tool.run_pm2(self.data, Path(NODE), ["start", str(config), "--only", tool.APP], capture_output=True, timeout=45)
            receipt_file = self.data / "receipt.json"
            deadline = time.monotonic() + 20
            while not receipt_file.exists() and time.monotonic() < deadline:
                time.sleep(0.2)
            self.assertTrue(receipt_file.exists(), "临时进程未完成重启和模拟回执")
            receipt = json.loads(receipt_file.read_text(encoding="utf-8"))
            first_pid = json.loads((self.data / "first-pid.json").read_text(encoding="utf-8"))
            self.assertNotEqual(receipt["pid"], first_pid)
            self.assertEqual(receipt["chat"], 100)
            self.assertEqual(receipt["options"], {"message_thread_id": 77})
            self.assertFalse((self.data / ".tg/restart-request.json").exists())
        finally:
            if (self.data / "pm2-state/pm2.pid").is_file():
                tool.run_pm2(self.data, Path(NODE), ["kill"], capture_output=True, timeout=45)

    def test_two_real_daemons_with_same_app_name_are_independent(self):
        # 实际操作前同时预检两个客户端和守护入口, 禁止退回 Windows 默认管道
        for data in (self.data, self.other):
            self.assertEqual(self.inspect(data), self.inspect(data, daemon=True))
        attempts = []
        def command(data, *args):
            return tool.run_pm2(data, Path(NODE), list(args), capture_output=True, timeout=45)
        def listing(data):
            raw = command(data, "jlist").stdout.decode("utf-8", errors="replace")
            for index, char in enumerate(raw):
                if char == "[":
                    try:
                        value = json.loads(raw[index:])
                        if isinstance(value, list):
                            return value
                    except ValueError:
                        pass
            self.fail("无法解析临时守护进程状态")
        def online(data):
            for _ in range(15):
                apps = listing(data)
                if len(apps) == 1 and apps[0]["pm2_env"]["status"] == "online":
                    return apps[0]
                time.sleep(0.2)
            self.fail("临时占位程序未就绪")
        try:
            for data in (self.data, self.other):
                dummy = data / "dummy.mjs"
                dummy.write_text('setInterval(() => {}, 1000);', encoding="utf-8")
                config = tool.pm2_config(data, Path(NODE))
                value = json.loads(config.read_text(encoding="utf-8").split("module.exports = ", 1)[1].removesuffix(";\n"))
                value["apps"][0]["script"] = str(dummy)
                config.write_text("module.exports = " + json.dumps(value) + ";\n", encoding="utf-8")
                attempts.append(data)
                self.assertIsNone(tool.pm2_app_status(data, Path(NODE)))
                command(data, "start", str(config), "--only", tool.APP)
                app = online(data)
                self.assertEqual(Path(app["pm2_env"]["pm_exec_path"]).resolve(), dummy.resolve())
                self.assertTrue((data / "pm2-state/pm2.pid").is_file())
            self.assertEqual(tool.pm2_app_status(self.data, Path(NODE)), "online")
            first = online(self.data)
            second = online(self.other)
            self.assertNotEqual(first["pid"], second["pid"])
            first_daemon = (self.data / "pm2-state/pm2.pid").read_text().strip()
            second_daemon = (self.other / "pm2-state/pm2.pid").read_text().strip()
            self.assertNotEqual(first_daemon, second_daemon)
            command(self.data, "stop", tool.APP)
            self.assertEqual(tool.pm2_app_status(self.data, Path(NODE)), "stopped")
            self.assertEqual(online(self.other)["pid"], second["pid"])
            command(self.data, "kill")
            attempts.remove(self.data)
            self.assertEqual(online(self.other)["pid"], second["pid"])
            command(self.other, "restart", tool.APP)
            self.assertNotEqual(online(self.other)["pid"], second["pid"])
        finally:
            for data in reversed(attempts):
                if (data / "pm2-state/pm2.pid").is_file():
                    command(data, "kill")


if __name__ == "__main__":
    unittest.main()
