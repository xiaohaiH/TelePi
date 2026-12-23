import { AsyncLocalStorage } from "node:async_hooks";
import { bindReplyCallbacks, withQuoteReplies } from "./quote-replies.js";
import { createThinkingStream } from "./thinking-stream.js";
import type { HealthMonitor } from "../health.js";
import { sendTaskCompletion } from "./task-completion.js";
import { Api as TelegramFileApi } from "grammy";
import { createDocumentSender } from "./outbound-document.js";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { type Bot, type Context, InlineKeyboard } from "grammy";
import type { ToolVerbosity } from "../config.js";
import { formatError } from "../errors.js";
import type { PiSessionContext, PiSessionService } from "../pi-session.js";
import { createTelegramUIContext } from "../telegram-ui-context.js";
import type { ChatTaskRunner } from "./chat-task-runner.js";
import type { ExtensionDialogManager } from "./extension-dialogs.js";
import {
	appendWithCap,
	buildStreamingPreview,
	formatToolSummaryLine,
	isMessageNotModifiedError,
	type RenderedChunk,
	type RenderedText,
	renderExtensionError,
	renderExtensionNotice,
	renderMarkdownChunkWithinLimit,
	renderPromptFailure,
	renderToolEndMessage,
	renderToolStartMessage,
	splitMarkdownForTelegram,
	TOOL_OUTPUT_PREVIEW_LIMIT,
} from "./message-rendering.js";
import {
	safeEditMessage,
	safeReply,
	sendChatAction,
	sendTextMessage,
} from "./telegram-transport.js";

export type HandleUserPrompt = (
	ctx: Context,
	target: PiSessionContext,
	userText: string,
	preloadedSlashCommands?: SlashCommandInfo[],
	images?: ImageContent[],
) => Promise<boolean>;

interface CreatePromptHandlerOptions {
	health?: HealthMonitor;
	telegramApiRoot?: string;
	bot: Bot<Context>;
	toolVerbosity: ToolVerbosity;
	editDebounceMs: number;
	typingIntervalMs: number;
	sendCompletion?: typeof sendTaskCompletion;
	showThinking?: (target: PiSessionContext) => boolean;
	canReplaceSession?: (target: PiSessionContext) => boolean;
	onSessionReplaced?: (target: PiSessionContext) => void;
	isBusy: (target: PiSessionContext) => boolean;
	taskRunner: ChatTaskRunner;
	ensureActiveSession: (
		ctx: Context,
		target: PiSessionContext,
	) => Promise<PiSessionService | undefined>;
	syncChatScopedCommands: (
		target: PiSessionContext,
		slashCommands: SlashCommandInfo[],
	) => Promise<void>;
	refreshChatScopedCommands: (
		target: PiSessionContext,
		piSession: PiSessionService,
	) => Promise<void>;
	extensionDialogs: Pick<
		ExtensionDialogManager,
		"openSelect" | "openConfirm" | "openInput"
	>;
	sendBusyReply: (ctx: Context) => Promise<void>;
}

type PromptFlowDeps = Omit<
	CreatePromptHandlerOptions,
	"isBusy" | "taskRunner" | "sendBusyReply"
>;

type ToolState = {
	toolName: string;
	partialResult: string;
	messageId?: number;
	finalStatus?: RenderedText;
};

