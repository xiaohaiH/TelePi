/** 仅本地化机器人菜单文案, 命令名、协议字段、模型和扩展标识保持原样 */
export const TELEPI_BOT_COMMANDS_ZH = [
  { command: "start", description: "查看欢迎信息和会话状态" },
  { command: "help", description: "查看命令和使用说明" },
  { command: "commands", description: "打开 TelePi 和 Pi 命令菜单" },
  { command: "new", description: "开始新会话" },
  { command: "retry", description: "重新执行本聊天上一条任务, 不是断点恢复" },
  { command: "handback", description: "将会话交回电脑上的 Pi CLI" },
  { command: "abort", description: "中止当前任务并清空等待文字" },
  { command: "restart", description: "确认后重启 TelePi 服务, 不调用模型" },
  { command: "health", description: "查看健康状态, 可手动探测模型 (可能计费)" },
  { command: "session", description: "查看当前会话详情" },
  { command: "sync", description: "确认后从原文件同步当前会话, 不改变窗口绑定" },
  { command: "sessions", description: "查看和切换会话, 可附路径或会话 ID" },
  { command: "context", description: "查看上下文使用量和会话统计" },
  { command: "model", description: "切换 AI 模型" },
  { command: "thinking", description: "调整思考级别" },
  { command: "thoughts", description: "切换思考显示, 默认开启" },
  { command: "quote", description: "切换引用回复, 默认开启" },
  { command: "tree", description: "查看和浏览会话树" },
  { command: "branch", description: "跳转到指定会话树节点, 可附节点 ID" },
  { command: "label", description: "为会话树节点设置标签" },
  { command: "queue", description: "按顺序查看等待消息全文和任务 ID" },
  { command: "clearqueue", description: "清空等待文字, 当前任务继续" },
  { command: "removequeue", description: "移除指定等待任务, 用法: /removequeue 任务ID" },
  { command: "cancelattachments", description: "取消当前聊天或话题的等待附件" },
  { command: "history", description: "分页查看当前会话聊天记录, 可附页码" },
] as const;

/** 原生命令菜单按使用频率和用途排列, 不改变 SDK 目录或命令处理逻辑 */
export const TELEGRAM_COMMAND_ORDER = [
  "sessions", "new", "abort", "retry", "history", "model", "thinking", "thoughts", "commands",
  "session", "name", "resume", "sync", "copy", "handback",
  "queue", "removequeue", "clearqueue", "cancelattachments",
  "context", "compact", "tree", "branch", "fork", "clone", "label",
  "notifications", "quote", "settings", "reload", "export", "import", "changelog",
  "start", "help", "health", "restart",
  "login", "logout", "trust", "share", "bug", "hotkeys", "quit",
] as const;

const PI_DESCRIPTIONS: Record<string, string> = {
  compact: "压缩当前会话上下文", name: "设置会话名称", settings: "打开 Pi 设置",
  export: "导出会话", share: "分享会话, 请先核对隐私内容", reload: "重新加载 Pi 扩展和资源",
  login: "配置模型服务登录", logout: "退出模型服务登录", resume: "选择并继续已有会话",
  fork: "选择历史用户消息创建新分支", clone: "复制当前会话分支", copy: "重发上一条回复, 方便复制",
  stats: "查看会话统计", bug: "生成问题反馈, 请先核对隐私内容",
  import: "从本机 JSONL 导入会话, 保留 ID 和工作目录",
  "scoped-models": "配置 Pi 模型范围", trust: "管理项目信任决定",
  changelog: "查看当前 Pi SDK 更新记录", hotkeys: "查看本机终端快捷键说明",
  quit: "查看退出说明, 不关闭后台机器人", mcp: "管理 MCP, 授权和终端界面在本机操作",
  llama: "管理本机 llama.cpp 路由器", "figma-auth": "在本机安全配置 Figma Token, 不在聊天中输入",
};

export function localizePiCommandDescription(name: string, description?: string): string {
  const key = name.replace(/^\/+/, "").trim();
  const local = TELEPI_BOT_COMMANDS_ZH.find(item => item.command === key);
  if (local) return local.description;
  if (Object.hasOwn(PI_DESCRIPTIONS, key)) return PI_DESCRIPTIONS[key];
  if (description && /[\u3400-\u9fff]/.test(description)) return description;
  return `运行 Pi 扩展命令: /${key}`;
}
