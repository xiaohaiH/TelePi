import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createBot } from "../../src/bot.js";
import { historySessionKey } from "../../src/bot/session-history.js";

vi.mock("../../src/voice.js", () => ({
  getVoiceBackendStatus: vi.fn(async () => ({ backends: [] })),
  transcribeAudio: vi.fn(),
}));

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); vi.unstubAllEnvs(); });

function setup(enabled: boolean, historyThread?: number, sourceThread?: number) {
  const dir = mkdtempSync(path.join(tmpdir(), "telepi-routing-test-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  vi.stubEnv("TELEPI_CONFIG", path.join(dir, "config.env"));
  vi.stubEnv("TELEPI_HISTORY_TOPICS", enabled ? "1" : "0");
  if (historyThread !== undefined) writeFileSync(path.join(dir, "private-history-topics-5.json"), JSON.stringify({
    version: 1, botId: 5, bindings: [{ chatId: 100, threadId: historyThread, identity: historySessionKey({ sessionId: `session-${sourceThread}` }), ...(sourceThread === undefined ? {} : { sourceThreadId: sourceThread }) }],
  }));
  const sessions = new Map<number | undefined, any>();
  const catalogue: any[] = [];
  function service(thread: number | undefined) {
    let callbacks: any;
    const info = { sessionId: `session-${thread}`, sessionFile: undefined as string | undefined, model: "test/model", workspace: dir };
    return {
      hasActiveSession: () => true, isStreaming: () => false, getInfo: vi.fn(() => info),
      getSession: () => ({ sessionManager: { getLeafId: () => "leaf", getBranch: () => [{ id: "leaf", type: "message", message: { role: "user", content: "历史" } }] } }),
      listSlashCommands: vi.fn(async () => []), bindExtensions: vi.fn(async () => {}),
      subscribe: vi.fn((next: any) => { callbacks = next; return () => {}; }),
      prompt: vi.fn(async () => { callbacks.onTextDelta("MODEL_RESPONSE"); callbacks.onAgentEnd(); }),
      newSession: vi.fn(), listAllSessions: vi.fn(async () => catalogue),
      switchSession: vi.fn(async (file: string) => {
        const item = catalogue.find(item => item.path === file)!;
        info.sessionId = item.id; info.sessionFile = item.path;
        return { ...info, cancelled: false };
      }),
    };
  }
  // 旧预览绑定依赖源服务已经恢复, 夹具显式提供这个前提, 不从未知话题偷偷创建源会话
  if (historyThread !== undefined && sourceThread !== undefined) sessions.set(sourceThread, service(sourceThread));
  const registry = {
    claimSession: vi.fn((target: any, sessionId: string, sessionFile: string, canMove: any) => {
      for (const [thread, service] of sessions) {
        const info = service.getInfo();
        if (info.sessionId !== sessionId || info.sessionFile !== sessionFile) continue;
        if (!canMove({ chatId: 100, messageThreadId: thread })) throw new Error("忙碌");
        sessions.delete(thread); sessions.set(target.messageThreadId, service); return service;
      }
      return undefined;
    }),
    get: vi.fn((target: any) => sessions.get(target.messageThreadId)),
    getOrCreate: vi.fn(async (target: any) => {
      if (!sessions.has(target.messageThreadId)) sessions.set(target.messageThreadId, service(target.messageThreadId));
      return sessions.get(target.messageThreadId);
    }),
  };
  const bot = createBot({
    telegramBotToken: "12345:LOCAL_TEST", telegramAllowedUserIds: [100], telegramAllowedUserIdSet: new Set([100]),
    workspace: dir, toolVerbosity: "summary", promptInboxIntervalMs: 60000,
  }, registry as any);
  (bot as any).botInfo = { id: 5, is_bot: true, first_name: "Test", username: "test_bot", has_topics_enabled: true };
  const sent: Array<{ method: string; data: any; responseId?: number }> = [];
  let id = 1000;
  let topicId = 3000;
  bot.api.config.use(async (_prev, method, data) => {
    const call = { method, data, responseId: undefined as number | undefined };
    sent.push(call);
    if (method === "getMe") return { ok: true, result: (bot as any).botInfo } as any;
    if (method === "createForumTopic") return { ok: true, result: { message_thread_id: ++topicId, name: data.name } } as any;
    if (method === "sendMessage") { call.responseId = ++id; return { ok: true, result: { message_id: id, chat: { id: 100, type: "private" }, text: data.text, message_thread_id: data.message_thread_id, is_topic_message: data.message_thread_id !== undefined } } as any; }
    return { ok: true, result: true } as any;
  });
  const update = (text: string, thread?: number) => ({ update_id: ++id, message: {
    message_id: ++id, date: 0, chat: { id: 100, type: "private" },
    from: { id: 100, first_name: "Test", is_bot: false }, text, message_thread_id: thread,
    ...(text.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] } : {}),
  } } as any);
  const callback = (data: string, thread: number, messageId: number) => ({ update_id: ++id, callback_query: {
    id: `cb-${id}`, chat_instance: "test", from: { id: 100, first_name: "Test", is_bot: false }, data,
    message: { message_id: messageId, date: 0, chat: { id: 100, type: "private" }, message_thread_id: thread },
  } } as any);
  return { bot, sessions, registry, sent, update, callback, catalogue, dir };
}

