import { describe, it, expect, vi } from "vitest";
import { spawn } from "node:child_process";
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: vi.fn(),
}));
import { sendTaskCompletion } from "../../src/bot/task-completion.js";
import { createPromptHandler } from "../../src/bot/prompt-handler.js";
import { subscribeToSession } from "../../src/pi-session.js";
import { sessionNotificationKey } from "../../src/bot/task-notification-settings.js";
import { notificationSessionAction } from "../../src/bot/notification-session-view.js";

describe("任务完成通知", () => {
  it("完成只发送 TG 提醒, 成功或失败都不启动桌面通知进程", async () => {
    vi.mocked(spawn).mockClear();
    const api = { sendMessage: vi.fn(async () => ({})) };
    await sendTaskCompletion(api as any, { chatId: 100 }, { question: "问题", reply: "回复" });
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    const failed = { sendMessage: vi.fn(async () => { throw new Error("TG failed"); }) };
    await expect(sendTaskCompletion(failed as any, { chatId: 100 }, { question: "问题", reply: "回复" })).rejects.toThrow("TG failed");
    expect(failed.sendMessage).toHaveBeenCalledTimes(1);
    expect(spawn).not.toHaveBeenCalled();
  });
  it("主聊天通知提供真实记录回调, 不再生成话题跳转 URL", async () => {
    const api = { sendMessage: vi.fn(async () => ({ message_id: 1 })) };
    await sendTaskCompletion(api as any, { chatId: 100, messageThreadId: 42 }, { question: "本轮问题<原样>", reply: "本轮回复第一行\n第二行\n第三行", sessionId: "session-A" }, "test_bot");
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    const [chat, text, options] = api.sendMessage.mock.calls[0] as any[];
    expect(chat).toBe(100);
    expect(text).toBe("✅ 本轮问题<原样>\n本轮回复第一行\n第二行…");
    expect(text).not.toContain("ID:");
    expect(options.reply_markup.inline_keyboard.flat().at(-1).callback_data).toBe(`tn_s_inherit_${sessionNotificationKey("session-A")}_n`);
    expect(options.reply_markup.inline_keyboard.flat().some((button: any) => button.callback_data === `tn_g_off_${sessionNotificationKey("session-A")}_n`)).toBe(true);
    expect(options).not.toHaveProperty("message_thread_id");
    expect(options).not.toHaveProperty("reply_parameters");
    expect(options).not.toHaveProperty("parse_mode");
    expect(options).not.toHaveProperty("disable_notification");
    expect(options.reply_markup.inline_keyboard[0][0].callback_data).toBe(notificationSessionAction({ threadId: 42, sessionKey: sessionNotificationKey("session-A") }));
    expect(options.reply_markup.inline_keyboard[0][0].text).toBe("查看会话");
    expect(options.reply_markup.inline_keyboard[1][0].text).toBe("刷新历史");
    expect(options.reply_markup.inline_keyboard[1][0].callback_data).toBe(notificationSessionAction({ threadId: 42, sessionKey: sessionNotificationKey("session-A"), refresh: true }));
    expect(options.reply_markup.inline_keyboard.flat().some((button: any) => "url" in button)).toBe(false);
  });

  it("底层 agent_end 不触发完成, settled 提供正常或错误状态", () => {
    let event: (event: any) => void = () => {};
    const onAgentEnd = vi.fn();
    const onTaskSettled = vi.fn();
    subscribeToSession({ subscribe: (fn: any) => { event = fn; return () => {}; } } as any, { onAgentEnd, onTaskSettled } as any);
    event({ type: "agent_end" });
    expect(onTaskSettled).not.toHaveBeenCalled();
    event({ type: "message_end", message: { role: "assistant", stopReason: "error" } });
    event({ type: "agent_settled", aborted: false });
    expect(onTaskSettled).toHaveBeenLastCalledWith({ aborted: false, failed: true });
    event({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
    event({ type: "agent_settled", aborted: true });
    expect(onTaskSettled).toHaveBeenLastCalledWith({ aborted: true, failed: false });
    event({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "不应出现在通知" }, { type: "text", text: "最终回复" }] } });
    event({ type: "agent_settled", aborted: false });
    expect(onTaskSettled).toHaveBeenLastCalledWith({ aborted: false, failed: false, reply: "最终回复" });
    expect(onAgentEnd).toHaveBeenCalledTimes(3);
  });

  for (const mode of ["success", "aborted", "failed", "prompt-error", "send-error", "notice-error", "command"]) {
    it(`${mode}: 正文送达后才通知, 失败不重试不回退`, async () => {
      const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
      let callbacks: any;
      let flow: Promise<void> | undefined;
      const order: string[] = [];
      const api = {
        sendChatAction: vi.fn(async () => true),
        editMessageReplyMarkup: vi.fn(async () => true),
        editMessageText: vi.fn(async () => { order.push("正文"); return true; }),
        sendMessage: vi.fn(async (_chat: number, text: string, options: any) => {
          if (options.message_thread_id === undefined) {
            order.push("通知");
            expect(options).not.toHaveProperty("message_thread_id");
            if (mode === "notice-error") throw new Error("模拟通知失败");
          } else {
            order.push("正文");
            expect(options.message_thread_id).toBe(42);
            if (mode === "send-error") throw new Error("模拟正文发送失败");
          }
          return { message_id: 10 };
        }),
      };
      let currentSession = "s";
      const service = {
        bindExtensions: vi.fn(async () => {}),
        subscribe: (value: any) => { callbacks = value; return () => {}; },
        getInfo: () => ({ workspace: "C:/test", sessionId: currentSession }),
        prompt: async () => {
          if (mode === "prompt-error") throw new Error("模拟任务失败");
          if (mode === "command") return;
          callbacks.onTaskSettled({ aborted: mode === "aborted", failed: mode === "failed", reply: "这是本轮最终回复" });
          callbacks.onAgentEnd();
          // 重复的 settled 不能导致重复发送通知
          callbacks.onAgentEnd();
          currentSession = "changed-after-run";
        },
      };
      const handle = createPromptHandler({
        bot: { api, token: "1:fake", botInfo: { username: "test_bot" } } as any,
        toolVerbosity: "none", editDebounceMs: 10, typingIntervalMs: 10000, showThinking: () => false,
        isBusy: () => false, ensureActiveSession: async () => service as any,
        taskRunner: { tryStartPrompt: (_target: any, _text: string, run: () => Promise<void>) => { flow = run(); return "started"; } } as any,
        syncChatScopedCommands: async () => {}, refreshChatScopedCommands: async () => {}, extensionDialogs: {} as any, sendBusyReply: async () => {},
      });
      try {
        await handle({ api } as any, { chatId: 100, messageThreadId: 42 }, "测试");
        await flow;
        const notices = api.sendMessage.mock.calls.filter(([, , options]) => options.message_thread_id === undefined);
        if (notices.length) {
          expect(notices[0][1]).toBe("✅ 测试\n这是本轮最终回复");
          expect(notices[0][2].reply_markup.inline_keyboard.flat().at(-1).callback_data).toBe(`tn_s_inherit_${sessionNotificationKey("s")}_n`);
        }
        expect(notices.length).toBe(mode === "success" || mode === "notice-error" ? 1 : 0);
        if (notices.length) expect(order).toEqual(["正文", "通知"]);
      } finally { errorLog.mockRestore(); }
    });
  }
});
