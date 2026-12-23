import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatTaskRunner, type ChatTaskRunner } from "../../src/bot/chat-task-runner.js";
import { isQueueTaskId } from "../../src/bot/queue-view.js";

const root = { chatId: 123 };
const topic = { chatId: 123, messageThreadId: 456 };
const runners: ChatTaskRunner[] = [];
const releases: (() => void)[] = [];
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

/** 所有队列用例共用可控任务, 即使断言失败也释放任务和队列 */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  releases.push(resolve);
  return { promise, resolve };
}
function setup() {
  const deps = { beginProcessing: vi.fn(), endProcessing: vi.fn(), onTaskError: vi.fn(), onQueueChanged: vi.fn() };
  const runner = createChatTaskRunner(deps);
  runners.push(runner);
  return { runner, deps };
}
afterEach(async () => {
  for (const runner of runners.splice(0)) runner.close();
  for (const release of releases.splice(0)) release();
  await flush();
});

describe("任务占用和观察器", () => {
  it("同一上下文只运行一个任务, 完成后释放占用", async () => {
    const { runner, deps } = setup();
    const active = deferred();
    const task = vi.fn(() => active.promise);
    expect(runner.tryStartPrompt(root, "hello", task)).toBe("started");
    expect(deps.beginProcessing).toHaveBeenCalledWith(root, "hello");
    expect(task).toHaveBeenCalledTimes(1);
    expect(runner.tryStartPrompt(root, "retry", vi.fn())).toBe("busy");
    active.resolve();
    await flush();
    expect(deps.endProcessing).toHaveBeenCalledWith(root);
    expect(deps.onTaskError).not.toHaveBeenCalled();
    expect(runner.tryStartPrompt(root, "retry", vi.fn().mockResolvedValue(undefined))).toBe("started");
  });

  it("分离任务失败时报告原错误和提示词, 仍释放占用", async () => {
    const { runner, deps } = setup();
    const active = deferred();
    runner.tryStartPrompt(root, "hello", async () => { await active.promise; throw new Error("boom"); });
    active.resolve();
    await flush();
    expect(deps.onTaskError).toHaveBeenCalledWith(expect.objectContaining({ message: "boom" }), root, "hello");
    expect(deps.endProcessing).toHaveBeenCalledWith(root);
    expect(runner.tryStartPrompt(root, "retry", vi.fn().mockResolvedValue(undefined))).toBe("started");
  });

  it("观察器跟踪入队、移除、清空和出队, 不读取任务正文", async () => {
    const { runner, deps } = setup();
    const active = deferred();
    runner.tryStartPrompt(root, "当前任务", () => active.promise);
    const first = runner.enqueuePrompt(root, "等待一", async () => {});
    runner.enqueuePrompt(root, "等待二", async () => {});
    expect(deps.onQueueChanged.mock.calls.map(call => call[1])).toEqual([1, 2]);
    expect(first.status).toBe("queued");
    if (first.status === "queued") runner.removePending(root, first.id);
    runner.clearPending(root);
    expect(deps.onQueueChanged.mock.calls.map(call => call[1])).toEqual([1, 2, 1, 0]);
    const queued = vi.fn(async () => {});
    runner.enqueuePrompt(root, "等待三", queued);
    active.resolve();
    await flush();
    expect(queued).toHaveBeenCalledTimes(1);
    expect(deps.onQueueChanged).toHaveBeenLastCalledWith(root, 0);
    expect(deps.onQueueChanged.mock.calls.every(call => call.length === 2)).toBe(true);
  });

  it("同一聊天的根上下文与话题可以独立运行", () => {
    const { runner } = setup();
    expect(runner.tryStartPrompt(root, "root", vi.fn().mockResolvedValue(undefined))).toBe("started");
    expect(runner.tryStartPrompt(topic, "topic", vi.fn().mockResolvedValue(undefined))).toBe("started");
  });
});

