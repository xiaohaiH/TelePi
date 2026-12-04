import { createHash, randomBytes } from "node:crypto";
import { activeSessionLabel } from "./session-label.js";
import { InlineKeyboard, type Bot, type Context } from "grammy";
import type { PiSessionContext, PiSessionInfo, PiSessionService } from "../pi-session.js";
import { buildHistoryPages } from "./history-renderer.js";
import { getTelegramTarget, safeReply } from "./telegram-transport.js";
import { isMessageNotModifiedError } from "./message-rendering.js";

type Identity = Pick<PiSessionInfo, "sessionId" | "sessionFile">;
export function historySessionKey(info: Identity): string {
  return createHash("sha256").update(JSON.stringify([info.sessionId, info.sessionFile ?? ""])).digest("hex").slice(0, 16);
}
export function createHistoryKeyboard(info: Identity): InlineKeyboard {
  return new InlineKeyboard().text("查看聊天记录", `hist_open_${historySessionKey(info)}`);
}
interface HistorySnapshot {
  nonce: string; scope: string; identity: string; leaf: string | null; createdAt: number;
  pages: string[]; shownMessages: number; truncated: boolean; label: string; messageId?: number; showThinking: boolean;
}
function shortLabel(value: string): string {
  let label = "";
  for (const character of value.replace(/[\r\n]/g, " ")) {
    if (label.length + character.length > 100) return label + "…";
    label += character;
  }
  return label;
}

