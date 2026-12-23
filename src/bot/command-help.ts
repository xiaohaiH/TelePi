import { escapeHTML } from "../format.js";

/** 完整参数集中放在帮助中, 菜单只展示短描述 */
const HELP_SECTIONS = [
  { title: "💬 会话", lines: [
    "/sessions [path|id] — 选择会话, 可指定路径或 ID",
    "/sessions --search <关键词> — 搜索会话",
    "/sessions --project <项目名> — 按项目筛选",
    "/sessions --page <页码> — 列表跳页",
    "/sessions --clear — 清除筛选",
    "/sessions --repair — 重新准备列表入口",
    "/new [--workspace] — 默认在当前目录新建, --workspace 先选择目录",
    "/history [页码] — 无参数查看最新记录",
    "/session — 查看当前会话详情",
    "/name [名称] — 无参数查看名称, 有参数设置",
    "/resume [path|id] — 与 /sessions 共用流程和列表选项",
    "/sync — 确认后从原文件同步, 保持窗口绑定",
    "/handback — 将会话交回电脑端 Pi CLI",
  ] },
  { title: "📋 任务", lines: [
    "/abort — 中止任务并清空等待文字",
    "/retry — 重新执行上一条任务, 不是断点恢复",
    "/queue — 查看等待任务全文和 ID",
    "/removequeue <任务ID> — 移除指定等待任务",
    "/clearqueue — 清空等待文字, 当前任务继续",
    "/cancelattachments — 取消等待附件, 已保存文件保留",
  ] },
  { title: "🧠 模型", lines: [
    "/model [provider/model 或查询] — 无参数选择模型, 唯一精确匹配时切换, 否则筛选",
    "/thinking [level] — 选择或设置当前模型支持的思考级别",
    "/context — 查看上下文用量和统计",
    "/compact [附加指令] — 压缩上下文, 可能产生模型费用",
    "/scoped_models [范围模式] — 无参数选择范围, 支持逗号、通配符、思考级别, * 清除限制; 保存前确认",
  ] },
  { title: "👁 显示", lines: [
    "/thoughts [s|status|on|off] — 无参数切换思考显示, s/status 查询, on/off 设置, 默认开启",
    "/quote [s|status|on|off] — 无参数切换引用回复, s/status 查询, on/off 设置, 默认开启",
    "/notifications — 按钮设置聊天默认通知及当前会话覆盖, 会话可跟随默认",
    "/copy — 重发上一条助手回复",
  ] },
  { title: "🌳 分支", lines: [
    "/tree [all|user] — 默认浏览会话树, all 显示全部节点, user 仅用户消息",
    "/branch <节点ID> — 确认后跳转节点",
    "/fork [用户消息节点ID] — 无参数选择分支起点",
    "/clone — 复制当前分支",
    "/label — 列出标签",
    "/label <标签文字> — 标记当前叶节点",
    "/label <节点ID> <标签文字> — 标记指定节点",
    "/label clear <节点ID> — 清除指定节点标签",
  ] },
  { title: "⚙️ 维护", lines: [
    "/settings — 按钮配置 Pi 设置, 保存前确认共享影响",
    "/reload — 确认后重载 Pi 扩展资源, 不是重启 TelePi",
    "/export [本机路径.html 或 .jsonl] — 确认保存后再单独确认发送, 不覆盖已有文件",
    "/import <本机路径.jsonl> — 确认后导入会话, 不接受 URL",
    "/health — 查看健康状态, 按钮探测可能计费",
    "/restart — 确认后重启服务, 仅本项目 PM2 托管支持, 会中断任务并丢失等待队列",
    "/changelog [页码] — 查看 Pi 更新记录, 默认第 1 页",
  ] },
  { title: "❓ 帮助", lines: [
    "/help — 查看完整用法",
    "/commands — 浏览固定命令和当前动态资源",
    "/start — 查看欢迎信息和会话状态",
  ] },
  { title: "💻 本机", lines: [
    "/login, /logout, /trust, /share, /bug, /hotkeys, /quit — 仅提示本机处理, 不远程执行; /quit 不关闭 TelePi",
  ] },
];
const NOTES = [
  "每个 Telegram 聊天和话题独立保存会话与重试记录, /switch 是旧切换别名",
  "列表检索选项需启用独立列表; 固定会话窗口不能创建、导入或改绑会话",
  "语音会转写后作为任务提交; 显示、引用开关按聊天保存, 同一聊天的话题共用",
  "💻 表示本机处理, 🧩 扩展、📝 提示模板、🛠 技能的参数以当前资源为准",
  "Emoji 只是视觉分组, 不是 Telegram 原生折叠分类; 输入 / 与菜单共用同一描述",
];

export function renderCommandHelp(html = false): string {
  const heading = (text: string) => html ? `<b>${escapeHTML(text)}</b>` : text;
  const line = (text: string) => {
    if (!html) return text;
    const separator = text.indexOf(" — ");
    return `<code>${escapeHTML(text.slice(0, separator))}</code> — ${escapeHTML(text.slice(separator + 3))}`;
  };
  return [heading("TelePi 命令"), ...HELP_SECTIONS.flatMap(section =>
    ["", heading(section.title), ...section.lines.map(line)]), "", heading("注意事项"), ...NOTES.map(note => `- ${html ? escapeHTML(note) : note}`)].join("\n");
}
