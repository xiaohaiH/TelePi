import type { Context } from "grammy";
import type { PiSessionContext } from "../pi-session.js";
import { notificationPreview } from "./notification-preview.js";
import { notificationKeyboard } from "./task-notification-buttons.js";
import { sessionNotificationKey, type NotificationState } from "./task-notification-settings.js";

/** 完成通知只去同一聊天的主消息区, 问题做标题, 最终回复做两行摘要 */
export async function sendTaskCompletion(
  api: Context["api"],
  target: PiSessionContext,
  content: { question: string; reply: string; sessionId?: string; notificationState?: NotificationState },
  _botUsername?: string,
): Promise<void> {
  const preview = notificationPreview(content.question, content.reply);
  const text = `✅ ${preview.title}\n${preview.body}`;
  const key = content.sessionId ? sessionNotificationKey(content.sessionId) : undefined;
  const record = key && Number(target.chatId) > 0 && target.messageThreadId !== undefined
    ? { threadId: target.messageThreadId, sessionKey: key } : undefined;
  const state = content.notificationState ?? { global: true, session: undefined, effective: true };
  // 不使用当前 Context.reply, 不带话题、回复目标、格式解析或静音参数
  await api.sendMessage(target.chatId, text, { reply_markup: notificationKeyboard(state, key, "n", record) });
}