async function runPromptFlow(
	deps: PromptFlowDeps,
	ctx: Context,
	target: PiSessionContext,
	userText: string,
	preloadedSlashCommands?: SlashCommandInfo[],
	images?: ImageContent[],
): Promise<void> {
	const {
		bot,
		toolVerbosity,
		editDebounceMs,
		typingIntervalMs,
		ensureActiveSession,
		syncChatScopedCommands,
		refreshChatScopedCommands,
		extensionDialogs,
	} = deps;

	const piSession = await ensureActiveSession(ctx, target);
	if (!piSession) {
		return;
	}

	deps.health?.model(target, piSession.getInfo().model);
	const slashCommands = preloadedSlashCommands;
	if (slashCommands) {
		void syncChatScopedCommands(target, slashCommands).catch((error) => {
			console.error("Failed to sync chat-scoped Telegram commands", error);
		});
	} else {
		void refreshChatScopedCommands(target, piSession);
	}

	const thinking = createThinkingStream(bot, target, deps.showThinking?.(target) ?? true, editDebounceMs);
	const abortKeyboard = new InlineKeyboard().text("⏹ 中止", "pi_abort");
	const toolStates = new Map<string, ToolState>();
	const toolCounts = new Map<string, number>();
	let accumulatedText = "";
	let responseMessageId: number | undefined;
	let responseMessagePromise: Promise<void> | undefined;
	let lastRenderedText = "";
	let lastEditAt = 0;
	let flushTimer: NodeJS.Timeout | undefined;
	// telepi-windows-response-finish-v1: 收尾必须等待正在发送的预览编辑
	let activeResponseEdit: Promise<void> | undefined;
	let abortKeyboardCleared = false;
	let isFlushing = false;
	let flushPending = false;
	let finalized = false;
	// telepi-windows-task-completion-v1: 只在正常结束且正文送达后通知主聊天
	let taskCompleted = false;
	let completionReply: string | undefined;
	// telepi-windows-session-notifications-v3: 在本轮开始时固定会话身份
	const notificationSessionId = piSession.getInfo?.().sessionId;

	const typingInterval = setInterval(() => {
		void sendChatAction(bot.api, target, "typing").catch(() => {});
	}, typingIntervalMs);
	void sendChatAction(bot.api, target, "typing").catch(() => {});

	const stopTyping = (): void => {
		clearInterval(typingInterval);
	};

	const clearFlushTimer = (): void => {
		if (flushTimer) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
	};

	const renderPreview = (): RenderedChunk => {
		const previewText = buildStreamingPreview(accumulatedText);
		return renderMarkdownChunkWithinLimit((process.env.TELEPI_HISTORY_TOPICS === "1" ? "🟢🤖 **助手**\n\n" : "") + previewText);
	};

	const buildFinalResponseText = (text: string): string => {
		if (process.env.TELEPI_HISTORY_TOPICS === "1" && text.trim()) text = "🟢🤖 **助手**\n\n" + text;
		if (toolVerbosity !== "summary") {
			return text.trim();
		}

		const summaryLine = formatToolSummaryLine(toolCounts);
		const trimmedText = text.trim();
		if (!summaryLine) {
			return trimmedText;
		}

		return trimmedText ? `${trimmedText}\n\n${summaryLine}` : summaryLine;
	};

	const ensureResponseMessage = async (): Promise<void> => {
		if (finalized) return;
		if (responseMessageId) {
			return;
		}
		if (responseMessagePromise) {
			await responseMessagePromise;
			return;
		}

		responseMessagePromise = (async () => {
			await thinking.ensure();
			stopTyping();
			const preview = renderPreview();
			const message = await sendTextMessage(bot.api, target, preview.text, {
				parseMode: preview.parseMode,
				fallbackText: preview.fallbackText,
				replyMarkup: abortKeyboard,
			});
			responseMessageId = message.message_id;
			lastRenderedText = preview.text;
			lastEditAt = Date.now();
		})();

		try {
			await responseMessagePromise;
		} finally {
			responseMessagePromise = undefined;
		}
	};

	const flushResponse = async (force = false): Promise<void> => {
		if (finalized || !accumulatedText) {
			return;
		}
		if (!responseMessageId) {
			await ensureResponseMessage();
			return;
		}
		if (isFlushing) {
			flushPending = true;
			return;
		}

		const now = Date.now();
		if (!force && now - lastEditAt < editDebounceMs) {
			return;
		}

		const nextText = renderPreview();
		if (nextText.text === lastRenderedText) {
			return;
		}

		isFlushing = true;
		const operation = (async () => {
			await safeEditMessage(bot, target, responseMessageId!, nextText.text, {
				parseMode: nextText.parseMode,
				fallbackText: nextText.fallbackText,
				replyMarkup: abortKeyboard,
			});
			lastRenderedText = nextText.text;
			lastEditAt = Date.now();
		})();
		activeResponseEdit = operation;
		try {
			await operation;
		} finally {
			if (activeResponseEdit === operation) activeResponseEdit = undefined;
			isFlushing = false;
			if (flushPending) {
				flushPending = false;
				scheduleFlush();
			}
		}
	};

	const scheduleFlush = (): void => {
		if (flushTimer || finalized) {
			return;
		}

		const delay = Math.max(0, editDebounceMs - (Date.now() - lastEditAt));
		flushTimer = setTimeout(() => {
			flushTimer = undefined;
			void flushResponse().catch((error) => {
				console.error("Failed to update Telegram response message", error);
			});
		}, delay);
	};

	const removeAbortKeyboard = async (): Promise<void> => {
		if (!responseMessageId || abortKeyboardCleared) {
			return;
		}

		try {
			await bot.api.editMessageReplyMarkup(target.chatId, responseMessageId, {
				reply_markup: new InlineKeyboard(),
			});
			abortKeyboardCleared = true;
		} catch (error) {
			if (!isMessageNotModifiedError(error)) {
				console.error("Failed to clear Abort button", error);
			}
		}
	};

	const deliverRenderedChunks = async (
		chunks: RenderedChunk[],
	): Promise<void> => {
		if (chunks.length === 0) {
			return;
		}

		await thinking.ensure();
		const [firstChunk, ...remainingChunks] = chunks;
		if (responseMessageId) {
			await safeEditMessage(bot, target, responseMessageId, firstChunk.text, {
				parseMode: firstChunk.parseMode,
				fallbackText: firstChunk.fallbackText,
			});
			await removeAbortKeyboard();
		} else {
			const message = await sendTextMessage(bot.api, target, firstChunk.text, {
				parseMode: firstChunk.parseMode,
				fallbackText: firstChunk.fallbackText,
			});
			responseMessageId = message.message_id;
		}

		for (const chunk of remainingChunks) {
			await sendTextMessage(bot.api, target, chunk.text, {
				parseMode: chunk.parseMode,
				fallbackText: chunk.fallbackText,
			});
		}
	};

	const finalizeResponseOnce = async (): Promise<void> => {
		if (finalized) {
			return;
		}
		finalized = true;

		stopTyping();
		clearFlushTimer();
		if (responseMessagePromise) {
			try {
				await responseMessagePromise;
			} catch {
				// If the initial send failed, we will fall back to sending the final response below.
			}
		}

		await activeResponseEdit?.catch(() => {});
		// 收尾先确认占位, 正文送达后再删除空思考消息
		await thinking.ensure();
		const finalText = buildFinalResponseText(accumulatedText);
		if (!finalText) {
			const html = "<b>✅ Done</b>";
			const plainText = "✅ Done";

			if (responseMessageId) {
				await safeEditMessage(bot, target, responseMessageId, html, {
					fallbackText: plainText,
				});
				await removeAbortKeyboard();
			} else {
				await safeReply(ctx, html, { fallbackText: plainText }, target);
			}
			return;
		}

		await deliverRenderedChunks(splitMarkdownForTelegram(finalText));
	};

	// 排队任务必须等上一条最终回复发送完, 不能只等到 finalized 标记被设置
	let finalizationPromise: Promise<void> | undefined;
	const finalizeResponse = (): Promise<void> => {
		if (!finalizationPromise) finalizationPromise = finalizeResponseOnce();
		return finalizationPromise;
	};

	const requireReplacePermission = () => {
		if (deps.canReplaceSession?.(target) === false) throw new Error("此窗口固定对应一个会话, 请回主聊天操作");
	};
	await piSession.bindExtensions({
		commandContextActions: {
			waitForIdle: async () => {
				await piSession.getSession().agent.waitForIdle();
			},
			newSession: async (options) => {
				requireReplacePermission();
				const result = await piSession.newSession(options);
				if (result.created) deps.onSessionReplaced?.(target);
				return { cancelled: !result.created };
			},
			fork: async (entryId, forkOptions) => {
				requireReplacePermission();
				const result = await piSession.fork(entryId, forkOptions);
				if (!result.cancelled) deps.onSessionReplaced?.(target);
				return result;
			},
			navigateTree: async (targetId, navOptions) => {
				requireReplacePermission();
				const result = await piSession.navigateTree(targetId, navOptions);
				return { cancelled: result.cancelled };
			},
			switchSession: async (sessionPath, switchOptions) => {
				requireReplacePermission();
				const result = await piSession.switchSession(
					sessionPath,
					switchOptions,
				);
				if (!result.cancelled) deps.onSessionReplaced?.(target);
				return { cancelled: result.cancelled };
			},
			reload: async () => {
				await piSession.reload();
			},
		},
		uiContext: createTelegramUIContext(bindReplyCallbacks({
			notify: (message, type) => {
				const rendered = renderExtensionNotice(message, type);
				void sendTextMessage(bot.api, target, rendered.text, {
					parseMode: rendered.parseMode,
					fallbackText: rendered.fallbackText,
				}).catch((error) => {
					console.error("Failed to send extension notification", error);
				});
			},
			select: (title, choices, dialogOptions) =>
				extensionDialogs.openSelect(target, title, choices, dialogOptions),
			confirm: (title, message, dialogOptions) =>
				extensionDialogs.openConfirm(target, title, message, dialogOptions),
			input: (title, placeholder, dialogOptions) =>
				extensionDialogs.openInput(target, title, placeholder, dialogOptions),
		})),
		onError: AsyncLocalStorage.bind((error) => {
			const rendered = renderExtensionError(
				error.extensionPath,
				error.event,
				error.error,
			);
			void sendTextMessage(bot.api, target, rendered.text, {
				parseMode: rendered.parseMode,
				fallbackText: rendered.fallbackText,
			}).catch((sendError) => {
				console.error("Failed to send extension error", sendError);
			});
		}),
	});

	const unsubscribe = piSession.subscribe(bindReplyCallbacks({
		onHealthProgress: progress => deps.health?.progress(target, progress),
		onSendDocument: (file, signal) => createDocumentSender(
			withQuoteReplies(new TelegramFileApi(bot.token, { timeoutSeconds: 60, apiRoot: deps.telegramApiRoot })), target)(file, signal),
		onThinkingDelta: delta => { deps.health?.progress(target, "model_output"); thinking.append(delta); },
		onTextDelta: (delta) => {
			deps.health?.progress(target, "model_output");
			accumulatedText += delta;
			if (!responseMessageId) {
				void ensureResponseMessage()
					.then(() => {
						scheduleFlush();
					})
					.catch((error) => {
						console.error(
							"Failed to send initial Telegram response message",
							error,
						);
					});
				return;
			}

			scheduleFlush();
		},
		onToolStart: (toolName, toolCallId) => {
			deps.health?.toolStart(target, toolCallId, toolName);
			if (toolVerbosity === "summary") {
				toolCounts.set(toolName, (toolCounts.get(toolName) ?? 0) + 1);
				return;
			}

			if (toolVerbosity === "none") {
				return;
			}

			toolStates.set(toolCallId, { toolName, partialResult: "" });
			if (toolVerbosity !== "all") {
				return;
			}

			const messageText = renderToolStartMessage(toolName);

			void (async () => {
				const message = await sendTextMessage(
					bot.api,
					target,
					messageText.text,
					{
						parseMode: messageText.parseMode,
						fallbackText: messageText.fallbackText,
					},
				);
				const state = toolStates.get(toolCallId);
				if (!state) {
					return;
				}

				state.messageId = message.message_id;
				if (state.finalStatus) {
					await safeEditMessage(
						bot,
						target,
						state.messageId,
						state.finalStatus.text,
						{
							parseMode: state.finalStatus.parseMode,
							fallbackText: state.finalStatus.fallbackText,
						},
					);
				}
			})().catch((error) => {
				console.error(
					`Failed to send tool start message for ${toolName}`,
					error,
				);
			});
		},
		onToolUpdate: (toolCallId, partialResult) => {
			deps.health?.toolUpdate(target);
			if (toolVerbosity === "none" || toolVerbosity === "summary") {
				return;
			}

			const state = toolStates.get(toolCallId);
			if (!state || !partialResult) {
				return;
			}

			state.partialResult = appendWithCap(
				state.partialResult,
				partialResult,
				TOOL_OUTPUT_PREVIEW_LIMIT,
			);
		},
		onToolEnd: (toolCallId, isError) => {
			deps.health?.toolEnd(target, toolCallId, isError);
			if (toolVerbosity === "none" || toolVerbosity === "summary") {
				return;
			}

			const state = toolStates.get(toolCallId);
			if (!state) {
				return;
			}

			state.finalStatus = renderToolEndMessage(
				state.toolName,
				state.partialResult,
				isError,
			);
			if (toolVerbosity === "errors-only") {
				if (!isError) {
					return;
				}

				void sendTextMessage(bot.api, target, state.finalStatus.text, {
					parseMode: state.finalStatus.parseMode,
					fallbackText: state.finalStatus.fallbackText,
				}).catch((error) => {
					console.error(
						`Failed to send tool error message for ${state.toolName}`,
						error,
					);
				});
				return;
			}

			if (!state.messageId) {
				return;
			}

			void safeEditMessage(
				bot,
				target,
				state.messageId,
				state.finalStatus.text,
				{
					parseMode: state.finalStatus.parseMode,
					fallbackText: state.finalStatus.fallbackText,
				},
			).catch((error) => {
				console.error(
					`Failed to update tool message for ${state.toolName}`,
					error,
				);
			});
		},
		onTaskSettled: (outcome) => {
			if (outcome.aborted || outcome.failed) deps.health?.fail(target, outcome.aborted ? "cancelled" : "model_error");
			taskCompleted = !outcome.aborted && !outcome.failed;
			completionReply = outcome.reply;
		},
		onAgentEnd: () => {
			deps.health?.phase(target, "sending");
			void finalizeResponse().catch((error) => {
				console.error("Failed to finalize Telegram response message", error);
			});
		},
	}));

	try {
		deps.health?.phase(target, "model_wait");
		if (images && images.length > 0) {
			await piSession.prompt(userText, images);
		} else {
			await piSession.prompt(userText);
		}
		await finalizeResponse();
		if (taskCompleted) {
			try {
				await (deps.sendCompletion ?? sendTaskCompletion)(bot.api, target, { question: userText, reply: completionReply ?? accumulatedText, sessionId: notificationSessionId }, bot.botInfo?.username);
			} catch {
				console.error("完成通知未能发送到主聊天, 不重试、不回退到当前话题");
			}
		}
	} catch (error) {
		deps.health?.fail(target, "task_error");
		const errorAfterFinalization = finalized;
		finalized = true;
		stopTyping();
		clearFlushTimer();
		if (responseMessagePromise) {
			try {
				await responseMessagePromise;
			} catch {
				// Ignore; we will send an error message below.
			}
		}

		await activeResponseEdit?.catch(() => {});
		if (errorAfterFinalization) {
			console.error("Pi prompt error after finalization:", formatError(error));
		} else {
			finalized = true;

			const combinedText = buildFinalResponseText(
				renderPromptFailure(accumulatedText, error),
			);
			const chunks = splitMarkdownForTelegram(combinedText);
			try {
				await deliverRenderedChunks(chunks);
			} catch (telegramError) {
				console.error(
					"Failed to send error message to Telegram:",
					telegramError,
				);
			}
		}
	} finally {
		stopTyping();
		clearFlushTimer();
		await finalizationPromise?.catch(() => {});
		await activeResponseEdit?.catch(() => {});
		await thinking.finish().catch(() => { console.warn("思考消息收尾失败"); });
		await removeAbortKeyboard();
		unsubscribe();
	}
}

