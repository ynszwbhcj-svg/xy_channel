import type { TaskEntry } from "../conversation/conversation-session.js";

const ENTITLEMENT_FAILURE_TEXT = "用户权益校验失败";
export const ENTITLEMENT_FAILURE_REPLY = "本次任务未能通过权益校验。请查看小艺 Work 积分和会员权益后再试。";
const GENERIC_MODEL_FAILURE = /^LLM request failed\.?$/i;

type ModelResult = { stopReason?: string; errorMessage?: unknown } | undefined;

export function isEntitlementFailure(result: ModelResult): boolean {
  return result?.stopReason === "error" &&
    typeof result.errorMessage === "string" && result.errorMessage.trim() === ENTITLEMENT_FAILURE_TEXT;
}

export function isGenericModelFailureText(text: string): boolean {
  return GENERIC_MODEL_FAILURE.test(text.trim());
}

// The task entry owns the lifetime of this state, including canceled tasks.
const latestModelResults = new WeakMap<TaskEntry, {
  entitlementFailed: boolean;
  replySelected: boolean;
}>();

export function trackEntitlementFailure(task: TaskEntry) {
  // A new model call replaces the prior result for this task. A late result
  // only updates its own record and cannot overwrite a newer call's outcome.
  const outcome = { entitlementFailed: false, replySelected: false };
  latestModelResults.set(task, outcome);
  return (result: ModelResult): void => {
    outcome.entitlementFailed = isEntitlementFailure(result);
  };
}

// 0730 侧旧机制：命中时改写为权益提示文案（主链路 deliver 仍在用）。
export function rewriteEntitlementFailureText(text: string, task: TaskEntry | null): string {
  if (task && latestModelResults.get(task)?.entitlementFailed && isGenericModelFailureText(text)) {
    return ENTITLEMENT_FAILURE_REPLY;
  }
  return text;
}

// 1201 侧新机制（PR#93 权益提示保留）：选中后由 getSelectedEntitlementFailureReply 复读，
// 用于终态序列等非 deliver 路径。
export function selectEntitlementFailureReply(text: string, task: TaskEntry | null): string | undefined {
  const outcome = task ? latestModelResults.get(task) : undefined;
  if (!outcome?.entitlementFailed || !isGenericModelFailureText(text)) return;
  outcome.replySelected = true;
  return ENTITLEMENT_FAILURE_REPLY;
}

export function getSelectedEntitlementFailureReply(task: TaskEntry | null): string | undefined {
  if (task && latestModelResults.get(task)?.replySelected) return ENTITLEMENT_FAILURE_REPLY;
}
