import { describe, expect, it, vi } from "vitest";
import { createChatTaskRunner } from "../../src/bot/chat-task-runner.js";
import { subscribeToSession } from "../../src/pi-session.js";

const root = { chatId: 1 };
const topic = { chatId: 1, messageThreadId: 2 };
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function setup() {
  const deps = { beginProcessing: vi.fn(), endProcessing: vi.fn(), onTaskError: vi.fn() };
  return { runner: createChatTaskRunner(deps), deps };
}

describe("文字 follow-up 队列", () => {
  it("按顺序串行运行, 不打断当前任务", async () => {
    const { runner, deps } = setup(); const first = deferred(); const next = deferred();
    const order: string[] = [];
    runner.tryStartPrompt(root, "first", async () => { order.push("first"); await first.promise; });
    expect(runner.enqueuePrompt(root, "second", async () => { order.push("second"); await next.promise; })).toMatchObject({ status: "queued", position: 1 });
    expect(runner.enqueuePrompt(root, "third", async () => { order.push("third"); })).toMatchObject({ status: "queued", position: 2 });
    expect(order).toEqual(["first"]);
    first.resolve(); await flush(); expect(order).toEqual(["first", "second"]);
    expect(deps.endProcessing).not.toHaveBeenCalled();
    next.resolve(); await flush(); expect(order).toEqual(["first", "second", "third"]);
    expect(deps.endProcessing).toHaveBeenCalledTimes(1);
    expect(runner.pendingCount(root)).toBe(0);
  });
  it("没有活跃任务时不伪报排队", () => {
    expect(setup().runner.enqueuePrompt(root, "text", async () => {})).toEqual({ status: "unavailable" });
  });
  it("同一话题超过 10 条且多个话题合计超过 50 条仍按顺序处理", async () => {
    const { runner, deps } = setup(); const gate = deferred();
    const rootOrder: number[] = []; const topicOrder: number[] = [];
    runner.tryStartPrompt(root, "active", () => gate.promise);
    runner.tryStartPrompt(topic, "active", () => gate.promise);
    const sequence = Array.from({ length: 30 }, (_, index) => index);
    for (const index of sequence) {
      expect(runner.enqueuePrompt(root, `root-${index}`, async () => { rootOrder.push(index); })).toMatchObject({ status: "queued", position: index + 1 });
      expect(runner.enqueuePrompt(topic, `topic-${index}`, async () => { topicOrder.push(index); })).toMatchObject({ status: "queued", position: index + 1 });
    }
    expect(runner.pendingCount(root) + runner.pendingCount(topic)).toBe(60);
    expect(rootOrder).toEqual([]); expect(topicOrder).toEqual([]);
    gate.resolve(); await vi.waitFor(() => expect(deps.endProcessing).toHaveBeenCalledTimes(2));
    expect(rootOrder).toEqual(sequence); expect(topicOrder).toEqual(sequence);
  });
  it("清空等待消息不结束当前任务, 不影响其他话题", async () => {
    const { runner, deps } = setup(); const gate = deferred(); const a = vi.fn(); const b = vi.fn();
    runner.tryStartPrompt(root, "active", () => gate.promise);
    runner.tryStartPrompt(topic, "active", () => gate.promise);
    runner.enqueuePrompt(root, "a", a); runner.enqueuePrompt(topic, "b", b);
    expect(runner.clearPending(root)).toBe(1);
    expect(deps.endProcessing).not.toHaveBeenCalled();
    gate.resolve(); await flush(); expect(a).not.toHaveBeenCalled(); expect(b).toHaveBeenCalledTimes(1);
  });
  it("中止期间关闭接收, 不让新消息钻入被取消的队列", async () => {
    const { runner } = setup(); const gate = deferred();
    runner.tryStartPrompt(root, "active", () => gate.promise);
    runner.enqueuePrompt(root, "a", async () => {});
    expect(runner.clearPending(root, true)).toBe(1);
    expect(runner.enqueuePrompt(root, "b", async () => {}).status).toBe("unavailable");
    gate.resolve(); await flush();
    expect(runner.tryStartPrompt(root, "new", async () => {})).toBe("started");
    await flush();
  });
  it("前一任务失败后仍继续后续任务", async () => {
    const { runner, deps } = setup(); const gate = deferred(); const later = vi.fn().mockResolvedValue(undefined);
    runner.tryStartPrompt(root, "active", async () => { await gate.promise; throw new Error("test"); });
    runner.enqueuePrompt(root, "later", later); gate.resolve(); await flush();
    expect(deps.onTaskError).toHaveBeenCalledTimes(1); expect(later).toHaveBeenCalledTimes(1);
  });
  it("关闭时清空所有等待队列, 不再接受新任务", async () => {
    const { runner } = setup(); const gate = deferred(); const later = vi.fn();
    runner.tryStartPrompt(root, "active", () => gate.promise); runner.enqueuePrompt(root, "later", later);
    runner.close(); gate.resolve(); await flush();
    expect(later).not.toHaveBeenCalled(); expect(runner.pendingCount(root)).toBe(0);
    expect(runner.tryStartPrompt(root, "new", async () => {})).toBe("busy");
  });
  it("清空后仍可从第一个等待位置排队", async () => {
    const { runner } = setup(); const gate = deferred();
    runner.tryStartPrompt(root, "active", () => gate.promise); runner.enqueuePrompt(root, "a", async () => {});
    expect(runner.clearPending(root)).toBe(1);
    expect(runner.enqueuePrompt(root, "b", async () => {})).toMatchObject({ status: "queued", position: 1 });
    gate.resolve(); await flush();
  });
  it("只有 agent_settled 才终结响应, 不被低层 agent_end 提前截断", () => {
    let emit!: (event: any) => void;
    const callbacks = { onTextDelta: vi.fn(), onToolStart: vi.fn(), onToolUpdate: vi.fn(), onToolEnd: vi.fn(), onAgentEnd: vi.fn() };
    subscribeToSession({ subscribe(handler: any) { emit = handler; return () => {}; } } as any, callbacks);
    emit({ type: "agent_end" }); expect(callbacks.onAgentEnd).not.toHaveBeenCalled();
    emit({ type: "agent_settled" }); expect(callbacks.onAgentEnd).toHaveBeenCalledTimes(1);
  });
});
