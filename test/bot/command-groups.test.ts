import { describe, expect, it } from "vitest";
import type { SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { COMMAND_GROUPS, getTelegramCommandName, localizePiCommandDescription } from "../../src/bot/command-menu-zh.js";
import { buildChatScopedCommands, buildCommandPickerEntries, TELEPI_LOCAL_COMMAND_NAMES } from "../../src/bot/slash-command.js";
import { renderCommandPickerState } from "../../src/bot/command-picker.js";
import { renderCommandHelp } from "../../src/bot/command-help.js";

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

  it("命令帮助保留完整参数、默认值和风险, HTML 对参数进行转义", () => {
    const plain = renderCommandHelp();
    const html = renderCommandHelp(true);
    for (const usage of ["/sessions --search <关键词>", "/sessions --repair", "/new [--workspace]", "/history [页码]", "/label clear <节点ID>", "/scoped_models [范围模式]", "/thoughts [s|status|on|off]", "/quote [s|status|on|off]", "/dequeue <任务ID>"]) expect(plain).toContain(usage);
    for (const text of ["不是断点恢复", "默认开启", "可能产生模型费用", "保存前确认"]) expect(plain).toContain(text);
    expect(html).toContain("<code>/sessions --search &lt;关键词&gt;</code>");
    expect(html).not.toContain("/scoped-models");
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

});
