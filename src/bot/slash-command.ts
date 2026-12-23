import { getCommandPriority, getTelegramCommandName, TELEPI_BOT_COMMANDS_ZH, localizePiCommandDescription } from "./command-menu-zh.js";
import { readFileSync } from "node:fs";
import { PI_BUILTIN_COMMANDS, PI_BUILTIN_NAMES } from "../pi-command-catalog.js";

import {
	parseFrontmatter,
	type SlashCommandInfo,
} from "@earendil-works/pi-coding-agent";

import { trimLine } from "./message-rendering.js";

export const TELEPI_BOT_COMMANDS = TELEPI_BOT_COMMANDS_ZH;

export const TELEPI_LOCAL_COMMAND_NAMES = new Set<string>([
	...TELEPI_BOT_COMMANDS.map((command) => command.command),
	"switch",
	"scoped_models",
]);

export type NormalizedSlashCommand = {
	name: string;
	text: string;
};

export type CommandPickerFilter = "all" | "telepi" | "pi";

export type CommandPickerEntry =
	| {
			id: number;
			kind: "telepi";
			command: string;
			description: string;
			label: string;
			commandText: string;
	  }
	| {
			id: number;
			kind: "pi";
			name: string;
			description: string;
			label: string;
			commandText: string;
			source: string;
	  };

export type TelepiNativeCommandMenuEntry = {
	id: string;
	label: string;
	commandText: string;
};

export type TelepiNativeCommandMenu = {
	name: string;
	bareCommandText: string;
	title: string;
	entries: TelepiNativeCommandMenuEntry[];
};

export function normalizeSlashCommand(
	text: string,
	botUsername?: string,
): NormalizedSlashCommand | undefined {
	const trimmed = text.trim();
	if (!trimmed.startsWith("/")) {
		return undefined;
	}

	const spaceIndex = trimmed.indexOf(" ");
	const rawCommand = (
		spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex)
	).slice(1);
	const args = spaceIndex === -1 ? "" : trimmed.slice(spaceIndex + 1).trim();
	const atIndex = rawCommand.indexOf("@");
	const rawName = atIndex === -1 ? rawCommand : rawCommand.slice(0, atIndex);
	const addressedBot =
		atIndex === -1 ? undefined : rawCommand.slice(atIndex + 1);

	if (!rawName) {
		return undefined;
	}

	if (
		addressedBot &&
		botUsername &&
		addressedBot.toLowerCase() !== botUsername.toLowerCase()
	) {
		return undefined;
	}

	return {
		name: rawName,
		text: args ? `/${rawName} ${args}` : `/${rawName}`,
	};
}

type SlashCommandInfoWithArgumentHint = SlashCommandInfo & {
	argumentHint?: string;
};

function normalizeArgumentHint(argumentHint: unknown): string | undefined {
	if (typeof argumentHint !== "string") {
		return undefined;
	}

	const trimmed = argumentHint.trim();
	return trimmed ? trimmed : undefined;
}

function readPromptArgumentHint(sourcePath: string): string | undefined {
	try {
		const { frontmatter } = parseFrontmatter<Record<string, unknown>>(
			readFileSync(sourcePath, "utf8"),
		);
		return normalizeArgumentHint(frontmatter["argument-hint"]);
	} catch {
		return undefined;
	}
}

function createSlashCommandArgumentHintResolver(): (
	command: SlashCommandInfo,
) => string | undefined {
	const hintBySourcePath = new Map<string, string | undefined>();

	return (command: SlashCommandInfo): string | undefined => {
		const commandWithMetadata = command as SlashCommandInfoWithArgumentHint;
		const directHint = normalizeArgumentHint(commandWithMetadata.argumentHint);
		if (directHint) {
			return directHint;
		}

		if (command.source !== "prompt") {
			return undefined;
		}

		const sourcePath =
			typeof command.sourceInfo?.path === "string"
				? command.sourceInfo.path.trim()
				: "";
		if (!sourcePath) {
			return undefined;
		}

		if (hintBySourcePath.has(sourcePath)) {
			return hintBySourcePath.get(sourcePath);
		}

		const argumentHint = readPromptArgumentHint(sourcePath);
		hintBySourcePath.set(sourcePath, argumentHint);
		return argumentHint;
	};
}

