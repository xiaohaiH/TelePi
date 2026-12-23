import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Api, Bot, type Context } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindReplyCallbacks, createQuoteControls, withQuoteReplies } from "../../src/bot/quote-replies.js";
import { createTaskNotificationSettings } from "../../src/bot/task-notification-settings.js";
import { safeReply, getTelegramTarget } from "../../src/bot/telegram-transport.js";
import { createPromptHandler } from "../../src/bot/prompt-handler.js";
import { createChatTaskRunner } from "../../src/bot/chat-task-runner.js";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); vi.restoreAllMocks(); });

function setup(file?: string) {
  const dir = mkdtempSync(join(tmpdir(), "telepi-quote-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const stateFile = file ?? join(dir, "quote-replies.json");
  const bot = new Bot<Context>("123:test");
  bot.botInfo = { id: 123, is_bot: true, first_name: "测试", username: "test_bot", can_join_groups: true, can_read_all_group_messages: true, supports_inline_queries: false };
  const sent: { method: string; payload: any }[] = [];
  let messageId = 1000;
  const wire = vi.fn(async (_previous: any, method: string, payload: any) => {
    sent.push({ method, payload });
    return { ok: true, result: method.startsWith("send") ? { message_id: ++messageId, chat: { id: payload.chat_id }, date: 1, text: payload.text } : true } as any;
  });
  bot.api.config.use(wire);
  // 鉴权先于引用中间件和命令, 非白名单用户不能改设置
  bot.use(async (ctx, next) => { if (ctx.from?.id === 7) await next(); });
  const controls = createQuoteControls(bot, stateFile);
  const settings = createTaskNotificationSettings(stateFile, true);
  let updateId = 0;
  const update = (text = "任务", id = 10, chatId = 7, threadId?: number, type = "private", userId = 7) => ({
    update_id: ++updateId,
    message: { message_id: id, date: 1, chat: { id: chatId, type }, from: { id: userId, is_bot: false, first_name: "用户" }, text,
      ...(threadId === undefined ? {} : { message_thread_id: threadId, is_topic_message: true }),
      ...(text.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] } : {}),
    },
  } as any);
  const texts = () => sent.filter(item => item.method === "sendMessage");
  return { bot, controls, settings, stateFile, wire, sent, update, texts };
}

function expectReply(payload: any, messageId: number) {
  expect(payload.reply_parameters).toEqual({ message_id: messageId, allow_sending_without_reply: true });
}

