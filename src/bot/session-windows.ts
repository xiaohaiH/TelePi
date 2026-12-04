import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { InlineKeyboard, type Bot, type Context } from "grammy";
import { getConfigEnvPathInfo } from "../config.js";
import { escapeHTML } from "../format.js";
import type { PiSessionContext, PiSessionService } from "../pi-session.js";
import { activeSessionLabel, sessionLabel } from "./session-label.js";
import { historySessionKey } from "./session-history.js";
import { buildRoleHistoryPages } from "./role-history.js";
import { getTelegramTarget } from "./telegram-transport.js";
import { isMessageNotModifiedError } from "./message-rendering.js";
import { isNotificationSessionKey, sessionNotificationKey } from "./task-notification-settings.js";

type Item = Awaited<ReturnType<PiSessionService["listAllSessions"]>>[number];
interface Window { chatId: number; threadId: number; identity: string; previewMessageId?: number }
interface Browser { chatId: number; threadId: number }
interface Snapshot { showThinking: boolean; window: Window; pages: string[]; label: string; created: number; leaf: string | null; messageId?: number }
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const targetOf = (window: Browser): PiSessionContext => ({ chatId: window.chatId, messageThreadId: window.threadId });

/** 只向终端和用户提供固定错误类别, 不透传文件路径、凭据或历史原文 */
export class WindowOpenError extends Error {
  readonly diagnostic: { trace: string; stage: string; reason: string; apiCode?: number };
  constructor(stage: string, failure: unknown) {
    const error = failure as { error_code?: number; code?: string; description?: string; message?: string } | null;
    const message = typeof error?.message === "string" ? error.message : "";
    const description = typeof error?.description === "string" ? error.description : "";
    const apiCode = Number.isSafeInteger(error?.error_code) ? error!.error_code : undefined;
    let reason = "该步骤失败, 本条未提交模型";
    if (/有任务运行|正在初始化|正在准备窗口/.test(message)) reason = "原会话仍在运行或初始化, 未迁移句柄, 请结束后再选";
    else if (/绑定其他会话|身份变化|会话已经变化|其他聊天使用/.test(message)) reason = "会话身份或占用不一致, 未覆盖现有绑定";
    else if (/原会话不存在|身份有歧义/.test(message)) reason = "当前目录找不到唯一对应的会话文件";
    else if (/话题消息归属未确认/.test(message)) reason = "Telegram 返回的消息归属不一致, 未标记窗口已就绪";
    else if (/页码超出范围|用法: \/history/.test(message)) reason = "历史页码无效或超出范围, 请用 /history 刷新";
    else if (error?.code === "ENOENT") reason = "会话文件不存在";
    else if (error?.code === "EACCES" || error?.code === "EPERM") reason = "没有读取或保存会话的权限";
    else if (apiCode === 429) reason = "Telegram 请求限流, 请稍后再试";
    else if (apiCode === 403) reason = "Telegram 拒绝当前权限";
    else if (apiCode === 400 && /TOPIC_ID_INVALID|TOPIC_DELETED|message thread not found/i.test(description)) reason = "Telegram 话题已失效";
    else if (apiCode === 400 && /entities|parse|too long/i.test(description)) reason = "Telegram 拒绝历史消息格式或长度";
    else if (apiCode === 400 && /message.*not found|MESSAGE_ID_INVALID/i.test(description)) reason = "历史预览消息已失效";
    else if (apiCode) reason = `Telegram 拒绝操作 (${apiCode})`;
    else if (/timeout|network|fetch|socket/i.test(message)) reason = "网络结果未确认, 不自动重建或重试";
    const trace = randomBytes(4).toString("hex");
    super(`打开会话失败: ${stage}. ${reason}. 诊断码 ${trace}`);
    this.diagnostic = { trace, stage, reason, apiCode };
  }
}

/** 只在 Telegram 明确确认话题不存在时重建, 网络超时和权限错误不能作为删除依据 */
function missingTopic(error: unknown) {
  const failure = error as { error_code?: number; description?: string } | null;
  return failure?.error_code === 400 && /^(?:Bad Request: )?(?:message thread not found|TOPIC_ID_INVALID|TOPIC_DELETED)$/i.test(failure.description ?? "");
}

