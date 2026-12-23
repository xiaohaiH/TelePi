import { afterEach, describe, expect, it, vi } from "vitest";
import type { PiSessionInfo } from "../../src/pi-session.js";
import * as formatModule from "../../src/format.js";
import { renderCommandHelp } from "../../src/bot/command-help.js";

import {
  appendWithCap,
  buildStreamingPreview,
  findPreferredSplitIndex,
  formatMarkdownMessage,
  formatToolSummaryLine,
  renderDialogPanel,
  renderExtensionError,
  renderExtensionNotice,
  renderFailedText,
  getWorkspaceShortName,
  renderHelpHTML,
  renderHelpPlain,
  renderPromptFailure,
  renderSessionInfoHTML,
  renderSessionInfoPlain,
  renderToolEndMessage,
  renderToolStartMessage,
  renderVoiceSupportHTML,
  renderVoiceSupportPlain,
  splitMarkdownForTelegram,
  splitTelegramText,
  stripHtml,
  summarizeToolOutput,
  trimLine,
  isMessageNotModifiedError,
  isTelegramParseError,
} from "../../src/bot/message-rendering.js";

describe("bot message rendering helpers", () => {
  const info: PiSessionInfo = {
    sessionId: "session-1234",
    sessionFile: "/tmp/session.jsonl",
    workspace: "/workspace/project",
    sessionName: "My Session",
    modelFallbackMessage: "Using fallback model",
    model: "anthropic/claude-sonnet-4-5",
    thinkingLevel: "medium",
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders session info and help in plain text and HTML", () => {
    expect(renderSessionInfoPlain(info)).toContain("Session ID: session-1234");
    expect(renderSessionInfoPlain(info)).toContain("Model note: Using fallback model");
    expect(renderSessionInfoPlain(info)).toContain("Thinking level: medium");
    expect(renderSessionInfoHTML(info)).toContain("<b>Session ID:</b>");
    expect(renderSessionInfoHTML(info)).toContain("<b>Thinking level:</b> <code>medium</code>");
    expect(renderSessionInfoHTML(info)).toContain("<code>/tmp/session.jsonl</code>");

    expect(renderHelpPlain(info)).toContain("/commands — 浏览固定命令和当前动态资源");
    expect(renderHelpPlain(info)).toContain("/thinking [level]");
    expect(renderHelpPlain(info)).toContain("/resume [path|id]");
    expect(renderHelpPlain(info)).toContain("/new [--workspace]");
    expect(renderHelpPlain(info)).toContain("每个 Telegram 聊天和话题独立保存会话与重试记录");
    expect(renderHelpHTML(info)).toContain("<code>/sessions [path|id]</code>");
    expect(renderHelpHTML(info)).toContain("<code>/thinking [level]</code>");
    expect(renderHelpHTML(info)).toContain("/export");
    expect(renderHelpHTML(info)).toContain("本机处理");
    expect(renderHelpHTML(info)).toContain("<b>注意事项</b>");
  });

  it("命令帮助保留完整参数、默认值和风险, HTML 对参数进行转义", () => {
    const plain = renderCommandHelp();
    const html = renderCommandHelp(true);
    for (const usage of ["/sessions --search <关键词>", "/sessions --repair", "/new [--workspace]", "/history [页码]", "/label clear <节点ID>", "/scoped_models [范围模式]", "/thoughts [s|status|on|off]", "/quote [s|status|on|off]", "/dequeue <任务ID>"]) expect(plain).toContain(usage);
    for (const text of ["不是断点恢复", "默认开启", "可能产生模型费用", "保存前确认"]) expect(plain).toContain(text);
    expect(html).toContain("<code>/sessions --search &lt;关键词&gt;</code>");
    expect(html).not.toContain("/scoped-models");
  });

  it("renders session diagnostics with warning, error, and info sections", () => {
    const diagnosticsInfo: PiSessionInfo = {
      ...info,
      diagnostics: [
        { type: "warning", message: "Project settings: failed to parse .pi/settings.json" },
        { type: "error", message: 'Failed to load extension "/ext/bad.ts": boom' },
        { type: "info", message: "Session will continue with the current workspace." },
        { type: "warning", message: "Theme issue (/themes/missing.json): theme path does not exist" },
      ],
    };

    expect(renderSessionInfoPlain(diagnosticsInfo)).toContain("Errors:");
    expect(renderSessionInfoPlain(diagnosticsInfo)).toContain('- Failed to load extension "/ext/bad.ts": boom');
    expect(renderSessionInfoPlain(diagnosticsInfo)).toContain("Warnings:");
    expect(renderSessionInfoPlain(diagnosticsInfo)).toContain("- Project settings: failed to parse .pi/settings.json");
    expect(renderSessionInfoPlain(diagnosticsInfo)).toContain("Notes:");
    expect(renderSessionInfoPlain(diagnosticsInfo)).toContain("- Session will continue with the current workspace.");
    expect(renderSessionInfoHTML(diagnosticsInfo)).toContain("<b>Errors:</b>");
    expect(renderSessionInfoHTML(diagnosticsInfo)).toContain("<b>Warnings:</b>");
    expect(renderSessionInfoHTML(diagnosticsInfo)).toContain("<b>Notes:</b>");
    expect(renderSessionInfoHTML(diagnosticsInfo)).toContain("Session will continue with the current workspace.");
  });

  it("renders voice support, dialog panels, tool updates, and tool summaries", () => {
    expect(renderVoiceSupportPlain(["openai", "parakeet"]))
      .toBe("Voice transcription: openai, parakeet.");
    expect(renderVoiceSupportHTML([], "Missing ffmpeg")).toContain("⚠️ Missing ffmpeg");

    const dialogPanel = renderDialogPanel("Pick one", ["2 options available.", "Use the buttons below."], "🧭");
    expect(dialogPanel.parseMode).toBe("HTML");
    expect(dialogPanel.text).toContain("<pre>");
    expect(dialogPanel.fallbackText).toContain("┌");
    expect(dialogPanel.fallbackText).toContain("🧭 Pick one");
    expect(dialogPanel.fallbackText).toContain("Use the buttons below.");

    expect(renderToolStartMessage("bash")).toEqual({
      text: "<b>🔧 Running:</b> <code>bash</code>",
      fallbackText: "🔧 Running: bash",
      parseMode: "HTML",
    });

    const toolEnd = renderToolEndMessage("bash", "done", false);
    expect(toolEnd.text).toContain("✅");
    expect(toolEnd.text).toContain("<pre>done</pre>");
    expect(toolEnd.fallbackText).toContain("done");

    expect(formatToolSummaryLine(new Map([[
      "read", 1,
    ], ["bash", 2]]))).toBe("🔧 3 tools used: bash ×2, read");
    expect(formatToolSummaryLine(new Map())).toBe("");
  });

  it("renders prompt and extension failures consistently", () => {
    expect(renderPromptFailure("partial output", new Error("something failed")))
      .toBe("partial output\n\n⚠️ something failed");
    expect(renderPromptFailure("", new Error("Aborted by user"))).toBe("⏹ Aborted");

    expect(renderFailedText(new Error("boom"))).toEqual({
      text: "<b>Failed:</b> boom",
      fallbackText: "Failed: boom",
      parseMode: "HTML",
    });

    expect(renderExtensionNotice("Heads up", "warning")).toEqual({
      text: "<b>⚠️</b> Heads up",
      fallbackText: "⚠️ Heads up",
      parseMode: "HTML",
    });

    expect(renderExtensionError("command:review", "command", "No diff found")).toEqual({
      text: "<b>❌ /review failed:</b> No diff found",
      fallbackText: "❌ /review failed: No diff found",
      parseMode: "HTML",
    });
  });

  it("splits Telegram text and markdown into safe chunks", () => {
    const chunks = splitTelegramText(`${"a".repeat(3900)}\n${"b".repeat(3900)}`);
    expect(chunks).toHaveLength(2);
    expect(chunks.every((chunk) => chunk.length <= 4000)).toBe(true);

    const markdown = "<".repeat(2500);
    const renderedChunks = splitMarkdownForTelegram(markdown);
    expect(renderedChunks.length).toBeGreaterThan(1);
    expect(renderedChunks.every((chunk) => chunk.text.length <= 4000)).toBe(true);
    expect(renderedChunks.map((chunk) => chunk.sourceText).join("")).toBe(markdown);
  });

  it("格式化异常时记录错误并回退纯文本", () => {
    const formattingError = new Error("模拟格式化失败");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(formatModule, "formatTelegramHTML").mockImplementation(() => {
      throw formattingError;
    });

    expect(formatMarkdownMessage("hello <world>")).toEqual({
      text: "hello <world>",
      fallbackText: "hello <world>",
      parseMode: undefined,
    });
    expect(errorLog).toHaveBeenCalledExactlyOnceWith("Failed to format Telegram HTML, falling back to plain text", formattingError);
  });

  it("provides utility helpers for previews and string cleanup", () => {
    expect(findPreferredSplitIndex("line1\nline2", 6)).toBe(5);
    expect(findPreferredSplitIndex("word1 word2", 8)).toBe(5);
    expect(findPreferredSplitIndex("abcdef", 3)).toBe(3);

    expect(buildStreamingPreview("a".repeat(3801))).toContain("… streaming (preview truncated)");
    expect(appendWithCap("abc", "def", 4)).toBe("cdef");
    expect(summarizeToolOutput(`  ${"x".repeat(510)}  `)).toBe(`${"x".repeat(500)}\n…`);
    expect(trimLine("one   two\nthree", 7)).toBe("one tw…");
    expect(stripHtml("<b>Hello</b> <code>world</code>")).toBe("Hello world");
    expect(getWorkspaceShortName("/workspace/project")).toBe("project");
    expect(getWorkspaceShortName("C:\\workspace\\project")).toBe("project");
  });

  it("recognizes Telegram parse and message-not-modified errors", () => {
    expect(isMessageNotModifiedError(new Error("Bad Request: message is not modified"))).toBe(true);
    expect(isMessageNotModifiedError(new Error("other"))).toBe(false);

    expect(isTelegramParseError(new Error("Bad Request: can't parse entities"))).toBe(true);
    expect(isTelegramParseError(new Error("unsupported start tag at byte offset 1"))).toBe(true);
    expect(isTelegramParseError(new Error("Entity name expected"))).toBe(true);
    expect(isTelegramParseError(new Error("plain failure"))).toBe(false);
  });
});
