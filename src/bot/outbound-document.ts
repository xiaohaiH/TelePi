import { InputFile, type Api } from "grammy";
import type { DocumentSender } from "../telegram-file-tool.js";

/** 目标由已鉴权的提示处理器绑定, 上传不执行自动重试, 不暴露含 Token 的底层错误 */
export function createDocumentSender(
  api: Pick<Api, "sendDocument">,
  target: { chatId: number | string; messageThreadId?: number },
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
    } catch {
      // 网络中断时服务端可能已接收, 不能声称确定未发送或自动补发
      throw new Error("附件上传失败或送达状态未知, 请先检查当前聊天, 不要自动重复发送");
    }
  };
}
