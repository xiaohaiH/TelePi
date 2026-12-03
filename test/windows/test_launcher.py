"""统一 Windows 入口离线测试, 不使用真实凭据、不安装软件、不启动真实机器人"""

import importlib.util
import io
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
SPEC = importlib.util.spec_from_file_location("launcher", ROOT / "scripts/windows/launcher.py")
tool = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(tool)


class Fixture(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        self.repo = self.base / "repo & 项目"
        self.repo.mkdir()
        self.data = self.base / "private-data"
        self.data.mkdir()
        self.workspace = self.base / "workspace & 工作"
        self.workspace.mkdir()
        replacement = patch.object(tool, "REPO", self.repo)
        replacement.start()
        self.addCleanup(replacement.stop)
        permissions = patch.object(tool, "protect_directory", side_effect=lambda data: data.mkdir(parents=True, exist_ok=True))
        permissions.start()
        self.addCleanup(permissions.stop)

    def config(self, extra=""):
        content = (f'TELEGRAM_BOT_TOKEN=123:TEST_ONLY\nTELEGRAM_ALLOWED_USER_IDS=100\n'
                   f'TELEPI_WORKSPACE="{self.workspace.as_posix()}"\n' + extra)
        (self.data / "config.env").write_text(content, encoding="utf-8")
        return content

    def sources(self):
        (self.repo / "package.json").write_text('{}', encoding="utf-8")
        (self.repo / "package-lock.json").write_text('{}', encoding="utf-8")
        (self.repo / "tsconfig.json").write_text('{}', encoding="utf-8")
        (self.repo / "src").mkdir()
        (self.repo / "src/index.ts").write_text('// 固定测试源码', encoding="utf-8")

    def fake_command(self, arguments, **kwargs):
        args = list(map(str, arguments))
        if "--version" in args:
            return subprocess.CompletedProcess(args, 0, stdout="v24.21.0\n")
        if "ci" in args:
            compiler = self.repo / "node_modules/typescript/bin/tsc"
            compiler.parent.mkdir(parents=True, exist_ok=True)
            compiler.write_text('// 测试编译器', encoding="utf-8")
        if "--build-only" in args:
            shutil.rmtree(self.repo / "dist", ignore_errors=True)
        if args[-1].endswith("/tsc") or args[-1].endswith(chr(92) + "tsc"):
            for source in (self.repo / "src").rglob("*.ts"):
                output = self.repo / "dist" / source.relative_to(self.repo / "src").with_suffix(".js")
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_text('// 模拟构建', encoding="utf-8")
        return subprocess.CompletedProcess(args, 0)


class InputTests(Fixture):
    def test_token_errors_do_not_echo_input(self):
        with self.assertRaises(ValueError) as error:
            tool.validate_token("DO_NOT_ECHO_SECRET")
        self.assertNotIn("DO_NOT_ECHO_SECRET", str(error.exception))

    def test_ids_validate_deduplicate(self):
        self.assertEqual(tool.validate_ids("100, 200,100"), "100,200")
        for value in ("", "0", "-1", "100,", "abc", "9007199254740992"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                tool.validate_ids(value)

    def test_workspace_is_data(self):
        self.assertEqual(tool.validate_workspace(str(self.workspace)), self.workspace)
        with self.assertRaises(ValueError):
            tool.validate_workspace("")

    def test_data_must_be_outside_repo(self):
        for folder in (self.repo, self.repo / "private"):
            with self.assertRaises(ValueError):
                tool.data_directory(folder)
        self.assertEqual(tool.data_directory(self.data), self.data)

    def test_new_node_and_old_node(self):
        with patch.object(tool.shutil, "which", return_value="node"), patch.object(tool, "run") as run:
            run.return_value.stdout = "v24.21.0"
            self.assertEqual(tool.node_runtime(), Path("node"))
            run.return_value.stdout = "v22.18.0"
            with self.assertRaises(RuntimeError):
                tool.node_runtime()

    def test_package_metadata_matches_lock_and_excludes_private_data(self):
        package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
        lock = json.loads((ROOT / "package-lock.json").read_text(encoding="utf-8"))
        self.assertNotEqual(package["name"], "@futurelab-studio/telepi")
        self.assertEqual(lock["name"], package["name"])
        self.assertEqual(lock["packages"][""]["name"], package["name"])
        self.assertEqual(lock["packages"][""].get("optionalDependencies"), package.get("optionalDependencies"))
        self.assertFalse(package.get("private", False))
        self.assertEqual(package["publishConfig"]["access"], "public")
        self.assertEqual(package["files"], ["dist", "extensions", "launchd", ".env.example", "README.md", "docs/windows.md", "docs/source-migration.md", "docs/pi-commands.md", "LICENSE"])

    def test_no_retired_commands(self):
        for command in ("install", "attachments", "history", "topic-routing", "helpers"):
            self.assertNotIn(command, tool.ACTIONS)
        self.assertIn("menu", tool.ACTIONS)


class ConfigTests(Fixture):
    def test_default_data_directory_has_no_platform_suffix(self):
        self.assertEqual(tool.DEFAULT_DATA, Path.home() / ".config" / "telepi")
        runtime = (ROOT / "scripts/windows/runtime.mjs").read_text(encoding="utf-8")
        self.assertIn('path.join(homedir(), ".config", "telepi")', runtime)

    def test_first_config_defaults_to_repo_tg_without_startup_session(self):
        with patch.object(tool.sys.stdin, "isatty", return_value=True), patch.object(tool.getpass, "getpass", return_value="123:TEST_ONLY"):
            with patch("builtins.input", side_effect=["100", "", "", "y"]), patch("builtins.print"):
                self.assertTrue(tool.configure(self.data))
        workspace = self.repo / ".tg"
        self.assertTrue(workspace.is_dir())
        values = tool.read_config(self.data)
        self.assertEqual(values["TELEPI_WORKSPACE"], workspace.as_posix())
        self.assertNotIn("PI_SESSION_PATH", values)

    def test_first_config_hides_token_and_saves_after_confirmation(self):
        with patch.object(tool.sys.stdin, "isatty", return_value=True), patch.object(tool.getpass, "getpass", return_value="123:TEST_ONLY"):
            with patch("builtins.input", side_effect=["100", str(self.workspace), "test/model", "y"]), patch("sys.stdout", new_callable=io.StringIO) as out:
                self.assertTrue(tool.configure(self.data))
        self.assertNotIn("123:TEST_ONLY", out.getvalue())
        self.assertEqual(tool.read_config(self.data)["PI_MODEL"], "test/model")

    def test_existing_values_and_unknown_fields_preserved(self):
        self.config("TELEPI_HISTORY_TOPICS=1\n# 用户注释\nOPENAI_API_KEY=FAKE_API\nPI_MODEL=old/model\nPI_SESSION_PATH=old-session.jsonl\n")
        with patch.object(tool.sys.stdin, "isatty", return_value=True), patch.object(tool.getpass, "getpass", return_value=""):
            with patch("builtins.input", side_effect=["", "", "", "y"]), patch("builtins.print"):
                tool.configure(self.data)
        values = tool.read_config(self.data)
        self.assertEqual(values["TELEGRAM_BOT_TOKEN"], "123:TEST_ONLY")
        self.assertEqual(values["TELEPI_HISTORY_TOPICS"], "1")
        self.assertEqual(values["OPENAI_API_KEY"], "FAKE_API")
        self.assertEqual(values["PI_MODEL"], "old/model")
        self.assertEqual(values["TELEPI_WORKSPACE"], self.workspace.as_posix())
        self.assertEqual(values["PI_SESSION_PATH"], "old-session.jsonl")
        self.assertIn("# 用户注释", (self.data / "config.env").read_text(encoding="utf-8"))

    def test_cancel_saves_no_secret(self):
        with patch.object(tool.sys.stdin, "isatty", return_value=True), patch.object(tool.getpass, "getpass", return_value="123:TEST_ONLY"):
            with patch("builtins.input", side_effect=["100", str(self.workspace), "", "n"]), patch("builtins.print"):
                self.assertFalse(tool.configure(self.data))
        self.assertFalse((self.data / "config.env").exists())

    def test_pipe_does_not_read_token(self):
        with patch.object(tool.sys.stdin, "isatty", return_value=False), patch.object(tool.getpass, "getpass") as secret:
            with self.assertRaises(RuntimeError):
                tool.configure(self.data)
            secret.assert_not_called()

    def test_concurrent_write_not_overwritten(self):
        before = self.config().encode()
        (self.data / "config.env").write_text("USER_CHANGED", encoding="utf-8")
        with self.assertRaises(RuntimeError):
            tool.save_config(self.data, {"TELEPI_HISTORY_TOPICS": "1"}, before)
        self.assertEqual((self.data / "config.env").read_text(), "USER_CHANGED")

    def test_secret_warning_is_error_not_fallback_echo(self):
        import getpass
        with patch.object(tool.sys.stdin, "isatty", return_value=True), patch.object(tool.getpass, "getpass", side_effect=getpass.GetPassWarning("无法隐藏输入")):
            with patch("builtins.print"), self.assertRaises(getpass.GetPassWarning):
                tool.configure(self.data)
        self.assertFalse((self.data / "config.env").exists())


class BuildTests(Fixture):
    def test_local_build_is_incremental_and_does_not_modify_sources(self):
        self.sources()
        before = {file: file.read_bytes() for file in self.repo.rglob('*') if file.is_file()}
        with patch.object(tool, "npm_cli", return_value=Path("npm-cli.js")), patch.object(tool, "require_stopped"):
            with patch.object(tool, "run", side_effect=self.fake_command) as run, patch("builtins.print"):
                tool.prepare(self.data, Path("node"))
                count = run.call_count
                tool.prepare(self.data, Path("node"))
                self.assertEqual(run.call_count, count + 1)
        for file, content in before.items():
            self.assertEqual(file.read_bytes(), content)
        commands = [list(map(str, call.args[0])) for call in run.call_args_list]
        self.assertEqual(sum("ci" in command for command in commands), 1)
        self.assertTrue(any("--ignore-scripts" in command for command in commands))
        self.assertTrue(any("--build-only" in command for command in commands))
        self.assertFalse(any(command[0] == "git" for command in commands))

    def test_changed_source_builds_without_reinstalling_dependencies(self):
        self.sources()
        with patch.object(tool, "npm_cli", return_value=Path("npm-cli.js")), patch.object(tool, "require_stopped"):
            with patch.object(tool, "run", side_effect=self.fake_command) as run, patch("builtins.print"):
                tool.prepare(self.data, Path("node"))
                run.reset_mock()
                (self.repo / "src/index.ts").write_text('// 用户修改', encoding="utf-8")
                tool.prepare(self.data, Path("node"))
        commands = [list(map(str, call.args[0])) for call in run.call_args_list]
        self.assertFalse(any("ci" in command for command in commands))
        self.assertTrue(any("--noEmit" in command for command in commands))

    def test_missing_nested_output_rebuilds_without_reinstalling(self):
        self.sources()
        (self.repo / "src/nested").mkdir()
        (self.repo / "src/nested/worker.ts").write_text('// 测试模块', encoding="utf-8")
        with patch.object(tool, "npm_cli", return_value=Path("npm-cli.js")), patch.object(tool, "require_stopped"):
            with patch.object(tool, "run", side_effect=self.fake_command) as run, patch("builtins.print"):
                tool.prepare(self.data, Path("node"))
                (self.repo / "dist/nested/worker.js").unlink()
                run.reset_mock()
                tool.prepare(self.data, Path("node"))
        self.assertTrue((self.repo / "dist/nested/worker.js").is_file())
        commands = [list(map(str, call.args[0])) for call in run.call_args_list]
        self.assertTrue(any("--noEmit" in command for command in commands))
        self.assertFalse(any("ci" in command for command in commands))

    def test_modified_output_is_restored(self):
        self.sources()
        with patch.object(tool, "npm_cli", return_value=Path("npm-cli.js")), patch.object(tool, "require_stopped"):
            with patch.object(tool, "run", side_effect=self.fake_command), patch("builtins.print"):
                tool.prepare(self.data, Path("node"))
                output = self.repo / "dist/index.js"
                before = output.read_bytes()
                output.write_text('// 用户误改编译产物', encoding="utf-8")
                tool.prepare(self.data, Path("node"))
        self.assertEqual(output.read_bytes(), before)

    def test_missing_map_and_declaration_trigger_rebuild(self):
        self.sources()
        def command(arguments, **kwargs):
            result = self.fake_command(arguments, **kwargs)
            if str(arguments[-1]).endswith("tsc"):
                for name in ("index.d.ts", "index.js.map"):
                    (self.repo / "dist" / name).write_text('// 模拟产物', encoding="utf-8")
            return result
        with patch.object(tool, "npm_cli", return_value=Path("npm-cli.js")), patch.object(tool, "require_stopped"):
            with patch.object(tool, "run", side_effect=command) as run, patch("builtins.print"):
                tool.prepare(self.data, Path("node"))
                for name in ("index.d.ts", "index.js.map"):
                    with self.subTest(name=name):
                        (self.repo / "dist" / name).unlink()
                        run.reset_mock()
                        tool.prepare(self.data, Path("node"))
                        self.assertTrue((self.repo / "dist" / name).is_file())
                        self.assertTrue(any("--noEmit" in call.args[0] for call in run.call_args_list))

    def test_legacy_cache_rebuilds_once_without_reinstalling(self):
        self.sources()
        with patch.object(tool, "npm_cli", return_value=Path("npm-cli.js")), patch.object(tool, "require_stopped"):
            with patch.object(tool, "run", side_effect=self.fake_command) as run, patch("builtins.print"):
                tool.prepare(self.data, Path("node"))
                file = self.repo / "node_modules/.telepi-windows-state.json"
                stamp = json.loads(file.read_text())
                del stamp["outputs"]
                file.write_text(json.dumps(stamp), encoding="utf-8")
                run.reset_mock()
                tool.prepare(self.data, Path("node"))
                self.assertTrue(any("--noEmit" in call.args[0] for call in run.call_args_list))
                self.assertFalse(any("ci" in call.args[0] for call in run.call_args_list))
                run.reset_mock()
                tool.prepare(self.data, Path("node"))
                self.assertEqual(run.call_count, 1)

    def test_successful_compiler_without_output_is_not_cached(self):
        self.sources()
        def command(arguments, **kwargs):
            if str(arguments[-1]).endswith("tsc"):
                return subprocess.CompletedProcess(arguments, 0)
            return self.fake_command(arguments, **kwargs)
        with patch.object(tool, "npm_cli", return_value=Path("npm-cli.js")), patch.object(tool, "require_stopped"):
            with patch.object(tool, "run", side_effect=command), patch("builtins.print"), self.assertRaises(RuntimeError):
                tool.prepare(self.data, Path("node"))
        self.assertFalse((self.repo / "node_modules/.telepi-windows-state.json").exists())

    def test_missing_output_does_not_rebuild_while_running(self):
        self.sources()
        with patch.object(tool, "npm_cli", return_value=Path("npm-cli.js")), patch.object(tool, "run", side_effect=self.fake_command), patch("builtins.print"):
            with patch.object(tool, "require_stopped"):
                tool.prepare(self.data, Path("node"))
            (self.repo / "dist/index.js").unlink()
            with patch.object(tool, "running", return_value=True), self.assertRaises(RuntimeError):
                tool.prepare(self.data, Path("node"))
        self.assertFalse((self.repo / "dist/index.js").exists())

    def test_missing_lock_does_not_install(self):
        with patch.object(tool, "run") as run, self.assertRaises(RuntimeError):
            tool.prepare(self.data, Path("node"))
        run.assert_not_called()

    def test_active_instance_refuses_dependency_update(self):
        self.sources()
        with patch.object(tool, "run", side_effect=self.fake_command) as run, patch.object(tool, "running", return_value=True):
            with self.assertRaises(RuntimeError):
                tool.prepare(self.data, Path("node"))
        self.assertEqual(run.call_count, 1)
        self.assertFalse((self.repo / "node_modules").exists())

    def test_failed_build_does_not_mark_success(self):
        self.sources()
        def fail(arguments, **kwargs):
            if "--noEmit" in arguments:
                raise subprocess.CalledProcessError(1, arguments)
            return self.fake_command(arguments, **kwargs)
        with patch.object(tool, "npm_cli", return_value=Path("npm-cli.js")), patch.object(tool, "require_stopped"):
            with patch.object(tool, "run", side_effect=fail), patch("builtins.print"), self.assertRaises(subprocess.CalledProcessError):
                tool.prepare(self.data, Path("node"))
        self.assertFalse((self.repo / "node_modules/.telepi-windows-state.json").exists())


class CloudTests(Fixture):
    def test_cancel_changes_no_cloud_or_local_config(self):
        old = self.config()
        with patch.object(tool, "require_stopped"), patch.object(tool, "telegram_call") as api:
            with patch("builtins.input", return_value="n"), patch("builtins.print"):
                tool.topics(self.data, Path("node"), "topics-enable")
        api.assert_not_called()
        self.assertEqual((self.data / "config.env").read_text(), old)

    def test_enable_and_managed_permission_are_explicit(self):
        self.config()
        before = {"has_topics_enabled": False, "allows_users_to_create_topics": True}
        after = {"has_topics_enabled": True, "allows_users_to_create_topics": False}
        with patch.object(tool, "require_stopped"), patch.object(tool, "telegram_call", side_effect=[before, True, after]) as api:
            with patch("builtins.input", return_value="y"), patch("builtins.print"):
                tool.topics(self.data, Path("node"), "topics-enable")
        self.assertEqual(api.call_args_list[1].args[1:], ("setMySettings", after))
        self.assertEqual(tool.read_config(self.data)["TELEPI_HISTORY_TOPICS"], "1")

    def test_already_configured_cloud_is_not_written_again(self):
        self.config("TELEPI_HISTORY_TOPICS=1\n")
        with patch.object(tool, "require_stopped"), patch.object(tool, "telegram_call", return_value={"has_topics_enabled": True, "allows_users_to_create_topics": False}) as api:
            with patch("builtins.input", return_value="y"), patch("builtins.print"):
                tool.topics(self.data, Path("node"), "topics-managed")
        self.assertEqual(api.call_count, 1)

    def test_enable_confirmation_describes_both_permission_changes(self):
        self.config()
        with patch.object(tool, "require_stopped"), patch.object(tool, "telegram_call") as api:
            with patch.object(tool, "confirm", return_value=False) as confirm, patch("builtins.print"):
                tool.topics(self.data, Path("node"), "topics-enable")
        prompt = confirm.call_args.args[0]
        self.assertIn("新建", prompt)
        self.assertIn("删除", prompt)
        self.assertIn("开启会话窗口", prompt)
        self.assertEqual(confirm.call_count, 1)
        api.assert_not_called()

    def test_managed_requires_local_mode_without_cloud_calls(self):
        before = self.config()
        with patch.object(tool, "telegram_call") as api, self.assertRaises(RuntimeError):
            tool.topics(self.data, Path("node"), "topics-managed")
        api.assert_not_called()
        self.assertEqual((self.data / "config.env").read_text(), before)

    def test_managed_requires_cloud_mode_and_does_not_enable_it(self):
        before = self.config("TELEPI_HISTORY_TOPICS=1\n")
        with patch.object(tool, "require_stopped"), patch.object(tool, "telegram_call", return_value={"has_topics_enabled": False}) as api:
            with patch("builtins.input", return_value="y"), patch("builtins.print"), self.assertRaises(RuntimeError):
                tool.topics(self.data, Path("node"), "topics-managed")
        self.assertEqual(api.call_count, 1)
        self.assertEqual(api.call_args.args[1], "getMe")
        self.assertEqual((self.data / "config.env").read_text(), before)

    def test_managed_changes_only_permission_and_never_writes_local_config(self):
        before = self.config("TELEPI_HISTORY_TOPICS=1\n# 保留已有配置\nPI_MODEL=test/model\n")
        me = {"has_topics_enabled": True, "allows_users_to_create_topics": True}
        after = {**me, "allows_users_to_create_topics": False}
        with patch.object(tool, "require_stopped"), patch.object(tool, "telegram_call", side_effect=[me, True, after]) as api:
            with patch.object(tool, "confirm", return_value=True) as confirm, patch.object(tool, "save_config") as save, patch("builtins.print"):
                tool.topics(self.data, Path("node"), "topics-managed")
        self.assertEqual(api.call_args_list[1].args[1:], ("setMySettings", {"allows_users_to_create_topics": False}))
        self.assertIn("新建", confirm.call_args.args[0])
        self.assertIn("删除", confirm.call_args.args[0])
        save.assert_not_called()
        self.assertEqual((self.data / "config.env").read_text(), before)

    def test_managed_cancel_does_not_read_or_write_cloud(self):
        before = self.config("TELEPI_HISTORY_TOPICS=1\n")
        with patch.object(tool, "require_stopped"), patch.object(tool, "telegram_call") as api:
            with patch("builtins.input", return_value="n"), patch("builtins.print"):
                tool.topics(self.data, Path("node"), "topics-managed")
        api.assert_not_called()
        self.assertEqual((self.data / "config.env").read_text(), before)

    def test_enable_rejects_readback_with_user_topics_still_enabled(self):
        before = self.config()
        me = {"has_topics_enabled": False, "allows_users_to_create_topics": True}
        after = {**me, "has_topics_enabled": True}
        with patch.object(tool, "require_stopped"), patch.object(tool, "telegram_call", side_effect=[me, True, after]):
            with patch("builtins.input", return_value="y"), patch("builtins.print"), self.assertRaises(RuntimeError):
                tool.topics(self.data, Path("node"), "topics-enable")
        self.assertEqual((self.data / "config.env").read_text(), before)

    def test_changed_identity_or_sidebar_is_not_accepted(self):
        for field, changed in (("id", 200), ("has_topic_sidebar", False)):
            with self.subTest(field=field):
                before = self.config()
                me = {"id": 100, "has_topic_sidebar": True, "has_topics_enabled": False, "allows_users_to_create_topics": True}
                after = {**me, "has_topics_enabled": True, "allows_users_to_create_topics": False, field: changed}
                with patch.object(tool, "require_stopped"), patch.object(tool, "telegram_call", side_effect=[me, True, after]):
                    with patch("builtins.input", return_value="y"), patch("builtins.print"), self.assertRaises(RuntimeError):
                        tool.topics(self.data, Path("node"), "topics-enable")
                self.assertEqual((self.data / "config.env").read_text(), before)

    def test_unconfirmed_cloud_write_does_not_save_or_retry(self):
        before = self.config()
        me = {"has_topics_enabled": False, "allows_users_to_create_topics": True}
        with patch.object(tool, "require_stopped"), patch.object(tool, "telegram_call", side_effect=[me, False]) as api:
            with patch("builtins.input", return_value="y"), patch("builtins.print"), self.assertRaises(RuntimeError):
                tool.topics(self.data, Path("node"), "topics-enable")
        self.assertEqual(api.call_count, 2)
        self.assertEqual((self.data / "config.env").read_text(), before)

    def test_invalid_bot_info_does_not_write(self):
        before = self.config()
        with patch.object(tool, "require_stopped"), patch.object(tool, "telegram_call", return_value=True) as api:
            with patch("builtins.input", return_value="y"), patch("builtins.print"), self.assertRaises(RuntimeError):
                tool.topics(self.data, Path("node"), "topics-enable")
        self.assertEqual(api.call_count, 1)
        self.assertEqual((self.data / "config.env").read_text(), before)

    def test_readonly_inspection_never_sets_cloud_flags(self):
        self.config()
        with patch.object(tool, "telegram_call", return_value={}) as api, patch("builtins.print"):
            tool.topics(self.data, Path("node"), "topics-check")
        self.assertEqual(api.call_args.args[1], "getMe")
        self.assertEqual(api.call_count, 1)

    def test_network_errors_hide_token_url(self):
        with patch.object(tool.urllib.request, "urlopen", side_effect=OSError("https://api.telegram.org/bot123:SECRET/getMe")):
            with self.assertRaises(RuntimeError) as error:
                tool.telegram_call("123:SECRET", "getMe", {})
        self.assertNotIn("SECRET", str(error.exception))

    def test_changed_config_during_cloud_call_not_overwritten(self):
        self.config("TELEPI_HISTORY_TOPICS=1\n")
        def call(token, method, arguments):
            (self.data / "config.env").write_text("USER_CHANGED", encoding="utf-8")
            return {"has_topics_enabled": True, "allows_users_to_create_topics": False}
        with patch.object(tool, "require_stopped"), patch.object(tool, "telegram_call", side_effect=call):
            with patch("builtins.input", return_value="y"), patch("builtins.print"), self.assertRaises(RuntimeError):
                tool.topics(self.data, Path("node"), "topics-managed")
        self.assertEqual((self.data / "config.env").read_text(), "USER_CHANGED")


class MenuAndPm2Tests(Fixture):
    def test_existing_config_menu_exits_without_installing(self):
        self.config()
        with patch("builtins.input", return_value="0"), patch("builtins.print"), patch.object(tool, "prepare") as prepare:
            tool.menu(self.data, Path("node"))
        prepare.assert_not_called()

    def test_first_run_guides_all_optional_steps(self):
        operations = []
        with patch.object(tool, "prepare", side_effect=lambda *args: operations.append("build")), patch.object(tool, "configure", side_effect=lambda *args: operations.append("configure") or True):
            with patch.object(tool, "login", side_effect=lambda *args: operations.append("login")), patch.object(tool, "topics", side_effect=lambda *args: operations.append("topics")):
                with patch.object(tool, "install_extensions", side_effect=lambda *args: operations.append("extensions")), patch.object(tool, "choose_start", side_effect=lambda *args: operations.append("start")):
                    with patch("builtins.input", return_value="y"), patch("builtins.print"):
                        self.assertTrue(tool.first_run(self.data, Path("node")))
        self.assertEqual(operations, ["build", "configure", "login", "topics", "extensions", "start"])

    def test_first_run_interruption_returns_to_menu_after_saved_config(self):
        def first(*args):
            self.config()
            raise KeyboardInterrupt()
        with patch.object(tool, "first_run", side_effect=first), patch("builtins.input", return_value="0"), patch("builtins.print"), patch.object(tool, "start") as start:
            tool.menu(self.data, Path("node"))
        start.assert_not_called()
        self.assertEqual(tool.read_config(self.data)["TELEGRAM_ALLOWED_USER_IDS"], "100")

    def test_first_run_optional_failure_does_not_restart_or_discard_config(self):
        def first(*args):
            self.config()
            raise RuntimeError("模拟云端配置失败")
        with patch.object(tool, "first_run", side_effect=first), patch("builtins.input", return_value="0"), patch("builtins.print"), patch.object(tool, "start") as start:
            tool.menu(self.data, Path("node"))
        start.assert_not_called()
        self.assertTrue((self.data / "config.env").is_file())

    def test_first_run_cancellation_stops_before_any_install(self):
        with patch("builtins.input", return_value="n"), patch("builtins.print"), patch.object(tool, "prepare") as prepare:
            self.assertFalse(tool.first_run(self.data, Path("node")))
        prepare.assert_not_called()

    def test_child_environment_drops_topic_mode_for_frontend_and_pm2(self):
        for pm2 in (False, True):
            for inherited in ("0", "1"):
                with self.subTest(pm2=pm2, inherited=inherited):
                    with patch.dict(os.environ, {"TELEPI_HISTORY_TOPICS": inherited}):
                        env = tool.child_env(self.data, pm2=pm2)
                    self.assertNotIn("TELEPI_HISTORY_TOPICS", env)
                    self.assertEqual(env["TELEPI_CONFIG"], str(self.data / "config.env"))

    def test_pm2_environment_drops_inherited_routing_and_preloads_isolation(self):
        inherited = {"PM2_DAEMON_RPC_PORT": "GLOBAL", "PM2_PID_FILE_PATH": "GLOBAL", "OVER_HOME": "GLOBAL", "NODE_OPTIONS": "--require UNTRUSTED", "pm_id": "0", "NODE_APP_INSTANCE": "0"}
        with patch.dict(os.environ, inherited):
            env = tool.child_env(self.data, pm2=True)
        for key in inherited.keys() - {"NODE_OPTIONS"}:
            self.assertNotIn(key, env)
        self.assertEqual(env["NODE_OPTIONS"], "--require " + json.dumps((self.repo / "scripts/windows/pm2-isolation.cjs").as_posix(), ensure_ascii=False))
        self.assertEqual(env["PM2_NO_INTERACTION"], "true")

    def test_missing_pm2_isolation_never_calls_pm2(self):
        with patch.object(tool, "run") as run, self.assertRaises(RuntimeError):
            tool.run_pm2(self.data, Path("node"), ["kill"])
        run.assert_not_called()

    def test_pm2_default_pipe_is_rejected_before_destructive_command(self):
        preload = self.repo / "scripts/windows/pm2-isolation.cjs"
        preload.parent.mkdir(parents=True)
        preload.write_text('// 测试入口', encoding="utf-8")
        report = {"home": str(self.data / "pm2-state"), "rpc": "default-rpc", "pub": "default-pub", "interactor": "default-interactor"}
        result = subprocess.CompletedProcess([], 0, stdout=json.dumps(report).encode())
        with patch.object(tool.sys, "platform", "win32"), patch.object(tool, "pm2_cli", return_value=self.repo / "node_modules/pm2/bin/pm2"):
            with patch.object(tool, "run", return_value=result) as run, self.assertRaises(RuntimeError):
                tool.run_pm2(self.data, Path("node"), ["kill"])
        self.assertEqual(run.call_count, 1)
        self.assertIn("--telepi-check-isolation", run.call_args.args[0])
        self.assertNotIn("kill", run.call_args.args[0])

    def test_pm2_client_and_daemon_must_have_identical_channels(self):
        preload = self.repo / "scripts/windows/pm2-isolation.cjs"
        preload.parent.mkdir(parents=True)
        preload.write_text('// 测试入口', encoding="utf-8")
        def report(label):
            value = {"home": str(self.data / "pm2-state"), **{key: r"\\.\pipe\telepi-" + label + "-" + key for key in ("rpc", "pub", "interactor")}}
            return subprocess.CompletedProcess([], 0, stdout=json.dumps(value).encode())
        with patch.object(tool.sys, "platform", "win32"), patch.object(tool, "pm2_cli", return_value=self.repo / "node_modules/pm2/bin/pm2"):
            with patch.object(tool, "run", side_effect=[report("client"), report("daemon")]) as run, self.assertRaises(RuntimeError):
                tool.run_pm2(self.data, Path("node"), ["kill"])
        self.assertEqual(run.call_count, 2)
        self.assertFalse(any("kill" in call.args[0] for call in run.call_args_list))

    def test_pm2_environment_excludes_secret_and_isolates_state(self):
        with patch.dict(os.environ, {"PM2_HOME": "GLOBAL", "OPENAI_API_KEY": "FAKE", "TELEGRAM_BOT_TOKEN": "FAKE", "PRIVATE_PASSWORD": "FAKE"}):
            env = tool.child_env(self.data, pm2=True)
        self.assertEqual(env["PM2_HOME"], str(self.data / "pm2-state"))
        for key in ("OPENAI_API_KEY", "TELEGRAM_BOT_TOKEN", "PRIVATE_PASSWORD"):
            self.assertNotIn(key, env)

    def test_pm2_config_contains_no_secret_and_references_current_repo(self):
        self.config()
        file = tool.pm2_config(self.data, Path("node"))
        self.assertFalse(file.is_relative_to(self.repo))
        text = file.read_text(encoding="utf-8")
        self.assertNotIn("123:TEST_ONLY", text)
        self.assertIn("runtime.mjs", text)
        data = json.loads(text.split("module.exports = ", 1)[1].removesuffix(";\n"))
        app = data["apps"][0]
        self.assertEqual(app["instances"], 1)
        self.assertEqual(app["env"]["TELEPI_DATA_DIR"], str(self.data))
        self.assertEqual(app["max_restarts"], 5)

    def test_restart_cancel_does_not_stop_or_start(self):
        with patch("builtins.input", return_value="n"), patch.object(tool, "run_pm2") as pm2:
            tool.manage_pm2(self.data, Path("node"), "pm2-restart")
        pm2.assert_not_called()

    def test_start_refuses_existing_foreground_instance(self):
        with patch.object(tool, "running", return_value=True), patch.object(tool, "prepare") as prepare:
            with self.assertRaises(RuntimeError):
                tool.start(self.data, Path("node"), background=True)
        prepare.assert_not_called()

    def test_pm2_does_not_fall_back_to_global(self):
        with patch.object(tool.shutil, "which", return_value="global-pm2") as which:
            with self.assertRaises(RuntimeError):
                tool.pm2_cli()
        which.assert_not_called()


@unittest.skipUnless(shutil.which("node") and (ROOT / "dist/pi-command-catalog.js").is_file(), "命令检查需要 Node 和当前构建")
class CommandCheckTests(unittest.TestCase):
    def test_commands_only_uses_isolated_profile_and_does_not_install_missing_packages(self):
        with tempfile.TemporaryDirectory() as temporary:
            base = Path(temporary)
            agent = base / "agent"
            workspace = base / "workspace"
            agent.mkdir()
            workspace.mkdir()
            auth = agent / "auth.json"
            auth.write_text("本测试故意使用无效 JSON, 不应读取认证", encoding="utf-8")
            (agent / "settings.json").write_text(json.dumps({"packages": ["npm:telepi-command-check-missing-test-only@0.0.0"]}), encoding="utf-8")
            env = {key: value for key, value in os.environ.items() if key.upper() in {"PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"}}
            env["PI_CODING_AGENT_DIR"] = str(agent)
            env["PI_OFFLINE"] = "0"
            result = subprocess.run([shutil.which("node"), str(ROOT / "scripts/windows/verify.mjs"), str(workspace), "--commands-only"], cwd=workspace, env=env, text=True, encoding="utf-8", capture_output=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("Pi SDK: 1.7.", result.stdout)
            self.assertIn("已跳过认证和模型目录检查", result.stdout)
            self.assertIn("本地扩展可加载: 0 个", result.stdout)
            self.assertNotIn("当前认证可用:", result.stdout)
            self.assertEqual(auth.read_text(encoding="utf-8"), "本测试故意使用无效 JSON, 不应读取认证")
            self.assertFalse((agent / "sessions").exists())
            self.assertFalse((agent / "npm/node_modules/telepi-command-check-missing-test-only").exists())


@unittest.skipUnless(shutil.which("node"), "进程锁测试需要 Node")
class RuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        base = Path(self.temp.name)
        self.repo = base / "repo"
        self.data = base / "outside"
        self.data.mkdir()
        self.script = self.repo / "scripts/windows/runtime.mjs"
        self.script.parent.mkdir(parents=True)
        self.script.write_bytes((ROOT / "scripts/windows/runtime.mjs").read_bytes())
        (self.repo / "package.json").write_text('{"type":"module"}', encoding="utf-8")
        (self.repo / "dist").mkdir()
        (self.repo / "dist/index.js").write_text(
            'import fs from "node:fs"; export async function startBot() { fs.writeFileSync("probe.json", JSON.stringify({config:process.env.TELEPI_CONFIG,token:process.env.TELEGRAM_BOT_TOKEN,session:process.env.PI_SESSION_PATH,topics:process.env.TELEPI_HISTORY_TOPICS})); setInterval(() => {}, 1000); }', encoding="utf-8")
        (self.data / "config.env").write_text('TELEGRAM_BOT_TOKEN=1:LOCAL_FAKE', encoding="utf-8")
        self.env = {**os.environ, "TELEPI_DATA_DIR": str(self.data), "TELEGRAM_BOT_TOKEN": "DO_NOT_INHERIT", "PI_SESSION_PATH": "DO_NOT_INHERIT", "TELEPI_HISTORY_TOPICS": "0"}

    def spawn(self):
        process = subprocess.Popen([shutil.which("node"), str(self.script)], env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        def stop():
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=10)
        self.addCleanup(stop)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and not (self.data / "probe.json").exists():
            if process.poll() is not None:
                self.fail("测试入口意外退出")
            time.sleep(0.05)
        self.assertTrue((self.data / "probe.json").exists())
        return process

    def test_runtime_clears_inherited_credentials_and_uses_external_config(self):
        self.spawn()
        result = json.loads((self.data / "probe.json").read_text(encoding="utf-8"))
        self.assertEqual(result, {"config": str(self.data / "config.env")})

    def test_active_lock_refuses_second_process_and_stale_lock_is_recovered(self):
        process = self.spawn()
        status = subprocess.run([shutil.which("node"), str(self.script), "--lock-status"], env=self.env, capture_output=True)
        self.assertEqual(status.returncode, 3)
        duplicate = subprocess.run([shutil.which("node"), str(self.script)], env=self.env, capture_output=True)
        self.assertNotEqual(duplicate.returncode, 0)
        process.terminate()
        process.wait(timeout=10)
        status = subprocess.run([shutil.which("node"), str(self.script), "--lock-status"], env=self.env, capture_output=True)
        self.assertEqual(status.returncode, 0)
        self.assertFalse((self.data / "instance-lock.json").exists())

    def test_config_inside_repo_is_rejected_before_importing_bot(self):
        env = {**self.env, "TELEPI_DATA_DIR": str(self.repo / "private")}
        result = subprocess.run([shutil.which("node"), str(self.script)], env=env, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.repo / "private/probe.json").exists())


if __name__ == "__main__":
    unittest.main()
