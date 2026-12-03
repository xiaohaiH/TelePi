import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskNotificationSettings, sessionNotificationKey } from "../../src/bot/task-notification-settings.js";
import { createTaskNotificationControls } from "../../src/bot/task-notification-controls.js";
import { notificationPreview } from "../../src/bot/notification-preview.js";
import { notificationSessionAction } from "../../src/bot/notification-session-view.js";

function temporary() {
  const dir = mkdtempSync(join(tmpdir(), "telepi-notifications-"));
  return { file: join(dir, "settings.json"), close: () => rmSync(dir, { recursive: true, force: true }) };
}
function setup(file: string, session: string | undefined = "session-A") {
  const commands = new Map<string, (ctx: any) => Promise<void>>();
  const callbacks: { pattern: RegExp; handler: (ctx: any) => Promise<void> }[] = [];
  const api = { sendMessage: vi.fn(async () => ({ message_id: 10 })), editMessageText: vi.fn(async () => true), editMessageReplyMarkup: vi.fn(async () => true) };
  let selected = session;
  const controls = createTaskNotificationControls({ api, command: (name: string, handler: any) => commands.set(name, handler), callbackQuery: (pattern: RegExp, handler: any) => callbacks.push({ pattern, handler }) } as any, file, () => selected);
  const clickRaw = async (data: string, chatId = 100, messageChatId = chatId) => {
    const route = callbacks.find(route => route.pattern.test(data))!;
    expect(route).toBeDefined();
    const ctx = { chat: { id: chatId }, match: route.pattern.exec(data), callbackQuery: { message: { chat: { id: messageChatId }, message_id: 10, reply_markup: { inline_keyboard: [[{ text: "打开任务会话", url: "https://t.me/test_bot/42" }], [{ text: "显示会话记录", callback_data: notificationSessionAction({ threadId: 42, sessionKey: sessionNotificationKey("session-A") }) }], [{ text: "刷新历史", callback_data: notificationSessionAction({ threadId: 42, sessionKey: sessionNotificationKey("session-A"), refresh: true }) }], [{ text: "其他会话的记录", callback_data: notificationSessionAction({ threadId: 43, sessionKey: sessionNotificationKey("session-B") }) }]] } } }, answerCallbackQuery: vi.fn(async () => true) };
    await route.handler(ctx);
    return ctx;
  };
  const click = (scope: "g" | "s", enabled: boolean | undefined, sessionId: string | undefined = session, kind = "n") => clickRaw(`tn_${scope}_${enabled === undefined ? "inherit" : enabled ? "on" : "off"}_${sessionId ? sessionNotificationKey(sessionId) : "0"}_${kind}`);
  return { api, commands, controls, click, clickRaw, select: (id: string | undefined) => { selected = id; } };
}
const A = sessionNotificationKey("session-A");
const B = sessionNotificationKey("session-B");

