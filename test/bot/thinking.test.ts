import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import { createThinkingControls } from "../../src/bot/thinking-controls.js";
import { createThinkingStream } from "../../src/bot/thinking-stream.js";
import { buildHistoryPages } from "../../src/bot/history-renderer.js";
import { buildRoleHistoryPages } from "../../src/bot/role-history.js";
import { subscribeToSession } from "../../src/pi-session.js";
import { createPromptHandler } from "../../src/bot/prompt-handler.js";

const target = { chatId: 123, messageThreadId: 42 };
function transport() {
  let id = 0;
  const api = {
    sendMessage: vi.fn(async () => ({ message_id: ++id })),
    editMessageText: vi.fn(async () => true),
    deleteMessage: vi.fn(async () => true),
    sendChatAction: vi.fn(async () => true),
    editMessageReplyMarkup: vi.fn(async () => true),
  };
  return { api, bot: { api, token: "1:fake", callbackQuery: vi.fn() } as any };
}
afterEach(() => vi.useRealTimers());

describe("思考显示", () => {
  it("命令默认开启、严格解析、持久化且按聊天隔离", async () => {
    const dir = mkdtempSync(join(tmpdir(), "telepi-thinking-"));
    try {
      const file = join(dir, "settings.json");
      let command: any;
      const { bot, api } = transport();
      bot.command = vi.fn((_name: string, handler: any) => { command = handler; });
      const controls = createThinkingControls(bot, file);
      expect(bot.command).toHaveBeenCalledWith("thoughts", expect.any(Function));
      expect(bot.command).not.toHaveBeenCalledWith("showthinking", expect.anything());
      const ctx = { chat: { id: 123 }, message: { message_thread_id: 42 }, api, match: "" } as any;
      expect(controls.enabled(target)).toBe(true);
      await command(ctx);
      expect(controls.enabled(target)).toBe(false);
      expect((api.sendMessage.mock.calls.at(-1) as any)[2].reply_markup.inline_keyboard[0][0]).toEqual({ text: "开启思考显示", callback_data: "thoughts_on" });
      expect(createThinkingControls(bot, file).enabled({ chatId: 123 })).toBe(false);
      expect(controls.enabled({ chatId: 456 })).toBe(true);
      await controls.show(ctx, target, "yes");
      expect(api.sendMessage.mock.calls.at(-1)?.[1]).toContain("用法");
      expect(controls.enabled(target)).toBe(false);
      await controls.show(ctx, target);
      expect(controls.enabled(target)).toBe(true);
      await controls.show(ctx, target, "status");
      expect(api.sendMessage.mock.calls.at(-1)?.[1]).toContain("思考显示: 开启");
      expect((api.sendMessage.mock.calls.at(-1) as any)[2].reply_markup.inline_keyboard[0][0]).toEqual({ text: "关闭思考显示", callback_data: "thoughts_off" });
      writeFileSync(file, "invalid");
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(controls.enabled(target)).toBe(false);
      warning.mockRestore();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("按钮切换持久化并编辑原消息, 重复点击幂等, 保存或编辑失败有反馈", async () => {
    const dir = mkdtempSync(join(tmpdir(), "telepi-thinking-buttons-"));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const file = join(dir, "settings.json");
      const { bot, api } = transport();
      bot.command = vi.fn();
      const controls = createThinkingControls(bot, file);
      const [pattern, handler] = bot.callbackQuery.mock.calls[0];
      const ctx = (action: string) => ({
        chat: { id: 123 }, match: pattern.exec(action),
        callbackQuery: { message: { chat: { id: 123 }, message_id: 7, message_thread_id: 42 } },
        answerCallbackQuery: vi.fn(async () => true),
      } as any);
      const off = ctx("thoughts_off");
      await handler(off);
      await handler(off);
      expect(controls.enabled(target)).toBe(false);
      expect(off.answerCallbackQuery).toHaveBeenCalledWith({ text: "思考显示已关闭" });
      expect(api.editMessageText).toHaveBeenLastCalledWith(123, 7, expect.stringContaining("思考显示: 关闭"), expect.objectContaining({
        reply_markup: expect.objectContaining({ inline_keyboard: [[{ text: "开启思考显示", callback_data: "thoughts_on" }]] }),
      }));
      expect(controls.enabled({ chatId: 456 })).toBe(true);
      const on = ctx("thoughts_on");
      await handler(on);
      expect(controls.enabled(target)).toBe(true);
      expect(api.editMessageText).toHaveBeenLastCalledWith(123, 7, expect.stringContaining("思考显示: 开启"), expect.objectContaining({
        reply_markup: expect.objectContaining({ inline_keyboard: [[{ text: "关闭思考显示", callback_data: "thoughts_off" }]] }),
      }));
      api.editMessageText.mockRejectedValueOnce(new Error("模拟编辑失败"));
      await handler(off);
      expect(controls.enabled(target)).toBe(false);
      expect(warning).toHaveBeenCalledWith("思考显示设置已保存, 但按钮状态未能刷新");
      const invalid = ctx("thoughts_on");
      invalid.callbackQuery.message.chat.id = 456;
      await handler(invalid);
      expect(invalid.answerCallbackQuery).toHaveBeenCalledWith({ text: "思考显示按钮已失效" });
      writeFileSync(file, "invalid");
      api.editMessageText.mockClear();
      await handler(on);
      expect(on.answerCallbackQuery).toHaveBeenLastCalledWith({ text: "保存失败, 思考显示开关未改变", show_alert: true });
      expect(api.editMessageText).not.toHaveBeenCalled();
      expect(api.sendMessage).not.toHaveBeenCalled();
    } finally { warning.mockRestore(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("状态别名只读, on/off 幂等, 旧布尔参数及无效参数不改变设置", async () => {
    const dir = mkdtempSync(join(tmpdir(), "telepi-thoughts-arguments-"));
    try {
      const file = join(dir, "settings.json");
      const { bot, api } = transport();
      bot.command = vi.fn();
      const controls = createThinkingControls(bot, file);
      const ctx = { api } as any;
      const pattern = bot.callbackQuery.mock.calls[0][0] as RegExp;
      expect(pattern.test("show_thinking_on")).toBe(false);
      for (const argument of ["s", "status", "  STATUS  "]) {
        await controls.show(ctx, target, argument);
        expect(api.sendMessage.mock.calls.at(-1)?.[1]).toContain("思考显示: 开启");
        expect(existsSync(file)).toBe(false);
      }
      for (const [argument, state] of [["off", false], ["on", true]] as const) {
        for (let repeat = 0; repeat < 2; repeat++) {
          await controls.show(ctx, target, argument);
          expect(controls.enabled(target)).toBe(state);
        }
        const before = readFileSync(file, "utf8");
        for (const query of ["s", "status"]) {
          await controls.show(ctx, target, query);
          expect(api.sendMessage.mock.calls.at(-1)?.[1]).toContain(`思考显示: ${state ? "开启" : "关闭"}`);
          expect(readFileSync(file, "utf8")).toBe(before);
        }
        for (const invalid of ["true", "false", "yes", "on off", "status extra"]) {
          await controls.show(ctx, target, invalid);
          expect(api.sendMessage.mock.calls.at(-1)?.[1]).toContain("用法: /thoughts");
          expect(readFileSync(file, "utf8")).toBe(before);
        }
      }
      writeFileSync(file, "损坏数据");
      for (const argument of ["", "s", "on"]) {
        await controls.show(ctx, target, argument);
        expect(api.sendMessage.mock.calls.at(-1)?.[1]).toContain("无法读取或保存思考显示设置");
        expect(readFileSync(file, "utf8")).toBe("损坏数据");
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("先确认占位送达, 并发请求只创建一条思考消息", async () => {
    const { bot, api } = transport();
    let release!: () => void;
    api.sendMessage.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ message_id: 1 });
    }));
    const stream = createThinkingStream(bot, target, true, 1000);
    let ready = false;
    const pending = stream.ensure().then(() => { ready = true; });
    const second = stream.ensure();
    await Promise.resolve();
    expect(ready).toBe(false);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    stream.append("接口返回的思考");
    release();
    await Promise.all([pending, second]);
    await stream.finish();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.editMessageText).toHaveBeenLastCalledWith(123, 1, "💭 思考\n\n接口返回的思考", expect.not.objectContaining({ parse_mode: expect.anything() }));
    expect(api.deleteMessage).not.toHaveBeenCalled();
  });

  it("无思考删除占位, 关闭时完全不调用 API", async () => {
    const { bot, api } = transport();
    const stream = createThinkingStream(bot, target, true, 10);
    await stream.ensure();
    await stream.finish();
    expect(api.deleteMessage).toHaveBeenCalledWith(123, 1);
    api.sendMessage.mockClear();
    const disabled = createThinkingStream(bot, target, false, 10);
    disabled.append("不展示");
    await disabled.ensure();
    await disabled.finish();
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("节流更新和长内容截断不新增消息", async () => {
    vi.useFakeTimers();
    const { bot, api } = transport();
    const stream = createThinkingStream(bot, target, true, 100);
    stream.append("第一段");
    await stream.ensure();
    stream.append("第二段");
    expect(api.editMessageText).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(api.editMessageText).toHaveBeenCalledTimes(1);
    stream.append("x".repeat(5000));
    await stream.finish();
    const last = api.editMessageText.mock.calls.at(-1) as any;
    expect(last[2]).toContain("完整记录请用 /history");
    expect(last[2].length).toBeLessThan(4096);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    expect(api.editMessageText).toHaveBeenCalledTimes(2);
  });

  it("仅转发 SDK 实际提供的 thinking_delta", () => {
    let listener: any;
    const thinking = vi.fn();
    const text = vi.fn();
    subscribeToSession({ subscribe: (fn: any) => { listener = fn; return () => {}; } } as any, {
      onTextDelta: text, onThinkingDelta: thinking, onToolStart: vi.fn(), onToolUpdate: vi.fn(), onToolEnd: vi.fn(), onAgentEnd: vi.fn(),
    });
    listener({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "分析" } });
    listener({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "正文" } });
    listener({ type: "message_update", assistantMessageEvent: { type: "thinking_start" } });
    expect(thinking).toHaveBeenCalledExactlyOnceWith("分析");
    expect(text).toHaveBeenCalledExactlyOnceWith("正文");
  });

  for (const render of [buildHistoryPages, buildRoleHistoryPages]) {
    it(`${render.name}: 历史按开关展示思考, 不包含签名和工具结果`, () => {
      const entries = [
        { type: "message", message: { role: "assistant", content: [
          { type: "thinking", thinking: "<模型思考>", thinkingSignature: "secret-signature" },
          { type: "text", text: "正文结果" },
        ] } },
        { type: "message", message: { role: "toolResult", content: "secret-output" } },
      ];
      const shown = render(entries, true).pages.join("");
      expect(shown).toContain("💭 思考");
      expect(shown).toContain("模型思考");
      expect(shown).toContain("正文结果");
      expect(shown).not.toContain("secret");
      expect(render(entries, false).pages.join("")).not.toContain("模型思考");
    });
  }

  for (const mode of ["正文先到", "思考先到", "无思考", "关闭", "失败"]) {
    it(`${mode}: 思考始终在正文前且交错输出不拆正文`, async () => {
      const { bot, api } = transport();
      let callbacks: any;
      let flow: Promise<void> | undefined;
      const service = {
        bindExtensions: async () => {},
        subscribe: (value: any) => { callbacks = value; return () => {}; },
        prompt: async () => {
          if (mode === "思考先到") callbacks.onThinkingDelta("先分析");
          callbacks.onTextDelta("这个");
          if (mode !== "无思考") callbacks.onThinkingDelta("分析工具逻辑");
          await Promise.resolve();
          callbacks.onTextDelta("工具的执行逻辑是 xxx");
          if (mode === "失败") throw new Error("模拟失败");
        },
      };
      const handle = createPromptHandler({
        bot, toolVerbosity: "none", editDebounceMs: 10, typingIntervalMs: 10000,
        showThinking: () => mode !== "关闭", isBusy: () => false,
        ensureActiveSession: async () => service as any,
        taskRunner: { tryStartPrompt: (_target: any, _text: string, run: () => Promise<void>) => { flow = run(); return "started"; } } as any,
        syncChatScopedCommands: async () => {}, refreshChatScopedCommands: async () => {}, extensionDialogs: {} as any, sendBusyReply: async () => {},
      });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await handle({ api } as any, target, "任务");
        await flow;
        const calls = api.sendMessage.mock.calls as any[];
        if (mode === "关闭") {
          expect(calls).toHaveLength(1);
          expect(calls[0][1]).not.toContain("思考");
          expect(api.deleteMessage).not.toHaveBeenCalled();
        } else {
          expect(calls).toHaveLength(2);
          expect(calls[0][1]).toContain("💭");
          expect(calls[1][1]).not.toContain("💭");
          if (mode === "无思考") expect(api.deleteMessage).toHaveBeenCalledWith(123, 1);
          else expect((api.editMessageText.mock.calls as any[]).some(call => call[1] === 1 && call[2].includes("分析工具逻辑"))).toBe(true);
        }
        const bodyId = mode === "关闭" ? 1 : 2;
        const texts = [...calls.filter((_call, index) => index === bodyId - 1).map(call => call[1]), ...(api.editMessageText.mock.calls as any[]).filter(call => call[1] === bodyId).map(call => call[2])];
        expect(texts.at(-1)).toContain("这个工具的执行逻辑是 xxx");
      } finally { error.mockRestore(); }
    });
  }
});
