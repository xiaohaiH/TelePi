import type { Context } from "grammy";

const topicServiceFields = [
  "forum_topic_created", "forum_topic_edited", "forum_topic_closed", "forum_topic_reopened",
  "general_forum_topic_hidden", "general_forum_topic_unhidden",
] as const;

/** 机器人自身消息和话题服务事件不是用户操作, 静默忽略, 不回复未授权或提交模型 */
export function isAutomaticTelegramUpdate(ctx: Context): boolean {
  if (ctx.from?.is_bot) return true;
  const message = ctx.message ?? ctx.editedMessage;
  return !!message && topicServiceFields.some(field => field in message);
}
