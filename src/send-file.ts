import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Api } from "grammy";
import { resolveTelegramApiRoot } from "./telegram-api.js";
import { snapshotFile } from "./telegram-file-tool.js";
import { createDocumentSender, UploadTooLargeError } from "./bot/outbound-document.js";

/** 运维补发仅限配置中白名单用户的私聊, 不启动轮询, 需显式确认文件哈希 */
export async function sendPrivateFile(args: string[]) {
  if (args.length !== 4) throw new Error("用法: send-file <config.env> <白名单私聊用户ID> <本机文件> <确认SHA256>");
  const [configPath, chatId, filename, expectedHash] = args;
  const config: Record<string, string> = {};
  for (const line of (await readFile(configPath, "utf8")).replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const match = /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) config[match[1]] = match[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  if (!/^[1-9][0-9]*$/.test(chatId) || !Number.isSafeInteger(Number(chatId)) ||
      !config.TELEGRAM_ALLOWED_USER_IDS?.split(",").map(value => value.trim()).includes(chatId)) {
    throw new Error("只允许发送到配置白名单用户的私聊");
  }
  if (!/^[0-9]+:[A-Za-z0-9_-]+$/.test(config.TELEGRAM_BOT_TOKEN ?? "")) throw new Error("配置中缺少有效 Token");
  const file = await snapshotFile(filename, process.cwd());
  if (!/^[a-f0-9]{64}$/i.test(expectedHash) || file.sha256 !== expectedHash.toLowerCase()) {
    throw new Error("必须显式提供并核对文件 SHA-256, 未发送");
  }
  // 独立 API 无重试插件, 不与正在运行的机器人竞争 getUpdates
  const result = await createDocumentSender(new Api(config.TELEGRAM_BOT_TOKEN, { timeoutSeconds: 60, apiRoot: resolveTelegramApiRoot(config.TELEGRAM_API_ROOT) }), { chatId })(file);
  return { ...result, filename: file.filename, bytes: file.bytes, sha256: file.sha256 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  sendPrivateFile(process.argv.slice(2)).then(result => console.log(JSON.stringify(result))).catch((error) => {
    console.error(error instanceof UploadTooLargeError ? error.message : "附件发送失败或送达状态未知. 检查配置、白名单、文件路径/哈希和聊天收件情况, 不要自动重发. 底层错误已隐藏");
    process.exitCode = 1;
  });
}
