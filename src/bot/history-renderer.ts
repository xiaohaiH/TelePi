export interface HistoryPages { pages: string[]; shownMessages: number; truncated: boolean }
const MAX_MESSAGES = 1000;
const MAX_TEXT = 300000;
const PAGE_UNITS = 3000;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
function tail(text: string, maximum: number): string {
  let start = Math.max(0, text.length - maximum);
  const code = text.charCodeAt(start);
  if (start > 0 && code >= 0xdc00 && code <= 0xdfff) start++;
  return text.slice(start);
}
function timeLabel(value: unknown): string {
  if ((typeof value !== "string" && typeof value !== "number") || (typeof value === "string" && value.length > 80)) return "时间未知";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : "时间未知";
}

/** 只读取当前分支用户/助手文字, 按开关包含模型返回的思考, 不读取工具结果或系统指令 */
export function buildHistoryPages(entries: readonly unknown[], showThinking = false): HistoryPages {
  const rows: string[] = [];
  let remaining = MAX_TEXT;
  let truncated = false;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (!record(entry) || entry.type !== "message" || !record(entry.message)) continue;
    const message = entry.message;
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (rows.length >= MAX_MESSAGES || remaining <= 0) { truncated = true; break; }
    const content = message.content;
    const pieces: string[] = [];
    let clipped = false;
    const take = (text: string) => {
      if (!text.length) return;
      if (remaining <= 0) { clipped = true; return; }
      const kept = tail(text, remaining);
      if (kept.length < text.length) clipped = true;
      remaining -= kept.length;
      pieces.unshift(kept);
    };
    if (typeof content === "string") take(content);
    else if (Array.isArray(content)) {
      for (let blockIndex = content.length - 1; blockIndex >= 0; blockIndex--) {
        if (remaining <= 0) { clipped = true; break; }
        const block = content[blockIndex];
        if (!record(block)) continue;
        if (block.type === "text" && typeof block.text === "string") take(block.text);
        else if (showThinking && message.role === "assistant" && block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) take(`💭 思考\n${block.thinking}`);
        else if (message.role === "user" && block.type === "image") take("[图片已省略]");
      }
    }
    if (!pieces.length) continue;
    if (clipped) truncated = true;
    const header = `${message.role === "user" ? "用户" : "助手"} | ${timeLabel(entry.timestamp ?? message.timestamp)}`;
    rows.unshift(`${header}\n${clipped ? "[本条较早文字已省略]\n" : ""}${pieces.join("\n")}`);
  }
  const pages: string[] = [];
  let page = "";
  // 单次预览文本上限和消息数上限固定, 不复制整个会话中的工具数据
  for (const row of rows) {
    for (const character of `${page ? "\n\n" : ""}${row}`) {
      if (page.length + character.length > PAGE_UNITS) { pages.push(page); page = ""; }
      page += character;
    }
  }
  if (page) pages.push(page);
  if (!pages.length) pages.push("当前分支暂无可显示的用户或助手文字记录");
  return { pages, shownMessages: rows.length, truncated };
}
