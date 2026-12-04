import { buildHistoryPages, type HistoryPages } from "./history-renderer.js";

const escape = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** 只从结构化角色生成标签, 不把正文中的角色文字当成协议, 每页 HTML 标签独立闭合 */
export function buildRoleHistoryPages(entries: readonly unknown[], showThinking = false): HistoryPages {
  const rows: Array<{ user: boolean; body: string; time: string }> = [];
  let remaining = 300000;
  let truncated = false;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index] as any;
    const role = entry?.type === "message" ? entry.message?.role : undefined;
    if (role !== "user" && role !== "assistant") continue;
    if (rows.length >= 1000 || remaining <= 0) { truncated = true; break; }
    const one = buildHistoryPages([entry], showThinking);
    if (!one.shownMessages) continue;
    const plain = one.pages.join("");
    const newline = plain.indexOf("\n");
    let body = plain.slice(newline + 1);
    if (body.length > remaining) {
      let start = body.length - remaining;
      const code = body.charCodeAt(start);
      if (code >= 0xdc00 && code <= 0xdfff) start++;
      body = body.slice(start);
      truncated = true;
    }
    remaining -= body.length;
    truncated ||= one.truncated;
    rows.unshift({ user: role === "user", body, time: plain.slice(plain.indexOf(" | ") + 3, newline) });
  }
  const pages: string[] = [];
  let page = "";
  for (const row of rows) {
    const header = `<b>${row.user ? "🔵👤 你" : "🟢🤖 助手"}</b> | ${escape(row.time)}\n`;
    const start = row.user ? "<i>" : "";
    const end = row.user ? "</i>" : "";
    let piece = "";
    const append = () => {
      const block = header + start + piece + end;
      if (page && page.length + block.length + 2 > 2900) { pages.push(page); page = ""; }
      page += (page ? "\n\n" : "") + block;
      piece = "";
    };
    for (const character of row.body) {
      const encoded = escape(character);
      if (piece.length + encoded.length > 2200) append();
      piece += encoded;
    }
    if (piece) append();
  }
  if (page) pages.push(page);
  if (!pages.length) pages.push("当前分支暂无可显示的用户或助手文字记录");
  return { pages, shownMessages: rows.length, truncated };
}
