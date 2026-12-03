import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPiBuiltinCommandHandlers, PI_TELEGRAM_ADAPTERS, selectPiOption } from "../../src/bot/pi-builtin-commands.js";
import { PI_BUILTIN_COMMANDS, PI_LOCAL_ONLY_COMMANDS, PI_SDK_ROOT } from "../../src/pi-command-catalog.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "telepi-builtins-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  let info = { sessionId: "session-A", sessionFile: "/saved/A.jsonl", workspace: root };
  const manager = { getCompactionEnabled: () => true, getRetryEnabled: () => true, getSteeringMode: () => "all", getFollowUpMode: () => "all", getDefaultThinkingLevel: () => "medium", setDefaultThinkingLevel: vi.fn(), setDefaultModelAndProvider: vi.fn(),
    getTransport: () => "auto", getHttpIdleTimeoutMs: () => 300_000, getCacheWarmingMode: () => "off", getImageAutoResize: () => true, getBlockImages: () => false, getEnableSkillCommands: () => true,
    setTransport: vi.fn(), setHttpIdleTimeoutMs: vi.fn(), setImageAutoResize: vi.fn(), setBlockImages: vi.fn(), setEnableSkillCommands: vi.fn(), flush: vi.fn(async () => {}), drainErrors: vi.fn(() => [] as unknown[]),
  };
  const sdk = {
    sessionName: "", settingsManager: manager, agent: { waitForIdle: vi.fn(), transport: "auto" },
    sessionManager: { getLeafId: () => "leaf" },
    getLastAssistantText: vi.fn(() => "<code>最后回复</code>"),
    setSessionName: vi.fn((name: string) => { sdk.sessionName = name; }),
    compact: vi.fn(async () => ({ tokensBefore: 123 })),
    getUserMessagesForForking: vi.fn(() => Array.from({ length: 12 }, (_, index) => ({ entryId: `entry-${index}`, text: `用户消息 ${index}` }))),
    setAutoCompactionEnabled: vi.fn(), setAutoRetryEnabled: vi.fn(), setSteeringMode: vi.fn(), setFollowUpMode: vi.fn(), setCacheWarmingMode: vi.fn(),
    exportToJsonl: vi.fn((file: string) => { writeFileSync(file, 'FAKE_SESSION_DATA'); return file; }),
    exportToHtml: vi.fn(async (file: string) => { writeFileSync(file, 'FAKE_SESSION_DATA'); return file; }),
  };
  const service = {
    hasActiveSession: () => true, getInfo: () => ({ ...info }), getSession: () => sdk, bindExtensions: vi.fn(async () => {}),
    newSession: vi.fn(async () => ({ created: true, info })),
    syncFromDisk: vi.fn(async () => {}), reload: vi.fn(async () => {}), setModelScope: vi.fn(async () => []),
    fork: vi.fn(async () => { info = { ...info, sessionId: "session-B" }; return { cancelled: false }; }),
    importSession: vi.fn(async () => ({ cancelled: false })),
    getThinkingLevels: () => ["off", "high", "max"],
    listModels: vi.fn(async () => [{ provider: "test", id: "model", current: true }]),
    listSlashCommands: vi.fn(async () => [{ name: "chrome", source: "extension" }]),
  };
  const dialogs = { hasPending: vi.fn(() => false), openSelect: vi.fn(async () => undefined as string | undefined), openInput: vi.fn(async () => undefined as string | undefined), openConfirm: vi.fn(async () => false) };
  const deps = {
    getExistingSession: vi.fn(() => service), getOrCreateSession: vi.fn(async () => service), isBusy: vi.fn(() => false), isFixedWindow: vi.fn(() => false),
    begin: vi.fn(), end: vi.fn(), reply: vi.fn(async () => {}), refresh: vi.fn(async () => {}), sendFile: vi.fn(async () => {}),
    onSessionReplaced: vi.fn(), dialogs, exportDirectory: path.join(root, "exports"), configureHttpDispatcher: vi.fn(),
  };
  const handlers = createPiBuiltinCommandHandlers(deps as any);
  const target = { chatId: 100 };
  const ctx = { chat: { id: 100, type: "private" }, me: { id: 5 } } as any;
  const run = async (name: string, args = "") => {
    const previous = deps.end.mock.calls.length;
    await handlers.run(ctx, target, name, `/${name}${args ? ` ${args}` : ""}`);
    if (deps.begin.mock.calls.length > previous) await vi.waitFor(() => expect(deps.end.mock.calls.length).toBe(previous + 1));
  };
  return { root, sdk, service, manager, deps, dialogs, handlers, target, ctx, run };
}

