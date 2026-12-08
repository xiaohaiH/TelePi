import { afterEach, describe, expect, it, vi } from "vitest";
import { Api } from "grammy";
import { resolveTelegramApiRoot, telegramFileUrl } from "../src/telegram-api.js";
import { downloadDocument } from "../src/bot/attachment-support.js";
import { downloadTelegramFile } from "../src/bot/telegram-transport.js";
import { mkdtemp, readFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

afterEach(() => vi.unstubAllGlobals());

describe("Telegram 服务地址", () => {
  it("默认官方根地址并规范化反向代理前缀", () => {
    expect(resolveTelegramApiRoot()).toBe("https://api.telegram.org");
    expect(resolveTelegramApiRoot(" http://127.0.0.1:8081/proxy/// ")).toBe("http://127.0.0.1:8081/proxy");
    expect(telegramFileUrl("123:fake", "documents/a b.zip", "http://localhost:8081/proxy/")).toBe("http://localhost:8081/proxy/file/bot123:fake/documents/a%20b.zip");
  });
  it.each(["ftp://localhost", "invalid SECRET", "http://user:SECRET@localhost", "http://localhost?SECRET", "http://localhost/#SECRET"])("拒绝无效根地址且不泄露配置: %s", root => {
    expect(() => resolveTelegramApiRoot(root)).toThrow("TELEGRAM_API_ROOT");
    try { resolveTelegramApiRoot(root); } catch (error) { expect(String(error)).not.toContain("SECRET"); }
  });
  it.each(["/var/lib/file", "C:/files/a", "../a", "https://evil.example/a", "files/../a", "\\\\server\\a"])("不把本地路径或其他 URL 拼成下载地址: %s", file => {
    expect(() => telegramFileUrl("123:fake", file)).toThrow("路径");
  });
  it("grammy 请求使用自定义根地址和标准方法路径", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { id: 123 } }), { headers: { "content-type": "application/json" } }));
    const api = new Api("123:fake", { apiRoot: resolveTelegramApiRoot("http://localhost:8081/proxy"), fetch });
    await api.getMe();
    expect(String(fetch.mock.calls[0][0])).toBe("http://localhost:8081/proxy/bot123:fake/getMe");
  });
  it("普通附件和图片语音下载均使用自定义根地址", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "telepi-api-root-"));
    const fetch = vi.fn().mockImplementation(async () => new Response("test"));
    vi.stubGlobal("fetch", fetch);
    const api = { getFile: vi.fn().mockResolvedValue({ file_path: "documents/a.bin", file_size: 4 }) } as any;
    let temp: string | undefined;
    try {
      const saved = await downloadDocument(api, "123:fake", { file_id: "id" }, { chatId: 1 }, root, "http://localhost:8081/proxy");
      expect((await readFile(saved.path)).toString()).toBe("test");
      temp = await downloadTelegramFile(api, "123:fake", "id", { apiRoot: "http://localhost:8081/proxy" });
      expect((await readFile(temp)).toString()).toBe("test");
      expect(fetch.mock.calls.map(call => call[0])).toEqual(Array(2).fill("http://localhost:8081/proxy/file/bot123:fake/documents/a.bin"));
    } finally {
      if (temp) await unlink(temp);
      await rm(root, { recursive: true, force: true });
    }
  });
});
