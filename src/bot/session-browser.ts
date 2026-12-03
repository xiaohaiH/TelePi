import { randomBytes } from "node:crypto";
import { sessionLabel } from "./session-label.js";
import { WindowOpenError } from "./session-windows.js";
import { InlineKeyboard, type Bot, type Context } from "grammy";
import type { PiSessionContext, PiSessionService } from "../pi-session.js";
import { getTelegramTarget } from "./telegram-transport.js";
import { isMessageNotModifiedError } from "./message-rendering.js";

type Item = Awaited<ReturnType<PiSessionService["listAllSessions"]>>[number];
interface View { nonce: string; target: PiSessionContext; owner: number; created: number; items: Item[]; query: string; project: string; page: number; messageId?: number; prepare?: boolean; selection?: { index: number; refreshed: boolean } }
const size = 8;
const ttl = 10 * 60 * 1000;
const scope = (target: PiSessionContext) => `${target.chatId}:${target.messageThreadId ?? "root"}`;
const compact = (text: string, length: number) => Array.from(text.replace(/[\r\n]/g, " ")).slice(0, length).join("");

/** 会话列表快照含不透明选择索引, 不把路径放进回调, 搜索和翻页本身不调用模型 */
export function createSessionBrowser(deps: {
  bot: Bot<Context>;
  getOrCreateSession(target: PiSessionContext): Promise<PiSessionService>;
  isBusy(target: PiSessionContext): boolean;
  listTarget?(ctx: Context, target: PiSessionContext): Promise<PiSessionContext>;
  isListTarget?(target: PiSessionContext): boolean;
  itemUrl?(ctx: Context, item: Item): string | undefined;
  select(ctx: Context, target: PiSessionContext, item: Item, refreshHistory?: boolean): Promise<void | { url: string }>;
}) {
  const views = new Map<string, View>();
  const latest = new Map<string, string>();
  function prune() {
    for (const [id, view] of views) if (Date.now() - view.created >= ttl) views.delete(id);
    while (views.size >= 20) views.delete(views.keys().next().value!);
    for (const [key, id] of latest) if (!views.has(id)) latest.delete(key);
  }
  function filtered(view: View) {
    const query = view.query.toLocaleLowerCase();
    const project = view.project.toLocaleLowerCase();
    return view.items.filter(item => (!query || [item.name, item.firstMessage, item.cwd, item.id].some(s => s?.toLocaleLowerCase().includes(query))) && (!project || item.cwd.toLocaleLowerCase().includes(project)));
  }
  function render(view: View) {
    const items = filtered(view);
    const pages = Math.max(1, Math.ceil(items.length / size));
    if (!Number.isSafeInteger(view.page) || view.page < 0 || view.page >= pages) throw new Error("页码超出范围");
    const keyboard = new InlineKeyboard();
    for (const item of items.slice(view.page * size, (view.page + 1) * size)) {
      const index = view.items.indexOf(item);
      const project = item.cwd.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) || "未命名项目";
      const label = `📁 ${compact(project, 12)} · ${sessionLabel(item)}`;
      // telepi-browser-history-visible-v1: 点击必须显示真实历史, 不用返回“全部”的链接或空唤醒提示替代记录
      keyboard.text(label, `sb_pick_${view.nonce}_${index}`).row();
    }
    const action = (page: number) => `sb_page_${view.nonce}_${page}`;
    keyboard.text("首页", action(0));
    if (view.page > 0) keyboard.text("◀️", action(view.page - 1));
    keyboard.text(`${view.page + 1}/${pages}`, `sb_help_${view.nonce}_page`);
    if (view.page + 1 < pages) keyboard.text("▶️", action(view.page + 1));
    keyboard.text("末页", action(pages - 1)).row();
    keyboard.text("🔍 搜索", `sb_help_${view.nonce}_search`).text("📁 项目筛选", `sb_help_${view.nonce}_project`).row();
    keyboard.text("🔢 跳页", `sb_help_${view.nonce}_page`).text("清除筛选", `sb_clear_${view.nonce}`).row().text("🔄 刷新列表", "sb_refresh").text("🔧 修复入口", `sb_repair_${view.nonce}`);
    const selection = view.selection;
    if (selection) keyboard.row().text("没看到窗口? 强行打开会话", `sb_force_${view.nonce}_${selection.index}`);
    const text = ["选择 Pi 会话, 按最近修改时间排序", `筛选 ${items.length}/${view.items.length} 个, 第 ${view.page + 1}/${pages} 页`,
      `搜索: ${compact(view.query, 100) || "全部"}`, `项目: ${compact(view.project, 100) || "全部"}`, view.prepare ? "修复模式: 点击会话将显式刷新历史; 只有明确话题已删除时才重建" : "列表模式: 选择会话后从左侧进入对应话题",
      ...(selection ? [`${selection.refreshed ? "已重新显示历史" : "已准备窗口"}: ${sessionLabel(view.items[selection.index])}. 请从话题列表进入`] : []),
      "", "/sessions --search 关键词", "/sessions --project 项目名", "/sessions --page 页码", "/sessions --clear",
      "普通选择复用已有窗口, 不重复发送历史. 看不到窗口时, 强行打开会在目标话题新发一页历史. Telegram 不会自动切换话题",
      "/history 或 /history 页码 会新发记录; 翻页和刷新按钮只更新点击的那条记录",
    ].join("\n");
    return { text, keyboard };
  }
  async function reply(ctx: Context, target: PiSessionContext, text: string) {
    const options = { link_preview_options: { is_disabled: true } } as const;
    try {
      await ctx.api.sendMessage(target.chatId, text, { ...options, ...(target.messageThreadId === undefined ? {} : { message_thread_id: target.messageThreadId }) });
    } catch (error) {
      const failure = error as { error_code?: number; description?: string };
      // 只有失败提示且来源私聊话题明确已删除时才回退, 成功路径不向根聊天发消息
      if (ctx.chat?.type !== "private" || ctx.from?.id !== target.chatId || target.messageThreadId === undefined || failure?.error_code !== 400
          || !/^(?:Bad Request: )?(?:message thread not found|TOPIC_ID_INVALID|TOPIC_DELETED)$/i.test(failure.description ?? "")) throw error;
      await ctx.api.sendMessage(target.chatId, text, options);
    }
  }
  const open = async (ctx: Context, argument = "", next: () => Promise<void> = async () => {}) => {
    // 保留原有 /sessions 路径或 ID 直接切换接口, 新检索使用显式选项以免歧义
    const separate = !!deps.listTarget && ctx.chat?.type === "private";
    if (argument && !argument.startsWith("--") && !separate) { await next(); return; }
    const original = getTelegramTarget(ctx);
    if (!original || !ctx.from) return;
    let target = original;
    // 独立窗口的列表查询只使用根上下文, 不让未绑定来源话题顺便初始化一个 Pi 会话
    const catalogueTarget: PiSessionContext = separate ? { chatId: original.chatId } : original;
    if (!separate && deps.isBusy(target)) { await reply(ctx, target, "当前任务尚未结束, 暂不能选择会话, 请结束后再打开列表"); return; }
    const match = /^(?:--(search|project|page)\s+(.+)|--(clear|repair))$/.exec(argument);
    if (argument.startsWith("--") && !match) { await reply(ctx, target, "用法: /sessions, 或 --search 关键词, --project 项目名, --page 页码, --clear, --repair"); return; }
    try {
      if (separate) target = await deps.listTarget!(ctx, original);
      if (argument && !argument.startsWith("--")) {
        const service = await deps.getOrCreateSession(catalogueTarget);
        const resolved = await service.resolveSessionReference(argument);
        const items = await service.listAllSessions();
        const item = items.find(item => item.id === resolved.id && item.path === resolved.path);
        if (!item) throw new Error("未找到指定会话");
        await deps.select(ctx, target, item); return;
      }
      prune();
      const previous = views.get(latest.get(scope(target)) ?? "");
      let view: View;
      if (match?.[1] === "page") {
        if (!previous || previous.owner !== ctx.from.id || !/^[1-9][0-9]{0,3}$/.test(match[2])) { await reply(ctx, target, "请先 /sessions 打开列表, 再用 /sessions --page 页码 跳转"); return; }
        view = { ...previous, page: Number(match[2]) - 1 };
      } else {
        const service = await deps.getOrCreateSession(catalogueTarget);
        const items = await service.listAllSessions();
        items.sort((a, b) => b.modified.getTime() - a.modified.getTime());
        view = { nonce: randomBytes(8).toString("hex"), target, owner: ctx.from.id, created: Date.now(), items, query: "", project: "", page: 0, prepare: match?.[3] === "repair" };
        if (match?.[1] === "search") { view.query = match[2].slice(0, 200); view.project = previous?.project ?? ""; }
        if (match?.[1] === "project") { view.project = match[2].slice(0, 200); view.query = previous?.query ?? ""; }
      }
      const display = render(view);
      const message = await ctx.api.sendMessage(target.chatId, display.text, { ...(target.messageThreadId === undefined ? {} : { message_thread_id: target.messageThreadId }), reply_markup: display.keyboard, link_preview_options: { is_disabled: true } });
      view.messageId = message.message_id;
      views.set(view.nonce, view); latest.set(scope(target), view.nonce);
    } catch { await reply(ctx, target, "无法读取会话列表或页码超出范围, 未切换会话、未调用模型"); }
  };
  deps.bot.command(["sessions", "resume"], async (ctx, next) => open(ctx, String(ctx.match ?? "").trim(), next));
  // 刷新入口绑定持久化列表话题, 不依赖十分钟快照, 重启后仍可重新查询
  deps.bot.callbackQuery("sb_refresh", async ctx => {
    const target = getTelegramTarget(ctx);
    const messageId = ctx.callbackQuery.message?.message_id;
    const previous = [...views.values()].find(view => target && scope(view.target) === scope(target) && view.messageId === messageId && view.owner === ctx.from.id);
    const separate = ctx.chat?.type === "private" && ctx.from.id === ctx.chat.id && target && deps.isListTarget?.(target);
    if (!target || !messageId || (!separate && !previous)) {
      await ctx.answerCallbackQuery({ text: "刷新按钮不属于当前列表, 请重新 /sessions" }).catch(() => {}); return;
    }
    await ctx.answerCallbackQuery().catch(() => {});
    try {
      const service = await deps.getOrCreateSession(target);
      const items = await service.listAllSessions();
      items.sort((a, b) => b.modified.getTime() - a.modified.getTime());
      const view: View = { nonce: randomBytes(8).toString("hex"), target, owner: ctx.from.id, created: Date.now(), items,
        query: previous?.query ?? "", project: previous?.project ?? "", page: 0, messageId };
      const display = render(view);
      await ctx.api.editMessageText(target.chatId, messageId, display.text, { reply_markup: display.keyboard, link_preview_options: { is_disabled: true } });
      prune();
      if (previous) views.delete(previous.nonce);
      views.set(view.nonce, view); latest.set(scope(target), view.nonce);
    } catch { await reply(ctx, target, "列表刷新失败, 原列表未替换, 请重试或重新 /sessions. 未调用模型"); }
  });
  deps.bot.callbackQuery(/^sb_(pick|force|page|help|clear|repair)_([a-f0-9]{16})(?:_([0-9]+|search|project|page))?$/, async ctx => {
    const target = getTelegramTarget(ctx);
    const view = views.get(ctx.match[2]);
    if (!target || !view || Date.now() - view.created >= ttl || view.owner !== ctx.from.id || scope(target) !== scope(view.target) || view.messageId !== ctx.callbackQuery.message?.message_id) {
      await ctx.answerCallbackQuery({ text: "列表已过期或不属于当前聊天, 请重新 /sessions" }).catch(() => {}); return;
    }
    const action = ctx.match[1];
    if (action === "pick" || action === "force") {
      const index = Number(ctx.match[3]);
      const item = view.items[index];
      if (!item || !filtered(view).includes(item) || (action === "force" && view.selection?.index !== index)) {
        await ctx.answerCallbackQuery({ text: "按钮已失效, 请重新选择会话" }).catch(() => {}); return;
      }
      const refreshed = action === "force" || view.prepare === true;
      await ctx.answerCallbackQuery({ text: refreshed ? "正在重新显示会话历史" : "正在准备会话窗口" }).catch(() => {});
      if (deps.isBusy(target)) { await reply(ctx, target, "当前有任务运行, 未切换会话"); return; }
      let result: void | { url: string };
      try {
        result = await deps.select(ctx, target, item, refreshed);
      } catch (error) {
        const failure = error instanceof WindowOpenError ? error : new WindowOpenError("准备或更新列表入口", error);
        if (!(error instanceof WindowOpenError)) console.error("session-window-entry-failed", JSON.stringify(failure.diagnostic));
        await reply(ctx, target, failure.message + ". 不会自动重复新建会话");
        return;
      }
      // 只有独立窗口返回入口, 列表原位显示补救按钮, 不复制历史或尝试让客户端自动切页
      const current = views.get(view.nonce);
      if (!result || !current || !filtered(current).includes(item)) return;
      const next = { ...current, selection: { index, refreshed } };
      const display = render(next);
      try {
        await ctx.api.editMessageText(target.chatId, view.messageId!, display.text, { reply_markup: display.keyboard, link_preview_options: { is_disabled: true } });
      } catch (error) {
        if (!isMessageNotModifiedError(error)) {
          await reply(ctx, target, "会话窗口已处理, 但列表提示更新失败. 看不到窗口时请用 /sessions --repair"); return;
        }
      }
      if (views.has(view.nonce)) views.set(view.nonce, next);
      return;
    }
    await ctx.answerCallbackQuery().catch(() => {});
    if (action === "help") { await reply(ctx, target, ctx.match[3] === "page" ? "跳页: /sessions --page 页码, 例如 /sessions --page 12" : ctx.match[3] === "project" ? "项目筛选: /sessions --project 项目名" : "搜索: /sessions --search 关键词. 可匹配名称、首条消息、项目或会话 ID"); return; }
    const next = { ...view, page: action === "clear" ? 0 : action === "repair" ? view.page : Number(ctx.match[3]), ...(action === "clear" ? { query: "", project: "" } : {}), ...(action === "repair" ? { prepare: true } : {}) };
    try {
      const display = render(next);
      await ctx.api.editMessageText(target.chatId, view.messageId!, display.text, { reply_markup: display.keyboard, link_preview_options: { is_disabled: true } });
      views.set(next.nonce, next);
    } catch (error) { if (!isMessageNotModifiedError(error)) await reply(ctx, target, "页码超出范围或列表更新未确认, 请重新 /sessions"); }
  });
  return { open };
}
