import type { PendingPrompt } from "./chat-task-runner.js";
import { isQueueTaskId } from "./queue-view.js";

export interface CopyableQueuePage {
  text: string;
  entities: Array<{ type: "code"; offset: number; length: number }>;
}

/** 仅为参数已知的操作显示可复制完整命令, 正文不解析, 命令不跨页, 偏移按 UTF-16 计算 */
export function renderCopyableQueuePages(messages: readonly PendingPrompt[]): CopyableQueuePage[] {
  const pages: CopyableQueuePage[] = [];
  let current: CopyableQueuePage = { text: "", entities: [] };
  const flush = () => { if (current.text) pages.push(current); current = { text: "", entities: [] }; };
  const append = (value: string) => {
    for (const character of value) {
      if (current.text.length + character.length > 3300) flush();
      current.text += character;
    }
  };
  const command = (label: string, value: string) => {
    if (current.text.length + label.length + value.length > 3300) flush();
    append(label);
    current.entities.push({ type: "code", offset: current.text.length, length: value.length });
    current.text += value;
  };
  append(`当前聊天/话题有 ${messages.length} 条文字消息等待处理 (不含正在执行的任务和附件队列)\n以下为查询时快照, 移除命令发送后才执行. 任务可能随后开始, 不要使用会变化的位置号`);
  messages.forEach((task, index) => {
    if (isQueueTaskId(task.id) && task.id.length <= 256) {
      // telepi-queue-copy-actions-v4: ID 相关位置直接显示完整操作, 不再分开 ID 与命令
      command(`\n\n${index + 1}. 移除任务: `, `/removequeue ${task.id}`);
    } else append(`\n\n${index + 1}. 任务ID(无效, 不生成移除命令): ${task.id}`);
    append("\n" + task.text);
  });
  if (!messages.length) append("\n\n暂无等待文字消息");
  append("\n\n查看最新队列: /queue\n清空全部等待文字: /clearqueue");
  flush();
  return pages.map((page, index) => {
    const prefix = `文字等待队列 (${index + 1}/${pages.length})\n`;
    return { text: prefix + page.text, entities: page.entities.map(entity => ({ ...entity, offset: entity.offset + prefix.length })) };
  });
}
