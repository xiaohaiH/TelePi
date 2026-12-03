import type { PiSessionContext } from "../pi-session.js";
import type { ChatTaskRunner } from "./chat-task-runner.js";
import type { BotChatState } from "./chat-state.js";

/** 展示话题与源话题共用队列键, 任务闭包仍保留原来的回复目标, 不打开第二个 SDK 会话 */
export function shareConversationQueue(runner: ChatTaskRunner, resolve: (target: PiSessionContext) => PiSessionContext | undefined): ChatTaskRunner {
  const original = { ...runner };
  const source = (target: PiSessionContext) => resolve(target) ?? target;
  return {
    tryStartPrompt: (target, text, task) => original.tryStartPrompt(source(target), text, task),
    enqueuePrompt: (target, text, task) => original.enqueuePrompt(source(target), text, task),
    pendingCount: target => original.pendingCount(source(target)),
    pendingMessages: target => original.pendingMessages(source(target)),
    removePending: (target, id) => original.removePending(source(target), id),
    clearPending: (target, stop) => original.clearPending(source(target), stop),
    close: () => original.close(),
  };
}

/** 语音转写、切换和最后一条提示也按源会话归属, 避免窗口间忙碌检查遗漏 */
export function shareConversationState(state: BotChatState, resolve: (target: PiSessionContext) => PiSessionContext | undefined): BotChatState {
  const original = { ...state };
  const source = (target: PiSessionContext) => resolve(target) ?? target;
  return {
    isLocallyBusy: target => original.isLocallyBusy(source(target)),
    beginProcessing: (target, text) => original.beginProcessing(source(target), text),
    endProcessing: target => original.endProcessing(source(target)),
    beginSwitching: target => original.beginSwitching(source(target)),
    endSwitching: target => original.endSwitching(source(target)),
    beginTranscribing: target => original.beginTranscribing(source(target)),
    endTranscribing: target => original.endTranscribing(source(target)),
    getLastPrompt: target => original.getLastPrompt(source(target)),
    clearPromptMemory: target => original.clearPromptMemory(source(target)),
  };
}