/** 列表窗口只负责选择, 每个聊天窗口独占会话, 切换列表不改变其他窗口的回复目标 */
export function createSessionWindows(deps: {
  bot: Bot<Context>; enabled: boolean; stateDir?: string;
  showThinking?: (target: PiSessionContext) => boolean;
  getExistingSession(target: PiSessionContext): PiSessionService | undefined;
  getOrCreateSession(target: PiSessionContext): Promise<PiSessionService>;
  activate(target: PiSessionContext, item: Item): Promise<PiSessionService>;
  isBusy(target: PiSessionContext): boolean;
}) {
  const stateDir = deps.stateDir ?? path.dirname(getConfigEnvPathInfo().resolvedPath ?? getConfigEnvPathInfo().defaultPath);
  let stateFile = "";
  let loadedId: number | undefined;
  let browsers: Browser[] = [];
  let windows: Window[] = [];
  let closed = false;
  const opening = new Set<number>();
  const restoring = new Map<string, Promise<PiSessionService>>();
  const snapshots = new Map<string, Snapshot>();
  const ttl = 10 * 60 * 1000;
  const lastActivity = new WeakMap<Window, number>();

  // telepi-window-history-visible-v1: 首次显示真实历史, 已有窗口不再自动重发
  async function showSelection(window: Window, refreshHistory = false) {
    if (refreshHistory) { await show(window); return; }
    // telepi-notification-window-reuse-v1: 打开与刷新分离, /history 和显式刷新仍可重发
    if (window.previewMessageId !== undefined) return;
    const previous = lastActivity.get(window);
    if (previous !== undefined && Date.now() - previous < 2000) return;
    await show(window);
  }
  function confirmDelivery(window: Window, message: { chat: { id: number }; message_thread_id?: number; is_topic_message?: boolean }) {
    if (message.chat.id !== window.chatId || message.message_thread_id !== window.threadId || message.is_topic_message !== true) {
      throw new Error("话题消息归属未确认");
    }
  }

  function load(botId: number) {
    if (loadedId === botId) return;
    if (!positive(botId)) throw new Error("机器人身份不可用");
    const file = path.join(stateDir, `session-windows-${botId}.json`);
    let nextBrowsers: Browser[] = [];
    let nextWindows: Window[] = [];
    if (existsSync(file)) {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) throw new Error("会话窗口映射不可用");
      const data = JSON.parse(readFileSync(file, "utf8"));
      if (data.version !== 1 || data.botId !== botId || !Array.isArray(data.browsers) || !Array.isArray(data.windows)
          || data.browsers.length > 500 || data.windows.length > 500) throw new Error("会话窗口映射格式变化");
      const threads = new Set<string>();
      const chats = new Set<number>();
      const identities = new Set<string>();
      for (const item of [...data.browsers, ...data.windows]) {
        const key = `${item.chatId}:${item.threadId}`;
        if (!positive(item.chatId) || !positive(item.threadId) || threads.has(key)) throw new Error("会话窗口映射内容变化");
        threads.add(key);
      }
      nextBrowsers = data.browsers.map((item: Browser) => {
        if (chats.has(item.chatId)) throw new Error("会话列表窗口重复");
        chats.add(item.chatId);
        return { chatId: item.chatId, threadId: item.threadId };
      });
      nextWindows = data.windows.map((item: Window) => {
        const key = `${item.chatId}:${item.identity}`;
        if (typeof item.identity !== "string" || !/^[a-f0-9]{16}$/.test(item.identity) || identities.has(key)
            || (item.previewMessageId !== undefined && !positive(item.previewMessageId))) throw new Error("聊天窗口绑定变化");
        identities.add(key);
        return { chatId: item.chatId, threadId: item.threadId, identity: item.identity,
          ...(item.previewMessageId === undefined ? {} : { previewMessageId: item.previewMessageId }) };
      });
    }
    browsers = nextBrowsers; windows = nextWindows; stateFile = file; loadedId = botId;
  }
  function save() {
    if (existsSync(stateFile) && lstatSync(stateFile).isSymbolicLink()) throw new Error("拒绝覆盖窗口映射链接");
    const temp = `${stateFile}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ version: 1, botId: loadedId, browsers, windows }), { encoding: "utf8", mode: 0o600, flag: "wx" });
      renameSync(temp, stateFile);
    } finally { if (existsSync(temp)) unlinkSync(temp); }
  }
  async function username() {
    const me = await deps.bot.api.getMe();
    if (!(me as typeof me & { has_topics_enabled?: boolean }).has_topics_enabled || !me.username || !/^[A-Za-z0-9_]+$/.test(me.username)) throw new Error("私聊话题模式未开启");
    return me.username;
  }
  async function reply(ctx: Context, text: string, keyboard?: InlineKeyboard) {
    const target = getTelegramTarget(ctx)!;
    const options = { reply_markup: keyboard, link_preview_options: { is_disabled: true } };
    try {
      await ctx.api.sendMessage(target.chatId, text, {
        ...options, ...(target.messageThreadId === undefined ? {} : { message_thread_id: target.messageThreadId }),
      });
    } catch (error) {
      // 来源也可能是刚被删除的旧列表, 明确失败后才把导航发回同一私聊根上下文
      if (target.messageThreadId === undefined || !missingTopic(error)) throw error;
      await ctx.api.sendMessage(target.chatId, text, options);
    }
  }
  function owned(window: Window) {
    const service = deps.getExistingSession(targetOf(window));
    if (!service?.hasActiveSession()) return undefined;
    if (historySessionKey(service.getInfo()) !== window.identity) throw new Error("窗口的会话已经变化, 拒绝提交");
    return service;
  }
  async function ensure(window: Window, expectedSessionKey?: string): Promise<PiSessionService> {
    const checked = (service: PiSessionService) => {
      if (expectedSessionKey && sessionNotificationKey(service.getInfo().sessionId) !== expectedSessionKey) throw new Error("窗口的会话已经变化");
      return service;
    };
    const existing = owned(window);
    if (existing) return checked(existing);
    const key = `${window.chatId}:${window.identity}`;
    const pending = restoring.get(key);
    if (pending) return checked(await pending);
    const work = (async () => {
      // 重启后按当前会话目录精确核对身份, 不在映射中保存可被替换的文件路径
      const catalogue = await deps.getOrCreateSession({ chatId: window.chatId });
      const items = await catalogue.listAllSessions();
      const matches = items.filter(item => historySessionKey({ sessionId: item.id, sessionFile: item.path }) === window.identity);
      if (matches.length !== 1) throw new Error("原会话不存在或身份有歧义");
      if (expectedSessionKey && sessionNotificationKey(matches[0].id) !== expectedSessionKey) throw new Error("窗口的会话已经变化");
      const service = await deps.activate(targetOf(window), matches[0]);
      if (historySessionKey(service.getInfo()) !== window.identity) throw new Error("恢复后的会话身份变化");
      return service;
    })();
    restoring.set(key, work);
    try { return checked(await work); } finally { restoring.delete(key); }
  }
  function view(snapshot: Snapshot, nonce: string, page: number) {
    const action = (index: number) => `sw_page_${nonce}_${index}`;
    const keyboard = new InlineKeyboard();
    if (page > 0) keyboard.text("◀️ 上一页", action(page - 1));
    keyboard.text(`${page + 1}/${snapshot.pages.length}`, action(page));
    if (page + 1 < snapshot.pages.length) keyboard.text("下一页 ▶️", action(page + 1));
    keyboard.row().text("首页", action(0)).text("末页", action(snapshot.pages.length - 1)).row().text("🔄 刷新会话", "sw_refresh");
    return { text: `会话: ${escapeHTML(snapshot.label)}\n聊天记录 (${page + 1}/${snapshot.pages.length})\n\n${snapshot.pages[page]}\n\n直接在此回复即可继续本会话. /history 页码 跳页. 仅显示当前分支的用户/助手记录, ${snapshot.showThinking ? "包含模型思考, 不含工具结果" : "不含思考和工具结果"}, 时间为 UTC`, keyboard };
  }
  async function show(window: Window, argument = "", visibleMessageId?: number) {
    if (argument && !/^[1-9][0-9]{0,3}$/.test(argument)) throw new Error("用法: /history 或 /history 页码");
    const service = await ensure(window);
    const manager = service.getSession().sessionManager;
    const showThinking = deps.showThinking?.(targetOf(window)) ?? false;
    const history = buildRoleHistoryPages(manager.getBranch(), showThinking);
    const page = argument ? Number(argument) - 1 : history.pages.length - 1;
    if (page < 0 || page >= history.pages.length) throw new Error("页码超出范围");
    for (const [key, snapshot] of snapshots) if (Date.now() - snapshot.created >= ttl) snapshots.delete(key);
    while (snapshots.size >= 20) snapshots.delete(snapshots.keys().next().value!);
    const nonce = randomBytes(8).toString("hex");
    const snapshot: Snapshot = { showThinking, window, pages: history.pages, label: activeSessionLabel(service), created: Date.now(), leaf: manager.getLeafId() };
    const display = view(snapshot, nonce, page);
    // 只有用户实际点击的消息可以原位更新, 持久化旧预览不能证明用户当前看得到它
    let displayedMessageId = visibleMessageId;
    if (displayedMessageId) {
      try {
        const message = await deps.bot.api.editMessageText(window.chatId, displayedMessageId, display.text, { parse_mode: "HTML", reply_markup: display.keyboard, link_preview_options: { is_disabled: true } });
        if (typeof message !== "boolean") confirmDelivery(window, message);
      }
      catch (error) {
        const failure = error as { error_code?: number; description?: string };
        if (isMessageNotModifiedError(error)) { /* 预览未变化, 仍保留原消息 */ }
        else if (failure.error_code === 400 && failure.description?.includes("message to edit not found")) displayedMessageId = undefined;
        else throw error;
      }
    }
    if (!displayedMessageId) {
      const message = await deps.bot.api.sendMessage(window.chatId, display.text, { message_thread_id: window.threadId, parse_mode: "HTML", reply_markup: display.keyboard, disable_notification: true, link_preview_options: { is_disabled: true } });
      confirmDelivery(window, message);
      lastActivity.set(window, Date.now());
      displayedMessageId = message.message_id;
    }
    if (displayedMessageId !== visibleMessageId && window.previewMessageId !== displayedMessageId) {
      window.previewMessageId = displayedMessageId;
      save();
    }
    snapshot.messageId = displayedMessageId;
    snapshots.set(nonce, snapshot);
  }

  // 本层必须在旧历史路由和普通任务入口之前注册, 列表窗口不能把用户文字当作模型任务
  deps.bot.use(async (ctx, next) => {
    if (ctx.chat?.type !== "private" || ctx.from?.id !== ctx.chat.id) { await next(); return; }
    if (closed) return;
    try { load(ctx.me.id); } catch { await reply(ctx, "会话窗口映射不可用, 本条未提交模型, 请检查本机状态文件"); return; }
    const target = getTelegramTarget(ctx)!;
    const browser = browsers.find(item => item.chatId === target.chatId && item.threadId === target.messageThreadId);
    const callback = ctx.callbackQuery?.data;
    const text = ctx.message?.text ?? "";
    if (browser) {
      if (!deps.enabled) { await reply(ctx, "独立会话窗口功能已关闭, 本条未提交模型"); return; }
      if (/^\/(?:sessions|resume)(?:@[A-Za-z0-9_]+)?(?:\s|$)/.test(text) || callback?.startsWith("sb_")) await next();
      else {
        if (callback) await ctx.answerCallbackQuery({ text: "请从列表选择聊天窗口" }).catch(() => {});
        await reply(ctx, "这里是会话列表窗口, 请使用 /sessions 或点击列表选择会话. 回复请进入对应聊天窗口");
      }
      return;
    }
    const window = windows.find(item => item.chatId === target.chatId && item.threadId === target.messageThreadId);
    if (!window) { if (callback?.startsWith("sw_")) { await ctx.answerCallbackQuery({ text: "记录按钮不属于当前窗口" }).catch(() => {}); return; } await next(); return; }
    if (!deps.enabled) { await reply(ctx, "独立会话窗口功能已关闭, 本条未提交模型"); return; }
    if (/^\/(?:new|switch|handback|tree|fork|clone|import|workspace)(?:@[A-Za-z0-9_]+)?(?:\s|$)/.test(text)
        || /^(?:switch_|workspace_|tree_|fork_|new_|handback_)/.test(callback ?? "")) {
      if (callback) await ctx.answerCallbackQuery().catch(() => {});
      await reply(ctx, "此窗口固定对应一个会话. 选择其他会话请用 /sessions, 不会覆盖当前窗口"); return;
    }
    // 会话选择交由独立列表处理, 不需要恢复本窗口或切换它的 SDK 会话
    if (/^\/(?:sessions|resume)(?:@[A-Za-z0-9_]+)?(?:\s|$)/.test(text)) { await next(); return; }
    let operation = "恢复已绑定 Pi 会话";
    try {
      const service = await ensure(window);
      if (callback?.startsWith("sw_page_")) {
        operation = "翻阅历史预览";
        const match = /^sw_page_([a-f0-9]{16})_([0-9]{1,4})$/.exec(callback);
        const snapshot = match && snapshots.get(match[1]);
        const page = match ? Number(match[2]) : -1;
        const manager = service.getSession().sessionManager;
        if (!snapshot || snapshot.window !== window || snapshot.messageId !== ctx.callbackQuery?.message?.message_id || Date.now() - snapshot.created >= ttl
            || snapshot.showThinking !== (deps.showThinking?.(targetOf(window)) ?? false) || page < 0 || page >= snapshot.pages.length || (manager.getLeafId() !== snapshot.leaf && (!snapshot.leaf || !manager.getBranch().some(entry => entry.id === snapshot.leaf)))) {
          await ctx.answerCallbackQuery({ text: "记录按钮已过期或分支变化, 请 /history" }).catch(() => {}); return;
        }
        await ctx.answerCallbackQuery().catch(() => {});
        const display = view(snapshot, match![1], page);
        await deps.bot.api.editMessageText(window.chatId, snapshot.messageId!, display.text, { parse_mode: "HTML", reply_markup: display.keyboard, link_preview_options: { is_disabled: true } });
        return;
      }
      if (callback === "sw_refresh" || callback?.startsWith("hist_open_") || /^\/history(?:@[A-Za-z0-9_]+)?(?:\s|$)/.test(text)) {
        if (callback) {
          if (callback.startsWith("hist_open_") && callback !== `hist_open_${window.identity}`) { await ctx.answerCallbackQuery({ text: "按钮不属于当前会话" }).catch(() => {}); return; }
          await ctx.answerCallbackQuery().catch(() => {});
        }
        operation = "显示会话历史";
        await show(window, callback ? "" : text.replace(/^\/history(?:@[A-Za-z0-9_]+)?/, "").trim(),
          callback === "sw_refresh" ? ctx.callbackQuery?.message?.message_id : undefined); return;
      }
    } catch (error) {
      if (isMessageNotModifiedError(error)) return;
      const failure = new WindowOpenError(operation, error);
      console.error("session-window-use-failed", JSON.stringify(failure.diagnostic));
      if (callback) await ctx.answerCallbackQuery({ text: `操作未完成, 诊断码 ${failure.diagnostic.trace}` }).catch(() => {});
      await reply(ctx, failure.message + ". 本条未转交其他会话, 请反馈诊断码以便核对");
      return;
    }
    await next();
  });

  return {
    async listTarget(ctx: Context, original: PiSessionContext): Promise<PiSessionContext> {
      if (!deps.enabled || ctx.chat?.type !== "private" || ctx.from?.id !== ctx.chat.id) return original;
      load(ctx.me.id);
      await username();
      let browser = browsers.find(item => item.chatId === ctx.chat!.id);
      let stale: Browser | undefined;
      if (browser) {
        try {
          // 重启只恢复映射, 不代表 Telegram 话题仍存在. 幂等更新标题来核对旧窗口
          await deps.bot.api.editForumTopic(browser.chatId, browser.threadId, { name: "📚 会话列表" });
        } catch (error) {
          const failure = error as { error_code?: number; description?: string };
          if (missingTopic(error)) { stale = browser; browser = undefined; }
          else if (!(failure?.error_code === 400 && /^(?:Bad Request: )?TOPIC_NOT_MODIFIED$/i.test(failure.description ?? "")) && !isMessageNotModifiedError(error)) throw error;
        }
      }
      // 并发核对时可能已有另一个请求完成替换, 直接复用它, 不重复创建
      if (stale) browser = browsers.find(item => item.chatId === ctx.chat!.id && item !== stale);
      if (!browser) {
        if (opening.has(ctx.chat.id) || opening.size >= 3 || (!stale && browsers.length >= 500)) throw new Error("正在准备窗口或数量已满");
        opening.add(ctx.chat.id);
        try {
          const topic = await deps.bot.api.createForumTopic(ctx.chat.id, "📚 会话列表");
          if (!positive(topic.message_thread_id) || topic.message_thread_id === original.messageThreadId
              || [...browsers, ...windows].some(item => item.chatId === ctx.chat!.id && item.threadId === topic.message_thread_id)) throw new Error("列表窗口创建结果无效");
          browser = { chatId: ctx.chat.id, threadId: topic.message_thread_id };
          const previous = browsers;
          browsers = [...browsers.filter(item => item !== stale), browser];
          try { save(); } catch (error) { browsers = previous; throw error; }
        } finally { opening.delete(ctx.chat.id); }
      }
      // 成功时只在专用列表显示内容, 不向来源或根上下文发送导航消息
      return targetOf(browser);
    },
    async open(ctx: Context, item: Item, refreshHistory = false) {
      if (closed || !deps.enabled || ctx.chat?.type !== "private" || ctx.from?.id !== ctx.chat.id) throw new Error("当前聊天不支持独立窗口");
      let stage = "核对绑定";
      let locked = false;
      try {
        load(ctx.me.id);
        if (opening.has(ctx.chat.id) || opening.size >= 3) throw new Error("正在准备窗口");
        opening.add(ctx.chat.id); locked = true;
        const botName = await username();
        const identity = historySessionKey({ sessionId: item.id, sessionFile: item.path });
        let window = windows.find(value => value.chatId === ctx.chat!.id && value.identity === identity);
        const project = item.cwd.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) || "项目";
        const title = `💬 ${Array.from(project).slice(0, 16).join("")} · ${sessionLabel(item)}`;
        let stale: Window | undefined;
        stage = "核对 Telegram 话题";
        if (window) {
          if (deps.isBusy(targetOf(window))) {
            stage = "显示运行中的会话历史";
            if (!owned(window)) throw new Error("会话正在初始化, 当前尚不能读取历史");
            await showSelection(window, refreshHistory);
            return { url: `https://t.me/${botName}/${window.threadId}` };
          }
          try {
            // 聊天窗口和列表一样可能被删除, 本地绑定不能证明远端仍存在
            await deps.bot.api.editForumTopic(window.chatId, window.threadId, { name: title });
          } catch (error) {
            const failure = error as { error_code?: number; description?: string };
            if (missingTopic(error)) { stale = window; window = undefined; }
            else if (!(failure?.error_code === 400 && /^(?:Bad Request: )?TOPIC_NOT_MODIFIED$/i.test(failure.description ?? "")) && !isMessageNotModifiedError(error)) throw error;
          }
        }
        if (!window) {
          stage = "创建 Telegram 窗口";
          if (!stale && windows.length >= 500) throw new Error("聊天窗口已满");
          const topic = await deps.bot.api.createForumTopic(ctx.chat.id, title);
          if (!positive(topic.message_thread_id) || [...browsers, ...windows].some(value => value.chatId === ctx.chat!.id && value.threadId === topic.message_thread_id)) throw new Error("聊天窗口创建结果无效");
          window = { chatId: ctx.chat.id, threadId: topic.message_thread_id, identity };
          const previous = windows;
          windows = [...windows.filter(value => value !== stale), window];
          try { save(); } catch (error) { windows = previous; throw error; }
        }
        if (deps.isBusy(targetOf(window))) {
          stage = "显示运行中的会话历史";
          if (!owned(window)) throw new Error("会话正在初始化, 当前尚不能读取历史");
          await showSelection(window, refreshHistory);
          return { url: `https://t.me/${botName}/${window.threadId}` };
        }
        stage = "恢复 Pi 会话";
        const existing = owned(window);
        if (!existing) {
          const service = await deps.activate(targetOf(window), item);
          if (historySessionKey(service.getInfo()) !== identity) throw new Error("会话身份变化");
        }
        stage = "显示会话历史";
        await showSelection(window, refreshHistory);
        return { url: `https://t.me/${botName}/${window.threadId}` };
      } catch (error) {
        const failure = new WindowOpenError(stage, error);
        console.error("session-window-open-failed", JSON.stringify(failure.diagnostic));
        throw failure;
      } finally { if (locked) opening.delete(ctx.chat.id); }
    },
    // telepi-notification-record-view-v1: 通知只向既有绑定话题显示真实记录, 不重建失效话题
    async showNotification(ctx: Context, threadId: number, expectedSessionKey: string, refresh = false): Promise<void> {
      let locked = false;
      try {
        if (closed || !deps.enabled || ctx.chat?.type !== "private" || ctx.from?.id !== ctx.chat.id || !positive(threadId) || !isNotificationSessionKey(expectedSessionKey)) throw new Error("当前聊天不支持原会话记录");
        load(ctx.me.id);
        const window = windows.find(item => item.chatId === ctx.chat!.id && item.threadId === threadId);
        if (!window) throw new Error("原会话不存在, 通知绑定已失效");
        if (opening.has(ctx.chat.id)) throw new Error("正在准备窗口");
        opening.add(ctx.chat.id); locked = true;
        if (deps.isBusy(targetOf(window)) && !owned(window)) throw new Error("会话正在初始化");
        await ensure(window, expectedSessionKey);
        if (closed) throw new Error("会话窗口已关闭");
        if (refresh) await show(window);
        else await showSelection(window);
      } catch (error) {
        throw new WindowOpenError("从通知显示原会话", error);
      } finally { if (locked) opening.delete(ctx.chat!.id); }
    },
    // telepi-window-entry-direct-v2: 已有绑定直接提供原生入口, 不为列表读取启动 SDK 或发送新消息
    entryUrl(ctx: Context, item: Item): string | undefined {
      if (closed || !deps.enabled || ctx.chat?.type !== "private" || ctx.from?.id !== ctx.chat.id) return undefined;
      load(ctx.me.id);
      const name = ctx.me.username;
      if (!name || !/^[A-Za-z0-9_]+$/.test(name)) return undefined;
      const identity = historySessionKey({ sessionId: item.id, sessionFile: item.path });
      const window = windows.find(value => value.chatId === ctx.chat!.id && value.identity === identity);
      return window ? `https://t.me/${name}/${window.threadId}` : undefined;
    },
    hasBinding(target: PiSessionContext, botId: number) {
      load(botId);
      return [...browsers, ...windows].some(item => item.chatId === target.chatId && item.threadId === target.messageThreadId);
    },
    isListTarget(target: PiSessionContext) {
      return !closed && deps.enabled && browsers.some(item => item.chatId === target.chatId && item.threadId === target.messageThreadId);
    },
    close() { closed = true; snapshots.clear(); },
  };
}