function getPiSlashCommandDisplayText(
	command: SlashCommandInfo,
	getSlashCommandArgumentHint: (
		command: SlashCommandInfo,
	) => string | undefined,
): string {
	const argumentHint = getSlashCommandArgumentHint(command);
	return argumentHint ? `/${command.name} ${argumentHint}` : `/${command.name}`;
}

function getPiSlashCommandLabel(
	command: SlashCommandInfo,
	getSlashCommandArgumentHint: (
		command: SlashCommandInfo,
	) => string | undefined,
): string {
	const displayText = getPiSlashCommandDisplayText(
		command,
		getSlashCommandArgumentHint,
	);

	const icon = localizePiCommandDescription(command.name, command.description, command.source).split(" ")[0];
	return `${icon} ${displayText}`;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function normalizeTelepiNativeCommandMenuEntry(
	entry: unknown,
): TelepiNativeCommandMenuEntry | undefined {
	if (!entry || typeof entry !== "object") {
		return undefined;
	}

	const candidate = entry as Partial<TelepiNativeCommandMenuEntry>;
	if (
		!isNonEmptyString(candidate.id) ||
		!isNonEmptyString(candidate.label) ||
		!isNonEmptyString(candidate.commandText)
	) {
		return undefined;
	}

	return {
		id: candidate.id.trim(),
		label: candidate.label.trim(),
		commandText: candidate.commandText.trim(),
	};
}

function getTelepiNativeCommandMenuEntries(
	command: SlashCommandInfo,
): TelepiNativeCommandMenuEntry[] | undefined {
	const bareIntegration = (
		command as {
			integrations?: {
				telepi?: { bare?: { kind?: string; entries?: unknown[] } };
			};
		}
	).integrations?.telepi?.bare;
	if (
		!bareIntegration ||
		bareIntegration.kind !== "native-menu" ||
		!Array.isArray(bareIntegration.entries)
	) {
		return undefined;
	}

	const entries = bareIntegration.entries
		.map((entry: unknown) => normalizeTelepiNativeCommandMenuEntry(entry))
		.filter(
			(entry): entry is TelepiNativeCommandMenuEntry => entry !== undefined,
		);

	return entries.length === bareIntegration.entries.length && entries.length > 0
		? entries
		: undefined;
}

function getOnlyMatchingCommand(
	slashCommands: SlashCommandInfo[],
	predicate: (command: SlashCommandInfo) => boolean,
): SlashCommandInfo | undefined {
	const matches = slashCommands.filter(predicate);
	return matches.length === 1 ? matches[0] : undefined;
}

export function getTelepiNativeCommandMenu(
	command: NormalizedSlashCommand,
	slashCommands: SlashCommandInfo[],
): TelepiNativeCommandMenu | undefined {
	if (command.text !== `/${command.name}`) {
		return undefined;
	}

	const matchingCommand = getOnlyMatchingCommand(
		slashCommands,
		(slashCommand) => slashCommand.name === command.name,
	);
	if (!matchingCommand) {
		return undefined;
	}

	const entries = getTelepiNativeCommandMenuEntries(matchingCommand);
	if (!entries) {
		return undefined;
	}

	return {
		name: matchingCommand.name,
		bareCommandText: `/${matchingCommand.name}`,
		title: `/${matchingCommand.name}`,
		entries,
	};
}

export function rewriteSlashCommandForTelegram(
	command: NormalizedSlashCommand,
	_slashCommands: SlashCommandInfo[],
): string {
	return command.text;
}

export function getCommandPickerFilterName(
	filter: CommandPickerFilter,
): string {
	switch (filter) {
		case "telepi":
			return "TelePi";
		case "pi":
			return "Pi";
		case "all":
		default:
			return "全部";
	}
}

export function getCommandPickerCounts(
	entries: CommandPickerEntry[],
): Record<CommandPickerFilter, number> {
	return {
		all: entries.length,
		telepi: entries.filter((entry) => entry.kind === "telepi").length,
		pi: entries.filter((entry) => entry.kind === "pi").length,
	};
}

export function filterCommandPickerEntries(
	entries: CommandPickerEntry[],
	filter: CommandPickerFilter,
): CommandPickerEntry[] {
	if (filter === "all") {
		return entries;
	}

	return entries.filter((entry) => entry.kind === filter);
}

export function buildCommandPickerEntries(
	slashCommands: SlashCommandInfo[],
): CommandPickerEntry[] {
	const getSlashCommandArgumentHint = createSlashCommandArgumentHintResolver();
	const telepiEntries = TELEPI_BOT_COMMANDS.filter(
		(command) => command.command !== "commands" && !PI_BUILTIN_NAMES.has(command.command),
	).map((command, index) => ({
		id: index,
		kind: "telepi" as const,
		command: command.command,
		description: command.description,
		label: `${command.description.split(" ")[0]} /${command.command}`,
		commandText: `/${command.command}`,
	}));

	const builtins = PI_BUILTIN_COMMANDS.map(command => ({
		name: command.name,
		description: localizePiCommandDescription(command.name, command.description),
		label: `${localizePiCommandDescription(command.name).split(" ")[0]} /${getTelegramCommandName(command.name)}${command.argumentHint ? ` ${command.argumentHint}` : ""}`,
		source: "builtin",
	}));
	const piEntries = slashCommands.filter(command => !PI_BUILTIN_NAMES.has(command.name) && !TELEPI_LOCAL_COMMAND_NAMES.has(command.name)).map((command, index) => ({
		id: telepiEntries.length + builtins.length + index,
		kind: "pi" as const,
		name: command.name,
		description: localizePiCommandDescription(command.name, command.description, command.source),
		label: getPiSlashCommandLabel(command, getSlashCommandArgumentHint),
		commandText: `/${command.name}`,
		source: command.source,
	}));

	const builtinEntries: CommandPickerEntry[] = builtins.map((command, index) => ({ ...command, id: telepiEntries.length + index, kind: "pi", commandText: `/${getTelegramCommandName(command.name)}` }));
	return [...telepiEntries, ...builtinEntries, ...piEntries].sort((a, b) =>
		getCommandPriority(a.kind === "pi" ? a.name : a.command, a.kind === "pi" ? a.source : undefined) -
		getCommandPriority(b.kind === "pi" ? b.name : b.command, b.kind === "pi" ? b.source : undefined));
}

function isTelegramNativeCommandName(name: string): boolean {
	return /^[a-z0-9_]{1,32}$/.test(name);
}

export function buildChatScopedCommands(
	slashCommands: SlashCommandInfo[],
): Array<{ command: string; description: string }> {
	const commands: Array<{ command: string; description: string }> =
		TELEPI_BOT_COMMANDS.map((command) => ({
			command: command.command,
			description: command.description,
		}));
	const seen = new Set([...TELEPI_BOT_COMMANDS.map(command => command.command), "switch"]);

	for (const slashCommand of [...PI_BUILTIN_COMMANDS, ...slashCommands]) {
		const originalName = slashCommand.name.replace(/^\/+/, "").trim();
		const name = getTelegramCommandName(originalName);
		if (!isTelegramNativeCommandName(name) || seen.has(name)) {
			continue;
		}

		seen.add(name);
		commands.push({
			command: name,
			description: trimLine(
				localizePiCommandDescription(originalName, slashCommand.description, "source" in slashCommand ? String(slashCommand.source) : undefined),
				256,
			),
		});
	}

	if (commands.length > 100) {
		console.warn(
			`Telegram supports at most 100 commands per scope; truncating ${commands.length} commands to 100.`,
		);
	}

	const sources = new Map(slashCommands.map(command => [command.name, command.source]));
	commands.sort((a, b) => getCommandPriority(a.command, sources.get(a.command)) - getCommandPriority(b.command, sources.get(b.command)));
	return commands.slice(0, 100);
}

export function buildChatScopedCommandSignature(
	commands: Array<{ command: string; description: string }>,
): string {
	return JSON.stringify(commands);
}
