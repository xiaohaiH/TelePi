import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const MAX_SEND_BYTES = 20 * 1024 * 1024;
export interface FileSnapshot {
  filename: string;
  bytes: number;
  sha256: string;
  data: Buffer;
}
export type DocumentSender = (file: FileSnapshot, signal?: AbortSignal) => Promise<{ messageId: number }>;
const senders = new WeakMap<object, DocumentSender>();

/** 每个提示只绑定当前会话的接收目标, 结束后撤销, 不接受模型指定聊天 ID */
export async function withDocumentSender<T>(
  sessionManager: object, sender: DocumentSender | undefined, work: () => Promise<T>,
): Promise<T> {
  if (senders.has(sessionManager)) throw new Error("附件发送上下文正在使用中");
  if (sender) senders.set(sessionManager, sender);
  try { return await work(); }
  finally { if (sender) senders.delete(sessionManager); }
}

/** 有限快照固定确认和上传的字节, 拒绝 URL、特殊文件和末级链接 */
export async function snapshotFile(input: string, cwd: string): Promise<FileSnapshot> {
  if (!input || /[\x00-\x1f]/.test(input) || /^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
    throw new Error("请提供本机普通文件路径, 不接受网址");
  }
  const requested = path.resolve(cwd, input);
  const info = await lstat(requested);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("只能发送普通文件, 不支持链接或目录");
  if (info.size > MAX_SEND_BYTES) throw new Error("附件超过 20 MiB 上限");
  const resolved = await realpath(requested);
  const file = await open(resolved, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size > MAX_SEND_BYTES || before.ino !== info.ino || before.dev !== info.dev) {
      throw new Error("文件已变化或不受支持");
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    while (true) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_SEND_BYTES + 1 - bytes));
      const read = await file.read(chunk, 0, chunk.length, null);
      if (read.bytesRead === 0) break;
      bytes += read.bytesRead;
      if (bytes > MAX_SEND_BYTES) throw new Error("附件超过 20 MiB 上限");
      chunks.push(chunk.subarray(0, read.bytesRead));
    }
    const after = await file.stat();
    if (bytes !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new Error("读取期间文件变化, 请稍后重新选择");
    }
    if (bytes === 0) throw new Error("不能发送空文件");
    const filename = path.basename(requested).replace(/[<>:"/\\|?*\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "_").slice(-180);
    const data = Buffer.concat(chunks, bytes);
    return { filename, bytes, data, sha256: createHash("sha256").update(data).digest("hex") };
  } finally { await file.close(); }
}

/** 注册真正的附件工具, 文本路径或 Markdown 链接不会触发上传 */
export function createTelegramFileExtension() {
  return (pi: ExtensionAPI) => {
    pi.registerTool(defineTool({
      name: "telegram_send_file",
      label: "发送 Telegram 附件",
      description: "仅在用户要求发送文件时使用. 将本机普通文件作为真正的 Telegram 附件发送到当前聊天/话题, 最多 20 MiB. 每次必须由用户按钮确认. 不接受聊天 ID, 不自动重试, 不应发送凭据或私钥. 只有成功结果才能声称已发送",
      parameters: Type.Object({ path: Type.String({ description: "待发送本机文件的绝对路径或相对当前工作目录的路径" }) }),
      async execute(_id, params, signal, _update, ctx) {
        const sender = senders.get(ctx.sessionManager);
        if (!sender || !ctx.hasUI) throw new Error("当前会话没有附件发送或确认通道, 未发送");
        signal?.throwIfAborted();
        let snapshot: FileSnapshot;
        try { snapshot = await snapshotFile(params.path, ctx.cwd); }
        catch { throw new Error("无法读取附件: 请检查路径、普通文件类型和 20 MiB 上限, 未发送"); }
        const approved = await ctx.ui.confirm("发送附件到当前 Telegram 聊天?",
          `${snapshot.filename}\n${snapshot.bytes} 字节\nSHA-256: ${snapshot.sha256}\n请确认这是你要求的文件, 不含凭据或私钥. 取消或超时均不发送`, { signal, timeout: 60_000 });
        if (!approved) return { content: [{ type: "text", text: "已取消或确认超时, 未发送附件" }], details: { sent: false } };
        signal?.throwIfAborted();
        const result = await sender(snapshot, signal);
        return {
          content: [{ type: "text", text: `Telegram 已接收附件: ${snapshot.filename} (${snapshot.bytes} 字节), messageId=${result.messageId}, SHA-256=${snapshot.sha256}` }],
          details: { sent: true, filename: snapshot.filename, bytes: snapshot.bytes, sha256: snapshot.sha256, messageId: result.messageId },
        };
      },
    }));
  };
}
