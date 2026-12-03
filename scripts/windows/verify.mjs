// 只检查当前检出的构建、扩展和模型目录, 不轮询 Telegram 或提交模型任务
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, getAgentDir, ModelRuntime, SettingsManager } from "../../node_modules/@earendil-works/pi-coding-agent/dist/index.js";
import { createReloadingCredentialStore } from "../../dist/reloading-credential-store.js";
import { PI_BUILTIN_COMMANDS, PI_LOCAL_ONLY_COMMANDS } from "../../dist/pi-command-catalog.js";
import { PI_TELEGRAM_ADAPTERS } from "../../dist/bot/pi-builtin-commands.js";

const repo = path.resolve(fileURLToPath(new URL("../../", import.meta.url)));
const commandsOnly = process.argv.slice(3).includes("--commands-only");
// 检查流程不静默补装扩展; 模型认证检查也可显式跳过, 避免触发凭据刷新
process.env.PI_OFFLINE = "1";
await import("../../dist/cli.js");
const manifest = JSON.parse(readFileSync(path.join(repo, "node_modules/@earendil-works/pi-coding-agent/package.json"), "utf8"));
console.log(`Pi SDK: ${manifest.version}, 当前仓库入口可加载`);
const unsupported = PI_BUILTIN_COMMANDS.filter(command => !PI_TELEGRAM_ADAPTERS.has(command.name) && !PI_LOCAL_ONLY_COMMANDS.has(command.name));
console.log(`Pi 内置命令: ${PI_BUILTIN_COMMANDS.length} 个, Telegram 适配 ${PI_BUILTIN_COMMANDS.filter(command => PI_TELEGRAM_ADAPTERS.has(command.name)).length} 个, 本机处理 ${PI_BUILTIN_COMMANDS.filter(command => PI_LOCAL_ONLY_COMMANDS.has(command.name)).length} 个`);
if (unsupported.length) { console.error(`尚未分类: ${unsupported.map(command => `/${command.name}`).join(", ")}`); process.exitCode = 1; }
console.log("离线只检查本地可解析资源, 缺失包不补装; 扩展安装和授权请在本机确认");
const agentDir = getAgentDir();
const workspace = path.resolve(process.argv[2]);
const loader = new DefaultResourceLoader({ cwd: workspace, agentDir, settingsManager: SettingsManager.create(workspace, agentDir) });
await loader.reload();
const extensions = loader.getExtensions();
if (extensions.errors.length) {
  console.error(`扩展加载失败: ${extensions.errors.length} 个, 请在本机 Pi 中排查, 未提交任务`);
  process.exitCode = 1;
} else console.log(`本地扩展可加载: ${extensions.extensions.length} 个, 不代表配置齐备、授权或实际操作成功`);
const commands = extensions.extensions.flatMap(extension => [...extension.commands.keys()]);
console.log(`扩展静态注册命令: ${commands.length} 个${commands.length ? ` (${commands.map(name => `/${name}`).join(", ")})` : ""}, 重名解析和实际参数以会话 /commands 为准`);
if (commandsOnly) console.log("已跳过认证和模型目录检查, 未初始化会话或提交模型任务");
else {
const authPath = path.join(agentDir, "auth.json");
const options = { modelsPath: path.join(agentDir, "models.json"), allowModelNetwork: false };
if (existsSync(authPath)) options.credentials = await createReloadingCredentialStore(authPath);
const runtime = await ModelRuntime.create(options);
const models = await runtime.getAvailable();
console.log(`模型目录: ${runtime.getModels().length} 个, 当前认证可用: ${models.length} 个`);
for (const model of models.slice(0, 50)) console.log(`  ${model.provider}/${model.id}`);
if (models.length > 50) console.log("仅显示前 50 个, 完整列表请在 Pi 或 Telegram 中查看");
if (!models.length) console.log("请从统一入口完成 Pi 登录或按文档配置 API Key");
}
console.log("本地检查结束, 尚未验证 Telegram 连接、模型回复和客户端实际显示");
