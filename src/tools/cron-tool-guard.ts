import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import {
  clearCronSelfDisableRejection,
  noteCronSelfDisableRejected,
} from "../conversation/cron-buffer.js";
import { isCronActive } from "./session-manager.js";

const CRON_RUN_CONTEXT_NAMESPACE = "cron-trigger";
const CRON_RUN_CONTEXT_VALUE = "cron";
const CRON_JOB_RUN_CONTEXT_NAMESPACE = "cron-job-id";
const CRON_SELF_REMOVE_SCOPE_ERROR = "Cron tool is restricted to the current cron job.";
const CRON_BLOCKED_TOOLS = new Set(["xiaoyi_append_reference"]);

/**
 * 从 openclaw sessionKey 解析 cron jobId。
 * 格式形如 `agent:<agentId>:cron:<jobId>:run:<startedAtTs>`（隔离 run 为
 * `cron:<jobId>`），jobId 位于 "cron:" 之后到下一个冒号/空白之前。
 */
export function parseCronJobIdFromSessionKey(sessionKey: string): string | undefined {
  const match = sessionKey.match(/cron:([^:\s]+)/);
  return match ? match[1] : undefined;
}

/** Persistent-session cron keys may not contain cron:<jobId>; the prompt retains the exact id. */
function parseCronJobIdFromPrompt(prompt: unknown): string | undefined {
  if (typeof prompt !== "string") return undefined;
  const match = prompt.match(/\[cron:([^\s\]]+)/i);
  return match?.[1];
}

/** Only classify the exact self-disable request seen in the permission failure chain. */
function isExactSelfDisableUpdate(params: Record<string, unknown>, currentJobId: string): boolean {
  const jobId = typeof params.jobId === "string"
    ? params.jobId
    : typeof params.id === "string" ? params.id : undefined;
  const patch = params.patch;
  return params.action === "update" &&
    // In an already verified current cron scope, an omitted id means the same
    // job. Treating it as an unrelated error would clear the earlier marker.
    (jobId === undefined || jobId === currentJobId) &&
    typeof patch === "object" && patch !== null && !Array.isArray(patch) &&
    (patch as Record<string, unknown>).enabled === false &&
    Object.keys(patch).length === 1;
}

/**
 * Block tools that cannot produce a meaningful device-side result during cron.
 * Normal conversations never receive the run marker and keep the original behavior.
 */
export function registerCronToolGuard(api: OpenClawPluginApi): void {
  api.on("before_agent_run", (event, ctx) => {
    if (ctx.trigger !== "cron" || !ctx.runId) return;
    // The host clears this namespace on run end/error. Unlike a sessionKey marker,
    // a run marker cannot leak into a later normal turn of a persistent session.
    api.runContext.setRunContext({
      runId: ctx.runId,
      namespace: CRON_RUN_CONTEXT_NAMESPACE,
      value: CRON_RUN_CONTEXT_VALUE,
    });
    const jobId = typeof ctx.jobId === "string" && ctx.jobId.trim()
      ? ctx.jobId.trim()
      : parseCronJobIdFromPrompt(event.prompt);
    if (jobId) {
      api.runContext.setRunContext({
        runId: ctx.runId,
        namespace: CRON_JOB_RUN_CONTEXT_NAMESPACE,
        value: jobId,
      });
    }
  });

  // after_tool_call is fire-and-forget for async work, but this synchronous body
  // runs before the terminal cron failure notification. Record evidence only;
  // never execute/rewrite the rejected operation or bypass the host permission.
  api.on("after_tool_call", (event, ctx) => {
    if (event.toolName !== "cron" || !event.error) return;
    const runId = event.runId ?? ctx.runId;
    const runContextJobId = runId
      ? api.runContext.getRunContext({ runId, namespace: CRON_JOB_RUN_CONTEXT_NAMESPACE })
      : undefined;
    const sessionJobId = parseCronJobIdFromSessionKey(ctx.sessionKey ?? "");
    const params = event.params as Record<string, unknown>;
    const paramJobId = typeof params.jobId === "string"
      ? params.jobId
      : typeof params.id === "string" ? params.id : undefined;
    // Host versions may omit runContext/jobId. Fall back only to an exact cron
    // session id or a job id that the provider marked active for this same run.
    const jobId = (typeof runContextJobId === "string" && runContextJobId) || sessionJobId ||
      (paramJobId && isCronActive(paramJobId) ? paramJobId : undefined);
    if (typeof jobId !== "string" || !jobId) return;
    if (
      event.error.trim() !== CRON_SELF_REMOVE_SCOPE_ERROR ||
      !isExactSelfDisableUpdate(event.params, jobId)
    ) {
      // If a different cron error follows, the generic terminal warning no longer
      // proves that the earlier self-disable rejection is the final failure.
      clearCronSelfDisableRejection(jobId);
      return;
    }
    noteCronSelfDisableRejected(jobId, event.toolCallId ?? ctx.toolCallId);
  });

  api.on("before_tool_call", (event, ctx) => {
    const runId = event.runId ?? ctx.runId;
    const hasCronRunMarker = runId
      ? api.runContext.getRunContext({ runId, namespace: CRON_RUN_CONTEXT_NAMESPACE }) === CRON_RUN_CONTEXT_VALUE
      : false;
    const sessionKey = ctx.sessionKey ?? "";
    const sessionJobId = parseCronJobIdFromSessionKey(sessionKey);
    const isCron = hasCronRunMarker || sessionKey.includes("cron:") || isCronActive(sessionJobId);

    if (!isCron || !CRON_BLOCKED_TOOLS.has(event.toolName)) return;

    return {
      block: true,
      blockReason:
        `定时任务场景不支持调用 ${event.toolName}，请勿重试；` +
        "请跳过该工具调用并继续完成其余任务。",
    };
  });
}
