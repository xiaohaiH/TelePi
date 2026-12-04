import { afterEach, describe, expect, it, vi } from "vitest";
import { buildHistoryPages } from "../../src/bot/history-renderer.js";
import { createSessionHistory, createHistoryKeyboard, historySessionKey } from "../../src/bot/session-history.js";

const entry = (role: string, content: unknown, timestamp: unknown = "2026-01-01T00:00:00.000Z") => ({ type: "message", timestamp, message: { role, content } });
afterEach(() => vi.useRealTimers());

describe("只读历史文字投影", () => {
  it("保留用户/助手顺序, 不显示系统、工具、思考或自定义记录", () => {
    const result = buildHistoryPages([
      entry("system", "SECRET_SYSTEM"), entry("user", "hello"),
      entry("assistant", [{ type: "thinking", thinking: "SECRET_THINKING" }, { type: "toolCall", arguments: { secret: "SECRET_ARGS" } }, { type: "text", text: "world" }]),
      entry("toolResult", [{ type: "text", text: "SECRET_TOOL" }]),
      { type: "custom_message", content: "SECRET_CUSTOM" },
    ]);
    expect(result.shownMessages).toBe(2);
    const text = result.pages.join("");
    expect(text.indexOf("hello")).toBeLessThan(text.indexOf("world")); expect(text).not.toContain("SECRET");
  });
  it("压缩/上下文编辑前的原始分支文字仍可见", () => {
    const result = buildHistoryPages([entry("user", "原始历史"), { type: "compaction", summary: "SUMMARY" }, { type: "context_edit", replacement: null }, entry("assistant", [{ type: "text", text: "最新回复" }])]);
    expect(result.pages.join("")).toContain("原始历史"); expect(result.pages.join("")).not.toContain("SUMMARY");
  });
  it("图片仅显示占位, 不读取 base64 数据", () => {
    const image = { type: "image", get data() { throw new Error("不得读取"); } };
    const result = buildHistoryPages([entry("user", [image])]);
    expect(result.pages.join("")).toContain("[图片已省略]");
  });
  it("长文字与 Unicode 拆页完整且每页有界", () => {
    const body = "🙂<b>&原文\n".repeat(2000);
    const result = buildHistoryPages([entry("user", body)]);
    expect(result.pages.join("")).toContain(body);
    expect(result.pages.every(page => page.length <= 3000)).toBe(true);
    expect(result.pages.every(page => Array.from(page).every(char => { const n = char.codePointAt(0)!; return n < 0xd800 || n > 0xdfff; }))).toBe(true);
  });
  it("超限时保留最近内容并明确标记", () => {
    const result = buildHistoryPages([entry("user", "OLD" + "x".repeat(310000) + "LATEST")]);
    expect(result.truncated).toBe(true); expect(result.pages.join("")).toContain("LATEST"); expect(result.pages.join("")).not.toContain("OLD");
    expect(result.pages.length).toBeLessThan(140);
  });
  it("无文字或损坏字段不抛异常, 不显示错误详情", () => {
    const result = buildHistoryPages([null, { type: "message", message: null }, entry("assistant", []), entry("toolResult", "private")]);
    expect(result.pages[0]).toContain("暂无可显示");
    expect(buildHistoryPages([entry("user", "a", "invalid")]).pages[0]).toContain("时间未知");
  });
});

