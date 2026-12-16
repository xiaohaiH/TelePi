import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, lstat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { PiSessionContext } from "./pi-session.js";

export type HealthPhase = "initializing" | "model_wait" | "model_output" | "tool" | "retry" | "compacting" | "sending" | "idle";
export type HealthProgress = "model_wait" | "model_output" | "retry" | "compacting" | "model_ok" | "model_error";
export interface HealthTask extends PiSessionContext {
  key: string;
  phase: HealthPhase;
  phaseAt: number;
  progressAt: number;
  startedAt?: number;
  endedAt?: number;
  model?: string;
  lastModelOkAt?: number;
  lastError?: { at: number; code: string };
  queued: number;
  active: boolean;
  tools: string[];
}
export type ProbeCode = "ok" | "timeout" | "cancelled" | "busy" | "changed" | "unavailable" | "empty_response" | "output_limit" | "authentication" | "rate_limit" | "network" | "provider_error";
export interface ProbeResult {
  id: string;
  key: string;
  model: string;
  startedAt: number;
  endedAt?: number;
  code?: ProbeCode;
}
export interface HealthSnapshot {
  schema: 1;
  instance: string;
  pid: number;
  startedAt: number;
  heartbeatAt: number;
  state: "starting" | "polling" | "stopping" | "stopped" | "failed";
  persistenceError: boolean;
  telegram: {
    pollStartedAt?: number; pollOkAt?: number; updateAt?: number; sendOkAt?: number;
    pollError?: { at: number; code: string }; sendError?: { at: number; code: string };
  };
  tasks: HealthTask[];
  probes: ProbeResult[];
}
export const healthKey = (target: PiSessionContext): string => `${target.chatId}::${target.messageThreadId ?? "root"}`;
export const healthDirectory = (): string => path.resolve(process.env.TELEPI_DATA_DIR || (process.env.TELEPI_CONFIG ? path.dirname(process.env.TELEPI_CONFIG) : path.join(homedir(), ".config", "telepi")));

/** 错误只保存固定分类, 不记录 URL、令牌、错误正文或模型输出 */
export function healthErrorCode(error: unknown): string {
  const value = error as { error_code?: number; status?: number; name?: string; code?: string } | undefined;
  const status = value?.error_code ?? value?.status;
  if (status === 401 || status === 403) return "authentication";
  if (status === 429) return "rate_limit";
  if (status === 409) return "conflict";
  if (typeof status === "number" && status >= 400 && status <= 599) return `http_${status}`;
  if (value?.name === "AbortError" || value?.name === "TimeoutError") return "timeout";
  return "network_or_provider_error";
}

export class HealthMonitor {
  private readonly tasks = new Map<string, HealthTask>();
  private readonly tools = new Map<string, Map<string, string>>();
  private readonly data: HealthSnapshot;
  private timer?: ReturnType<typeof setInterval>;
  private writing = false;
  private readingRequest = false;
  private closed = false;
  private probeController?: AbortController;
  private probeRunning = false;
  private probeHandler?: (target: PiSessionContext, model: string, signal: AbortSignal) => Promise<ProbeCode>;
  private resolveTarget: (target: PiSessionContext) => PiSessionContext = target => target;

  constructor(private readonly directory?: string, private readonly now: () => number = Date.now, private readonly probeTimeoutMs = 20_000) {
    const at = now();
    this.data = { schema: 1, instance: process.env.TELEPI_INSTANCE_NONCE || randomUUID(), pid: process.pid, startedAt: at, heartbeatAt: at,
      state: "starting", persistenceError: false, telegram: {}, tasks: [], probes: [] };
  }

  async start(): Promise<void> {
    await this.flush();
    this.timer = setInterval(() => { void this.tick(); }, 5_000);
    this.timer.unref();
  }

  async tick(): Promise<void> {
    if (this.closed) return;
    this.data.heartbeatAt = this.now();
    await this.flush();
    void this.readProbeRequest();
  }

