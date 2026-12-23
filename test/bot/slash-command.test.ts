import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { COMMAND_GROUPS, getTelegramCommandName, TELEPI_BOT_COMMANDS_ZH, localizePiCommandDescription } from "../../src/bot/command-menu-zh.js";
import { renderCommandPickerState } from "../../src/bot/command-picker.js";
import { renderCommandHelp } from "../../src/bot/command-help.js";
import { PI_BUILTIN_COMMANDS, PI_BUILTIN_NAMES } from "../../src/pi-command-catalog.js";
import type { SlashCommandInfo } from "@earendil-works/pi-coding-agent";

import {
	buildChatScopedCommandSignature,
	buildChatScopedCommands,
	buildCommandPickerEntries,
	filterCommandPickerEntries,
	getCommandPickerCounts,
	getCommandPickerFilterName,
	getTelepiNativeCommandMenu,
	normalizeSlashCommand,
	rewriteSlashCommandForTelegram,
	TELEPI_BOT_COMMANDS,
	TELEPI_LOCAL_COMMAND_NAMES,
	type TelepiNativeCommandMenuEntry,
} from "../../src/bot/slash-command.js";

function createSourceInfo(filePath: string) {
	return {
		path: filePath,
		source: "local" as const,
		scope: "project" as const,
		origin: "top-level" as const,
	};
}

/** 测试元数据包含 TelePi 自有集成字段, 不修改 SDK 的公共类型 */
type TelepiSlashCommandInfo = SlashCommandInfo & {
	integrations?: {
		telepi?: {
			bare?: {
				kind: "native-menu";
				entries: TelepiNativeCommandMenuEntry[];
			};
		};
	};
};

function makeSlashCommand(
	name: string,
	overrides: Partial<TelepiSlashCommandInfo> = {},
): TelepiSlashCommandInfo {
	return {
		name,
		description: `${name} command`,
		source: "extension",
		sourceInfo: createSourceInfo(`/ext/${name}.ts`) as any,
		...overrides,
	};
}

