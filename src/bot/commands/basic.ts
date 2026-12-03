import { createHistoryKeyboard } from "../session-history.js";
import type { SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import type { Context } from "grammy";

import { escapeHTML } from "../../format.js";
import type {
	PiSessionContext,
	PiSessionRegistry,
	PiSessionService,
} from "../../pi-session.js";
import {
	renderFailedText,
	renderHelpHTML,
	renderHelpPlain,
	renderPrefixedError,
	renderSessionInfoHTML,
	renderSessionInfoPlain,
	renderVoiceSupportHTML,
	renderVoiceSupportPlain,
} from "../message-rendering.js";
import type { TextOptions } from "../telegram-transport.js";

export function createBasicCommandHandlers(deps: {
	sessionRegistry: PiSessionRegistry;
	getExistingSession: (
		target: PiSessionContext,
	) => PiSessionService | undefined;
	getOrCreateSession: (target: PiSessionContext) => Promise<PiSessionService>;
	refreshChatScopedCommands: (
		target: PiSessionContext,
		piSession: PiSessionService,
	) => Promise<void>;
	openCommandPicker: (ctx: Context, target: PiSessionContext) => Promise<void>;
	handleUserPrompt: (
		ctx: Context,
		target: PiSessionContext,
		userText: string,
		preloadedSlashCommands?: SlashCommandInfo[],
	) => Promise<boolean>;
	getLastPrompt: (target: PiSessionContext) => string | undefined;
	extensionDialogs: {
		cancelPending: (target: PiSessionContext) => Promise<boolean>;
	};
	getVoiceBackendStatus: () => Promise<{
		backends: string[];
		warning?: string;
	}>;
	safeReply: (
		ctx: Context,
		text: string,
		options?: TextOptions,
		target?: PiSessionContext,
	) => Promise<void>;
}) {
	const {
		sessionRegistry,
		getExistingSession,
		getOrCreateSession,
		refreshChatScopedCommands,
		openCommandPicker,
		handleUserPrompt,
		getLastPrompt,
		extensionDialogs,
		getVoiceBackendStatus,
		safeReply,
	} = deps;

	const handleStartCommand = async (
		ctx: Context,
		target: PiSessionContext,
	): Promise<void> => {
		const piSession = await getOrCreateSession(target);
		await refreshChatScopedCommands(target, piSession);
		const info = piSession.getInfo();
		let voiceStatus: { backends: string[]; warning?: string } = {
			backends: [],
		};
		try {
			voiceStatus = (await getVoiceBackendStatus()) ?? { backends: [] };
		} catch {
			// Keep /start working even if backend probing fails.
		}
		const voiceInfoPlain = renderVoiceSupportPlain(
			voiceStatus.backends,
			voiceStatus.warning,
		);
		const voiceInfoHTML = renderVoiceSupportHTML(
			voiceStatus.backends,
			voiceStatus.warning,
		);
		const plainText = [
			"TelePi is ready.",
			"",
			"Each Telegram chat/topic gets its own Pi session.",
			"Send any text message to continue the current Pi session from Telegram.",
			"Send a voice message or audio file to transcribe it into a Pi prompt.",
			"Use /help to see all commands. Use /retry to resend the last prompt in this chat/topic.",
			voiceInfoPlain,
			"",
			renderSessionInfoPlain(info),
		].join("\n");
		const html = [
			"<b>TelePi is ready.</b>",
			"",
			"Each Telegram chat/topic gets its own Pi session.",
			"Send any text message to continue the current Pi session from Telegram.",
			"Send a voice message or audio file to transcribe it into a Pi prompt.",
			"Use <code>/help</code> to see all commands. Use <code>/retry</code> to resend the last prompt in this chat/topic.",
			voiceInfoHTML,
			"",
			renderSessionInfoHTML(info),
		].join("\n");

		await safeReply(ctx, html, { fallbackText: plainText }, target);
	};

	const handleHelpCommand = async (
		ctx: Context,
		target: PiSessionContext,
	): Promise<void> => {
		const info = sessionRegistry.getInfo(target);
		await safeReply(
			ctx,
			renderHelpHTML(info),
			{
				fallbackText: renderHelpPlain(info),
			},
			target,
		);
	};

	const handleCommandsCommand = async (
		ctx: Context,
		target: PiSessionContext,
	): Promise<void> => {
		await openCommandPicker(ctx, target);
	};

	const handleAbortCommand = async (
		ctx: Context,
		target: PiSessionContext,
	): Promise<void> => {
		await extensionDialogs.cancelPending(target);

		const piSession = getExistingSession(target);
		if (!piSession?.hasActiveSession()) {
			await safeReply(
				ctx,
				escapeHTML("No active session to abort."),
				{
					fallbackText: "No active session to abort.",
				},
				target,
			);
			return;
		}

		try {
			await piSession.abort();
			await safeReply(
				ctx,
				escapeHTML("Aborted current operation"),
				{
					fallbackText: "Aborted current operation",
				},
				target,
			);
		} catch (error) {
			const failure = renderFailedText(error);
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
	};

	const handleSessionCommand = async (
		ctx: Context,
		target: PiSessionContext,
	): Promise<void> => {
		// telepi-windows-session-restore-v1: 私聊根上下文首次查看按需恢复, 不隐式初始化其他话题
		let info = sessionRegistry.getInfo(target);
		try {
			const existing = getExistingSession(target);
			const mayRestore = ctx.chat?.type === "private" && target.messageThreadId === undefined;
			const piSession = existing ?? (mayRestore ? await getOrCreateSession(target) : undefined);
			if (piSession) {
				if (!piSession.hasActiveSession()) {
					await safeReply(ctx, "当前没有已恢复的会话, 请先使用 /sessions 选择已有会话");
					return;
				}
				info = piSession.getInfo();
			}
		} catch {
			await safeReply(ctx, "无法恢复当前会话, 请稍后重试或用 /sessions 选择已有会话. 未调用模型");
			return;
		}
		await safeReply(
			ctx,
			renderSessionInfoHTML(info),
			{
				fallbackText: renderSessionInfoPlain(info),
				replyMarkup: getExistingSession(target)?.hasActiveSession() ? createHistoryKeyboard(info) : undefined,
			},
			target,
		);
	};

	const handleRetryCommand = async (
		ctx: Context,
		target: PiSessionContext,
	): Promise<void> => {
		const lastPrompt = getLastPrompt(target);
		if (!lastPrompt) {
			await safeReply(
				ctx,
				escapeHTML("Nothing to retry yet in this chat/topic."),
				{
					fallbackText: "Nothing to retry yet in this chat/topic.",
				},
				target,
			);
			return;
		}

		await handleUserPrompt(ctx, target, lastPrompt);
	};

	return {
		handleStartCommand,
		handleHelpCommand,
		handleCommandsCommand,
		handleAbortCommand,
		handleSessionCommand,
		handleRetryCommand,
	};
}