  setState(state: HealthSnapshot["state"]): void { this.data.state = state; }
  received(): void { this.data.telegram.updateAt = this.now(); }
  apiStart(method: string): void { if (method === "getUpdates") this.data.telegram.pollStartedAt = this.now(); }
  apiResult(method: string, error?: unknown): void {
    const at = this.now();
    if (method === "getUpdates") {
      if (error !== undefined) this.data.telegram.pollError = { at, code: healthErrorCode(error) };
      else this.data.telegram.pollOkAt = at;
    } else if (/^(send|editMessage)/.test(method) && method !== "sendChatAction") {
      if (error !== undefined) this.data.telegram.sendError = { at, code: healthErrorCode(error) };
      else this.data.telegram.sendOkAt = at;
    }
  }

  setTargetResolver(resolve: (target: PiSessionContext) => PiSessionContext): void { this.resolveTarget = resolve; }
  private task(target: PiSessionContext): HealthTask {
    target = this.resolveTarget(target);
    const key = healthKey(target);
    let task = this.tasks.get(key);
    if (!task) {
      if (this.tasks.size >= 200) {
        const oldest = [...this.tasks.values()].filter(t => !t.active && !t.queued).sort((a, b) => a.progressAt - b.progressAt)[0];
        if (oldest) { this.tasks.delete(oldest.key); this.tools.delete(oldest.key); }
      }
      task = { ...target, key, phase: "idle", phaseAt: this.now(), progressAt: this.now(), active: false, queued: 0, tools: [] };
      this.tasks.set(key, task);
    }
    return task;
  }