describe("文字排队与中止", () => {
  it("按顺序串行运行, 不打断当前任务", async () => {
    const { runner, deps } = setup();
    const first = deferred();
    const next = deferred();
    const order: string[] = [];
    runner.tryStartPrompt(root, "first", async () => { order.push("first"); await first.promise; });
    expect(runner.enqueuePrompt(root, "second", async () => { order.push("second"); await next.promise; })).toMatchObject({ status: "queued", position: 1 });
    expect(runner.enqueuePrompt(root, "third", async () => { order.push("third"); })).toMatchObject({ status: "queued", position: 2 });
    expect(order).toEqual(["first"]);
    first.resolve();
    await flush();
    expect(order).toEqual(["first", "second"]);
    expect(deps.endProcessing).not.toHaveBeenCalled();
    next.resolve();
    await flush();
    expect(order).toEqual(["first", "second", "third"]);
    expect(deps.endProcessing).toHaveBeenCalledTimes(1);
    expect(runner.pendingCount(root)).toBe(0);
  });

  it("没有活跃任务时不伪报排队", () => {
    expect(setup().runner.enqueuePrompt(root, "text", async () => {})).toEqual({ status: "unavailable" });
  });

  it("单话题超过 10 条且合计超过 50 条仍按顺序处理", async () => {
    const { runner, deps } = setup();
    const active = deferred();
    const rootOrder: number[] = [];
    const topicOrder: number[] = [];
    runner.tryStartPrompt(root, "active", () => active.promise);
    runner.tryStartPrompt(topic, "active", () => active.promise);
    const sequence = Array.from({ length: 30 }, (_, index) => index);
    for (const index of sequence) {
      expect(runner.enqueuePrompt(root, `root-${index}`, async () => { rootOrder.push(index); })).toMatchObject({ status: "queued", position: index + 1 });
      expect(runner.enqueuePrompt(topic, `topic-${index}`, async () => { topicOrder.push(index); })).toMatchObject({ status: "queued", position: index + 1 });
    }
    expect(runner.pendingCount(root) + runner.pendingCount(topic)).toBe(60);
    expect(rootOrder).toEqual([]);
    expect(topicOrder).toEqual([]);
    active.resolve();
    await vi.waitFor(() => expect(deps.endProcessing).toHaveBeenCalledTimes(2));
    expect(rootOrder).toEqual(sequence);
    expect(topicOrder).toEqual(sequence);
  });

  it("清空等待消息不结束当前任务, 不影响其他话题", async () => {
    const { runner, deps } = setup();
    const active = deferred();
    const a = vi.fn();
    const b = vi.fn();
    runner.tryStartPrompt(root, "active", () => active.promise);
    runner.tryStartPrompt(topic, "active", () => active.promise);
    runner.enqueuePrompt(root, "a", a);
    runner.enqueuePrompt(topic, "b", b);
    expect(runner.clearPending(root)).toBe(1);
    expect(deps.endProcessing).not.toHaveBeenCalled();
    active.resolve();
    await flush();
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("中止期间关闭接收, 不让新消息钻入被取消的队列", async () => {
    const { runner } = setup();
    const active = deferred();
    runner.tryStartPrompt(root, "active", () => active.promise);
    runner.enqueuePrompt(root, "a", async () => {});
    expect(runner.clearPending(root, true)).toBe(1);
    expect(runner.enqueuePrompt(root, "b", async () => {}).status).toBe("unavailable");
    active.resolve();
    await flush();
    expect(runner.tryStartPrompt(root, "new", async () => {})).toBe("started");
    await flush();
  });

  it("前一任务失败后仍继续后续任务", async () => {
    const { runner, deps } = setup();
    const active = deferred();
    const later = vi.fn().mockResolvedValue(undefined);
    runner.tryStartPrompt(root, "active", async () => { await active.promise; throw new Error("test"); });
    runner.enqueuePrompt(root, "later", later);
    active.resolve();
    await flush();
    expect(deps.onTaskError).toHaveBeenCalledTimes(1);
    expect(later).toHaveBeenCalledTimes(1);
  });

  it("关闭时清空所有等待队列, 不再接受新任务", async () => {
    const { runner } = setup();
    const active = deferred();
    const later = vi.fn();
    runner.tryStartPrompt(root, "active", () => active.promise);
    runner.enqueuePrompt(root, "later", later);
    runner.close();
    active.resolve();
    await flush();
    expect(later).not.toHaveBeenCalled();
    expect(runner.pendingCount(root)).toBe(0);
    expect(runner.tryStartPrompt(root, "new", async () => {})).toBe("busy");
  });

  it("清空后仍可从第一个等待位置排队", async () => {
    const { runner } = setup();
    const active = deferred();
    runner.tryStartPrompt(root, "active", () => active.promise);
    runner.enqueuePrompt(root, "a", async () => {});
    expect(runner.clearPending(root)).toBe(1);
    expect(runner.enqueuePrompt(root, "b", async () => {})).toMatchObject({ status: "queued", position: 1 });
    active.resolve();
    await flush();
  });
});

describe("队列快照与稳定任务 ID", () => {
  it("快照包含完整文字和稳定 ID, 不暴露可变内部对象", async () => {
    const { runner } = setup();
    const active = deferred();
    runner.tryStartPrompt(root, "active", () => active.promise);
    runner.enqueuePrompt(root, "第一条 <b>原文</b>", async () => {});
    runner.enqueuePrompt(root, "第二条\n完整换行", async () => {});
    const snapshot = runner.pendingMessages(root);
    expect(snapshot.map(item => item.text)).toEqual(["第一条 <b>原文</b>", "第二条\n完整换行"]);
    expect(snapshot.every(item => isQueueTaskId(item.id))).toBe(true);
    snapshot[0].text = "changed";
    expect(runner.pendingMessages(root)[0].text).toBe("第一条 <b>原文</b>");
  });

  it("移除中间任务保持剩余顺序, 重复移除不影响其他任务", async () => {
    const { runner } = setup();
    const active = deferred();
    const order: string[] = [];
    runner.tryStartPrompt(root, "active", () => active.promise);
    for (const name of ["a", "b", "c"]) runner.enqueuePrompt(root, name, async () => { order.push(name); });
    const id = runner.pendingMessages(root)[1].id;
    expect(runner.removePending(root, id)).toBe(true);
    expect(runner.removePending(root, id)).toBe(false);
    expect(runner.pendingMessages(root).map(item => item.text)).toEqual(["a", "c"]);
    expect(runner.enqueuePrompt(root, "d", async () => { order.push("d"); }).status).toBe("queued");
    active.resolve();
    await flush();
    expect(order).toEqual(["a", "c", "d"]);
  });

  it("位置变化后 ID 仍只指向原任务, 已开始任务不可删除", async () => {
    const { runner } = setup();
    const first = deferred();
    const second = deferred();
    runner.tryStartPrompt(root, "first", () => first.promise);
    runner.enqueuePrompt(root, "second", () => second.promise);
    runner.enqueuePrompt(root, "third", async () => {});
    const before = runner.pendingMessages(root);
    first.resolve();
    await flush();
    expect(runner.removePending(root, before[0].id)).toBe(false);
    expect(runner.removePending(root, before[1].id)).toBe(true);
    second.resolve();
    await flush();
  });

  it("其他话题的任务 ID 不可跨作用域删除", () => {
    const { runner } = setup();
    const active = deferred();
    runner.tryStartPrompt(root, "active", () => active.promise);
    runner.tryStartPrompt(topic, "active", () => active.promise);
    runner.enqueuePrompt(topic, "private", async () => {});
    const id = runner.pendingMessages(topic)[0].id;
    expect(runner.removePending(root, id)).toBe(false);
    expect(runner.pendingMessages(root)).toEqual([]);
  });

  it("重建队列使用新前缀, 旧快照 ID 不匹配新任务", () => {
    const a = setup().runner;
    const b = setup().runner;
    const active = deferred();
    for (const runner of [a, b]) {
      runner.tryStartPrompt(root, "active", () => active.promise);
      runner.enqueuePrompt(root, "same", async () => {});
    }
    const old = a.pendingMessages(root)[0].id;
    expect(b.pendingMessages(root)[0].id).not.toBe(old);
    expect(b.removePending(root, old)).toBe(false);
  });
});
