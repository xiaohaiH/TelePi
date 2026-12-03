/** 按 Unicode 码点截断, 不拆开代理对; Telegram 的实际换行仍由客户端屏幕决定 */
function clip(text: string, limit: number): string {
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : text;
}

export function notificationPreview(question: string, reply: string): { title: string; body: string } {
  const clean = (text: string) => text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  const title = clip(clean(question).replace(/\s+/g, " ").trim() || "本轮任务", 80);
  const source = clean(reply).split("\n").map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean);
  const lines: string[] = [];
  let truncated = false;
  for (const line of source) {
    const chars = Array.from(line);
    for (let offset = 0; offset < chars.length; offset += 24) {
      if (lines.length === 2) { truncated = true; break; }
      lines.push(chars.slice(offset, offset + 24).join(""));
    }
    if (truncated) break;
  }
  if (truncated) lines[1] = Array.from(lines[1]).slice(0, 23).join("") + "…";
  return { title, body: lines.join("\n") || "本轮无文字回复" };
}
