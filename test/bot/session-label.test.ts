import { describe, expect, it, vi } from "vitest";
import { activeSessionLabel, sessionLabel } from "../../src/bot/session-label.js";
import type { PiSessionService } from "../../src/pi-session.js";

describe("会话语义名称", () => {
  it("列表名称优先, 空名称使用首条消息且不回退 ID", () => {
    expect(sessionLabel({ name: "  ", firstMessage: "修复\n会话切换" })).toBe("修复 会话切换");
    expect(sessionLabel({ name: "会话名", firstMessage: "内容" })).toBe("会话名");
    expect(sessionLabel({})).toBe("未命名会话");
    expect(Array.from(sessionLabel({ name: "😀".repeat(50) }))).toHaveLength(30);
  });
  it("窗口与列表取同一首条用户消息, 不受当前分支影响", () => {
    const firstMessage = "修复聊天记录显示";
    const getBranch = vi.fn();
    const service = {
      getInfo: () => ({ sessionId: "uuid-not-a-name", sessionName: "" }),
      getSession: () => ({ sessionManager: { getBranch, getEntries: () => [
        { type: "message", message: { role: "assistant", content: "不是标题" } },
        { type: "message", message: { role: "user", content: [{ type: "text", text: firstMessage }] } },
      ] } }),
    } as unknown as PiSessionService;
    expect(activeSessionLabel(service)).toBe(sessionLabel({ firstMessage }));
    expect(getBranch).not.toHaveBeenCalled();
  });
});
