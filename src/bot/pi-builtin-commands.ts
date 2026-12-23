import { constants } from "node:fs";
import { copyFile, mkdir, open, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Context } from "grammy";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { PiSessionContext, PiSessionService } from "../pi-session.js";
import type { ExtensionDialogManager } from "./extension-dialogs.js";
import { createTelegramUIContext } from "../telegram-ui-context.js";
import { PI_BUILTIN_NAMES, isPiLocalOnlyCommand, PI_SESSION_REPLACING_COMMANDS, PI_SDK_ROOT } from "../pi-command-catalog.js";
import { snapshotFile, type FileSnapshot } from "../telegram-file-tool.js";
import { UploadTooLargeError } from "./outbound-document.js";
import { bindReplyCallbacks } from "./quote-replies.js";

export const PI_TELEGRAM_ADAPTERS = new Set([
  "model", "thinking", "session", "new", "resume", "tree", "name", "compact", "copy", "reload",
  "settings", "scoped-models", "fork", "clone", "import", "export", "changelog",
]);

/** 有界分页复用现有对话按钮, 不把候选索引或文件路径当成可执行输入 */
export async function selectPiOption(dialogs: ExtensionDialogManager, target: PiSessionContext, title: string, labels: string[]): Promise<number | undefined> {
  let page = 0;
  const size = 8;
  while (true) {
    const start = page * size;
    const options = labels.slice(start, start + size).map((label, index) => `${start + index + 1}. ${label.replace(/[\r\n]/g, " ").slice(0, 160)}`);
    if (page > 0) options.push("◀ 上一页");
    if (start + size < labels.length) options.push("下一页 ▶");
    const chosen = await dialogs.openSelect(target, `${title} (${page + 1}/${Math.max(1, Math.ceil(labels.length / size))})`, options, { timeout: 60_000 });
    if (chosen === undefined) return undefined;
    if (chosen === "◀ 上一页") { page--; continue; }
    if (chosen === "下一页 ▶") { page++; continue; }
    const local = options.indexOf(chosen);
    return local >= 0 && local < Math.min(size, labels.length - start) ? start + local : undefined;
  }
}

async function resolveLocalFileArgument(input: string, cwd: string): Promise<string> {
  let value = input.trim();
  if (value.startsWith('"') || value.startsWith("'")) {
    if (value.length < 2 || value.at(-1) !== value[0]) throw new Error("文件路径引号未闭合");
    value = value.slice(1, -1);
  }
  if (!value || /[\x00-\x1f]/.test(value) || /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^[\\/]{2}/.test(value)) throw new Error("仅支持本机普通文件路径");
  const paths = await import(pathToFileURL(path.join(PI_SDK_ROOT, "dist/utils/paths.js")).href);
  const resolved = paths.resolvePath(value, cwd) as string;
  if (/^[\\/]{2}/.test(resolved) || resolved.replace(/\\/g, "/").split("/").some(part => /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?:[. ]|$)/i.test(part))) throw new Error("不支持网络或设备路径");
  if (process.platform === "win32" && resolved.replace(/^[a-z]:/i, "").includes(":")) throw new Error("不支持文件备用数据流");
  return resolved;
}

