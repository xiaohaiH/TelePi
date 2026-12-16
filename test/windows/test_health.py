"""本机健康入口离线测试, 不连接 Telegram、不调用模型、不使用真实运行目录"""
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("health_launcher", ROOT / "scripts/windows/launcher.py")
tool = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(tool)


class HealthTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.data = Path(temporary.name)
        self.snapshot = {"schema": 1, "instance": "12345678-1234-1234-1234-123456789abc", "pid": 123,
            "startedAt": int(time.time() * 1000), "heartbeatAt": int(time.time() * 1000), "state": "polling", "telegram": {},
            "tasks": [{"key": "100::7", "chatId": 100, "messageThreadId": 7, "phase": "idle", "phaseAt": int(time.time() * 1000),
                       "progressAt": int(time.time() * 1000), "model": "provider/model", "active": False, "queued": 0, "tools": []}], "probes": []}
        self.save()
        (self.data / "instance-lock.json").write_text(json.dumps({"pid": 123, "nonce": self.snapshot["instance"]}), encoding="utf-8")
        live = patch.object(tool, "health_process_alive", return_value=True)
        live.start()
        self.addCleanup(live.stop)

    def save(self):
        (self.data / "health.json").write_text(json.dumps(self.snapshot), encoding="utf-8")

    def test_read_only_status_does_not_load_credentials_or_probe(self):
        with patch.object(tool, "read_config", side_effect=AssertionError("不应读凭据")), patch.object(tool, "request_health_probe", side_effect=AssertionError("不应探测")):
            with patch("sys.stdout", new_callable=io.StringIO) as output:
                tool.show_health(self.data)
            self.assertIn("未实时验证", output.getvalue())
            self.assertIn("最近成功只代表当时", output.getvalue())
        self.assertFalse((self.data / "health-probe-request.json").exists())

    def test_old_snapshot_is_not_healthy_even_when_process_exists(self):
        self.snapshot["heartbeatAt"] -= 30000
        self.save()
        with patch("sys.stdout", new_callable=io.StringIO) as output:
            tool.show_health(self.data)
        self.assertIn("心跳过期", output.getvalue())
        with patch("builtins.input", side_effect=AssertionError("过期不应询问收费")), patch("builtins.print"):
            with self.assertRaisesRegex(RuntimeError, "心跳过期"):
                tool.request_health_probe(self.data)

    def test_pid_or_instance_mismatch_rejects_probe(self):
        (self.data / "instance-lock.json").write_text(json.dumps({"pid": 123, "nonce": "different"}))
        with patch("builtins.print"), patch.object(tool, "confirm", side_effect=AssertionError("不应询问")):
            with self.assertRaises(RuntimeError):
                tool.request_health_probe(self.data)
        self.assertFalse((self.data / "health-probe-request.json").exists())

    def test_missing_or_invalid_snapshot_reports_unknown(self):
        (self.data / "health.json").write_text("invalid")
        with patch("sys.stdout", new_callable=io.StringIO) as output:
            self.assertIsNone(tool.show_health(self.data))
        self.assertIn("未知", output.getvalue())

    def test_probe_requires_explicit_confirmation(self):
        with patch("builtins.input", return_value="1"), patch("builtins.print"), patch.object(tool, "confirm", return_value=False) as confirm:
            tool.request_health_probe(self.data)
        self.assertIn("可能计费", confirm.call_args.args[0])
        self.assertFalse((self.data / "health-probe-request.json").exists())

    def test_probe_is_fixed_data_and_not_a_shell_or_model_command(self):
        original_read = tool.read_health
        def read(data):
            snapshot = original_read(data)
            request_path = data / "health-probe-request.json"
            if request_path.exists():
                request = json.loads(request_path.read_text(encoding="utf-8"))
                self.assertEqual(set(request), {"id", "instance", "key", "model", "createdAt"})
                self.assertEqual(request["instance"], self.snapshot["instance"])
                snapshot["probes"] = [{"id": request["id"], "endedAt": 1, "code": "ok"}]
            return snapshot
        with patch.object(tool, "read_health", side_effect=read), patch.object(tool, "confirm", return_value=True):
            with patch("builtins.input", return_value="1"), patch.object(tool.time, "sleep"), patch("sys.stdout", new_callable=io.StringIO) as output:
                tool.request_health_probe(self.data)
            self.assertIn("本次小请求成功", output.getvalue())
            self.assertIn("不保证长上下文", output.getvalue())
        self.assertEqual(list(self.data.glob("health-request-*.tmp")), [])

    def test_does_not_overwrite_an_existing_probe_request(self):
        pending = self.data / "health-probe-request.json"
        pending.write_text("keep")
        with patch("builtins.input", return_value="1"), patch("builtins.print"), patch.object(tool, "confirm", return_value=True):
            with self.assertRaisesRegex(RuntimeError, "未覆盖"):
                tool.request_health_probe(self.data)
        self.assertEqual(pending.read_text(), "keep")

    def test_menu_routes_manual_probe_and_health_status(self):
        with patch("builtins.input", side_effect=["7", "5", "0"]), patch("builtins.print"):
            with patch.object(tool, "request_health_probe") as probe, patch.object(tool, "manage_pm2") as manage:
                tool.pm2_menu(self.data, Path("node"))
        probe.assert_called_once_with(self.data)
        manage.assert_called_once_with(self.data, Path("node"), "pm2-status")

    def test_status_shows_snapshot_before_pm2_and_bounds_list_wait(self):
        order = []
        with patch.object(tool, "show_health", side_effect=lambda _: order.append("health")):
            with patch.object(tool, "run_pm2", side_effect=lambda *args, **kwargs: order.append(kwargs["timeout"])):
                tool.manage_pm2(self.data, Path("node"), "pm2-status")
        self.assertEqual(order, ["health", 10])

    def test_pm2_child_filters_uppercase_parent_entry(self):
        with patch.dict(tool.os.environ, {"PM_EXEC_PATH": "old/runtime.mjs", "PM_CWD": "old/workspace", "PM_ID": "0"}):
            env = tool.child_env(self.data, pm2=True)
        self.assertFalse(any(key.upper() in ("PM_EXEC_PATH", "PM_CWD", "PM_ID") for key in env))
        self.assertEqual(env["PM2_HOME"], str(self.data / "pm2-state"))

    def test_pm2_timeout_keeps_independent_health_report(self):
        with patch.object(tool, "show_health") as health, patch("sys.stdout", new_callable=io.StringIO) as output:
            with patch.object(tool, "run_pm2", side_effect=tool.subprocess.TimeoutExpired("pm2", 10)):
                tool.manage_pm2(self.data, Path("node"), "pm2-status")
        health.assert_called_once_with(self.data)
        self.assertIn("未执行重启", output.getvalue())

    def test_control_characters_are_removed_from_terminal_labels(self):
        self.assertEqual(tool.health_text("name\x1b[31m\nnext"), "name[31mnext")


if __name__ == "__main__":
    unittest.main()