describe("bot slash-command helpers", () => {
	let tempDir: string | undefined;

	afterEach(() => {
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
			tempDir = undefined;
		}
	});

	it("normalizes slash commands and respects addressed bot usernames", () => {
		expect(normalizeSlashCommand("/review foo bar")).toEqual({
			name: "review",
			text: "/review foo bar",
		});

		expect(normalizeSlashCommand("/review@TelePiBot foo", "telepibot")).toEqual(
			{
				name: "review",
				text: "/review foo",
			},
		);

		expect(
			normalizeSlashCommand("/review@OtherBot foo", "telepibot"),
		).toBeUndefined();
		expect(normalizeSlashCommand("not a command", "telepibot")).toBeUndefined();
		expect(normalizeSlashCommand("/", "telepibot")).toBeUndefined();
	});

	it("detects TelePi bare native menus from discovered slash command metadata", () => {
		const entries = [
			{ id: "list", label: "📋 /cron list", commandText: "/cron list" },
			{ id: "status", label: "📊 /cron status", commandText: "/cron status" },
			{ id: "add", label: "➕ /cron add", commandText: "/cron add" },
			{ id: "manage", label: "🛠️ /cron manage", commandText: "/cron manage" },
		];
		const slashCommands: SlashCommandInfo[] = [
			makeSlashCommand("cron", {
				description: "Manage PiCron schedules",
				integrations: {
					telepi: {
						bare: {
							kind: "native-menu",
							entries,
						},
					},
				},
			}),
		];

		expect(
			getTelepiNativeCommandMenu(
				{ name: "cron", text: "/cron" },
				slashCommands,
			),
		).toEqual({
			name: "cron",
			bareCommandText: "/cron",
			title: "/cron",
			entries,
		});
	});

	it("treats missing or invalid native menu metadata as a normal slash command", () => {
		expect(
			getTelepiNativeCommandMenu({ name: "cron", text: "/cron" }, [
				makeSlashCommand("cron", { description: "Manage PiCron schedules" }),
			]),
		).toBeUndefined();

		expect(
			getTelepiNativeCommandMenu({ name: "cron", text: "/cron" }, [
				makeSlashCommand("cron", {
					description: "Manage PiCron schedules",
					integrations: {
						telepi: {
							bare: {
								kind: "native-menu",
								entries: [
									{
										id: "list",
										label: "📋 /cron list",
										commandText: "/cron list",
									},
									{
										id: "broken",
										label: "",
										commandText: "/cron status",
									},
								],
							},
						},
					},
				}),
			]),
		).toBeUndefined();
	});

	it("命令选择器按类别排序并保留动态资源参数提示", () => {
		tempDir = mkdtempSync(path.join(tmpdir(), "telepi-slash-command-"));
		const reviewPromptPath = path.join(tempDir, "review.md");
		writeFileSync(
			reviewPromptPath,
			[
				"---",
				"description: Review recent changes",
				'argument-hint: "<PR-URL>"',
				"---",
				"Review changes.",
				"",
			].join("\n"),
		);

		const slashCommands: SlashCommandInfo[] = [
			{
				name: "review",
				description: "Review recent changes",
				source: "prompt",
				sourceInfo: createSourceInfo(reviewPromptPath),
			},
			{
				name: "skill:browser-tools",
				description: "Browser tools",
				source: "skill",
				sourceInfo: createSourceInfo("/skills/browser.md"),
			},
			{
				name: "deploy",
				description: "Deploy app",
				source: "extension",
				sourceInfo: createSourceInfo("/ext/deploy.ts"),
			},
			{
				name: "agentic",
				description: "Agent action",
				source: "agent" as any,
				sourceInfo: createSourceInfo("/agentic"),
			},
		];

		const entries = buildCommandPickerEntries(slashCommands);

		expect(entries[0]).toMatchObject({
			kind: "telepi",
			command: "sessions",
			label: "💬 /sessions",
			commandText: "/sessions",
		});
		expect(
			entries.some(
				(entry) => entry.kind === "telepi" && entry.command === "commands",
			),
		).toBe(false);

		expect(entries.slice(-4)).toEqual([
			expect.objectContaining({ kind: "pi", name: "deploy", label: "🧩 /deploy" }),
			expect.objectContaining({ kind: "pi", name: "agentic", label: "🧩 /agentic" }),
			expect.objectContaining({ kind: "pi", name: "review", label: "📝 /review <PR-URL>", commandText: "/review" }),
			expect.objectContaining({ kind: "pi", name: "skill:browser-tools", label: "🛠 /skill:browser-tools" }),
		]);
	});

	it("uses direct argumentHint metadata without needing prompt file reads", () => {
		const entries = buildCommandPickerEntries([
			{
				name: "review",
				description: "Review recent changes",
				source: "prompt",
				argumentHint: "<PR-URL>",
				sourceInfo: createSourceInfo("/missing/review.md"),
			} as SlashCommandInfo & { argumentHint: string },
		]);

		expect(entries).toContainEqual(
			expect.objectContaining({
				kind: "pi",
				name: "review",
				label: "📝 /review <PR-URL>",
			}),
		);
	});

	it("gracefully skips argument hints when prompt metadata is unavailable", () => {
		const entries = buildCommandPickerEntries([
			{
				name: "review",
				description: "Review recent changes",
				source: "prompt",
				sourceInfo: createSourceInfo("/missing/review.md"),
			},
			{
				name: "deploy",
				description: "Deploy app",
				source: "extension",
				sourceInfo: createSourceInfo("/ext/deploy.ts"),
			},
		]);

		expect(entries).toContainEqual(
			expect.objectContaining({
				kind: "pi",
				name: "review",
				label: "📝 /review",
			}),
		);
		expect(entries).toContainEqual(
			expect.objectContaining({
				kind: "pi",
				name: "deploy",
				label: "🧩 /deploy",
			}),
		);
	});

	it("filters and counts command picker entries by kind", () => {
		const entries = buildCommandPickerEntries([
			{
				name: "review",
				description: "Review",
				source: "prompt",
				sourceInfo: createSourceInfo("/prompts/review.md"),
			},
			{
				name: "deploy",
				description: "Deploy",
				source: "extension",
				sourceInfo: createSourceInfo("/ext/deploy.ts"),
			},
		]);

		expect(getCommandPickerFilterName("all")).toBe("全部");
		expect(getCommandPickerFilterName("telepi")).toBe("TelePi");
		expect(getCommandPickerFilterName("pi")).toBe("Pi");

		expect(getCommandPickerCounts(entries)).toEqual({
			all: entries.length,
			telepi: TELEPI_BOT_COMMANDS.filter(command => command.command !== "commands" && !PI_BUILTIN_NAMES.has(command.command)).length,
			pi: PI_BUILTIN_COMMANDS.length + 2,
		});

		expect(
			filterCommandPickerEntries(entries, "telepi").every(
				(entry) => entry.kind === "telepi",
			),
		).toBe(true);
		expect(
			filterCommandPickerEntries(entries, "pi").every(
				(entry) => entry.kind === "pi",
			),
		).toBe(true);
		expect(filterCommandPickerEntries(entries, "all")).toEqual(entries);
	});

	it("passes slash commands through unchanged for Telegram", () => {
		expect(
			rewriteSlashCommandForTelegram({ name: "cron", text: "/cron" }, [
				{
					name: "cron",
					description: "Manage PiCron schedules",
					source: "extension",
				} as SlashCommandInfo,
			]),
		).toBe("/cron");

		expect(
			rewriteSlashCommandForTelegram({ name: "cron", text: "/cron add" }, [
				{
					name: "cron",
					description: "Manage PiCron schedules",
					source: "extension",
				} as SlashCommandInfo,
			]),
		).toBe("/cron add");

		expect(
			rewriteSlashCommandForTelegram({ name: "review", text: "/review repo" }, [
				{
					name: "cron",
					description: "Manage PiCron schedules",
					source: "extension",
				} as SlashCommandInfo,
			]),
		).toBe("/review repo");
	});

	it("原生命令菜单按推荐顺序排列, 扩展按原顺序追加", () => {
		const commands = buildChatScopedCommands([
			{ name: "z_custom", description: "扩展甲", source: "extension" },
			{ name: "a_custom", description: "扩展乙", source: "extension" },
		] as SlashCommandInfo[]);
		expect(commands.map(item => item.command)).toEqual([
			"sessions", "new", "history", "session", "name", "resume", "sync", "handback",
			"abort", "retry", "queue", "dequeue", "clear_queue", "cancel_files",
			"model", "thinking", "context", "compact", "scoped_models",
			"thoughts", "quote", "notify", "copy", "tree", "branch", "fork", "clone", "label",
			"settings", "reload", "export", "import", "health", "restart", "changelog", "help", "commands", "start",
			"login", "logout", "trust", "share", "bug", "hotkeys", "quit",
			"z_custom", "a_custom",
		]);
		expect(commands.find(item => item.command === "copy")?.description).toBe("👁 重发上一条回复");
		expect(commands.find(item => item.command === "retry")?.description).toBe("📋 重试上一条任务");
	});

	it("builds chat-scoped commands for Telegram and filters unsupported or conflicting names", () => {
		const longDescription = "中文".repeat(200);
		const commands = buildChatScopedCommands([
			{
				name: "review",
				description: longDescription,
				source: "prompt",
				sourceInfo: createSourceInfo("/prompts/review.md"),
			},
			{
				name: "switch",
				description: "Conflicts with local command",
				source: "extension",
				sourceInfo: createSourceInfo("/ext/switch.ts"),
			},
			{
				name: "skill:browser-tools",
				description: "Not Telegram-native",
				source: "skill",
				sourceInfo: createSourceInfo("/skills/browser.md"),
			},
			{
				name: "Review",
				description: "Duplicate after lowercasing",
				source: "prompt",
				sourceInfo: createSourceInfo("/prompts/review-duplicate.md"),
			},
		]);

		expect(commands).toEqual([
			...buildChatScopedCommands([]),
			{
				command: "review",
				description: `📝 ${longDescription.slice(0, 252)}…`,
			},
		]);

		expect(buildChatScopedCommandSignature(commands)).toBe(
			JSON.stringify(commands),
		);
	});
});

