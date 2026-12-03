import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { downloadDocument, documentPrompt, safeDocumentName, MAX_DOCUMENT_BYTES } from "../../src/bot/attachment-support.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function root() {
  const value = await mkdtemp(path.join(tmpdir(), "telepi-attachment-test-"));
  roots.push(value);
  return value;
}
function api(size?: number) {
  return { getFile: vi.fn().mockResolvedValue({ file_path: "documents/file.zip", file_size: size }) } as any;
}

describe("ordinary Telegram documents", () => {
  it.each(["../../evil.zip", "C:\\temp\\evil.zip", "../..\\evil.zip"])("contains path traversal: %s", (name) => {
    expect(safeDocumentName(name)).toBe("evil.zip");
  });
  it.each(["CON", "NUL.zip", "COM1.txt", "LPT9"])("escapes Windows reserved names: %s", (name) => {
    expect(safeDocumentName(name)).toBe(`_${name}`);
  });
  it("sanitizes control characters, special names and empty names", () => {
    expect(safeDocumentName("...")).toBe("attachment.bin");
    expect(safeDocumentName("a\u202e\n:x.zip")).toBe("a___x.zip");
    expect(safeDocumentName("a".repeat(300) + ".zip").length).toBeLessThanOrEqual(180);
  });
  it("stores a ZIP persistently with size/hash and no name collisions", async () => {
    const directory = await root();
    const data = new Uint8Array([80, 75, 3, 4]);
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(new Response(data))));
    const input = { file_id: "fake", file_name: "hbb免费版.zip", file_size: 4 };
    const first = await downloadDocument(api(4), "TEST_TOKEN", input, { chatId: 123 }, directory);
    const second = await downloadDocument(api(4), "TEST_TOKEN", input, { chatId: 123 }, directory);
    expect(first.path).not.toBe(second.path);
    expect(await readFile(first.path)).toEqual(Buffer.from(data));
    expect(first.bytes).toBe(4);
    expect(first.sha256).toBe(createHash("sha256").update(data).digest("hex"));
    expect(first.path.startsWith(directory)).toBe(true);
    expect(documentPrompt(first, "检查是否联网")).toContain("检查是否联网");
    expect(documentPrompt(first)).toContain("不要自动执行或解压");
  });
  it("rejects known oversized files before Telegram calls", async () => {
    const client = api();
    await expect(downloadDocument(client, "TEST_TOKEN", { file_id: "x", file_size: MAX_DOCUMENT_BYTES + 1 }, { chatId: 1 }, await root())).rejects.toThrow("20 MiB");
    expect(client.getFile).not.toHaveBeenCalled();
  });
  it("checks Telegram metadata size before fetching", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(downloadDocument(api(MAX_DOCUMENT_BYTES + 1), "TEST_TOKEN", { file_id: "x" }, { chatId: 1 }, await root())).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("enforces streamed size and removes partial files", async () => {
    const directory = await root();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_DOCUMENT_BYTES));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    }))));
    await expect(downloadDocument(api(), "TEST_TOKEN", { file_id: "x", file_name: "x.zip" }, { chatId: 1 }, directory)).rejects.toThrow();
    expect(await readdir(path.join(directory, "1_0"))).toEqual([]);
  });
  it("rejects truncated downloads and removes partial files", async () => {
    const directory = await root();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("abc")));
    await expect(downloadDocument(api(4), "TEST_TOKEN", { file_id: "x", file_size: 4 }, { chatId: 1 }, directory)).rejects.toThrow();
    expect(await readdir(path.join(directory, "1_0"))).toEqual([]);
  });
  it("never exposes Telegram errors containing credentials", async () => {
    const client = { getFile: vi.fn().mockRejectedValue(new Error("https://api.telegram.org/botTEST_SECRET/getFile")) } as any;
    await expect(downloadDocument(client, "TEST_SECRET", { file_id: "x" }, { chatId: 1 }, await root())).rejects.not.toThrow("TEST_SECRET");
  });
  it("handles network and HTTP failures without retaining a file", async () => {
    for (const response of [new Response("bad", { status: 404 }), new Response(null)]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      const directory = await root();
      await expect(downloadDocument(api(), "TEST_TOKEN", { file_id: "x" }, { chatId: 1 }, directory)).rejects.toThrow();
      expect(await readdir(directory)).toEqual([]);
    }
  });
});
