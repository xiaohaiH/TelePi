import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile, truncate, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Api } from "grammy";
import { createServer } from "node:http";
import { once } from "node:events";
import { createTelegramFileExtension, snapshotFile, withDocumentSender } from "../../src/telegram-file-tool.js";
import { createDocumentSender } from "../../src/bot/outbound-document.js";
import { sendPrivateFile } from "../../src/send-file.js";

let directory: string;
let filename: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "telepi-send-test-"));
  filename = path.join(directory, "sample.apk");
  await writeFile(filename, "test apk bytes");
});
afterEach(async () => { vi.restoreAllMocks(); await rm(directory, { recursive: true, force: true }); });

function toolAndContext() {
  let tool: any;
  createTelegramFileExtension()({ registerTool(value: any) { tool = value; } } as any);
  const manager = {};
  const confirm = vi.fn().mockResolvedValue(true);
  const ctx = { sessionManager: manager, cwd: directory, hasUI: true, ui: { confirm } };
  return { tool, manager, confirm, ctx };
}

 describe("本机文件快照", () => {
  it("固定字节、名称、大小和哈希", async () => {
    const file = await snapshotFile("sample.apk", directory);
    expect(file.filename).toBe("sample.apk");
    expect(file.bytes).toBe(14);
    expect(file.sha256).toMatch(/^[a-f0-9]{64}$/);
    await writeFile(filename, "changed");
    expect(file.data.toString()).toBe("test apk bytes");
  });
  it("拒绝网址", async () => { await expect(snapshotFile("https://example.org/a", directory)).rejects.toThrow(); });
  it("拒绝目录", async () => { await expect(snapshotFile(directory, directory)).rejects.toThrow(); });
  it("拒绝不存在的文件", async () => { await expect(snapshotFile("missing", directory)).rejects.toThrow(); });
  it("拒绝空文件", async () => { await writeFile(filename, ""); await expect(snapshotFile(filename, directory)).rejects.toThrow(); });
  it("超过旧 20 MiB 上限仍可确认并提交上传", async () => {
    const bytes = 20 * 1024 * 1024 + 1;
    await truncate(filename, bytes);
    const { tool, manager, ctx, confirm } = toolAndContext();
    const sender = vi.fn().mockResolvedValue({ messageId: 42 });
    await withDocumentSender(manager, sender, () => tool.execute("id", { path: filename }, undefined, undefined, ctx));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(sender.mock.calls[0][0].bytes).toBe(bytes);
    expect(sender.mock.calls[0][0].data.length).toBe(bytes);
  });
  it("拒绝目录链接", async () => {
    const link = path.join(directory, "linked");
    await symlink(directory, link, "junction");
    await expect(snapshotFile(link, directory)).rejects.toThrow();
  });
});

describe("当前聊天工具及确认边界", () => {
  it("无目标绑定不发送", async () => {
    const { tool, ctx, confirm } = toolAndContext();
    await expect(tool.execute("id", { path: filename }, undefined, undefined, ctx)).rejects.toThrow("通道");
    expect(confirm).not.toHaveBeenCalled();
  });
  it("取消不发送", async () => {
    const { tool, manager, ctx, confirm } = toolAndContext();
    confirm.mockResolvedValue(false);
    const sender = vi.fn();
    const result = await withDocumentSender(manager, sender, () => tool.execute("id", { path: filename }, undefined, undefined, ctx));
    expect(result.details.sent).toBe(false);
    expect(sender).not.toHaveBeenCalled();
  });
  it("确认后仅发送已确认的快照", async () => {
    const { tool, manager, ctx, confirm } = toolAndContext();
    confirm.mockImplementation(async () => { await writeFile(filename, "new content"); return true; });
    const sender = vi.fn().mockResolvedValue({ messageId: 42 });
    const result = await withDocumentSender(manager, sender, () => tool.execute("id", { path: filename }, undefined, undefined, ctx));
    expect(result.details.sent).toBe(true);
    expect(result.details.messageId).toBe(42);
    expect(sender.mock.calls[0][0].data.toString()).toBe("test apk bytes");
    expect(confirm.mock.calls[0][1]).toContain(sender.mock.calls[0][0].sha256);
  });
  it("会话隔离且结束后撤销绑定", async () => {
    const a = toolAndContext();
    const b = toolAndContext();
    const sender = vi.fn();
    await withDocumentSender(a.manager, sender, async () => {
      await expect(b.tool.execute("id", { path: filename }, undefined, undefined, b.ctx)).rejects.toThrow("通道");
    });
    await expect(a.tool.execute("id", { path: filename }, undefined, undefined, a.ctx)).rejects.toThrow("通道");
    expect(sender).not.toHaveBeenCalled();
  });
  it("中止不上传", async () => {
    const { tool, manager, ctx } = toolAndContext();
    const sender = vi.fn();
    const controller = new AbortController();
    controller.abort();
    await expect(withDocumentSender(manager, sender, () => tool.execute("id", { path: filename }, controller.signal, undefined, ctx))).rejects.toThrow();
    expect(sender).not.toHaveBeenCalled();
  });
  it("同一会话拒绝嵌套目标覆盖", async () => {
    const manager = {};
    const sender = vi.fn();
    await withDocumentSender(manager, sender, async () => {
      await expect(withDocumentSender(manager, sender, async () => {})).rejects.toThrow("正在使用");
    });
  });
});

