import { AsyncLocalStorage } from "node:async_hooks";
import { dirname, join } from "node:path";
import type { Api, Bot, Context } from "grammy";
import { getConfigEnvPathInfo } from "../config.js";
import type { PiSessionContext } from "../pi-session.js";
import { createTaskNotificationSettings } from "./task-notification-settings.js";
import { getTelegramTarget, safeReply } from "./telegram-transport.js";

type ReplySource = {
  chatId: number;
  threadId?: number;
  messageId: number;
  enabled: () => boolean;
};
const replySource = new AsyncLocalStorage<ReplySource | undefined>();
const configuredApis = new WeakSet<Api>();
const replyMethods = new Set(["sendMessage", "sendPhoto", "sendDocument", "sendAudio", "sendVoice", "sendVideo", "sendAnimation", "sendSticker", "sendMediaGroup"]);

/** 只引用同一聊天和话题内的来源, 无来源的后台消息不猜测引用目标 */
export function withQuoteReplies<T extends Api>(api: T): T {
  if (configuredApis.has(api)) return api;
  configuredApis.add(api);
  api.config.use((previous, method, payload, signal) => {
    const source = replySource.getStore();
    if (source && replyMethods.has(method) && "chat_id" in payload &&
        String(payload.chat_id) === String(source.chatId) &&
        ("message_thread_id" in payload ? payload.message_thread_id : undefined) === source.threadId &&
        !("reply_parameters" in payload) && !("reply_to_message_id" in payload) && source.enabled()) {
      return previous(method, { ...payload, reply_parameters: { message_id: source.messageId, allow_sending_without_reply: true } }, signal);
    }
    return previous(method, payload, signal);
  });
  return api;
}

/** SDK 事件和延迟附件回调可能在其他任务中触发, 注册时固定本条消息上下文 */
export function bindReplyCallbacks<T extends object>(callbacks: T): T {
  return Object.fromEntries(Object.entries(callbacks).map(([key, value]) =>
    [key, typeof value === "function" ? AsyncLocalStorage.bind(value) : value])) as T;
}

/** 引用偏好按聊天保存, 默认开启, 读取失败时保持关闭 */
export function createQuoteControls(bot: Bot<Context>, stateFile?: string) {
  const config = getConfigEnvPathInfo();
  const settings = createTaskNotificationSettings(stateFile ?? join(dirname(config.resolvedPath ?? config.defaultPath), "quote-replies.json"), true);
  const enabled = (target: PiSessionContext): boolean => {
    try { return settings.enabled(target.chatId); }
    catch { console.warn("无法读取引用回复设置, 本次不添加引用"); return false; }
  };
  withQuoteReplies(bot.api);
  bot.use((ctx, next) => {
    const callbackMessage = ctx.callbackQuery?.message;
    const message = ctx.message ?? (callbackMessage && "reply_to_message" in callbackMessage ? callbackMessage.reply_to_message : undefined);
    const source = message && !message.from?.is_bot && ctx.chat?.id === message.chat.id ? {
      chatId: message.chat.id,
      threadId: message.message_thread_id,
      messageId: message.message_id,
      enabled: () => enabled({ chatId: message.chat.id }),
    } : undefined;
    return replySource.run(source, next);
  });
  const show = async (ctx: Context, target: PiSessionContext, argument = "") => {
    const value = argument.trim().toLowerCase();
    if (value && !["on", "off", "s", "status"].includes(value)) {
      await safeReply(ctx, "用法: /quote 切换, /quote s 或 /quote status 查看状态, /quote on 开启, /quote off 关闭. 本聊天所有话题共用, 默认开启", {}, target);
      return;
    }
    try {
      if (value !== "s" && value !== "status") {
        settings.set(target.chatId, value ? value === "on" : !settings.enabled(target.chatId));
      }
      const state = settings.enabled(target.chatId);
      await safeReply(ctx, `引用回复: ${state ? "开启" : "关闭"}\n/quote 切换, /quote s 或 /quote status 查看状态\n/quote on 开启, /quote off 关闭\n本聊天所有话题共用, 重启后保留, 已发送的消息不变`, {}, target);
    } catch {
      await safeReply(ctx, "无法读取或保存引用回复设置, 请检查本机设置文件", {}, target);
    }
  };
  bot.command("quote", async ctx => {
    const target = getTelegramTarget(ctx);
    if (target) await show(ctx, target, String(ctx.match ?? ""));
  });
  return { enabled, show };
}
