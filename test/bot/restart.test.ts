import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bot } from "grammy";
import { createRestartController } from "../../src/bot/restart.js";
import { registerUnboundSessionWindowGuard } from "../../src/bot/unbound-session-window.js";

const temporaryDirectories: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(env = { TELEPI_PM2_MANAGED: "1", pm_id: "0" }, useDefaultPath = false) {
  const directory = mkdtempSync(join(tmpdir(), "telepi-restart-"));
  temporaryDirectories.push(directory);
  const file = join(directory, ".tg", "restart-request.json");
  if (useDefaultPath) vi.stubEnv("TELEPI_CONFIG", join(directory, "config.env"));
  const commands = new Map<string, (ctx: any) => Promise<void>>();
  let callback: (ctx: any) => Promise<void>;
  let clock = 1_000_000;
  const restart = vi.fn();
  const api = { sendMessage: vi.fn(async (..._args: any[]) => ({ message_id: 10 })) };
  const options = { stateFile: useDefaultPath ? undefined : file, allowedUserIds: new Set([100, 200]), env, pid: 123, now: () => clock, restart };
  const controller = createRestartController(options);
  controller.register({ api, command: (name: string, handler: any) => commands.set(name, handler),
    callbackQuery: (_pattern: RegExp, handler: any) => { callback = handler; } } as any);
  const context = (user = 100, chat = 100, thread: number | null = 42) => ({
    from: { id: user }, chat: { id: chat }, me: { id: 5 },
    message: { ...(thread === null ? {} : { message_thread_id: thread }) },
  });
  const command = async (user = 100, chat = 100, thread: number | null = 42) => commands.get("restart")!(context(user, chat, thread));
  const token = () => (api.sendMessage.mock.calls.at(-1)?.[2] as any).reply_markup.inline_keyboard[0][0].callback_data.split("_").at(-1);
  const click = async (choice = "yes", user = 100, chat = 100, thread: number | null = 42, nonce = token()) => {
    const ctx = { ...context(user, chat, thread), message: undefined,
      callbackQuery: { message: { ...(thread === null ? {} : { message_thread_id: thread }) } }, match: ["", choice, nonce], answerCallbackQuery: vi.fn(async () => true) };
    await callback(ctx);
    return ctx;
  };
  const next = (overrides = {}) => createRestartController({ ...options, pid: 124, ...overrides });
  return { controller, file, api, restart, command, click, token, next, advance: (ms: number) => { clock += ms; } };
}

