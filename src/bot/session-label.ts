import type { PiSessionService } from "../pi-session.js";

/** 列表、切换提示和记录窗口共用名称, 无名称时取首条用户消息, 不暴露内部 ID */
export function sessionLabel(info: { name?: string; sessionName?: string; firstMessage?: string }): string {
  const value = [info.name, info.sessionName, info.firstMessage].find(text => text?.trim()) || "未命名会话";
  return Array.from(value.replace(/\s+/g, " ").trim()).slice(0, 30).join("");
}

export function activeSessionLabel(service: PiSessionService): string {
  const info = service.getInfo();
  if (info.sessionName?.trim()) return sessionLabel(info);
  const manager = service.getSession().sessionManager;
  // 优先使用完整条目, 分支切换不应改变与会话列表关联的名称
  const entries = typeof manager.getEntries === "function" ? manager.getEntries() : manager.getBranch();
  for (const entry of entries) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const content = entry.message.content;
    const firstMessage = typeof content === "string" ? content : content.filter(part => part.type === "text").map(part => part.text).join("");
    return sessionLabel({ firstMessage });
  }
  return sessionLabel(info);
}