describe("全局与会话通知", () => {
  it("默认会话 undefined, 六种组合由会话覆盖全局", () => {
    const temp = temporary();
    try {
      const state = createTaskNotificationSettings(temp.file);
      expect(state.state(100, A)).toEqual({ global: true, session: undefined, effective: true });
      for (const global of [false, true]) for (const session of [undefined, false, true]) {
        state.setGlobal(100, global); state.setSession(100, A, session);
        expect(state.state(100, A)).toEqual({ global, session, effective: session ?? global });
      }
    } finally { temp.close(); }
  });

  it("会话独立、聊天独立, 重建设置服务后保留, ID 不随窗口或名称变化", () => {
    const temp = temporary();
    try {
      const state = createTaskNotificationSettings(temp.file);
      state.setGlobal(100, false); state.setSession(100, A, true);
      const reloaded = createTaskNotificationSettings(temp.file);
      expect(reloaded.enabled(100, A)).toBe(true);
      expect(reloaded.enabled(100, B)).toBe(false);
      expect(reloaded.state(200, A)).toEqual({ global: true, session: undefined, effective: true });
      expect(sessionNotificationKey("session-A")).toBe(A);
      expect(A).not.toBe(B);
    } finally { temp.close(); }
  });

  it("旧版聊天开关迁移为全局开关, 首次保存前保留独立备份", () => {
    const temp = temporary();
    try {
      const legacy = JSON.stringify({ version: 1, chats: { "100": false, "200": true } });
      writeFileSync(temp.file, legacy);
      const state = createTaskNotificationSettings(temp.file);
      expect(state.state(100, A)).toEqual({ global: false, session: undefined, effective: false });
      expect(readFileSync(temp.file, "utf8")).toBe(legacy);
      state.setSession(100, A, true);
      expect(readFileSync(temp.file + ".before-global-session-v2.bak", "utf8")).toBe(legacy);
      expect(JSON.parse(readFileSync(temp.file, "utf8")).version).toBe(2);
      expect(state.enabled(200, B)).toBe(true);
    } finally { temp.close(); }
  });

  it("设置备份冲突时不覆盖原设置或用户备份", () => {
    const temp = temporary();
    try {
      const original = JSON.stringify({ version: 1, chats: { "100": false } });
      writeFileSync(temp.file, original);
      writeFileSync(temp.file + ".before-global-session-v2.bak", "用户备份");
      expect(() => createTaskNotificationSettings(temp.file).setGlobal(100, true)).toThrow();
      expect(readFileSync(temp.file, "utf8")).toBe(original);
      expect(readFileSync(temp.file + ".before-global-session-v2.bak", "utf8")).toBe("用户备份");
    } finally { temp.close(); }
  });

  it("损坏设置不恢复开启, 无效会话键不写入设置", () => {
    const temp = temporary();
    try {
      const state = createTaskNotificationSettings(temp.file);
      expect(() => state.setSession(100, "invalid", true)).toThrow();
      expect(existsSync(temp.file)).toBe(false);
      writeFileSync(temp.file, "损坏数据");
      expect(() => state.enabled(100, A)).toThrow();
      expect(() => state.setGlobal(100, false)).toThrow();
      expect(readFileSync(temp.file, "utf8")).toBe("损坏数据");
    } finally { temp.close(); }
  });

  it("实际发送逻辑覆盖六种组合, 不局限于面板显示", async () => {
    const temp = temporary();
    try {
      const instance = setup(temp.file);
      const state = createTaskNotificationSettings(temp.file);
      for (const global of [false, true]) for (const session of [undefined, false, true]) {
        state.setGlobal(100, global); state.setSession(100, A, session);
        instance.api.sendMessage.mockClear();
        await instance.controls.send(instance.api as any, { chatId: 100, messageThreadId: 42 }, { question: "问题", reply: "回复", sessionId: "session-A" });
        expect(instance.api.sendMessage).toHaveBeenCalledTimes((session ?? global) ? 1 : 0);
      }
    } finally { temp.close(); }
  });

  it("全局开时会话 false 立即静音, 恢复跟随后重新按全局发送", async () => {
    const temp = temporary();
    try {
      const instance = setup(temp.file);
      const result = await instance.click("s", false);
      expect(result.answerCallbackQuery).toHaveBeenCalledWith({ text: "本会话通知已关闭; 该会话不会发送通知" });
      expect(createTaskNotificationSettings(temp.file).enabled(100, A)).toBe(false);
      await instance.controls.send(instance.api as any, { chatId: 100 }, { question: "问题", reply: "回复", sessionId: "session-A" });
      expect(instance.api.sendMessage).not.toHaveBeenCalled();
      const restored = await instance.click("s", undefined);
      expect(restored.answerCallbackQuery).toHaveBeenCalledWith({ text: "本会话已恢复跟随全局; 该会话会发送通知" });
      await instance.controls.send(instance.api as any, { chatId: 100 }, { question: "问题", reply: "回复", sessionId: "session-A" });
      expect(instance.api.sendMessage).toHaveBeenCalledTimes(1);
    } finally { temp.close(); }
  });

  it("全局关、会话开时只发送已开启会话, 切换窗口后旧按钮不串会话", async () => {
    const temp = temporary();
    try {
      const instance = setup(temp.file);
      await instance.click("g", false);
      instance.select("session-B");
      await instance.click("s", true, "session-A");
      const state = createTaskNotificationSettings(temp.file);
      expect(state.enabled(100, A)).toBe(true);
      expect(state.enabled(100, B)).toBe(false);
      await instance.controls.send(instance.api as any, { chatId: 100 }, { question: "A", reply: "回复", sessionId: "session-A" });
      await instance.controls.send(instance.api as any, { chatId: 100 }, { question: "B", reply: "回复", sessionId: "session-B" });
      expect(instance.api.sendMessage).toHaveBeenCalledTimes(1);
    } finally { temp.close(); }
  });

  it("面板发主聊天, 显示两级状态和规则, 按钮符合 Telegram 长度限制", async () => {
    const temp = temporary();
    try {
      const instance = setup(temp.file);
      await instance.commands.get("notifications")!({ chat: { id: 100 }, message: { message_thread_id: 42 } });
      const [chat, text, options] = instance.api.sendMessage.mock.calls[0] as any[];
      expect(chat).toBe(100); expect(options).not.toHaveProperty("message_thread_id");
      expect(text).toContain("全局通知: 开启"); expect(text).toContain("本会话通知: 跟随全局"); expect(text).toContain("覆盖全局");
      const buttons = options.reply_markup.inline_keyboard.flat();
      expect(buttons.map((button: any) => button.callback_data)).toEqual([`tn_g_off_${A}_p`, `tn_s_on_${A}_p`, `tn_s_off_${A}_p`, `tn_s_inherit_${A}_p`]);
      expect(buttons.every((button: any) => Buffer.byteLength(button.callback_data) <= 64)).toBe(true);
    } finally { temp.close(); }
  });

  it("没有已加载会话时只显示全局开关, 不创建或猜测会话", async () => {
    const temp = temporary();
    try {
      const instance = setup(temp.file);
      instance.select(undefined);
      await instance.commands.get("notifications")!({ chat: { id: 100 } });
      const [, text, options] = instance.api.sendMessage.mock.calls[0] as any[];
      expect(text).toContain("未选择已加载会话");
      expect(options.reply_markup.inline_keyboard.flat().map((button: any) => button.callback_data)).toEqual(["tn_g_off_0_p"]);
    } finally { temp.close(); }
  });

  it("旧版关闭按钮只关闭全局, 不覆盖独立会话开关", async () => {
    const temp = temporary();
    try {
      const instance = setup(temp.file);
      createTaskNotificationSettings(temp.file).setSession(100, A, true);
      const result = await instance.clickRaw("task_notify_off_notice");
      expect(result.answerCallbackQuery).toHaveBeenCalledWith({ text: "全局通知已关闭" });
      expect(createTaskNotificationSettings(temp.file).state(100, A)).toEqual({ global: false, session: true, effective: true });
    } finally { temp.close(); }
  });

  it("无效会话、跨聊天消息和损坏设置不能改开关或假报成功", async () => {
    const temp = temporary();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const instance = setup(temp.file);
      const cross = await instance.clickRaw(`tn_s_on_${A}_n`, 100, 200);
      expect(cross.answerCallbackQuery).toHaveBeenCalledWith({ text: "通知开关消息已失效" });
      const invalid = await instance.clickRaw("tn_s_on_0_n");
      expect(invalid.answerCallbackQuery).toHaveBeenCalledWith({ text: "通知开关消息已失效" });
      const invalidGlobal = await instance.clickRaw("tn_g_inherit_0_p");
      expect(invalidGlobal.answerCallbackQuery).toHaveBeenCalledWith({ text: "通知开关消息已失效" });
      expect(existsSync(temp.file)).toBe(false);
      writeFileSync(temp.file, "损坏数据");
      const result = await instance.click("g", false);
      expect(result.answerCallbackQuery).toHaveBeenCalledWith({ text: "保存失败, 通知开关未改变", show_alert: true });
      await instance.controls.send(instance.api as any, { chatId: 100 }, { question: "问题", reply: "回复", sessionId: "session-A" });
      expect(instance.api.sendMessage).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); temp.close(); }
  });

  it("按钮刷新失败不回滚已保存状态, 记录回调保留且旧 URL 被移除", async () => {
    const temp = temporary();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const instance = setup(temp.file);
      await instance.click("g", false);
      const keyboard = (instance.api.editMessageReplyMarkup.mock.calls[0] as any[])[2].reply_markup.inline_keyboard.flat();
      expect(keyboard[0].callback_data).toBe(notificationSessionAction({ threadId: 42, sessionKey: A }));
      expect(keyboard[1].callback_data).toBe(notificationSessionAction({ threadId: 42, sessionKey: A, refresh: true }));
      expect(keyboard.some((button: any) => "url" in button)).toBe(false);
      instance.api.editMessageReplyMarkup.mockRejectedValueOnce(new Error("消息已删除"));
      await instance.click("s", true);
      expect(createTaskNotificationSettings(temp.file).state(100, A)).toEqual({ global: false, session: true, effective: true });
    } finally { warn.mockRestore(); temp.close(); }
  });

  it("恢复 undefined 会删除持久化覆盖值, 重启后随全局变化", () => {
    const temp = temporary();
    try {
      const state = createTaskNotificationSettings(temp.file);
      state.setGlobal(100, false); state.setSession(100, A, true); state.setSession(100, B, false);
      state.setSession(100, A, undefined);
      const saved = JSON.parse(readFileSync(temp.file, "utf8"));
      expect(Object.hasOwn(saved.chats["100"].sessions, A)).toBe(false);
      expect(saved.chats["100"].sessions[B]).toBe(false);
      const restarted = createTaskNotificationSettings(temp.file);
      expect(restarted.state(100, A)).toEqual({ global: false, session: undefined, effective: false });
      restarted.setGlobal(100, true);
      expect(restarted.enabled(100, A)).toBe(true);
      expect(restarted.enabled(100, B)).toBe(false);
    } finally { temp.close(); }
  });

  it("已保存的 false 覆盖值保留, 全局开启不能重新启用该会话", () => {
    const temp = temporary();
    try {
      writeFileSync(temp.file, JSON.stringify({ version: 2, chats: { "100": { global: true, sessions: { [A]: false } } } }));
      const state = createTaskNotificationSettings(temp.file);
      expect(state.state(100, A)).toEqual({ global: true, session: false, effective: false });
      expect(state.state(100, B)).toEqual({ global: true, session: undefined, effective: true });
    } finally { temp.close(); }
  });

  it("摘要格式不变, 长回复仍然最多两行短摘要", () => {
    expect(notificationPreview("问题\n换行", "第一行\n第二行\n第三行")).toEqual({ title: "问题 换行", body: "第一行\n第二行…" });
  });
});
