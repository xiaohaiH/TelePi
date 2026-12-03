import type { Bot, Context } from "grammy";
import { WindowOpenError } from "./session-windows.js";
import { isNotificationSessionKey } from "./task-notification-settings.js";

export type NotificationSessionTarget = { threadId: number; sessionKey: string; refresh?: boolean };
export type ShowNotificationSession = (ctx: Context, target: NotificationSessionTarget) => Promise<void>;

/** 只编码原话题和固定会话键, 不接受路径、聊天 ID 或可执行内容 */
export function notificationSessionAction(target: NotificationSessionTarget): string | undefined {
  if (!Number.isSafeInteger(target.threadId) || target.threadId <= 0 || !isNotificationSessionKey(target.sessionKey)) return undefined;
  const action = `${target.refresh ? "nrf" : "nr"}_${target.threadId}_${target.sessionKey}`;
  return Buffer.byteLength(action) <= 64 ? action : undefined;
}
export function parseNotificationSessionAction(action: string): NotificationSessionTarget | undefined {
  const match = /^(nr|nrf)_([1-9][0-9]{0,15})_([A-Za-z0-9_-]{43})$/.exec(action);
  if (!match) return undefined;
  const target = { threadId: Number(match[2]), sessionKey: match[3], ...(match[1] === "nrf" ? { refresh: true } : {}) };
  return notificationSessionAction(target) === action ? target : undefined;
}

/** 在白名单之后注册. 默认复用窗口, 只有显式刷新才重发记录, 不自动跳页 */
export function registerNotificationSessionView(bot: Bot<Context>, show?: ShowNotificationSession) {
  const pending = new Set<string>();
  bot.callbackQuery(/^(nr|nrf)_([1-9][0-9]{0,15})_([A-Za-z0-9_-]{43})$/,  async ctx => {
    const message = ctx.callbackQuery.message;
    const target = parseNotificationSessionAction(ctx.callbackQuery.data);
    if (!target || ctx.chat?.type !== "private" || ctx.from?.id !== ctx.chat.id || !message || message.chat.id !== ctx.chat.id) {
      await ctx.answerCallbackQuery({ text: "记录按钮不属于当前聊天或已经失效" }).catch(() => {});
      return;
    }
    if (!show) {
      await ctx.answerCallbackQuery({ text: "当前未启用记录入口, 请在原话题使用 /history" }).catch(() => {});
      return;
    }
    const key = `${ctx.chat.id}:${target.threadId}:${target.sessionKey}`;
    if (pending.has(key) || pending.size >= 20) {
      await ctx.answerCallbackQuery({ text: "正在显示会话记录, 请稍后" }).catch(() => {});
      return;
    }
    pending.add(key);
    try {
      const text = target.refresh ? "正在原话题刷新历史, 请从话题列表查看; 不会自动切页" : "已有窗口直接复用, 不重复发送历史; 请从话题列表进入";
      await ctx.answerCallbackQuery({ text }).catch(() => {});
      await show(ctx, target);
    } catch (error) {
      const failure = error instanceof WindowOpenError ? error : new WindowOpenError("从通知显示原会话", error);
      console.warn("notification-session-view-failed", failure.diagnostic);
      await bot.api.sendMessage(ctx.chat.id, `${failure.message}\n未新建或替换目标话题, 未将历史发到主聊天. 请先进入原话题使用 /history`).catch(() => {});
    } finally { pending.delete(key); }
  });
}
