import { renderCopyableQueuePages } from "./bot/queue-copy.js";
import { HealthMonitor } from "./health.js";
import { registerHealthControls } from "./bot/health-controls.js";
import { createRestartController, type RestartController } from "./bot/restart.js";
import { bindReplyCallbacks, createQuoteControls, withQuoteReplies } from "./bot/quote-replies.js";
import { createThinkingControls } from "./bot/thinking-controls.js";
import { createTaskNotificationControls } from "./bot/task-notification-controls.js";
import { isAutomaticTelegramUpdate } from "./bot/authorization-events.js";
import { shareConversationQueue, shareConversationState } from "./bot/conversation-queue.js";
import { createSessionBrowser } from "./bot/session-browser.js";
import { createSessionWindows } from "./bot/session-windows.js";
import { registerUnboundSessionWindowGuard } from "./bot/unbound-session-window.js";
import { createPiBuiltinCommandHandlers } from "./bot/pi-builtin-commands.js";
import { isPiBuiltinCommand, isPiLocalOnlyCommand } from "./pi-command-catalog.js";
import { createDocumentSender } from "./bot/outbound-document.js";
import { createPrivateHistoryTopics } from "./bot/private-history-topics.js";
import { createSessionHistory, createHistoryKeyboard } from "./bot/session-history.js";
import { activeSessionLabel } from "./bot/session-label.js";
import { isQueueTaskId, renderQueuePages } from "./bot/queue-view.js";
import { createAttachmentInbox, documentsPrompt } from "./bot/attachment-inbox.js";
import { DocumentTooLargeError, documentPrompt, downloadDocument } from "./bot/attachment-support.js";
import { readFile, unlink } from "node:fs/promises";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { autoRetry } from "@grammyjs/auto-retry";
import { Api as TelegramFileApi, Bot, type Context, InlineKeyboard } from "grammy";
import {
	COMMAND_MENU_CALLBACK_PREFIX,
	isStaleCallbackQueryError,
	logCallbackQueryError,
} from "./bot/callback-query-logging.js";
import { createBotChatState } from "./bot/chat-state.js";
import { createChatTaskRunner } from "./bot/chat-task-runner.js";
import {
	createCommandPickerHandlers,
	type PendingCommandPicker,
} from "./bot/command-picker.js";
import { createBasicCommandHandlers } from "./bot/commands/basic.js";
import { createContextCommandHandlers } from "./bot/commands/context.js";
import { createModelCommandHandlers } from "./bot/commands/model.js";
import { createSessionCommandHandlers } from "./bot/commands/sessions.js";
import { createTreeCommandHandlers } from "./bot/commands/tree.js";
import { createExtensionDialogManager } from "./bot/extension-dialogs.js";
import {
	appendKeyboardItems,
	KEYBOARD_PAGE_SIZE,
	type KeyboardItem,
	NOOP_PAGE_CALLBACK_DATA,
	paginateKeyboard,
} from "./bot/keyboard.js";
import {
	isMessageNotModifiedError,
	renderFailedText,
	renderPrefixedError,
	renderSessionInfoHTML,
	renderSessionInfoPlain,
} from "./bot/message-rendering.js";
import { createPromptHandler } from "./bot/prompt-handler.js";
import { startPromptInboxPolling } from "./bot/prompt-inbox.js";
import {
	buildChatScopedCommandSignature,
	buildChatScopedCommands,
	getTelepiNativeCommandMenu,
	normalizeSlashCommand,
	rewriteSlashCommandForTelegram,
	TELEPI_LOCAL_COMMAND_NAMES,
	type TelepiNativeCommandMenu,
} from "./bot/slash-command.js";
import {
	downloadTelegramFile,
	getTelegramTarget,
	safeEditMessage,
	safeReply,
	sendChatAction,
	sendTextMessage,
} from "./bot/telegram-transport.js";
import {
	type PendingTreeView,
	registerTreeCallbacks,
} from "./bot/tree-callbacks.js";
import type { TelePiConfig } from "./config.js";
import { formatError } from "./errors.js";
import { escapeHTML } from "./format.js";
import {
	getPiSessionContextKey,
	type PiSessionContext,
	type PiSessionInfo,
	type PiSessionModelOption,
	type PiSessionRegistry,
	type PiSessionService,
} from "./pi-session.js";
import { type TreeFilterMode, truncateText } from "./tree.js";
import { getVoiceBackendStatus, transcribeAudio } from "./voice.js";

const EDIT_DEBOUNCE_MS = 1500;
const TYPING_INTERVAL_MS = 4500;
const EXTENSION_UI_TIMEOUT_MS = 60_000;
const DEFAULT_IMAGE_PROMPT = "Please analyze this image.";

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".png": "image/png",
	".webp": "image/webp",
	".gif": "image/gif",
	".bmp": "image/bmp",
	".tiff": "image/tiff",
	".tif": "image/tiff",
	".heic": "image/heic",
	".heif": "image/heif",
};

type TelegramChatId = number | string;
type ContextKey = string;
type PendingThinkingPick = {
	levels: ThinkingLevel[];
	sessionId: string;
	model?: string;
};

function selectPhotoFileId(
	photos: Array<{ file_id: string; file_size?: number }> | undefined,
): string | undefined {
	if (!photos || photos.length === 0) {
		return undefined;
	}

	let selected = photos[photos.length - 1];
	for (const candidate of photos) {
		if (
			candidate.file_size !== undefined &&
			(selected.file_size === undefined ||
				candidate.file_size > selected.file_size)
		) {
			selected = candidate;
		}
	}

	return selected?.file_id;
}

function resolveImageMimeType(
	filePath: string,
	explicitMimeType?: string,
): string {
	const normalizedMimeType = explicitMimeType?.trim().toLowerCase();
	if (normalizedMimeType?.startsWith("image/")) {
		return normalizedMimeType;
	}

	const extensionIndex = filePath.lastIndexOf(".");
	const extension =
		extensionIndex >= 0 ? filePath.slice(extensionIndex).toLowerCase() : "";
	return IMAGE_MIME_BY_EXTENSION[extension] ?? "image/jpeg";
}

