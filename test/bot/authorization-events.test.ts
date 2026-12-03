import { describe, expect, it } from "vitest";
import type { Context } from "grammy";
import { isAutomaticTelegramUpdate } from "../../src/bot/authorization-events.js";

describe("权限检查前的自动事件过滤", () => {
  it("话题服务事件不论发送者是谁都静默忽略", () => {
    for (const field of ["forum_topic_created", "forum_topic_edited", "forum_topic_closed", "forum_topic_reopened", "general_forum_topic_hidden", "general_forum_topic_unhidden"]) {
      expect(isAutomaticTelegramUpdate({ from: { id: 999, is_bot: false }, message: { [field]: {} } } as unknown as Context)).toBe(true);
    }
  });
  it("机器人自身内容被忽略, 防止未授权提示循环", () => {
    expect(isAutomaticTelegramUpdate({ from: { id: 5, is_bot: true }, message: { text: "Unauthorized" } } as unknown as Context)).toBe(true);
  });
  it("真实用户文字和按钮不能跳过原有白名单校验", () => {
    for (const payload of [{ message: { text: "/sessions" } }, { callbackQuery: { data: "sb_pick_test" } }]) {
      expect(isAutomaticTelegramUpdate({ from: { id: 999, is_bot: false }, ...payload } as unknown as Context)).toBe(false);
    }
  });
});
