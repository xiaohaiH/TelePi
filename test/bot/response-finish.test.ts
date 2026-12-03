import { describe, it, expect, vi } from "vitest";
import { createPromptHandler } from "../../src/bot/prompt-handler.js";

// 用可控网络延迟复现晚到的预览编辑, 不连接 Telegram 或模型
describe("回复收尾与中止按钮", () => {
  for (const mode of ["success", "error", "late-error"]) it(`${mode}: 等待预览和最终发送完成再清按钮`, async () => {
    vi.useFakeTimers();
    let releaseEdit = () => {};
    let releaseFinal = () => {};
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    let resolvePrompt = () => {};
    let rejectPrompt: (error: Error) => void = () => {};
    const pendingPrompt = new Promise<void>((resolve, reject) => { resolvePrompt = resolve; rejectPrompt = reject; });
    let callbacks: any;
    let flow: Promise<void> | undefined;
    const order: string[] = [];
    const api = {
      sendMessage: vi.fn(async () => ({ message_id: 10 })),
      sendChatAction: vi.fn(async () => true),
      editMessageReplyMarkup: vi.fn(async () => { order.push("clear"); return true; }),
      editMessageText: vi.fn(async (_chat, _id, _text, options) => {
        if (options.reply_markup) {
          order.push("preview-start");
          await new Promise<void>(resolve => { releaseEdit = resolve; });
          order.push("preview-end");
        } else { order.push("final-edit"); await new Promise<void>(resolve => { releaseFinal = resolve; }); }
        return true;
      }),
    };
    const service = { bindExtensions: vi.fn(async () => {}), subscribe: (value: any) => { callbacks = value; return () => {}; }, prompt: () => pendingPrompt };
    const handle = createPromptHandler({
      bot: { api, token: "1:fake" } as any, toolVerbosity: "none", editDebounceMs: 10, typingIntervalMs: 1000,
      isBusy: () => false, ensureActiveSession: async () => service as any,
      taskRunner: { tryStartPrompt: (_target: any, _text: string, run: () => Promise<void>) => { flow = run(); return "started"; } } as any,
      syncChatScopedCommands: async () => {}, refreshChatScopedCommands: async () => {}, extensionDialogs: {} as any, sendBusyReply: async () => {},
    });
    try {
      await handle({ api } as any, { chatId: 100 }, "测试");
      await vi.advanceTimersByTimeAsync(0);
      callbacks.onTextDelta("第一段");
      await vi.advanceTimersByTimeAsync(0);
      callbacks.onTextDelta("第二段");
      await vi.advanceTimersByTimeAsync(11);
      expect(order).toEqual(["preview-start"]);
      if (mode !== "error") callbacks.onAgentEnd();
      if (mode === "success") resolvePrompt(); else rejectPrompt(new Error("模拟失败"));
      await vi.advanceTimersByTimeAsync(0);
      expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
      releaseEdit();
      let settled = false;
      void flow!.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(order.at(-1)).toBe("final-edit");
      expect(settled).toBe(false);
      expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
      releaseFinal();
      await flow;
      expect(order).toEqual(["preview-start", "preview-end", "final-edit", "clear"]);
      expect(api.editMessageReplyMarkup.mock.calls[0]).toBeDefined();
      await vi.advanceTimersByTimeAsync(5000);
      expect(order.at(-1)).toBe("clear");
    } finally { releaseEdit(); resolvePrompt(); await vi.advanceTimersByTimeAsync(0); releaseFinal(); await flow; errorLog.mockRestore(); vi.useRealTimers(); }
  });
});
