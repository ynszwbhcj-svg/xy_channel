import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ── legacy formatter mock（帧捕获）─────────────────────────────
const mocks = vi.hoisted(() => ({
  createDispatcher: vi.fn(),
  sendA2AResponse: vi.fn(),
  sendStatusUpdate: vi.fn(),
  sendReasoningTextUpdate: vi.fn(),
  sendCommand: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("../src/runtime.js", () => ({
  getXYRuntime: () => ({
    channel: {
      reply: {
        createReplyDispatcherWithTyping: mocks.createDispatcher,
        resolveHumanDelayConfig: () => undefined,
      },
    },
  }),
}));

vi.mock("../src/config.js", () => ({
  resolveXYConfig: () => ({ terminalFrameDelayMs: 0 }),
}));

vi.mock("../src/legacy/formatter.js", () => ({
  sendA2AResponse: mocks.sendA2AResponse,
  sendStatusUpdate: mocks.sendStatusUpdate,
  sendReasoningTextUpdate: mocks.sendReasoningTextUpdate,
  sendCommand: mocks.sendCommand,
}));

vi.mock("../src/tools/session-manager.js", () => ({
  clearRunCrossTaskSentFiles: vi.fn(),
  getCurrentSessionContext: () => undefined,
}));

vi.mock("../src/utils/logger.js", () => ({
  logger: {
    withContext: () => ({ log: mocks.log, warn: mocks.warn, error: mocks.error }),
    log: mocks.log,
    warn: mocks.warn,
    error: mocks.error,
  },
}));

import { createLegacyReplyDispatcher } from "../src/legacy/reply-dispatcher.js";
import { LOCK_FAILURE_REPLY } from "../src/utils/lock-failure.js";
import { noteLockFailureLifecycleEvent } from "../src/conversation/lock-failure-tracker.js";
import {
  deleteSession,
  getOrCreateSession,
  listSessions,
  noteDispatcherTaskId,
  registerTask,
  bindSessionKey,
} from "../src/conversation/conversation-manager.js";
import {
  computeBodyDelta,
  computeFinalBodyDelta,
  computeReasoningDelta,
  releaseDeltaTextTracker,
} from "../src/utils/delta-text-tracker.js";

function mockDispatcherFactory() {
  mocks.createDispatcher.mockImplementation((options) => ({
    dispatcher: options,
    replyOptions: {},
    markDispatchIdle: vi.fn(),
  }));
}

function createDispatcher(sessionId: string, taskId: string, messageId: string, sessionKey?: string) {
  const created = createLegacyReplyDispatcher({
    cfg: {},
    runtime: { error: mocks.error },
    sessionId,
    taskId,
    messageId,
    accountId: "default",
    sessionKey,
  });
  noteDispatcherTaskId(sessionId, taskId);
  return created;
}

describe("delta-text-tracker registry", () => {
  const sessionId = "sess-delta-unit";

  afterEach(() => {
    releaseDeltaTextTracker(sessionId);
  });

  it("computes body deltas across model rounds (A+B+C 叠加)", () => {
    expect(computeBodyDelta(sessionId, "A")).toBe("A");
    expect(computeBodyDelta(sessionId, "AB")).toBe("B"); // 同轮延伸
    // 新一轮（fullText 不再延伸已下发内容）：基线复位，整段作为增量
    expect(computeBodyDelta(sessionId, "C")).toBe("C");
    expect(computeBodyDelta(sessionId, "CD")).toBe("D");
  });

  it("computes reasoning deltas from cumulative snapshots", () => {
    expect(computeReasoningDelta(sessionId, "思考")).toBe("思考");
    expect(computeReasoningDelta(sessionId, "思考内容")).toBe("内容");
    // 新思考块（快照不再延伸）：整段叠加
    expect(computeReasoningDelta(sessionId, "另一块")).toBe("另一块");
  });

  it("release resets both trackers", () => {
    computeBodyDelta(sessionId, "AB");
    computeReasoningDelta(sessionId, "思考");
    releaseDeltaTextTracker(sessionId);
    expect(computeBodyDelta(sessionId, "AB")).toBe("AB");
    expect(computeReasoningDelta(sessionId, "思考")).toBe("思考");
  });

  it("computeFinalBodyDelta: SDK 按块给快照时 canonical 已完整展示 → 空载（重复回归）", () => {
    // text/thinking/text 交错：两个正文块各自从 0 累计（复现生产重复问题）
    expect(computeBodyDelta(sessionId, "commonsand")).toBe("commonsand");
    expect(computeBodyDelta(sessionId, "box-v15")).toBe("box-v15"); // 不延伸 → 复位整段
    // canonical = 两块拼接 = 端侧已展示累计 → 终帧空载，不得二次下发
    expect(computeFinalBodyDelta(sessionId, "commonsandbox-v15")).toBe("");
  });

  it("computeFinalBodyDelta: 按块快照 + 流式缺尾 → 只发尾段", () => {
    computeBodyDelta(sessionId, "ab");
    computeBodyDelta(sessionId, "cd"); // 第二块不延伸 → 复位
    expect(computeFinalBodyDelta(sessionId, "abcde")).toBe("e");
  });

  it("computeFinalBodyDelta: 跨轮 patched-tail → 只发尾段", () => {
    computeBodyDelta(sessionId, "A");
    computeBodyDelta(sessionId, "AB");
    computeBodyDelta(sessionId, "C");
    computeBodyDelta(sessionId, "CD");
    expect(computeFinalBodyDelta(sessionId, "CD!")).toBe("!");
  });

  it("computeFinalBodyDelta: canonical 截断更短 → 空载不重复追加", () => {
    computeBodyDelta(sessionId, "ab");
    computeBodyDelta(sessionId, "abcdef");
    expect(computeFinalBodyDelta(sessionId, "abc")).toBe("");
  });

  it("computeFinalBodyDelta: canonical 与已展示无关 → 整段叠加兜底", () => {
    computeBodyDelta(sessionId, "A");
    computeBodyDelta(sessionId, "AB");
    expect(computeFinalBodyDelta(sessionId, "XY")).toBe("XY");
  });

  it("computeFinalBodyDelta: SDK 调用级累计快照 → 与原延伸语义一致", () => {
    // 第二块含第一块文本（调用级累计）：bodySent 持有完整累计快照，
    // canonical 相等 → 空载
    expect(computeBodyDelta(sessionId, "commonsand")).toBe("commonsand");
    expect(computeBodyDelta(sessionId, "commonsandbox-v15")).toBe("box-v15");
    expect(computeFinalBodyDelta(sessionId, "commonsandbox-v15")).toBe("");
  });

  it("computeFinalBodyDelta: 调用级累计 + 流式缺尾 → 尾段补齐", () => {
    computeBodyDelta(sessionId, "ab");
    computeBodyDelta(sessionId, "abcd");
    expect(computeFinalBodyDelta(sessionId, "abcde")).toBe("e");
  });

  it.each([
    {
      name: "按块快照 + canonical 块间换行",
      snapshots: ["好的", "，那我就用"],
      canonical: "好的\n，那我就用",
    },
    {
      name: "调用级累计快照 + canonical 块间换行",
      snapshots: ["好的", "好的，那我就用"],
      canonical: "好的\n，那我就用",
    },
    {
      name: "自然段落 + CRLF 块间换行",
      snapshots: ["第一段分析结束。", "第二段建议如下。"],
      canonical: "第一段分析结束。\r\n第二段建议如下。",
    },
  ])("computeFinalBodyDelta: $name → 空载不重复", ({ snapshots, canonical }) => {
    for (const snapshot of snapshots) computeBodyDelta(sessionId, snapshot);
    expect(computeFinalBodyDelta(sessionId, canonical)).toBe("");
  });

  it("computeFinalBodyDelta: 块间换行失配 + 流式缺尾 → 只补真实尾段", () => {
    computeBodyDelta(sessionId, "好的");
    computeBodyDelta(sessionId, "，那我就用");
    expect(computeFinalBodyDelta(sessionId, "好的\n，那我就用。")).toBe("。");
  });

  it("computeFinalBodyDelta: canonical 换行不同且更短 → 空载不重复", () => {
    computeBodyDelta(sessionId, "AB");
    computeBodyDelta(sessionId, "C");
    expect(computeFinalBodyDelta(sessionId, "A\nB")).toBe("");
  });
});

describe("legacy dispatcher delta-append streaming", () => {
  beforeEach(() => {
    mockDispatcherFactory();
    mocks.sendA2AResponse.mockResolvedValue(undefined);
    mocks.sendStatusUpdate.mockResolvedValue(undefined);
    mocks.sendReasoningTextUpdate.mockResolvedValue(undefined);
    mocks.sendCommand.mockResolvedValue(undefined);
  });

  afterEach(() => {
    for (const session of listSessions()) {
      deleteSession(session.sessionId);
    }
    vi.clearAllMocks();
  });

  function bodyFrames() {
    return mocks.sendA2AResponse.mock.calls.map(([params]) => params);
  }

  it("streams only deltas with append=true across model rounds; final frame carries the tail", async () => {
    const sessionId = "sess-legacy-delta";
    const taskId = "task-legacy-delta";
    registerTask(sessionId, taskId, "msg-legacy-delta");
    const turn = createDispatcher(sessionId, taskId, "msg-legacy-delta");

    // 思考流：SDK 全量快照 → 增量下发
    await turn.replyOptions.onReasoningStream({ text: "思考" });
    await turn.replyOptions.onReasoningStream({ text: "思考内容" });

    // 正文轮一：A → AB（同轮延伸）
    await turn.replyOptions.onPartialReply({ text: "A" });
    await turn.replyOptions.onPartialReply({ text: "AB" });
    // 正文轮二：C → CD（跨轮，fullText 不再延伸）
    await turn.replyOptions.onPartialReply({ text: "C" });
    await turn.replyOptions.onPartialReply({ text: "CD" });

    await turn.dispatcher.deliver({ text: "CD!" }, { kind: "final" });
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    // 思考帧：增量 + append 恒 true
    const reasoningFrames = mocks.sendReasoningTextUpdate.mock.calls.map(([params]) => params);
    expect(reasoningFrames.map((p) => p.text)).toEqual(["思考", "内容"]);
    expect(reasoningFrames.every((p) => p.append === true)).toBe(true);

    // 正文帧：全部 append=true，增量序列拼接 = A+B+C+D+!
    const frames = bodyFrames();
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((p) => p.append === true)).toBe(true);
    expect(frames.map((p) => p.text).join("")).toBe("ABCD!");
    // 仅最后一帧 final=true，携带尾段增量
    expect(frames.at(-1)).toMatchObject({ text: "!", append: true, final: true });
    expect(frames.slice(0, -1).every((p) => p.final === false)).toBe(true);
    // 增量帧不设 coalesceKey（合并丢帧会丢内容）
    expect(mocks.sendA2AResponse.mock.calls.length).toBe(frames.length);
  });

  it("deliver fallback sends the whole text as one delta, final frame is empty", async () => {
    const sessionId = "sess-legacy-deliver";
    const taskId = "task-legacy-deliver";
    registerTask(sessionId, taskId, "msg-legacy-deliver");
    const turn = createDispatcher(sessionId, taskId, "msg-legacy-deliver");

    await turn.dispatcher.deliver({ text: "完整回复" }, { kind: "final" });
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const frames = bodyFrames();
    expect(frames.every((p) => p.append === true)).toBe(true);
    expect(frames.map((p) => p.text).join("")).toBe("完整回复");
    expect(frames[0]).toMatchObject({ text: "完整回复", final: false });
    // 权威文本与已下发一致 → 终帧为空增量（仅标记流结束）
    expect(frames.at(-1)).toMatchObject({ text: "", append: true, final: true });
  });

  it("text/thinking/text 交错 + 按块正文快照：终帧空载，正文不重复（生产重复回归）", async () => {
    const sessionId = "sess-legacy-interleave";
    const taskId = "task-legacy-interleave";
    registerTask(sessionId, taskId, "msg-legacy-interleave");
    const turn = createDispatcher(sessionId, taskId, "msg-legacy-interleave");

    // 思考块1 → 正文块1 → 中间夹的 "." 思考块 → 正文块2（SDK 按块给快照，
    // 第二块从 0 重新累计，不含第一块文本）
    await turn.replyOptions.onReasoningStream({ text: "思考" });
    await turn.replyOptions.onPartialReply({ text: "commonsand" });
    await turn.replyOptions.onReasoningStream({ text: "." });
    await turn.replyOptions.onPartialReply({ text: "box-v15-8bd45-12050830-17fb150b" });

    // canonical = 两个正文块的拼接（= 端侧已展示累计）
    await turn.dispatcher.deliver(
      { text: "commonsandbox-v15-8bd45-12050830-17fb150b" },
      { kind: "final" },
    );
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const frames = bodyFrames();
    expect(frames.every((p) => p.append === true)).toBe(true);
    // 拼接恰好等于 canonical 一次 —— 修复前终帧会整段二次下发，拼接出两遍
    expect(frames.map((p) => p.text).join("")).toBe("commonsandbox-v15-8bd45-12050830-17fb150b");
    expect(frames.at(-1)).toMatchObject({ text: "", append: true, final: true });
  });

  it("text/thinking/text 交错 + 调用级累计快照：增量帧拼接一次、终帧空载", async () => {
    const sessionId = "sess-legacy-interleave-cumulative";
    const taskId = "task-legacy-interleave-cumulative";
    registerTask(sessionId, taskId, "msg-legacy-interleave-cumulative");
    const turn = createDispatcher(sessionId, taskId, "msg-legacy-interleave-cumulative");

    // 第二块为调用级累计快照（含第一块文本）——延伸判定发增量
    await turn.replyOptions.onReasoningStream({ text: "思考" });
    await turn.replyOptions.onPartialReply({ text: "commonsand" });
    await turn.replyOptions.onReasoningStream({ text: "." });
    await turn.replyOptions.onPartialReply({ text: "commonsandbox-v15-8bd45-12050830-17fb150b" });

    await turn.dispatcher.deliver(
      { text: "commonsandbox-v15-8bd45-12050830-17fb150b" },
      { kind: "final" },
    );
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const frames = bodyFrames();
    expect(frames.every((p) => p.append === true)).toBe(true);
    expect(frames.map((p) => p.text).join("")).toBe("commonsandbox-v15-8bd45-12050830-17fb150b");
    expect(frames.at(-1)).toMatchObject({ text: "", append: true, final: true });
  });

  it("text/thinking/text + canonical 块间换行：终帧空载，不整段重复", async () => {
    const sessionId = "sess-legacy-interleave-newline";
    const taskId = "task-legacy-interleave-newline";
    const messageId = "msg-legacy-interleave-newline";
    registerTask(sessionId, taskId, messageId);
    const turn = createDispatcher(sessionId, taskId, messageId);

    await turn.replyOptions.onReasoningStream({ text: "思考" });
    await turn.replyOptions.onPartialReply({ text: "好的" });
    await turn.replyOptions.onReasoningStream({ text: "回复。" });
    await turn.replyOptions.onPartialReply({ text: "，那我就用" });

    await turn.dispatcher.deliver({ text: "好的\n，那我就用" }, { kind: "final" });
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const frames = bodyFrames();
    expect(frames.every((p) => p.append === true)).toBe(true);
    expect(frames.map((p) => p.text).join("")).toBe("好的，那我就用");
    expect(frames.at(-1)).toMatchObject({ text: "", append: true, final: true });
  });

  it("wraps lock errors while retaining legacy delta-append semantics", async () => {
    const sessionId = "sess-legacy-lock-deliver";
    const taskId = "task-legacy-lock-deliver";
    registerTask(sessionId, taskId, "msg-legacy-lock-deliver");
    const turn = createDispatcher(sessionId, taskId, "msg-legacy-lock-deliver");

    await turn.dispatcher.deliver({
      text: "SessionWriteLockTimeoutError: session file locked (timeout 60000ms)",
      isError: true,
    }, { kind: "final" });
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const frames = bodyFrames();
    expect(frames.every((params) => params.append === true)).toBe(true);
    expect(frames.map((params) => params.text).join("")).toBe(LOCK_FAILURE_REPLY);
    expect(frames.at(-1)).toMatchObject({ text: "", append: true, final: true });
  });

  it("wraps onError lock failures without changing legacy A2A status updates", async () => {
    const sessionId = "sess-legacy-lock-on-error";
    const taskId = "task-legacy-lock-on-error";
    registerTask(sessionId, taskId, "msg-legacy-lock-on-error");
    const turn = createDispatcher(sessionId, taskId, "msg-legacy-lock-on-error");

    await turn.dispatcher.onError(new Error("LockTimeoutError: lock acquisition timed out"), { kind: "run" });
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const failureFinal = bodyFrames().find((params) => params.errorCode === 99921111);
    expect(failureFinal).toMatchObject({
      text: LOCK_FAILURE_REPLY,
      append: true,
      final: true,
      errorMessage: "任务执行异常，请重试",
    });
    expect(mocks.sendStatusUpdate.mock.calls.map(([params]) => ({
      text: params.text,
      state: params.state,
    }))).toEqual([
      { text: "处理失败，请稍后重试", state: "failed" },
      { text: "任务处理中断了~", state: "failed" },
    ]);
  });

  it("sends the lock reply after lifecycle error without onError in legacy mode", async () => {
    const sessionId = "sess-legacy-lock-lifecycle";
    const taskId = "task-legacy-lock-lifecycle";
    const messageId = "msg-legacy-lock-lifecycle";
    const sessionKey = "agent:main:direct:sess-legacy-lock-lifecycle";
    bindSessionKey(sessionKey, sessionId, taskId, messageId);
    registerTask(sessionId, taskId, messageId);
    const turn = createDispatcher(sessionId, taskId, messageId, sessionKey);

    expect(noteLockFailureLifecycleEvent({
      runId: "run-legacy-lock",
      sessionKey,
      stream: "lifecycle",
      data: {
        phase: "error",
        error: "session file locked (timeout 60000ms): pid=877 alive=true ageMs=75441 /tmp/session.jsonl.lock",
      },
    })).toBe(true);
    await turn.dispatcher.deliver({
      text: "⚠️ Something went wrong while processing your request. Please try again, or use /new to start a fresh session.",
    }, { kind: "final" });
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const frames = bodyFrames();
    expect(frames.every((params) => params.append === true)).toBe(true);
    expect(frames.map((params) => params.text).join("")).toBe(LOCK_FAILURE_REPLY);
    expect(frames.at(-1)).toMatchObject({
      sessionId,
      taskId,
      messageId,
      text: "",
      append: true,
      final: true,
    });
    // 保留低版本原有完成状态，不把正常 deliver 路径改成 failed。
    expect(mocks.sendStatusUpdate.mock.calls.map(([params]) => ({
      text: params.text,
      state: params.state,
    }))).toEqual([
      { text: "任务处理已完成~", state: "completed" },
    ]);
  });

  it("text/thinking/text 交错 + 按块正文快照：终帧空载，正文不重复（生产重复回归）", async () => {
    const sessionId = "sess-legacy-interleave";
    const taskId = "task-legacy-interleave";
    registerTask(sessionId, taskId, "msg-legacy-interleave");
    const turn = createDispatcher(sessionId, taskId, "msg-legacy-interleave");

    // 思考块1 → 正文块1 → 中间夹的 "." 思考块 → 正文块2（SDK 按块给快照，
    // 第二块从 0 重新累计，不含第一块文本）
    await turn.replyOptions.onReasoningStream({ text: "思考" });
    await turn.replyOptions.onPartialReply({ text: "commonsand" });
    await turn.replyOptions.onReasoningStream({ text: "." });
    await turn.replyOptions.onPartialReply({ text: "box-v15-8bd45-12050830-17fb150b" });

    // canonical = 两个正文块的拼接（= 端侧已展示累计）
    await turn.dispatcher.deliver(
      { text: "commonsandbox-v15-8bd45-12050830-17fb150b" },
      { kind: "final" },
    );
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const frames = bodyFrames();
    expect(frames.every((p) => p.append === true)).toBe(true);
    // 拼接恰好等于 canonical 一次 —— 修复前终帧会整段二次下发，拼接出两遍
    expect(frames.map((p) => p.text).join("")).toBe("commonsandbox-v15-8bd45-12050830-17fb150b");
    expect(frames.at(-1)).toMatchObject({ text: "", append: true, final: true });
  });

  it("text/thinking/text 交错 + 调用级累计快照：增量帧拼接一次、终帧空载", async () => {
    const sessionId = "sess-legacy-interleave-cumulative";
    const taskId = "task-legacy-interleave-cumulative";
    registerTask(sessionId, taskId, "msg-legacy-interleave-cumulative");
    const turn = createDispatcher(sessionId, taskId, "msg-legacy-interleave-cumulative");

    // 第二块为调用级累计快照（含第一块文本）——延伸判定发增量
    await turn.replyOptions.onReasoningStream({ text: "思考" });
    await turn.replyOptions.onPartialReply({ text: "commonsand" });
    await turn.replyOptions.onReasoningStream({ text: "." });
    await turn.replyOptions.onPartialReply({ text: "commonsandbox-v15-8bd45-12050830-17fb150b" });

    await turn.dispatcher.deliver(
      { text: "commonsandbox-v15-8bd45-12050830-17fb150b" },
      { kind: "final" },
    );
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const frames = bodyFrames();
    expect(frames.every((p) => p.append === true)).toBe(true);
    expect(frames.map((p) => p.text).join("")).toBe("commonsandbox-v15-8bd45-12050830-17fb150b");
    expect(frames.at(-1)).toMatchObject({ text: "", append: true, final: true });
  });
});
