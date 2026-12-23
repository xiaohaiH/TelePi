# Repository Guidelines

## 通用开发规范

- 所有代码注释和文档字符串必须使用中文, 代码标识符、接口名及必要的技术名称保持原样
- 开发中编写的注释、文档和提交说明使用英文符号, 顿号(、)例外; 末尾不加句号

## Project Structure & Module Organization
`src/` contains the runtime code. The main entrypoints remain `src/index.ts`, `src/cli.ts`, and `src/bot.ts`, while larger subsystems now live in focused subdirectories: `src/bot/` holds Telegram transport/rendering/state/prompt helpers plus grouped command handlers under `src/bot/commands/`, and `src/install/` holds installed-mode config, extension, launchd, and shared install helpers. Core session/model/voice logic still lives in top-level modules such as `src/pi-session.ts`, `src/model-scope.ts`, `src/tree.ts`, and `src/voice.ts`. `test/` mirrors that structure: top-level integration suites such as `test/bot.test.ts`, `test/install.test.ts`, and `test/pi-session.test.ts` are backed by focused unit suites under `test/bot/`. Integration assets live beside the app: `extensions/telepi-handoff.ts` for Pi CLI hand-off, `launchd/com.telepi.plist` for macOS service setup, and `Dockerfile` plus `docker-compose.yml` for containerized runs.

## Build, Test, and Development Commands
Use `npm install` to install dependencies. `npm run dev` starts TelePi with `tsx` against `src/index.ts` for local development. `npm run build` compiles TypeScript into `dist/`. `npm start` runs the built app from `dist/index.js`. `npm test` runs the Vitest suite once, and `npm run test:coverage` enforces coverage thresholds. For Docker, use `docker compose up --build` after creating `.env`.

## Operational Commands
For the installed macOS `launchd` flow, rebuild from the repo root with `npm run build`. Restart the installed bot with `launchctl kickstart -k gui/$UID/com.telepi`. Check installed-mode status with `node dist/cli.js status` (or `telepi status` when the global CLI is on `PATH`). Installed-mode logs live under `~/Library/Logs/TelePi/`.

## Coding Style & Naming Conventions
This project uses strict TypeScript with ESM modules. Follow the existing style: 2-space indentation, double quotes, semicolons, and explicit `.js` import suffixes in TypeScript source. Prefer small, focused modules in `src/` and keep filenames lowercase with hyphens only when already established, for example `pi-session.ts` and `model-scope.ts`. Export named functions and types where practical; avoid default exports unless there is a clear single entrypoint.

## Testing Guidelines
Tests use Vitest with `globals: true` and the pattern `test/**/*.test.ts`. Add or update tests alongside behavior changes, especially for bot command/callback flows, prompt streaming, install/setup behavior, parsing, formatting, session flow, and voice fallback logic. Prefer small unit suites in `test/bot/` or other focused folders when extracting helpers, and keep `test/bot.test.ts` and `test/install.test.ts` as regression-heavy integration coverage. Coverage thresholds are enforced at 85% for lines, functions, and statements and 75% for branches; `src/index.ts` and `src/install.ts` are excluded from coverage accounting because they mainly act as orchestration/facade entrypoints.

## Commit & Pull Request Guidelines
Recent history favors short imperative subjects, usually Conventional Commit style: `fix: support switching TelePi sessions by id`, `feat(docker): allow user npm global installs`. Prefer `feat`, `fix`, and optional scopes when useful. PRs should explain the user-visible change, note any config or deployment impact (`.env`, Docker, `launchd`), link related issues, and include screenshots or chat transcripts when Telegram UX changes.

## Security & Configuration Tips
Keep secrets in `.env`; never commit bot tokens or Pi auth files. `TELEGRAM_ALLOWED_USER_IDS` is required and should stay narrowly scoped. In Docker, preserve the read-only mounts for `~/.pi/agent/auth.json` and `settings.json`, and treat `/workspace` as the only writable agent workspace.

## Windows 源码维护与验证

- `src/` 是功能的唯一实现来源, 不新增源码注入补丁、旧版模块基线或单独补丁包
- Windows 统一入口是 `telepi.bat`, 引导逻辑位于 `scripts/windows/`, Python 3.11+ 仅使用标准库
- 启动入口不下载源码、不执行 Git 操作、不改写 package.json 或 package-lock.json, 依赖安装使用 npm ci
- 凭据、配置、日志、会话和 PM2 状态必须放在仓库外, 不复制当前电脑的私有数据或专属脚本
- 新增注释、文档字符串和交互说明用中文及英文格式标点, 机器接口名不翻译
- 变更交互时补充模拟输入测试, 运行 `python -B -X utf8 -W error -m unittest discover -s test/windows -v`
- 功能变更同时维护 src、test、docs/windows.md 和必要的启动逻辑, 不再维护外部安装工具的补丁链
- 不把模拟 API、编译或进程 online 当成 Telegram 手机端验证, 记录本次真实执行结果
- 用户未明确要求提交时不自行 commit, 用户禁止推送时不得 push, 不改远程配置、不清理用户改动
- 为生成代码而写的 `test` 文件或计划, 不应该纳入 .git 中, 只有是功能/流程的测试或文档才需要保留; 临时辅助测试放在 `.local/tests/`, 实施计划放在 `.local/plans/`, 两者均不纳入 Git 或 Docker 构建上下文
- 本项目 TelePi 与同目录下的 `pi-notify`、`pi-ask-user` 必须统一版本号. 任一项目升级发布时, 三个项目一起升级并发布, 需求整理和发布计划必须同时列出三个包. 执行前明确确认共同版本、registry 和三个目标包名: `@xiaohaih/telepi`、`@xiaohaih/pi-notify`、`@xiaohaih/pi-ask-user`. 分别遵守各仓库规范并验证测试、打包清单及凭据排除情况; 联动发布不等于授权 Git 提交、推送或 GitHub Release

## 发布边界

此 fork 使用自有 npm 包名 `@xiaohaih/telepi`, 允许向该包名发布, 不再设为 private. 禁止发布到原上游包名, 发布前核对包名、版本、registry、打包清单和本机凭据排除情况. 实际 npm 发布须明确确认目标和版本, 不因允许发布就自动执行 npm publish. `.github/workflows/release.yml` 目前仍仅手动构建并上传构建产物, 不自动发布 npm 或 GitHub Release. 允许 npm 发布不等于授权 Git 提交或推送. 原上游发布说明位于 `docs/npm-trusted-publishing.md`, 仅供历史参考