/** 当前会话的只读历史预览, 不打开用户指定路径、不调用模型、不恢复历史命令 */
export function createSessionHistory(deps: {
  bot: Bot<Context>;
  getExistingSession(target: PiSessionContext): PiSessionService | undefined;
  getContextKey(target: PiSessionContext): string;
  showThinking?: (target: PiSessionContext) => boolean;
}) {
  const snapshots = new Map<string, HistorySnapshot>();
  const ttl = 10 * 60 * 1000;
  let closed = false;
  function prune() {
    for (const [key, value] of snapshots) if (Date.now() - value.createdAt >= ttl) snapshots.delete(key);
  }
  function current(target: PiSessionContext) {
    const service = deps.getExistingSession(target);
    if (!service?.hasActiveSession()) return undefined;
    const info = service.getInfo();
    const manager = service.getSession().sessionManager;
    return { info, manager, identity: historySessionKey(info), leaf: manager.getLeafId() };
  }
  function display(snapshot: HistorySnapshot, page: number) {
    const keyboard = new InlineKeyboard();
    const action = (index: number) => `hist_page_${snapshot.nonce}_${index}`;
    if (page > 0) keyboard.text("◀️ 上一页", action(page - 1));
    keyboard.text(`${page + 1}/${snapshot.pages.length}`, action(page));
    if (page + 1 < snapshot.pages.length) keyboard.text("下一页 ▶️", action(page + 1));
    keyboard.row().text("首页", action(0)).text("末页", action(snapshot.pages.length - 1));
    const text = [
      `聊天记录 (${page + 1}/${snapshot.pages.length})`, `会话: ${snapshot.label}`,
      `当前分支快照, ${snapshot.shownMessages} 条用户/助手记录. 时间为 UTC`,
      snapshot.truncated ? "仅展示最近记录: 最多 1000 条、300000 个文字单位, 更早部分已省略" : `不显示系统提示和工具结果, ${snapshot.showThinking ? "包含模型思考" : "不显示思考"}, 图片仅显示省略标记`,
      "", snapshot.pages[page], "", "只读快照, 不执行历史命令. 末页不自动刷新, 刷新用 /history. 切换会话/分支或 10 分钟后需重开",
    ].join("\n");
    return { text, keyboard };
  }
  async function show(ctx: Context, target: PiSessionContext, argument = "", expectedIdentity?: string): Promise<void> {
    if (closed) return;
    if (argument && !/^[1-9][0-9]{0,3}$/.test(argument)) {
      await safeReply(ctx, "用法: /history 查看最新记录, 或 /history 页码. 请先通过 /sessions 选择会话");
      return;
    }
    try {
      const active = current(target);
      if (!active) { await safeReply(ctx, "当前没有选中的会话, 请先使用 /sessions 选择会话"); return; }
      if (expectedIdentity && active.identity !== expectedIdentity) {
        await safeReply(ctx, "该按钮对应的会话已不是当前会话, 请重新 /session 或 /history"); return;
      }
      const showThinking = deps.showThinking?.(target) ?? false;
      const history = buildHistoryPages(active.manager.getBranch(), showThinking);
      const page = argument ? Number(argument) - 1 : history.pages.length - 1;
      if (page >= history.pages.length) {
        await safeReply(ctx, `页码超出范围, 当前共有 ${history.pages.length} 页. 可发送 /history 查看最新页`); return;
      }
      prune();
      while (snapshots.size >= 20) snapshots.delete(snapshots.keys().next().value!);
      let nonce: string;
      do { nonce = randomBytes(8).toString("hex"); } while (snapshots.has(nonce));
      const snapshot: HistorySnapshot = {
        ...history, showThinking, nonce, scope: deps.getContextKey(target), identity: active.identity, leaf: active.leaf,
        createdAt: Date.now(), label: shortLabel(activeSessionLabel(deps.getExistingSession(target)!)),
      };
      snapshots.set(nonce, snapshot);
      const view = display(snapshot, page);
      try {
        const message = await ctx.api.sendMessage(target.chatId, view.text, {
          reply_markup: view.keyboard, link_preview_options: { is_disabled: true },
          ...(target.messageThreadId === undefined ? {} : { message_thread_id: target.messageThreadId }),
        });
        snapshot.messageId = message.message_id;
      } catch {
        snapshots.delete(nonce);
        throw new Error("历史预览未确认送达");
      }
    } catch {
      await safeReply(ctx, "无法读取或发送当前会话历史, 请稍后重试. 未修改会话、未调用模型");
    }
  }
  deps.bot.command("history", async ctx => {
    const target = getTelegramTarget(ctx);
    if (target) await show(ctx, target, String(ctx.match ?? "").trim());
  });
  deps.bot.callbackQuery(/^hist_open_([a-f0-9]{16})$/, async ctx => {
    const target = getTelegramTarget(ctx);
    if (!target) return;
    await ctx.answerCallbackQuery({ text: "读取只读聊天记录" }).catch(() => {});
    await show(ctx, target, "", ctx.match[1]);
  });
  deps.bot.callbackQuery(/^hist_page_([a-f0-9]{16})_([0-9]{1,4})$/, async ctx => {
    const target = getTelegramTarget(ctx);
    if (!target || closed) return;
    prune();
    const snapshot = snapshots.get(ctx.match[1]);
    const page = Number(ctx.match[2]);
    const messageId = snapshot?.messageId;
    try {
      const active = current(target);
      if (!snapshot || !messageId || snapshot.scope !== deps.getContextKey(target) || messageId !== ctx.callbackQuery.message?.message_id ||
          !active || active.identity !== snapshot.identity || snapshot.showThinking !== (deps.showThinking?.(target) ?? false) || page >= snapshot.pages.length) {
        await ctx.answerCallbackQuery({ text: "历史按钮已过期或会话已变化, 请重新 /history" }).catch(() => {}); return;
      }
      // 同一分支后续追加消息不使旧快照失效, 但切到不包含原叶节点的分支时拒绝读取
      if (active.leaf !== snapshot.leaf && (!snapshot.leaf || !active.manager.getBranch().some(entry => entry.id === snapshot.leaf))) {
        await ctx.answerCallbackQuery({ text: "分支已切换, 请重新 /history" }).catch(() => {}); return;
      }
      const view = display(snapshot, page);
      await ctx.answerCallbackQuery().catch(() => {});
      try {
        await deps.bot.api.editMessageText(target.chatId, messageId, view.text, {
          reply_markup: view.keyboard, link_preview_options: { is_disabled: true },
        });
      } catch (error) {
        if (!isMessageNotModifiedError(error)) throw error;
      }
    } catch {
      await ctx.answerCallbackQuery({ text: "无法读取历史, 请重新 /history" }).catch(() => {});
    }
  });
  return { show, close() { closed = true; snapshots.clear(); } };
}
