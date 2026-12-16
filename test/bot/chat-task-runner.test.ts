import { vi } from "vitest";

import { createChatTaskRunner } from "../../src/bot/chat-task-runner.js";

const ROOT_CONTEXT = { chatId: 123 };
const TOPIC_CONTEXT = { chatId: 123, messageThreadId: 456 };

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("chat task runner", () => {
  it("starts one prompt task per context and releases the reservation after completion", async () => {
    const beginProcessing = vi.fn();
    const endProcessing = vi.fn();
    const onTaskError = vi.fn();
    let resolveTask!: () => void;

    const runner = createChatTaskRunner({
      beginProcessing,
      endProcessing,
      onTaskError,
    });

    const task = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveTask = resolve;
        }),
    );

    expect(runner.tryStartPrompt(ROOT_CONTEXT, "hello", task)).toBe("started");
    expect(beginProcessing).toHaveBeenCalledWith(ROOT_CONTEXT, "hello");
    expect(task).toHaveBeenCalledTimes(1);

    expect(runner.tryStartPrompt(ROOT_CONTEXT, "retry", vi.fn())).toBe("busy");

    resolveTask();
    await flushMicrotasks();

    expect(endProcessing).toHaveBeenCalledWith(ROOT_CONTEXT);
    expect(onTaskError).not.toHaveBeenCalled();
    expect(runner.tryStartPrompt(ROOT_CONTEXT, "retry", vi.fn().mockResolvedValue(undefined))).toBe("started");
  });

  it("releases the reservation and reports detached failures", async () => {
    const beginProcessing = vi.fn();
    const endProcessing = vi.fn();
    const onTaskError = vi.fn();
    let rejectTask!: (error: Error) => void;

    const runner = createChatTaskRunner({
      beginProcessing,
      endProcessing,
      onTaskError,
    });

    expect(
      runner.tryStartPrompt(
        ROOT_CONTEXT,
        "hello",
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectTask = reject;
          }),
      ),
    ).toBe("started");

    rejectTask(new Error("boom"));
    await flushMicrotasks();

    expect(onTaskError).toHaveBeenCalledWith(expect.any(Error), ROOT_CONTEXT, "hello");
    expect(onTaskError.mock.calls[0]?.[0]).toMatchObject({ message: "boom" });
    expect(endProcessing).toHaveBeenCalledWith(ROOT_CONTEXT);
    expect(runner.tryStartPrompt(ROOT_CONTEXT, "retry", vi.fn().mockResolvedValue(undefined))).toBe("started");
  });

  it("健康观察器跟踪入队、移除、清空和出队, 不读取任务正文", async () => {
    const changed = vi.fn();
    let finish!: () => void;
    const runner = createChatTaskRunner({ beginProcessing: vi.fn(), endProcessing: vi.fn(), onTaskError: vi.fn(), onQueueChanged: changed });
    runner.tryStartPrompt(ROOT_CONTEXT, "当前任务", () => new Promise(resolve => { finish = resolve; }));
    const first = runner.enqueuePrompt(ROOT_CONTEXT, "等待一", async () => {});
    runner.enqueuePrompt(ROOT_CONTEXT, "等待二", async () => {});
    expect(changed.mock.calls.map(call => call[1])).toEqual([1, 2]);
    if (first.status === "queued") runner.removePending(ROOT_CONTEXT, first.id);
    runner.clearPending(ROOT_CONTEXT);
    expect(changed.mock.calls.map(call => call[1])).toEqual([1, 2, 1, 0]);
    const queued = vi.fn(async () => {});
    runner.enqueuePrompt(ROOT_CONTEXT, "等待三", queued);
    finish(); await flushMicrotasks(); await flushMicrotasks();
    expect(queued).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenLastCalledWith(ROOT_CONTEXT, 0);
    expect(changed.mock.calls.every(call => call.length === 2)).toBe(true);
  });

  it("keeps topic threads independent within the same chat", async () => {
    const runner = createChatTaskRunner({
      beginProcessing: vi.fn(),
      endProcessing: vi.fn(),
      onTaskError: vi.fn(),
    });

    expect(runner.tryStartPrompt(ROOT_CONTEXT, "root", vi.fn().mockResolvedValue(undefined))).toBe("started");
    expect(runner.tryStartPrompt(TOPIC_CONTEXT, "topic", vi.fn().mockResolvedValue(undefined))).toBe("started");
  });
});
