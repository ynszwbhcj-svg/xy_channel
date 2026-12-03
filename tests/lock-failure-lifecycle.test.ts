import { afterEach, describe, expect, it } from "vitest";
import {
  bindSessionKey,
  deleteSession,
  unbindSessionKey,
} from "../src/conversation/conversation-manager.js";
import {
  clearPendingLockFailure,
  consumePendingLockFailure,
  noteLockFailureLifecycleEvent,
} from "../src/conversation/lock-failure-tracker.js";

const sessionId = "sess-lock-event";
const sessionKey = "agent:main:direct:sess-lock-event";
const REAL_LOCK_MESSAGE =
  "session file locked (timeout 60000ms): pid=877 alive=true ageMs=75441 " +
  "/home/sandbox/.openclaw/agents/main/sessions/ae33af88-07d6-41f5-833a-b493521b4f2b.jsonl.lock";

function bind() {
  bindSessionKey(sessionKey, sessionId, "task-lock-event", "msg-lock-event");
}

afterEach(() => {
  clearPendingLockFailure(sessionKey);
  unbindSessionKey(sessionKey);
  deleteSession(sessionId);
});

describe("lock failure lifecycle bridge", () => {
  it("captures the real lock error for an active A2A binding and consumes it once", () => {
    bind();
    expect(noteLockFailureLifecycleEvent({
      runId: "run-lock",
      sessionKey,
      stream: "lifecycle",
      data: { phase: "error", error: REAL_LOCK_MESSAGE },
    })).toBe(true);

    expect(consumePendingLockFailure(sessionKey)).toBe(true);
    expect(consumePendingLockFailure(sessionKey)).toBe(false);
  });

  it("ignores errors without an active A2A binding", () => {
    expect(noteLockFailureLifecycleEvent({
      sessionKey,
      stream: "lifecycle",
      data: { phase: "error", error: REAL_LOCK_MESSAGE },
    })).toBe(false);
    expect(consumePendingLockFailure(sessionKey)).toBe(false);
  });

  it("ignores unrelated errors and non-error lifecycle events", () => {
    bind();
    expect(noteLockFailureLifecycleEvent({
      sessionKey,
      stream: "lifecycle",
      data: { phase: "error", error: "TimeoutError: request timed out" },
    })).toBe(false);
    expect(noteLockFailureLifecycleEvent({
      sessionKey,
      stream: "lifecycle",
      data: { phase: "end", error: REAL_LOCK_MESSAGE },
    })).toBe(false);
    expect(noteLockFailureLifecycleEvent({
      sessionKey,
      stream: "assistant",
      data: { phase: "error", error: REAL_LOCK_MESSAGE },
    })).toBe(false);
    expect(consumePendingLockFailure(sessionKey)).toBe(false);
  });
});