describe("会话模式下完整机器人消息路由", () => {
  for (const enabled of [false, true]) {
    it(`预览开关 ${enabled}: 根聊天连续文字确实提交模型, /sessions 只列会话`, async () => {
      const f = setup(enabled);
      await f.bot.handleUpdate(f.update("第一条任务"));
      await vi.waitFor(() => expect(f.sessions.get(undefined)?.prompt).toHaveBeenCalledWith("第一条任务"));
      await vi.waitFor(() => expect(f.sent.some(v => v.method === "sendMessage" && String(v.data.text).includes("MODEL_RESPONSE"))).toBe(true));
      await f.bot.handleUpdate(f.update("第二条任务"));
      await vi.waitFor(() => expect(f.sessions.get(undefined).prompt).toHaveBeenCalledWith("第二条任务"));
      await f.bot.handleUpdate(f.update("/sessions"));
      expect(f.sessions.size).toBe(1);
      expect(f.sessions.get(undefined).newSession).not.toHaveBeenCalled();
      expect(f.sessions.get(undefined).listAllSessions).toHaveBeenCalledTimes(1);
      expect(f.sessions.get(undefined).prompt).toHaveBeenCalledTimes(2);
      expect(f.sent.filter(v => v.method === "sendMessage").every(v => [undefined, ...(enabled ? [3001] : [])].includes(v.data.message_thread_id))).toBe(true);
      expect(f.sent.filter(v => v.method === "createForumTopic")).toHaveLength(enabled ? 1 : 0);
    });
  }
  it.each(["继续旧任务", "/new", "/switch previous", "/notifications", "/model", "/sessions@other_bot"])("未绑定窗口输入 %s 只提示, 不创建模型会话或改设置", async text => {
    const f = setup(true);
    await f.bot.handleUpdate(f.update(text, 99));
    expect(f.registry.getOrCreate).not.toHaveBeenCalled();
    expect(f.sessions.size).toBe(0);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({ method: "sendMessage", data: { chat_id: 100, message_thread_id: 99, text: "无法关联到会话, 请重新打开窗口" } });
  });
  it("未绑定窗口的附件和语音不下载、不转写、不创建会话", async () => {
    const f = setup(true);
    for (const payload of [{ document: { file_id: "document", file_unique_id: "doc", file_name: "test.txt", file_size: 1 } },
      { photo: [{ file_id: "photo", file_unique_id: "pic", width: 10, height: 10 }] },
      { voice: { file_id: "voice", file_unique_id: "audio", duration: 1 } }]) {
      const update = f.update("", 99);
      delete update.message.text;
      Object.assign(update.message, payload);
      await f.bot.handleUpdate(update);
    }
    expect(f.registry.getOrCreate).not.toHaveBeenCalled();
    expect(f.sent.filter(call => call.method === "sendMessage")).toHaveLength(3);
    expect(f.sent.some(call => call.method === "getFile")).toBe(false);
    expect((await import("../../src/voice.js")).transcribeAudio).not.toHaveBeenCalled();
  });
  it("未绑定窗口的旧按钮不能创建会话或修改通知偏好", async () => {
    const f = setup(true);
    await f.bot.handleUpdate(f.callback("task_notify_off_panel", 99, 123));
    expect(f.registry.getOrCreate).not.toHaveBeenCalled();
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({ method: "answerCallbackQuery", data: { text: "无法关联到会话, 请重新打开窗口", show_alert: true } });
  });
  it.each(["/sessions", "/resume"])("未知窗口可进入 %s, 但不能借列表查询变成已关联的模型上下文", async command => {
    const f = setup(true);
    await f.bot.handleUpdate(f.update(command, 99));
    expect(f.sessions.has(99)).toBe(false);
    expect(f.registry.getOrCreate.mock.calls.every(([target]) => target.messageThreadId === undefined)).toBe(true);
    expect(f.sent.some(call => call.method === "createForumTopic")).toBe(true);
    await f.bot.handleUpdate(f.update("仍然不能在旧窗口提交", 99));
    expect(f.sessions.has(99)).toBe(false);
    expect(f.sent.at(-1)).toMatchObject({ method: "sendMessage", data: { message_thread_id: 99, text: "无法关联到会话, 请重新打开窗口" } });
  });
  it("未开启独立窗口模式时保留普通任务话题行为", async () => {
    const f = setup(false);
    await f.bot.handleUpdate(f.update("普通任务", 99));
    await vi.waitFor(() => expect(f.sessions.get(99)?.prompt).toHaveBeenCalledWith("普通任务"));
  });
  it("映射文件损坏时不猜测会话, 只提示无法关联", async () => {
    const f = setup(true);
    writeFileSync(path.join(f.dir, "session-windows-5.json"), "INVALID_JSON");
    await f.bot.handleUpdate(f.update("不能误投", 99));
    expect(f.registry.getOrCreate).not.toHaveBeenCalled();
    expect(f.sent.at(-1)?.data.text).toBe("无法关联到会话, 请重新打开窗口");
  });
  it("列表窗口选择 A 和 B 后各自显示记录并可独立回复, 重选 A 不改写 B", async () => {
    const f = setup(true);
    for (const id of ["A", "B"]) f.catalogue.push({ id, path: `/saved/${id}.jsonl`, cwd: "/project", name: `会话 ${id}`, firstMessage: `内容 ${id}`, modified: new Date(), created: new Date(), messageCount: 1 });
    await f.bot.handleUpdate(f.update("/sessions", 1));
    const list = f.sent.find(v => v.method === "sendMessage" && v.data.message_thread_id === 3001)!;
    expect(list.data.text).toContain("选择 Pi 会话");
    const buttons = list.data.reply_markup.inline_keyboard.flat().filter((button: any) => button.callback_data?.startsWith("sb_pick_"));
    await f.bot.handleUpdate(f.callback(buttons[0].callback_data, 3001, list.responseId!));
    expect(f.sessions.get(3002).getInfo().sessionId).toBe("A");
    expect(f.sent.some(v => v.method === "sendMessage" && v.data.message_thread_id === 3002 && v.data.text.includes("聊天记录"))).toBe(true);
    expect(f.sent.some(v => v.method === "sendMessage" && v.data.message_thread_id === 3001 && v.data.text.includes("聊天记录 ("))).toBe(false);
    await f.bot.handleUpdate(f.callback(buttons[1].callback_data, 3001, list.responseId!));
    expect(f.sessions.get(3003).getInfo().sessionId).toBe("B");
    await f.bot.handleUpdate(f.update("回复 A", 3002));
    await vi.waitFor(() => expect(f.sessions.get(3002).prompt).toHaveBeenCalledWith("回复 A"));
    await f.bot.handleUpdate(f.update("回复 B", 3003));
    await vi.waitFor(() => expect(f.sessions.get(3003).prompt).toHaveBeenCalledWith("回复 B"));
    expect(f.sessions.get(3002).prompt).not.toHaveBeenCalledWith("回复 B");
    expect(f.sessions.get(3003).prompt).not.toHaveBeenCalledWith("回复 A");
    for (const command of ["/new", "/clone", "/fork", "/import file.jsonl"]) await f.bot.handleUpdate(f.update(command, 3002));
    expect(f.sessions.get(3002).getInfo().sessionId).toBe("A");
    expect(f.sessions.get(3002).newSession).not.toHaveBeenCalled();
    expect(f.sessions.get(3002).prompt).toHaveBeenCalledTimes(1);
    const now = Date.now(); const clock = vi.spyOn(Date, "now").mockReturnValue(now + 3000);
    cleanups.push(() => clock.mockRestore());
    await f.bot.handleUpdate(f.callback(buttons[0].callback_data, 3001, list.responseId!));
    expect(f.sent.filter(v => v.method === "sendMessage" && v.data.message_thread_id === 3002 && v.data.text.includes("聊天记录"))).toHaveLength(1);
    expect(f.sent.some(v => v.method === "sendMessage" && v.data.text.includes("会话已唤醒"))).toBe(false);
    await f.bot.handleUpdate(f.update("/history", 3002));
    expect(f.sent.filter(v => v.method === "sendMessage" && v.data.message_thread_id === 3002 && v.data.text.includes("聊天记录"))).toHaveLength(2);
    expect(f.sessions.get(3002).prompt).toHaveBeenCalledTimes(1);
    expect(f.sent.some(v => v.method === "sendMessage" && v.data.text.includes("打开会话失败"))).toBe(false);
    expect(f.sent.filter(v => v.method === "createForumTopic")).toHaveLength(3);
    expect(f.sessions.get(3002).switchSession).toHaveBeenCalledTimes(1);
    expect(f.sessions.get(3003).getInfo().sessionId).toBe("B");
    await f.bot.handleUpdate(f.update("不要调用模型", 3001));
    expect(f.sessions.has(3001)).toBe(false);
    expect(f.sent.at(-1)!.data.text).toContain("这里是会话列表窗口");
  });
  it("服务重启后已保存的窗口仍能恢复原 Pi 会话, 不被未绑定保护误拦截", async () => {
    const first = setup(true);
    const item = { id: "A", path: "/saved/A.jsonl", cwd: "/project", name: "会话 A", firstMessage: "内容 A", modified: new Date(), created: new Date(), messageCount: 1 };
    first.catalogue.push(item);
    await first.bot.handleUpdate(first.update("/sessions"));
    const list = first.sent.find(call => call.method === "sendMessage" && call.data.reply_markup)!;
    const pick = list.data.reply_markup.inline_keyboard.flat().find((button: any) => button.callback_data?.startsWith("sb_pick_"));
    await first.bot.handleUpdate(first.callback(pick.callback_data, 3001, list.responseId!));
    const saved = readFileSync(path.join(first.dir, "session-windows-5.json"));
    const restarted = setup(true);
    restarted.catalogue.push(item);
    writeFileSync(path.join(restarted.dir, "session-windows-5.json"), saved);
    await restarted.bot.handleUpdate(restarted.update("继续原会话", 3002));
    await vi.waitFor(() => expect(restarted.sessions.get(3002)?.prompt).toHaveBeenCalledWith("继续原会话"));
    expect(restarted.sessions.get(3002).getInfo().sessionId).toBe("A");
    expect(restarted.sent.some(call => call.method === "createForumTopic")).toBe(false);
    expect(restarted.sent.some(call => call.data.text === "无法关联到会话, 请重新打开窗口")).toBe(false);
  });
  it("原生窗口回复复用源 SDK, 连续消息不新建服务, 回答留在窗口", async () => {
    const f = setup(true, 42, 1);
    await f.bot.handleUpdate(f.update("源任务", 1));
    await vi.waitFor(() => expect(f.sent.some(v => v.method === "sendMessage" && String(v.data.text).includes("MODEL_RESPONSE"))).toBe(true));
    await f.bot.handleUpdate(f.update("窗口回复", 42));
    await vi.waitFor(() => expect(f.sessions.get(1).prompt).toHaveBeenCalledWith("窗口回复"));
    await vi.waitFor(() => expect(f.sent.some(v => v.method === "sendMessage" && v.data.message_thread_id === 42 && String(v.data.text).includes("助手"))).toBe(true));
    expect(f.sessions.size).toBe(1);
    expect(f.registry.getOrCreate.mock.calls.every(([target]) => target.messageThreadId === 1)).toBe(true);
  });
  it("源任务和窗口输入共享 FIFO, 不并行调用 SDK", async () => {
    const f = setup(true, 42, 1);
    await f.bot.handleUpdate(f.update("初始化", 1));
    await vi.waitFor(() => expect(f.sessions.get(1)?.prompt).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 20));
    let finish = () => {};
    f.sessions.get(1).prompt.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    await f.bot.handleUpdate(f.update("长任务", 1));
    await vi.waitFor(() => expect(f.sessions.get(1).prompt).toHaveBeenCalledTimes(2));
    await f.bot.handleUpdate(f.update("窗口排队", 42));
    await f.bot.handleUpdate(f.update("源话题排队", 1));
    expect(f.sessions.get(1).prompt).toHaveBeenCalledTimes(2);
    finish();
    await vi.waitFor(() => expect(f.sessions.get(1).prompt).toHaveBeenCalledTimes(4));
    expect(f.sessions.get(1).prompt.mock.calls.map((call: any[]) => call[0])).toEqual(["初始化", "长任务", "窗口排队", "源话题排队"]);
    expect(f.sessions.size).toBe(1);
  });
  it("源 SDK 身份变化后窗口拒绝新回复", async () => {
    const f = setup(true, 42, 1);
    await f.bot.handleUpdate(f.update("初始化", 1));
    await vi.waitFor(() => expect(f.sessions.get(1)?.prompt).toHaveBeenCalledTimes(1));
    f.sessions.get(1).getInfo.mockReturnValue({ sessionId: "another-file", workspace: "other" });
    await f.bot.handleUpdate(f.update("不能进入另一会话", 42));
    expect(f.sessions.get(1).prompt).toHaveBeenCalledTimes(1);
    expect(f.sessions.size).toBe(1);
  });
  it("历史话题的任务和 /sessions 不触发创建服务或模型调用", async () => {
    const f = setup(true, 42);
    for (const text of ["执行任务", "/sessions", "/new"]) await f.bot.handleUpdate(f.update(text, 42));
    expect(f.registry.getOrCreate).not.toHaveBeenCalled();
    expect(f.sessions.size).toBe(0);
    expect(f.sent.filter(v => v.method === "sendMessage").every(v => v.data.message_thread_id === 42)).toBe(true);
  });
});