describe("Telegram 固定重启命令", () => {
  it("非 PM2 或缺少托管标记时只提示, 不退出进程", async () => {
    for (const env of [{}, { pm_id: "0" }, { TELEPI_PM2_MANAGED: "1" }]) {
      const f = fixture(env as any);
      await f.command();
      expect(f.api.sendMessage.mock.calls[0][1]).toContain("不是支持远程重启");
      expect(f.restart).not.toHaveBeenCalled();
      expect(existsSync(f.file)).toBe(false);
    }
  });

  it("不依赖 SDK 或模型, 确认后落盘并重启, 新进程向原话题只发送一次成功回执", async () => {
    const f = fixture();
    await f.command();
    expect(f.restart).not.toHaveBeenCalled();
    await f.click();
    expect(f.restart).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(f.file, "utf8"))).toMatchObject({ botId: 5, userId: 100, chatId: 100, threadId: 42, sourcePid: 123 });
    const next = f.next();
    await next.notifyReady(f.api as any, 5);
    expect(f.api.sendMessage).toHaveBeenLastCalledWith(100, "TelePi 重启成功", { message_thread_id: 42 });
    const count = f.api.sendMessage.mock.calls.length;
    await next.notifyReady(f.api as any, 5);
    expect(f.api.sendMessage).toHaveBeenCalledTimes(count);
    expect(existsSync(f.file)).toBe(false);
  });

  it("默认回执保存在外置配置目录的 .tg 下, 不使用仓库工作目录", async () => {
    const f = fixture(undefined, true);
    await f.command(); await f.click();
    expect(existsSync(f.file)).toBe(true);
    await f.next().notifyReady(f.api as any, 5);
    expect(existsSync(f.file)).toBe(false);
  });

  it("根聊天回执不伪造话题 ID", async () => {
    const f = fixture();
    await f.command(100, 100, null);
    await f.click("yes", 100, 100, null);
    await f.next().notifyReady(f.api as any, 5);
    expect(f.api.sendMessage).toHaveBeenLastCalledWith(100, "TelePi 重启成功", {});
  });

  it("非白名单无权发起, 其他用户、聊天或话题不能确认别人的请求", async () => {
    const f = fixture();
    await f.command(999);
    expect(f.api.sendMessage).not.toHaveBeenCalled();
    await f.command();
    const token = f.token();
    for (const [user, chat, thread] of [[200, 100, 42], [100, 200, 42], [100, 100, 43]]) {
      const ctx = await f.click("yes", user, chat, thread, token);
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: expect.stringContaining("已失效") });
    }
    expect(f.restart).not.toHaveBeenCalled();
    await f.click("yes", 100, 100, 42, token);
    expect(f.restart).toHaveBeenCalledOnce();
  });

  it("取消、过期和旧按钮不触发重启", async () => {
    const f = fixture();
    await f.command();
    const oldToken = f.token();
    await f.click("no");
    expect(f.api.sendMessage).toHaveBeenLastCalledWith(100, "已取消重启", { message_thread_id: 42 });
    await f.click("yes", 100, 100, 42, oldToken);
    await f.command();
    const expired = f.token();
    f.advance(60_001);
    await f.click("yes", 100, 100, 42, expired);
    expect(f.restart).not.toHaveBeenCalled();
    expect(existsSync(f.file)).toBe(false);
  });

  it("重复确认和重复命令只触发一次退出", async () => {
    const f = fixture();
    await f.command();
    const token = f.token();
    await f.click("yes", 100, 100, 42, token);
    await f.click("yes", 100, 100, 42, token);
    await f.command();
    expect(f.restart).toHaveBeenCalledOnce();
    expect(f.api.sendMessage.mock.calls.at(-1)?.[1]).toContain("正在重启");
  });

  it("回执写入失败时不退出服务", async () => {
    const f = fixture();
    // 先创建回执目录, 再用普通文件模拟不可写的目标父目录
    await f.command(); await f.click();
    f.restart.mockClear();
    writeFileSync(f.file, "原数据");
    const broken = f.next({ stateFile: join(f.file, "request.json") });
    const handlers: any = {};
    broken.register({ api: f.api, command: (_name: string, handler: any) => { handlers.command = handler; }, callbackQuery: (_pattern: RegExp, handler: any) => { handlers.callback = handler; } } as any);
    await handlers.command({ chat: { id: 100 }, from: { id: 100 }, me: { id: 5 }, message: {} });
    const token = (f.api.sendMessage.mock.calls.at(-1)?.[2] as any).reply_markup.inline_keyboard[0][0].callback_data.split("_").at(-1);
    await handlers.callback({ chat: { id: 100 }, from: { id: 100 }, me: { id: 5 }, callbackQuery: { message: {} }, match: ["", "yes", token], answerCallbackQuery: vi.fn(async () => true) });
    expect(f.restart).not.toHaveBeenCalled();
    expect(readFileSync(f.file, "utf8")).toBe("原数据");
  });

  it("重启前提示发送失败则撤销回执并保留进程", async () => {
    const f = fixture();
    await f.command();
    const token = f.token();
    f.api.sendMessage.mockRejectedValueOnce(new Error("网络失败"));
    await f.click("yes", 100, 100, 42, token);
    expect(f.restart).not.toHaveBeenCalled();
    expect(existsSync(f.file)).toBe(false);
  });

  it("原进程未退出时不报成功", async () => {
    const f = fixture();
    await f.command(); await f.click();
    const count = f.api.sendMessage.mock.calls.length;
    await f.controller.notifyReady(f.api as any, 5);
    expect(f.api.sendMessage).toHaveBeenCalledTimes(count);
    expect(existsSync(f.file)).toBe(true);
  });

  it("失效、其他机器人、撤销白名单和非法目标不发送成功回执", async () => {
    for (const changes of [{ createdAt: 0 }, { botId: 6 }, { userId: 999 }, { chatId: "100" }, { threadId: -1 }]) {
      const f = fixture();
      await f.command(); await f.click();
      writeFileSync(f.file, JSON.stringify({ ...JSON.parse(readFileSync(f.file, "utf8")), ...changes }));
      const count = f.api.sendMessage.mock.calls.length;
      await f.next().notifyReady(f.api as any, 5);
      expect(f.api.sendMessage).toHaveBeenCalledTimes(count);
    }
  });

  it("成功消息发送失败不跨话题回退或反复发送", async () => {
    const f = fixture();
    await f.command(); await f.click();
    f.api.sendMessage.mockRejectedValueOnce(new Error("话题不存在"));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await f.next().notifyReady(f.api as any, 5);
      expect(existsSync(f.file)).toBe(false);
      const count = f.api.sendMessage.mock.calls.length;
      await f.next().notifyReady(f.api as any, 5);
      expect(f.api.sendMessage).toHaveBeenCalledTimes(count);
    } finally { warning.mockRestore(); }
  });

  it("未关联的话题也能重启, 不进入 SDK 会话或模型路由", async () => {
    const f = fixture();
    const bot = new Bot("123:TEST_ONLY");
    (bot as any).botInfo = { id: 5, is_bot: true, first_name: "Test", username: "test_bot" };
    bot.api.config.use(async (_prev, _method, _data) => ({ ok: true, result: { message_id: 1 } }) as any);
    f.controller.register(bot);
    const isAssociated = vi.fn(() => false);
    registerUnboundSessionWindowGuard(bot, { enabled: true, isAssociated });
    const downstream = vi.fn();
    bot.use(() => { downstream(); });
    await bot.handleUpdate({ update_id: 1, message: { message_id: 1, date: 0, chat: { id: 100, type: "private" }, from: { id: 100, is_bot: false, first_name: "Test" }, text: "/restart", message_thread_id: 42, entities: [{ type: "bot_command", offset: 0, length: 8 }] } });
    expect(isAssociated).not.toHaveBeenCalled();
    expect(downstream).not.toHaveBeenCalled();
  });
});
