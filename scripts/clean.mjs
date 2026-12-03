// 跨平台清理构建产物, 不访问用户配置、会话或日志
import { rmSync } from "node:fs";
for (const directory of process.argv.includes("--build-only") ? ["dist"] : ["dist", "artifacts"]) rmSync(new URL(`../${directory}`, import.meta.url), { recursive: true, force: true });
