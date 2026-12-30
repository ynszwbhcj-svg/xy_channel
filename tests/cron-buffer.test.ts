import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  pushBroadcast: vi.fn(),
  savePushData: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("../src/conversation/outbound-gateway.js", () => ({
  pushBroadcast: mocks.pushBroadcast,
}));

vi.mock("../src/utils/pushdata-manager.js", () => ({
  savePushData: mocks.savePushData,
}));

vi.mock("../src/utils/logger.js", () => ({
  logger: {
    log: mocks.log,
    warn: mocks.warn,
    error: mocks.error,
  },
}));

import {
  captureCronAssistantText,
  closeCronTurn,
  gateCronSendText,
  isCronAnnounceTarget,
  notifyCronAgentEnd,
  notifyCronDetected,
} from "../src/conversation/cron-buffer.js";
import { xyOutbound } from "../src/dispatch/outbound.js";
import { xiaoyiProvider } from "../src/provider.js";

const config = { defaultSessionId: "default-session" } as any;
const jobIds = new Set<string>();
const entitlementReply = "本次任务未能通过权益校验。请查看小艺 Work 积分和会员权益后再试。";

function openCronTurn(jobId: string): void {
  jobIds.add(jobId);
  notifyCronDetected(jobId, `title-${jobId}`);
}

async function runCronModel(jobId: string, title: string, errorMessage?: string): Promise<void> {
  jobIds.add(jobId);
  const streamFn = xiaoyiProvider.wrapStreamFn!({
    streamFn: async function* () {
      if (errorMessage) {
        yield { type: "error", error: { stopReason: "error", errorMessage } };
      } else {
        yield { type: "done", message: { stopReason: "stop" } };
      }
    },
  } as never)!;
  const model = { id: "Auto-Model", headers: {}, input: ["text"] };
  const context = { messages: [{ role: "user", content: `[cron:${jobId} ${title}] 起身提醒` }] };
  const stream = await streamFn(model as never, context as never, {});
  for await (const _event of stream) {
    // Consume the provider stream so its terminal result is recorded.
  }
  await expect(stream.result()).resolves.toMatchObject(
    errorMessage ? { stopReason: "error", errorMessage } : { stopReason: "stop" },
  );
}

function sendCronFailure(title: string) {
  return xyOutbound.sendText({
    cfg: {
      channels: {
        "xiaoyi-channel": {
          apiKey: "test", agentId: "test", uid: "test", apiId: "test", pushId: "test",
        },
      },
    },
    to: "default",
    text: `⚠️ Cron job "${title}" failed: LLM request failed.`,
    accountId: "default",
  });
}

