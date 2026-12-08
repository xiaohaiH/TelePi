import defaults = require("./telegram-defaults.json");

export const DEFAULT_TELEGRAM_API_ROOT = defaults.apiRoot;

/** 统一校验服务根地址, 允许反向代理前缀, 错误不回显配置中的敏感信息 */
export function resolveTelegramApiRoot(value?: string): string {
  const root = value?.trim() || DEFAULT_TELEGRAM_API_ROOT;
  try {
    const url = new URL(root);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error();
    }
    return url.toString().replace(/\/+$/, "");
  } catch {
    throw new Error("TELEGRAM_API_ROOT 必须是无凭据、查询参数和片段的 HTTP(S) 服务根地址");
  }
}

/** 仅拼接 HTTP 文件路径, 本地模式的绝对路径需要单独配置共享文件访问 */
export function telegramFileUrl(token: string, filePath: string, apiRoot?: string): string {
  if (/^(?:[/\\]|[a-z]:|[a-z][a-z0-9+.-]*:)/i.test(filePath) ||
      filePath.includes("\\") || filePath.split("/").some(part => part === ".." || part === ".")) {
    throw new Error("不支持 Telegram 返回的本地绝对路径或非相对文件路径, 请配置兼容的文件下载服务");
  }
  return `${resolveTelegramApiRoot(apiRoot)}/file/bot${token}/${filePath.split("/").map(encodeURIComponent).join("/")}`;
}
