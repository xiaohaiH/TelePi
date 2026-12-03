import { describe, expect, it, vi } from "vitest";
import { Bot } from "grammy";
import { registerUnboundSessionWindowGuard, UNBOUND_SESSION_WINDOW_NOTICE } from "../../src/bot/unbound-session-window.js";

function fixture(enabled = true, associated = false) {
  const bot = new Bot("123:LOCAL_TEST");
  (bot as any).botInfo = { id: 5, is_bot: true, first_name: "Test", username: "test_bot" };
  const calls: Array<{ method: string; data: any }> = [];
  const isAssociated = vi.fn(() => associated);
  const downstream = vi.fn();
  bot.api.config.use(async (_prev, method, data) => {
    calls.push({ method, data });
    return { ok: true, result: true } as any;
  });
  registerUnboundSessionWindowGuard(bot, { enabled, isAssociated });
  bot.use(() => { downstream(); });
  const update = (text: string, topic: number | undefined = 99, type = "private", command = false) => ({
    update_id: 1,
    message: {
      message_id: 1, date: 0, chat: { id: 100, type }, from: { id: 100, is_bot: false, first_name: "Test" }, text,
      ...(topic === undefined ? {} : { message_thread_id: topic }),
      ...(command ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] } : {}),
    },
  }) as any;
  return { bot, calls, isAssociated, downstream, update };
}

describe("未关联私聊窗口保护", () => {
  it("未关联文字只提示, 不进入后续命令、模型或附件处理", async () => {
    const f = fixture();
    await f.bot.handleUpdate(f.update("继续之前的任务"));
    expect(f.downstream).not.toHaveBeenCalled();
    expect(f.isAssociated).toHaveBeenCalledWith({ chatId: 100, messageThreadId: 99 }, 5);
    expect(f.calls).toEqual([{ method: "sendMessage", data: { chat_id: 100, text: UNBOUND_SESSION_WINDOW_NOTICE, message_thread_id: 99 } }]);
  });

  it("已关联窗口继续原处理链", async () => {
    const f = fixture(true, true);
    await f.bot.handleUpdate(f.update("继续"));
    expect(f.downstream).toHaveBeenCalledOnce();
    expect(f.calls).toEqual([]);
  });

  it("根聊天与群组话题不适用私聊窗口保护", async () => {
    const f = fixture();
    const root = f.update("主聊天");
    delete root.message.message_thread_id;
    await f.bot.handleUpdate(root);
    await f.bot.handleUpdate(f.update("群组任务", 99, "supergroup"));
    expect(f.downstream).toHaveBeenCalledTimes(2);
    expect(f.isAssociated).not.toHaveBeenCalled();
    expect(f.calls).toEqual([]);
  });

  it("窗口模式关闭时保持原有普通话题流程", async () => {
    const f = fixture(false);
    await f.bot.handleUpdate(f.update("普通任务"));
    expect(f.downstream).toHaveBeenCalledOnce();
    expect(f.isAssociated).not.toHaveBeenCalled();
  });

  it.each(["/sessions", "/sessions --search 项目", "/sessions@test_bot", "/resume", "/resume --search 项目", "/resume@test_bot"])("真实的会话选择命令可通过: %s", async text => {
    const f = fixture();
    await f.bot.handleUpdate(f.update(text, 99, "private", true));
    expect(f.downstream).toHaveBeenCalledOnce();
    expect(f.calls).toEqual([]);
  });

  it.each(["/sessions", "/sessionsXYZ", "/resume", "/resumeXYZ"])("没有命令实体的文本不能借导航绕过: %s", async text => {
    const f = fixture();
    await f.bot.handleUpdate(f.update(text));
    expect(f.downstream).not.toHaveBeenCalled();
    expect(f.calls[0].data.text).toBe(UNBOUND_SESSION_WINDOW_NOTICE);
  });

  it.each(["/new", "/switch previous", "/clone", "/fork", "/import file.jsonl", "/sessions@other_bot", "/resume@other_bot"])("其他命令不能借导航绕过: %s", async text => {
    const f = fixture();
    await f.bot.handleUpdate(f.update(text, 99, "private", true));
    expect(f.downstream).not.toHaveBeenCalled();
    expect(f.calls[0].data.text).toBe(UNBOUND_SESSION_WINDOW_NOTICE);
  });

  it("读取关联失败时保持拦截, 不猜测或传递异常", async () => {
    const f = fixture();
    f.isAssociated.mockImplementation(() => { throw new Error("内部数据不可读"); });
    await f.bot.handleUpdate(f.update("任务"));
    expect(f.downstream).not.toHaveBeenCalled();
    expect(f.calls[0].data.text).toBe(UNBOUND_SESSION_WINDOW_NOTICE);
  });

  it("提示发送失败也不会继续处理任务", async () => {
    const f = fixture();
    f.bot.api.config.use(async () => { throw new Error("不应展示的 API 错误"); });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await f.bot.handleUpdate(f.update("任务"));
      expect(f.downstream).not.toHaveBeenCalled();
      expect(warning).toHaveBeenCalledWith("无法关联会话提示发送失败, 本条未提交模型或下载附件");
    } finally { warning.mockRestore(); }
  });
});
