import type { SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { type Bot, type Context, InlineKeyboard } from "grammy";

import { escapeHTML } from "../format.js";
import { isPiLocalOnlyCommand } from "../pi-command-catalog.js";
import type { PiSessionContext, PiSessionService } from "../pi-session.js";
import { KEYBOARD_PAGE_SIZE, NOOP_PAGE_CALLBACK_DATA } from "./keyboard.js";
import {
	type RenderedText,
	renderPrefixedError,
	trimLine,
} from "./message-rendering.js";
import {
	buildCommandPickerEntries,
	type CommandPickerEntry,
	type CommandPickerFilter,
	filterCommandPickerEntries,
	getCommandPickerCounts,
	getCommandPickerFilterName,
} from "./slash-command.js";
import type { TextOptions } from "./telegram-transport.js";

export type PendingCommandPicker = {
	messageId: number;
	entries: CommandPickerEntry[];
	filter: CommandPickerFilter;
	page: number;
};

export function renderCommandPickerState(
	picker: PendingCommandPicker,
): RenderedText & {
	replyMarkup: InlineKeyboard;
	page: number;
	filteredEntries: CommandPickerEntry[];
} {
	const filteredEntries = filterCommandPickerEntries(
		picker.entries,
		picker.filter,
	);
	const totalPages = Math.max(
		1,
		Math.ceil(filteredEntries.length / KEYBOARD_PAGE_SIZE),
	);
	const page = Math.max(0, Math.min(picker.page, totalPages - 1));
	const pageEntries = filteredEntries.slice(
		page * KEYBOARD_PAGE_SIZE,
		(page + 1) * KEYBOARD_PAGE_SIZE,
	);
	const counts = getCommandPickerCounts(picker.entries);

	const keyboard = new InlineKeyboard();
	for (const entry of pageEntries) {
		keyboard.text(trimLine(entry.label, 48), `cmd_pick_${entry.id}`).row();
	}

	if (totalPages > 1) {
		if (page > 0) {
			keyboard.text("◀️ 上一页", `cmd_page_${page - 1}`);
		}
		keyboard.text(`${page + 1}/${totalPages}`, NOOP_PAGE_CALLBACK_DATA);
		if (page < totalPages - 1) {
			keyboard.text("下一页 ▶️", `cmd_page_${page + 1}`);
		}
		keyboard.row();
	}

	const filterButtons: Array<{ filter: CommandPickerFilter; icon: string }> = [
		{ filter: "all", icon: "🧭" },
		{ filter: "telepi", icon: "📱" },
		{ filter: "pi", icon: "⚡" },
	];
	for (const button of filterButtons) {
		const active = picker.filter === button.filter;
		const label = `${active ? "✅ " : ""}${button.icon} ${getCommandPickerFilterName(button.filter)} ${counts[button.filter]}`;
		keyboard.text(label, `cmd_filter_${button.filter}`);
	}
	keyboard.row();

	const summary =
		filteredEntries.length === 0
			? `暂无 ${getCommandPickerFilterName(picker.filter)} 命令`
			: `显示第 ${page * KEYBOARD_PAGE_SIZE + 1}-${page * KEYBOARD_PAGE_SIZE + pageEntries.length} 项, 共 ${filteredEntries.length} 项 ${getCommandPickerFilterName(picker.filter)} 命令`;

	const plainLines = [
		"命令菜单",
		`筛选: ${getCommandPickerFilterName(picker.filter)}`,
		`页码: ${page + 1}/${totalPages}`,
		summary,
		"",
		...(pageEntries.length > 0
			? pageEntries.map((entry) => {
					const detail =
						entry.kind === "pi"
							? `${entry.description} [${entry.source}]`
							: entry.description;
					return `${entry.label.replace(/^[^/]+\s*/, "")} — ${detail}`;
				})
			: [
					picker.filter === "pi"
						? "当前会话没有 Pi 命令"
						: "当前筛选没有命令",
				]),
		"",
		"点击下方按钮执行命令",
	];

	const htmlLines = [
		"<b>命令菜单</b>",
		`<i>筛选:</i> <b>${escapeHTML(getCommandPickerFilterName(picker.filter))}</b>`,
		`<i>页码:</i> ${page + 1}/${totalPages}`,
		`<i>${escapeHTML(summary)}</i>`,
		"",
		...(pageEntries.length > 0
			? pageEntries.map((entry) =>
					entry.kind === "pi"
						? `${escapeHTML(entry.label.replace(/^[^/]+\s*/, ""))} — ${escapeHTML(entry.description)} <i>(${escapeHTML(entry.source)})</i>`
						: `${escapeHTML(entry.label.replace(/^[^/]+\s*/, ""))} — ${escapeHTML(entry.description)}`,
				)
			: [
					picker.filter === "pi"
						? "<i>当前会话没有 Pi 命令</i>"
						: "<i>当前筛选没有命令</i>",
				]),
		"",
		"点击下方按钮执行命令",
	];

	return {
		text: htmlLines.join("\n"),
		fallbackText: plainLines.join("\n"),
		parseMode: "HTML",
		replyMarkup: keyboard,
		page,
		filteredEntries,
	};
}

export function createCommandPickerHandlers(deps: {
	bot: Bot<Context>;
	pendingCommandPickers: Map<string, PendingCommandPicker>;
	getTelegramTarget: (ctx: Context) => PiSessionContext | undefined;
	getContextKey: (target: PiSessionContext) => string;
	getOrCreateSession: (target: PiSessionContext) => Promise<PiSessionService>;
	syncChatScopedCommands: (
		target: PiSessionContext,
		slashCommands: SlashCommandInfo[],
	) => Promise<void>;
	isBusy: (target: PiSessionContext) => boolean;
	handleUserPrompt: (
		ctx: Context,
		target: PiSessionContext,
		userText: string,
		preloadedSlashCommands?: SlashCommandInfo[],
	) => Promise<boolean>;
	runPiResourceCommand?: (ctx: Context, target: PiSessionContext, commandText: string) => Promise<void>;
	runTelePiPickerCommand: (
		ctx: Context,
		target: PiSessionContext,
		command: string,
	) => Promise<void>;
	safeReply: (
		ctx: Context,
		text: string,
		options?: TextOptions,
		target?: PiSessionContext,
	) => Promise<void>;
	safeEditMessage: (
		target: PiSessionContext,
		messageId: number,
		text: string,
		options?: TextOptions,
	) => Promise<void>;
	sendTextMessage: (
		ctx: Context,
		target: PiSessionContext,
		text: string,
		options?: TextOptions,
	) => Promise<{ message_id: number }>;
}) {
	const {
		bot,
		pendingCommandPickers,
		getTelegramTarget,
		getContextKey,
		getOrCreateSession,
		syncChatScopedCommands,
		isBusy,
		handleUserPrompt,
		runTelePiPickerCommand,
		safeReply,
		safeEditMessage,
		sendTextMessage,
	} = deps;

	const getPendingCommandPicker = (
		target: PiSessionContext,
		messageId?: number,
	): { contextKey: string; picker: PendingCommandPicker } | undefined => {
		if (!messageId) {
			return undefined;
		}

		const contextKey = getContextKey(target);
		const picker = pendingCommandPickers.get(contextKey);
		if (!picker || picker.messageId !== messageId) {
			return undefined;
		}

		return { contextKey, picker };
	};

	const openCommandPicker = async (
		ctx: Context,
		target: PiSessionContext,
		options?: {
			messageId?: number;
			filter?: CommandPickerFilter;
			page?: number;
		},
	): Promise<void> => {
		const contextKey = getContextKey(target);
		const piSession = await getOrCreateSession(target);

		let slashCommands: SlashCommandInfo[];
		try {
			slashCommands = await piSession.listSlashCommands();
		} catch (error) {
			const failure = renderPrefixedError("无法加载命令", error);
			if (options?.messageId) {
				await safeEditMessage(target, options.messageId, failure.text, {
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
			return;
		}

		try {
			await syncChatScopedCommands(target, slashCommands);
		} catch (error) {
			console.error("Failed to sync chat-scoped Telegram commands", error);
		}

		const picker: PendingCommandPicker = {
			messageId: options?.messageId ?? 0,
			entries: buildCommandPickerEntries(slashCommands),
			filter: options?.filter ?? "all",
			page: options?.page ?? 0,
		};
		const rendered = renderCommandPickerState(picker);
		picker.page = rendered.page;

		if (options?.messageId) {
			await safeEditMessage(target, options.messageId, rendered.text, {
				fallbackText: rendered.fallbackText,
				parseMode: rendered.parseMode,
				replyMarkup: rendered.replyMarkup,
			});
			picker.messageId = options.messageId;
			pendingCommandPickers.set(contextKey, picker);
			return;
		}

		const message = await sendTextMessage(ctx, target, rendered.text, {
			fallbackText: rendered.fallbackText,
			parseMode: rendered.parseMode,
			replyMarkup: rendered.replyMarkup,
		});
		picker.messageId = message.message_id;
		pendingCommandPickers.set(contextKey, picker);
	};

	bot.callbackQuery(/^cmd_page_(\d+)$/, async (ctx) => {
		const target = getTelegramTarget(ctx);
		const messageId = ctx.callbackQuery.message?.message_id;
		const page = Number.parseInt(ctx.match?.[1] ?? "", 10);

		if (!target || !messageId || Number.isNaN(page)) {
			return;
		}

		const activePicker = getPendingCommandPicker(target, messageId);
		if (!activePicker) {
			await ctx.answerCallbackQuery({ text: "菜单已过期, 请重新发送 /commands" });
			return;
		}

		activePicker.picker.page = page;
		const rendered = renderCommandPickerState(activePicker.picker);
		activePicker.picker.page = rendered.page;
		pendingCommandPickers.set(activePicker.contextKey, activePicker.picker);

		await ctx.answerCallbackQuery();
		await safeEditMessage(target, messageId, rendered.text, {
			fallbackText: rendered.fallbackText,
			parseMode: rendered.parseMode,
			replyMarkup: rendered.replyMarkup,
		});
	});

	bot.callbackQuery(/^cmd_filter_(all|telepi|pi)$/, async (ctx) => {
		const target = getTelegramTarget(ctx);
		const messageId = ctx.callbackQuery.message?.message_id;
		const filter = ctx.match?.[1] as CommandPickerFilter | undefined;

		if (!target || !messageId || !filter) {
			return;
		}

		const activePicker = getPendingCommandPicker(target, messageId);
		if (!activePicker) {
			await ctx.answerCallbackQuery({ text: "菜单已过期, 请重新发送 /commands" });
			return;
		}

		activePicker.picker.filter = filter;
		activePicker.picker.page = 0;
		const rendered = renderCommandPickerState(activePicker.picker);
		activePicker.picker.page = rendered.page;
		pendingCommandPickers.set(activePicker.contextKey, activePicker.picker);

		await ctx.answerCallbackQuery({
			text: `显示 ${getCommandPickerFilterName(filter)} 命令`,
		});
		await safeEditMessage(target, messageId, rendered.text, {
			fallbackText: rendered.fallbackText,
			parseMode: rendered.parseMode,
			replyMarkup: rendered.replyMarkup,
		});
	});

	bot.callbackQuery(/^cmd_pick_(\d+)$/, async (ctx) => {
		const target = getTelegramTarget(ctx);
		const messageId = ctx.callbackQuery.message?.message_id;
		const index = Number.parseInt(ctx.match?.[1] ?? "", 10);

		if (!target || !messageId || Number.isNaN(index)) {
			return;
		}

		const activePicker = getPendingCommandPicker(target, messageId);
		if (!activePicker) {
			await ctx.answerCallbackQuery({ text: "菜单已过期, 请重新发送 /commands" });
			return;
		}

		const entry = activePicker.picker.entries.find((item) => item.id === index);
		if (!entry) {
			await ctx.answerCallbackQuery({ text: "菜单已过期, 请重新发送 /commands" });
			return;
		}

		if (entry.kind === "pi") {
			if (isBusy(target)) {
				await ctx.answerCallbackQuery({
					text: "请等待当前任务结束",
				});
				return;
			}

			pendingCommandPickers.delete(activePicker.contextKey);
			await ctx.answerCallbackQuery({
				text: `正在执行 ${trimLine(entry.commandText, 32)}`,
			});
			if (entry.source === "builtin" || isPiLocalOnlyCommand(entry.name)) await runTelePiPickerCommand(ctx, target, entry.name);
			else if (deps.runPiResourceCommand) await deps.runPiResourceCommand(ctx, target, entry.commandText);
			else await handleUserPrompt(ctx, target, entry.commandText);
			return;
		}

		pendingCommandPickers.delete(activePicker.contextKey);
		await ctx.answerCallbackQuery({
			text: `正在打开 ${trimLine(entry.commandText, 32)}`,
		});
		await runTelePiPickerCommand(ctx, target, entry.command);
	});

	return {
		openCommandPicker,
	};
}
