import { type Bot, type Context } from "grammy";
import { dirname, join } from "node:path";
import { getConfigEnvPathInfo } from "../config.js";
import type { PiSessionContext } from "../pi-session.js";
import { getTelegramTarget } from "./telegram-transport.js";
import { createTaskNotificationSettings, sessionNotificationKey } from "./task-notification-settings.js";
import { notificationKeyboard, notificationPanelText } from "./task-notification-buttons.js";
import { sendTaskCompletion } from "./task-completion.js";
import { parseNotificationSessionAction, registerNotificationSessionView, type ShowNotificationSession } from "./notification-session-view.js";

/** 必须在白名单后注册. 全局按聊天隔离, 会话按 Pi 会话 ID 固定, 不调用模型 */
export function createTaskNotificationControls(
  bot: Bot<Context>,
  stateFile?: string,
  resolveSession: (target: PiSessionContext) => string | undefined = () => undefined,
  showSessionRecords?: ShowNotificationSession,
) {
  registerNotificationSessionView(bot, showSessionRecords);
  const config = getConfigEnvPathInfo();
  const settings = createTaskNotificationSettings(stateFile ?? join(dirname(config.resolvedPath ?? config.defaultPath), "task-notifications.json"));
  const showPanel = async (chatId: number | string, sessionId?: string) => {
    try {
      const key = sessionId ? sessionNotificationKey(sessionId) : undefined;
      const state = settings.state(chatId, key);
      await bot.api.sendMessage(chatId, notificationPanelText(state, !!key), { reply_markup: notificationKeyboard(state, key, "p") });
    } catch {
      await bot.api.sendMessage(chatId, "无法读取通知设置, 未改变开关, 请检查本机设置文件");
    }
  };
  bot.command("notifications", async ctx => {
    const target = getTelegramTarget(ctx);
    if (target) await showPanel(target.chatId, resolveSession(target));
  });

  const toggle = async (ctx: Context, scope: "g" | "s", enabled: boolean | undefined, key: string | undefined, kind: string) => {
    const chatId = ctx.chat?.id;
    const message = ctx.callbackQuery?.message;
    if (chatId === undefined || !message || message.chat.id !== chatId || (scope === "s" && !key) || (scope === "g" && enabled === undefined)) {
      await ctx.answerCallbackQuery({ text: "通知开关消息已失效" }).catch(() => {});
      return;
    }
    let state;
    try {
      if (scope === "g") settings.setGlobal(chatId, enabled!);
      else settings.setSession(chatId, key!, enabled);
      state = settings.state(chatId, key);
    } catch {
      await ctx.answerCallbackQuery({ text: "保存失败, 通知开关未改变", show_alert: true }).catch(() => {});
      return;
    }
    const result = enabled === undefined ? "本会话已恢复跟随全局" : `${scope === "g" ? "全局" : "本会话"}通知已${enabled ? "开启" : "关闭"}`;
    const hint = key ? `; 该会话${state.effective ? "会" : "不会"}发送通知` : "";
    await ctx.answerCallbackQuery({ text: result + hint }).catch(() => {});
    try {
      if (kind === "p") {
        await bot.api.editMessageText(chatId, message.message_id, notificationPanelText(state, !!key), { reply_markup: notificationKeyboard(state, key, "p") });
      } else {
        let record;
        for (const row of message.reply_markup?.inline_keyboard ?? []) {
          for (const button of row) {
            if (!("callback_data" in button)) continue;
            const candidate = parseNotificationSessionAction(button.callback_data);
            if (candidate?.sessionKey === key) record = candidate;
          }
        }
        // 不保留旧通知中的跳转 URL, 只保留同一会话的受校验记录按钮
        await bot.api.editMessageReplyMarkup(chatId, message.message_id, { reply_markup: notificationKeyboard(state, key, "n", record) });
      }
    } catch {
      // 设置已经落盘, 旧消息编辑失败不撤销开关, 不额外发送任务通知
      console.warn("通知设置已保存, 但按钮状态未能刷新");
    }
  };
  bot.callbackQuery(/^tn_(g|s)_(on|off|inherit)_([A-Za-z0-9_-]{43}|0)_(p|n)$/, async ctx => {
    await toggle(ctx, ctx.match[1] as "g" | "s", ctx.match[2] === "inherit" ? undefined : ctx.match[2] === "on", ctx.match[3] === "0" ? undefined : ctx.match[3], ctx.match[4]);
  });
  // 旧消息仍可使用, 明确作为全局开关处理, 不猜测它属于哪个会话
  bot.callbackQuery(/^task_notify_(on|off)_(panel|notice)$/, async ctx => {
    await toggle(ctx, "g", ctx.match[1] === "on", undefined, ctx.match[2] === "panel" ? "p" : "n");
  });

  return {
    showPanel,
    send: (async (api, target, content, username) => {
      let state;
      try { state = settings.state(target.chatId, content.sessionId ? sessionNotificationKey(content.sessionId) : undefined); }
      catch { console.warn("无法读取通知设置, 已跳过本次完成通知"); return; }
      if (state.effective) await sendTaskCompletion(api, target, { ...content, notificationState: state }, username);
    }) satisfies typeof sendTaskCompletion,
  };
}