export function createBot(
	config: TelePiConfig,
	sessionRegistry: PiSessionRegistry,
	restart: RestartController = createRestartController({ allowedUserIds: config.telegramAllowedUserIdSet }),
	health = new HealthMonitor(),
): Bot<Context> {
	const bot = new Bot<Context>(config.telegramBotToken, { client: { apiRoot: config.telegramApiRoot } });
	bot.api.config.use(async (previous, method, payload, signal) => {
		health.apiStart(method);
		try {
			const result = await previous(method, payload, signal);
			health.apiResult(method, result.ok ? undefined : result);
			return result;
		} catch (error) { health.apiResult(method, error); throw error; }
	});
	bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 10 }));

	const chatState = createBotChatState();

	const pendingSessionPicks = new Map<
		ContextKey,
		Array<{ path: string; cwd: string }>
	>();
	const pendingSessionButtons = new Map<ContextKey, KeyboardItem[]>();
	const pendingWorkspacePicks = new Map<ContextKey, string[]>();
	const pendingWorkspaceButtons = new Map<ContextKey, KeyboardItem[]>();
	const pendingModelPicks = new Map<ContextKey, PiSessionModelOption[]>();
	const pendingModelButtons = new Map<ContextKey, KeyboardItem[]>();
	const pendingModelExtraButtons = new Map<ContextKey, KeyboardItem[]>();
	const pendingThinkingPicks = new Map<ContextKey, PendingThinkingPick>();
	const pendingTreeNavs = new Map<ContextKey, string>();
	const pendingTreeViews = new Map<ContextKey, PendingTreeView>();
	const pendingBranchButtons = new Map<ContextKey, KeyboardItem[]>();
	const pendingCommandPickers = new Map<ContextKey, PendingCommandPicker>();
	const pendingCommandMenus = new Map<
		ContextKey,
		Map<string, { commandText: string }>
	>();
	const surfacedStartupErrorSignatures = new Map<ContextKey, string>();
	const chatScopedCommandSignatures = new Map<TelegramChatId, string>();
	let nextCommandMenuToken = 0;

	// telepi-windows-native-chat-v1: SDK 身份和队列归源, 回复目标保持原 Telegram 话题
	let resolveConversationTarget: (target: PiSessionContext) => PiSessionContext | undefined = target => target;
	const getContextKey = (target: PiSessionContext): ContextKey =>
		getPiSessionContextKey(resolveConversationTarget(target) ?? target);
	const getExistingSession = (target: PiSessionContext): PiSessionService | undefined => {
		const source = resolveConversationTarget(target);
		const service = source ? sessionRegistry.get(source) : undefined;
		if (source && service?.hasActiveSession()) health.model(source, service.getInfo().model);
		return service;
	};
	const getOrCreateSession = async (target: PiSessionContext): Promise<PiSessionService> => {
		const source = resolveConversationTarget(target);
		if (!source) throw new Error("绑定的原会话未恢复或已切换, 未创建新会话");
		const service = await sessionRegistry.getOrCreate(source);
		health.model(source, service.getInfo().model);
		return service;
	};

	const extensionDialogs = createExtensionDialogManager({
		getContextKey,
		sendTextMessage: (target, text, options) =>
			sendTextMessage(bot.api, target, text, options),
		editMessage: (target, messageId, text, options) =>
			safeEditMessage(bot, target, messageId, text, options),
		defaultTimeoutMs: EXTENSION_UI_TIMEOUT_MS,
	});

	const answerCallbackQuerySafely = async (
		ctx: Context,
		options?: Parameters<Context["answerCallbackQuery"]>[0],
		logOptions?: { source?: string },
	): Promise<void> => {
		const responseText =
			typeof options === "object" && options !== null && "text" in options
				? options.text
				: undefined;

		try {
			await ctx.answerCallbackQuery(options);
		} catch (error) {
			logCallbackQueryError(ctx, error, {
				phase: "answer",
				source: logOptions?.source,
				responseText,
			});
		}
	};

	const buildKeyboard = (
		items: KeyboardItem[],
		page: number,
		prefix: string,
		extraItems: KeyboardItem[] = [],
	): InlineKeyboard => {
		const { keyboard } = paginateKeyboard(items, page, prefix);
		return appendKeyboardItems(keyboard, extraItems);
	};

	const syncChatScopedCommands = async (
		target: PiSessionContext,
		slashCommands: SlashCommandInfo[],
	): Promise<void> => {
		const commands = buildChatScopedCommands(slashCommands);
		const signature = buildChatScopedCommandSignature(commands);
		const previousSignature = chatScopedCommandSignatures.get(target.chatId);
		if (signature === previousSignature) {
			return;
		}

		// Telegram command scopes are chat-scoped, not topic-scoped, so messageThreadId
		// is intentionally ignored here. In forum chats, the most recently synced topic wins.
		await bot.api.setMyCommands(commands, {
			scope: {
				type: "chat",
				chat_id: target.chatId,
			},
		});
		chatScopedCommandSignatures.set(target.chatId, signature);
	};

	const refreshChatScopedCommands = async (
		target: PiSessionContext,
		piSession: PiSessionService,
	): Promise<void> => {
		try {
			const slashCommands = await piSession.listSlashCommands();
			await syncChatScopedCommands(target, slashCommands);
		} catch (error) {
			console.error("Failed to sync chat-scoped Telegram commands", error);
		}
	};

	const setPendingTreeView = (
		contextKey: ContextKey,
		mode: TreeFilterMode,
	): void => {
		pendingTreeViews.set(contextKey, { mode });
	};

	const clearPendingTreeView = (contextKey: ContextKey): void => {
		pendingTreeViews.delete(contextKey);
	};

	const buildTreeKeyboard = (items: KeyboardItem[]): InlineKeyboard => {
		const keyboard = new InlineKeyboard();
		const navButtons = items.filter((button) =>
			button.callbackData.startsWith("tree_nav_"),
		);
		const pageButtons = items.filter(
			(button) =>
				button.callbackData === NOOP_PAGE_CALLBACK_DATA ||
				button.callbackData.startsWith("tree_page_"),
		);
		const filterButtons = items.filter((button) =>
			button.callbackData.startsWith("tree_mode_"),
		);

		for (const button of navButtons) {
			keyboard.text(button.label, button.callbackData).row();
		}

		if (pageButtons.length > 0) {
			for (const button of pageButtons) {
				keyboard.text(button.label, button.callbackData);
			}
			keyboard.row();
		}

		if (filterButtons.length > 0) {
			for (const button of filterButtons) {
				keyboard.text(button.label, button.callbackData);
			}
			keyboard.row();
		}

		return keyboard;
	};

	const createCommandMenuToken = (): string => {
		nextCommandMenuToken += 1;
		return nextCommandMenuToken.toString(36);
	};

	const openNativeCommandMenu = async (
		ctx: Context,
		target: PiSessionContext,
		menu: TelepiNativeCommandMenu,
	): Promise<void> => {
		const contextKey = getContextKey(target);
		const keyboard = new InlineKeyboard();
		const actions = new Map<string, { commandText: string }>();

		menu.entries.forEach((entry, index) => {
			const token = createCommandMenuToken();
			actions.set(token, {
				commandText: entry.commandText,
			});
			keyboard.text(entry.label, `${COMMAND_MENU_CALLBACK_PREFIX}${token}`);
			if (index % 2 === 1 && index < menu.entries.length - 1) {
				keyboard.row();
			}
		});

		pendingCommandMenus.set(contextKey, actions);

		await safeReply(
			ctx,
			`<b>${escapeHTML(menu.title)}</b>\n请选择要执行的命令:`,
			{
				fallbackText: `${menu.title}\n请选择要执行的命令:`,
				replyMarkup: keyboard,
			},
			target,
		);
	};

	const clearContextPickers = (contextKey: ContextKey): void => {
		pendingSessionPicks.delete(contextKey);
		pendingSessionButtons.delete(contextKey);
		pendingWorkspacePicks.delete(contextKey);
		pendingWorkspaceButtons.delete(contextKey);
		pendingModelPicks.delete(contextKey);
		pendingModelButtons.delete(contextKey);
		pendingModelExtraButtons.delete(contextKey);
		pendingThinkingPicks.delete(contextKey);
		pendingTreeNavs.delete(contextKey);
		pendingTreeViews.delete(contextKey);
		pendingBranchButtons.delete(contextKey);
		pendingCommandPickers.delete(contextKey);
		pendingCommandMenus.delete(contextKey);
		surfacedStartupErrorSignatures.delete(contextKey);
	};

	const clearContextPromptMemory = (target: PiSessionContext): void => {
		chatState.clearPromptMemory(target);
	};

	const surfaceStartupErrorDiagnostics = async (
		ctx: Context,
		target: PiSessionContext,
		info: PiSessionInfo,
	): Promise<void> => {
		const contextKey = getContextKey(target);
		const errors =
			info.diagnostics?.filter((diagnostic) => diagnostic.type === "error") ??
			[];
		if (errors.length === 0) {
			surfacedStartupErrorSignatures.delete(contextKey);
			return;
		}

		const signature = `${info.sessionId}:${errors.map((diagnostic) => diagnostic.message).join("\n")}`;
		if (surfacedStartupErrorSignatures.get(contextKey) === signature) {
			return;
		}

		surfacedStartupErrorSignatures.set(contextKey, signature);
		const plainText = [
			"Session startup issues:",
			...errors.map((diagnostic) => `- ${diagnostic.message}`),
		].join("\n");
		const html = [
			"<b>Session startup issues:</b>",
			...errors.map((diagnostic) => `• ${escapeHTML(diagnostic.message)}`),
		].join("\n");
		await safeReply(ctx, html, { fallbackText: plainText }, target);
	};

	const isBusy = (target: PiSessionContext): boolean => {
		const piSession = getExistingSession(target);
		return chatState.isLocallyBusy(resolveConversationTarget(target) ?? target) || piSession?.isStreaming() === true;
	};

	const sendBusyReply = async (ctx: Context): Promise<void> => {
		const target = getTelegramTarget(ctx);
		const pendingDialogKind = target
			? extensionDialogs.getPendingKind(target)
			: undefined;
		const message =
			pendingDialogKind === "input"
				? "Please answer the pending prompt above or use /abort."
				: pendingDialogKind
					? "Please answer the pending dialog above."
					: "Still working on previous message...";
		await safeReply(
			ctx,
			escapeHTML(message),
			{
				fallbackText: message,
			},
			target,
		);
	};

	const ensureActiveSession = async (
		ctx: Context,
		target: PiSessionContext,
	): Promise<PiSessionService | undefined> => {
		const existing = getExistingSession(target);
		const hadActiveSession = existing?.hasActiveSession() === true;
		if (hadActiveSession) {
			return existing;
		}

		try {
			const piSession = existing ?? (await getOrCreateSession(target));
			if (!piSession.hasActiveSession()) {
				await piSession.newSession();
			}
			await surfaceStartupErrorDiagnostics(ctx, target, piSession.getInfo());
			return piSession;
		} catch (error) {
			const failure = renderPrefixedError("Failed to create session", error);
			await safeReply(
				ctx,
				failure.text,
				{
					fallbackText: failure.fallbackText,
					parseMode: failure.parseMode,
				},
				target,
			);
			return undefined;
		}
	};

	const handlePageCallback = (
		pattern: RegExp,
		prefix: string,
		buttonsMap: Map<ContextKey, KeyboardItem[]>,
		expiredMessage: string,
		extraButtonsMap?: Map<ContextKey, KeyboardItem[]>,
	): void => {
		bot.callbackQuery(pattern, async (ctx) => {
			const target = getTelegramTarget(ctx);
			const messageId = ctx.callbackQuery.message?.message_id;
			const page = Number.parseInt(ctx.match?.[1] ?? "", 10);

			if (!target || !messageId || Number.isNaN(page)) {
				return;
			}

			const contextKey = getContextKey(target);
			const buttons = buttonsMap.get(contextKey);
			if (!buttons) {
				await ctx.answerCallbackQuery({ text: expiredMessage });
				return;
			}

			await ctx.answerCallbackQuery();

			try {
				const keyboard = buildKeyboard(
					buttons,
					page,
					prefix,
					extraButtonsMap?.get(contextKey) ?? [],
				);
				await bot.api.editMessageReplyMarkup(target.chatId, messageId, {
					reply_markup: keyboard,
				});
			} catch (error) {
				if (!isMessageNotModifiedError(error)) {
					console.error(`Failed to update ${prefix} keyboard page`, error);
				}
			}
		});
	};

	bot.use(async (ctx, next) => {
		// telepi-windows-auth-events-v1: 自动话题事件不参与用户权限提示, 白名单仍校验真实操作
		if (isAutomaticTelegramUpdate(ctx)) return;
		const fromId = ctx.from?.id;
		if (!fromId || !config.telegramAllowedUserIdSet.has(fromId)) {
			if (ctx.callbackQuery) {
				await ctx.answerCallbackQuery({ text: "Unauthorized" }).catch(() => {});
			} else if (ctx.chat) {
				await safeReply(ctx, escapeHTML("Unauthorized"), {
					fallbackText: "Unauthorized",
				});
			}
			return;
		}

		health.received();
		await next();
	});

	const quoteControls = createQuoteControls(bot);
	const healthControls = registerHealthControls(bot, health, { getSession: getExistingSession, isBusy });

	// 重启是白名单内的固定运维命令, 先于会话路由注册, 不创建 SDK 会话或调用模型
	restart.register(bot);

	// 独立窗口模式中先核对关联, 防止丢失映射的旧话题被当成新模型会话
	registerUnboundSessionWindowGuard(bot, {
		enabled: process.env.TELEPI_HISTORY_TOPICS === "1",
		isAssociated: (target, botId) => sessionWindows.hasBinding(target, botId)
			|| privateHistoryTopics.hasBinding(target, botId)
			|| sessionRegistry.get(target)?.hasActiveSession() === true,
	});

	// telepi-windows-task-notifications-v2: 白名单之后注册通知开关, 不进入模型或任务队列
	const thinkingControls = createThinkingControls(bot);
	const taskNotificationControls = createTaskNotificationControls(bot, undefined, target => getExistingSession(target)?.getInfo().sessionId, (ctx, target) => sessionWindows.showNotification(ctx, target.threadId, target.sessionKey, target.refresh));
	// telepi-windows-session-windows-v1: 列表与各聊天分离, 聊天窗口独占自己的会话
	const sessionWindows = createSessionWindows({
		bot, enabled: process.env.TELEPI_HISTORY_TOPICS === "1", showThinking: thinkingControls.enabled,
		getExistingSession: target => sessionRegistry.get(target),
		getOrCreateSession: target => sessionRegistry.getOrCreate(target),
		isBusy,
		activate: async (target, item) => {
			let service = sessionRegistry.claimSession(target, item.id, item.path, source => {
				if (isBusy(source)) return false;
				clearContextPickers(getContextKey(source));
				clearContextPromptMemory(source);
				return true;
			});
			if (!service) {
				service = await sessionRegistry.getOrCreate(target);
				const info = await service.switchSession(item.path, item.cwd);
				if (info.cancelled) { sessionRegistry.remove(target); throw new Error("会话打开已取消"); }
			}
			await refreshChatScopedCommands(target, service);
			return service;
		},
	});
	const stopBeforeSessionWindows = bot.stop.bind(bot);
	bot.stop = async () => {
		sessionWindows.close();
		await stopBeforeSessionWindows();
	};

	// telepi-windows-private-history-v1: 授权后拦截只读话题, 不让输入进入模型/附件队列
	const privateHistoryTopics = createPrivateHistoryTopics({
		bot, getExistingSession, enabled: process.env.TELEPI_HISTORY_TOPICS === "1", showThinking: thinkingControls.enabled,
	});
	const stopBeforePrivateHistory = bot.stop.bind(bot);
	bot.stop = async () => {
		privateHistoryTopics.close();
		await stopBeforePrivateHistory();
	};

	const chatTaskRunner = createChatTaskRunner({
		beginProcessing: (target, promptText) => {
			health.begin(target);
			chatState.beginProcessing(target, promptText);
		},
		endProcessing: (target) => { health.end(target); chatState.endProcessing(target); },
		onQueueChanged: (target, count) => health.queue(target, count),
		onTaskError: (error, target, promptText) => {
			health.fail(target, "task_error");
			console.error(
				"Detached prompt task failed",
				JSON.stringify({
					contextKey: getPiSessionContextKey(target),
					promptText,
					error: formatError(error),
				}),
			);
		},
	});

	resolveConversationTarget = target => privateHistoryTopics.resolveTarget(target);
	health.setTargetResolver(target => resolveConversationTarget(target) ?? target);
	Object.assign(chatTaskRunner, shareConversationQueue(chatTaskRunner, target => resolveConversationTarget(target)));
	Object.assign(chatState, shareConversationState(chatState, target => resolveConversationTarget(target)));

	const handleUserPrompt = createPromptHandler({
		health,
		telegramApiRoot: config.telegramApiRoot,
		bot,
		toolVerbosity: config.toolVerbosity,
		editDebounceMs: EDIT_DEBOUNCE_MS,
		typingIntervalMs: TYPING_INTERVAL_MS,
		isBusy,
		taskRunner: chatTaskRunner,
		ensureActiveSession,
		syncChatScopedCommands,
		refreshChatScopedCommands,
		extensionDialogs,
		sendBusyReply,
		sendCompletion: taskNotificationControls.send,
		showThinking: thinkingControls.enabled,
		canReplaceSession: target => !isFixedWindow(target, bot.botInfo?.id ?? 0),
		onSessionReplaced: target => { clearContextPickers(getContextKey(target)); clearContextPromptMemory(target); },
	});

	if (config.promptInboxDir) {
		const target: PiSessionContext = {
			chatId: config.telegramAllowedUserIds[0],
		};
		const stopPromptInboxPolling = startPromptInboxPolling({
			inboxDir: config.promptInboxDir,
			intervalMs: config.promptInboxIntervalMs,
			target,
			isBusy,
			handlePrompt: async (promptTarget, prompt) =>
				await handleUserPrompt(
					{ api: bot.api } as Context,
					promptTarget,
					prompt,
				),
			onError: (error) => {
				console.error("Prompt inbox polling failed", error);
			},
		});
		const stopBot = bot.stop.bind(bot);
		bot.stop = (
			...args: Parameters<typeof bot.stop>
		): ReturnType<typeof bot.stop> => {
			stopPromptInboxPolling();
			return stopBot(...args);
		};
	}

	const commandPickerHandlers = createCommandPickerHandlers({
		bot,
		pendingCommandPickers,
		getTelegramTarget,
		getContextKey,
		getOrCreateSession,
		syncChatScopedCommands,
		isBusy,
		handleUserPrompt,
		runTelePiPickerCommand,
		runPiResourceCommand,
		safeReply,
		safeEditMessage: (target, messageId, text, options) =>
			safeEditMessage(bot, target, messageId, text, options),
		sendTextMessage: (ctx, target, text, options) =>
			sendTextMessage(ctx.api, target, text, options),
	});
	const { openCommandPicker } = commandPickerHandlers;

	const basicCommandHandlers = createBasicCommandHandlers({
		sessionRegistry,
		getExistingSession,
		getOrCreateSession,
		refreshChatScopedCommands,
		openCommandPicker,
		handleUserPrompt,
		getLastPrompt: (target) => chatState.getLastPrompt(target),
		extensionDialogs,
		getVoiceBackendStatus,
		safeReply,
	});
	const {
		handleStartCommand,
		handleHelpCommand,
		handleCommandsCommand,
		handleAbortCommand,
		handleSessionCommand,
		handleRetryCommand,
	} = basicCommandHandlers;

	const contextCommandHandlers = createContextCommandHandlers({
		getExistingSession,
		safeReply,
	});
	const { handleContextCommand } = contextCommandHandlers;

	const showSwitchedHistory = async (ctx: Context, target: PiSessionContext) => {
		await sessionHistory.show(ctx, target);
		await privateHistoryTopics.show(ctx);
	};
	const sessionCommandHandlers = createSessionCommandHandlers({
		showSwitchedHistory,
		getContextKey,
		getOrCreateSession,
		getExistingSession,
		isBusy,
		beginSwitching: (target) => chatState.beginSwitching(target),
		endSwitching: (target) => chatState.endSwitching(target),
		buildKeyboard,
		clearContextPickers,
		clearContextPromptMemory,
		refreshChatScopedCommands,
		syncChatScopedCommands,
		setChatCommandSignature: (chatId, signature) => {
			if (signature === undefined) {
				chatScopedCommandSignatures.delete(chatId);
			} else {
				chatScopedCommandSignatures.set(chatId, signature);
			}
		},
		removeSession: (target) => sessionRegistry.remove(target),
		pendingSessionPicks,
		pendingSessionButtons,
		pendingWorkspacePicks,
		pendingWorkspaceButtons,
		safeReply,
		surfaceStartupErrorDiagnostics,
	});
	const { handleSessionsCommand, handleNewCommand, handleHandbackCommand } =
		sessionCommandHandlers;

	const sessionBrowser = process.env.TELEPI_HISTORY_TOPICS === "1" ? createSessionBrowser({
		bot, getOrCreateSession, isBusy,
		listTarget: (ctx, target) => sessionWindows.listTarget(ctx, target),
		isListTarget: target => sessionWindows.isListTarget(target),
		itemUrl: (ctx, item) => sessionWindows.entryUrl(ctx, item),
		select: async (ctx, target, item, refreshHistory) => {
			if (ctx.chat?.type === "private") return await sessionWindows.open(ctx, item, refreshHistory);
			else await handleSessionsCommand(ctx, target, "/sessions " + item.path);
		},
	}) : undefined;

	const modelCommandHandlers = createModelCommandHandlers({
		getContextKey,
		getExistingSession,
		getOrCreateSession,
		isBusy,
		refreshChatScopedCommands,
		pendingModelPicks,
		pendingModelButtons,
		pendingModelExtraButtons,
		buildKeyboard,
		safeReply,
		safeEditMessage: (target, messageId, text, options) =>
			safeEditMessage(bot, target, messageId, text, options),
		surfaceStartupErrorDiagnostics,
	});
	const { renderModelPicker, handleModelCommand } = modelCommandHandlers;

	const treeCommandHandlers = createTreeCommandHandlers({
		getContextKey,
		getExistingSession,
		isBusy,
		pendingTreeNavs,
		pendingBranchButtons,
		clearPendingTreeView,
		setPendingTreeView,
		buildTreeKeyboard,
		buildKeyboard,
		safeReply,
	});
	const {
		collectLabelsMap,
		handleTreeCommand,
		handleBranchCommand,
		handleLabelCommand,
	} = treeCommandHandlers;

	const handleThinkingCommand = async (
		ctx: Context,
		target: PiSessionContext,
		commandText?: string,
	): Promise<void> => {
		const piSession = await ensureActiveSession(ctx, target);
		if (!piSession) return;

		const levels = piSession.getThinkingLevels();
		if (levels.length === 0) {
			await safeReply(
				ctx,
				"No thinking levels available for the current model.",
				{ fallbackText: "No thinking levels available for the current model." },
				target,
			);
			return;
		}

		const requested = (commandText ?? ctx.message?.text ?? "/thinking").replace(/^\/thinking(?:@[A-Za-z0-9_]+)?(?:\s|$)/, "").trim();
		if (requested) {
			const level = levels.find(item => item === requested);
			if (!level) { await safeReply(ctx, `当前模型支持: ${levels.join(", ")}`, undefined, target); return; }
			if (isBusy(target)) { await safeReply(ctx, "当前任务尚未结束, 未修改思考级别", undefined, target); return; }
			piSession.setThinkingLevel(level);
			pendingThinkingPicks.delete(getContextKey(target));
			await safeReply(ctx, `Thinking level: ${level}`, undefined, target);
			return;
		}
		const current = piSession.getThinkingLevel();
		const chatTopicKey = getContextKey(target);
		const { sessionId, model } = piSession.getInfo();
		pendingThinkingPicks.set(chatTopicKey, { levels, sessionId, model });
		const keyboard = new InlineKeyboard();
		levels.forEach((level, index) => {
			keyboard.text(
				`${level === current ? "✅ " : ""}${level}`,
				`thinking_${index}`,
			);
			if (index % 2 === 1) keyboard.row();
		});
		await safeReply(
			ctx,
			`<b>Select a thinking level</b>\nCurrent: <code>${escapeHTML(current)}</code>`,
			{
				fallbackText: `Select a thinking level\nCurrent: ${current}`,
				replyMarkup: keyboard,
			},
			target,
		);
	};

	const isFixedWindow = (target: PiSessionContext, botId: number) => target.messageThreadId !== undefined
		&& ((sessionWindows.hasBinding(target, botId) && !sessionWindows.isListTarget(target)) || privateHistoryTopics.hasBinding(target, botId));
	const piBuiltinCommands = createPiBuiltinCommandHandlers({
		getOrCreateSession, getExistingSession, isBusy, isFixedWindow, dialogs: extensionDialogs,
		begin: target => chatState.beginSwitching(target),
		end: target => chatState.endSwitching(target),
		reply: (ctx, target, text) => safeReply(ctx, escapeHTML(text), { fallbackText: text }, target),
		refresh: (target, service) => refreshChatScopedCommands(target, service),
		onSessionReplaced: target => { clearContextPickers(getContextKey(target)); clearContextPromptMemory(target); },
		surfaceDiagnostics: surfaceStartupErrorDiagnostics,
		sendFile: async (target, file) => { await createDocumentSender(withQuoteReplies(new TelegramFileApi(bot.token, { timeoutSeconds: 60, apiRoot: config.telegramApiRoot })), target)(file); },
	});

	async function runTelePiPickerCommand(
		ctx: Context,
		target: PiSessionContext,
		command: string,
	): Promise<void> {
		if (ctx.chat?.type === "private" && ["new", "tree", "handback"].includes(command) && isFixedWindow(target, ctx.me.id)) {
			await safeReply(ctx, "此窗口固定对应一个会话, 请回主聊天操作, 再通过 /resume 或 /sessions 打开窗口", undefined, target);
			return;
		}
		switch (command) {
			case "start":
				await handleStartCommand(ctx, target);
				return;
			case "health":
				await healthControls.show(ctx, target);
				return;
			case "help":
				await handleHelpCommand(ctx, target);
				return;
			case "abort":
				chatTaskRunner.clearPending(target, true);
				await handleAbortCommand(ctx, target);
				return;
			case "session":
				await handleSessionCommand(ctx, target);
				return;
			case "sessions":
			case "resume":
				if (sessionBrowser) await sessionBrowser.open(ctx);
				else await handleSessionsCommand(ctx, target, "/sessions");
				return;
			case "new":
				await piBuiltinCommands.run(ctx, target, "new");
				return;
			case "handback":
				await handleHandbackCommand(ctx, target);
				return;
			case "context":
				await handleContextCommand(ctx, target);
				return;
			case "model":
				await handleModelCommand(ctx, target);
				return;
			case "thinking":
				await handleThinkingCommand(ctx, target);
				return;
			case "tree":
				await handleTreeCommand(ctx, target, "/tree");
				return;
			case "branch":
				await safeReply(
					ctx,
					escapeHTML("Use /branch <entry-id> with an ID from /tree."),
					{
						fallbackText: "Use /branch <entry-id> with an ID from /tree.",
					},
					target,
				);
				return;
			case "label":
				await handleLabelCommand(ctx, target, "/label");
				return;
			case "retry":
				await handleRetryCommand(ctx, target);
				return;
			case "queue":
				await showMessageQueue(ctx, target);
				return;
			case "clearqueue":
				await clearMessageQueue(ctx, target);
				return;
			case "removequeue":
				await removeMessageQueue(ctx, target, "");
				return;
			case "cancelattachments":
				await safeReply(ctx, `已取消当前聊天/话题中 ${attachmentInbox.clear(target)} 个待处理附件. 已保存文件保留, 已开始的模型任务请使用 /abort 停止`);
				return;
			case "history":
				await sessionHistory.show(ctx, target);
				return;
			case "thoughts":
				await thinkingControls.show(ctx, target);
				return;
			case "quote":
				await quoteControls.show(ctx, target);
				return;
			case "scoped_models":
				await piBuiltinCommands.run(ctx, target, "scoped-models");
				return;
			case "notifications":
				await taskNotificationControls.showPanel(target.chatId, getExistingSession(target)?.getInfo().sessionId);
				return;
			default:
				await piBuiltinCommands.run(ctx, target, command);
				return;
		}
	}

	bot.command("start", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		await handleStartCommand(ctx, target);
	});

	bot.command("help", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		await handleHelpCommand(ctx, target);
	});

	bot.command("commands", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		await handleCommandsCommand(ctx, target);
	});

	bot.command("abort", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		chatTaskRunner.clearPending(target, true);
		await handleAbortCommand(ctx, target);
	});

	bot.command("session", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		await handleSessionCommand(ctx, target);
	});

	bot.command(["sessions", "switch", "resume"], async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		await handleSessionsCommand(ctx, target);
	});

	bot.command("sync", async ctx => {
		const target = getTelegramTarget(ctx);
		if (target) await piBuiltinCommands.run(ctx, target, "sync", ctx.message?.text ?? "/sync");
	});

	bot.command("new", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		if (String(ctx.match ?? "").trim() === "--workspace") await handleNewCommand(ctx, target);
		else await piBuiltinCommands.run(ctx, target, "new", ctx.message?.text ?? "/new");
	});

	bot.command("handback", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		await handleHandbackCommand(ctx, target);
	});

	bot.command("context", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		await handleContextCommand(ctx, target);
	});

	bot.command("model", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		await handleModelCommand(ctx, target);
	});

	bot.command("scoped_models", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (target) await piBuiltinCommands.run(ctx, target, "scoped-models", `/scoped-models ${String(ctx.match ?? "")}`);
	});

	bot.command("thinking", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) return;
		await handleThinkingCommand(ctx, target);
	});

	bot.command("tree", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		await handleTreeCommand(ctx, target);
	});

	bot.command("branch", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		await handleBranchCommand(ctx, target);
	});

	bot.command("label", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		await handleLabelCommand(ctx, target);
	});

	bot.command("retry", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		await handleRetryCommand(ctx, target);
	});

	bot.callbackQuery("pi_abort", async (ctx) => {
		const target = getTelegramTarget(ctx);
		await ctx.answerCallbackQuery({ text: "Aborting..." });
		if (!target) {
			return;
		}

		chatTaskRunner.clearPending(target, true);
		await getExistingSession(target)?.abort();
	});

	bot.callbackQuery(NOOP_PAGE_CALLBACK_DATA, async (ctx) => {
		await ctx.answerCallbackQuery();
	});

	bot.callbackQuery(/^ui_sel_([a-z0-9]+)_(\d+)$/, async (ctx) => {
		const target = getTelegramTarget(ctx);
		const dialogId = ctx.match?.[1];
		const optionIndex = Number.parseInt(ctx.match?.[2] ?? "", 10);
		if (!target || !dialogId || Number.isNaN(optionIndex)) {
			return;
		}

		const result = await extensionDialogs.resolveSelect(
			target,
			dialogId,
			ctx.callbackQuery.message?.message_id,
			optionIndex,
		);
		await answerCallbackQuerySafely(
			ctx,
			{ text: result.callbackText },
			{ source: "extension.select" },
		);
		await result.afterAnswer?.();
	});

	bot.callbackQuery(/^ui_cfm_([a-z0-9]+)_(yes|no)$/, async (ctx) => {
		const target = getTelegramTarget(ctx);
		const dialogId = ctx.match?.[1];
		const answer = ctx.match?.[2];
		if (!target || !dialogId || !answer) {
			return;
		}

		const result = await extensionDialogs.resolveConfirm(
			target,
			dialogId,
			ctx.callbackQuery.message?.message_id,
			answer === "yes",
		);
		await answerCallbackQuerySafely(
			ctx,
			{ text: result.callbackText },
			{ source: "extension.confirm" },
		);
		await result.afterAnswer?.();
	});

	bot.callbackQuery(/^ui_x_([a-z0-9]+)$/, async (ctx) => {
		const target = getTelegramTarget(ctx);
		const dialogId = ctx.match?.[1];
		if (!target || !dialogId) {
			return;
		}

		const result = await extensionDialogs.resolveCancel(
			target,
			dialogId,
			ctx.callbackQuery.message?.message_id,
		);
		await answerCallbackQuerySafely(
			ctx,
			{ text: result.callbackText },
			{ source: "extension.cancel" },
		);
		await result.afterAnswer?.();
	});

	bot.callbackQuery(/^cmdm_([a-z0-9]+)$/, async (ctx) => {
		const target = getTelegramTarget(ctx);
		const token = ctx.match?.[1];
		const logOptions = { source: "native.command-menu" };
		if (!token) {
			await answerCallbackQuerySafely(ctx, undefined, logOptions);
			return;
		}

		if (!target) {
			await answerCallbackQuerySafely(ctx, undefined, logOptions);
			return;
		}

		const contextKey = getContextKey(target);
		const action = pendingCommandMenus.get(contextKey)?.get(token);
		if (!action) {
			await answerCallbackQuerySafely(
				ctx,
				{ text: "Expired, run the slash command again" },
				logOptions,
			);
			return;
		}

		if (isBusy(target)) {
			await answerCallbackQuerySafely(
				ctx,
				{ text: "Wait for the current prompt to finish" },
				logOptions,
			);
			return;
		}

		await answerCallbackQuerySafely(
			ctx,
			{ text: `Running ${action.commandText}` },
			logOptions,
		);
		await runPiResourceCommand(ctx, target, action.commandText);
	});

	handlePageCallback(
		/^switch_page_(\d+)$/,
		"switch",
		pendingSessionButtons,
		"Expired, run /sessions again",
	);
	handlePageCallback(
		/^newws_page_(\d+)$/,
		"newws",
		pendingWorkspaceButtons,
		"Expired, run /new again",
	);
	handlePageCallback(
		/^model_page_(\d+)$/,
		"model",
		pendingModelButtons,
		"Expired, run /model again",
		pendingModelExtraButtons,
	);
	handlePageCallback(
		/^branch_page_(\d+)$/,
		"branch",
		pendingBranchButtons,
		"Expired, run /branch again",
	);

	registerTreeCallbacks({
		bot,
		getTelegramTarget,
		getContextKey,
		getExistingSession,
		isBusy,
		beginSwitching: (target) => chatState.beginSwitching(target),
		endSwitching: (target) => chatState.endSwitching(target),
		pendingTreeViews,
		pendingTreeNavs,
		pendingBranchButtons,
		setPendingTreeView,
		clearPendingTreeView,
		buildTreeKeyboard,
		buildKeyboard,
		collectLabelsMap,
		safeReply,
		safeEditMessage: (target, messageId, text, options) =>
			safeEditMessage(bot, target, messageId, text, options),
	});

	bot.callbackQuery(/^switch_(\d+)$/, async (ctx) => {
		const target = getTelegramTarget(ctx);
		const messageId = ctx.callbackQuery.message?.message_id;
		const index = Number.parseInt(ctx.match?.[1] ?? "", 10);

		if (!target || Number.isNaN(index)) {
			return;
		}

		const contextKey = getContextKey(target);
		const sessions = pendingSessionPicks.get(contextKey);
		if (!sessions || !sessions[index]) {
			await ctx.answerCallbackQuery({
				text: "Session expired, run /sessions again",
			});
			return;
		}

		if (isBusy(target)) {
			await ctx.answerCallbackQuery({
				text: "Wait for the current prompt to finish",
			});
			return;
		}

		const piSession = await getOrCreateSession(target);
		await ctx.answerCallbackQuery({ text: "Switching..." });
		pendingSessionPicks.delete(contextKey);
		pendingSessionButtons.delete(contextKey);

		chatState.beginSwitching(target);
		try {
			const resolvedSession = await piSession.resolveSessionReference(
				sessions[index].path,
			);
			const info = await piSession.switchSession(
				resolvedSession.path,
				resolvedSession.cwd,
			);
			if (info.cancelled) {
				const cancelledText = "Session switch was cancelled.";
				if (messageId) {
					await safeEditMessage(
						bot,
						target,
						messageId,
						escapeHTML(cancelledText),
						{
							fallbackText: cancelledText,
						},
					);
					return;
				}

				await safeReply(
					ctx,
					escapeHTML(cancelledText),
					{ fallbackText: cancelledText },
					target,
				);
				return;
			}

			await refreshChatScopedCommands(target, piSession);
			clearPendingTreeView(contextKey);
			clearContextPromptMemory(target);
			const workspaceNotePlain = resolvedSession.workspaceWarning
				? `\n\nWorkspace note: ${resolvedSession.workspaceWarning}`
				: "";
			const workspaceNoteHTML = resolvedSession.workspaceWarning
				? `\n\n<b>Workspace note:</b> ${escapeHTML(resolvedSession.workspaceWarning)}`
				: "";
			const label = activeSessionLabel(piSession);
			const plainText = `已切换会话: ${label}${workspaceNotePlain}`;
			const html = `<b>已切换会话:</b> ${escapeHTML(label)}${workspaceNoteHTML}`;

			if (messageId) {
				await safeEditMessage(bot, target, messageId, html, {
					fallbackText: plainText,
					replyMarkup: createHistoryKeyboard(info),
				});
			} else {
				await safeReply(ctx, html, { fallbackText: plainText, replyMarkup: createHistoryKeyboard(info) }, target);
			}

			await surfaceStartupErrorDiagnostics(ctx, target, info);
			await showSwitchedHistory(ctx, target);
		} catch (error) {
			const failure = renderFailedText(error);
			if (messageId) {
				await safeEditMessage(bot, target, messageId, failure.text, {
					fallbackText: failure.fallbackText,
					parseMode: failure.parseMode,
				});
			} else {
				await safeReply(
					ctx,
					failure.text,
					{
						fallbackText: failure.fallbackText,
						parseMode: failure.parseMode,
					},
					target,
				);
			}
		} finally {
			chatState.endSwitching(target);
		}
	});

	bot.callbackQuery(/^newws_(\d+)$/, async (ctx) => {
		const target = getTelegramTarget(ctx);
		const messageId = ctx.callbackQuery.message?.message_id;
		const index = Number.parseInt(ctx.match?.[1] ?? "", 10);

		if (!target || Number.isNaN(index)) {
			return;
		}

		const contextKey = getContextKey(target);
		const workspaces = pendingWorkspacePicks.get(contextKey);
		if (!workspaces || !workspaces[index]) {
			await ctx.answerCallbackQuery({ text: "Expired, run /new again" });
			return;
		}

		if (isBusy(target)) {
			await ctx.answerCallbackQuery({
				text: "Wait for the current prompt to finish",
			});
			return;
		}

		const piSession = await getOrCreateSession(target);
		await ctx.answerCallbackQuery({ text: "Creating session..." });
		pendingWorkspacePicks.delete(contextKey);
		pendingWorkspaceButtons.delete(contextKey);

		chatState.beginSwitching(target);
		try {
			const { info, created } = await piSession.newSession(workspaces[index]);
			if (!created) {
				const html = escapeHTML("New session was cancelled.");
				if (messageId) {
					await safeEditMessage(bot, target, messageId, html, {
						fallbackText: "New session was cancelled.",
					});
				}
				return;
			}

			await refreshChatScopedCommands(target, piSession);
			clearPendingTreeView(contextKey);
			clearContextPromptMemory(target);
			const plainText = `New session created.\n\n${renderSessionInfoPlain(info)}`;
			const html = `<b>New session created.</b>\n\n${renderSessionInfoHTML(info)}`;

			if (messageId) {
				await safeEditMessage(bot, target, messageId, html, {
					fallbackText: plainText,
				});
			} else {
				await safeReply(ctx, html, { fallbackText: plainText }, target);
			}

			await surfaceStartupErrorDiagnostics(ctx, target, info);
		} catch (error) {
			const failure = renderFailedText(error);
			if (messageId) {
				await safeEditMessage(bot, target, messageId, failure.text, {
					fallbackText: failure.fallbackText,
					parseMode: failure.parseMode,
				});
			} else {
				await safeReply(
					ctx,
					failure.text,
					{
						fallbackText: failure.fallbackText,
						parseMode: failure.parseMode,
					},
					target,
				);
			}
		} finally {
			chatState.endSwitching(target);
		}
	});

	bot.callbackQuery(/^thinking_(\d+)$/, async (ctx) => {
		const target = getTelegramTarget(ctx);
		const messageId = ctx.callbackQuery.message?.message_id;
		const index = Number.parseInt(ctx.match?.[1] ?? "", 10);
		if (!target || Number.isNaN(index)) return;

		const chatTopicKey = getContextKey(target);
		const piSession = getExistingSession(target);
		const pendingPick = pendingThinkingPicks.get(chatTopicKey);
		const level = pendingPick?.levels[index];
		const currentInfo = piSession?.getInfo();
		if (
			!piSession ||
			!pendingPick ||
			!level ||
			pendingPick.sessionId !== currentInfo?.sessionId ||
			pendingPick.model !== currentInfo?.model
		) {
			await ctx.answerCallbackQuery({
				text: "Expired, run /thinking again",
			});
			return;
		}
		if (isBusy(target)) {
			await ctx.answerCallbackQuery({
				text: "Wait for the current prompt to finish",
			});
			return;
		}

		try {
			piSession.setThinkingLevel(level);
			pendingThinkingPicks.delete(chatTopicKey);
			await ctx.answerCallbackQuery({ text: `Thinking set to ${level}` });
			if (messageId) {
				await safeEditMessage(
					bot,
					target,
					messageId,
					`<b>Thinking level:</b> <code>${escapeHTML(level)}</code>`,
					{ fallbackText: `Thinking level: ${level}` },
				);
			}
		} catch (error) {
			const failure = renderFailedText(error);
			await ctx.answerCallbackQuery({ text: failure.fallbackText });
		}
	});

	bot.callbackQuery("model_show_all", async (ctx) => {
		const target = getTelegramTarget(ctx);
		const messageId = ctx.callbackQuery.message?.message_id;

		if (!target || !messageId) {
			return;
		}

		const contextKey = getContextKey(target);
		const piSession = getExistingSession(target);
		const models = pendingModelPicks.get(contextKey);
		if (!models || models.length === 0 || !piSession) {
			await ctx.answerCallbackQuery({ text: "Expired, run /model again" });
			return;
		}

		if (isBusy(target)) {
			await ctx.answerCallbackQuery({
				text: "Wait for the current prompt to finish",
			});
			return;
		}

		await ctx.answerCallbackQuery({ text: "Loading all models..." });
		await renderModelPicker(ctx, target, piSession, {
			showAll: true,
			messageId,
		});
	});

	bot.callbackQuery(/^model_(\d+)$/, async (ctx) => {
		const target = getTelegramTarget(ctx);
		const messageId = ctx.callbackQuery.message?.message_id;
		const index = Number.parseInt(ctx.match?.[1] ?? "", 10);

		if (!target || Number.isNaN(index)) {
			return;
		}

		const contextKey = getContextKey(target);
		const piSession = getExistingSession(target);
		const models = pendingModelPicks.get(contextKey);
		if (!models || !models[index] || !piSession) {
			await ctx.answerCallbackQuery({ text: "Expired, run /model again" });
			return;
		}

		if (isBusy(target)) {
			await ctx.answerCallbackQuery({
				text: "Wait for the current prompt to finish",
			});
			return;
		}

		await ctx.answerCallbackQuery({ text: "Switching model..." });
		pendingModelPicks.delete(contextKey);
		pendingModelButtons.delete(contextKey);
		pendingModelExtraButtons.delete(contextKey);

		chatState.beginSwitching(target);
		try {
			const modelName = await piSession.setModel(
				models[index].provider,
				models[index].id,
				models[index].thinkingLevel,
			);
			pendingThinkingPicks.delete(contextKey);
			const thinkingLevel = piSession.getThinkingLevel();
			const html = `<b>Model switched to:</b> <code>${escapeHTML(modelName)}</code>\n<b>Thinking level:</b> <code>${escapeHTML(thinkingLevel)}</code>`;
			const plainText = `Model switched to: ${modelName}\nThinking level: ${thinkingLevel}`;

			if (messageId) {
				await safeEditMessage(bot, target, messageId, html, {
					fallbackText: plainText,
				});
			} else {
				await safeReply(ctx, html, { fallbackText: plainText }, target);
			}
		} catch (error) {
			const failure = renderFailedText(error);
			if (messageId) {
				await safeEditMessage(bot, target, messageId, failure.text, {
					fallbackText: failure.fallbackText,
					parseMode: failure.parseMode,
				});
				return;
			}

			await safeReply(
				ctx,
				failure.text,
				{
					fallbackText: failure.fallbackText,
					parseMode: failure.parseMode,
				},
				target,
			);
		} finally {
			chatState.endSwitching(target);
		}
	});

	// telepi-windows-document-queue-v1: 普通附件先排队保存, 与模型忙碌状态分离
	const attachmentInbox = createAttachmentInbox();
	const stopBeforeAttachmentQueue = bot.stop.bind(bot);
	bot.stop = async () => {
		attachmentInbox.close();
		await stopBeforeAttachmentQueue();
	};
	bot.command("cancelattachments", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) return;
		const removed = attachmentInbox.clear(target);
		await safeReply(ctx, `已取消当前聊天/话题中 ${removed} 个待处理附件. 已保存文件保留, 已开始的模型任务请使用 /abort 停止`);
	});

	// telepi-windows-message-queue-v1: 接收层串行调度
	// telepi-windows-queue-menu-v1: 稳定任务 ID、全文快照和中文菜单
	const stopBeforeMessageQueue = bot.stop.bind(bot);
	bot.stop = async () => {
		chatTaskRunner.close();
		await stopBeforeMessageQueue();
	};
	async function showMessageQueue(ctx: Context, target: PiSessionContext): Promise<void> {
		// telepi-windows-queue-copy-text-v2: ID 原生 code 文字可复制, 正文不解析 HTML, 不添加复制按钮
		const messages = chatTaskRunner.pendingMessages(target);
		for (const page of renderCopyableQueuePages(messages)) {
			await ctx.api.sendMessage(target.chatId, page.text, {
				entities: page.entities, link_preview_options: { is_disabled: true },
				...(target.messageThreadId === undefined ? {} : { message_thread_id: target.messageThreadId }),
			});
		}
	}
	async function clearMessageQueue(ctx: Context, target: PiSessionContext): Promise<void> {
		await safeReply(ctx, `已清空 ${chatTaskRunner.clearPending(target)} 条等待文字消息, 当前任务继续运行`);
	}
	async function removeMessageQueue(ctx: Context, target: PiSessionContext, argument: string): Promise<void> {
		const id = argument.trim().toLowerCase();
		if (!isQueueTaskId(id)) {
			await safeReply(ctx, "用法: /removequeue 任务ID. 先用 /queue 查看, 复制稳定任务 ID, 不要使用列表位置号");
			return;
		}
		const removed = chatTaskRunner.removePending(target, id);
		await safeReply(ctx, removed ? `已移除等待任务 ${id}, 其他任务保持原顺序`
			: "未找到该等待任务: 可能已开始、已移除、队列已重启, 或属于其他聊天/话题. 未中止当前任务");
	}
	bot.command("queue", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (target) await showMessageQueue(ctx, target);
	});
	bot.command("clearqueue", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (target) await clearMessageQueue(ctx, target);
	});
	bot.command("removequeue", async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (target) await removeMessageQueue(ctx, target, String(ctx.match ?? ""));
	});

	// telepi-windows-session-history-v1: 当前会话只读分页历史, 不调用模型
	const sessionHistory = createSessionHistory({ bot, getExistingSession, getContextKey, showThinking: thinkingControls.enabled });
	const stopBeforeSessionHistory = bot.stop.bind(bot);
	bot.stop = async () => {
		sessionHistory.close();
		await stopBeforeSessionHistory();
	};

	async function runPiResourceCommand(ctx: Context, target: PiSessionContext, commandText: string): Promise<void> {
		const local = normalizeSlashCommand(commandText, ctx.me.username);
		if (local && isPiLocalOnlyCommand(local.name)) { await piBuiltinCommands.run(ctx, target, local.name, local.text); return; }
		const command = normalizeSlashCommand(commandText, bot.botInfo?.username);
		if (!command) return;
		const service = await getOrCreateSession(target);
		const commands = await service.listSlashCommands();
		void syncChatScopedCommands(target, commands).catch(() => {});
		if (!commands.some(item => item.name === command.name)) {
			await safeReply(ctx, "Unknown command. Use /commands to see available Pi slash commands.", undefined, target);
			return;
		}
		if (command.text === `/${command.name}`) {
			const options = await service.getCommandArgumentCompletions?.(command.name) ?? [];
			if (options.length) {
				piBuiltinCommands.chooseArguments(ctx, target, service, command.name, options, async value => {
					await runPiResourceCommand(ctx, target, `/${command.name} ${value}`);
				});
				return;
			}
		}
		const menu = getTelepiNativeCommandMenu(command, commands);
		if (menu) { await openNativeCommandMenu(ctx, target, menu); return; }
		await handleUserPrompt(ctx, target, rewriteSlashCommandForTelegram(command, commands), commands);
	}

	bot.on("message:text", async (ctx) => {
		const userText = ctx.message.text.trim();
		if (!userText) {
			return;
		}

		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		const contextKey = getContextKey(target);
		const normalizedSlashCommand = normalizeSlashCommand(
			userText,
			bot.botInfo?.username,
		);
		if (
			normalizedSlashCommand &&
			TELEPI_LOCAL_COMMAND_NAMES.has(normalizedSlashCommand.name)
		) {
			return;
		}
		if (!normalizedSlashCommand && userText.startsWith("/")) {
			return;
		}

		if (await extensionDialogs.consumeInput(target, userText)) {
			return;
		}

		if (extensionDialogs.hasPending(target)) {
			await safeReply(
				ctx,
				escapeHTML("Please answer the pending dialog above."),
				{
					fallbackText: "Please answer the pending dialog above.",
				},
				target,
			);
			return;
		}

		if (normalizedSlashCommand) {
			if (normalizedSlashCommand.name === "resume") {
				const args = normalizedSlashCommand.text.replace(/^\/resume(?:\s|$)/, "").trim();
				if (sessionBrowser) await sessionBrowser.open(ctx, args);
				else await handleSessionsCommand(ctx, target, normalizedSlashCommand.text);
				return;
			}
			if (isPiBuiltinCommand(normalizedSlashCommand.name) || isPiLocalOnlyCommand(normalizedSlashCommand.name)) {
				await piBuiltinCommands.run(ctx, target, normalizedSlashCommand.name, normalizedSlashCommand.text);
				return;
			}
			await runPiResourceCommand(ctx, target, normalizedSlashCommand.text);
			return;
		}

		await handleUserPrompt(ctx, target, userText);
	});

	bot.on(["message:photo", "message:document"], async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		const attachment = ctx.message.document;
		if (attachment && !attachment.mime_type?.toLowerCase().startsWith("image/")) {
			const requestedName = escapeHTML((attachment.file_name ?? "attachment.bin").replace(/[\x00-\x1f\x7f-\x9f]/g, "_").slice(0, 180));
			const queued = attachmentInbox.enqueue(bindReplyCallbacks({
				target,
				caption: ctx.message.caption,
				save: () => downloadDocument(ctx.api, config.telegramBotToken, attachment, target, undefined, config.telegramApiRoot),
				acknowledge: async (saved, pending) => {
					const name = escapeHTML(saved.originalName.replace(/[\x00-\x1f\x7f-\x9f]/g, "_").slice(0, 180));
					await safeReply(ctx, `📎 已保存: ${name} (${saved.bytes} 字节). ${pending ? "等待本批文件接收完并在会话空闲时统一核对" : "队列已取消, 文件仅保留本机"}`);
				},
				failed: async (error) => {
					const reason = error instanceof DocumentTooLargeError
						? "文件超过 Telegram Bot API 的单文件下载上限 (20 MB). 请压缩或分卷至上限以内后重发"
						: "未能下载或保存文件. 请检查网络或本机存储后重试";
					await safeReply(ctx, `附件下载失败: ${requestedName}. ${reason}. 此文件未提交, 其余附件继续处理`);
				},
				deliver: async (documents) => {
					if (isBusy(target)) return false;
					return handleUserPrompt(ctx, target, documentsPrompt(documents));
				},
				deliveryFailed: async () => {
					await safeReply(ctx, "附件已保存在本机, 但提交会话失败或状态未知, 未自动重试. 请核对已保存回执, 可发送文字要求列出本聊天收到的文件再继续处理");
				},
			}));
			await safeReply(ctx, queued === "queued"
				? `📥 已排队: ${requestedName}. 保存成功后会逐一回执. /cancelattachments 可取消本聊天的等待队列`
				: `附件队列已关闭: ${requestedName} 尚未接收, 请稍后重发`);
			return;
		}

		if (isBusy(target)) {
			await sendBusyReply(ctx);
			return;
		}

		const photoFileId = selectPhotoFileId(
			ctx.message.photo as
				| Array<{ file_id: string; file_size?: number }>
				| undefined,
		);
		const documentMimeType = ctx.message.document?.mime_type;
		const isImageDocument =
			documentMimeType?.toLowerCase().startsWith("image/") ?? false;
		const documentFileId = isImageDocument
			? ctx.message.document?.file_id
			: undefined;
		const fileId = photoFileId ?? documentFileId;
		if (!fileId) {
			return;
		}

		chatState.beginTranscribing(target);
		let tempFilePath: string | undefined;
		let promptText: string | undefined;
		let images: ImageContent[] | undefined;

		try {
			await sendChatAction(ctx.api, target, "typing");
			tempFilePath = await downloadTelegramFile(
				ctx.api,
				config.telegramBotToken,
				fileId,
				{
					apiRoot: config.telegramApiRoot,
					fileKind: "image file",
					tempFilePrefix: "telepi-image",
				},
			);

			const imageBytes = await readFile(tempFilePath);
			const imageMimeType = resolveImageMimeType(
				tempFilePath,
				documentMimeType,
			);
			promptText = ctx.message.caption?.trim() || DEFAULT_IMAGE_PROMPT;
			const preview = truncateText(promptText.replace(/\s+/g, " "), 240);
			images = [
				{
					type: "image",
					data: imageBytes.toString("base64"),
					mimeType: imageMimeType,
				},
			];

			await safeReply(
				ctx,
				`🖼️ ${escapeHTML(preview)}`,
				{ fallbackText: `🖼️ ${preview}` },
				target,
			);
		} catch (error) {
			const failure = renderPrefixedError("Image handling failed", error, true);
			await safeReply(
				ctx,
				failure.text,
				{
					fallbackText: failure.fallbackText,
					parseMode: failure.parseMode,
				},
				target,
			);
			return;
		} finally {
			chatState.endTranscribing(target);
			if (tempFilePath) {
				await unlink(tempFilePath).catch(() => {});
			}
		}

		if (!promptText || !images) {
			return;
		}

		await handleUserPrompt(ctx, target, promptText, undefined, images);
	});

	bot.on(["message:voice", "message:audio"], async (ctx) => {
		const target = getTelegramTarget(ctx);
		if (!target) {
			return;
		}

		const contextKey = getContextKey(target);
		if (isBusy(target)) {
			await sendBusyReply(ctx);
			return;
		}

		const fileId = ctx.message.voice?.file_id ?? ctx.message.audio?.file_id;
		if (!fileId) {
			return;
		}

		chatState.beginTranscribing(target);
		let tempFilePath: string | undefined;
		let transcript: string | undefined;

		try {
			await sendChatAction(ctx.api, target, "typing");
			tempFilePath = await downloadTelegramFile(
				ctx.api,
				config.telegramBotToken,
				fileId,
				{ apiRoot: config.telegramApiRoot },
			);

			const result = await transcribeAudio(tempFilePath);
			transcript = result.text.trim();
			if (!transcript) {
				await safeReply(
					ctx,
					escapeHTML(
						"Transcription was empty. Please try again or send text instead.",
					),
					{
						fallbackText:
							"Transcription was empty. Please try again or send text instead.",
					},
					target,
				);
				return;
			}

			const preview = truncateText(transcript.replace(/\s+/g, " "), 240);
			await safeReply(
				ctx,
				`🎤 ${escapeHTML(preview)} <i>(via ${escapeHTML(result.backend)})</i>`,
				{ fallbackText: `🎤 ${preview} (via ${result.backend})` },
				target,
			);
		} catch (error) {
			const failure = renderPrefixedError("Transcription failed", error, true);
			await safeReply(
				ctx,
				failure.text,
				{
					fallbackText: failure.fallbackText,
					parseMode: failure.parseMode,
				},
				target,
			);
			return;
		} finally {
			chatState.endTranscribing(target);
			if (tempFilePath) {
				await unlink(tempFilePath).catch(() => {});
			}
		}

		if (!transcript) {
			return;
		}

		await handleUserPrompt(ctx, target, transcript);
	});

	bot.catch((error) => {
		if (error.ctx?.callbackQuery && isStaleCallbackQueryError(error.error)) {
			logCallbackQueryError(error.ctx, error.error, { phase: "handler" });
			return;
		}

		console.error("Telegram bot error:", formatError(error.error));
	});

	return bot;
}

export async function registerCommands(bot: Bot<Context>, privateChatIds: readonly number[] = []): Promise<void> {
	const commands = buildChatScopedCommands([]);
	await bot.api.setMyCommands(commands);
	// 私聊作用域会覆盖默认菜单, 启动时刷新以免旧英文菜单遮住新命令
	for (const chatId of privateChatIds) {
		try {
			await bot.api.setMyCommands(commands, { scope: { type: "chat", chat_id: chatId } });
		} catch {
			console.warn("无法刷新某个白名单私聊的菜单, 可在该聊天发送 /start 后重试");
		}
	}
}
