import { InputFile, type Api } from "grammy";
import type { DocumentSender } from "../telegram-file-tool.js";

export class UploadTooLargeError extends Error {
  constructor(apiType: "cloud" | "local") {
    super(`Telegram 拒绝上传: 文件超过服务端大小上限 (${apiType === "local" ? "2000 MB, 约 2 GB" : "50 MB"}). 请缩小文件或分卷后重新确认发送`);
  }
}

/** 目标由已鉴权的提示处理器绑定, 自建服务须显式声明本地模式, 不按地址猜测 */
export function createDocumentSender(
  api: Pick<Api, "sendDocument">,
  target: { chatId: number | string; messageThreadId?: number },
  apiType: "cloud" | "local" = "cloud",
): DocumentSender {
  return async (file, signal) => {
    signal?.throwIfAborted();
    try {
      const message = await api.sendDocument(target.chatId, new InputFile(file.data, file.filename), {
        ...(target.messageThreadId === undefined ? {} : { message_thread_id: target.messageThreadId }),
        caption: `${file.filename}\n${file.bytes} bytes\nSHA-256: ${file.sha256}`,
      // grammy 的声明沿用旧 AbortSignal 类型, 运行时按标准事件接口兼容 Node 信号
      }, signal as unknown as Parameters<Api["sendDocument"]>[3]);
      return { messageId: message.message_id };
    } catch (error) {
      const failure = error as { error_code?: number; description?: string } | undefined;
      if (failure && ((failure.error_code === 413) ||
          (failure.error_code === 400 && /^(?:Bad Request: )?(?:file is too (?:big|large)|request entity too large|payload too large)\.?$/i.test(failure.description ?? "")))) {
        throw new UploadTooLargeError(apiType);
      }
      // 网络中断时服务端可能已接收, 不能声称确定未发送或自动补发
      throw new Error("附件上传失败或送达状态未知, 请先检查当前聊天, 不要自动重复发送");
    }
  };
}
