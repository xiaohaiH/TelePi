import { randomBytes } from "node:crypto";
import { activeSessionLabel } from "./session-label.js";
import { existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { InlineKeyboard, type Bot, type Context } from "grammy";
import { getConfigEnvPathInfo } from "../config.js";
import type { PiSessionContext, PiSessionService } from "../pi-session.js";
import { buildRoleHistoryPages as buildHistoryPages } from "./role-history.js";
import { escapeHTML } from "../format.js";
import { historySessionKey } from "./session-history.js";
import { getTelegramTarget } from "./telegram-transport.js";
import { isMessageNotModifiedError } from "./message-rendering.js";

interface Binding { chatId: number; threadId: number; identity: string; sourceThreadId?: number; previewMessageId?: number }
interface Snapshot {
  nonce: string; binding: Binding; createdAt: number; leaf: string | null; label: string;
  pages: string[]; shownMessages: number; truncated: boolean; messageId?: number; showThinking: boolean;
}
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const identityPattern = /^[a-f0-9]{16}$/;
function topicTitle(info: { workspace: string }, label: string) {
  const short = (value: string, count: number) => Array.from(value.replace(/[\r\n]/g, " ")).slice(0, count).join("");
  const project = path.basename(info.workspace.replace(/\\/g, "/")) || "项目";
  return `🗂 ${short(project, 16)} · ${short(label, 30)}`;
}

// telepi-windows-native-conversation-v3: 历史窗口复用源 SDK 会话和队列, 回复仍发送到当前窗口
/** 原生交互会话窗口. 不读取客户端路径, 绑定失效时拒绝回复, 不另建模型会话 */
export function createPrivateHistoryTopics(deps: {
  bot: Bot<Context>; enabled: boolean; stateDir?: string;
  showThinking?: (target: PiSessionContext) => boolean;
  getExistingSession(target: PiSessionContext): PiSessionService | undefined;
}) {
  let ready: Promise<{ username: string }> | undefined;
  let stateFile = "";
  let bindings: Binding[] = [];
  let loadedBotId: number | undefined;
  let closed = false;
  const snapshots = new Map<string, Snapshot>();
  const opening = new Set<number>();
  const ttl = 10 * 60 * 1000;
  const stateDir = deps.stateDir ?? path.dirname(getConfigEnvPathInfo().resolvedPath ?? getConfigEnvPathInfo().defaultPath);

  function loadBindings(botId: number) {
    if (!positive(botId)) throw new Error("机器人身份不可用");
    if (loadedBotId === botId) return;
    const file = path.join(stateDir, `private-history-topics-${botId}.json`);
    let nextBindings: Binding[] = [];
    if (existsSync(file)) {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) throw new Error("话题映射文件不可用");
      const saved = JSON.parse(readFileSync(file, "utf8"));
      if (saved.version !== 1 || saved.botId !== botId || !Array.isArray(saved.bindings) || saved.bindings.length > 500) throw new Error("话题映射格式变化");
      const seen = new Set<string>();
      for (const item of saved.bindings) {
        if (!positive(item.chatId) || !positive(item.threadId) || typeof item.identity !== "string" || !identityPattern.test(item.identity)
            || (item.sourceThreadId !== undefined && (!positive(item.sourceThreadId) || item.sourceThreadId === item.threadId))
            || (item.previewMessageId !== undefined && !positive(item.previewMessageId))) throw new Error("话题映射内容变化");
        const key = `${item.chatId}:${item.threadId}`;
        if (seen.has(key)) throw new Error("话题映射重复");
        seen.add(key);
      }
      nextBindings = saved.bindings.map((b: Binding) => ({ chatId: b.chatId, threadId: b.threadId, identity: b.identity,
        ...(b.sourceThreadId === undefined ? {} : { sourceThreadId: b.sourceThreadId }),
        ...(b.previewMessageId === undefined ? {} : { previewMessageId: b.previewMessageId }) }));
      if (nextBindings.some(b => b.sourceThreadId !== undefined && nextBindings.some(other => other.chatId === b.chatId && other.threadId === b.sourceThreadId))) throw new Error("窗口来源不能是另一个历史窗口");
    }
    stateFile = file;
    bindings = nextBindings;
    loadedBotId = botId;
  }

  async function initialize() {
    if (!ready) ready = (async () => {
      const me = await deps.bot.api.getMe();
      if (!(me as typeof me & { has_topics_enabled?: boolean }).has_topics_enabled || !positive(me.id) || !me.username || !/^[A-Za-z0-9_]+$/.test(me.username)) throw new Error("话题模式未开启");
      loadBindings(me.id);
      return { username: me.username };
    })().catch(error => { ready = undefined; throw error; });
    return ready;
  }
  function save() {
    if (existsSync(stateFile) && lstatSync(stateFile).isSymbolicLink()) throw new Error("拒绝覆盖映射链接");
    const temp = `${stateFile}.${randomBytes(8).toString("hex")}.tmp`;
    const botId = Number(/private-history-topics-([0-9]+)\.json$/.exec(stateFile)![1]);
    try {
      writeFileSync(temp, JSON.stringify({ version: 1, botId, bindings }), { encoding: "utf8", mode: 0o600, flag: "wx" });
      renameSync(temp, stateFile);
    } finally { if (existsSync(temp)) unlinkSync(temp); }
  }
  function current(binding: Pick<Binding, "chatId" | "identity" | "sourceThreadId">) {
    const service = deps.getExistingSession({ chatId: binding.chatId,
      ...(binding.sourceThreadId === undefined ? {} : { messageThreadId: binding.sourceThreadId }) });
    if (!service?.hasActiveSession()) return undefined;
    const info = service.getInfo();
    if (historySessionKey(info) !== binding.identity) return undefined;
    return { info, manager: service.getSession().sessionManager, service };
  }
  function prune() {
    for (const [key, value] of snapshots) if (Date.now() - value.createdAt >= ttl) snapshots.delete(key);
    while (snapshots.size >= 20) snapshots.delete(snapshots.keys().next().value!);
  }
  function display(snapshot: Snapshot, page: number) {
    const keyboard = new InlineKeyboard();
    const action = (index: number) => `th_page_${snapshot.nonce}_${index}`;
    if (page > 0) keyboard.text("◀️ 上一页", action(page - 1));
    keyboard.text(`${page + 1}/${snapshot.pages.length}`, action(page));
    if (page + 1 < snapshot.pages.length) keyboard.text("下一页 ▶️", action(page + 1));
    keyboard.row().text("首页", action(0)).text("末页", action(snapshot.pages.length - 1));
    keyboard.row().text("刷新记录", "th_refresh").text("🔢 跳页", `th_jump_${snapshot.nonce}`);
    return { keyboard, text: [
      `聊天记录 (${page + 1}/${snapshot.pages.length})`, `会话: ${escapeHTML(snapshot.label)}`,
      `当前分支快照, ${snapshot.shownMessages} 条用户/助手记录. 时间为 UTC`,
      snapshot.truncated ? "仅最近 1000 条、300000 个文字单位, 更早记录已省略" : `不含系统提示和工具结果, ${snapshot.showThinking ? "包含模型思考" : "不显示思考"}, 图片仅显示省略标记`,
      "", snapshot.pages[page], "", "可在此直接回复, 继续绑定的同一个 Pi 会话. 输入 /history 页码 跳页. 翻页快照 10 分钟有效, 回复进入当前分支. 源会话未恢复或已切换时拒绝提交, 请回原任务话题重选",
    ].join("\n") };
  }
  async function sendSnapshot(binding: Binding, argument = "") {
    const active = current(binding);
    if (!active) throw new Error("原会话未恢复或已切换");
    const showThinking = deps.showThinking?.({ chatId: binding.chatId, messageThreadId: binding.threadId }) ?? false;
    const history = buildHistoryPages(active.manager.getBranch(), showThinking);
    const page = argument ? Number(argument) - 1 : history.pages.length - 1;
    if (page < 0 || page >= history.pages.length) throw new Error("页码超出范围");
    prune();
    const snapshot: Snapshot = { ...history, showThinking, binding, nonce: randomBytes(8).toString("hex"), createdAt: Date.now(), leaf: active.manager.getLeafId(), label: activeSessionLabel(active.service) };
    const view = display(snapshot, page);
    if (binding.previewMessageId) {
      try { await deps.bot.api.editMessageText(binding.chatId, binding.previewMessageId, view.text, { parse_mode: "HTML", reply_markup: view.keyboard, link_preview_options: { is_disabled: true } }); }
      catch (error) {
        const failure = error as { error_code?: number; description?: string };
        if (isMessageNotModifiedError(error)) { /* 原预览仍有效 */ }
        else if (failure.error_code === 400 && failure.description?.includes("message to edit not found")) binding.previewMessageId = undefined;
        else throw error;
      }
    }
    if (!binding.previewMessageId) {
      const message = await deps.bot.api.sendMessage(binding.chatId, view.text, { parse_mode: "HTML", message_thread_id: binding.threadId, reply_markup: view.keyboard, link_preview_options: { is_disabled: true } });
      binding.previewMessageId = message.message_id;
      save();
    }
    snapshot.messageId = binding.previewMessageId;
    prune();
    snapshots.set(snapshot.nonce, snapshot);
  }
  async function rootReply(ctx: Context, text: string, keyboard?: InlineKeyboard) {
    const target = getTelegramTarget(ctx);
    await ctx.api.sendMessage(ctx.chat!.id, text, {
      ...(target?.messageThreadId === undefined ? {} : { message_thread_id: target.messageThreadId }),
      reply_markup: keyboard, link_preview_options: { is_disabled: true },
    });
  }
  async function open(ctx: Context, expected?: string, argument = "") {
    const chatId = ctx.chat!.id;
    if (closed || !positive(chatId) || ctx.from?.id !== chatId) return;
    if (argument && !/^[1-9][0-9]{0,3}$/.test(argument)) { await rootReply(ctx, "用法: /history 或 /history 页码"); return; }
    if (opening.has(chatId) || opening.size >= 3) { await rootReply(ctx, "正在准备独立历史页, 请勿重复点击"); return; }
    opening.add(chatId);
    try {
      const sourceTarget = getTelegramTarget(ctx)!;
      const service = deps.getExistingSession(sourceTarget);
      if (!service?.hasActiveSession()) { await rootReply(ctx, "请先在当前任务话题发送任务或通过 /sessions 选择会话, 然后查看历史"); return; }
      const selectedInfo = service.getInfo();
      const identity = historySessionKey(selectedInfo);
      if (expected && expected !== identity) { await rootReply(ctx, "该按钮对应的会话已变化, 请重新 /session"); return; }
      const { username } = await initialize();
      let binding = bindings.find(b => b.chatId === chatId && b.identity === identity);
      if (binding && binding.sourceThreadId !== sourceTarget.messageThreadId) {
        if (current(binding)) {
          await rootReply(ctx, "该会话已有窗口, 不另开 SDK 会话或新话题. 请进入现有窗口继续回复, 当前任务话题保持原会话", new InlineKeyboard().url("打开已有会话窗口", `https://t.me/${username}/${binding.threadId}`));
          return;
        }
        binding.sourceThreadId = sourceTarget.messageThreadId;
        save();
      }
      if (!binding) {
        if (bindings.length >= 500) throw new Error("话题映射已满");
        const topic = await deps.bot.api.createForumTopic(chatId, topicTitle(selectedInfo, activeSessionLabel(service)));
        if (!positive(topic.message_thread_id) || topic.message_thread_id === sourceTarget.messageThreadId) throw new Error("话题创建结果无效");
        if (bindings.length >= 500) throw new Error("话题映射已满");
        binding = { chatId, identity, threadId: topic.message_thread_id,
          ...(sourceTarget.messageThreadId === undefined ? {} : { sourceThreadId: sourceTarget.messageThreadId }) };
        bindings.push(binding);
        try { save(); } catch (error) { bindings.pop(); throw error; }
      }
      await deps.bot.api.editForumTopic(chatId, binding.threadId, { name: topicTitle(selectedInfo, activeSessionLabel(service)) }).catch(() => {});
      await sendSnapshot(binding, argument);
      const url = `https://t.me/${username}/${binding.threadId}`;
      const keyboard = new InlineKeyboard().url("打开会话窗口", url);
      // 首次需要准备后再点链接, 不伪称普通回调按钮可以直接弹出评论页
      await rootReply(ctx, `会话: ${activeSessionLabel(service)}\n聊天记录窗口已准备好, 点击进入继续回复`, keyboard);
      if (ctx.callbackQuery?.message) {
        const rows = ctx.callbackQuery.message.reply_markup?.inline_keyboard;
        if (rows) await ctx.api.editMessageReplyMarkup(chatId, ctx.callbackQuery.message.message_id, {
          reply_markup: { inline_keyboard: rows.map(row => row.map(button => "callback_data" in button && button.callback_data === `hist_open_${identity}` ? { text: button.text, url } : button)) },
        }).catch(() => {});
      }
    } catch {
      await rootReply(ctx, "无法确认独立历史页已准备好, 未调用模型. 可能是话题未开启、会话已变化、页码超限、映射不可用或网络失败. 请检查配置/日志, 不要连续重试创建");
    } finally { opening.delete(chatId); }
  }

  // 私聊会话模式下普通任务也携带 threadId, 只能依据历史映射判断只读, 不能只看字段是否存在
  // 必须注册在授权之后、模型/附件/命令处理之前, 分流不额外调用 Telegram 或模型
  deps.bot.use(async (ctx, next) => {
      const target = getTelegramTarget(ctx);
      if (ctx.chat?.type !== "private" || target?.messageThreadId === undefined) { await next(); return; }
      if (closed || ctx.from?.id !== ctx.chat.id) return;
      const callback = ctx.callbackQuery?.data;
      try { loadBindings(ctx.me.id); }
      catch {
        const text = "历史话题映射不可用, 当前话题暂未提交模型. 请检查本机映射文件, 不会自动覆盖或重建";
        if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text }).catch(() => {});
        else await rootReply(ctx, text);
        return;
      }
      const historyBinding = bindings.find(b => b.chatId === ctx.chat!.id && b.threadId === target.messageThreadId);
      if (!historyBinding) {
        // 历史按钮携带专用前缀, 即使来自错误话题也不转成普通命令或模型任务
        if (callback?.startsWith("th_")) {
          await ctx.answerCallbackQuery({ text: "历史按钮不属于当前话题, 请返回原会话重新打开" }).catch(() => {});
          return;
        }
        await next();
        return;
      }
      if (!deps.enabled) {
        if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: "私聊话题保持只读, 独立预览未启用, 请返回主聊天" }).catch(() => {});
        else if (ctx.message?.text || ctx.message?.document || ctx.message?.photo || ctx.message?.voice || ctx.message?.audio) await ctx.api.sendMessage(ctx.chat.id, "私聊话题保持只读, 独立预览未启用. 请返回主聊天发送任务", { message_thread_id: target.messageThreadId });
        return;
      }
      if (callback?.startsWith("th_jump_")) {
        await ctx.answerCallbackQuery({ text: "在此发送 /history 页码, 例如 /history 12" }).catch(() => {});
        await rootReply(ctx, "跳页: 发送 /history 页码, 例如 /history 12. 此命令只查看历史, 不调用模型");
        return;
      }
      if (callback?.startsWith("th_page_")) {
        const match = /^th_page_([a-f0-9]{16})_([0-9]{1,4})$/.exec(callback);
        const snapshot = match && snapshots.get(match[1]);
        const active = snapshot && current(snapshot.binding);
        const page = match ? Number(match[2]) : -1;
        if (!snapshot || Date.now() - snapshot.createdAt >= ttl || snapshot.binding.chatId !== ctx.chat.id || snapshot.binding.threadId !== target.messageThreadId || snapshot.messageId !== ctx.callbackQuery?.message?.message_id || !active || snapshot.showThinking !== (deps.showThinking?.(target) ?? false) || page < 0 || page >= snapshot.pages.length || (active.manager.getLeafId() !== snapshot.leaf && (!snapshot.leaf || !active.manager.getBranch().some(entry => entry.id === snapshot.leaf)))) {
          await ctx.answerCallbackQuery({ text: "历史按钮已过期或会话已变化, 请回主聊天重选后打开" }).catch(() => {}); return;
        }
        await ctx.answerCallbackQuery().catch(() => {});
        const view = display(snapshot, page);
        try { await ctx.api.editMessageText(ctx.chat.id, snapshot.messageId!, view.text, { parse_mode: "HTML", reply_markup: view.keyboard, link_preview_options: { is_disabled: true } }); }
        catch (error) { if (!isMessageNotModifiedError(error)) await rootReply(ctx, "翻页未确认成功, 请回主聊天重新打开"); }
        return;
      }
      if (callback === "th_refresh" || callback?.startsWith("hist_open_") || /^\/history(?:@[A-Za-z0-9_]+)?(?:\s|$)/.test(ctx.message?.text ?? "")) {
        if (callback) await ctx.answerCallbackQuery({ text: "刷新聊天记录" }).catch(() => {});
        try {
          await initialize();
          const binding = bindings.find(b => b.chatId === ctx.chat!.id && b.threadId === target.messageThreadId);
          if (!binding) throw new Error("话题尚未绑定");
          const argument = callback ? "" : (ctx.message?.text ?? "").replace(/^\/history(?:@[A-Za-z0-9_]+)?/, "").trim();
          if (argument && !/^[1-9][0-9]{0,3}$/.test(argument)) throw new Error("页码无效");
          await sendSnapshot(binding, argument);
        } catch { await ctx.api.sendMessage(ctx.chat.id, "原会话未恢复、已切换或话题未绑定, 请回主聊天 /session 或 /sessions 后重新打开", { message_thread_id: target.messageThreadId }); }
        return;
      }
      if (!current(historyBinding)) {
        await rootReply(ctx, "绑定的原会话未恢复或已切换, 本条未提交. 请回原任务话题 /sessions 重选后再打开窗口");
        return;
      }
      if (/^\/(?:new|sessions|resume|switch|handback|tree|fork|clone|import|workspace)(?:@[A-Za-z0-9_]+)?(?:\s|$)/.test(ctx.message?.text ?? "") || /^(?:switch_|workspace_|tree_|fork_|new_|handback_)/.test(callback ?? "")) {
        await rootReply(ctx, "窗口绑定固定会话, 新建/切换/分支操作请回原任务话题执行. 本条未调用模型");
        return;
      }
      await next();
    });
  if (deps.enabled) {
    deps.bot.command("history", async (ctx, next) => {
      if (ctx.chat?.type !== "private") { await next(); return; }
      await open(ctx, undefined, String(ctx.match ?? "").trim());
    });
    deps.bot.callbackQuery(/^hist_open_([a-f0-9]{16})$/, async (ctx, next) => {
      if (ctx.chat?.type !== "private") { await next(); return; }
      await ctx.answerCallbackQuery({ text: "准备会话窗口" }).catch(() => {});
      await open(ctx, ctx.match[1]);
    });
  }
  return {
    async show(ctx: Context) {
      if (deps.enabled && ctx.chat?.type === "private") await open(ctx);
    },
    hasBinding(target: PiSessionContext, botId: number) {
      loadBindings(botId);
      return bindings.some(binding => binding.chatId === target.chatId && binding.threadId === target.messageThreadId);
    },
    resolveTarget(target: PiSessionContext): PiSessionContext | undefined {
      const binding = bindings.find(b => b.chatId === target.chatId && b.threadId === target.messageThreadId);
      if (!binding) return target;
      if (!deps.enabled || !current(binding)) return undefined;
      return { chatId: binding.chatId, ...(binding.sourceThreadId === undefined ? {} : { messageThreadId: binding.sourceThreadId }) };
    },
    async openBoundSession(ctx: Context, info: { sessionId: string; sessionFile?: string }): Promise<boolean> {
      if (!deps.enabled || ctx.chat?.type !== "private" || ctx.from?.id !== ctx.chat.id) return false;
      loadBindings(ctx.me.id);
      const binding = bindings.find(b => b.chatId === ctx.chat!.id && b.identity === historySessionKey(info));
      const active = binding && current(binding);
      if (!binding || !active) return false;
      const { username } = await initialize();
      await deps.bot.api.editForumTopic(binding.chatId, binding.threadId, { name: topicTitle(active.info, activeSessionLabel(active.service)) }).catch(() => {});
      await sendSnapshot(binding);
      const history = buildHistoryPages(active.manager.getBranch(), deps.showThinking?.({ chatId: binding.chatId }) ?? false);
      const target = getTelegramTarget(ctx)!;
      await ctx.api.sendMessage(binding.chatId, `会话: ${escapeHTML(activeSessionLabel(active.service))}\n\n${history.pages.at(-1)}`, {
        parse_mode: "HTML", ...(target.messageThreadId === undefined ? {} : { message_thread_id: target.messageThreadId }),
        link_preview_options: { is_disabled: true },
        reply_markup: new InlineKeyboard().url("打开已有会话窗口", `https://t.me/${username}/${binding.threadId}`),
      });
      return true;
    },
    close() { closed = true; snapshots.clear(); }
  };
}
