import { afterEach, describe, expect, it, vi } from "vitest";
import { Bot } from "grammy";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSessionWindows } from "../../src/bot/session-windows.js";
import { createSessionBrowser } from "../../src/bot/session-browser.js";
import { historySessionKey } from "../../src/bot/session-history.js";
import { notificationSessionAction, registerNotificationSessionView } from "../../src/bot/notification-session-view.js";
import { sessionNotificationKey } from "../../src/bot/task-notification-settings.js";

const cleanup: Array<() => void> = [];
let nextMessageBase = 100;
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function fixture(dir?: string, enabled = true) {
  if (!dir) { dir = mkdtempSync(path.join(tmpdir(), "telepi-session-windows-")); const folder = dir; cleanup.push(() => rmSync(folder, { recursive: true, force: true })); }
  // 固定修改时间, 不让两次取时跨毫秒导致默认 A/B 顺序偶然颠倒
  const items = ["A", "B"].map(id => ({ id, path: `/private/${id}.jsonl`, cwd: "/project", name: `会话 ${id}`, firstMessage: `首条 ${id}`, modified: new Date("2026-01-02T00:00:00Z"), created: new Date("2026-01-01T00:00:00Z"), messageCount: 1 }));
  const services = new Map<number, any>();
  const bot = new Bot("12345:TEST");
  const me = { id: 5, is_bot: true, first_name: "Test", username: "test_bot", has_topics_enabled: true, allows_users_to_create_topics: false };
  (bot as any).botInfo = me;
  const calls: Array<{ method: string; data: any; id?: number }> = [];
  // 重启夹具也保持消息 ID 递增, 避免缓存指针碰巧重号掩盖错误
  let id = nextMessageBase += 1000;
  let thread = 40;
  let busy = false;
  let deliveryThread: number | undefined;
  let failure: ((method: string, data: any) => { error_code: number; description: string } | undefined) | undefined;
  bot.api.config.use(async (_prev, method, data) => {
    const call = { method, data, id: undefined as number | undefined }; calls.push(call);
    const error = failure?.(method, data);
    if (error) return { ok: false, ...error } as any;
    if (method === "getMe") return { ok: true, result: me } as any;
    if (method === "createForumTopic") return { ok: true, result: { message_thread_id: ++thread, name: data.name } } as any;
    if (method === "sendMessage") { call.id = ++id; return { ok: true, result: { message_id: id, chat: { id: 100, type: "private" }, text: data.text,
      ...(data.message_thread_id === undefined ? {} : { message_thread_id: deliveryThread ?? data.message_thread_id, is_topic_message: true }) } } as any; }
    return { ok: true, result: true } as any;
  });
  const activate = vi.fn(async (target: any, item: any) => {
    const service = {
      hasActiveSession: () => true,
      getInfo: () => ({ sessionId: item.id, sessionFile: item.path, workspace: item.cwd, sessionName: item.name }),
      getSession: () => ({ sessionManager: { getLeafId: () => "leaf", getBranch: () => [{ id: "leaf", type: "message", message: { role: "user", content: `记录 ${item.id}` } }] } }),
    };
    services.set(target.messageThreadId, service); return service as any;
  });
  // 与真实服务一样返回独立列表, 避免排序重排 /open_a 和 /open_b 使用的夹具数组
  const getOrCreateSession = vi.fn(async () => ({ listAllSessions: async () => items.map(item => ({ ...item })) }) as any);
  const controller = createSessionWindows({ bot, enabled, stateDir: dir, activate,
    getExistingSession: target => services.get(target.messageThreadId!),
    getOrCreateSession, isBusy: () => busy });
  registerNotificationSessionView(bot, (ctx, target) => controller.showNotification(ctx, target.threadId, target.sessionKey, target.refresh));
  const fallback = vi.fn();
  const list = vi.fn((ctx, target) => controller.listTarget(ctx, target));
  createSessionBrowser({ bot, getOrCreateSession, isBusy: () => false,
    listTarget: list, isListTarget: target => controller.isListTarget(target), itemUrl: (ctx, item) => controller.entryUrl(ctx, item), select: (ctx, _target, item, refreshHistory) => controller.open(ctx, item, refreshHistory) });
  bot.command("open_a", ctx => controller.open(ctx, items[0] as any));
  bot.command("open_b", ctx => controller.open(ctx, items[1] as any));
  bot.on("message", fallback);
  const update = (text: string, topic?: number) => ({ update_id: ++id, message: {
    message_id: ++id, date: 0, chat: { id: 100, type: "private" }, from: { id: 100, is_bot: false, first_name: "Test" }, text,
    ...(topic === undefined ? {} : { message_thread_id: topic }),
    ...(text.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] } : {}),
  } } as any);
  const callback = (data: string, messageId: number, topic?: number, owner = 100) => ({ update_id: ++id, callback_query: {
    id: `callback-${id}`, from: { id: owner, is_bot: false, first_name: "Test" }, chat_instance: "test", data,
    message: { message_id: messageId, date: 0, chat: { id: 100, type: "private" }, ...(topic === undefined ? {} : { message_thread_id: topic }), text: "按钮消息" },
  } } as any);
  return { bot, items, services, calls, activate, controller, fallback, update, callback, dir, list,
    setFailure: (value: typeof failure) => { failure = value; },
    setThread: (value: number) => { thread = value; }, setBusy: () => { busy = true; },
    setDeliveryThread: (value: number) => { deliveryThread = value; },
    elapse: () => { const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now + 3000); cleanup.push(() => clock.mockRestore()); } };
}

