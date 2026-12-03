import type { Bot, Context } from "grammy";
import type { PiSessionContext } from "../pi-session.js";
import { getTelegramTarget } from "./telegram-transport.js";

export const UNBOUND_SESSION_WINDOW_NOTICE = "无法关联到会话, 请重新打开窗口";

/** 在白名单之后、命令和附件处理之前注册, 不按标题或历史内容猜测绑定 */
export function registerUnboundSessionWindowGuard(
  bot: Bot<Context>,
  options: {
    enabled: boolean;
    isAssociated(target: PiSessionContext, botId: number): boolean;
  },
): void {
  bot.use(async (ctx, next) => {
    const target = getTelegramTarget(ctx);
    if (!options.enabled || ctx.chat?.type !== "private" || !target || target.messageThreadId === undefined) {
      await next();
      return;
    }
    // 只有真实的本机器人命令可进入会话选择, 普通文本和其他机器人的命令不能借此绕过保护
    if (ctx.message && ctx.hasCommand(["sessions", "resume"])) {
      await next();
      return;
    }
    let associated = false;
    try { associated = options.isAssociated(target, ctx.me.id); }
    catch { /* 映射损坏时同样拒绝创建或提交任务 */ }
    if (associated) {
      await next();
      return;
    }
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({ text: UNBOUND_SESSION_WINDOW_NOTICE, show_alert: true }).catch(() => {});
      return;
    }
    try {
      await ctx.api.sendMessage(target.chatId, UNBOUND_SESSION_WINDOW_NOTICE, { message_thread_id: target.messageThreadId });
    } catch {
      // 话题已删除或没有发言权限时保持拦截, 不回退到其他会话或透传 API 错误
      console.warn("无法关联会话提示发送失败, 本条未提交模型或下载附件");
    }
  });
}
