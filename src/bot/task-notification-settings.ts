import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, lstatSync, copyFileSync, constants } from "node:fs";
import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";

type ChatSettings = { global: boolean; sessions: Record<string, boolean> };
export type NotificationState = { global: boolean; session: boolean | undefined; effective: boolean };
const SESSION_KEY = /^[A-Za-z0-9_-]{43}$/;

/** 使用完整 SHA256 的 URL 安全编码, 会话改名或换窗口后仍是同一开关 */
export function sessionNotificationKey(sessionId: string): string {
  if (!sessionId || sessionId.length > 1024) throw new Error("通知会话 ID 无效");
  return createHash("sha256").update(sessionId).digest("base64url");
}
export function isNotificationSessionKey(key: string): boolean { return SESSION_KEY.test(key); }

/** 会话布尔值覆盖全局, 缺少会话设置时跟随全局, 不跨聊天控制通知 */
export function createTaskNotificationSettings(file: string, defaultEnabled = true) {
  const read = (): { chats: Record<string, ChatSettings>; legacy?: string } => {
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error("通知设置不是受支持的普通文件");
      const raw = readFileSync(file, "utf8");
      const data = JSON.parse(raw);
      if (!data || ![1, 2].includes(data.version) || !data.chats || Array.isArray(data.chats) || typeof data.chats !== "object") throw new Error("通知设置格式异常");
      const chats: Record<string, ChatSettings> = {};
      for (const [key, value] of Object.entries(data.chats)) {
        if (!/^-?\d+$/.test(key)) throw new Error("通知聊天 ID 无效");
        if (data.version === 1) {
          if (typeof value !== "boolean") throw new Error("旧版通知设置异常");
          chats[key] = { global: value, sessions: {} };
        } else {
          const item = value as ChatSettings;
          if (!item || typeof item.global !== "boolean" || !item.sessions || typeof item.sessions !== "object" || Array.isArray(item.sessions)) throw new Error("通知设置条目异常");
          for (const [session, enabled] of Object.entries(item.sessions)) {
            if (!SESSION_KEY.test(session) || typeof enabled !== "boolean") throw new Error("通知会话设置异常");
          }
          chats[key] = { global: item.global, sessions: { ...item.sessions } };
        }
      }
      return { chats, ...(data.version === 1 ? { legacy: raw } : {}) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { chats: {} };
      throw new Error("无法读取通知设置, 未恢复默认开启, 请检查本机设置文件");
    }
  };
  const chatKey = (chatId: string | number) => {
    const key = String(chatId);
    if (!/^-?\d+$/.test(key)) throw new Error("通知聊天 ID 无效");
    return key;
  };
  const change = (chatId: string | number, update: (chat: ChatSettings) => void) => {
    const data = read();
    const key = chatKey(chatId);
    const chat = data.chats[key] ?? { global: defaultEnabled, sessions: {} };
    update(chat);
    data.chats[key] = chat;
    mkdirSync(dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ version: 2, chats: data.chats }), { flag: "wx", mode: 0o600 });
      if (data.legacy !== undefined) {
        const backup = `${file}.before-global-session-v2.bak`;
        try { copyFileSync(file, backup, constants.COPYFILE_EXCL); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST" || lstatSync(backup).isSymbolicLink() || readFileSync(backup, "utf8") !== data.legacy) throw new Error("旧版通知设置备份冲突");
        }
      }
      renameSync(temporary, file);
    } finally {
      try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  };
  const state = (chatId: string | number, sessionKey?: string): NotificationState => {
    if (sessionKey !== undefined && !SESSION_KEY.test(sessionKey)) throw new Error("通知会话键无效");
    const chat = read().chats[chatKey(chatId)];
    const global = chat?.global ?? defaultEnabled;
    const session = sessionKey ? chat?.sessions[sessionKey] : undefined;
    return { global, session, effective: session ?? global };
  };
  const setGlobal = (chatId: string | number, enabled: boolean) => change(chatId, chat => { chat.global = enabled; });
  return {
    state,
    enabled(chatId: string | number, sessionKey?: string) { return state(chatId, sessionKey).effective; },
    setGlobal,
    // 旧版按钮只修改全局开关, 不把它误解成当前会话开关
    set: setGlobal,
    setSession(chatId: string | number, sessionKey: string, enabled: boolean | undefined) {
      if (!SESSION_KEY.test(sessionKey)) throw new Error("通知会话键无效");
      change(chatId, chat => {
        if (enabled === undefined) delete chat.sessions[sessionKey];
        else chat.sessions[sessionKey] = enabled;
      });
    },
  };
}
