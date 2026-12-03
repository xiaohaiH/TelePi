import { describe, it, expect, vi } from "vitest";
import { Bot } from "grammy";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPrivateHistoryTopics } from "../../src/bot/private-history-topics.js";
import { historySessionKey } from "../../src/bot/session-history.js";

function fixture(dir: string, enabled = true, sourceThreadId?: number) {
  const info = { sessionId: "session-a", sessionFile: "/private/path/a.jsonl", workspace: "/workspace" };
  const getBranch = vi.fn(() => [
    { id: "a", type: "message", message: { role: "system", content: "SYSTEM_PRIVATE" } },
    { id: "leaf", type: "message", message: { role: "user", content: "VISIBLE_TEXT".repeat(350) } },
  ]);
  let leaf = "leaf";
  const service = { hasActiveSession: () => true, getInfo: () => info, getSession: () => ({ sessionManager: { getBranch, getLeafId: () => leaf } }) };
  const api: Array<{ method: string; data: any; responseId?: number }> = [];
  const fallback = vi.fn();
  let active = true;
  const bot = new Bot("12345:fake");
  const me = { id: 5, is_bot: true, first_name: "Test", username: "test_bot", has_topics_enabled: true };
  (bot as any).botInfo = me;
  let id = 20;
  bot.api.config.use(async (_prev, method, data) => {
    const call = { method, data, responseId: undefined as number | undefined };
    api.push(call);
    if (method === "getMe") return { ok: true, result: me } as any;
    if (method === "createForumTopic") return { ok: true, result: { message_thread_id: 42, name: "只读历史" } } as any;
    if (method === "sendMessage") { call.responseId = ++id; return { ok: true, result: { message_id: id, chat: { id: data.chat_id, type: "private" }, text: data.text } } as any; }
    return { ok: true, result: true } as any;
  });
  bot.use(async (ctx, next) => { if (ctx.from?.id === 100 || ctx.from?.id === 200) await next(); });
  const getExistingSession = vi.fn(target => active && target.chatId === 100 && target.messageThreadId === sourceThreadId ? service as any : undefined);
  const controller = createPrivateHistoryTopics({ bot, enabled, stateDir: dir, getExistingSession });
  const sessionsCommand = vi.fn(async () => {});
  bot.command("sessions", sessionsCommand);
  bot.on("message", fallback);
  const update = (text: string, thread?: number, chat = 100) => ({ update_id: ++id, message: { message_id: ++id, date: 0, chat: { id: chat, type: "private" }, from: { id: chat, first_name: "Test", is_bot: false }, text, ...(text.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] } : {}), ...(thread === undefined ? {} : { message_thread_id: thread }) } } as any);
  const callback = (data: string, thread?: number, chat = 100, messageId = 10) => ({ update_id: ++id, callback_query: { id: "cb", chat_instance: "instance", from: { id: chat, first_name: "Test", is_bot: false }, data, message: { message_id: messageId, date: 0, chat: { id: chat, type: "private" }, ...(thread === undefined ? {} : { message_thread_id: thread }), reply_markup: { inline_keyboard: [[{ text: "查看聊天记录", callback_data: `hist_open_${historySessionKey(info)}` }]] } } } } as any);
  return { bot, api, info, service, fallback, sessionsCommand, getExistingSession, update, callback, controller, getBranch, me, setLeaf: (value: string) => { leaf = value; }, switchAway: () => { active = false; } };
}

