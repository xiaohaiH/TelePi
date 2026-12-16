import { Bot } from "grammy";
import { describe, expect, it, vi } from "vitest";
import { HealthMonitor } from "../../src/health.js";
import { registerHealthControls } from "../../src/bot/health-controls.js";

function fixture() {
  const calls: Array<{ method: string; payload: any }> = [];
  const bot = new Bot("1:test", { botInfo: { id: 1, is_bot: true, first_name: "Test", username: "test_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } });
  bot.api.config.use(async (_previous, method, payload) => {
    calls.push({ method, payload });
    return { ok: true, result: method === "sendMessage" ? { message_id: calls.length, chat: { id: 100, type: "private" }, text: (payload as any).text } : true } as any;
  });
  bot.use(async (ctx, next) => { if (ctx.from?.id === 100) await next(); });
  const info = { model: "provider/model", sessionId: "session-one" };
  const service = { hasActiveSession: () => true, getInfo: () => info, isStreaming: () => false, probeModel: vi.fn(async () => "ok") };
  const getSession = vi.fn(() => service as any);
  const isBusy = vi.fn(() => false);
  const health = new HealthMonitor();
  registerHealthControls(bot, health, { getSession, isBusy });
  let id = 0;
  const command = (thread = 7, user = 100) => bot.handleUpdate({ update_id: ++id, message: { message_id: id, date: 0,
    chat: { id: 100, type: "private" }, from: { id: user, is_bot: false, first_name: "User" }, message_thread_id: thread,
    text: "/health", entities: [{ type: "bot_command", offset: 0, length: 7 }] } } as any);
  const callback = (data: string, thread = 7, user = 100) => bot.handleUpdate({ update_id: ++id, callback_query: {
    id: String(id), chat_instance: "test", from: { id: user, is_bot: false, first_name: "User" }, data,
    message: { message_id: 1, date: 0, chat: { id: 100, type: "private" }, message_thread_id: thread } } } as any);
  const probeButton = () => calls.find(v => v.method === "sendMessage")!.payload.reply_markup.inline_keyboard[1][0].callback_data;
  return { health, calls, service, info, getSession, isBusy, command, callback, probeButton };
}

describe("/health 固定运维入口", () => {
  it("查看和刷新不调用模型, 回复保持原话题", async () => {
    const f = fixture();
    await f.command(); await f.callback("health_refresh");
    expect(f.service.probeModel).not.toHaveBeenCalled();
    const messages = f.calls.filter(c => c.method === "sendMessage");
    expect(messages).toHaveLength(2);
    expect(messages.every(c => c.payload.message_thread_id === 7)).toBe(true);
    expect(messages[0].payload.text).toContain("未实时验证");
    await f.health.close();
  });
  it("没有会话也能查询, 不创建会话或模型", async () => {
    const f = fixture(); f.getSession.mockReturnValue(undefined);
    await f.command();
    const message = f.calls.find(c => c.method === "sendMessage")!.payload;
    expect(message.reply_markup.inline_keyboard).toHaveLength(1);
    expect(f.service.probeModel).not.toHaveBeenCalled();
    await f.health.close();
  });
  it("手动点击才探测, 按钮只能用一次且不串话题", async () => {
    const f = fixture(); await f.command(); const button = f.probeButton();
    await f.callback(button, 8);
    expect(f.service.probeModel).not.toHaveBeenCalled();
    await f.callback(button);
    await vi.waitFor(() => expect(f.health.snapshot().probes[0]?.code).toBe("ok"));
    await f.callback(button);
    expect(f.service.probeModel).toHaveBeenCalledTimes(1);
    expect(f.calls.filter(c => c.method === "sendMessage").every(c => c.payload.message_thread_id === 7)).toBe(true);
    await f.health.close();
  });
  it("其他用户不能查看或使用探测按钮", async () => {
    const f = fixture(); await f.command(7, 101); expect(f.calls).toEqual([]);
    await f.command(); await f.callback(f.probeButton(), 7, 101);
    expect(f.service.probeModel).not.toHaveBeenCalled();
    await f.health.close();
  });
  it("模型变化或忙碌时不收费探测", async () => {
    const f = fixture(); await f.command(); const old = f.probeButton();
    f.info.model = "provider/other"; await f.callback(old);
    expect(f.service.probeModel).not.toHaveBeenCalled();
    f.calls.length = 0; await f.command(); f.isBusy.mockReturnValue(true);
    await f.callback(f.probeButton());
    await vi.waitFor(() => expect(f.health.snapshot().probes[0]?.code).toBe("busy"));
    expect(f.service.probeModel).not.toHaveBeenCalled();
    await f.health.close();
  });
  it("等待探测不会阻塞刷新状态", async () => {
    const f = fixture();
    let finish!: (code: string) => void;
    f.service.probeModel.mockImplementation(() => new Promise(r => { finish = r; }));
    await f.command(); await f.callback(f.probeButton());
    await f.callback("health_refresh");
    expect(f.calls.filter(c => c.method === "sendMessage")).toHaveLength(2);
    finish("ok");
    await vi.waitFor(() => expect(f.health.snapshot().probes[0]?.code).toBe("ok"));
    await f.health.close();
  });
});