export function createPiBuiltinCommandHandlers(deps: {
  getOrCreateSession(target: PiSessionContext): Promise<PiSessionService>;
  getExistingSession?(target: PiSessionContext): PiSessionService | undefined;
  isBusy(target: PiSessionContext): boolean;
  isFixedWindow(target: PiSessionContext, botId: number): boolean;
  begin(target: PiSessionContext): void;
  end(target: PiSessionContext): void;
  dialogs: ExtensionDialogManager;
  reply(ctx: Context, target: PiSessionContext, text: string): Promise<void>;
  refresh(target: PiSessionContext, service: PiSessionService): Promise<void>;
  onSessionReplaced?(target: PiSessionContext): void;
  surfaceDiagnostics?(ctx: Context, target: PiSessionContext, info: ReturnType<PiSessionService["getInfo"]>): Promise<void>;
  sendFile(target: PiSessionContext, file: FileSnapshot): Promise<void>;
  exportDirectory?: string;
  configureHttpDispatcher?(timeoutMs: number): void;
}) {
  async function reply(ctx: Context, target: PiSessionContext, text: string): Promise<void> {
    // 保留复制内容的空白与 Unicode 边界, 不把长回复截断或写入服务器剪贴板
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + 3500, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--;
      await deps.reply(ctx, target, text.slice(start, end));
      start = end;
    }
  }
  async function bind(ctx: Context, target: PiSessionContext, service: PiSessionService) {
    const replace = () => {
      if (ctx.chat?.type === "private" && deps.isFixedWindow(target, ctx.me.id)) throw new Error("固定窗口不能替换绑定的会话");
    };
    await service.bindExtensions(bindReplyCallbacks({
      uiContext: createTelegramUIContext(bindReplyCallbacks({
        notify: message => { void reply(ctx, target, message).catch(() => {}); },
        select: (title, choices, options) => deps.dialogs.openSelect(target, title, choices, options),
        confirm: (title, text, options) => deps.dialogs.openConfirm(target, title, text, options),
        input: (title, hint, options) => deps.dialogs.openInput(target, title, hint, options),
      })),
      onError: () => { void reply(ctx, target, "Pi 扩展报告错误, 请在本机检查相关扩展. 命令未作为普通提示词执行").catch(() => {}); },
      commandContextActions: {
        waitForIdle: () => service.getSession().agent.waitForIdle(),
        newSession: async options => { replace(); const result = await service.newSession(options); if (result.created) deps.onSessionReplaced?.(target); return { cancelled: !result.created }; },
        switchSession: async (file, options) => { replace(); const result = await service.switchSession(file, options); if (!result.cancelled) deps.onSessionReplaced?.(target); return result; },
        fork: async (id, options) => { replace(); const result = await service.fork(id, options); if (!result.cancelled) deps.onSessionReplaced?.(target); return result; },
        navigateTree: async (id, options) => { replace(); return service.navigateTree(id, options); },
        reload: () => service.reload(),
      },
    }));
  }

  async function settings(ctx: Context, target: PiSessionContext, service: PiSessionService) {
    const sdk = service.getSession();
    const manager = sdk.settingsManager;
    // 选项常量与终端界面共用当前 SDK, 不调用全局 Pi 或修改依赖文件
    const http = await import(pathToFileURL(path.join(PI_SDK_ROOT, "dist/core/http-dispatcher.js")).href);
    const sdkSettings = await import(pathToFileURL(path.join(PI_SDK_ROOT, "dist/core/settings-manager.js")).href);
    const httpChoices = http.HTTP_IDLE_TIMEOUT_CHOICES as Array<{ label: string; timeoutMs: number }>;
    const cacheModes = sdkSettings.CACHE_WARMING_MODES as string[];
    // SDK 未单独导出传输枚举, 返回类型确保适配项不能遗漏或添加其他值
    const transports = Object.keys({ sse: true, websocket: true, "websocket-cached": true, auto: true } satisfies Record<ReturnType<typeof manager.getTransport>, boolean>);
    const choice = await selectPiOption(deps.dialogs, target, "Pi 设置 (其他 Pi/终端设置请在本机修改)", [
      `自动压缩: ${manager.getCompactionEnabled()}`, `自动重试: ${manager.getRetryEnabled()}`,
      `引导消息模式: ${manager.getSteeringMode()}`, `后续消息模式: ${manager.getFollowUpMode()}`,
      `默认思考级别: ${manager.getDefaultThinkingLevel() ?? "SDK 默认"}`, "默认模型",
      `传输: ${manager.getTransport()}`, `HTTP 空闲超时: ${http.formatHttpIdleTimeoutMs(manager.getHttpIdleTimeoutMs())}`,
      `缓存预热: ${manager.getCacheWarmingMode()}`, `图像自动缩放: ${manager.getImageAutoResize()}`,
      `阻止图像传给模型: ${manager.getBlockImages()}`, `技能命令: ${manager.getEnableSkillCommands()}`,
      "其他 Pi/终端设置 (本机处理)",
    ]);
    if (choice === undefined) return;
    if (choice === 12) { await reply(ctx, target, "项目授权、分享服务、按模型保存思考覆盖和终端显示等选项请在本机 Pi /settings 处理. Telegram 不自动修改这些设置"); return; }
    const choices = [0, 1, 9, 10, 11].includes(choice) ? ["开启", "关闭"] : choice < 4 ? ["one-at-a-time", "all"] : choice === 4 ? service.getThinkingLevels() : choice === 5 ? (await service.listModels(true)).map(model => `${model.provider}/${model.id}`) : choice === 6 ? transports : choice === 7 ? httpChoices.map(item => item.label) : cacheModes;
    if (!choices.length) { await reply(ctx, target, "当前没有可用选项"); return; }
    const index = await selectPiOption(deps.dialogs, target, "选择 Pi 设置值", choices);
    if (index === undefined) return;
    const value = choices[index];
    const warning = choice === 7 ? "HTTP 超时为进程级, 可能影响其他当前会话连接" : choice === 8 ? "缓存预热会向模型服务发送请求并可能产生费用, idle 可在任务之间继续预热; 关闭会取消预热" : "";
    if (!await deps.dialogs.openConfirm(target, "保存 Pi 用户设置?", `${value}\n会影响当前用户的其他 Pi 入口及后续会话, 终端外观不会改变 Telegram\n${warning}`, { timeout: 60_000 })) return;
    if (choice === 0) sdk.setAutoCompactionEnabled(index === 0);
    else if (choice === 1) sdk.setAutoRetryEnabled(index === 0);
    else if (choice === 2) sdk.setSteeringMode(value as "all" | "one-at-a-time");
    else if (choice === 3) sdk.setFollowUpMode(value as "all" | "one-at-a-time");
    else if (choice === 4) manager.setDefaultThinkingLevel(value as ReturnType<PiSessionService["getThinkingLevel"]>);
    else if (choice === 5) { const slash = value.indexOf("/"); manager.setDefaultModelAndProvider(value.slice(0, slash), value.slice(slash + 1)); }
    else if (choice === 6) { manager.setTransport(value as ReturnType<typeof manager.getTransport>); sdk.agent.transport = value as ReturnType<typeof manager.getTransport>; }
    else if (choice === 7) { manager.setHttpIdleTimeoutMs(httpChoices[index].timeoutMs); (deps.configureHttpDispatcher ?? http.configureHttpDispatcher)(httpChoices[index].timeoutMs); }
    else if (choice === 8) sdk.setCacheWarmingMode(value as ReturnType<typeof manager.getCacheWarmingMode>);
    else if (choice === 9) manager.setImageAutoResize(index === 0);
    else if (choice === 10) manager.setBlockImages(index === 0);
    else if (choice === 11) manager.setEnableSkillCommands(index === 0);
    await manager.flush?.();
    if (manager.drainErrors?.().length) throw new Error("Pi 设置保存结果未确认");
    await reply(ctx, target, "Pi 设置已保存. 默认模型和默认思考级别用于后续会话, 当前会话请用 /model 和 /thinking");
  }

  async function scope(ctx: Context, target: PiSessionContext, service: PiSessionService, args: string) {
    let patterns: string[] | undefined;
    if (args) patterns = args === "*" ? undefined : args.split(",").map(item => item.trim()).filter(Boolean);
    else {
      const models = await service.listModels(true);
      const selected = await selectPiOption(deps.dialogs, target, "Pi 模型范围", ["所有可用模型", ...models.map(model => `${model.provider}/${model.id}`), "输入范围模式 (支持逗号、通配符和思考级别)"]);
      if (selected === undefined) return;
      if (selected === models.length + 1) {
        const input = await deps.dialogs.openInput(target, "模型范围", "例如 provider/*,model:high,model:max; * 表示所有", { timeout: 60_000 });
        if (!input?.trim()) return;
        patterns = input.trim() === "*" ? undefined : input.trim().split(",").map(item => item.trim()).filter(Boolean);
      } else if (selected > 0) patterns = [`${models[selected - 1].provider}/${models[selected - 1].id}`];
    }
    if (!await deps.dialogs.openConfirm(target, "保存 Pi 模型范围?", `${patterns?.join(", ") ?? "所有可用模型"}\n使用 SDK 原生解析规则, 会保存到当前用户设置并影响当前范围及后续会话`, { timeout: 60_000 })) return;
    const diagnostics = await service.setModelScope(patterns);
    await reply(ctx, target, ["模型范围已更新", ...diagnostics].join("\n"));
  }

  async function exportSession(ctx: Context, target: PiSessionContext, service: PiSessionService, args: string) {
    const requested = args ? await resolveLocalFileArgument(args, service.getInfo().workspace) : undefined;
    const ext = requested ? path.extname(requested).toLowerCase() : ".html";
    if (![".html", ".jsonl"].includes(ext)) { await reply(ctx, target, "用法: /export [本机路径.html 或 .jsonl], 不接受 URL"); return; }
    const directory = deps.exportDirectory ?? path.join(getAgentDir(), "exports");
    const generated = await resolveLocalFileArgument(path.join(directory, `${randomUUID()}${ext}`), service.getInfo().workspace);
    const destination = requested ?? generated;
    if (!await deps.dialogs.openConfirm(target, "导出当前会话?", `${destination}\n导出可能包含完整提示、工具结果、文件内容和意外暴露的凭据. 先保存本机, 不自动发送到 Telegram, 不要放入 Git 仓库`, { timeout: 60_000 })) return;
    await mkdir(path.dirname(generated), { recursive: true });
    const reservation = await open(generated, "wx", 0o600);
    await reservation.close();
    const sdk = service.getSession();
    if (ext === ".jsonl") sdk.exportToJsonl(generated);
    else await sdk.exportToHtml(generated);
    if (destination !== generated) await copyFile(generated, destination, constants.COPYFILE_EXCL);
    await reply(ctx, target, `已导出到本机: ${destination}. 不覆盖已有目标文件`);
    let snapshot: FileSnapshot;
    try { snapshot = await snapshotFile(destination, service.getInfo().workspace); }
    catch { await reply(ctx, target, "文件已保留本机, 无法读取上传快照, 请检查文件类型和本机可用资源"); return; }
    if (await deps.dialogs.openConfirm(target, "发送导出文件到当前聊天?", `${snapshot.filename}\n${snapshot.bytes} 字节\nSHA-256: ${snapshot.sha256}\n请核对隐私内容, 取消则只保留本机文件`, { timeout: 60_000 })) {
      try { await deps.sendFile(target, snapshot); }
      catch (error) {
        await reply(ctx, target, error instanceof UploadTooLargeError ? error.message : "文件已保留本机, 上传失败或送达状态未知, 请检查当前聊天, 不要自动重发");
        return;
      }
      await reply(ctx, target, "导出文件已发送");
    }
  }

  async function execute(ctx: Context, target: PiSessionContext, name: string, args: string) {
    if (name === "sync") {
      const current = deps.getExistingSession?.(target);
      if (args || !current?.hasActiveSession() || !current.getInfo().sessionFile) { await reply(ctx, target, "用法: /sync, 仅重新载入当前已落盘会话. 不新建、不导入其他文件"); return; }
      const identity = current.getInfo();
      if (!await deps.dialogs.openConfirm(target, "从文件同步当前会话?", "请先结束并退出其他正在写入同一个 .jsonl 的 Pi 实例. 将关闭当前 SDK 会话并重新读取原文件, 可能丢弃未落盘内存状态; 不执行历史任务、不改变窗口绑定. SDK 初始化会加载已有配置和可信资源, 缺失资源可能需补装", { timeout: 60_000 })) return;
      const latest = current.getInfo();
      if (latest.sessionId !== identity.sessionId || latest.sessionFile !== identity.sessionFile) { await reply(ctx, target, "会话身份已变化, 请重新执行 /sync"); return; }
      deps.onSessionReplaced?.(target);
      await current.syncFromDisk();
      await bind(ctx, target, current);
      await deps.refresh(target, current);
      const info = current.getInfo();
      await reply(ctx, target, `已从原会话文件同步, 窗口绑定不变, 未自动提交任务\n当前模型: ${info.model ?? "未选择"}\n思考级别: ${info.thinkingLevel ?? "未设置"}`);
      await deps.surfaceDiagnostics?.(ctx, target, info);
      return;
    }
    if (name === "reload" && !await deps.dialogs.openConfirm(target, "重新加载 Pi 资源?", "按当前用户/项目已保存配置重新加载扩展、技能和模板. 缺失的已配置包可能由 SDK 联网补装, 已信任扩展初始化会运行代码. 不希望安装时请取消并先在本机处理", { timeout: 60_000 })) {
      await reply(ctx, target, "重载已取消, 未调用 SDK 重载"); return;
    }
    const service = await deps.getOrCreateSession(target);
    if (!service.hasActiveSession()) await service.newSession();
    await bind(ctx, target, service);
    const sdk = service.getSession();
    const before = service.getInfo();
    let replaced = false;
    const markReplaced = () => { if (!replaced) deps.onSessionReplaced?.(target); replaced = true; };
    switch (name) {
      case "new": {
        if (args) { await reply(ctx, target, "用法: /new, 或使用 TelePi 扩展 /new --workspace 选择其他工作目录"); break; }
        const result = await service.newSession();
        if (result.created) markReplaced();
        await reply(ctx, target, result.created ? `New session created.\n${result.info.sessionId}\nWorkspace: ${result.info.workspace}` : "New session was cancelled.");
        if (result.created) await deps.surfaceDiagnostics?.(ctx, target, result.info);
        break;
      }
      case "name":
        if (args) sdk.setSessionName(args);
        await reply(ctx, target, `会话名称: ${sdk.sessionName || "未命名"}`);
        break;
      case "copy":
        await reply(ctx, target, sdk.getLastAssistantText() || "没有可复制的助手回复");
        break;
      case "compact": {
        const result = await sdk.compact(args || undefined);
        await reply(ctx, target, `上下文已压缩, 压缩前 ${result.tokensBefore} tokens. 原历史仍保留`);
        break;
      }
      case "reload":
        await service.reload();
        await reply(ctx, target, "Pi 资源已重新加载, 命令菜单已刷新. 不代表新扩展已获得授权");
        break;
      case "settings": await settings(ctx, target, service); break;
      case "scoped-models": await scope(ctx, target, service, args); break;
      case "export": await exportSession(ctx, target, service, args); break;
      case "clone": {
        const leaf = sdk.sessionManager.getLeafId();
        if (!leaf) { await reply(ctx, target, "当前没有可复制的分支"); break; }
        const result = await service.fork(leaf, { position: "at" });
        if (!result.cancelled) markReplaced();
        await reply(ctx, target, result.cancelled ? "复制已取消" : "当前分支已复制为新会话, 未自动提交任务");
        break;
      }
      case "fork": {
        const messages = sdk.getUserMessagesForForking();
        if (!messages.length) { await reply(ctx, target, "没有可用于创建分支的用户消息"); break; }
        const index = args ? messages.findIndex(item => item.entryId === args) : await selectPiOption(deps.dialogs, target, "选择分支起点", messages.map(item => `${item.entryId} ${item.text}`));
        if (index === undefined) break;
        if (index < 0) { await reply(ctx, target, "未找到对应的用户消息"); break; }
        const result = await service.fork(messages[index].entryId);
        if (!result.cancelled) markReplaced();
        await reply(ctx, target, result.cancelled ? "分支已取消" : "已从所选用户消息前创建新会话. 原消息未自动重放, 请发送接下来的任务");
        break;
      }
      case "import":
        if (!args) { await reply(ctx, target, "用法: /import 本机已有的会话.jsonl, 不接受 URL"); break; }
        const inputPath = await resolveLocalFileArgument(args, service.getInfo().workspace);
        if (await deps.dialogs.openConfirm(target, "导入并切换会话?", `${inputPath}\n会保留原 ID 和工作目录, 可能加载该项目的可信资源, 不自动执行历史任务`, { timeout: 60_000 })) {
          const result = await service.importSession(inputPath);
          if (!result.cancelled) markReplaced();
          await reply(ctx, target, result.cancelled ? "导入已取消" : "会话已导入, 未自动提交任务");
        }
        break;
      default: await reply(ctx, target, `/${name} 在当前 Telegram 适配层尚不可执行, 未提交模型`);
    }
    const after = service.getInfo();
    if (!replaced && (before.sessionId !== after.sessionId || before.sessionFile !== after.sessionFile)) markReplaced();
    if (replaced && name !== "new") await deps.surfaceDiagnostics?.(ctx, target, after);
    await deps.refresh(target, service);
  }

  return {
    chooseArguments(ctx: Context, target: PiSessionContext, service: PiSessionService, name: string, options: Array<{ value: string; label: string }>, selected: (value: string) => Promise<void>): void {
      if (deps.isBusy(target) || deps.dialogs.hasPending(target)) { void reply(ctx, target, "请先完成当前任务或选择").catch(() => {}); return; }
      const identity = service.getInfo();
      deps.begin(target);
      void (async () => {
        let value: string | undefined;
        try {
          const index = await selectPiOption(deps.dialogs, target, `/${name} 参数 (来自当前 Pi 扩展)`, options.map(item => item.label));
          if (index !== undefined) value = options[index].value;
        } finally { deps.end(target); }
        if (value !== undefined) {
          const current = service.getInfo();
          if (current.sessionId !== identity.sessionId || current.sessionFile !== identity.sessionFile || !(await service.listSlashCommands()).some(command => command.name === name)) {
            await reply(ctx, target, "会话或命令已变化, 请重新打开命令菜单"); return;
          }
          await selected(value);
        }
      })().catch(async () => { await reply(ctx, target, "参数选择未完成, 未自动重试"); }).catch(() => {});
    },
    async run(ctx: Context, target: PiSessionContext, name: string, commandText = `/${name}`): Promise<void> {
      const args = commandText.replace(/^\/[^\s]+/, "").trim();
      if (isPiLocalOnlyCommand(name)) {
        await reply(ctx, target, `/${name} 请在本机 Pi 中操作. Telegram 不收集登录密钥、不自动上传会话或授权项目, /quit 不会停止后台机器人. 可从统一入口打开随附 Pi, 不要求全局安装`);
        return;
      }
      if (name === "changelog") {
        const text = await readFile(path.join(PI_SDK_ROOT, "CHANGELOG.md"), "utf8").catch(() => "当前本地 SDK 未附带更新记录, 请在本机检查版本说明");
        const page = args ? Number(args) : 1;
        const pages = Math.ceil(text.length / 3000);
        if (!Number.isInteger(page) || page < 1 || page > pages) { await reply(ctx, target, `用法: /changelog 页码, 共 ${pages} 页`); return; }
        await reply(ctx, target, `Pi 更新记录 ${page}/${pages}\n${text.slice((page - 1) * 3000, page * 3000)}`);
        return;
      }
      if (name !== "sync" && (!PI_BUILTIN_NAMES.has(name) || !PI_TELEGRAM_ADAPTERS.has(name))) {
        await reply(ctx, target, `/${name} 尚未适配, 未提交模型`);
        return;
      }
      if (ctx.chat?.type === "private" && PI_SESSION_REPLACING_COMMANDS.has(name) && deps.isFixedWindow(target, ctx.me.id)) {
        await reply(ctx, target, "此窗口固定对应一个会话, 请回主聊天执行会话创建/导入/分支操作, 再通过 /resume 或 /sessions 打开窗口");
        return;
      }
      if (deps.isBusy(target) || deps.dialogs.hasPending(target)) { await reply(ctx, target, name === "new" ? "Cannot create new session while a prompt is running." : "当前任务或选择尚未结束, 请先完成或 /abort"); return; }
      deps.begin(target);
      // 不阻塞 Telegram 更新循环, 确认按钮、分页和 /abort 在命令运行中仍可处理
      void execute(ctx, target, name, args).catch(async () => {
        await reply(ctx, target, `/${name} 未完成确认, 操作可能已部分完成. 请先用 /session 检查状态或在本机检查设置. 不自动重试, 也不作为普通提示词执行`);
      }).catch(() => {}).finally(() => deps.end(target));
    },
  };
}
