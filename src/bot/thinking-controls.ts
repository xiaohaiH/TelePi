import { dirname, join } from "node:path";
import { InlineKeyboard, type Bot, type Context } from "grammy";
import { getConfigEnvPathInfo } from "../config.js";
import type { PiSessionContext } from "../pi-session.js";
import { createTaskNotificationSettings } from "./task-notification-settings.js";
import { getTelegramTarget, safeEditMessage, safeReply } from "./telegram-transport.js";

/** 按聊天持久化显示开关, 读取失败时不发送思考内容 */
export function createThinkingControls(bot: Bot<Context>, stateFile?: string) {
  const config = getConfigEnvPathInfo();
  const settings = createTaskNotificationSettings(stateFile ?? join(dirname(config.resolvedPath ?? config.defaultPath), "show-thinking.json"));
  const enabled = (target: PiSessionContext): boolean => {
    try { return settings.enabled(target.chatId); }
    catch { console.warn("无法读取思考显示设置, 本次不展示思考"); return false; }
  };
  const panelText = (state: boolean) => `思考显示: ${state ? "true (开启)" : "false (关闭)"}\n用于后续任务和新打开的 /history, 不改变模型思考级别`;
  const panelKeyboard = (state: boolean) => new InlineKeyboard().text(state ? "关闭思考显示" : "开启思考显示", state ? "show_thinking_off" : "show_thinking_on");
  const show = async (ctx: Context, target: PiSessionContext, argument = "") => {
    const value = argument.trim().toLowerCase();
    if (value && value !== "true" && value !== "false") {
      await safeReply(ctx, "用法: /showthinking [true|false], 不带参数查看状态. 本聊天所有话题共用, 默认 true", {}, target);
      return;
    }
    try {
      if (value) settings.set(target.chatId, value === "true");
      const state = settings.enabled(target.chatId);
      await safeReply(ctx, panelText(state), { replyMarkup: panelKeyboard(state) }, target);
    } catch {
      await safeReply(ctx, "无法读取或保存思考显示设置, 请检查本机设置文件", {}, target);
    }
  };
  bot.command("showthinking", async ctx => {
    const target = getTelegramTarget(ctx);
    if (target) await show(ctx, target, String(ctx.match ?? ""));
  });
  bot.callbackQuery(/^show_thinking_(on|off)$/, async ctx => {
    const target = getTelegramTarget(ctx);
    const message = ctx.callbackQuery.message;
    if (!target || !message || message.chat.id !== target.chatId) {
      await ctx.answerCallbackQuery({ text: "思考显示按钮已失效" }).catch(() => {});
      return;
    }
    const state = ctx.match[1] === "on";
    try { settings.set(target.chatId, state); }
    catch {
      await ctx.answerCallbackQuery({ text: "保存失败, 思考显示开关未改变", show_alert: true }).catch(() => {});
      return;
    }
    await ctx.answerCallbackQuery({ text: state ? "思考显示已开启" : "思考显示已关闭" }).catch(() => {});
    try {
      await safeEditMessage(bot, target, message.message_id, panelText(state), { replyMarkup: panelKeyboard(state) });
    } catch {
      // 设置已保存, 原消息编辑失败不撤销开关
      console.warn("思考显示设置已保存, 但按钮状态未能刷新");
    }
  });
  return { enabled, show };
}
