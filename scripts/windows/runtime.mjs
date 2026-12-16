// 前台和 PM2 共用本目录源码, 只读取仓库外的配置, 不下载或修改源码
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, openSync, closeSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const requestedData = path.resolve(process.env.TELEPI_DATA_DIR || path.join(homedir(), ".config", "telepi"));
const data = existsSync(requestedData) ? realpathSync(requestedData) : requestedData;
const relative = path.relative(repo, data);
if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
  throw new Error("运行数据目录必须位于源码仓库之外");
}
const lockPath = path.join(data, "instance-lock.json");

function readLock() {
  if (!existsSync(lockPath)) return undefined;
  const stat = lstatSync(lockPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error("进程锁异常, 请人工检查");
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  if (!Number.isSafeInteger(lock.pid) || lock.pid <= 0 || typeof lock.nonce !== "string") throw new Error("进程锁格式异常");
  return lock;
}
function running(lock) {
  if (!lock) return false;
  try { process.kill(lock.pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; throw new Error("无法确认旧进程状态, 拒绝重复启动"); }
}
function clear(lock) {
  if (readLock()?.nonce === lock.nonce) unlinkSync(lockPath);
}

const previous = readLock();
if (running(previous)) {
  if (process.argv.includes("--lock-status")) process.exit(3);
  throw new Error("此数据目录已有运行进程, 请先停止旧实例");
}
if (previous) clear(previous);
if (process.argv.includes("--lock-status")) process.exit(0);

const config = path.join(data, "config.env");
if (!existsSync(config)) throw new Error("缺少本机 config.env, 请先运行统一配置入口");
mkdirSync(data, { recursive: true });
const own = { pid: process.pid, nonce: randomUUID() };
const descriptor = openSync(lockPath, "wx", 0o600);
try { writeFileSync(descriptor, JSON.stringify(own)); } finally { closeSync(descriptor); }
process.on("exit", () => { try { clear(own); } catch { /* 清理失败保留锁, 后续启动须核对进程 */ } });
for (const key of ["TELEGRAM_API_ROOT", "TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_IDS", "TELEPI_WORKSPACE", "PI_MODEL", "PI_SESSION_PATH", "TELEPI_COMPAT_SDK_ENTRY", "TELEPI_HISTORY_TOPICS"]) delete process.env[key];
process.env.TELEPI_CONFIG = config;
process.env.TELEPI_INSTANCE_NONCE = own.nonce;
process.chdir(data);
const { startBot } = await import("../../dist/index.js");
await startBot();
