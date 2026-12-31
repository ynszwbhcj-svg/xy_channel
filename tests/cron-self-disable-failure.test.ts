import { afterEach, describe, expect, it, vi } from "vitest";

import {
  captureCronAssistantText,
  closeCronTurn,
  gateCronSendText,
  notifyCronAgentEnd,
  notifyCronDetected,
} from "../src/conversation/cron-buffer.js";
import { registerCronToolGuard } from "../src/tools/cron-tool-guard.js";
import { markCronDetected } from "../src/tools/session-manager.js";

const PERMISSION_ERROR = "Cron tool is restricted to the current cron job.";
const config = { defaultSessionId: "default-session" } as any;
const activeJobs = new Set<string>();

type HookHandler = (event: any, ctx: any) => any;

function createHarness() {
  const handlers = new Map<string, HookHandler[]>();
  const runContexts = new Map<string, unknown>();
  const api = {
    on: vi.fn((name: string, handler: HookHandler) => {
      const registered = handlers.get(name) ?? [];
      registered.push(handler);
      handlers.set(name, registered);
    }),
    runContext: {
      setRunContext: vi.fn(({ runId, namespace, value }: { runId: string; namespace: string; value: unknown }) => {
        runContexts.set(`${runId}:${namespace}`, value);
        return true;
      }),
      getRunContext: vi.fn(({ runId, namespace }: { runId: string; namespace: string }) =>
        runContexts.get(`${runId}:${namespace}`)),
    },
  };
  registerCronToolGuard(api as any);

  return async (name: string, event: any, ctx: any) => {
    let result: any;
    for (const handler of handlers.get(name) ?? []) {
      result = await handler(event, ctx);
    }
    return result;
  };
}

function startCronRun(
  invoke: ReturnType<typeof createHarness>,
  jobId: string,
  title: string,
  runId = `run-${jobId}`,
) {
  activeJobs.add(jobId);
  return invoke("before_agent_run", {
    prompt: `[cron:${jobId} ${title}] 定时练习提醒`,
    messages: [],
  }, {
    trigger: "cron",
    runId,
    sessionKey: "agent:main:direct:shared",
  }).then(() => notifyCronDetected(jobId, title));
}

async function recordCronError(
  invoke: ReturnType<typeof createHarness>,
  jobId: string,
  runId: string,
  overrides: { params?: any; error?: string; toolCallId?: string } = {},
) {
  return invoke("after_tool_call", {
    toolName: "cron",
    toolCallId: overrides.toolCallId ?? `call-${jobId}`,
    runId,
    params: overrides.params ?? {
      action: "update",
      jobId,
      patch: { enabled: false },
    },
    error: overrides.error ?? PERMISSION_ERROR,
  }, {
    toolName: "cron",
    toolCallId: overrides.toolCallId ?? `call-${jobId}`,
    runId,
    sessionKey: "agent:main:direct:shared",
  });
}

function failureNotice(title: string): string {
  return `⚠️ Cron job "${title}" failed: ⚠️ ⏰ Cron failed`;
}

function expectedNotice(title: string): string {
  return `⚠️ 定时任务「${title}」自动暂停曾被拒绝。请检查任务当前状态；如需停用，请在定时任务管理中确认。`;
}