describe("独立列表和聊天窗口", () => {
  const noticeContext = () => ({ chat: { id: 100, type: "private" }, from: { id: 100 }, me: { id: 5, username: "test_bot" } }) as any;

  it("通知默认复用已有窗口, 只有显式刷新才追加真实记录", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a")); f.elapse();
    const action = notificationSessionAction({ threadId: 41, sessionKey: sessionNotificationKey("A") })!;
    await f.bot.handleUpdate(f.callback(action, 999));
    expect(f.calls.filter(call => call.method === "sendMessage")).toHaveLength(1);
    const refresh = notificationSessionAction({ threadId: 41, sessionKey: sessionNotificationKey("A"), refresh: true })!;
    await f.bot.handleUpdate(f.callback(refresh, 999));
    const messages = f.calls.filter(call => call.method === "sendMessage");
    expect(messages).toHaveLength(2);
    expect(messages[1].data.message_thread_id).toBe(41);
    expect(messages[1].data.text).toContain("记录 A");
    expect(messages[1].data.disable_notification).toBe(true);
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(1);
    expect(f.activate).toHaveBeenCalledTimes(1); expect(f.fallback).not.toHaveBeenCalled();
  });

  it("重启后复用原窗口不重发, 显式刷新仍可取得真实记录", async () => {
    const first = fixture(); await first.bot.handleUpdate(first.update("/open_a")); first.controller.close();
    const next = fixture(first.dir);
    await next.controller.showNotification(noticeContext(), 41, sessionNotificationKey("A"));
    expect(next.activate).toHaveBeenCalledTimes(1);
    expect(next.activate.mock.calls[0][1].id).toBe("A");
    expect(next.calls.filter(call => call.method === "createForumTopic")).toHaveLength(0);
    expect(next.calls.filter(call => call.method === "sendMessage")).toHaveLength(0);
    await next.controller.showNotification(noticeContext(), 41, sessionNotificationKey("A"), true);
    expect(next.calls.find(call => call.method === "sendMessage")!.data.text).toContain("记录 A");
    expect(next.calls.find(call => call.method === "sendMessage")!.data.message_thread_id).toBe(41);
  });

  it("冷恢复前先核对通知会话身份, 陈旧按钮不能激活其他会话", async () => {
    const first = fixture(); await first.bot.handleUpdate(first.update("/open_a")); first.controller.close();
    const next = fixture(first.dir);
    await expect(next.controller.showNotification(noticeContext(), 41, sessionNotificationKey("B"))).rejects.toThrow("会话身份或占用不一致");
    expect(next.activate).not.toHaveBeenCalled();
    expect(next.calls.some(call => call.method === "sendMessage" || call.method === "createForumTopic")).toBe(false);
  });

  it("记录通知的话题已删除或绑定不存在时不自动重建", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a")); f.elapse();
    await expect(f.controller.showNotification(noticeContext(), 999, sessionNotificationKey("A"))).rejects.toThrow("原会话");
    f.setFailure((method, data) => method === "sendMessage" && data.message_thread_id === 41 ? { error_code: 400, description: "Bad Request: TOPIC_DELETED" } : undefined);
    await expect(f.controller.showNotification(noticeContext(), 41, sessionNotificationKey("A"), true)).rejects.toThrow("话题已失效");
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(1);
    expect(f.activate).toHaveBeenCalledTimes(1);
    expect(f.calls.some(call => call.method === "sendMessage" && dataAtRoot(call.data))).toBe(false);
    function dataAtRoot(data: any) { return data.message_thread_id === undefined; }
  });

  it("忙碌的已加载会话允许只读展示, 尚在初始化的会话不恢复或打断", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a")); f.elapse(); f.setBusy();
    await f.controller.showNotification(noticeContext(), 41, sessionNotificationKey("A"));
    expect(f.calls.filter(call => call.method === "sendMessage")).toHaveLength(1);
    await f.controller.showNotification(noticeContext(), 41, sessionNotificationKey("A"), true);
    expect(f.calls.filter(call => call.method === "sendMessage")).toHaveLength(2);
    f.services.clear();
    await expect(f.controller.showNotification(noticeContext(), 41, sessionNotificationKey("A"))).rejects.toThrow("初始化");
    expect(f.activate).toHaveBeenCalledTimes(1); expect(f.fallback).not.toHaveBeenCalled();
  });

  it("通知历史归属核对失败时不更新预览指针或回退主聊天", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a")); f.elapse();
    const file = path.join(f.dir!, "session-windows-5.json"); const before = readFileSync(file, "utf8");
    f.setDeliveryThread(999);
    await expect(f.controller.showNotification(noticeContext(), 41, sessionNotificationKey("A"), true)).rejects.toThrow("归属不一致");
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(f.calls.filter(call => call.method === "sendMessage")).toHaveLength(2);
    expect(f.calls.some(call => call.method === "sendMessage" && call.data.message_thread_id === undefined)).toBe(false);
  });
  it("会话已有新回复也不在打开时重发, 显式刷新才读取最新分支", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a")); f.elapse();
    const getBranch = vi.fn(() => [{ id: "new", type: "message", message: { role: "assistant", content: [{ type: "text", text: "刚刚的新回复" }] } }]);
    f.services.get(41).getSession = () => ({ sessionManager: { getLeafId: () => "new", getBranch } });
    await f.bot.handleUpdate(f.update("/open_a"));
    await f.controller.showNotification(noticeContext(), 41, sessionNotificationKey("A"));
    expect(getBranch).not.toHaveBeenCalled();
    expect(f.calls.filter(call => call.method === "sendMessage")).toHaveLength(1);
    await f.controller.showNotification(noticeContext(), 41, sessionNotificationKey("A"), true);
    expect(getBranch).toHaveBeenCalledTimes(1);
    expect(f.calls.filter(call => call.method === "sendMessage").at(-1)!.data.text).toContain("刚刚的新回复");
  });

  it("显式 /history 连续请求也新发真实记录, 不因内容不变或两秒内请求而静默", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a"));
    await f.bot.handleUpdate(f.update("/history", 41));
    await f.bot.handleUpdate(f.update("/history 1", 41));
    const histories = f.calls.filter(call => call.method === "sendMessage");
    expect(histories).toHaveLength(3);
    expect(histories.every(call => call.data.message_thread_id === 41 && call.data.text.includes("记录 A"))).toBe(true);
    expect(new Set(histories.map(call => call.id)).size).toBe(3);
    expect(f.calls.some(call => call.method === "editMessageText")).toBe(false);
    expect(f.activate).toHaveBeenCalledTimes(1); expect(f.fallback).not.toHaveBeenCalled();
  });
  it("刷新只编辑实际点击的旧记录, 不把后台缓存当作当前可见消息", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a"));
    const first = f.calls.find(call => call.method === "sendMessage")!;
    await f.bot.handleUpdate(f.update("/history", 41));
    const latest = f.calls.filter(call => call.method === "sendMessage").at(-1)!;
    expect(latest.id).not.toBe(first.id);
    await f.bot.handleUpdate(f.callback("sw_refresh", first.id!, 41));
    const edited = f.calls.filter(call => call.method === "editMessageText").at(-1)!;
    expect(edited.data.message_id).toBe(first.id);
    expect(edited.data.text).toContain("记录 A");
    const state = JSON.parse(readFileSync(path.join(f.dir!, "session-windows-5.json"), "utf8"));
    expect(state.windows[0].previewMessageId).toBe(latest.id);
    expect(f.calls.filter(call => call.method === "sendMessage")).toHaveLength(2);
  });
  it("被点击的记录已删除时在原话题新发历史, 不再碰其他缓存消息", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a"));
    const first = f.calls.find(call => call.method === "sendMessage")!;
    f.setFailure(method => method === "editMessageText" ? { error_code: 400, description: "Bad Request: message to edit not found" } : undefined);
    await f.bot.handleUpdate(f.callback("sw_refresh", first.id!, 41));
    const fresh = f.calls.filter(call => call.method === "sendMessage").at(-1)!;
    expect(fresh.id).not.toBe(first.id); expect(fresh.data.message_thread_id).toBe(41);
    expect(fresh.data.text).toContain("记录 A");
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(1);
  });
  it("忙碌但没有可用句柄时明确拒绝, 不创建假历史或空唤醒提示", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const f = fixture(); await f.bot.handleUpdate(f.update("/open_a")); f.services.clear(); f.setBusy(); f.elapse();
      await expect(f.bot.handleUpdate(f.update("/open_a"))).rejects.toThrow("显示运行中的会话历史");
      expect(f.calls.filter(call => call.method === "sendMessage")).toHaveLength(1);
      expect(f.activate).toHaveBeenCalledTimes(1);
    } finally { log.mockRestore(); }
  });
  it("已有窗口反复打开也不重发历史, 不再只依赖两秒去重", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a")); f.elapse();
    await f.bot.handleUpdate(f.update("/open_a")); await f.bot.handleUpdate(f.update("/open_a"));
    const histories = () => f.calls.filter(call => call.method === "sendMessage" && call.data.text.includes("聊天记录"));
    expect(histories()).toHaveLength(1); expect(histories()[0].data.message_thread_id).toBe(41);
    expect(histories()[0].data.text).toContain("记录 A");
    f.elapse(); await f.bot.handleUpdate(f.update("/open_a"));
    expect(histories()).toHaveLength(1);
    expect(f.calls.some(call => call.method === "editMessageText" || call.data.text?.includes("会话已唤醒"))).toBe(false);
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(1);
    expect(f.calls.some(call => call.method === "sendMessage" && !call.data.message_thread_id)).toBe(false);
    expect(f.activate).toHaveBeenCalledTimes(1);
  });
  it("重启后打开旧窗口复用原历史, 不更新预览指针或追加消息", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a")); f.controller.close();
    const file = path.join(f.dir!, "session-windows-5.json"); const before = readFileSync(file, "utf8");
    const next = fixture(f.dir); await next.bot.handleUpdate(next.update("/open_a"));
    expect(next.calls.filter(call => call.method === "sendMessage")).toHaveLength(0);
    expect(next.calls.some(call => call.method === "createForumTopic" || call.method === "editMessageText")).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(next.activate).toHaveBeenCalledTimes(1);
  });
  it("打开不探测并重发旧预览, /history 显式请求才新发历史", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a")); f.elapse();
    f.setFailure(method => method === "editMessageText" ? { error_code: 400, description: "Bad Request: message to edit not found" } : undefined);
    await f.bot.handleUpdate(f.update("/open_a"));
    expect(f.calls.filter(call => call.method === "sendMessage")).toHaveLength(1);
    await f.bot.handleUpdate(f.update("/history", 41));
    expect(f.calls.filter(call => call.method === "sendMessage")).toHaveLength(2);
    expect(f.calls.some(call => call.method === "sendMessage" && call.data.text.includes("会话已唤醒"))).toBe(false);
  });
  it("历史新发失败不自动重发或重建, 不把消息回退来源或根聊天", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const f = fixture(); await f.bot.handleUpdate(f.update("/open_a")); f.elapse();
      const file = path.join(f.dir!, "session-windows-5.json"); const before = readFileSync(file, "utf8");
      f.setFailure((method, data) => method === "sendMessage" && data.text.includes("聊天记录") ? { error_code: 403, description: "PRIVATE_TOKEN" } : undefined);
      await expect(f.controller.showNotification(noticeContext(), 41, sessionNotificationKey("A"), true)).rejects.toThrow("显示原会话");
      expect(f.calls.filter(call => call.method === "sendMessage" && call.data.text.includes("聊天记录"))).toHaveLength(2);
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(1);
      expect(JSON.stringify(log.mock.calls)).not.toContain("PRIVATE_TOKEN");
    } finally { log.mockRestore(); }
  });
  it("消息返回错误话题时不记录预览成功, 不重发或回退根聊天", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const f = fixture(); f.setDeliveryThread(999);
      await expect(f.bot.handleUpdate(f.update("/open_a"))).rejects.toThrow("消息归属不一致");
      const state = JSON.parse(readFileSync(path.join(f.dir!, "session-windows-5.json"), "utf8"));
      expect(state.windows[0]).not.toHaveProperty("previewMessageId");
      expect(f.calls.filter(call => call.method === "sendMessage")).toHaveLength(1);
      expect(f.calls.find(call => call.method === "sendMessage")!.data.message_thread_id).toBe(41);
    } finally { log.mockRestore(); }
  });
  it("列表选择保留回调, 新历史消息已唤醒时连续点击不额外发送或创建", async () => {
    const f = fixture(); f.items[0].name = "不对啊";
    await f.bot.handleUpdate(f.update("/sessions"));
    const list = f.calls.find(call => call.method === "sendMessage" && call.data.text.includes("选择 Pi 会话"))!;
    const pick = list.data.reply_markup.inline_keyboard[0][0].callback_data;
    await f.bot.handleUpdate(f.callback(pick, list.id!, 41));
    await f.bot.handleUpdate(f.callback(pick, list.id!, 41));
    expect(list.data.reply_markup.inline_keyboard[0][0].callback_data).toBe(pick);
    expect(list.data.reply_markup.inline_keyboard[0][0]).not.toHaveProperty("url");
    expect(f.calls.some(call => call.method === "editMessageReplyMarkup")).toBe(false);
    expect(JSON.stringify(list.data.reply_markup)).not.toContain("/private/");
    expect(f.calls.filter(call => call.method === "sendMessage" && call.data.message_thread_id === 42)).toHaveLength(1);
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(2);
    expect(f.calls.filter(call => call.method === "sendMessage" && call.data.message_thread_id === 41)).toHaveLength(1);
    expect(f.calls.some(call => call.method === "sendMessage" && call.data.message_thread_id === undefined)).toBe(false);
    expect(f.activate).toHaveBeenCalledTimes(1);
  });
  it("忙碌窗口只复用, 不重发历史、不打断或重绘当前任务", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a"));
    f.setBusy(); f.elapse(); await f.bot.handleUpdate(f.update("/sessions"));
    const list = f.calls.find(call => call.method === "sendMessage" && call.data.text.includes("选择 Pi 会话"))!;
    const before = f.calls.filter(call => call.method === "editMessageText").length;
    const pick = list.data.reply_markup.inline_keyboard[0][0].callback_data;
    await f.bot.handleUpdate(f.callback(pick, list.id!, 42));
    expect(list.data.reply_markup.inline_keyboard[0][0]).not.toHaveProperty("url");
    expect(f.calls.filter(call => call.method === "sendMessage" && call.data.message_thread_id === 41 && call.data.text.includes("记录 A"))).toHaveLength(1);
    expect(f.activate).toHaveBeenCalledTimes(1);
    const edits = f.calls.filter(call => call.method === "editMessageText");
    expect(edits).toHaveLength(before + 1);
    expect(edits.at(-1)!.data.message_id).toBe(list.id);
  });
  it("已保存窗口选择只复用, 显式刷新可重新显示真实历史", async () => {
    const f = fixture(); f.items[0].name = "不对啊";
    await f.bot.handleUpdate(f.update("/open_a")); f.services.clear(); f.elapse();
    await f.bot.handleUpdate(f.update("/sessions"));
    const list = f.calls.filter(call => call.method === "sendMessage" && call.data.text.includes("选择 Pi 会话")).at(-1)!;
    const entry = list.data.reply_markup.inline_keyboard[0][0];
    expect(entry).not.toHaveProperty("url"); expect(entry.text).toContain("不对啊");
    expect(entry.callback_data).toMatch(/^sb_pick_/); expect(f.services.size).toBe(0);
    await f.bot.handleUpdate(f.callback(entry.callback_data, list.id!, 42));
    expect(f.calls.filter(call => call.method === "sendMessage" && call.data.message_thread_id === 41 && call.data.text.includes("聊天记录"))).toHaveLength(1);
    await f.controller.showNotification(noticeContext(), 41, sessionNotificationKey("A"), true);
    const histories = f.calls.filter(call => call.method === "sendMessage" && call.data.message_thread_id === 41 && call.data.text.includes("聊天记录"));
    expect(histories).toHaveLength(2);
    expect(histories[1].data.disable_notification).toBe(true);
    expect(histories[1].data.text).toContain("记录 A");
    expect(f.calls.filter(call => call.method === "editMessageText").map(call => call.data.message_id)).toEqual([list.id]);
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(2);
    expect(f.activate).toHaveBeenCalledTimes(2);
  });
  it("原位提示绑定当前选中的窗口, 强行打开仅向该窗口补发历史", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/sessions"));
    const list = f.calls.find(call => call.method === "sendMessage")!;
    const buttons = list.data.reply_markup.inline_keyboard;
    const latestEdit = () => f.calls.filter(call => call.method === "editMessageText").at(-1)!;
    const forceButton = () => latestEdit().data.reply_markup.inline_keyboard.flat().find((button: any) => button.text === "没看到窗口? 强行打开会话").callback_data;
    await f.bot.handleUpdate(f.callback(buttons[0][0].callback_data, list.id!, 41));
    expect(latestEdit().data.text).toContain("已准备窗口: 会话 A");
    const oldForce = forceButton();
    await f.bot.handleUpdate(f.callback(buttons[1][0].callback_data, list.id!, 41));
    const currentForce = forceButton();
    expect(currentForce).not.toBe(oldForce);
    await f.bot.handleUpdate(f.callback(oldForce, list.id!, 41));
    await f.bot.handleUpdate(f.callback(currentForce, list.id! + 1000, 41));
    await f.bot.handleUpdate(f.callback(currentForce, list.id!, 41, 200));
    expect(f.calls.filter(call => call.method === "sendMessage")).toHaveLength(3);
    await f.bot.handleUpdate(f.callback(currentForce, list.id!, 41));
    const history = f.calls.filter(call => call.method === "sendMessage").at(-1)!;
    expect(history.data.message_thread_id).toBe(43);
    expect(history.data.text).toContain("记录 B");
    expect(latestEdit().data.message_id).toBe(list.id);
    expect(latestEdit().data.text).toContain("已重新显示历史: 会话 B");
    expect(f.calls.filter(call => call.method === "sendMessage").map(call => call.data.message_thread_id)).toEqual([41, 42, 43, 43]);
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(3);
    expect(f.activate).toHaveBeenCalledTimes(2);
    expect(f.fallback).not.toHaveBeenCalled();
  });

  it("隐藏的既有窗口可在列表修复模式显式刷新, 普通选择不重复历史", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a"));
    await f.bot.handleUpdate(f.update("/sessions"));
    const list = f.calls.filter(call => call.method === "sendMessage" && call.data.text.includes("选择 Pi 会话")).at(-1)!;
    const ordinary = list.data.reply_markup.inline_keyboard[0][0].callback_data;
    await f.bot.handleUpdate(f.callback(ordinary, list.id!, 42));
    expect(f.calls.filter(call => call.method === "sendMessage" && call.data.message_thread_id === 41)).toHaveLength(1);
    const repair = list.data.reply_markup.inline_keyboard.flat().find((button: any) => button.text === "🔧 修复入口").callback_data;
    await f.bot.handleUpdate(f.callback(repair, list.id!, 42));
    const prepared = f.calls.filter(call => call.method === "editMessageText").at(-1)!;
    await f.bot.handleUpdate(f.callback(prepared.data.reply_markup.inline_keyboard[0][0].callback_data, list.id!, 42));
    expect(f.calls.filter(call => call.method === "sendMessage" && call.data.message_thread_id === 41)).toHaveLength(2);
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(2);
  });

  it("失效旧链接可从修复模式核对并重建, 普通浏览不无条件创建", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a"));
    await f.bot.handleUpdate(f.update("/sessions"));
    const list = f.calls.filter(call => call.method === "sendMessage" && call.data.text.includes("选择 Pi 会话")).at(-1)!;
    expect(list.data.reply_markup.inline_keyboard[0][0].callback_data).toMatch(/^sb_pick_/);
    const repair = list.data.reply_markup.inline_keyboard.flat().find((button: any) => button.text === "🔧 修复入口").callback_data;
    await f.bot.handleUpdate(f.callback(repair, list.id!, 42));
    const prepared = f.calls.filter(call => call.method === "editMessageText").at(-1)!;
    const pick = prepared.data.reply_markup.inline_keyboard[0][0].callback_data;
    expect(pick).toMatch(/^sb_pick_/);
    f.setFailure((method, data) => method === "editForumTopic" && data.message_thread_id === 41 ? { error_code: 400, description: "Bad Request: TOPIC_ID_INVALID" } : undefined);
    await f.bot.handleUpdate(f.callback(pick, list.id!, 42));
    expect(f.calls.filter(call => call.method === "sendMessage" && call.data.message_thread_id === 43)).toHaveLength(1);
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(3);
  });
  it("SDK 恢复失败说明具体阶段且不泄露原错误, 重试复用原窗口", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const f = fixture(); await f.bot.handleUpdate(f.update("/sessions"));
      const list = f.calls.find(call => call.method === "sendMessage" && call.data.text.includes("选择 Pi 会话"))!;
      const pick = list.data.reply_markup.inline_keyboard[0][0].callback_data;
      f.activate.mockRejectedValueOnce(new Error("PRIVATE_TOKEN_AND_PATH"));
      await f.bot.handleUpdate(f.callback(pick, list.id!, 41));
      const text = f.calls.filter(call => call.method === "sendMessage").at(-1)!.data.text;
      expect(text).toContain("恢复 Pi 会话"); expect(text).toMatch(/诊断码 [a-f0-9]{8}/);
      expect(text).not.toContain("PRIVATE_TOKEN"); expect(JSON.stringify(log.mock.calls)).not.toContain("PRIVATE_TOKEN");
      await f.bot.handleUpdate(f.callback(pick, list.id!, 41));
      expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(2);
      expect(f.calls.filter(call => call.method === "sendMessage" && call.data.message_thread_id === 42)).toHaveLength(1);
    } finally { log.mockRestore(); }
  });
  it("历史发送权限失败不重建话题, 错误区分于 SDK 恢复且可安全重试", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const f = fixture(); await f.bot.handleUpdate(f.update("/sessions"));
      const list = f.calls.find(call => call.method === "sendMessage" && call.data.text.includes("选择 Pi 会话"))!;
      const pick = list.data.reply_markup.inline_keyboard[0][0].callback_data;
      f.setFailure((method, data) => method === "sendMessage" && data.message_thread_id === 42 ? { error_code: 403, description: "PRIVATE_TOKEN" } : undefined);
      await f.bot.handleUpdate(f.callback(pick, list.id!, 41));
      const text = f.calls.filter(call => call.method === "sendMessage").at(-1)!.data.text;
      expect(text).toContain("显示会话历史"); expect(text).toContain("Telegram 拒绝当前权限");
      expect(text).not.toContain("PRIVATE_TOKEN");
      f.setFailure(undefined); await f.bot.handleUpdate(f.callback(pick, list.id!, 41));
      expect(f.activate).toHaveBeenCalledTimes(1);
      expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(2);
    } finally { log.mockRestore(); }
  });
  it("列表窗口与聊天窗口分开, 聊天历史不泄漏到列表, 重复打开复用", async () => {
    const f = fixture();
    await f.bot.handleUpdate(f.update("/sessions"));
    await f.bot.handleUpdate(f.update("/sessions"));
    // 测试命令从普通来源打开, 真实列表选择回调调用同一控制器
    await f.bot.handleUpdate(f.update("/open_a"));
    await f.bot.handleUpdate(f.update("/open_a"));
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(2);
    const history = f.calls.find(call => call.method === "sendMessage" && call.data.text.includes("记录 A"))!;
    expect(history.data.message_thread_id).toBe(42);
    expect(f.calls.some(call => call.method === "sendMessage" && call.data.message_thread_id === 41 && call.data.text.includes("记录 A"))).toBe(false);
    expect(f.activate).toHaveBeenCalledTimes(1);
    const state = readFileSync(path.join(f.dir!, "session-windows-5.json"), "utf8");
    expect(state).not.toContain("/private/"); expect(state).not.toContain("记录 A");
  });
  it.each(["message thread not found", "TOPIC_ID_INVALID", "TOPIC_DELETED"])("重启后列表话题失效时重建, 保留会话与聊天绑定: %s", async description => {
    const first = fixture();
    await first.bot.handleUpdate(first.update("/sessions"));
    await first.bot.handleUpdate(first.update("/open_a"));
    first.controller.close();
    const file = path.join(first.dir!, "session-windows-5.json");
    const before = JSON.parse(readFileSync(file, "utf8"));
    const next = fixture(first.dir); next.setThread(42);
    next.setFailure((method, data) => method === "editForumTopic" && data.message_thread_id === 41
      ? { error_code: 400, description: `Bad Request: ${description}` } : undefined);
    await next.bot.handleUpdate(next.update("/sessions"));
    const state = JSON.parse(readFileSync(file, "utf8"));
    expect(state.browsers).toEqual([{ chatId: 100, threadId: 43 }]);
    expect(state.windows).toEqual(before.windows);
    expect(next.calls.filter(call => call.method === "createForumTopic")).toHaveLength(1);
    const display = next.calls.find(call => call.method === "sendMessage" && call.data.text.includes("选择 Pi 会话"))!;
    expect(display.data.message_thread_id).toBe(43);
    expect(JSON.stringify(display.data.reply_markup)).toContain("会话 B");
    expect(next.activate).not.toHaveBeenCalled();
    await next.bot.handleUpdate(next.update("/sessions"));
    expect(next.calls.filter(call => call.method === "createForumTopic")).toHaveLength(1);
  });
  it("来源也是已删除列表时成功重建不再向根上下文发送导航", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/sessions"));
    f.setFailure((method, data) => ["editForumTopic", "sendMessage"].includes(method) && data.message_thread_id === 41
      ? { error_code: 400, description: "Bad Request: message thread not found" } : undefined);
    await f.bot.handleUpdate(f.update("/sessions", 41));
    expect(f.calls.some(call => call.method === "sendMessage" && !call.data.message_thread_id)).toBe(false);
    expect(f.calls.at(-1)!.data.message_thread_id).toBe(42);
  });
  it.each(["Bad Request: TOPIC_NOT_MODIFIED", "Bad Request: message is not modified"])("有效窗口的幂等更新不重建: %s", async description => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/sessions"));
    f.setFailure(method => method === "editForumTopic" ? { error_code: 400, description } : undefined);
    await f.bot.handleUpdate(f.update("/sessions"));
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(1);
    expect(f.calls.at(-1)!.data.message_thread_id).toBe(41);
  });
  it.each([403, 429, 500])("权限、限流或服务异常不重建也不改映射: %s", async error_code => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/sessions"));
    const file = path.join(f.dir!, "session-windows-5.json");
    const before = readFileSync(file, "utf8");
    f.setFailure(method => method === "editForumTopic" ? { error_code, description: "message thread not found" } : undefined);
    await f.bot.handleUpdate(f.update("/sessions"));
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(1);
  });
  it("网络结果不明确时不重建, 重建失败时保留旧映射", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/sessions"));
    const file = path.join(f.dir!, "session-windows-5.json");
    const before = readFileSync(file, "utf8");
    f.setFailure(method => { if (method === "editForumTopic") throw new Error("网络超时"); return undefined; });
    await f.bot.handleUpdate(f.update("/sessions"));
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(1);
    expect(readFileSync(file, "utf8")).toBe(before);
    f.setFailure(method => method === "editForumTopic" ? { error_code: 400, description: "Bad Request: message thread not found" }
      : method === "createForumTopic" ? { error_code: 403, description: "Forbidden" } : undefined);
    await f.bot.handleUpdate(f.update("/sessions"));
    expect(readFileSync(file, "utf8")).toBe(before);
  });
  it("并发发现旧话题失效时最多重建一次", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/sessions"));
    f.setFailure((method, data) => method === "editForumTopic" && data.message_thread_id === 41
      ? { error_code: 400, description: "Bad Request: message thread not found" } : undefined);
    await Promise.all([f.bot.handleUpdate(f.update("/sessions")), f.bot.handleUpdate(f.update("/sessions"))]);
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(2);
  });
  it("同一列表连续点击不同会话和再次点击原会话, 保持两个独立窗口", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/sessions"));
    const display = f.calls.find(call => call.method === "sendMessage" && call.data.text.includes("选择 Pi 会话"))!;
    const buttons = display.data.reply_markup.inline_keyboard;
    const click = async (index: number) => f.bot.handleUpdate({ update_id: 1000 + f.calls.length, callback_query: {
      id: `click-${f.calls.length}`, from: { id: 100, is_bot: false, first_name: "Test" }, chat_instance: "test",
      data: buttons[index][0].callback_data,
      message: { message_id: display.id, date: 0, chat: { id: 100, type: "private" }, message_thread_id: 41, text: display.data.text },
    } } as any);
    await click(0); await click(1); await click(0);
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(3);
    expect(f.activate).toHaveBeenCalledTimes(2);
    expect(f.services.get(42).getInfo().sessionId).toBe("A");
    expect(f.services.get(43).getInfo().sessionId).toBe("B");
    expect(f.calls.filter(call => call.method === "sendMessage" && call.data.message_thread_id === 41)).toHaveLength(1);
    expect(f.calls.some(call => call.method === "sendMessage" && !call.data.message_thread_id)).toBe(false);
    expect(f.calls.some(call => (JSON.stringify(call.data.reply_markup) ?? "").includes("进入聊天窗口"))).toBe(false);
  });
  it.each(["message thread not found", "TOPIC_ID_INVALID", "TOPIC_DELETED"])("第二个会话已有的聊天窗口被删除后精确重建, 不影响第一个: %s", async description => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/sessions"));
    await f.bot.handleUpdate(f.update("/open_a")); await f.bot.handleUpdate(f.update("/open_b"));
    const file = path.join(f.dir!, "session-windows-5.json");
    const before = JSON.parse(readFileSync(file, "utf8"));
    f.setFailure((method, data) => method === "editForumTopic" && data.message_thread_id === 43
      ? { error_code: 400, description: `Bad Request: ${description}` } : undefined);
    await f.bot.handleUpdate(f.update("/open_b"));
    const after = JSON.parse(readFileSync(file, "utf8"));
    expect(after.browsers).toEqual(before.browsers);
    expect(after.windows[0]).toEqual(before.windows[0]);
    expect(after.windows[1].threadId).toBe(44);
    expect(after.windows[1].identity).toBe(before.windows[1].identity);
    expect(after.windows[1].previewMessageId).not.toBe(before.windows[1].previewMessageId);
    expect(f.calls.at(-1)!.data.message_thread_id).toBe(44);
    await f.bot.handleUpdate(f.update("/open_b"));
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(4);
  });
  it.each([403, 429, 500])("聊天窗口的权限或服务错误不能被当作已删除: %s", async error_code => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a"));
    const file = path.join(f.dir!, "session-windows-5.json"); const before = readFileSync(file, "utf8");
    f.setFailure(method => method === "editForumTopic" ? { error_code, description: "message thread not found" } : undefined);
    await expect(f.bot.handleUpdate(f.update("/open_a"))).rejects.toThrow();
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(1);
  });
  it("聊天窗口重建失败保留原绑定, 下次仍可重试", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a"));
    const file = path.join(f.dir!, "session-windows-5.json"); const before = readFileSync(file, "utf8");
    f.setFailure(method => method === "editForumTopic" ? { error_code: 400, description: "Bad Request: TOPIC_DELETED" }
      : method === "createForumTopic" ? { error_code: 403, description: "Forbidden" } : undefined);
    await expect(f.bot.handleUpdate(f.update("/open_a"))).rejects.toThrow();
    expect(readFileSync(file, "utf8")).toBe(before);
    f.setFailure(method => method === "editForumTopic" ? { error_code: 400, description: "Bad Request: TOPIC_DELETED" } : undefined);
    await f.bot.handleUpdate(f.update("/open_a"));
    expect(JSON.parse(readFileSync(file, "utf8")).windows[0].threadId).toBe(42);
  });
  it("关闭用户建话题后机器人仍创建列表, 从普通来源发 /sessions 不生成命令标题话题或导航", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/sessions", 90));
    expect(f.calls.filter(call => call.method === "createForumTopic").map(call => call.data.name)).toEqual(["📚 会话列表"]);
    expect(f.calls.filter(call => call.method === "sendMessage").map(call => call.data.message_thread_id)).toEqual([41]);
  });
  it("列表刷新在原消息重新读取目录, 换用新选择快照, 不创建话题或调用模型", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/sessions"));
    const display = f.calls.find(call => call.method === "sendMessage")!;
    const previousPick = display.data.reply_markup.inline_keyboard[0][0].callback_data;
    f.items.push({ ...f.items[0], id: "C", name: "新增会话", path: "/private/C.jsonl", modified: new Date(Date.now() + 10000) });
    const before = f.calls.length;
    await f.bot.handleUpdate(f.callback("sb_refresh", display.id!, 41));
    const edit = f.calls.slice(before).find(call => call.method === "editMessageText")!;
    expect(edit.data.message_id).toBe(display.id);
    expect(edit.data.reply_markup.inline_keyboard[0][0].text).toContain("新增会话");
    expect(f.calls.filter(call => call.method === "sendMessage")).toHaveLength(1);
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(1);
    await f.bot.handleUpdate(f.callback(previousPick, display.id!, 41));
    expect(f.activate).not.toHaveBeenCalled();
  });
  it("过期或重启后的列表刷新按钮仍可用, 不要求关闭标签页", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/sessions"));
    const display = f.calls.find(call => call.method === "sendMessage")!;
    const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now + 11 * 60 * 1000);
    cleanup.push(() => clock.mockRestore());
    await f.bot.handleUpdate(f.callback("sb_refresh", display.id!, 41));
    expect(f.calls.filter(call => call.method === "editMessageText")).toHaveLength(1);
    f.controller.close();
    const next = fixture(f.dir);
    await next.bot.handleUpdate(next.callback("sb_refresh", display.id!, 41));
    expect(next.calls.filter(call => call.method === "editMessageText")).toHaveLength(1);
    expect(next.calls.some(call => call.method === "sendMessage" || call.method === "createForumTopic")).toBe(false);
    expect(next.activate).not.toHaveBeenCalled();
  });
  it("列表刷新拒绝非本人或错误窗口, 查询失败保留旧列表并提示", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/sessions"));
    const display = f.calls.find(call => call.method === "sendMessage")!;
    await f.bot.handleUpdate(f.callback("sb_refresh", display.id!, 41, 200));
    await f.bot.handleUpdate(f.callback("sb_refresh", display.id!, 99));
    expect(f.calls.some(call => call.method === "editMessageText")).toBe(false);
    f.setFailure(method => method === "editMessageText" ? { error_code: 500, description: "Failed" } : undefined);
    await f.bot.handleUpdate(f.callback("sb_refresh", display.id!, 41));
    expect(f.calls.at(-1)!.data.text).toContain("列表刷新失败");
    expect(f.calls.at(-1)!.data.message_thread_id).toBe(41);
    expect(f.activate).not.toHaveBeenCalled();
  });
  it("会话刷新原位读取最新记录, 不创建窗口, 不把记录发往列表或根聊天", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a"));
    const display = f.calls.find(call => call.method === "sendMessage")!;
    expect(JSON.stringify(display.data.reply_markup)).toContain("🔄 刷新会话");
    f.services.get(41).getSession = () => ({ sessionManager: { getLeafId: () => "new-leaf", getBranch: () => [
      { id: "new-leaf", type: "message", message: { role: "assistant", content: "新增回复" } },
    ] } });
    await f.bot.handleUpdate(f.callback("sw_refresh", display.id!, 41));
    const edit = f.calls.find(call => call.method === "editMessageText")!;
    expect(edit.data.message_id).toBe(display.id);
    expect(edit.data.text).toContain("新增回复");
    expect(f.calls.filter(call => call.method === "sendMessage")).toHaveLength(1);
    expect(f.calls.filter(call => call.method === "createForumTopic")).toHaveLength(1);
    expect(f.activate).toHaveBeenCalledTimes(1);
  });
  it("只有列表打开失败且来源话题已删除时才向根聊天提示", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/sessions"));
    f.setFailure((method, data) => ["editForumTopic", "sendMessage"].includes(method) && data.message_thread_id === 41
      ? { error_code: 400, description: "Bad Request: TOPIC_DELETED" }
      : method === "createForumTopic" ? { error_code: 403, description: "Forbidden" } : undefined);
    await f.bot.handleUpdate(f.update("/sessions", 41));
    expect(f.calls.at(-1)!.method).toBe("sendMessage");
    expect(f.calls.at(-1)!.data.message_thread_id).toBeUndefined();
    expect(f.calls.at(-1)!.data.text).toContain("无法读取会话列表");
  });
  it("列表文字不进入模型, 两个聊天窗口回复独立放行", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/sessions"));
    await f.bot.handleUpdate(f.update("随便输入", 41));
    expect(f.fallback).not.toHaveBeenCalled();
    await f.bot.handleUpdate(f.update("/open_a")); await f.bot.handleUpdate(f.update("/open_b"));
    await f.bot.handleUpdate(f.update("回复 A", 42)); await f.bot.handleUpdate(f.update("回复 B", 43));
    expect(f.fallback).toHaveBeenCalledTimes(2);
    expect(f.services.get(42).getInfo().sessionId).toBe("A"); expect(f.services.get(43).getInfo().sessionId).toBe("B");
    await f.bot.handleUpdate(f.update("/new", 42));
    expect(f.fallback).toHaveBeenCalledTimes(2);
  });
  it("重启后从当前目录精确恢复绑定会话, 不因回复自动新建话题", async () => {
    const first = fixture(); await first.bot.handleUpdate(first.update("/open_a")); first.controller.close();
    const next = fixture(first.dir);
    await next.bot.handleUpdate(next.update("重启后的回复", 41));
    expect(next.activate).toHaveBeenCalledTimes(1);
    expect(next.services.get(41).getInfo().sessionId).toBe("A");
    expect(next.fallback).toHaveBeenCalledTimes(1);
    expect(next.calls.some(call => call.method === "createForumTopic")).toBe(false);
  });
  it("原文件消失、窗口身份变化或映射损坏时拒绝转交", async () => {
    const first = fixture(); await first.bot.handleUpdate(first.update("/open_a")); first.controller.close();
    const next = fixture(first.dir); next.items.splice(0, 1);
    await next.bot.handleUpdate(next.update("不能发给 B", 41));
    expect(next.fallback).not.toHaveBeenCalled(); expect(next.activate).not.toHaveBeenCalled();
    writeFileSync(path.join(first.dir!, "session-windows-5.json"), "损坏映射");
    const broken = fixture(first.dir); await broken.bot.handleUpdate(broken.update("不能执行", 41));
    expect(broken.fallback).not.toHaveBeenCalled(); expect(broken.activate).not.toHaveBeenCalled();
  });
  it("关闭功能后已有列表与聊天窗口不能被当作普通任务话题", async () => {
    const first = fixture(); await first.bot.handleUpdate(first.update("/sessions")); await first.bot.handleUpdate(first.update("/open_a")); first.controller.close();
    const disabled = fixture(first.dir, false);
    for (const thread of [41, 42]) await disabled.bot.handleUpdate(disabled.update("任务", thread));
    expect(disabled.fallback).not.toHaveBeenCalled(); expect(disabled.activate).not.toHaveBeenCalled();
  });
  it("记录按钮身份仍为内部绑定, 标题不显示摘要或会话 ID", async () => {
    const f = fixture(); await f.bot.handleUpdate(f.update("/open_a"));
    const title = f.calls.find(call => call.method === "createForumTopic")!.data.name;
    expect(title).toBe("💬 project · 会话 A");
    expect(title).not.toContain(historySessionKey({ sessionId: "A", sessionFile: "/private/A.jsonl" }));
  });
});