function setup(showThinking?: () => boolean) {
  let nextId = 0;
  const api = { sendMessage: vi.fn().mockImplementation(async () => ({ message_id: ++nextId })), editMessageText: vi.fn().mockResolvedValue(true) };
  const commands = new Map<string, any>(); const callbacks: Array<{ pattern: RegExp; handler: any }> = [];
  const bot = { api, command(name: string, handler: any) { commands.set(name, handler); }, callbackQuery(pattern: RegExp, handler: any) { callbacks.push({ pattern, handler }); } };
  let leaf = "leaf1";
  const info = { sessionId: "session-a", sessionFile: "/private/a.jsonl", sessionName: "会话 A" };
  const manager = { getLeafId: () => leaf, getBranch: vi.fn().mockReturnValue([entry("user", "<b>历史原文</b>"), entry("assistant", [{ type: "text", text: "🙂".repeat(4000) }])]) };
  const service = { hasActiveSession: vi.fn().mockReturnValue(true), getInfo: () => info, getSession: () => ({ sessionManager: manager }), prompt: vi.fn(), switchSession: vi.fn() };
  const getExistingSession = vi.fn().mockReturnValue(service);
  const history = createSessionHistory({ bot: bot as any, getExistingSession, getContextKey: target => `${target.chatId}:${target.messageThreadId ?? 0}`, showThinking });
  const context = (chatId = 1, thread?: number) => ({ chat: { id: chatId }, api, match: "", message: { message_thread_id: thread }, answerCallbackQuery: vi.fn().mockResolvedValue(true) } as any);
  const callback = async (data: string, messageId = 1, chatId = 1, thread?: number) => {
    const route = callbacks.find(item => item.pattern.test(data))!;
    const ctx = context(chatId, thread); ctx.message = undefined; ctx.match = route.pattern.exec(data);
    ctx.callbackQuery = { message: { message_id: messageId, message_thread_id: thread } };
    await route.handler(ctx); return ctx;
  };
  const action = (call = 0) => api.sendMessage.mock.calls[call][2].reply_markup.inline_keyboard.flat()[0].callback_data as string;
  return { history, api, service, manager, info, commands, context, callback, action, getExistingSession, setLeaf(value: string) { leaf = value; } };
}