describe("cron self-disable permission failure notice", () => {
  afterEach(() => {
    for (const jobId of activeJobs) closeCronTurn(jobId, "test-cleanup");
    activeJobs.clear();
    vi.clearAllMocks();
  });

  it("immediately explains that the current job was not paused", async () => {
    const invoke = createHarness();
    const jobId = "job-self-disable";
    const title = "托业每日阅读练习提醒（测试）";
    await startCronRun(invoke, jobId, title);
    await recordCronError(invoke, jobId, `run-${jobId}`);

    // A failed run can emit this terminal notification without a lifecycle end.
    const result = gateCronSendText(failureNotice(title), false, config);

    expect(result).toMatchObject({
      gate: "announce",
      jobId,
      meta: { jobId, jobTitle: title },
      text: expectedNotice(title),
    });
    expect(result.text).not.toContain("Cron failed");

    closeCronTurn(jobId, "test-announce-delivered");
    expect(gateCronSendText("迟到消息", true, config)).toEqual({ gate: "none", meta: null });
  });

  it.each([
    ["another job", { params: { action: "update", jobId: "job-other", patch: { enabled: false } } }],
    ["enabling instead of disabling", { params: { action: "update", jobId: "job-negative", patch: { enabled: true } } }],
    ["extra patch fields", { params: { action: "update", jobId: "job-negative", patch: { enabled: false, description: "x" } } }],
    ["another error", { error: "network timeout" }],
  ])("keeps the original warning for %s", async (_name, overrides) => {
    const invoke = createHarness();
    const jobId = "job-negative";
    const title = "普通失败提醒";
    await startCronRun(invoke, jobId, title);
    await recordCronError(invoke, jobId, `run-${jobId}`, overrides);
    notifyCronAgentEnd(jobId);

    const result = gateCronSendText(failureNotice(title), true, config);

    expect(result).toMatchObject({
      gate: "announce",
      jobId,
      text: failureNotice(title),
    });
  });

  it("does not borrow a same-title rejection from another concurrent job", async () => {
    const invoke = createHarness();
    const title = "同名提醒";
    await startCronRun(invoke, "job-rejected", title, "run-rejected");
    await startCronRun(invoke, "job-normal", title, "run-normal");
    await recordCronError(invoke, "job-rejected", "run-rejected");

    const rejected = gateCronSendText(failureNotice(title), false, config);
    expect(rejected).toMatchObject({
      gate: "announce",
      jobId: "job-rejected",
      text: expectedNotice(title),
    });

    closeCronTurn("job-rejected", "test-announce-delivered");
    notifyCronAgentEnd("job-normal");
    const normal = gateCronSendText(failureNotice(title), true, config);
    expect(normal).toMatchObject({
      gate: "announce",
      jobId: "job-normal",
      text: failureNotice(title),
    });
  });

  it("does not attribute a normal conversation tool error to a cron job", async () => {
    const invoke = createHarness();
    await invoke("after_tool_call", {
      toolName: "cron",
      toolCallId: "call-normal",
      runId: "run-normal-conversation",
      params: { action: "update", jobId: "job-normal-conversation", patch: { enabled: false } },
      error: PERMISSION_ERROR,
    }, {
      toolName: "cron",
      runId: "run-normal-conversation",
      sessionKey: "agent:main:direct:normal",
    });

    expect(gateCronSendText(failureNotice("普通会话"), false, config)).toEqual({ gate: "none", meta: null });
  });

  it("uses only the latest cron error when a different failure follows", async () => {
    const invoke = createHarness();
    const jobId = "job-latest-error";
    const title = "后续失败提醒";
    await startCronRun(invoke, jobId, title);
    await recordCronError(invoke, jobId, `run-${jobId}`);
    await recordCronError(invoke, jobId, `run-${jobId}`, {
      toolCallId: "call-later-error",
      params: { action: "get", jobId },
      error: "gateway unavailable",
    });
    notifyCronAgentEnd(jobId);

    expect(gateCronSendText(failureNotice(title), true, config)).toMatchObject({
      gate: "announce",
      jobId,
      text: failureNotice(title),
    });
  });

  it("supports the Cron: <jobId> failed notification shape", async () => {
    const invoke = createHarness();
    const jobId = "job-notice-id-shape";
    const title = "带编号失败提醒";
    await startCronRun(invoke, jobId, title);
    await recordCronError(invoke, jobId, `run-${jobId}`);

    const result = gateCronSendText(
      `⚠️ Cron job "${title}" failed: ⚠️ ⏰ Cron: ${jobId} failed`,
      false,
      config,
    );

    expect(result).toMatchObject({
      gate: "announce",
      jobId,
      text: expectedNotice(title),
    });
  });

  it("uses an exact provider-active job when runContext is unavailable", async () => {
    const invoke = createHarness();
    const jobId = "job-fallback-active";
    const title = "运行上下文兼容提醒";
    activeJobs.add(jobId);
    notifyCronDetected(jobId, title);
    markCronDetected(jobId);

    await invoke("after_tool_call", {
      toolName: "cron",
      toolCallId: "call-fallback-active",
      runId: "run-fallback-active",
      params: { action: "update", id: jobId, patch: { enabled: false } },
      error: PERMISSION_ERROR,
    }, {
      toolName: "cron",
      toolCallId: "call-fallback-active",
      runId: "run-fallback-active",
      sessionKey: "agent:main:direct:shared",
    });

    const result = gateCronSendText(failureNotice(title), false, config);
    expect(result).toMatchObject({
      gate: "announce",
      jobId,
      text: expectedNotice(title),
    });
  });

  it("matches a trailing failure after assistant text and preserves the prefix", async () => {
    const invoke = createHarness();
    const jobId = "job-trailing-notice";
    const title = "正文末尾失败提醒";
    const prefix = "我已经尝试暂停，但操作没有成功。";
    await startCronRun(invoke, jobId, title);
    captureCronAssistantText(jobId, prefix);
    await recordCronError(invoke, jobId, `run-${jobId}`);

    const result = gateCronSendText(`${prefix}\n\n${failureNotice(title)}`, false, config);

    expect(result).toMatchObject({
      gate: "announce",
      jobId,
      text: `${expectedNotice(title)}\n\n${prefix}`,
    });
  });

  it("does not treat a failure notice with later content as a terminal suffix", async () => {
    const invoke = createHarness();
    const jobId = "job-middle-notice";
    const title = "中段失败提醒";
    await startCronRun(invoke, jobId, title);
    await recordCronError(invoke, jobId, `run-${jobId}`);
    notifyCronAgentEnd(jobId);

    const text = `${failureNotice(title)}\n\n后续正常内容`;
    const result = gateCronSendText(text, true, config);
    expect(result).toMatchObject({
      gate: "announce",
      jobId,
      text,
    });
  });

  it("keeps the current-job rejection when a later update omits jobId", async () => {
    const invoke = createHarness();
    const jobId = "job-omitted-id";
    const title = "省略编号的暂停提醒";
    const prefix = "我先尝试暂停，随后再确认状态。";
    await startCronRun(invoke, jobId, title);
    captureCronAssistantText(jobId, prefix);
    await recordCronError(invoke, jobId, `run-${jobId}`);
    await recordCronError(invoke, jobId, `run-${jobId}`, {
      params: { action: "update", patch: { enabled: false } },
    });

    const result = gateCronSendText(`${prefix}\n\n${failureNotice(title)}`, false, config);
    expect(result).toMatchObject({
      gate: "announce",
      jobId,
      text: `${expectedNotice(title)}\n\n${prefix}`,
    });
  });
});