  begin(target: PiSessionContext): void {
    const task = this.task(target);
    task.active = true; task.startedAt = this.now(); delete task.endedAt;
    task.tools = []; this.tools.delete(task.key);
    task.phase = "initializing"; task.phaseAt = this.now(); task.progressAt = this.now();
  }
  end(target: PiSessionContext): void {
    const task = this.task(target);
    task.active = false; task.endedAt = this.now(); task.tools = []; this.tools.delete(task.key);
    this.phase(target, "idle");
  }
  queue(target: PiSessionContext, count: number): void { this.task(target).queued = count; }
  model(target: PiSessionContext, model?: string): void {
    const task = this.task(target);
    const next = model?.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 160);
    if (task.model !== next) delete task.lastModelOkAt;
    task.model = next;
  }
  contextKey(target: PiSessionContext): string { return healthKey(this.resolveTarget(target)); }
  phase(target: PiSessionContext, phase: HealthPhase): void {
    const task = this.task(target);
    if (task.phase !== phase) { task.phase = phase; task.phaseAt = this.now(); }
    task.progressAt = this.now();
  }
  progress(target: PiSessionContext, progress: HealthProgress): void {
    if (progress === "model_ok") { this.task(target).lastModelOkAt = this.now(); return; }
    if (progress === "model_error") { this.fail(target, "model_error"); return; }
    if (this.task(target).tools.length && progress !== "compacting" && progress !== "retry") {
      this.task(target).progressAt = this.now(); return;
    }
    this.phase(target, progress);
  }
  fail(target: PiSessionContext, code: "model_error" | "task_error" | "tool_error" | "cancelled"): void {
    this.task(target).lastError = { at: this.now(), code };
  }
  toolStart(target: PiSessionContext, id: string, name: string): void {
    const key = this.task(target).key; const active = this.tools.get(key) ?? new Map<string, string>();
    active.set(id, /^[\w.:-]{1,80}$/.test(name) ? name : "tool"); this.tools.set(key, active);
    this.task(target).tools = [...active.values()]; this.phase(target, "tool");
  }
  toolUpdate(target: PiSessionContext): void { this.task(target).progressAt = this.now(); }
  toolEnd(target: PiSessionContext, id: string, failed: boolean): void {
    const active = this.tools.get(this.task(target).key); active?.delete(id);
    this.task(target).tools = [...(active?.values() ?? [])];
    this.phase(target, active?.size ? "tool" : "model_wait");
    if (failed) this.fail(target, "tool_error");
  }

  snapshot(chatId?: number | string): HealthSnapshot {
    return structuredClone({ ...this.data,
      tasks: [...this.tasks.values()].filter(t => chatId === undefined || String(t.chatId) === String(chatId)),
      probes: this.data.probes.filter(p => chatId === undefined || p.key.startsWith(`${chatId}::`)) });
  }
  setProbeHandler(handler: NonNullable<HealthMonitor["probeHandler"]>): void { this.probeHandler = handler; }

  /** 只由显式按钮或本机确认请求触发, 超时不重试, 不把迟到结果改报成功 */
  async probe(target: PiSessionContext, model: string, id = randomUUID(), stillCurrent?: () => boolean): Promise<ProbeResult> {
    const result: ProbeResult = { id, key: healthKey(target), model: model.slice(0, 160), startedAt: this.now() };
    this.data.probes.push(result); this.data.probes = this.data.probes.slice(-20);
    if (this.closed || this.probeRunning || !this.probeHandler) {
      result.code = this.closed ? "cancelled" : this.probeRunning ? "busy" : "unavailable";
      result.endedAt = this.now(); return { ...result };
    }
    this.probeRunning = true;
    const controller = new AbortController(); this.probeController = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const operation = Promise.resolve().then(() => stillCurrent && !stillCurrent() ? "changed" as const : this.probeHandler!(target, model, controller.signal)).catch((): ProbeCode => "provider_error");
    // 不配合取消的提供方仍占据探测名额, 防止重复点击叠加收费请求
    void operation.finally(() => { this.probeRunning = false; if (this.probeController === controller) this.probeController = undefined; });
    const cancelled = new Promise<ProbeCode>(resolve => {
      controller.signal.addEventListener("abort", () => resolve(timedOut ? "timeout" : "cancelled"), { once: true });
      timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.probeTimeoutMs);
    });
    result.code = await Promise.race([operation, cancelled]);
    if (timer) clearTimeout(timer);
    result.endedAt = this.now(); void this.flush();
    return { ...result };
  }

  private async readProbeRequest(): Promise<void> {
    if (!this.directory || this.readingRequest || this.closed) return;
    this.readingRequest = true;
    const requested = path.join(this.directory, "health-probe-request.json");
    const claimed = path.join(this.directory, `health-probe-${this.data.instance}.tmp`);
    try {
      await rename(requested, claimed);
      const stat = await lstat(claimed);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return;
      const request = JSON.parse(await readFile(claimed, "utf8"));
      const age = this.now() - request.createdAt;
      if (request.instance !== this.data.instance || !Number.isFinite(age) || age < 0 || age > 60_000 ||
          !/^[a-f0-9-]{36}$/.test(request.id ?? "") || typeof request.key !== "string" || typeof request.model !== "string" || request.model.length > 160) return;
      const task = this.tasks.get(request.key);
      if (task) await this.probe(task, request.model, request.id);
    } catch { /* 无请求或无效请求均不调用模型, 不打印文件正文 */ }
    finally { await unlink(claimed).catch(() => {}); this.readingRequest = false; }
  }

  async flush(): Promise<void> {
    if (!this.directory || this.writing) return;
    this.writing = true;
    const temporary = path.join(this.directory, `health-${this.data.instance}.tmp`);
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify(this.snapshot()), { mode: 0o600 });
      await rename(temporary, path.join(this.directory, "health.json"));
      this.data.persistenceError = false;
    } catch { this.data.persistenceError = true; }
    finally { await unlink(temporary).catch(() => {}); this.writing = false; }
  }
  async close(): Promise<void> {
    this.closed = true; if (this.timer) clearInterval(this.timer);
    this.probeController?.abort();
    if (this.data.state !== "failed") this.data.state = "stopped";
    await this.flush();
  }
}