describe("历史入口、分页与作用域保护", () => {
  it("思考开关控制新快照并使旧分页按钮失效", async () => {
    let enabled = true;
    const s = setup(() => enabled);
    s.manager.getBranch.mockReturnValue([entry("assistant", [
      { type: "thinking", thinking: "模型返回的思考" }, { type: "text", text: "正文" },
    ])]);
    await s.history.show(s.context(), { chatId: 1 });
    expect(s.api.sendMessage.mock.calls[0][1]).toContain("模型返回的思考");
    const oldAction = s.action();
    enabled = false;
    await s.callback(oldAction);
    expect(s.api.editMessageText).not.toHaveBeenCalled();
    await s.history.show(s.context(), { chatId: 1 });
    expect(s.api.sendMessage.mock.calls[1][1]).not.toContain("模型返回的思考");
    expect(s.api.sendMessage.mock.calls[1][1]).toContain("正文");
    s.history.close();
  });
  it("默认打开最新页, 纯文本显示, 不调用模型或切换会话", async () => {
    const s = setup(); await s.commands.get("history")(s.context());
    expect(s.api.sendMessage).toHaveBeenCalledTimes(1);
    expect(s.api.sendMessage.mock.calls[0][1]).toContain("聊天记录 (3/3)");
    expect(s.api.sendMessage.mock.calls[0][2].parse_mode).toBeUndefined();
    expect(s.api.sendMessage.mock.calls[0][2].link_preview_options).toEqual({ is_disabled: true });
    expect(s.service.prompt).not.toHaveBeenCalled(); expect(s.service.switchSession).not.toHaveBeenCalled(); s.history.close();
  });
  it("按钮可以向前翻页, 页码编辑只作用于原消息", async () => {
    const s = setup(); await s.history.show(s.context(), { chatId: 1 });
    await s.callback(s.action());
    expect(s.api.editMessageText).toHaveBeenCalledTimes(1); expect(s.api.editMessageText.mock.calls[0][0]).toBe(1);
    expect(s.api.editMessageText.mock.calls[0][3].parse_mode).toBeUndefined();
    expect(s.api.editMessageText.mock.calls[0][3].link_preview_options).toEqual({ is_disabled: true }); s.history.close();
  });
  it("拒绝跨聊天、话题或不同消息重放按钮", async () => {
    const s = setup(); await s.history.show(s.context(), { chatId: 1 }); const data = s.action();
    for (const [messageId, chatId, thread] of [[1, 2, undefined], [1, 1, 2], [2, 1, undefined]]) {
      const ctx = await s.callback(data, messageId, chatId, thread); expect(ctx.answerCallbackQuery).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("过期") }));
    }
    expect(s.api.editMessageText).not.toHaveBeenCalled(); s.history.close();
  });
  it("会话、文件或分支变化后旧按钮失效", async () => {
    const s = setup(); await s.history.show(s.context(), { chatId: 1 });
    s.setLeaf("changed"); await s.callback(s.action()); expect(s.api.editMessageText).not.toHaveBeenCalled();
    s.setLeaf("leaf1"); s.info.sessionFile = "/private/other.jsonl"; await s.callback(s.action()); expect(s.api.editMessageText).not.toHaveBeenCalled(); s.history.close();
  });
  it("同一分支追加消息时旧快照仍可翻页, 但不会混入新消息", async () => {
    const s = setup();
    const original = [...s.manager.getBranch(), { type: "custom", id: "leaf1" }];
    s.manager.getBranch.mockReturnValue(original);
    await s.history.show(s.context(), { chatId: 1 });
    s.setLeaf("leaf2");
    s.manager.getBranch.mockReturnValue([...original, { ...entry("user", "NEW_NOT_IN_SNAPSHOT"), id: "leaf2" }]);
    await s.callback(s.action());
    expect(s.api.editMessageText).toHaveBeenCalledTimes(1);
    expect(s.api.editMessageText.mock.calls[0][2]).not.toContain("NEW_NOT_IN_SNAPSHOT"); s.history.close();
  });
  it("旧会话详情按钮不会打开已切换的新会话", async () => {
    const s = setup(); const data = createHistoryKeyboard(s.info).inline_keyboard[0][0] as any;
    s.info.sessionId = "session-b";
    await s.callback(data.callback_data);
    expect(s.manager.getBranch).not.toHaveBeenCalled(); expect(s.api.sendMessage.mock.calls[0][1]).toContain("不是当前会话"); s.history.close();
  });
  it("没有当前会话时不创建会话", async () => {
    const s = setup(); s.getExistingSession.mockReturnValue(undefined);
    await s.history.show(s.context(), { chatId: 1 });
    expect(s.api.sendMessage.mock.calls[0][1]).toContain("先使用 /sessions"); expect(s.manager.getBranch).not.toHaveBeenCalled(); s.history.close();
  });
  it("10 分钟后按钮过期, 不再输出历史", async () => {
    vi.useFakeTimers(); const s = setup(); await s.history.show(s.context(), { chatId: 1 });
    vi.setSystemTime(Date.now() + 600001); await s.callback(s.action()); expect(s.api.editMessageText).not.toHaveBeenCalled(); s.history.close();
  });
  it("缓存最多保留 20 个快照, 超出后旧按钮失效", async () => {
    const s = setup(); for (let i = 0; i < 21; i++) await s.history.show(s.context(), { chatId: 1 });
    await s.callback(s.action(0)); expect(s.api.editMessageText).not.toHaveBeenCalled(); s.history.close();
  });
  it("不接受文件路径参数, 越界页码明确提示", async () => {
    const s = setup(); await s.history.show(s.context(), { chatId: 1 }, "/private/file.jsonl");
    expect(s.manager.getBranch).not.toHaveBeenCalled();
    await s.history.show(s.context(), { chatId: 1 }, "9999"); expect(s.api.sendMessage.mock.calls.at(-1)[1]).toContain("页码超出范围"); s.history.close();
  });
  it("停止后不再创建快照, 相同 ID 的不同文件使用不同身份键", async () => {
    const s = setup(); s.history.close(); await s.history.show(s.context(), { chatId: 1 }); expect(s.api.sendMessage).not.toHaveBeenCalled();
    expect(historySessionKey({ sessionId: "same", sessionFile: "a" })).not.toBe(historySessionKey({ sessionId: "same", sessionFile: "b" }));
  });
});
