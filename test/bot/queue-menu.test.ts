import { describe, expect, it, vi } from "vitest";
import { createChatTaskRunner } from "../../src/bot/chat-task-runner.js";
import { renderQueuePages, isQueueTaskId } from "../../src/bot/queue-view.js";
import { TELEPI_BOT_COMMANDS_ZH, localizePiCommandDescription } from "../../src/bot/command-menu-zh.js";
import { buildChatScopedCommands, buildCommandPickerEntries } from "../../src/bot/slash-command.js";
import { renderCommandPickerState } from "../../src/bot/command-picker.js";

const root = { chatId: 1 };
const topic = { chatId: 1, messageThreadId: 2 };
const deps = () => ({ beginProcessing: vi.fn(), endProcessing: vi.fn(), onTaskError: vi.fn() });
const gate = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

describe("队列列表与稳定任务移除", () => {
  it("快照包含按顺序的完整文字和稳定 ID, 不暴露可变内部对象", async () => {
    const runner = createChatTaskRunner(deps()); const active = gate();
    runner.tryStartPrompt(root, "active", () => active.promise);
    runner.enqueuePrompt(root, "第一条 <b>原文</b>", async () => {});
    runner.enqueuePrompt(root, "第二条\n完整换行", async () => {});
    const snapshot = runner.pendingMessages(root);
    expect(snapshot.map(item => item.text)).toEqual(["第一条 <b>原文</b>", "第二条\n完整换行"]);
    expect(snapshot.every(item => isQueueTaskId(item.id))).toBe(true);
    snapshot[0].text = "changed";
    expect(runner.pendingMessages(root)[0].text).toBe("第一条 <b>原文</b>");
    runner.close(); active.resolve(); await flush();
  });
  it("移除中间任务保持剩余顺序, 重复移除不影响其他任务", async () => {
    const runner = createChatTaskRunner(deps()); const active = gate(); const order: string[] = [];
    runner.tryStartPrompt(root, "active", () => active.promise);
    for (const name of ["a", "b", "c"]) runner.enqueuePrompt(root, name, async () => { order.push(name); });
    const id = runner.pendingMessages(root)[1].id;
    expect(runner.removePending(root, id)).toBe(true); expect(runner.removePending(root, id)).toBe(false);
    expect(runner.pendingMessages(root).map(item => item.text)).toEqual(["a", "c"]);
    expect(runner.enqueuePrompt(root, "d", async () => { order.push("d"); }).status).toBe("queued");
    active.resolve(); await flush(); expect(order).toEqual(["a", "c", "d"]);
  });
  it("列表位置变化后 ID 仍只指向原任务, 已开始任务不可删除", async () => {
    const runner = createChatTaskRunner(deps()); const first = gate(); const second = gate();
    runner.tryStartPrompt(root, "first", () => first.promise);
    runner.enqueuePrompt(root, "second", () => second.promise); runner.enqueuePrompt(root, "third", async () => {});
    const before = runner.pendingMessages(root);
    first.resolve(); await flush();
    expect(runner.removePending(root, before[0].id)).toBe(false);
    expect(runner.removePending(root, before[1].id)).toBe(true);
    second.resolve(); await flush();
  });
  it("其他话题的任务 ID 不可跨作用域删除", async () => {
    const runner = createChatTaskRunner(deps()); const active = gate();
    runner.tryStartPrompt(root, "active", () => active.promise); runner.tryStartPrompt(topic, "active", () => active.promise);
    runner.enqueuePrompt(topic, "private", async () => {});
    const id = runner.pendingMessages(topic)[0].id;
    expect(runner.removePending(root, id)).toBe(false); expect(runner.pendingMessages(root)).toEqual([]);
    runner.close(); active.resolve(); await flush();
  });
  it("重建队列使用新前缀, 旧快照 ID 不匹配新任务", async () => {
    const a = createChatTaskRunner(deps()); const b = createChatTaskRunner(deps()); const active = gate();
    for (const runner of [a, b]) { runner.tryStartPrompt(root, "active", () => active.promise); runner.enqueuePrompt(root, "same", async () => {}); }
    const old = a.pendingMessages(root)[0].id;
    expect(b.pendingMessages(root)[0].id).not.toBe(old); expect(b.removePending(root, old)).toBe(false);
    a.close(); b.close(); active.resolve(); await flush();
  });
  it("长文字完整拆页, 不截断文本或 Unicode 字符", () => {
    const text = "🙂<b>&原文\n".repeat(1500);
    const pages = renderQueuePages([{ id: "1234567890abcdef-1", text }]);
    expect(pages.length).toBeGreaterThan(1); expect(pages.every(page => page.length <= 3500)).toBe(true);
    const body = pages.map(page => page.slice(page.indexOf("\n") + 1)).join("");
    expect(body).toContain(text);
    expect(pages.every(page => Array.from(page).every(char => {
      const code = char.codePointAt(0)!; return code < 0xd800 || code > 0xdfff;
    }))).toBe(true);
  });
  it("空队列明确显示为空, 位置号不是合法任务 ID", () => {
    expect(renderQueuePages([]).join("")).toContain("暂无等待文字消息");
    expect(isQueueTaskId("2")).toBe(false); expect(isQueueTaskId("1234567890abcdef-1")).toBe(true);
    expect(isQueueTaskId("1234567890abcdef-0")).toBe(false);
  });
});

describe("中文命令菜单", () => {
  it("所有本地命令说明为中文且包含队列和附件管理命令", () => {
    const names = TELEPI_BOT_COMMANDS_ZH.map(item => item.command);
    for (const name of ["queue", "clearqueue", "removequeue", "cancelattachments"]) expect(names).toContain(name);
    expect(new Set(names).size).toBe(names.length);
    for (const item of TELEPI_BOT_COMMANDS_ZH) {
      expect(item.command).toMatch(/^[a-z0-9_]{1,32}$/); expect(item.description).toMatch(/[\u3400-\u9fff]/);
    }
  });
  it("已知 Pi 命令中文化, 未知扩展使用通用中文, 不查原型链", () => {
    expect(localizePiCommandDescription("compact", "Compact context")).toBe("压缩当前会话上下文");
    expect(localizePiCommandDescription("custom", "Custom command")).toBe("运行 Pi 扩展命令: /custom");
    expect(localizePiCommandDescription("__proto__")).toBe("运行 Pi 扩展命令: /__proto__");
    expect(localizePiCommandDescription("custom", "已有中文说明")).toBe("已有中文说明");
  });
  it("聊天作用域菜单保留本地队列命令, 不被同名扩展覆盖", () => {
    const result = buildChatScopedCommands([{ name: "removequeue", description: "custom", source: "extension" }, { name: "custom", description: "English description", source: "extension" }] as any);
    expect(result.filter(item => item.command === "removequeue")).toHaveLength(1);
    expect(result.find(item => item.command === "custom")?.description).toContain("运行 Pi 扩展命令");
  });
  it("命令面板标题、筛选和提示中文化", () => {
    const panel = renderCommandPickerState({ entries: buildCommandPickerEntries([]), filter: "all", page: 0, messageId: 1 });
    expect(panel.text).toContain("命令菜单"); expect(panel.text).toContain("筛选:");
    expect(panel.text).toContain("全部"); expect(panel.text).toContain("点击下方按钮执行命令");
  });
});
