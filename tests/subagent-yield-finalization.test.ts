import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sendA2AResponse: vi.fn(),
  sendStatusUpdate: vi.fn(),
  sendReasoningTextUpdate: vi.fn(),
  sendDisplayTaskCardData: vi.fn(),
  sendExecuteStatusCard: vi.fn(),
  sendReference: vi.fn(),
  sendFileArtifacts: vi.fn(),
}));

vi.mock("../src/formatter.js", () => ({
  sendA2AResponse: mocks.sendA2AResponse,
  sendStatusUpdate: mocks.sendStatusUpdate,
  sendReasoningTextUpdate: mocks.sendReasoningTextUpdate,
  sendDisplayTaskCardData: mocks.sendDisplayTaskCardData,
  sendExecuteStatusCard: mocks.sendExecuteStatusCard,
  sendReference: mocks.sendReference,
  sendFileArtifacts: mocks.sendFileArtifacts,
}));

vi.mock("../src/utils/logger.js", () => ({
  logger: {
    withContext: () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import {
  bindSessionKey,
  cacheXYConfig,
  clearWaitState,
  deleteSession,
  getSession,
  listSessions,
  markParentSettled,
  markSubagentEnded,
  markSubagentSpawned,
  markTurnCanceled,
  markTurnInflight,
  clearTurnInflight,
  noteSubagentParentLifecycle,
  noteSubagentYieldToolResult,
  registerTask,
  tryDeferYieldFinalization,
} from "../src/conversation/conversation-manager.js";
import type { SubagentWaitState } from "../src/conversation/conversation-session.js";
import { markAppVersion } from "../src/utils/app-version.js";

const SESSION_KEY = "agent:main:direct:yield-test";
const REASON = "all-subagents-ended-after-parent-settled";

function lifecycle(runId: string, phase: string, yielded = false) {
  noteSubagentParentLifecycle({
    sessionKey: SESSION_KEY,
    runId,
    phase,
    yielded,
  });
}

function finalCalls() {
  return mocks.sendA2AResponse.mock.calls.filter(([params]) => params.final === true);
}

function createYieldedWait(options?: { childCount?: number; legacy?: boolean }) {
  const childCount = options?.childCount ?? 3;
  const sessionId = `sess-yield-${Math.random().toString(36).slice(2)}`;
  const taskId = `task-yield-${Math.random().toString(36).slice(2)}`;
  const messageId = `msg-yield-${Math.random().toString(36).slice(2)}`;
  registerTask(sessionId, taskId, messageId);
  markTurnInflight(sessionId, taskId);
  bindSessionKey(SESSION_KEY, sessionId, taskId, messageId);
  markAppVersion(taskId, options?.legacy ? "11.7.7.347" : "11.7.10.212", "phone");
  for (let index = 0; index < childCount; index += 1) {
    markSubagentSpawned(SESSION_KEY);
  }
  lifecycle("run-yield-0", "end", true);
  markParentSettled(sessionId, taskId);
  clearTurnInflight(sessionId, taskId);
  cacheXYConfig({ terminalFrameDelayMs: 0 });
  return { sessionId, taskId, messageId, childCount };
}

function endChildren(sessionId: string, taskId: string, count: number) {
  let transition: ReturnType<typeof markSubagentEnded> = null;
  for (let index = 0; index < count; index += 1) {
    transition = markSubagentEnded(SESSION_KEY);
  }
  expect(transition?.state.sessionId).toBe(sessionId);
  expect(transition?.state.taskId).toBe(taskId);
  return transition;
}

function deferredState(sessionId: string): SubagentWaitState {
  const state = getSession(sessionId)?.subagentWaits[0];
  expect(state).toBeDefined();
  return state as SubagentWaitState;
}

describe("sessions_yield parent continuation finalization", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.sendA2AResponse.mockResolvedValue(undefined);
    mocks.sendStatusUpdate.mockResolvedValue(undefined);
    mocks.sendReasoningTextUpdate.mockResolvedValue(undefined);
    mocks.sendDisplayTaskCardData.mockResolvedValue(undefined);
    mocks.sendExecuteStatusCard.mockResolvedValue(undefined);
    mocks.sendReference.mockResolvedValue(undefined);
    mocks.sendFileArtifacts.mockResolvedValue(undefined);
  });

  afterEach(() => {
    for (const session of listSessions()) deleteSession(session.sessionId);
    cacheXYConfig(null);
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("records yield from the successful tool envelope when lifecycle metadata is absent", () => {
    const { sessionId } = createYieldedWait();
    const state = deferredState(sessionId);
    state.parentYieldRunId = undefined;

    expect(noteSubagentYieldToolResult({
      sessionKey: SESSION_KEY,
      runId: "run-yield-tool-error",
      result: { details: { status: "error" } },
    })).toBe(false);
    expect(state.parentYieldRunId).toBeUndefined();

    expect(noteSubagentYieldToolResult({
      sessionKey: SESSION_KEY,
      runId: "run-yield-tool",
      result: { content: [{ type: "text", text: JSON.stringify({ status: "yielded", message: "wait" }) }] },
    })).toBe(true);
    expect(state.parentYieldRunId).toBe("run-yield-tool");
  });

  it("waits through a long report continuation, then reuses the original final delivery", async () => {
    const { sessionId, taskId, childCount } = createYieldedWait();
    const transition = endChildren(sessionId, taskId, childCount);
    expect(tryDeferYieldFinalization(transition!.state, REASON)).toBe(true);

    lifecycle("run-continuation-1", "start");
    await vi.advanceTimersByTimeAsync(22_000);
    expect(finalCalls()).toHaveLength(0);
    expect(getSession(sessionId)?.state).toBe("waiting-subagent");

    lifecycle("run-continuation-1", "end");
    await vi.advanceTimersByTimeAsync(2_999);
    expect(finalCalls()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);

    expect(finalCalls()).toHaveLength(1);
    expect(finalCalls()[0][0]).toMatchObject({
      sessionId,
      taskId,
      text: "子任务已完成",
      final: true,
      lastChunk: true,
    });
    expect(getSession(sessionId)?.state).toBe("completed");
  });

  it("does not alter non-yield subagent finalization", () => {
    const { sessionId, taskId, childCount } = createYieldedWait();
    const state = deferredState(sessionId);
    state.parentYieldRunId = undefined;
    const transition = endChildren(sessionId, taskId, childCount);

    expect(tryDeferYieldFinalization(transition!.state, REASON)).toBe(false);
    expect(state.yieldFinalWait).toBeUndefined();
  });

  it("ignores earlier continuations and waits for the continuation active when the last child ends", async () => {
    const { sessionId, taskId } = createYieldedWait();
    const first = markSubagentEnded(SESSION_KEY);
    expect(first?.shouldFinalize).toBe(false);
    lifecycle("run-continuation-1", "start");
    lifecycle("run-continuation-1", "end");

    const second = markSubagentEnded(SESSION_KEY);
    expect(second?.shouldFinalize).toBe(false);
    lifecycle("run-continuation-2", "start");
    const third = markSubagentEnded(SESSION_KEY);
    expect(tryDeferYieldFinalization(third!.state, REASON)).toBe(true);

    lifecycle("run-continuation-2", "end");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(finalCalls()).toHaveLength(1);
  });

  it("does not finalize when the parent yields again", async () => {
    const { sessionId, taskId, childCount } = createYieldedWait();
    const transition = endChildren(sessionId, taskId, childCount);
    expect(tryDeferYieldFinalization(transition!.state, REASON)).toBe(true);

    lifecycle("run-continuation-1", "start");
    lifecycle("run-continuation-1", "end", true);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(finalCalls()).toHaveLength(0);

    lifecycle("run-continuation-2", "start");
    lifecycle("run-continuation-2", "end");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(finalCalls()).toHaveLength(1);
  });

  it("falls back to the legacy delivery only when no continuation starts", async () => {
    const { sessionId, taskId, childCount } = createYieldedWait();
    const transition = endChildren(sessionId, taskId, childCount);
    expect(tryDeferYieldFinalization(transition!.state, REASON)).toBe(true);

    await vi.advanceTimersByTimeAsync(119_999);
    expect(finalCalls()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(finalCalls()).toHaveLength(1);
  });

  it("allows a continuation retry after lifecycle error", async () => {
    const { sessionId, taskId, childCount } = createYieldedWait();
    const transition = endChildren(sessionId, taskId, childCount);
    expect(tryDeferYieldFinalization(transition!.state, REASON)).toBe(true);

    lifecycle("run-continuation-1", "start");
    lifecycle("run-continuation-1", "error");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(finalCalls()).toHaveLength(0);

    lifecycle("run-continuation-2", "start");
    lifecycle("run-continuation-2", "end");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(finalCalls()).toHaveLength(1);
  });

  it("suppresses a scheduled old-turn final after cancellation", async () => {
    const { sessionId, taskId, childCount } = createYieldedWait();
    const transition = endChildren(sessionId, taskId, childCount);
    expect(tryDeferYieldFinalization(transition!.state, REASON)).toBe(true);
    lifecycle("run-continuation-1", "start");
    lifecycle("run-continuation-1", "end");

    markTurnCanceled(sessionId, taskId);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(finalCalls()).toHaveLength(0);
  });

  it("clears pending timers with the wait state", async () => {
    const { sessionId, taskId, childCount } = createYieldedWait();
    const transition = endChildren(sessionId, taskId, childCount);
    expect(tryDeferYieldFinalization(transition!.state, REASON)).toBe(true);
    lifecycle("run-continuation-1", "start");
    lifecycle("run-continuation-1", "end");

    clearWaitState(sessionId, "test-clear", taskId);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(finalCalls()).toHaveLength(0);
  });

  it("keeps superseded and low-version paths on their existing behavior", () => {
    const superseded = createYieldedWait();
    const transition = endChildren(superseded.sessionId, superseded.taskId, superseded.childCount);
    markTurnInflight(superseded.sessionId, "task-new-owner");
    expect(tryDeferYieldFinalization(transition!.state, REASON)).toBe(false);

    clearWaitState(superseded.sessionId, "test-cleanup", superseded.taskId);
    const legacy = createYieldedWait({ legacy: true });
    const legacyTransition = endChildren(legacy.sessionId, legacy.taskId, legacy.childCount);
    expect(tryDeferYieldFinalization(legacyTransition!.state, REASON)).toBe(false);
  });

  it("cancels a pending old-turn timer when a new dispatcher takes ownership", async () => {
    const { sessionId, taskId, childCount } = createYieldedWait();
    const transition = endChildren(sessionId, taskId, childCount);
    expect(tryDeferYieldFinalization(transition!.state, REASON)).toBe(true);
    lifecycle("run-continuation-1", "start");
    lifecycle("run-continuation-1", "end");

    markTurnInflight(sessionId, "task-new-owner");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(finalCalls()).toHaveLength(0);
  });

  it("re-arms completion tracking when another child is spawned during the wait", async () => {
    const { sessionId, taskId, childCount } = createYieldedWait();
    const transition = endChildren(sessionId, taskId, childCount);
    expect(tryDeferYieldFinalization(transition!.state, REASON)).toBe(true);
    lifecycle("run-continuation-1", "start");

    markSubagentSpawned(SESSION_KEY);
    lifecycle("run-continuation-1", "end");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(finalCalls()).toHaveLength(0);

    const next = markSubagentEnded(SESSION_KEY);
    expect(next?.shouldFinalize).toBe(true);
    expect(tryDeferYieldFinalization(next!.state, REASON)).toBe(true);
    lifecycle("run-continuation-2", "start");
    lifecycle("run-continuation-2", "end");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(finalCalls()).toHaveLength(1);
  });

  it("deduplicates repeated continuation end events", async () => {
    const { sessionId, taskId, childCount } = createYieldedWait();
    const transition = endChildren(sessionId, taskId, childCount);
    expect(tryDeferYieldFinalization(transition!.state, REASON)).toBe(true);
    lifecycle("run-continuation-1", "start");
    lifecycle("run-continuation-1", "end");
    lifecycle("run-continuation-1", "end");

    await vi.advanceTimersByTimeAsync(3_000);
    expect(finalCalls()).toHaveLength(1);
  });
});
