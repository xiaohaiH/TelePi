import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HealthMonitor, healthErrorCode, renderHealth } from "../src/health.js";
import { probeModel } from "../src/model-probe.js";
import { subscribeToSession } from "../src/pi-session.js";

const target = { chatId: 100, messageThreadId: 7 };
afterEach(() => vi.useRealTimers());

describe("健康状态与模型探测", () => {
  it("空闲、旧成功和新模型都不会被当作当前可用", () => {
    let now = 1000;
    const health = new HealthMonitor(undefined, () => now);
    health.begin(target); health.model(target, "provider/one"); health.progress(target, "model_ok");
    now += 500; health.end(target);
    expect(renderHealth(health.snapshot(), now)).toContain("未实时验证");
    expect(health.snapshot().tasks[0].lastModelOkAt).toBe(1000);
    health.model(target, "provider/two");
    expect(health.snapshot().tasks[0].lastModelOkAt).toBeUndefined();
  });

  it("并行工具、进展、排队与历史窗口归源分别记录", () => {
    let now = 1000;
    const health = new HealthMonitor(undefined, () => now);
    const source = { chatId: 100 };
    health.setTargetResolver(() => source);
    health.begin(source); health.queue(source, 2); health.model(target, "provider/model");
    health.toolStart(target, "a", "read"); health.toolStart(target, "b", "bash");
    now += 1000; health.toolEnd(target, "a", false);
    expect(health.snapshot().tasks).toHaveLength(1);
    expect(health.snapshot().tasks[0]).toMatchObject({ phase: "tool", tools: ["bash"], queued: 2, progressAt: 2000 });
    health.progress(target, "model_output");
    expect(health.snapshot().tasks[0].phase).toBe("tool");
    health.toolEnd(target, "b", true);
    expect(health.snapshot().tasks[0]).toMatchObject({ phase: "model_wait", lastError: { code: "tool_error" } });
    health.end(source); health.queue(source, 0);
    expect(health.snapshot().tasks[0]).toMatchObject({ active: false, phase: "idle", tools: [], queued: 0 });
  });

  it("Telegram 错误仅保存分类, typing 不冒充正文发送成功", () => {
    const health = new HealthMonitor();
    health.apiStart("getUpdates"); health.apiResult("getUpdates", { error_code: 409, description: "TOKEN_SECRET" });
    health.apiResult("sendChatAction");
    expect(health.snapshot().telegram.sendOkAt).toBeUndefined();
    health.apiResult("sendMessage"); health.received();
    expect(health.snapshot().telegram.sendOkAt).toBeTypeOf("number");
    expect(JSON.stringify(health.snapshot())).not.toContain("TOKEN_SECRET");
    expect(healthErrorCode({ status: 401 })).toBe("authentication");
    expect(healthErrorCode({ status: 429 })).toBe("rate_limit");
    expect(healthErrorCode({ status: 503 })).toBe("http_503");
  });

  it("限制消息长度并隔离其他聊天的任务和探测", async () => {
    const health = new HealthMonitor();
    for (let i = 0; i < 80; i++) {
      const t = { chatId: i % 2 ? 100 : 200, messageThreadId: i };
      health.begin(t); health.model(t, "x".repeat(160)); health.toolStart(t, "a", "tool");
    }
    health.setProbeHandler(async () => "ok");
    await health.probe({ chatId: 200 }, "private/model");
    const snapshot = health.snapshot(100);
    expect(snapshot.tasks.every(t => t.chatId === 100)).toBe(true);
    expect(snapshot.probes).toEqual([]);
    expect(renderHealth(snapshot).length).toBeLessThan(3600);
    await health.close();
  });

  it("超时后阻止重复探测, 不接受迟到成功", async () => {
    vi.useFakeTimers();
    const health = new HealthMonitor(undefined, Date.now, 20);
    let resolve!: (code: "ok") => void;
    let signal!: AbortSignal;
    const handler = vi.fn((_target, _model, s) => { signal = s; return new Promise<"ok">(r => { resolve = r; }); });
    health.setProbeHandler(handler);
    const first = health.probe(target, "provider/model");
    await vi.advanceTimersByTimeAsync(21);
    expect((await first).code).toBe("timeout");
    expect(signal.aborted).toBe(true);
    expect((await health.probe(target, "provider/model")).code).toBe("busy");
    expect(handler).toHaveBeenCalledTimes(1);
    resolve("ok"); await Promise.resolve(); await Promise.resolve();
    expect(health.snapshot().probes[0].code).toBe("timeout");
    await health.close();
  });

  it("实际发起前再核对会话, 回执等待期间换会话不触发收费请求", async () => {
    const health = new HealthMonitor();
    const handler = vi.fn(async () => "ok" as const); health.setProbeHandler(handler);
    let valid = true;
    const result = health.probe(target, "p/m", undefined, () => valid);
    valid = false;
    expect((await result).code).toBe("changed");
    expect(handler).not.toHaveBeenCalled();
    await health.close();
  });

  it("关闭会取消正在进行的探测", async () => {
    const health = new HealthMonitor();
    health.setProbeHandler((_t, _m, signal) => new Promise(resolve => signal.addEventListener("abort", () => resolve("cancelled"))));
    const result = health.probe(target, "p/m"); await Promise.resolve();
    await health.close();
    expect((await result).code).toBe("cancelled");
    expect(health.snapshot().state).toBe("stopped");
  });

  it("快照过期可被独立读者发现, 不靠 PM2 在线状态", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "telepi-health-"));
    let now = Date.now(); const health = new HealthMonitor(directory, () => now);
    try {
      await health.start(); health.setState("polling"); await health.tick();
      const saved = JSON.parse(await readFile(path.join(directory, "health.json"), "utf8"));
      expect(saved.heartbeatAt).toBe(now);
      expect(renderHealth(saved, now + 16_000)).toContain("过期");
      now += 100; await health.close();
      expect(JSON.parse(await readFile(path.join(directory, "health.json"), "utf8")).state).toBe("stopped");
    } finally { await health.close(); await rm(directory, { recursive: true, force: true }); }
  });

  it("本机请求绑定实例, 旧实例请求不执行, 同一请求只消费一次", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "telepi-health-request-"));
    const health = new HealthMonitor(directory);
    const handler = vi.fn(async () => "ok" as const); health.setProbeHandler(handler);
    health.model(target, "p/m");
    const file = path.join(directory, "health-probe-request.json");
    try {
      const request = { id: "12345678-1234-1234-1234-123456789abc", key: "100::7", model: "p/m", instance: "old", createdAt: Date.now() };
      await writeFile(file, JSON.stringify(request)); await health.tick();
      await vi.waitFor(async () => { await expect(readFile(file)).rejects.toThrow(); });
      expect(handler).not.toHaveBeenCalled();
      await new Promise(r => setTimeout(r, 30));
      await writeFile(file, JSON.stringify({ ...request, instance: health.snapshot().instance })); await health.tick();
      await vi.waitFor(() => expect(health.snapshot().probes[0]?.code).toBe("ok"));
      await health.tick(); expect(handler).toHaveBeenCalledTimes(1);
    } finally { await health.close(); await new Promise(r => setTimeout(r, 30)); await rm(directory, { recursive: true, force: true }); }
  });

  it("SDK 事件记录阶段但不把正文、思考和工具参数写入快照", () => {
    let receive: (event: any) => void = () => {};
    const health = new HealthMonitor(); health.begin(target);
    const unsubscribe = subscribeToSession({ subscribe: (f: typeof receive) => { receive = f; return () => {}; } } as any, {
      onHealthProgress: value => health.progress(target, value),
      onTextDelta: () => {}, onToolStart: () => {}, onToolUpdate: () => {}, onToolEnd: () => {}, onAgentEnd: () => {},
    });
    receive({ type: "compaction_start" }); expect(health.snapshot().tasks[0].phase).toBe("compacting");
    receive({ type: "compaction_end" }); expect(health.snapshot().tasks[0].phase).toBe("model_wait");
    receive({ type: "auto_retry_start" }); expect(health.snapshot().tasks[0].phase).toBe("retry");
    receive({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "FAKE_PRIVATE_TEST_DATA" } });
    expect(health.snapshot().tasks[0].phase).toBe("model_output");
    expect(JSON.stringify(health.snapshot())).not.toContain("FAKE_PRIVATE_TEST_DATA");
    receive({ type: "message_end", message: { role: "assistant", stopReason: "length", content: [{ type: "text", text: "截断" }] } });
    receive({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [] } });
    expect(health.snapshot().tasks[0].lastModelOkAt).toBeUndefined();
    receive({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "OK" }] } });
    expect(health.snapshot().tasks[0].lastModelOkAt).toBeTypeOf("number");
    unsubscribe();
  });

  it.each(["ok", "authentication", "rate_limit", "provider_error", "output_limit", "empty_response"] as const)("真实请求适配器只返回分类: %s", async code => {
    const completeSimple = vi.fn(async (_model, context, options) => {
      expect(context.tools).toEqual([]); expect(context.messages).toHaveLength(1);
      expect(options).toMatchObject({ maxTokens: 64, maxRetries: 0, cacheRetention: "none", disableContinuation: true });
      expect(options.sessionId).toBeUndefined();
      if (code === "authentication" || code === "rate_limit") options.onResponse({ status: code === "authentication" ? 401 : 429 });
      return { stopReason: code === "output_limit" ? "length" : ["provider_error", "authentication", "rate_limit"].includes(code) ? "error" : "stop",
        content: code === "empty_response" ? [] : [{ type: "text", text: "OK" }], errorMessage: "SENSITIVE_ERROR_DO_NOT_RETURN" } as any;
    });
    expect(await probeModel({ completeSimple }, { provider: "p", id: "m" } as any, new AbortController().signal)).toBe(code);
    expect(completeSimple).toHaveBeenCalledTimes(1);
  });
});