describe("Pi SDK 1.7 命令目录和 Telegram 执行边界", () => {
  it("当前 SDK 的每个内置命令都有适配或本机处理分类", () => {
    const packageJson = JSON.parse(readFileSync(path.join(PI_SDK_ROOT, "package.json"), "utf8"));
    expect(packageJson.version).toMatch(/^1\.7\./);
    expect(PI_BUILTIN_COMMANDS.length).toBeGreaterThan(20);
    for (const command of PI_BUILTIN_COMMANDS) expect(PI_TELEGRAM_ADAPTERS.has(command.name) || PI_LOCAL_ONLY_COMMANDS.has(command.name), command.name).toBe(true);
    expect(PI_BUILTIN_COMMANDS.find(command => command.name === "model")?.argumentHint).toBe("<provider/model>");
  });

  it.each([...PI_LOCAL_ONLY_COMMANDS])("/%s 明确引导本机处理, 不初始化会话或请求模型", async name => {
    const f = fixture(); await f.run(name);
    expect(f.deps.getOrCreateSession).not.toHaveBeenCalled();
    expect(f.deps.reply.mock.calls[0][2]).toContain("本机 Pi");
    expect(f.deps.begin).not.toHaveBeenCalled();
  });

  it.each(["new", "tree", "fork", "clone", "import"])("固定窗口不能通过 /%s 改绑会话", async name => {
    const f = fixture(); f.deps.isFixedWindow.mockReturnValue(true);
    await f.run(name);
    expect(f.deps.getOrCreateSession).not.toHaveBeenCalled();
    expect(f.deps.reply.mock.calls[0][2]).toContain("固定对应");
  });

  it("名称设置和查询不调用普通 prompt", async () => {
    const f = fixture(); await f.run("name", "会话 新名字");
    expect(f.sdk.setSessionName).toHaveBeenCalledWith("会话 新名字");
    expect(f.deps.reply.mock.calls.at(-1)?.[2]).toContain("会话 新名字");
    f.sdk.setSessionName.mockClear(); await f.run("name");
    expect(f.sdk.setSessionName).not.toHaveBeenCalled();
  });

  it("copy 返回上一条回复, 不访问服务器剪贴板", async () => {
    const f = fixture(); await f.run("copy");
    expect(f.deps.reply.mock.calls.at(-1)?.[2]).toBe("<code>最后回复</code>");
  });

  it("compact 只调用 SDK 压缩并透传指令", async () => {
    const f = fixture(); await f.run("compact", "保留全部接口约定");
    expect(f.sdk.compact).toHaveBeenCalledWith("保留全部接口约定");
    expect(f.deps.reply.mock.calls.at(-1)?.[2]).toContain("123");
  });

  it("压缩不会阻塞消息循环, 正在运行时保留忙碌标记", async () => {
    const f = fixture(); let finish = () => {};
    f.sdk.compact.mockImplementation(() => new Promise(resolve => { finish = () => resolve({ tokensBefore: 1 }); }));
    await f.handlers.run(f.ctx, f.target, "compact");
    await vi.waitFor(() => expect(f.sdk.compact).toHaveBeenCalled());
    expect(f.deps.end).not.toHaveBeenCalled();
    finish(); await vi.waitFor(() => expect(f.deps.end).toHaveBeenCalledOnce());
  });

  it("SDK 命令失败后释放忙碌状态且不自动重试", async () => {
    const f = fixture(); f.sdk.compact.mockRejectedValue(new Error("内部敏感错误"));
    await f.run("compact");
    expect(f.sdk.compact).toHaveBeenCalledOnce();
    expect(f.deps.reply.mock.calls.at(-1)?.[2]).toContain("未完成");
    expect(f.deps.reply.mock.calls.at(-1)?.[2]).not.toContain("内部敏感错误");
  });

  it("sync 允许固定窗口在确认后重新载入原文件, 不新建或改绑", async () => {
    const f = fixture(); f.deps.isFixedWindow.mockReturnValue(true); f.dialogs.openConfirm.mockResolvedValue(true);
    await f.run("sync"); expect(f.service.syncFromDisk).toHaveBeenCalledOnce();
    expect(f.service.newSession).not.toHaveBeenCalled(); expect(f.deps.getOrCreateSession).not.toHaveBeenCalled();
    expect(f.deps.onSessionReplaced).toHaveBeenCalledOnce(); expect(f.deps.reply.mock.calls.at(-1)?.[2]).toContain("窗口绑定不变");
  });

  it("sync 取消、带其他路径或忙碌时不重开会话", async () => {
    const f = fixture(); await f.run("sync"); await f.run("sync", "other.jsonl");
    f.deps.isBusy.mockReturnValue(true); await f.run("sync");
    expect(f.service.syncFromDisk).not.toHaveBeenCalled(); expect(f.service.newSession).not.toHaveBeenCalled();
  });

  it("reload 调 SDK 重载并刷新命令目录", async () => {
    const f = fixture(); f.dialogs.openConfirm.mockResolvedValue(true); await f.run("reload");
    expect(f.service.reload).toHaveBeenCalledOnce();
    expect(f.deps.refresh).toHaveBeenCalledWith(f.target, f.service);
  });

  it("取消重载不初始化会话或联网补装资源", async () => {
    const f = fixture(); await f.run("reload");
    expect(f.deps.getOrCreateSession).not.toHaveBeenCalled(); expect(f.service.reload).not.toHaveBeenCalled();
  });

  it("clone 使用 SDK 的当前叶节点 at 分支, 清除旧会话选择缓存", async () => {
    const f = fixture(); await f.run("clone");
    expect(f.service.fork).toHaveBeenCalledWith("leaf", { position: "at" });
    expect(f.deps.onSessionReplaced).toHaveBeenCalledWith(f.target);
  });

  it("fork 支持分页并选择 SDK 提供的用户消息, 不重放消息", async () => {
    const f = fixture(); f.dialogs.openSelect.mockImplementationOnce(async () => "下一页 ▶").mockImplementationOnce(async (_t, _title, options) => options[1]);
    await f.run("fork");
    expect(f.service.fork).toHaveBeenCalledWith("entry-9");
    expect(f.deps.reply.mock.calls.at(-1)?.[2]).toContain("未自动重放");
  });

  it("取消 fork 不修改会话", async () => {
    const f = fixture(); await f.run("fork");
    expect(f.service.fork).not.toHaveBeenCalled();
  });

  it("导入必须确认并调用运行时导入, 不是普通 switch", async () => {
    const f = fixture(); f.dialogs.openConfirm.mockResolvedValue(true);
    await f.run("import", "input.jsonl");
    expect(f.service.importSession).toHaveBeenCalledWith(path.join(f.root, "input.jsonl"));
  });

  it("取消导入或提供 URL 不执行导入", async () => {
    const f = fixture(); await f.run("import", "input.jsonl"); await f.run("import", "https://example.invalid/session.jsonl");
    expect(f.service.importSession).not.toHaveBeenCalled();
  });

  it("模型范围使用 SDK 解析入口且保存前确认", async () => {
    const f = fixture(); await f.run("scoped-models", "test/*:max");
    expect(f.service.setModelScope).not.toHaveBeenCalled();
    f.dialogs.openConfirm.mockResolvedValue(true); await f.run("scoped-models", "test/*:max,test/other:off");
    expect(f.service.setModelScope).toHaveBeenCalledWith(["test/*:max", "test/other:off"]);
  });

  it("settings 取消不会保存, 确认后使用 SDK 设置 API", async () => {
    const f = fixture(); f.dialogs.openSelect.mockImplementation(async (_t, _title, options) => options[0]);
    await f.run("settings"); expect(f.sdk.setAutoCompactionEnabled).not.toHaveBeenCalled();
    f.dialogs.openConfirm.mockResolvedValue(true); await f.run("settings");
    expect(f.sdk.setAutoCompactionEnabled).toHaveBeenCalledWith(true);
  });

  it("取消导出不生成文件或发送附件", async () => {
    const f = fixture(); await f.run("export");
    expect(f.sdk.exportToHtml).not.toHaveBeenCalled(); expect(f.deps.sendFile).not.toHaveBeenCalled();
  });

  it("导出默认保留本机, 拒绝发送时不上传", async () => {
    const f = fixture(); f.dialogs.openConfirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await f.run("export");
    expect(readdirSync(f.deps.exportDirectory)).toHaveLength(1);
    expect(f.deps.sendFile).not.toHaveBeenCalled();
  });

  it("二次确认后仅发送生成文件的固定快照", async () => {
    const f = fixture(); f.dialogs.openConfirm.mockResolvedValue(true);
    await f.run("export", path.join(f.root, "copy.jsonl"));
    expect(f.sdk.exportToJsonl).toHaveBeenCalledOnce();
    expect(f.deps.sendFile).toHaveBeenCalledWith(f.target, expect.objectContaining({ filename: "copy.jsonl", bytes: 17, data: Buffer.from("FAKE_SESSION_DATA") }));
  });

  it("导出不覆盖用户已有文件", async () => {
    const f = fixture(); const file = path.join(f.root, "existing.html"); writeFileSync(file, "ORIGINAL");
    f.dialogs.openConfirm.mockResolvedValue(true); await f.run("export", file);
    expect(readFileSync(file, "utf8")).toBe("ORIGINAL"); expect(f.deps.sendFile).not.toHaveBeenCalled();
  });

  it("已有任务或未完成对话时不创建新的 SDK 操作", async () => {
    const f = fixture(); f.deps.isBusy.mockReturnValue(true); await f.run("name", "拒绝");
    expect(f.deps.getOrCreateSession).not.toHaveBeenCalled();
  });

  it("参数候选来自扩展补全器, 选择后释放对话锁再执行", async () => {
    const f = fixture(); const selected = vi.fn(async () => { expect(f.deps.end).toHaveBeenCalled(); });
    f.dialogs.openSelect.mockImplementation(async (_t, _title, options) => options[1]);
    f.handlers.chooseArguments(f.ctx, f.target, f.service as any, "chrome", [{ value: "status", label: "状态" }, { value: "tabs", label: "标签页" }], selected);
    await vi.waitFor(() => expect(selected).toHaveBeenCalledWith("tabs"));
  });

  it("同 ID 导入了另一文件也不能执行旧参数选择", async () => {
    const f = fixture(); const selected = vi.fn(async () => {});
    f.dialogs.openSelect.mockImplementation(async (_target, _title, options) => {
      const previous = f.service.getInfo(); f.service.getInfo = () => ({ ...previous, sessionFile: "/saved/another.jsonl" }); return options[0];
    });
    f.handlers.chooseArguments(f.ctx, f.target, f.service as any, "chrome", [{ value: "status", label: "状态" }], selected);
    await vi.waitFor(() => expect(f.deps.reply.mock.calls.some(call => call[2].includes("会话或命令已变化"))).toBe(true));
    expect(selected).not.toHaveBeenCalled();
  });

  it("长 copy 回复分段时保留空白、中文与完整 Unicode 字符", async () => {
    const f = fixture(); const text = `${" ".repeat(3499)}😀\n  中文代码\n${"🙂".repeat(3000)}  `;
    f.sdk.getLastAssistantText.mockReturnValue(text); await f.run("copy");
    const chunks = f.deps.reply.mock.calls.map(call => call[2]);
    expect(chunks.join("")).toBe(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) { expect(chunk.length).toBeLessThanOrEqual(3500); expect(chunk.isWellFormed()).toBe(true); }
  });

  it("导入和导出支持带空格的完整引号路径, 确认时显示实际目标", async () => {
    const f = fixture(); f.dialogs.openConfirm.mockResolvedValue(true);
    await f.run("import", '"input file.jsonl"');
    expect(f.service.importSession).toHaveBeenCalledWith(path.join(f.root, "input file.jsonl"));
    await f.run("export", '"export file.jsonl"');
    expect(readFileSync(path.join(f.root, "export file.jsonl"), "utf8")).toBe("FAKE_SESSION_DATA");
    expect(f.dialogs.openConfirm.mock.calls.some(call => call[2].includes(path.join(f.root, "export file.jsonl")))).toBe(true);
  });

  it.each(["\\\\server\\share\\private.jsonl", "//server/share/private.jsonl", '"https://example.invalid/session.jsonl"', '"unfinished.jsonl', "NUL.jsonl", "CON.html", "folder/COM1.jsonl"])("网络、设备、URL 或未闭合路径 %s 不弹出保存确认或导入导出会话文件", async argument => {
    const f = fixture(); f.dialogs.openConfirm.mockResolvedValue(true);
    await f.run("import", argument); await f.run("export", argument);
    expect(f.dialogs.openConfirm).not.toHaveBeenCalled(); expect(f.service.importSession).not.toHaveBeenCalled();
    expect(f.sdk.exportToJsonl).not.toHaveBeenCalled(); expect(f.deps.sendFile).not.toHaveBeenCalled();
  });

  it.each([
    ["自动重试:", 1, "sdk", "setAutoRetryEnabled", false],
    ["引导消息模式:", 1, "sdk", "setSteeringMode", "all"],
    ["后续消息模式:", 0, "sdk", "setFollowUpMode", "one-at-a-time"],
    ["默认思考级别:", 2, "manager", "setDefaultThinkingLevel", "max"],
    ["默认模型", 0, "manager", "setDefaultModelAndProvider", "test"],
    ["传输:", 2, "manager", "setTransport", "websocket-cached"],
    ["HTTP 空闲超时:", 4, "manager", "setHttpIdleTimeoutMs", 0],
    ["缓存预热:", 2, "sdk", "setCacheWarmingMode", "idle"],
    ["图像自动缩放:", 1, "manager", "setImageAutoResize", false],
    ["阻止图像传给模型:", 0, "manager", "setBlockImages", true],
    ["技能命令:", 1, "manager", "setEnableSkillCommands", false],
  ] as const)("设置 %s 分页选择后确认并调用对应 SDK API", async (label, selected, owner, method, expected) => {
    const f = fixture(); f.dialogs.openConfirm.mockResolvedValue(true);
    f.dialogs.openSelect.mockImplementation(async (_target, title, options) => title.startsWith("Pi 设置 (") ? options.find(option => option.includes(label)) ?? options.find(option => option === "下一页 ▶") : options[selected]);
    await f.run("settings");
    expect((f[owner] as any)[method].mock.calls[0][0]).toBe(expected);
    expect(f.manager.flush).toHaveBeenCalledOnce();
    if (method === "setTransport") expect(f.sdk.agent.transport).toBe(expected);
    if (method === "setHttpIdleTimeoutMs") { expect(f.deps.configureHttpDispatcher).toHaveBeenCalledWith(0); expect(f.dialogs.openConfirm.mock.calls[0][2]).toContain("进程级"); }
    if (method === "setCacheWarmingMode") expect(f.dialogs.openConfirm.mock.calls[0][2]).toContain("可能产生费用");
  });

  it("不支持的 Pi/终端设置明确留在本机, 不伪造设置效果", async () => {
    const f = fixture(); f.dialogs.openSelect.mockImplementation(async (_target, _title, options) => options.find(option => option.includes("其他 Pi/终端设置")) ?? options.find(option => option === "下一页 ▶"));
    await f.run("settings"); expect(f.dialogs.openConfirm).not.toHaveBeenCalled(); expect(f.manager.flush).not.toHaveBeenCalled();
    expect(f.deps.reply.mock.calls.at(-1)?.[2]).toContain("本机 Pi /settings");
  });

  it("设置持久化报错时不宣称保存成功或自动重试", async () => {
    const f = fixture(); f.dialogs.openSelect.mockImplementation(async (_t, _title, options) => options[0]); f.dialogs.openConfirm.mockResolvedValue(true);
    f.manager.drainErrors.mockReturnValue([{}]); await f.run("settings");
    expect(f.manager.flush).toHaveBeenCalledOnce(); expect(f.deps.reply.mock.calls.at(-1)?.[2]).toContain("操作可能已部分完成");
  });

  it("新会话创建后即使 Telegram 回执失败也先清除旧选择与重试缓存", async () => {
    const f = fixture(); f.deps.reply.mockRejectedValueOnce(new Error("Telegram 不可用")); await f.run("new");
    expect(f.deps.onSessionReplaced).toHaveBeenCalledOnce(); expect(f.service.newSession).toHaveBeenCalledOnce();
    expect(f.deps.end).toHaveBeenCalledOnce();
  });

  it("分页取消与非法返回值不触发执行", async () => {
    const f = fixture(); f.dialogs.openSelect.mockResolvedValue("NOT_AN_OPTION");
    expect(await selectPiOption(f.dialogs as any, f.target, "测试", ["A"])).toBeUndefined();
  });
});
