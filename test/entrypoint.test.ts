import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { isEntrypoint } from "../src/entrypoint.js";

const directories: string[] = [];
afterEach(() => { while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true }); });

describe("entrypoint detection", () => {
  it("treats symlinked bin paths as the real module entrypoint", (test) => {
    const directory = mkdtempSync(path.join(tmpdir(), "telepi-entrypoint-"));
    directories.push(directory);
    const realCliPath = path.join(directory, "node_modules", "@futurelab-studio", "telepi", "dist", "cli.js");
    const symlinkPath = path.join(directory, "bin", "telepi");

    mkdirSync(path.dirname(realCliPath), { recursive: true });
    mkdirSync(path.dirname(symlinkPath), { recursive: true });
    writeFileSync(realCliPath, "#!/usr/bin/env node\n", { flag: "wx" });
    try { symlinkSync(realCliPath, symlinkPath); }
    catch (error) {
      // 普通 Windows 用户无符号链接权限时明确跳过, 其他错误仍令测试失败
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") { test.skip(); return; }
      throw error;
    }

    expect(isEntrypoint(pathToFileURL(realCliPath).href, symlinkPath)).toBe(true);
  });

  it("rejects missing or unrelated argv paths", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "telepi-entrypoint-"));
    directories.push(directory);
    const modulePath = path.join(directory, "cli.js");
    const otherPath = path.join(directory, "other.js");

    writeFileSync(modulePath, "", { flag: "wx" });
    writeFileSync(otherPath, "", { flag: "wx" });

    expect(isEntrypoint(pathToFileURL(modulePath).href, undefined)).toBe(false);
    expect(isEntrypoint(pathToFileURL(modulePath).href, otherPath)).toBe(false);
  });
});
