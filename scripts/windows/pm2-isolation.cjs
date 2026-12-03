// PM2 7.1.2 在 Windows 上固定管道名, 此适配层只调整内存中的路径工厂, 不修改依赖源码
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");

function canonicalHome(home) {
  if (!home || !path.isAbsolute(home)) throw new Error("PM2_HOME 必须是明确的绝对路径");
  let existing = path.resolve(home);
  const missing = [];
  while (!fs.existsSync(existing)) {
    missing.unshift(path.basename(existing));
    const parent = path.dirname(existing);
    if (parent === existing) throw new Error("无法确认 PM2 状态目录");
    existing = parent;
  }
  const resolved = path.join(fs.realpathSync(existing), ...missing);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function ownerIdentity() {
  if (process.platform !== "win32") return String(process.getuid());
  const systemRoot = process.env.SystemRoot || "C:/Windows";
  const text = execFileSync(path.join(systemRoot, "System32/whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true, timeout: 10000 });
  const sid = /\bS-1-[0-9-]+\b/.exec(text)?.[0];
  if (!sid) throw new Error("无法确认 PM2 所属用户, 拒绝连接");
  return sid;
}

function install(pm2Root) {
  const metadata = JSON.parse(fs.readFileSync(path.join(pm2Root, "package.json"), "utf8"));
  if (metadata.name !== "pm2" || metadata.version !== "7.1.2") throw new Error("PM2 版本未通过通信隔离验证, 拒绝连接");
  if (process.env.OVER_HOME) throw new Error("不接受继承的 OVER_HOME, 拒绝连接");
  const home = canonicalHome(process.env.PM2_HOME);
  const factoryPath = require.resolve(path.join(pm2Root, "paths.js"));
  const original = require(factoryPath);
  if (original.telepiIsolationHome === home) return original(process.env.PM2_HOME);
  if (require.cache[require.resolve(path.join(pm2Root, "constants.js"))]) throw new Error("PM2 已初始化, 无法保证通信隔离");
  const digest = crypto.createHash("sha256").update(ownerIdentity() + "\0" + home).digest("hex");
  const prefix = `\\\\.\\pipe\\telepi-${digest}`;
  const isolated = function (requestedHome) {
    if (canonicalHome(requestedHome || process.env.PM2_HOME) !== home) throw new Error("PM2 状态目录与通信命名空间不符, 拒绝连接");
    const result = original(requestedHome);
    if (canonicalHome(result.PM2_HOME) !== home) throw new Error("PM2 返回了其他状态目录, 拒绝连接");
    if (process.platform === "win32") {
      result.DAEMON_RPC_PORT = `${prefix}-rpc`;
      result.DAEMON_PUB_PORT = `${prefix}-pub`;
      result.INTERACTOR_RPC_PORT = `${prefix}-interactor`;
    } else {
      result.DAEMON_RPC_PORT = path.join(home, "rpc.sock");
      result.DAEMON_PUB_PORT = path.join(home, "pub.sock");
      result.INTERACTOR_RPC_PORT = path.join(home, "interactor.sock");
    }
    return result;
  };
  isolated.telepiIsolationHome = home;
  require.cache[factoryPath].exports = isolated;
  return isolated(process.env.PM2_HOME);
}

module.exports = { canonicalHome, install };

// 客户端和它启动的守护进程都经 NODE_OPTIONS 加载, 普通应用和子工具不接入 PM2
const entry = process.argv[1];
if (entry) {
  const root = path.resolve(path.dirname(entry), "..");
  const packageFile = path.join(root, "package.json");
  if (["pm2", "Daemon.js"].includes(path.basename(entry)) && fs.existsSync(packageFile)) {
    const metadata = JSON.parse(fs.readFileSync(packageFile, "utf8"));
    if (metadata.name === "pm2") {
      const scoped = install(root);
      if (process.argv.includes("--telepi-check-isolation")) {
        console.log(JSON.stringify({ home: canonicalHome(scoped.PM2_HOME), rpc: scoped.DAEMON_RPC_PORT, pub: scoped.DAEMON_PUB_PORT, interactor: scoped.INTERACTOR_RPC_PORT }));
        process.exit(0);
      }
    }
  }
}
if (process.argv.includes("--telepi-check-isolation")) throw new Error("无法确认 PM2 隔离入口, 拒绝连接");
