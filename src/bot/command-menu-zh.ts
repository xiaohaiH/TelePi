/** 原生菜单和命令选择器共用分组、短描述和组内顺序 */
export const COMMAND_GROUPS = [
  { icon: "💬", commands: [
    ["sessions", "选择会话"], ["new", "新建会话"], ["history", "查看聊天记录"],
    ["session", "查看会话详情"], ["name", "设置会话名称"], ["resume", "继续已有会话"],
    ["sync", "同步会话文件"], ["handback", "交回电脑端"],
  ] },
  { icon: "📋", commands: [
    ["abort", "中止任务并清空队列"], ["retry", "重试上一条任务"], ["queue", "查看等待任务"],
    ["removequeue", "移除等待任务"], ["clearqueue", "清空等待任务"], ["cancelattachments", "取消等待附件"],
  ] },
  { icon: "🧠", commands: [
    ["model", "选择模型"], ["thinking", "调整思考级别"], ["context", "查看上下文用量"],
    ["compact", "压缩上下文"], ["scoped_models", "设置模型范围"],
  ] },
  { icon: "👁", commands: [
    ["thoughts", "切换思考显示"], ["quote", "切换引用回复"],
    ["notifications", "设置完成通知"], ["copy", "重发上一条回复"],
  ] },
  { icon: "🌳", commands: [
    ["tree", "浏览会话树"], ["branch", "跳转节点"], ["fork", "从历史消息创建分支"],
    ["clone", "复制当前分支"], ["label", "管理节点标签"],
  ] },
  { icon: "⚙️", commands: [
    ["settings", "打开 Pi 设置"], ["reload", "重载扩展资源"], ["export", "导出会话"],
    ["import", "导入会话"], ["health", "查看健康状态"], ["restart", "重启服务"], ["changelog", "查看更新记录"],
  ] },
  { icon: "❓", commands: [
    ["help", "查看使用说明"], ["commands", "浏览全部命令"], ["start", "查看欢迎信息"],
  ] },
  { icon: "💻", commands: [
    ["login", "本机登录"], ["logout", "本机退出登录"], ["trust", "本机管理项目信任"],
    ["share", "本机分享会话"], ["bug", "本机反馈问题"], ["hotkeys", "本机查看快捷键"], ["quit", "查看退出说明"],
  ] },
] as const;

/** 只映射明确约定的入口, 不通用替换扩展命令中的连字符或大小写 */
export function getTelegramCommandName(name: string): string {
  return name === "scoped-models" ? "scoped_models" : name;
}

const descriptions = new Map<string, string>(COMMAND_GROUPS.flatMap(group =>
  group.commands.map(([command, text]) => [command, `${group.icon} ${text}`] as const)));
export const TELEGRAM_COMMAND_ORDER = COMMAND_GROUPS.flatMap(group => group.commands.map(([command]) => command));
const priority = new Map<string, number>(TELEGRAM_COMMAND_ORDER.map((command, index) => [command, index]));
const telepiNames = new Set([
  "start", "help", "commands", "new", "retry", "handback", "abort", "restart", "health", "session", "sync",
  "sessions", "context", "model", "thinking", "thoughts", "quote", "tree", "branch", "label", "queue",
  "clearqueue", "removequeue", "cancelattachments", "history", "notifications",
]);
export const TELEPI_BOT_COMMANDS_ZH = TELEGRAM_COMMAND_ORDER.filter(command => telepiNames.has(command))
  .map(command => ({ command, description: descriptions.get(command)! }));

/** 未知动态资源按来源分组, 同类保留 SDK 返回顺序 */
export function getCommandPriority(name: string, source?: string): number {
  return priority.get(getTelegramCommandName(name)) ?? priority.size + (source === "prompt" ? 1 : source === "skill" ? 2 : 0);
}

/** 图标与文字之间始终保留一个半角空格, 不把参数说明塞进短描述 */
export function localizePiCommandDescription(name: string, description?: string, source?: string): string {
  const key = getTelegramCommandName(name.replace(/^\/+/, "").trim());
  const fixed = descriptions.get(key);
  if (fixed) return fixed;
  if (["mcp", "llama", "figma-auth"].includes(key.replace(/:\d+$/, ""))) return "💻 请在本机处理";
  const icon = source === "prompt" ? "📝" : source === "skill" ? "🛠" : "🧩";
  const fallback = source === "prompt" ? "运行提示模板" : source === "skill" ? "运行技能" : "运行扩展命令";
  const text = description && /[\u3400-\u9fff]/.test(description) ? description.trim() : fallback;
  return `${icon} ${text}`;
}
