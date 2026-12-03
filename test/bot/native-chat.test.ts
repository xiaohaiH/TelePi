import { describe, it, expect, vi } from "vitest";
import { Bot } from "grammy";
import { buildRoleHistoryPages } from "../../src/bot/role-history.js";
import { createSessionBrowser } from "../../src/bot/session-browser.js";
import { createBotChatState } from "../../src/bot/chat-state.js";
import { shareConversationState } from "../../src/bot/conversation-queue.js";

describe("共享会话忙碌状态", () => {
  it("历史窗口转写阻止源话题并发, 提示记忆也共享", () => {
    const original = createBotChatState();
    const source = { chatId: 100, messageThreadId: 1 };
    const window = { chatId: 100, messageThreadId: 42 };
    const state = shareConversationState(original, target => target.messageThreadId === 42 ? source : target);
    state.beginTranscribing(window); expect(state.isLocallyBusy(source)).toBe(true);
    state.endTranscribing(window); expect(state.isLocallyBusy(source)).toBe(false);
    state.beginProcessing(window, "同一条输入"); expect(state.getLastPrompt(source)).toBe("同一条输入");
    state.endProcessing(source); expect(state.isLocallyBusy(window)).toBe(false);
    state.clearPromptMemory(window); expect(state.getLastPrompt(source)).toBeUndefined();
  });
});

describe("原生历史角色格式", () => {
  it("双方都有标记, 用户内容斜体且 HTML 转义", () => {
    const view = buildRoleHistoryPages([
      { type: "message", message: { role: "user", content: "<tag>&消息" } },
      { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "PRIVATE_THINKING" }, { type: "text", text: "回答" }] } },
      { type: "message", message: { role: "system", content: "PRIVATE_SYSTEM" } },
    ]);
    expect(view.pages.join("")).toContain("🔵👤 你");
    expect(view.pages.join("")).toContain("<i>&lt;tag&gt;&amp;消息</i>");
    expect(view.pages.join("")).toContain("🟢🤖 助手");
    expect(view.pages.join("")).not.toContain("PRIVATE_");
  });
  it("超长转义内容逐页闭合标签, 不截断 emoji 或超过报文预算", () => {
    const view = buildRoleHistoryPages([{ type: "message", message: { role: "user", content: "<&😀".repeat(3000) } }]);
    expect(view.pages.length).toBeGreaterThan(1);
    for (const page of view.pages) {
      expect(page.length).toBeLessThanOrEqual(2900);
      expect(page.match(/<i>/g)?.length).toBe(page.match(/<\/i>/g)?.length);
      expect(page).not.toMatch(/&(?:a|am|amp|l|lt|g|gt)$/);
    }
  });
  it("保留消息和文字总量上限", () => {
    const view = buildRoleHistoryPages(Array.from({ length: 1001 }, () => ({ type: "message", message: { role: "user", content: "正文" } })));
    expect(view.shownMessages).toBe(1000); expect(view.truncated).toBe(true);
  });
});

function browser() {
  const bot = new Bot("12345:FAKE");
  (bot as any).botInfo = { id: 5, is_bot: true, first_name: "Test", username: "test_bot" };
  const api: Array<{ method: string; data: any; id?: number }> = [];
  let id = 1;
  let busy = false;
  const items = Array.from({ length: 25 }, (_, index) => ({ id: `id-${index}`, path: `/private/${index}.jsonl`, name: `条目-${index}`, cwd: index % 2 ? "/project/Beta" : "/project/Alpha", firstMessage: `首条-${index}`, messageCount: 1, modified: new Date(2026, 0, 25 - index) }));
  const select = vi.fn(async () => {});
  const fallback = vi.fn();
  bot.api.config.use(async (_prev, method, data) => {
    const call = { method, data, id: undefined as number | undefined }; api.push(call);
    if (method === "sendMessage") { call.id = ++id; return { ok: true, result: { message_id: id, chat: { id: data.chat_id, type: "private" }, text: data.text } } as any; }
    return { ok: true, result: true } as any;
  });
  createSessionBrowser({ bot, getOrCreateSession: async () => ({ listAllSessions: async () => items }) as any, isBusy: () => busy, select });
  bot.command("sessions", fallback);
  const command = (arg = "") => bot.handleUpdate({ update_id: ++id, message: { message_id: ++id, date: 0, chat: { id: 100, type: "private" }, from: { id: 100, first_name: "T", is_bot: false }, text: "/sessions" + (arg ? " " + arg : ""), entities: [{ type: "bot_command", offset: 0, length: 9 }] } } as any);
  const callback = (data: string, messageId: number, owner = 100) => bot.handleUpdate({ update_id: ++id, callback_query: { id: "cb", chat_instance: "c", from: { id: owner, first_name: "T", is_bot: false }, data, message: { message_id: messageId, date: 0, chat: { id: owner, type: "private" }, text: "列表" } } } as any);
  return { api, select, fallback, command, callback, setBusy: () => { busy = true; } };
}

describe("原生会话检索与跳页", () => {
  it("最近排序、直接跳到第四页, 回调不包含本机路径", async () => {
    const f = browser(); await f.command(); await f.command("--page 4");
    const view = f.api.filter(v => v.method === "sendMessage").at(-1)!;
    expect(view.data.text).toContain("第 4/4 页");
    expect(JSON.stringify(view.data.reply_markup)).not.toContain("/private/");
    expect(view.data.reply_markup.inline_keyboard[0][0].text).toContain("条目-24");
  });
  it("搜索与项目筛选可以组合并清除", async () => {
    const f = browser(); await f.command("--project Alpha"); await f.command("--search 条目-2");
    expect(f.api.at(-1)!.data.text).toContain("筛选 4/25");
    await f.command("--clear"); expect(f.api.at(-1)!.data.text).toContain("筛选 25/25");
  });
  it("选择绑定用户/消息, 跨聊天和旧消息不触发选择", async () => {
    const f = browser(); await f.command(); const view = f.api.at(-1)!;
    const data = view.data.reply_markup.inline_keyboard[0][0].callback_data;
    await f.callback(data, view.id!, 200); await f.callback(data, -1);
    expect(f.select).not.toHaveBeenCalled();
    await f.callback(data, view.id!); expect(f.select).toHaveBeenCalledTimes(1);
  });
  it("非法页码不会选中会话, 忙碌时不切换, 保留路径接口", async () => {
    const f = browser(); await f.command(); await f.command("--page 999");
    expect(f.api.at(-1)!.data.text).toContain("页码超出"); expect(f.select).not.toHaveBeenCalled();
    await f.command("/private/old.jsonl"); expect(f.fallback).toHaveBeenCalledTimes(1);
    f.setBusy(); await f.command(); expect(f.api.at(-1)!.data.text).toContain("任务尚未结束");
  });
});
