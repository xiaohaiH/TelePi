import type { PendingPrompt } from "./chat-task-runner.js";

export function isQueueTaskId(value: string): boolean {
  return /^[a-f0-9]{16}-[1-9][0-9]*$/.test(value);
}

/** 输出完整文字快照, 按 Unicode 字符拆页, 不启用 HTML 或 Markdown 解析 */
export function renderQueuePages(messages: readonly PendingPrompt[]): string[] {
  const lines = [
    `当前聊天/话题有 ${messages.length} 条文字消息等待处理 (不含正在执行的任务和附件队列)`,
    "以下为查询时快照, 任务可能随后开始. 请用稳定任务 ID 移除, 不要使用会变化的位置号",
  ];
  messages.forEach((item, index) => {
    lines.push("", `${index + 1}. 任务ID: ${item.id}`, item.text);
  });
  if (!messages.length) lines.push("", "暂无等待文字消息");
  lines.push("", "移除指定任务: /removequeue 任务ID", "清空全部等待文字: /clearqueue");
  const pages: string[] = [];
  let page = "";
  for (const character of lines.join("\n")) {
    if (page.length + character.length > 3300) { pages.push(page); page = ""; }
    page += character;
  }
  if (page) pages.push(page);
  return pages.map((body, index) => `文字等待队列 (${index + 1}/${pages.length})\n${body}`);
}
