import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAttachmentInbox, documentsPrompt, type AttachmentJob } from "../../src/bot/attachment-inbox.js";

const saved = (name: string) => ({ path: `/local/${name}`, originalName: name, bytes: 12, sha256: "a".repeat(64) });
function job(name = "file.txt", chatId: number | string = 1, thread = 0): AttachmentJob {
  return {
    target: { chatId, messageThreadId: thread }, caption: `说明 ${name}`,
    save: vi.fn().mockResolvedValue(saved(name)), acknowledge: vi.fn().mockResolvedValue(undefined),
    failed: vi.fn().mockResolvedValue(undefined), deliver: vi.fn().mockResolvedValue(true),
    deliveryFailed: vi.fn().mockResolvedValue(undefined),
  };
}
let queues: ReturnType<typeof createAttachmentInbox>[];
const inbox = (options = {}) => {
  const queue = createAttachmentInbox({ debounceMs: 20, retryMs: 10, ...options });
  queues.push(queue);
  return queue;
};
beforeEach(() => { vi.useFakeTimers(); queues = []; });
afterEach(() => { for (const queue of queues) queue.close(); vi.useRealTimers(); });
const tick = () => vi.advanceTimersByTimeAsync(100);

describe("附件接收队列", () => {
  it("三个同时上传按顺序保存并合为一个模型批次", async () => {
    const queue = inbox();
    const jobs = [job("one.txt"), job("two.log"), job("three.apk")];
    for (const entry of jobs) expect(queue.enqueue(entry)).toBe("queued");
    await tick();
    expect(jobs[0].deliver).toHaveBeenCalledTimes(1);
    expect(vi.mocked(jobs[0].deliver).mock.calls[0][0].map(value => value.saved.originalName)).toEqual(["one.txt", "two.log", "three.apk"]);
    expect(jobs[1].deliver).not.toHaveBeenCalled();
    for (const entry of jobs) expect(entry.acknowledge).toHaveBeenCalledTimes(1);
    expect(queue.size()).toBe(0);
  });
  it("模型忙碌时仍下载和回执, 空闲后再提交", async () => {
    const queue = inbox();
    const entry = job();
    vi.mocked(entry.deliver).mockResolvedValue(false);
    queue.enqueue(entry);
    await tick();
    expect(entry.save).toHaveBeenCalledTimes(1);
    expect(entry.acknowledge).toHaveBeenCalledTimes(1);
    expect(queue.size()).toBe(1);
    vi.mocked(entry.deliver).mockResolvedValue(true);
    await tick();
    expect(queue.size()).toBe(0);
    expect(entry.save).toHaveBeenCalledTimes(1);
  });
  it("一个下载失败不阻断其余文件", async () => {
    const queue = inbox();
    const bad = job("bad.txt");
    vi.mocked(bad.save).mockRejectedValue(new Error("sensitive"));
    const good = job("good.txt");
    queue.enqueue(bad); queue.enqueue(good);
    await tick();
    expect(bad.failed).toHaveBeenCalledTimes(1);
    expect(good.deliver).toHaveBeenCalledTimes(1);
    expect(queue.size()).toBe(0);
  });
  it("接收回执网络失败不丢掉已保存元数据", async () => {
    const queue = inbox();
    const entry = job();
    vi.mocked(entry.acknowledge).mockRejectedValue(new Error("network"));
    queue.enqueue(entry);
    await tick();
    expect(entry.deliver).toHaveBeenCalledTimes(1);
    expect(entry.failed).not.toHaveBeenCalled();
  });
  it("不同聊天和话题的批次不混合", async () => {
    const queue = inbox();
    const jobs = [job("a", 1, 1), job("b", 1, 2), job("c", 2, 1)];
    for (const entry of jobs) queue.enqueue(entry);
    await tick();
    for (const entry of jobs) {
      expect(entry.deliver).toHaveBeenCalledTimes(1);
      expect(vi.mocked(entry.deliver).mock.calls[0][0]).toHaveLength(1);
    }
  });
  it("单话题超过 10 个、全局超过 50 个仍接收并按话题提交", async () => {
    const queue = inbox();
    const groups = [1, 2].map(thread => Array.from({ length: 30 }, (_, index) => job(`file-${index}`, 1, thread)));
    for (const entry of groups.flat()) expect(queue.enqueue(entry)).toBe("queued");
    expect(queue.size()).toBe(60);
    await tick();
    for (const group of groups) {
      expect(group[0].deliver).toHaveBeenCalledTimes(1);
      expect(vi.mocked(group[0].deliver).mock.calls[0][0].map(value => value.saved.originalName)).toEqual(group.map((_, index) => `file-${index}`));
    }
    expect(queue.size()).toBe(0);
  });
  it("全局同时下载不超过配置上限", async () => {
    const queue = inbox({ maxDownloads: 2 });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const jobs = [job("a", 1), job("b", 2), job("c", 3)];
    for (const entry of jobs) {
      vi.mocked(entry.save).mockImplementation(async () => { await gate; return saved("x"); });
      queue.enqueue(entry);
    }
    expect(jobs[0].save).toHaveBeenCalledTimes(1);
    expect(jobs[1].save).toHaveBeenCalledTimes(1);
    expect(jobs[2].save).not.toHaveBeenCalled();
    finish(); await tick();
    expect(jobs[2].save).toHaveBeenCalledTimes(1);
    expect(queue.size()).toBe(0);
  });
  it("取消排队不删除文件, 正在保存的文件不再自动提交", async () => {
    const queue = inbox();
    let finish!: (value: ReturnType<typeof saved>) => void;
    const first = job("a"); const second = job("b");
    vi.mocked(first.save).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    queue.enqueue(first); queue.enqueue(second);
    expect(queue.clear(first.target)).toBe(2);
    finish(saved("a")); await tick();
    expect(first.acknowledge).toHaveBeenCalledWith(saved("a"), false);
    expect(first.deliver).not.toHaveBeenCalled();
    expect(second.save).not.toHaveBeenCalled();
    expect(queue.size()).toBe(0);
  });
  it("取消某话题不影响其他话题", async () => {
    const queue = inbox();
    const a = job("a", 1, 1); const b = job("b", 1, 2);
    queue.enqueue(a); queue.enqueue(b); queue.clear(a.target);
    await tick();
    expect(a.deliver).not.toHaveBeenCalled();
    expect(b.deliver).toHaveBeenCalledTimes(1);
  });
  it("提交异常不自动重试, 发出失败通知并结束任务", async () => {
    const queue = inbox();
    const entry = job();
    vi.mocked(entry.deliver).mockRejectedValue(new Error("ambiguous"));
    queue.enqueue(entry); await tick(); await tick();
    expect(entry.deliver).toHaveBeenCalledTimes(1);
    expect(entry.deliveryFailed).toHaveBeenCalledTimes(1);
    expect(queue.size()).toBe(0);
  });
  it("关闭后拒绝新增且停止后续自动提交", async () => {
    const queue = inbox();
    const entry = job(); queue.enqueue(entry); queue.close();
    expect(queue.enqueue(job())).toBe("closed");
    await tick();
    expect(entry.deliver).not.toHaveBeenCalled();
    expect(queue.size()).toBe(0);
  });
  it("模型提交期间仍接收后续附件, 完成后再提交下一批", async () => {
    const queue = inbox();
    const entry = job(); const second = job("second");
    let finish!: (value: boolean) => void;
    vi.mocked(entry.deliver).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    queue.enqueue(entry); await tick();
    expect(queue.enqueue(second)).toBe("queued");
    await tick();
    expect(second.acknowledge).toHaveBeenCalledTimes(1);
    expect(second.deliver).not.toHaveBeenCalled();
    finish(true); await tick();
    expect(second.deliver).toHaveBeenCalledTimes(1);
    expect(queue.size()).toBe(0);
  });
  it("批次保留每份说明和文件元数据", () => {
    const prompt = documentsPrompt([{ saved: saved("a"), caption: "检查日志" }, { saved: saved("b") }]);
    expect(prompt).toContain("收到 2 个附件");
    expect(prompt).toContain("检查日志");
    expect(prompt).toContain("/local/b");
    expect(prompt).toContain("不自动执行或解压");
  });
  it("拒绝无效队列参数", () => {
    expect(() => createAttachmentInbox({ maxDownloads: 0 })).toThrow();
    expect(() => createAttachmentInbox({ retryMs: 0 })).toThrow();
  });
});