describe("按聊天控制引用回复", () => {
  it("默认开启、命令开启和关闭、参数校验、状态查询、持久化及鉴权", async () => {
    const f = setup();
    expect(f.controls.enabled({ chatId: 7 })).toBe(true);
    await f.bot.handleUpdate(f.update("/quote status", 1));
    expect(f.texts().at(-1)?.payload.text).toContain("引用回复: 开启");
    expectReply(f.texts().at(-1)?.payload, 1);
    await f.bot.handleUpdate(f.update("/quote on", 2));
    expectReply(f.texts().at(-1)?.payload, 2);
    expect(f.controls.enabled({ chatId: 7, messageThreadId: 42 })).toBe(true);
    expect(f.controls.enabled({ chatId: 8 })).toBe(true);
    expect(setup(f.stateFile).controls.enabled({ chatId: 7 })).toBe(true);
    await f.bot.handleUpdate(f.update("/quote yes", 3));
    expect(f.texts().at(-1)?.payload.text).toContain("用法");
    expect(f.controls.enabled({ chatId: 7 })).toBe(true);
    await f.bot.handleUpdate(f.update("/quote off", 4));
    expect(f.texts().at(-1)?.payload.reply_parameters).toBeUndefined();
    await f.bot.handleUpdate(f.update("/quote on", 5));
    expectReply(f.texts().at(-1)?.payload, 5);
    await f.bot.handleUpdate(f.update("/quote off", 6));
    expect(setup(f.stateFile).controls.enabled({ chatId: 7 })).toBe(false);
    const before = readFileSync(f.stateFile, "utf8");
    await f.bot.handleUpdate(f.update("/quote on", 7, 7, undefined, "private", 99));
    expect(readFileSync(f.stateFile, "utf8")).toBe(before);
  });

  it("裸命令连续切换, 同一聊天话题共享且关闭或开启均在重建后保留", async () => {
    const f = setup();
    await f.bot.handleUpdate(f.update("/quote", 11, 7, 42));
    expect(f.texts().at(-1)?.payload.text).toContain("引用回复: 关闭");
    expect(f.texts().at(-1)?.payload.reply_parameters).toBeUndefined();
    expect(setup(f.stateFile).controls.enabled({ chatId: 7 })).toBe(false);
    await f.bot.handleUpdate(f.update("/quote", 12, 7, 43));
    expect(f.texts().at(-1)?.payload.text).toContain("引用回复: 开启");
    expectReply(f.texts().at(-1)?.payload, 12);
    expect(setup(f.stateFile).controls.enabled({ chatId: 7, messageThreadId: 42 })).toBe(true);
    expect(f.controls.enabled({ chatId: 8 })).toBe(true);
  });

  it("状态别名只读且不创建文件, 大小写和首尾空白兼容", async () => {
    const f = setup();
    for (const argument of ["s", "status", "  STATUS  "]) {
      await f.bot.handleUpdate(f.update(`/quote ${argument}`));
      expect(f.texts().at(-1)?.payload.text).toContain("引用回复: 开启");
      expect(existsSync(f.stateFile)).toBe(false);
    }
    for (const state of [false, true]) {
      f.settings.set(7, state);
      const before = readFileSync(f.stateFile, "utf8");
      for (const argument of ["s", "status", "S"]) {
        await f.bot.handleUpdate(f.update(`/quote ${argument}`));
        expect(f.texts().at(-1)?.payload.text).toContain(`引用回复: ${state ? "开启" : "关闭"}`);
        expect(readFileSync(f.stateFile, "utf8")).toBe(before);
      }
    }
  });

  it("显式参数重复执行幂等, 无效参数不切换或写入设置", async () => {
    const f = setup();
    for (const [argument, state] of [["off", false], ["on", true]] as const) {
      for (let repeat = 0; repeat < 2; repeat++) {
        await f.bot.handleUpdate(f.update(`/quote ${argument}`));
        expect(f.controls.enabled({ chatId: 7 })).toBe(state);
        expect(f.texts().at(-1)?.payload.text).toContain(`引用回复: ${state ? "开启" : "关闭"}`);
      }
      const before = readFileSync(f.stateFile, "utf8");
      for (const invalid of ["true", "false", "yes", "toggle", "on off", "status extra"]) {
        await f.bot.handleUpdate(f.update(`/quote ${invalid}`));
        expect(f.texts().at(-1)?.payload.text).toContain("用法");
        expect(readFileSync(f.stateFile, "utf8")).toBe(before);
      }
    }
  });

  it("群聊和私聊话题、长消息每个分段与直接发送均引用原消息, 编辑不加引用", async () => {
    const f = setup();
    f.settings.set(7, true);
    f.settings.set(-100, true);
    f.bot.on("message:text", async ctx => {
      await safeReply(ctx, "甲".repeat(7000));
      await ctx.api.sendMessage(ctx.chat.id, "工具输出", { message_thread_id: ctx.message.message_thread_id });
      await ctx.api.editMessageText(ctx.chat.id, 1001, "更新正文");
    });
    for (const [chatId, type] of [[7, "private"], [-100, "supergroup"]] as const) {
      f.sent.length = 0;
      await f.bot.handleUpdate(f.update("任务", 12, chatId, 42, type));
      expect(f.texts()).toHaveLength(3);
      for (const { payload } of f.texts()) { expectReply(payload, 12); expect(payload.message_thread_id).toBe(42); }
      expect(f.sent.find(item => item.method === "editMessageText")?.payload.reply_parameters).toBeUndefined();
    }
  });

  it("跨聊天、跨话题、已有显式引用及无来源后台消息不覆盖", async () => {
    const f = setup();
    f.settings.set(7, true);
    f.bot.on("message:text", async ctx => {
      await ctx.api.sendMessage(7, "主聊天通知");
      await ctx.api.sendMessage(7, "另一话题", { message_thread_id: 43 });
      await ctx.api.sendMessage(8, "另一聊天", { message_thread_id: 42 });
      await ctx.api.sendMessage(7, "显式引用", { message_thread_id: 42, reply_parameters: { message_id: 99 } });
    });
    await f.bot.handleUpdate(f.update("任务", 12, 7, 42));
    await f.bot.api.sendMessage(7, "无来源", { message_thread_id: 42 });
    expect(f.texts().map(item => item.payload.reply_parameters)).toEqual([undefined, undefined, undefined, { message_id: 99 }, undefined]);
  });

  it("按钮仅沿用用户引用, 不引用机器人自身或猜测无来源按钮", async () => {
    const f = setup();
    f.settings.set(7, true);
    f.bot.on("callback_query:data", async ctx => {
      await ctx.api.sendMessage(7, "操作结果", { message_thread_id: 42 });
    });
    const message = f.update("用户任务", 12, 7, 42).message;
    for (const quoted of [message, undefined, { ...message, from: { ...message.from, is_bot: true } }]) {
      await f.bot.handleUpdate({ update_id: 100, callback_query: {
        id: "button", chat_instance: "1", data: "action", from: message.from,
        message: { ...message, message_id: 1001, from: f.bot.botInfo, reply_to_message: quoted },
      } } as any);
    }
    expectReply(f.texts()[0].payload, 12);
    expect(f.texts()[1].payload.reply_parameters).toBeUndefined();
    expect(f.texts()[2].payload.reply_parameters).toBeUndefined();
  });

  it("设置损坏时不引用、不覆盖坏文件, 给出保存失败提示", async () => {
    const f = setup();
    writeFileSync(f.stateFile, "损坏数据");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const text of ["/quote on", "/quote", "/quote s", "/quote status"]) {
      await f.bot.handleUpdate(f.update(text));
      expect(f.controls.enabled({ chatId: 7 })).toBe(false);
      expect(f.texts().at(-1)?.payload.text).toContain("无法读取或保存");
      expect(f.texts().at(-1)?.payload.reply_parameters).toBeUndefined();
      expect(readFileSync(f.stateFile, "utf8")).toBe("损坏数据");
    }
  });

  it("HTML 解析降级保留原引用和 allow_sending_without_reply 参数", async () => {
    const f = setup();
    f.settings.set(7, true);
    f.wire.mockImplementationOnce(async (_previous, method, payload) => {
      f.sent.push({ method, payload });
      return { ok: false, error_code: 400, description: "Bad Request: can't parse entities" } as any;
    });
    f.bot.on("message:text", ctx => safeReply(ctx, "<bad>", { fallbackText: "降级正文" }));
    await f.bot.handleUpdate(f.update("任务", 15));
    expect(f.texts()).toHaveLength(2);
    for (const { payload } of f.texts()) expectReply(payload, 15);
    expect(f.texts()[1].payload.text).toBe("降级正文");
  });

  it("延迟回调固定原消息且发送时读取开关, 附件专用 API 也引用来源", async () => {
    const f = setup();
    f.settings.set(7, true);
    const callbacks: (() => Promise<unknown>)[] = [];
    const fileApi = new Api("123:test");
    fileApi.config.use(f.wire);
    withQuoteReplies(fileApi);
    withQuoteReplies(fileApi);
    f.bot.on("message:text", async ctx => {
      const callback = bindReplyCallbacks({ send: () => fileApi.sendDocument(ctx.chat.id, "telegram-file-id", { message_thread_id: ctx.message.message_thread_id }) });
      callbacks.push(callback.send);
    });
    await f.bot.handleUpdate(f.update("附件任务一", 21, 7, 42));
    await f.bot.handleUpdate(f.update("附件任务二", 22, 7, 42));
    await callbacks[1](); await callbacks[0]();
    expectReply(f.sent[0].payload, 22); expectReply(f.sent[1].payload, 21);
    f.settings.set(7, false);
    await callbacks[0]();
    expect(f.sent[2].payload.reply_parameters).toBeUndefined();
  });

  it("真实队列与外部 SDK 事件不串引用, 思考、工具、扩展通知及多段正文均引用各自任务", async () => {
    const f = setup();
    f.settings.set(7, true);
    let busy = false;
    let callbacks: any;
    let extensions: any;
    const rounds: { callbacks: any; extensions: any; finish: () => void }[] = [];
    const service = {
      getInfo: () => ({ sessionId: "test-session", model: "test" }),
      bindExtensions: async (value: any) => { extensions = value; },
      subscribe: (value: any) => { callbacks = value; return () => {}; },
      prompt: () => new Promise<void>(resolve => { rounds.push({ callbacks, extensions, finish: resolve }); }),
    };
    const runner = createChatTaskRunner({ beginProcessing: () => { busy = true; }, endProcessing: () => { busy = false; }, onTaskError: error => { throw error; } });
    const handle = createPromptHandler({
      bot: f.bot, toolVerbosity: "all", editDebounceMs: 5, typingIntervalMs: 100000,
      taskRunner: runner, isBusy: () => busy, ensureActiveSession: async () => service as any,
      syncChatScopedCommands: async () => {}, refreshChatScopedCommands: async () => {},
      extensionDialogs: {} as any, sendBusyReply: async () => {},
    });
    f.bot.on("message:text", async ctx => { await handle(ctx, getTelegramTarget(ctx)!, ctx.message.text); });
    try {
      await f.bot.handleUpdate(f.update("第一条任务", 31, 7, 42));
      await vi.waitFor(() => expect(rounds).toHaveLength(1));
      await f.bot.handleUpdate(f.update("第二条任务", 32, 7, 42));
      expectReply(f.texts().find(item => item.payload.text.includes("消息已排队"))?.payload, 32);
      for (let i = 0; i < 2; i++) {
        await vi.waitFor(() => expect(rounds).toHaveLength(i + 1));
        const before = f.sent.length;
        const round = rounds[i];
        round.callbacks.onThinkingDelta("分析");
        round.callbacks.onToolStart("read", "tool");
        round.callbacks.onToolUpdate("tool", "工具结果");
        round.callbacks.onToolEnd("tool", false);
        round.extensions.uiContext.notify("扩展消息", "info");
        round.extensions.onError({ extensionPath: "test.ts", event: "test", error: "模拟扩展错误" });
        round.callbacks.onTextDelta("正文".repeat(4000));
        round.finish();
        await vi.waitFor(() => expect(i === 0 ? rounds.length === 2 : !busy).toBe(true));
        const messages = f.sent.slice(before).filter(item => item.method === "sendMessage");
        expect(messages.length).toBeGreaterThanOrEqual(6);
        for (const { payload } of messages) expectReply(payload, 31 + i);
      }
    } finally {
      runner.close();
      for (const round of rounds) round.finish();
      await vi.waitFor(() => expect(busy).toBe(false));
    }
  });
});
