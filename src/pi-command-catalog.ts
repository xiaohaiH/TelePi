import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { getPackageDir } from "@earendil-works/pi-coding-agent";

export interface PiBuiltinCommand {
  name: string;
  description: string;
  argumentHint?: string;
}

// SDK 未从公共入口导出内置目录, 通过已解析的本地包定位, 不读取全局 Pi 或下载命令
export const PI_SDK_ENTRY = typeof import.meta.resolve === "function"
  ? import.meta.resolve("@earendil-works/pi-coding-agent")
  : pathToFileURL(path.join(getPackageDir(), "dist/index.js")).href;
export const PI_SDK_ROOT = fileURLToPath(new URL("../", PI_SDK_ENTRY));
const metadata = await import(new URL("./core/slash-commands.js", PI_SDK_ENTRY).href);
if (!Array.isArray(metadata.BUILTIN_SLASH_COMMANDS) || !metadata.BUILTIN_SLASH_COMMANDS.every(
  (item: PiBuiltinCommand) => item && typeof item.name === "string" && typeof item.description === "string",
)) throw new Error("无法读取当前 Pi SDK 的内置命令目录, 请检查 SDK 兼容性");

export const PI_BUILTIN_COMMANDS: readonly PiBuiltinCommand[] = Object.freeze(
  metadata.BUILTIN_SLASH_COMMANDS.map((item: PiBuiltinCommand) => Object.freeze({ ...item })),
);
export const PI_BUILTIN_NAMES: ReadonlySet<string> = new Set(PI_BUILTIN_COMMANDS.map(item => item.name));

/** 终端或敏感外发操作不假装可在 Telegram 中执行 */
export const PI_LOCAL_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  "login", "logout", "trust", "share", "bug", "hotkeys", "quit", "mcp", "llama", "figma-auth",
]);
export function isPiLocalOnlyCommand(name: string): boolean { return PI_LOCAL_ONLY_COMMANDS.has(name.replace(/:\d+$/, "")); }
export const PI_SESSION_REPLACING_COMMANDS: ReadonlySet<string> = new Set(["new", "tree", "fork", "clone", "import"]);
export function isPiBuiltinCommand(name: string): boolean { return PI_BUILTIN_NAMES.has(name); }
