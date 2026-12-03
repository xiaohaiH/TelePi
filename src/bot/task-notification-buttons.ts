import { InlineKeyboard } from "grammy";
import type { NotificationState } from "./task-notification-settings.js";
import { notificationSessionAction, type NotificationSessionTarget } from "./notification-session-view.js";

/** 会话键固定在消息按钮上, 后续切换会话不会把旧按钮重定向到新会话 */
export function notificationKeyboard(state: NotificationState, key: string | undefined, kind: "p" | "n", record?: NotificationSessionTarget) {
  const keyboard = new InlineKeyboard();
  const action = record && notificationSessionAction({ ...record, refresh: false });
  const refreshAction = record && notificationSessionAction({ ...record, refresh: true });
  if (action) keyboard.text("查看会话", action).row();
  if (refreshAction) keyboard.text("刷新历史", refreshAction).row();
  const suffix = `${key ?? "0"}_${kind}`;
  keyboard.text(state.global ? "关闭全局通知" : "开启全局通知", `tn_g_${state.global ? "off" : "on"}_${suffix}`).row();
  if (key) {
    keyboard.text(state.session === true ? "✓ 本会话开启" : "开启本会话通知", `tn_s_on_${suffix}`)
      .text(state.session === false ? "✓ 本会话关闭" : "关闭本会话通知", `tn_s_off_${suffix}`).row()
      .text(state.session === undefined ? "✓ 跟随全局通知" : "跟随全局通知", `tn_s_inherit_${suffix}`);
  }
  return keyboard;
}

export function notificationPanelText(state: NotificationState, hasSession: boolean): string {
  return `全局通知: ${state.global ? "开启" : "关闭"} (默认开启)\n` +
    (hasSession ? `本会话通知: ${state.session === undefined ? "跟随全局 (默认)" : state.session ? "开启 (覆盖全局)" : "关闭 (覆盖全局)"}\n当前会话: ${state.effective ? "发送通知" : "不发送通知"}\n` : "未选择已加载会话, 可在任务会话使用 /notifications 设置该会话\n") +
    "会话默认 undefined, 跟随全局; 会话设置 true/false 时覆盖全局. 点击跟随全局可清除覆盖";
}