describe("cron assistant text aggregation", () => {
  beforeEach(() => {
    mocks.savePushData.mockResolvedValue("push-data-id");
    mocks.pushBroadcast.mockResolvedValue(undefined);
  });

  afterEach(() => {
    for (const jobId of jobIds) closeCronTurn(jobId, "test-cleanup");
    jobIds.clear();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("merges pre-tool assistant content with the final announce without duplicating the tail", () => {
    const jobId = "job-final-announce";
    openCronTurn(jobId);

    captureCronAssistantText(jobId, "今日推荐正文");
    captureCronAssistantText(jobId, "今日推荐正文\n\n包含全部推荐理由");
    captureCronAssistantText(jobId, "补充参考来源");
    notifyCronAgentEnd(jobId);

    const result = gateCronSendText("补充参考来源", true, config);

    expect(result).toMatchObject({
      gate: "announce",
      jobId,
      text: "今日推荐正文\n\n包含全部推荐理由\n\n补充参考来源",
      meta: { jobId, jobTitle: `title-${jobId}` },
    });
  });

  it("does not duplicate a single assistant answer when announce repeats it", () => {
    const jobId = "job-single-answer";
    openCronTurn(jobId);
    captureCronAssistantText(jobId, "唯一完整回答");
    notifyCronAgentEnd(jobId);

    const result = gateCronSendText("唯一完整回答", true, config);

    expect(result.gate).toBe("announce");
    expect(result.text).toBe("唯一完整回答");
  });

  it("uses a same-message replacement frame instead of retaining superseded text", () => {
    const jobId = "job-replacement";
    openCronTurn(jobId);
    captureCronAssistantText(jobId, "正在处理");
    captureCronAssistantText(jobId, "最终回答", true);
    notifyCronAgentEnd(jobId);

    const result = gateCronSendText("最终回答", true, config);

    expect(result.text).toBe("最终回答");
  });

  it("keeps assistant and message-tool text in their original order", () => {
    const jobId = "job-message-order";
    openCronTurn(jobId);
    captureCronAssistantText(jobId, "前序正文");

    expect(gateCronSendText("message 工具推送", false, config).gate).toBe("swallow");
    captureCronAssistantText(jobId, "后续补充");
    notifyCronAgentEnd(jobId);

    const result = gateCronSendText("后续补充", true, config);
    expect(result.text).toBe("前序正文\n\nmessage 工具推送\n\n后续补充");
  });

  it("keeps concurrent jobs' assistant buffers isolated", () => {
    openCronTurn("job-a");
    openCronTurn("job-b");
    captureCronAssistantText("job-a", "任务 A 正文");
    captureCronAssistantText("job-b", "任务 B 正文");
    captureCronAssistantText("job-a", "任务 A 结尾");
    captureCronAssistantText("job-b", "任务 B 结尾");
    notifyCronAgentEnd("job-a");
    notifyCronAgentEnd("job-b");

    const resultA = gateCronSendText("任务 A 结尾", true, config);
    closeCronTurn("job-a", "test-announce-a");
    const resultB = gateCronSendText("任务 B 结尾", true, config);

    expect(resultA.text).toBe("任务 A 正文\n\n任务 A 结尾");
    expect(resultA.meta?.jobId).toBe("job-a");
    expect(resultB.text).toBe("任务 B 正文\n\n任务 B 结尾");
    expect(resultB.meta?.jobId).toBe("job-b");
  });

  it("flushes full message-tool content and the final assistant summary when announce is suppressed", async () => {
    vi.useFakeTimers();
    const jobId = "job-no-announce";
    const fullReport = "资讯正文".repeat(300);
    const finalSummary = "以上为完整资讯简报。";
    openCronTurn(jobId);

    expect(gateCronSendText(fullReport, true, config).gate).toBe("swallow");
    captureCronAssistantText(jobId, finalSummary);
    notifyCronAgentEnd(jobId);
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.resolve();

    const merged = `${fullReport}\n\n${finalSummary}`;
    expect(mocks.savePushData).toHaveBeenCalledWith(merged, {
      cronJobId: jobId,
      cronTitle: `title-${jobId}`,
    });
    expect(mocks.pushBroadcast).toHaveBeenCalledWith(expect.objectContaining({
      text: merged.slice(0, 1000),
      pushDataId: "push-data-id",
      cronJobId: jobId,
      cronTitle: `title-${jobId}`,
    }));
  });

  it("localizes both the push preview and persisted detail when a cron failure flushes at the safety timeout", async () => {
    vi.useFakeTimers();
    const jobId = "job-entitlement-timeout";
    const title = "起身提醒（测试）";
    await runCronModel(jobId, title, "用户权益校验失败");
    await sendCronFailure(title);
    expect(mocks.pushBroadcast).not.toHaveBeenCalled();

    // The failed run emits lifecycle error, so it never enters the normal end/announce grace period.
    await vi.advanceTimersByTimeAsync(120_000);

    expect(mocks.savePushData.mock.calls).toEqual([[entitlementReply, {
      cronJobId: jobId,
      cronTitle: title,
    }]]);
    expect(mocks.pushBroadcast.mock.calls).toEqual([[expect.objectContaining({
      text: entitlementReply,
      title: entitlementReply,
      pushDataId: "push-data-id",
      cronJobId: jobId,
    })]]);
  });

  it("keeps the entitlement notice in the preview and preserves prior output on the announce path", async () => {
    const jobId = "job-entitlement-announce";
    const title = "起身提醒（测试）";
    await runCronModel(jobId, title);
    captureCronAssistantText(jobId, "已生成部分内容");
    await runCronModel(jobId, title, "用户权益校验失败");
    notifyCronAgentEnd(jobId);
    await sendCronFailure(title);

    const expectedText = `${entitlementReply}\n\n已生成部分内容`;
    expect(mocks.savePushData.mock.calls).toEqual([[expectedText, {
      cronJobId: jobId,
      cronTitle: title,
    }]]);
    expect(mocks.pushBroadcast.mock.calls).toEqual([[expect.objectContaining({
      title: entitlementReply,
      text: expectedText,
      cronJobId: jobId,
    })]]);
  });

  it.each(["invalid api key", undefined])("keeps the generic warning if a later call does not fail entitlement (%s)", async (errorMessage) => {
    const jobId = "job-entitlement-recovery";
    const title = "起身提醒（测试）";
    await runCronModel(jobId, title, "用户权益校验失败");
    await runCronModel(jobId, title, errorMessage);
    notifyCronAgentEnd(jobId);
    await sendCronFailure(title);

    expect(mocks.savePushData).toHaveBeenCalledWith(
      `⚠️ Cron job "${title}" failed: LLM request failed.`,
      { cronJobId: jobId, cronTitle: title },
    );
  });

  it("attributes concurrent cron warnings by title when the matching job is still active", async () => {
    vi.useFakeTimers();
    const failedId = "job-entitlement-concurrent";
    const title = "起身提醒（测试）";
    await runCronModel(failedId, title, "用户权益校验失败");
    await runCronModel("job-entitlement-other", "喝水提醒", "invalid api key");
    await sendCronFailure(title);
    expect(mocks.pushBroadcast).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(120_000);

    expect(mocks.savePushData.mock.calls).toEqual([[entitlementReply, {
      cronJobId: failedId, cronTitle: title,
    }]]);
  });

  it("does not borrow entitlement evidence from another job with the same title", async () => {
    const title = "起身提醒（测试）";
    await runCronModel("job-entitlement-same-title", title, "用户权益校验失败");
    const otherJobId = "job-non-entitlement-same-title";
    await runCronModel(otherJobId, title, "invalid api key");
    notifyCronAgentEnd(otherJobId);
    await sendCronFailure(title);

    expect(mocks.savePushData).toHaveBeenCalledWith(
      `⚠️ Cron job "${title}" failed: LLM request failed.`,
      { cronJobId: otherJobId, cronTitle: title },
    );
  });

  it("does not run grace or safety flush after announce delivery has started", async () => {
    vi.useFakeTimers();
    const jobId = "job-announce-in-flight";
    openCronTurn(jobId);
    expect(gateCronSendText("豆浆提醒", false, config).gate).toBe("swallow");
    notifyCronAgentEnd(jobId);

    expect(gateCronSendText("豆浆提醒", true, config).gate).toBe("announce");
    await vi.advanceTimersByTimeAsync(120_000);
    await Promise.resolve();

    expect(mocks.savePushData).not.toHaveBeenCalled();
    expect(mocks.pushBroadcast).not.toHaveBeenCalled();
    expect(mocks.log).toHaveBeenCalledWith(expect.stringContaining("Cron delivery started"));
  });

  it("suppresses a duplicate announce while the first delivery is in flight", () => {
    const jobId = "job-duplicate-announce";
    openCronTurn(jobId);
    captureCronAssistantText(jobId, "唯一提醒");
    notifyCronAgentEnd(jobId);

    expect(gateCronSendText("唯一提醒", true, config).gate).toBe("announce");
    const duplicate = gateCronSendText("唯一提醒", true, config);

    expect(duplicate).toMatchObject({ gate: "swallow", jobId });
    expect(mocks.log).toHaveBeenCalledWith(expect.stringContaining("Duplicate announce suppressed"));
  });
});

describe("isCronAnnounceTarget", () => {
  beforeEach(() => {
    mocks.savePushData.mockResolvedValue("push-data-id");
    mocks.pushBroadcast.mockResolvedValue(undefined);
  });

  afterEach(() => {
    for (const jobId of jobIds) closeCronTurn(jobId, "test-cleanup");
    jobIds.clear();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("returns true for empty target", () => {
    expect(isCronAnnounceTarget(undefined)).toBe(true);
    expect(isCronAnnounceTarget("")).toBe(true);
  });

  it("returns false for real conversation target with ::", () => {
    expect(isCronAnnounceTarget("sessionId::taskId")).toBe(false);
  });

  it("returns false for placeholder target when no cron turn exists", () => {
    expect(isCronAnnounceTarget("default")).toBe(false);
    expect(isCronAnnounceTarget("00000000")).toBe(false);
  });

  it("returns false for placeholder target when cron turn is still active", () => {
    const jobId = "job-active-turn";
    openCronTurn(jobId);
    // agentEnded = false（run 还在跑）
    expect(isCronAnnounceTarget("00000000")).toBe(false);
    expect(isCronAnnounceTarget("default")).toBe(false);
  });

  it("returns true for placeholder target when cron turn has ended", () => {
    const jobId = "job-ended-turn";
    openCronTurn(jobId);
    notifyCronAgentEnd(jobId);
    // agentEnded = true（run 已结束）
    expect(isCronAnnounceTarget("00000000")).toBe(true);
    expect(isCronAnnounceTarget("default")).toBe(true);
  });

  it("returns false for real conversation target even with ended cron turn", () => {
    const jobId = "job-ended-with-real-target";
    openCronTurn(jobId);
    notifyCronAgentEnd(jobId);
    expect(isCronAnnounceTarget("sessionId::taskId")).toBe(false);
  });
});