describe("原生交互私聊会话窗口", () => {
  async function run(test: (dir: string) => Promise<void>) {
    const dir = mkdtempSync(path.join(tmpdir(), "telepi-topics-test-"));
    try { await test(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  it("首次准备话题并给原生链接, 不发送内部内容或保存会话路径", () => run(async dir => {
    const f = fixture(dir);
    await f.bot.handleUpdate(f.callback(`hist_open_${historySessionKey(f.info)}`));
    expect(f.api.filter(v => v.method === "createForumTopic")).toHaveLength(1);
    const title = f.api.find(v => v.method === "createForumTopic")!.data.name;
    expect(title).toContain("VISIBLE_TEXT");
    expect(title).not.toContain(f.info.sessionId);
    expect(title).not.toContain(historySessionKey(f.info).slice(0, 6));
    const messages = f.api.filter(v => v.method === "sendMessage");
    expect(messages[0].data.message_thread_id).toBe(42);
    expect(messages[0].data.text).toContain("VISIBLE_TEXT");
    expect(messages[0].data.text).not.toContain("SYSTEM_PRIVATE");
    expect(messages.at(-1)!.data.reply_markup.inline_keyboard[0][0].url).toBe("https://t.me/test_bot/42");
    const state = readFileSync(path.join(dir, "private-history-topics-5.json"), "utf8");
    expect(state).not.toContain("/private/path"); expect(state).not.toContain("VISIBLE_TEXT");
    expect(f.fallback).not.toHaveBeenCalled(); f.controller.close();
  }));
  it("重复打开只更新同一预览, 不反复创建话题或追加历史消息", () => run(async dir => {
    const f = fixture(dir);
    await f.bot.handleUpdate(f.update("/history")); await f.bot.handleUpdate(f.update("/history"));
    expect(f.api.filter(v => v.method === "createForumTopic")).toHaveLength(1);
    expect(f.api.filter(v => v.method === "sendMessage" && v.data.message_thread_id === 42)).toHaveLength(1);
    expect(f.api.some(v => v.method === "editMessageText" && v.data.parse_mode === "HTML")).toBe(true);
    expect(f.api.filter(v => v.method === "editForumTopic").at(-1)!.data.name).toContain("workspace");
  }));
  it("服务端确认旧预览被删除后可重新建立, 网络不确定不重发", () => run(async dir => {
    const f = fixture(dir); await f.bot.handleUpdate(f.update("/history"));
    let missing = true;
    f.bot.api.config.use(async (previous, method, data, signal) => {
      if (method === "editMessageText" && missing) { missing = false; return { ok: false, error_code: 400, description: "Bad Request: message to edit not found" } as any; }
      return previous(method, data, signal);
    });
    await f.bot.handleUpdate(f.update("/history"));
    expect(f.api.filter(v => v.method === "sendMessage" && v.data.message_thread_id === 42)).toHaveLength(2);
    f.bot.api.config.use(async (previous, method, data, signal) => {
      if (method === "editMessageText") throw new Error("NETWORK_UNCERTAIN");
      return previous(method, data, signal);
    });
    await f.bot.handleUpdate(f.update("/history"));
    expect(f.api.filter(v => v.method === "sendMessage" && v.data.message_thread_id === 42)).toHaveLength(2);
  }));
  it("重启后复用映射, 原会话未恢复时拒绝刷新", () => run(async dir => {
    const first = fixture(dir); await first.bot.handleUpdate(first.update("/history")); first.controller.close();
    const next = fixture(dir); await next.bot.handleUpdate(next.update("/history"));
    expect(next.api.some(v => v.method === "createForumTopic")).toBe(false);
    next.switchAway(); await next.bot.handleUpdate(next.update("/history", 42));
    expect(next.api.at(-1)!.data.text).toContain("原会话未恢复"); expect(next.fallback).not.toHaveBeenCalled();
  }));
  it("有效窗口放行回复、附件和中止, 拦截新建/切换, 普通任务话题不变", () => run(async dir => {
    const f = fixture(dir);
    await f.bot.handleUpdate(f.update("/history"));
    f.getBranch.mockClear();
    for (const text of ["执行任务", "/new", "/sessions", "/abort"]) await f.bot.handleUpdate(f.update(text, 42));
    const attachment = f.update("", 42); delete attachment.message.text; attachment.message.document = { file_id: "private", file_unique_id: "x" };
    await f.bot.handleUpdate(attachment);
    expect(f.fallback).toHaveBeenCalledTimes(3); expect(f.sessionsCommand).not.toHaveBeenCalled(); expect(f.getBranch).not.toHaveBeenCalled();
    expect(f.api.some(v => v.method === "getFile")).toBe(false);
    await f.bot.handleUpdate(f.update("普通话题任务", 999));
    await f.bot.handleUpdate(f.update("/sessions", 999));
    await f.bot.handleUpdate(f.update("主聊天任务"));
    expect(f.fallback).toHaveBeenCalledTimes(5);
    expect(f.sessionsCommand).toHaveBeenCalledTimes(1);
  }));
  it("页按钮绑定用户、话题、消息和当前源会话", () => run(async dir => {
    const f = fixture(dir); await f.bot.handleUpdate(f.update("/history"));
    const view = f.api.find(v => v.method === "sendMessage" && v.data.message_thread_id === 42)!;
    const data = view.data.reply_markup.inline_keyboard[0][0].callback_data;
    const snapshotId = view.responseId!;
    await f.bot.handleUpdate(f.callback(data, 42, 100, snapshotId));
    expect(f.api.filter(v => v.method === "editMessageText")).toHaveLength(1);
    for (const [thread, chat, id] of [[999, 100, snapshotId], [42, 200, snapshotId], [42, 100, -1]]) await f.bot.handleUpdate(f.callback(data, thread, chat, id));
    expect(f.api.filter(v => v.method === "editMessageText")).toHaveLength(1);
    f.switchAway(); await f.bot.handleUpdate(f.callback(data, 42, 100, snapshotId));
    expect(f.api.at(-1)!.data.text).toContain("过期");
  }));
  it("切换分支或快照过期时拒绝翻页", () => run(async dir => {
    const f = fixture(dir); await f.bot.handleUpdate(f.update("/history"));
    const view = f.api.find(v => v.method === "sendMessage" && v.data.message_thread_id === 42)!;
    const data = view.data.reply_markup.inline_keyboard[0][0].callback_data;
    f.setLeaf("other");
    f.getBranch.mockReturnValue([{ id: "other", type: "message", message: { role: "user", content: "NEW_BRANCH" } }]);
    await f.bot.handleUpdate(f.callback(data, 42, 100, view.responseId));
    expect(f.api.some(v => v.method === "editMessageText")).toBe(false);
    f.setLeaf("leaf");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 10 * 60 * 1000 + 1);
    try { await f.bot.handleUpdate(f.callback(data, 42, 100, view.responseId)); }
    finally { clock.mockRestore(); }
    expect(f.api.some(v => v.method === "editMessageText")).toBe(false);
    expect(f.api.at(-1)!.data.text).toContain("过期");
  }));
  it("映射损坏时不覆盖文件, 明确报路由错误且不提交模型",  () => run(async dir => {
    writeFileSync(path.join(dir, "private-history-topics-5.json"), "USER_CHANGES");
    const f = fixture(dir); await f.bot.handleUpdate(f.update("/history")); await f.bot.handleUpdate(f.update("模型任务", 42));
    expect(readFileSync(path.join(dir, "private-history-topics-5.json"), "utf8")).toBe("USER_CHANGES");
    expect(f.api.some(v => v.method === "createForumTopic")).toBe(false); expect(f.fallback).not.toHaveBeenCalled();
  }));
  it("未开启云端话题时不创建话题或伪称页面可用", () => run(async dir => {
    const f = fixture(dir); f.me.has_topics_enabled = false; await f.bot.handleUpdate(f.update("/history"));
    expect(f.api.some(v => v.method === "createForumTopic")).toBe(false); expect(readdirSync(dir)).toEqual([]);
    expect(f.api.at(-1)!.data.text).toContain("无法确认");
  }));
  it("旧按钮与未授权用户不能读取记录", () => run(async dir => {
    const f = fixture(dir); await f.bot.handleUpdate(f.callback("hist_open_0000000000000000"));
    await f.bot.handleUpdate(f.update("/history", undefined, 300));
    expect(f.getBranch).not.toHaveBeenCalled(); expect(f.api.some(v => v.method === "createForumTopic")).toBe(false);
  }));
  it("关闭预览后仅已绑定历史话题只读, 普通话题仍能接收任务和命令", () => run(async dir => {
    const first = fixture(dir); await first.bot.handleUpdate(first.update("/history")); first.controller.close();
    const f = fixture(dir, false); await f.bot.handleUpdate(f.update("历史页任务", 42));
    expect(f.fallback).not.toHaveBeenCalled(); expect(f.api.at(-1)!.data.text).toContain("保持只读");
    await f.bot.handleUpdate(f.update("普通任务", 99));
    await f.bot.handleUpdate(f.update("/sessions", 99));
    await f.bot.handleUpdate(f.update("主聊天任务"));
    expect(f.fallback).toHaveBeenCalledTimes(2); expect(f.sessionsCommand).toHaveBeenCalledTimes(1);
  }));
  it("普通话题无需 getMe 网络请求即放行, 会话模式命令不被历史层吞掉", () => run(async dir => {
    const f = fixture(dir);
    for (const text of ["第一条任务", "第二条任务", "/session", "/new", "/seesions"]) await f.bot.handleUpdate(f.update(text, 1));
    await f.bot.handleUpdate(f.update("/sessions", 1));
    expect(f.fallback).toHaveBeenCalledTimes(5); expect(f.sessionsCommand).toHaveBeenCalledTimes(1);
    expect(f.api).toEqual([]); expect(f.getBranch).not.toHaveBeenCalled();
  }));
  it("从任务话题打开历史时记录来源, 链接回复仍留在原话题, 重启后可刷新", () => run(async dir => {
    const f = fixture(dir, true, 99);
    await f.bot.handleUpdate(f.update("/history", 99));
    const sent = f.api.filter(v => v.method === "sendMessage");
    expect(sent[0].data.message_thread_id).toBe(42);
    expect(sent.at(-1)!.data.message_thread_id).toBe(99);
    const state = JSON.parse(readFileSync(path.join(dir, "private-history-topics-5.json"), "utf8"));
    expect(state.bindings[0].sourceThreadId).toBe(99); f.controller.close();
    const next = fixture(dir, true, 99);
    await next.bot.handleUpdate(next.update("/history", 42));
    expect(next.getExistingSession).toHaveBeenCalledWith({ chatId: 100, messageThreadId: 99 });
    expect(next.api.filter(v => v.method === "editMessageText").at(-1)!.data.message_id).toBe(state.bindings[0].previewMessageId);
    expect(next.api.some(v => v.method === "sendMessage")).toBe(false);
    expect(next.fallback).not.toHaveBeenCalled();
  }));
  it("普通话题中伪造历史按钮被拒绝, 不触发普通会话或读取其他来源", () => run(async dir => {
    const f = fixture(dir); await f.bot.handleUpdate(f.callback("th_refresh", 99));
    expect(f.fallback).not.toHaveBeenCalled(); expect(f.getBranch).not.toHaveBeenCalled();
    expect(f.api.at(-1)!.data.text).toContain("不属于当前话题");
  }));
});
