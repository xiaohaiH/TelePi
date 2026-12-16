import { randomBytes } from "node:crypto";
import type { PiSessionContext } from "../pi-session.js";
import { getPiSessionContextKey } from "../pi-session.js";

export type PromptQueueResult = { status: "queued"; position: number; id: string } | { status: "unavailable" };
export interface PendingPrompt { id: string; text: string }
export interface ChatTaskRunner {
  tryStartPrompt(target: PiSessionContext, promptText: string, task: () => Promise<void>): "started" | "busy";
  enqueuePrompt(target: PiSessionContext, promptText: string, task: () => Promise<void>): PromptQueueResult;
  pendingCount(target: PiSessionContext): number;
  pendingMessages(target: PiSessionContext): PendingPrompt[];
  removePending(target: PiSessionContext, id: string): boolean;
  clearPending(target: PiSessionContext, stopAdmission?: boolean): number;
  close(): void;
}
interface PromptTask { id: string; promptText: string; task: () => Promise<void> }
interface RunningContext { pending: PromptTask[]; accepting: boolean }

/** 串行文字队列不设条数上限, 每个等待任务持有稳定 ID, 不按易变化的位置删除 */
export function createChatTaskRunner(deps: {
  beginProcessing: (target: PiSessionContext, promptText: string) => void;
  endProcessing: (target: PiSessionContext) => void;
  onQueueChanged?: (target: PiSessionContext, count: number) => void;
  onTaskError: (error: unknown, target: PiSessionContext, promptText: string) => void;
}): ChatTaskRunner {
  const running = new Map<string, RunningContext>();
  const generation = randomBytes(8).toString("hex");
  let sequence = 0;
  let closed = false;

  function clearPending(target: PiSessionContext, stopAdmission = false): number {
    const state = running.get(getPiSessionContextKey(target));
    if (!state) return 0;
    if (stopAdmission) state.accepting = false;
    const removed = state.pending.length;
    state.pending = [];
    deps.onQueueChanged?.(target, 0);
    return removed;
  }

  return {
    tryStartPrompt(target, promptText, task) {
      const key = getPiSessionContextKey(target);
      if (closed || running.has(key)) return "busy";
      const state: RunningContext = { pending: [], accepting: true };
      running.set(key, state);
      deps.beginProcessing(target, promptText);
      void (async () => {
        let current: PromptTask | undefined = { id: "", promptText, task };
        try {
          while (current) {
            try { await current.task(); }
            catch (error) {
              try { deps.onTaskError(error, target, current.promptText); } catch { /* 保留后续任务 */ }
            }
            current = state.pending.shift();
            deps.onQueueChanged?.(target, state.pending.length);
            if (current) deps.beginProcessing(target, current.promptText);
          }
        } finally {
          state.pending = [];
          running.delete(key);
          deps.endProcessing(target);
        }
      })();
      return "started";
    },
    enqueuePrompt(target, promptText, task) {
      const state = running.get(getPiSessionContextKey(target));
      if (closed || !state?.accepting) return { status: "unavailable" };
      const id = `${generation}-${++sequence}`;
      state.pending.push({ id, promptText, task });
      deps.onQueueChanged?.(target, state.pending.length);
      return { status: "queued", position: state.pending.length, id };
    },
    pendingCount(target) { return running.get(getPiSessionContextKey(target))?.pending.length ?? 0; },
    pendingMessages(target) {
      return (running.get(getPiSessionContextKey(target))?.pending ?? []).map(item => ({ id: item.id, text: item.promptText }));
    },
    removePending(target, id) {
      const state = running.get(getPiSessionContextKey(target));
      if (!state) return false;
      const index = state.pending.findIndex(item => item.id === id);
      if (index < 0) return false;
      state.pending.splice(index, 1);
      deps.onQueueChanged?.(target, state.pending.length);
      return true;
    },
    clearPending,
    close() {
      closed = true;
      for (const state of running.values()) {
        state.accepting = false;
        state.pending = [];
      }
    },
  };
}