describe("命令菜单分类与中文描述", () => {
  const resources = [
    { name: "skill_demo", description: "执行技能", source: "skill" },
    { name: "template_demo", description: "生成文档", source: "prompt" },
    { name: "extension_b", description: "扩展乙", source: "extension" },
    { name: "extension_a", description: "扩展甲", source: "extension" },
  ] as SlashCommandInfo[];

  it("固定描述为中文且图标后只有一个空格, 原生菜单与选择器保持一致", () => {
    const native = buildChatScopedCommands([]);
    expect(new Set(native.map(command => command.command)).size).toBe(native.length);
    expect(native.map(command => command.command)).toEqual(COMMAND_GROUPS.flatMap(group => group.commands.map(([name]) => name)));
    for (const group of COMMAND_GROUPS) for (const [name, text] of group.commands) {
      expect(name).toMatch(/^[a-z0-9_]{1,32}$/);
      expect(text).toMatch(/[\u3400-\u9fff]/);
      expect(text).not.toMatch(/^\s|\||\n/);
      expect(native.find(command => command.command === name)?.description).toBe(`${group.icon} ${text}`);
    }
    for (const name of ["queue", "clear_queue", "dequeue", "cancel_files"]) {
      expect(TELEPI_BOT_COMMANDS_ZH.some(command => command.command === name)).toBe(true);
    }
    const picker = buildCommandPickerEntries([]);
    expect(new Set(picker.map(entry => entry.id)).size).toBe(picker.length);
    expect(picker.map(entry => entry.commandText.slice(1))).toEqual(native.map(command => command.command).filter(name => name !== "commands"));
    for (const entry of picker) {
      const name = entry.commandText.slice(1);
      expect(entry.description).toBe(native.find(command => command.command === name)?.description);
      expect(entry.label.startsWith(`${entry.description.split(" ")[0]} /${name}`)).toBe(true);
    }
  });

  it("动态资源按扩展、模板、技能分组, 同类保留返回顺序", () => {
    const native = buildChatScopedCommands(resources).slice(-4);
    expect(native).toEqual([
      { command: "extension_b", description: "🧩 扩展乙" },
      { command: "extension_a", description: "🧩 扩展甲" },
      { command: "template_demo", description: "📝 生成文档" },
      { command: "skill_demo", description: "🛠 执行技能" },
    ]);
    const picker = buildCommandPickerEntries(resources).slice(-4);
    expect(picker.map(entry => entry.commandText)).toEqual(native.map(command => `/${command.command}`));
    expect(picker.map(entry => entry.description)).toEqual(native.map(command => command.description));
    const panel = renderCommandPickerState({ entries: buildCommandPickerEntries([]), filter: "all", page: 0, messageId: 1 });
    expect(panel.text).toContain("/sessions — 💬 选择会话");
    expect(panel.text).not.toContain("💬 /sessions — 💬");
  });

  it("只映射 scoped-models, 不占用其他扩展名或重复显示", () => {
    const commands = buildChatScopedCommands([
      { name: "scoped_models", description: "同名扩展", source: "extension" },
      { name: "scoped-models", description: "重复 SDK 项", source: "extension" },
      { name: "other-name", description: "其他扩展", source: "extension" },
    ] as SlashCommandInfo[]);
    expect(commands.filter(command => command.command === "scoped_models")).toEqual([{ command: "scoped_models", description: "🧠 设置模型范围" }]);
    expect(commands.some(command => command.command.includes("-"))).toBe(false);
    expect(TELEPI_LOCAL_COMMAND_NAMES.has("scoped_models")).toBe(true);
    expect(getTelegramCommandName("other-name")).toBe("other-name");
    const entries = buildCommandPickerEntries([{ name: "scoped_models", description: "同名扩展", source: "extension" }] as SlashCommandInfo[]);
    expect(entries.filter(entry => entry.commandText === "/scoped_models")).toEqual([expect.objectContaining({
      kind: "pi", name: "scoped-models", source: "builtin", label: "🧠 /scoped_models", description: "🧠 设置模型范围",
    })]);
    expect(entries.some(entry => entry.commandText === "/scoped-models")).toBe(false);
    expect(localizePiCommandDescription("scoped-models")).toBe(localizePiCommandDescription("scoped_models"));
  });

  it("精简入口同时更新菜单、选择器和帮助, 不保留旧命令别名", () => {
    const native = buildChatScopedCommands([]);
    const picker = buildCommandPickerEntries([]);
    for (const [current, previous] of [["cancel_files", "cancelattachments"], ["notify", "notifications"], ["dequeue", "removequeue"], ["clear_queue", "clearqueue"]]) {
      expect(native.filter(entry => entry.command === current)).toHaveLength(1);
      expect(picker.filter(entry => entry.commandText === `/${current}`)).toHaveLength(1);
      expect(renderCommandHelp()).toContain(`/${current}`);
      expect(TELEPI_LOCAL_COMMAND_NAMES.has(current)).toBe(true);
      expect(TELEPI_LOCAL_COMMAND_NAMES.has(previous)).toBe(false);
      expect(native.some(entry => entry.command === previous)).toBe(false);
      expect(picker.some(entry => entry.commandText === `/${previous}`)).toBe(false);
      expect(renderCommandHelp()).not.toContain(`/${previous}`);
    }
  });

  it("已知 Pi 命令中文化, 未知扩展使用通用中文, 不查原型链", () => {
    expect(localizePiCommandDescription("compact", "Compact context")).toBe("🧠 压缩上下文");
    expect(localizePiCommandDescription("custom", "Custom command")).toBe("🧩 运行扩展命令");
    expect(localizePiCommandDescription("__proto__")).toBe("🧩 运行扩展命令");
    expect(localizePiCommandDescription("custom", "已有中文说明")).toBe("🧩 已有中文说明");
  });

  it("聊天菜单保留本地队列命令, 不被同名扩展覆盖", () => {
    const result = buildChatScopedCommands([
      { name: "dequeue", description: "custom", source: "extension" },
      { name: "custom", description: "English description", source: "extension" },
    ] as SlashCommandInfo[]);
    expect(result.filter(item => item.command === "dequeue")).toHaveLength(1);
    expect(result.find(item => item.command === "custom")?.description).toContain("🧩 运行扩展命令");
  });

  it("命令面板标题、筛选和提示中文化", () => {
    const panel = renderCommandPickerState({ entries: buildCommandPickerEntries([]), filter: "all", page: 0, messageId: 1 });
    for (const text of ["命令菜单", "筛选:", "全部", "点击下方按钮执行命令"]) expect(panel.text).toContain(text);
  });
});
