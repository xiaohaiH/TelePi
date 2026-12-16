import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ProbeCode } from "./health.js";

/** 使用同一模型运行时和认证链, 不附带历史、工具、扩展提示或真实会话缓存 */
export async function probeModel(runtime: Pick<ModelRuntime, "completeSimple">, model: Model<Api>, signal: AbortSignal): Promise<ProbeCode> {
  let status: number | undefined;
  try {
    signal.throwIfAborted();
    const message = await runtime.completeSimple(model, {
      messages: [{ role: "user", content: "请只回复 OK", timestamp: Date.now() }],
      tools: [],
    }, {
      signal, maxTokens: 64, maxRetries: 0, timeoutMs: 20_000,
      cacheRetention: "none", disableContinuation: true,
      onResponse: response => { status = response.status; },
    });
    if (signal.aborted || message.stopReason === "aborted") return "cancelled";
    if (status === 401 || status === 403) return "authentication";
    if (status === 429) return "rate_limit";
    if (message.stopReason === "error") return "provider_error";
    if (message.stopReason === "length") return "output_limit";
    if (message.stopReason !== "stop" || !message.content.some(part => part.type === "text" && part.text.trim())) return "empty_response";
    return "ok";
  } catch {
    return signal.aborted ? "cancelled" : "network";
  }
}
