import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Bot, type Context, InlineKeyboard } from "grammy";
import { getConfigEnvPathInfo } from "../config.js";
import { getTelegramTarget } from "./telegram-transport.js";

const REQUEST_TTL_MS = 10 * 60_000;
const CONFIRM_TTL_MS = 60_000;

type RestartRequest = {
  version: 1;
  botId: number;
  userId: number;
  chatId: number;
  threadId?: number;
  sourcePid: number;
  createdAt: number;
};
type Confirmation = { token: string; request: RestartRequest };
type RestartOptions = {
  allowedUserIds: ReadonlySet<number>;
  stateFile?: string;
  env?: NodeJS.ProcessEnv;
  pid?: number;
  now?: () => number;
  restart?: () => void;
};

/** 固定命令不依赖模型, 仅在本项目的 PM2 托管入口允许进程退出 */
export function createRestartController(options: RestartOptions) {
  const env = options.env ?? process.env;
  const pid = options.pid ?? process.pid;
  const now = options.now ?? Date.now;
  const config = getConfigEnvPathInfo();
  const file = options.stateFile ?? join(dirname(config.resolvedPath ?? config.defaultPath), ".tg", "restart-request.json");
  const allowed = (userId: number) => Number.isSafeInteger(userId) && userId > 0
    && options.allowedUserIds.has(userId);
  const enabled = () => env.TELEPI_PM2_MANAGED === "1" && /^\d+$/.test(env.pm_id ?? "");
  const restart = options.restart ?? (() => { setTimeout(() => process.exit(0), 100); });
  let confirmation: Confirmation | undefined;
  let restarting = false;

  const save = (request: RestartRequest) => {
    if (existsSync(file) && lstatSync(file).isSymbolicLink()) throw new Error("重启回执文件不能是链接");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(request), { flag: "wx", mode: 0o600 });
      renameSync(temporary, file);
    } finally {
      if (existsSync(temporary)) unlinkSync(temporary);
    }
  };

  return {
    register(bot: Bot<Context>) {
      bot.command("restart", async ctx => {
        const target = getTelegramTarget(ctx);
        if (!target || !ctx.from || !allowed(ctx.from.id)) return;
        const send = (text: string, keyboard?: InlineKeyboard) => bot.api.sendMessage(target.chatId, text, {
          ...(target.messageThreadId === undefined ? {} : { message_thread_id: target.messageThreadId }),
          ...(keyboard ? { reply_markup: keyboard } : {}),
        });
        if (!enabled()) {
          await send("当前不是支持远程重启的 TelePi PM2 托管实例. 请先在本机通过 telepi-pm2.bat 的 3 编译TelePi并启动/重启服务");
          return;
        }
        if (restarting) { await send("TelePi 正在重启, 请稍候"); return; }
        const token = randomUUID().replaceAll("-", "");
        confirmation = { token, request: {
          version: 1, botId: ctx.me.id, userId: ctx.from.id, chatId: Number(target.chatId),
          threadId: target.messageThreadId, sourcePid: pid, createdAt: now(),
        } };
        await send("重启 TelePi 会中断所有会话的运行任务并丢失等待队列. 确认重启?", new InlineKeyboard()
          .text("确认重启", `telepi_restart_yes_${token}`).text("取消", `telepi_restart_no_${token}`));
      });
      bot.callbackQuery(/^telepi_restart_(yes|no)_([a-f0-9]{32})$/, async ctx => {
        const target = getTelegramTarget(ctx);
        const pending = confirmation;
        const valid = pending && target && ctx.from && allowed(ctx.from.id)
          && pending.token === ctx.match[2] && pending.request.userId === ctx.from.id
          && pending.request.botId === ctx.me.id && pending.request.chatId === Number(target.chatId)
          && pending.request.threadId === target.messageThreadId && now() - pending.request.createdAt <= CONFIRM_TTL_MS;
        if (!valid || !enabled() || restarting) {
          await ctx.answerCallbackQuery({ text: "重启确认已失效, 请重新发送 /restart" }).catch(() => {});
          return;
        }
        confirmation = undefined;
        await ctx.answerCallbackQuery().catch(() => {});
        const send = (text: string) => bot.api.sendMessage(pending.request.chatId, text,
          pending.request.threadId === undefined ? {} : { message_thread_id: pending.request.threadId });
        if (ctx.match[1] === "no") { await send("已取消重启"); return; }
        restarting = true;
        let saved = false;
        try {
          save(pending.request);
          saved = true;
          await send("正在重启 TelePi, 成功后会在本聊天或话题发送回执");
        } catch {
          restarting = false;
          try { if (saved && existsSync(file)) unlinkSync(file); } catch { /* 保留失败现场, 不继续退出进程 */ }
          await send("无法保存重启回执或发送启动提示, 未重启服务, 请检查本机日志和数据目录");
          return;
        }
        restart();
      });
    },

    /** 新进程开始轮询后消费回执, 不把退出请求或 PM2 online 当成重启成功 */
    async notifyReady(api: Pick<Bot<Context>["api"], "sendMessage">, botId: number) {
      if (!enabled() || !existsSync(file)) return;
      try {
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error("无效重启回执");
        const request = JSON.parse(readFileSync(file, "utf8")) as RestartRequest;
        const valid = request.version === 1 && Number.isSafeInteger(request.botId) && request.botId === botId
          && allowed(request.userId)
          && Number.isSafeInteger(request.chatId) && request.chatId !== 0
          && Number.isSafeInteger(request.sourcePid) && request.sourcePid > 0
          && Number.isFinite(request.createdAt) && request.createdAt <= now()
          && now() - request.createdAt <= REQUEST_TTL_MS
          && (request.threadId === undefined || (Number.isSafeInteger(request.threadId) && request.threadId > 0));
        if (!valid) { unlinkSync(file); return; }
        if (request.sourcePid === pid) return;
        // 先消费再发送, Telegram 失败不重复播报, 也不回退到其他聊天或话题
        unlinkSync(file);
        await api.sendMessage(request.chatId, "TelePi 重启成功", request.threadId === undefined ? {} : {
          message_thread_id: request.threadId,
        });
      } catch {
        console.warn("重启成功回执未能发送, 请检查本机数据目录或 Telegram 收发");
      }
    },
  };
}

export type RestartController = ReturnType<typeof createRestartController>;
