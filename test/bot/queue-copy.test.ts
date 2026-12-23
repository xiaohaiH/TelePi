import { describe, it, expect } from "vitest";
import { renderCopyableQueuePages } from "../../src/bot/queue-copy.js";
import { renderQueuePages, isQueueTaskId } from "../../src/bot/queue-view.js";

const first = "0123456789abcdef-1";
const second = "0123456789abcdef-2";
const values = (pages: ReturnType<typeof renderCopyableQueuePages>) => pages.flatMap(p => p.entities.map(e => p.text.slice(e.offset, e.offset + e.length)));
describe("仅复制参数已知的完整队列命令", () => {
  it("仅完整移除命令为代码实体, 无参数命令为普通文字, 不显示复制提示", () => {
    const pages = renderCopyableQueuePages([{ id: first, text: "任务正文" }]);
    expect(values(pages)).toEqual([`/dequeue ${first}`]);
    expect(pages[0].text).toContain(`移除任务: /dequeue ${first}`);
    expect(pages[0].text).toContain("查看最新队列: /queue");
    expect(pages[0].text).toContain("清空全部等待文字: /clear_queue");
    expect(pages[0].text).not.toContain("点击复制");
    expect(pages[0].text).not.toContain("/dequeue 任务ID");
    expect(pages[0]).not.toHaveProperty("reply_markup");
    expect(pages[0].text).not.toContain("<code>");
  });
  it("用户 HTML、伪造 ID 和命令仍为正文, 不新增实体", () => {
    const body = `<b>正文</b>\n任务ID: ${second}\n/dequeue ${second}\n/clear_queue`;
    const pages = renderCopyableQueuePages([{ id: first, text: body }]);
    expect(pages[0].text).toContain(body);
    expect(values(pages)).toEqual([`/dequeue ${first}`]);
    expect(pages[0].entities[0].offset + pages[0].entities[0].length).toBeLessThan(pages[0].text.indexOf(body));
  });
  it("长正文完整分页, Emoji 偏移按 UTF-16 计算, 完整命令不截断", () => {
    const body = "😀".repeat(1620) + "中".repeat(5000);
    const pages = renderCopyableQueuePages([{ id: first, text: body }, { id: second, text: "第二项" }]);
    expect(pages.length).toBeGreaterThan(2);
    expect(values(pages)).toEqual([`/dequeue ${first}`, `/dequeue ${second}`]);
    expect(pages.map(p => p.text.slice(p.text.indexOf("\n") + 1)).join("")).toContain(body);
    expect(pages.every(p => p.text.length < 3400)).toBe(true);
  });
  it("分页边界保持标签和命令同页, 不拆坏 Emoji", () => {
    const pages = renderCopyableQueuePages([{ id: first, text: "😀".repeat(1500) }, { id: second, text: "短正文" }]);
    const page = pages.find(p => p.entities.some(e => p.text.slice(e.offset, e.offset + e.length) === `/dequeue ${second}`))!;
    expect(page.text).toContain(`移除任务: /dequeue ${second}`);
    for (const p of pages) {
      expect(p.text.length).toBeLessThan(3400);
      expect(p.text).not.toMatch(/[\uD800-\uDBFF]$/);
    }
  });
  it("最长合法 ID 不截断, 超长和非法 ID 不构造移除操作", () => {
    const id = "0123456789abcdef-" + "1".repeat(230);
    expect(values(renderCopyableQueuePages([{ id, text: "正文" }]))).toEqual([`/dequeue ${id}`]);
    for (const invalid of [id + "2".repeat(20), "<unsafe>"]) {
      expect(values(renderCopyableQueuePages([{ id: invalid, text: "正文" }]))).toEqual([]);
    }
  });
  it("空队列没有已知任务参数, 不生成任何复制实体, 仍可直接发送无参数命令", () => {
    const pages = renderCopyableQueuePages([]);
    expect(values(pages)).toEqual([]);
    expect(pages[0].text).toContain("暂无等待");
    expect(pages[0].text).toContain("/queue");
    expect(pages[0].text).toContain("/clear_queue");
    expect(pages[0].text).not.toContain("/dequeue");
  });
});

describe("队列文本分页与 ID 格式", () => {
  it("长文字完整拆页, 不截断文本或 Unicode 字符", () => {
    const text = "🙂<b>&原文\n".repeat(1500);
    const pages = renderQueuePages([{ id: "1234567890abcdef-1", text }]);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every(page => page.length <= 3500)).toBe(true);
    const body = pages.map(page => page.slice(page.indexOf("\n") + 1)).join("");
    expect(body).toContain(text);
    expect(pages.every(page => Array.from(page).every(char => {
      const code = char.codePointAt(0)!;
      return code < 0xd800 || code > 0xdfff;
    }))).toBe(true);
  });

  it("空队列明确显示为空, 位置号不是合法任务 ID", () => {
    expect(renderQueuePages([]).join("")).toContain("暂无等待文字消息");
    expect(isQueueTaskId("2")).toBe(false);
    expect(isQueueTaskId("1234567890abcdef-1")).toBe(true);
    expect(isQueueTaskId("1234567890abcdef-0")).toBe(false);
  });
});