describe("Telegram 上传", () => {
  it.each([
    ["cloud", 400, "Bad Request: file is too big", "50 MB"],
    ["local", 400, "Bad Request: file is too large", "2000 MB"],
    ["cloud", 413, "Request Entity Too Large SECRET", "50 MB"],
    ["local", 413, "Payload Too Large SECRET", "2000 MB"],
  ] as const)("%s 服务端拒绝 %s 才提示大小上限", async (kind, code, description, limit) => {
    const api = { sendDocument: vi.fn().mockRejectedValue({ error_code: code, description }) };
    const file = await snapshotFile(filename, directory);
    const sender = createDocumentSender(api as any, { chatId: 123 }, kind);
    await expect(sender(file)).rejects.toThrow(limit);
    expect(api.sendDocument).toHaveBeenCalledTimes(1);
    try { await sender(file); } catch (error) { expect(String(error)).not.toContain("SECRET"); }
  });
  it("其他服务端错误不误报大小限制", async () => {
    const api = { sendDocument: vi.fn().mockRejectedValue({ error_code: 400, description: "Bad Request: chat not found SECRET" }) };
    const file = await snapshotFile(filename, directory);
    await expect(createDocumentSender(api as any, { chatId: 123 })(file)).rejects.toThrow("送达状态未知");
    expect(api.sendDocument).toHaveBeenCalledTimes(1);
  });
  it("保留聊天和话题, 上传真实文件, 返回服务端消息 ID", async () => {
    const api = { sendDocument: vi.fn().mockResolvedValue({ message_id: 7 }) };
    const file = await snapshotFile(filename, directory);
    expect(await createDocumentSender(api as any, { chatId: 123, messageThreadId: 9 })(file)).toEqual({ messageId: 7 });
    expect(api.sendDocument).toHaveBeenCalledTimes(1);
    const [chat, input, options] = api.sendDocument.mock.calls[0];
    expect(chat).toBe(123);
    expect(input.filename).toBe("sample.apk");
    expect(options.message_thread_id).toBe(9);
    expect(options.caption).toContain(file.sha256);
  });
  it("失败不重试且隐藏 Token 和路径", async () => {
    const api = { sendDocument: vi.fn().mockRejectedValue(new Error("https://api.telegram.org/botSECRET C:/private")) };
    const file = await snapshotFile(filename, directory);
    await expect(createDocumentSender(api as any, { chatId: 123 })(file)).rejects.toThrow("送达状态未知");
    expect(api.sendDocument).toHaveBeenCalledTimes(1);
    try { await createDocumentSender(api as any, { chatId: 123 })(file); }
    catch (error) { expect(String(error)).not.toMatch(/SECRET|private/); }
  });
});

describe("运维补发", () => {
  async function config() {
    const file = path.join(directory, "config.env");
    await writeFile(file, "TELEGRAM_BOT_TOKEN=123:fake\nTELEGRAM_ALLOWED_USER_IDS=123,456\nTELEGRAM_API_ROOT=http://localhost:8081/proxy\n");
    return file;
  }
  it("拒绝白名单外的聊天和群聊", async () => {
    const cfg = await config();
    await expect(sendPrivateFile([cfg, "789", filename, "0".repeat(64)])).rejects.toThrow("白名单");
    await expect(sendPrivateFile([cfg, "-123", filename, "0".repeat(64)])).rejects.toThrow("白名单");
  });
  it("拒绝错误哈希", async () => {
    await expect(sendPrivateFile([await config(), "123", filename, "0".repeat(64)])).rejects.toThrow("SHA-256");
  });
  it("补发的独立 API 使用配置根地址", async () => {
    const urls: string[] = [];
    const server = createServer((request, response) => {
      urls.push(request.url ?? "");
      request.resume();
      request.on("end", () => {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ ok: true, result: { message_id: 11 } }));
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address() as { port: number };
      const cfg = await config();
      await writeFile(cfg, `TELEGRAM_BOT_TOKEN=123:fake\nTELEGRAM_ALLOWED_USER_IDS=123\nTELEGRAM_API_ROOT=http://127.0.0.1:${address.port}/proxy\n`);
      const file = await snapshotFile(filename, directory);
      expect((await sendPrivateFile([cfg, "123", filename, file.sha256])).messageId).toBe(11);
      expect(urls).toEqual(["/proxy/bot123:fake/sendDocument"]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
  it("确认哈希后通过独立 API 发送且不轮询", async () => {
    const send = vi.spyOn(Api.prototype, "sendDocument").mockResolvedValue({ message_id: 11 } as any);
    const file = await snapshotFile(filename, directory);
    const result = await sendPrivateFile([await config(), "123", filename, file.sha256]);
    expect(result.messageId).toBe(11);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe("123");
  });
});
