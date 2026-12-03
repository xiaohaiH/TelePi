import { describe, expect, it, vi } from "vitest";
import { PiSessionRegistry } from "../../src/pi-session.js";
import type { TelePiConfig } from "../../src/config.js";

async function fixture() {
  const registry = await PiSessionRegistry.create({} as TelePiConfig);
  const service = { hasActiveSession: () => true, isStreaming: () => false,
    getInfo: () => ({ sessionId: "A", sessionFile: "/saved/A.jsonl" }), dispose: vi.fn() };
  const services = (registry as any).services as Map<string, any>;
  services.set("100::root", service);
  return { registry, service, services };
}

describe("独立窗口会话所有权", () => {
  it("转移同一 SDK 句柄并移除旧写入者, 不复制会话", async () => {
    const f = await fixture();
    const target = { chatId: 100, messageThreadId: 42 };
    expect(f.registry.claimSession(target, "A", "/saved/A.jsonl", () => true)).toBe(f.service);
    expect(f.registry.get({ chatId: 100 })).toBeUndefined();
    expect(f.registry.get(target)).toBe(f.service);
    expect(f.registry.claimSession(target, "A", "/saved/A.jsonl", () => true)).toBe(f.service);
    expect(f.service.dispose).not.toHaveBeenCalled();
  });
  it("忙碌、跨聊天或窗口已有其他会话时不覆盖", async () => {
    const f = await fixture();
    expect(() => f.registry.claimSession({ chatId: 100, messageThreadId: 42 }, "A", "/saved/A.jsonl", () => false)).toThrow("任务运行");
    expect(() => f.registry.claimSession({ chatId: 200, messageThreadId: 42 }, "A", "/saved/A.jsonl", () => true)).toThrow("其他聊天");
    expect(() => f.registry.claimSession({ chatId: 100 }, "B", "/saved/B.jsonl", () => true)).toThrow("其他会话");
    expect(f.registry.get({ chatId: 100 })).toBe(f.service);
  });
});