export const PROBE_LABELS: Record<ProbeCode, string> = {
  ok: "本次小请求成功", timeout: "20 秒内未完成, 不等于模型永久不可用", cancelled: "已取消", busy: "仍有请求或任务进行中, 未重复探测",
  changed: "会话或模型已变化, 未探测", unavailable: "当前无已加载模型会话, 未探测", empty_response: "未取得有效文本", output_limit: "触及探测输出预算, 尚未证实完整回复",
  authentication: "认证或权限失败", rate_limit: "限流或额度限制", network: "网络请求失败", provider_error: "提供方请求失败",
};
const PHASE_LABELS: Record<HealthPhase, string> = { initializing: "初始化会话", model_wait: "等待模型/下一段输出", model_output: "收到模型输出", tool: "执行工具", retry: "等待模型重试", compacting: "压缩上下文", sending: "发送/收尾回复", idle: "空闲" };
export function renderHealth(snapshot: HealthSnapshot, now = Date.now()): string {
  const age = (at?: number) => at === undefined ? "未记录" : `${Math.max(0, Math.floor((now - at) / 1000))} 秒前`;
  const tg = snapshot.telegram;
  const lines = ["TelePi 健康状态 (不是可用性保证)", `进程: ${snapshot.pid}, 阶段: ${snapshot.state}`,
    `心跳: ${age(snapshot.heartbeatAt)}${now - snapshot.heartbeatAt > 15_000 ? " [过期, 可能阻塞或已停止]" : ""}`,
    `TG 轮询成功: ${age(tg.pollOkAt)}${!tg.pollOkAt || now - tg.pollOkAt > 90_000 ? " [尚未确认/已过期]" : ""}`,
    `TG 收到授权用户更新: ${age(tg.updateAt)}`, `TG 发送接口成功: ${age(tg.sendOkAt)} (不等于手机已显示)`];
  if (tg.pollError) lines.push(`最近轮询错误: ${tg.pollError.code}, ${age(tg.pollError.at)}`);
  if (tg.sendError) lines.push(`最近发送错误: ${tg.sendError.code}, ${age(tg.sendError.at)}`);
  if (snapshot.persistenceError) lines.push("本机状态文件写入失败, 电脑端快照可能过期");
  lines.push("模型当前可用性: 未实时验证; 最近成功只代表当时的请求");
  lines.push(`已记录会话 ${snapshot.tasks.length}, 运行 ${snapshot.tasks.filter(task => task.active).length}, 等待 ${snapshot.tasks.reduce((sum, task) => sum + task.queued, 0)}`);
  for (const task of snapshot.tasks.slice(0, 12)) {
    lines.push(`会话 ${task.messageThreadId ?? "主聊天"}: ${PHASE_LABELS[task.phase]}, 排队 ${task.queued}`,
      `阶段持续 ${age(task.phaseAt).replace("前", "")}, 最后进展 ${age(task.progressAt)}`);
    if (task.model) lines.push(`模型: ${task.model}, 最近完整响应 ${age(task.lastModelOkAt)}`);
    if (task.tools.length) lines.push(`工具: ${task.tools.join(", ")}`);
    if (task.active && now - task.progressAt > 120_000) lines.push("[超过 120 秒无新事件, 需留意, 不自动判定死锁]");
    if (task.lastError) lines.push(`最近任务错误: ${task.lastError.code}, ${age(task.lastError.at)}`);
  }
  if (!snapshot.tasks.length) lines.push("本次启动尚未记录模型任务, 空闲不代表模型已验证");
  for (const probe of snapshot.probes.slice(-3)) lines.push(`探测 ${probe.model}: ${probe.code ? PROBE_LABELS[probe.code] : "进行中"}, ${age(probe.endedAt ?? probe.startedAt)}`);
  const text = lines.join("\n");
  return text.length > 3400 ? text.slice(0, 3400) + "\n[其余会话请在电脑查看, 或在对应话题 /health]" : text;
}
