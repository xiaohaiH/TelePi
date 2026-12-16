import { randomUUID } from "node:crypto";
import { Bot, type Context, InlineKeyboard } from "grammy";
import { HealthMonitor, healthKey, PROBE_LABELS, renderHealth } from "../health.js";
import type { PiSessionContext, PiSessionService } from "../pi-session.js";
import { getTelegramTarget } from "./telegram-transport.js";

/** 注册在白名单之后、会话路由之前, 查看状态不初始化 SDK, 探测不进入任务队列 */
export function registerHealthControls(bot: Bot<Context>, health: HealthMonitor, deps: {
  getSession(target: PiSessionContext): PiSessionService | undefined;
  isBusy(target: PiSessionContext): boolean;
}) {
  const tickets = new Map<string, { user: number; target: PiSessionContext; service: PiSessionService; sessionId: string; model: string; expires: number }>();
  const send = (target: PiSessionContext, text: string, keyboard?: InlineKeyboard) => bot.api.sendMessage(target.chatId, text, {
    ...(target.messageThreadId === undefined ? {} : { message_thread_id: target.messageThreadId }),
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });
  health.setProbeHandler(async (target, model, signal) => {
    const service = deps.getSession(target);
    if (!service?.hasActiveSession()) return "unavailable";
    if (service.getInfo().model !== model) return "changed";
    if (deps.isBusy(target) || service.isStreaming()) return "busy";
    return service.probeModel(signal);
  });

  async function show(ctx: Context, target: PiSessionContext): Promise<void> {
    const service = deps.getSession(target);
    const info = service?.getInfo();
    const keyboard = new InlineKeyboard().text("刷新状态 (不调用模型)", "health_refresh");
    for (const [id, ticket] of tickets) if (ticket.expires < Date.now()) tickets.delete(id);
    if (service?.hasActiveSession() && info?.model && ctx.from) {
      const id = randomUUID();
      while (tickets.size >= 100) tickets.delete(tickets.keys().next().value!);
      tickets.set(id, { user: ctx.from.id, target: { ...target }, service, sessionId: info.sessionId, model: info.model, expires: Date.now() + 60_000 });
      keyboard.row().text("探测当前模型 (可能计费)", `health_probe_${id}`);
      health.model(target, info.model);
    }
    const snapshot = health.snapshot(target.chatId);
    const focus = health.contextKey(target);
    // 报告优先显示当前话题, 不让其他活跃话题挤掉正在排查的会话
    snapshot.tasks.sort((a, b) => Number(b.key === focus) - Number(a.key === focus) || Number(b.active) - Number(a.active) || b.progressAt - a.progressAt);
    const text = renderHealth(snapshot);
    await send(target, text + "\n\n手动探测只验证一次小请求, 不验证完整工具链或未来请求. 无已加载会话时不创建模型会话", keyboard);
  }

  bot.command("health", async ctx => {
    const target = getTelegramTarget(ctx);
    if (target) await show(ctx, target);
  });
  bot.callbackQuery("health_refresh", async ctx => {
    await ctx.answerCallbackQuery().catch(() => {});
    const target = getTelegramTarget(ctx);
    if (target) await show(ctx, target);
  });
  bot.callbackQuery(/^health_probe_([a-f0-9-]{36})$/, async ctx => {
    const id = ctx.match[1]; const ticket = tickets.get(id); const target = getTelegramTarget(ctx);
    if (!ticket || !target || ticket.user !== ctx.from.id || healthKey(ticket.target) !== healthKey(target) || ticket.expires < Date.now()) {
      await ctx.answerCallbackQuery({ text: "按钮已过期或不是当前会话, 请重新 /health" }).catch(() => {}); return;
    }
    tickets.delete(id);
    const service = deps.getSession(target);
    if (service !== ticket.service || service.getInfo().sessionId !== ticket.sessionId || service.getInfo().model !== ticket.model) {
      await ctx.answerCallbackQuery({ text: "会话或模型已变化, 未探测, 请重新 /health" }).catch(() => {}); return;
    }
    await ctx.answerCallbackQuery({ text: "已接收手动探测, 不附带聊天历史, 最多等待 20 秒" }).catch(() => {});
    // 脱离更新处理器等待, 模型超时不能堵住 /health、/abort 或其他会话
    void health.probe(target, ticket.model, undefined, () => {
      const current = deps.getSession(target);
      return current === ticket.service && current.hasActiveSession() && current.getInfo().sessionId === ticket.sessionId;
    }).then(result => send(target,
      `模型探测: ${ticket.model}\n${PROBE_LABELS[result.code!]}\n耗时: ${((result.endedAt! - result.startedAt) / 1000).toFixed(1)} 秒\n只代表本次小请求, 不保证完整任务可用; 结果已记录到本机状态`
    )).catch(() => { console.warn("健康探测回执发送失败, 可在本机查看结果"); });
  });
  return { show };
}
