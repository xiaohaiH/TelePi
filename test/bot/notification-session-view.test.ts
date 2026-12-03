import { describe, it, expect, vi } from "vitest";
import { notificationSessionAction, parseNotificationSessionAction, registerNotificationSessionView } from "../../src/bot/notification-session-view.js";
import { sessionNotificationKey } from "../../src/bot/task-notification-settings.js";
import { sendTaskCompletion } from "../../src/bot/task-completion.js";

const key = sessionNotificationKey("session-A");
function fixture(show: ((ctx: any, target: any) => Promise<void>) | undefined = vi.fn(async () => {})) {
  let handler: (ctx: any) => Promise<void> = async () => {};
  const api = { sendMessage: vi.fn(async () => ({ message_id: 1 })) };
  registerNotificationSessionView({ api, callbackQuery: (_pattern: RegExp, run: any) => { handler = run; } } as any, show);
  const ctx = () => ({ chat: { id: 100, type: "private" }, from: { id: 100 }, callbackQuery: { data: notificationSessionAction({ threadId: 42, sessionKey: key })!, message: { chat: { id: 100 }, message_id: 10 } }, answerCallbackQuery: vi.fn(async () => true) });
  return { api, handler, ctx, show };
}

describe("通知原会话记录回调", () => {
  it("编码完整会话键和原话题, 不编码路径或其他聊天, 最大值也不超过 64 字节", () => {
    for (const threadId of [1, 42, Number.MAX_SAFE_INTEGER]) for (const refresh of [undefined, true]) {
      const target = { threadId, sessionKey: key, ...(refresh ? { refresh: true } : {}) };
      const action = notificationSessionAction(target)!;
      expect(Buffer.byteLength(action)).toBeLessThanOrEqual(64);
      expect(parseNotificationSessionAction(action)).toEqual(target);
    }
    for (const threadId of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) expect(notificationSessionAction({ threadId, sessionKey: key })).toBeUndefined();
    for (const action of [`nr_042_${key}`, `nr_9999999999999999_${key}`, "nr_42_/private/file.jsonl", "nr_42_short"]) expect(parseNotificationSessionAction(action)).toBeUndefined();
  });

  it("点击只调用原会话展示, 明确不会自动跳页, 成功不在主聊天重复发送历史", async () => {
    const f = fixture(); const ctx = f.ctx();
    await f.handler(ctx);
    expect(f.show).toHaveBeenCalledExactlyOnceWith(ctx, { threadId: 42, sessionKey: key });
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "已有窗口直接复用, 不重复发送历史; 请从话题列表进入" });
    expect(f.api.sendMessage).not.toHaveBeenCalled();
  });

  it("只有显式刷新按钮传入 refresh, 不与默认复用混淆", async () => {
    const f = fixture(); const ctx = f.ctx();
    ctx.callbackQuery.data = notificationSessionAction({ threadId: 42, sessionKey: key, refresh: true })!;
    await f.handler(ctx);
    expect(f.show).toHaveBeenCalledExactlyOnceWith(ctx, { threadId: 42, sessionKey: key, refresh: true });
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "正在原话题刷新历史, 请从话题列表查看; 不会自动切页" });
  });

  it("跨聊天、群聊、非本人或没有原消息的按钮不读取历史", async () => {
    const f = fixture();
    const contexts = [f.ctx(), f.ctx(), f.ctx(), f.ctx()];
    contexts[0].callbackQuery.message.chat.id = 200;
    contexts[1].chat.type = "group";
    contexts[2].from.id = 999;
    (contexts[3].callbackQuery as any).message = undefined;
    for (const ctx of contexts) await f.handler(ctx);
    expect(f.show).not.toHaveBeenCalled(); expect(f.api.sendMessage).not.toHaveBeenCalled();
  });

  it("回调确认过期仍可安全完成一次展示", async () => {
    const f = fixture(); const ctx = f.ctx();
    ctx.answerCallbackQuery.mockRejectedValueOnce(new Error("query too old"));
    await f.handler(ctx);
    expect(f.show).toHaveBeenCalledTimes(1);
    expect(f.api.sendMessage).not.toHaveBeenCalled();
  });

  it("并发重复点击不会重复展示, 完成后释放等待状态", async () => {
    let release = () => {};
    const show = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const f = fixture(show);
    const first = f.handler(f.ctx());
    await new Promise(resolve => setImmediate(resolve));
    const second = f.ctx(); second.callbackQuery.data = notificationSessionAction({ threadId: 42, sessionKey: key, refresh: true })!; await f.handler(second);
    expect(show).toHaveBeenCalledTimes(1);
    expect(second.answerCallbackQuery).toHaveBeenCalledWith({ text: "正在显示会话记录, 请稍后" });
    release(); await first;
    show.mockImplementationOnce(async () => {});
    await f.handler(f.ctx()); expect(show).toHaveBeenCalledTimes(2);
  });

  it("失败说明不泄露原始异常、路径或凭据, 不把历史回退到主聊天", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const f = fixture(vi.fn(async () => { throw new Error("PRIVATE_TOKEN /private/session.jsonl"); }));
      await f.handler(f.ctx());
      const [chat, text] = f.api.sendMessage.mock.calls[0] as any[];
      expect(chat).toBe(100); expect(text).toContain("诊断码");
      expect(text).toContain("未将历史发到主聊天");
      expect(text).not.toContain("PRIVATE_TOKEN"); expect(JSON.stringify(log.mock.calls)).not.toContain("PRIVATE_TOKEN");
      expect(f.show).toHaveBeenCalledTimes(1);
    } finally { log.mockRestore(); }
  });

  it("未接入展示依赖时不伪造跳转或创建新会话", async () => {
    const f = fixture();
    let handler: any;
    registerNotificationSessionView({ api: f.api, callbackQuery: (_pattern: RegExp, run: any) => { handler = run; } } as any);
    const ctx = f.ctx(); await handler(ctx);
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: "当前未启用记录入口, 请在原话题使用 /history" });
    expect(f.api.sendMessage).not.toHaveBeenCalled();
  });

  it("没有原话题或会话身份时不显示记录按钮, 所有通知均不生成 URL", async () => {
    for (const [threadId, sessionId] of [[undefined, "A"], [42, undefined], [0, "A"], [42, "A"]] as const) {
      const api = { sendMessage: vi.fn(async () => ({ message_id: 1 })) };
      await sendTaskCompletion(api as any, { chatId: 100, messageThreadId: threadId }, { question: "问题", reply: "回复", sessionId }, "test_bot");
      const keyboard = (api.sendMessage.mock.calls[0] as any[])[2].reply_markup.inline_keyboard.flat();
      expect(keyboard.some((button: any) => "url" in button)).toBe(false);
      expect(keyboard.some((button: any) => button.text === "查看会话")).toBe(threadId === 42 && sessionId !== undefined);
    }
  });
});