export function createPromptHandler(
	options: CreatePromptHandlerOptions,
): HandleUserPrompt {
	const { isBusy, taskRunner, sendBusyReply, ...promptFlowDeps } = options;

	return async (
		ctx: Context,
		target: PiSessionContext,
		userText: string,
		preloadedSlashCommands?: SlashCommandInfo[],
		images?: ImageContent[],
	): Promise<boolean> => {
		if (isBusy(target)) {
			if (!images?.length && !userText.trimStart().startsWith("/")) {
				const queued = taskRunner.enqueuePrompt(target, userText, AsyncLocalStorage.bind(() =>
					runPromptFlow(promptFlowDeps, ctx, target, userText, preloadedSlashCommands)));
				if (queued.status === "queued") {
					// telepi-windows-queue-copy-actions-v4: 直接显示完整命令供复制, 不单独显示裸 ID 或附加按钮
					await safeReply(ctx, `消息已排队, 移除任务: <code>/removequeue ${queued.id}</code>, 当前等待位置 ${queued.position}. 当前任务结束后按顺序处理. /queue 查看队列, /clearqueue 清空等待消息`);
					return true;
				}
			}
			await sendBusyReply(ctx);
			return false;
		}

		const result = taskRunner.tryStartPrompt(target, userText, AsyncLocalStorage.bind(() =>
			runPromptFlow(
				promptFlowDeps,
				ctx,
				target,
				userText,
				preloadedSlashCommands,
				images,
			),
		));
		if (result === "busy") {
			await sendBusyReply(ctx);
			return false;
		}

		return true;
	};
}
