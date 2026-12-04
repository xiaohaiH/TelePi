import type { PiSessionContext } from "../pi-session.js";
import type { Bot, Context } from "grammy";
import { safeEditMessage, sendTextMessage } from "./telegram-transport.js";

/** 思考和正文独立更新, 占位发送完成后才允许创建正文消息 */
export function createThinkingStream(bot: Bot<Context>, target: PiSessionContext, enabled: boolean, debounceMs: number) {
  let text = "";
  let messageId: number | undefined;
  let initial: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let lastText = "💭 思考中…";
  let chain = Promise.resolve();
  const preview = () => {
    const clipped = text.length > 3400;
    let body = text.slice(0, 3400);
    if (/[\uD800-\uDBFF]$/.test(body)) body = body.slice(0, -1);
    return text ? `💭 思考\n\n${body}${clipped ? "\n\n[思考过长, 此处省略后续内容, 完整记录请用 /history]" : ""}` : "💭 思考中…";
  };
  const ensure = async () => {
    if (!enabled || messageId !== undefined) return;
    if (!initial) {
      initial = (async () => {
        const message = await sendTextMessage(bot.api, target, lastText, { parseMode: undefined });
        messageId = message.message_id;
      })();
    }
    await initial;
  };
  const flush = () => {
    chain = chain.catch(() => {}).then(async () => {
      await ensure();
      const next = preview();
      if (messageId !== undefined && next !== lastText) {
        await safeEditMessage(bot, target, messageId, next, { parseMode: undefined });
        lastText = next;
      }
    });
    return chain;
  };
  return {
    ensure,
    append(delta: string) {
      if (!enabled || closed || !delta) return;
      // 实时预览只保留前段, 完整思考由 SDK 会话历史保存
      if (text.length <= 3400) text = (text + delta).slice(0, 3401);
      void ensure().catch(() => {});
      if (!timer) timer = setTimeout(() => {
        timer = undefined;
        void flush().catch(() => { console.warn("思考预览更新失败"); });
      }, debounceMs);
    },
    async finish() {
      closed = true;
      if (timer) clearTimeout(timer);
      if (!enabled) return;
      await chain.catch(() => {});
      if (initial) await initial;
      if (text.trim()) await flush();
      else if (messageId !== undefined) await bot.api.deleteMessage(target.chatId, messageId);
    },
  };
}
