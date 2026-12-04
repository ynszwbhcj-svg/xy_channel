import { describe, expect, it } from "vitest";
import { isLockFailure, LOCK_FAILURE_REPLY } from "../src/utils/lock-failure.js";

describe("isLockFailure", () => {
  it.each([
    "SessionWriteLockTimeoutError: session file locked (timeout 60000ms): pid=885 alive=true /tmp/session.jsonl.lock",
    "session file locked (timeout 60156ms): pid=479 alive=true /tmp/session.jsonl.lock",
    "OPENCLAW_SESSION_WRITE_LOCK_TIMEOUT",
    "SessionWriteLockStaleError: session file lock stale (dead-pid): pid=877 /tmp/session.jsonl.lock",
    "OPENCLAW_SESSION_WRITE_LOCK_STALE",
    "file_lock_timeout",
    "file_lock_stale",
    "LockTimeoutError: lock acquisition timed out",
    "FileLockError: failed to acquire lock",
    "ELOCKED: resource temporarily unavailable",
    "SQLITE_BUSY: database is locked",
    "SQLITE_LOCKED: database table is locked",
    "Unable to acquire the lock after 60s",
  ])("recognizes lock failure: %s", (text) => {
    expect(isLockFailure(text)).toBe(true);
  });

  it("recognizes structured and nested errors", () => {
    expect(isLockFailure({
      code: "OPENCLAW_SESSION_WRITE_LOCK_TIMEOUT",
      message: "session write failed",
    })).toBe(true);
    expect(isLockFailure({
      name: "Error",
      message: "agent run failed",
      cause: { name: "SessionWriteLockTimeoutError" },
    })).toBe(true);
    expect(isLockFailure({
      error: { errorMessage: "database table is locked" },
    })).toBe(true);
  });

  it("does not throw on a cyclic cause chain", () => {
    const error: { message: string; cause?: unknown } = { message: "run failed" };
    error.cause = error;
    expect(isLockFailure(error)).toBe(false);
  });

  it.each([
    "Context overflow: prompt too large for the model",
    "TimeoutError: request timed out",
    "Request was aborted.",
    "rate limit exceeded, retry after 30s",
    "Auto-compaction failed: unexpected token",
    "",
    null,
    undefined,
  ])("ignores unrelated failure: %s", (input) => {
    expect(isLockFailure(input)).toBe(false);
  });
});

describe("LOCK_FAILURE_REPLY", () => {
  it("contains retry guidance and the environment restart link", () => {
    expect(LOCK_FAILURE_REPLY).toContain("系统繁忙，请稍后重试");
    expect(LOCK_FAILURE_REPLY).toContain(
      "[重启云电脑](superlink://vassistant?startmode=rebootClawEnv)",
    );
    expect(LOCK_FAILURE_REPLY).toBe(
      "系统繁忙，请稍后重试。如多次重试仍失败，可尝试" +
      "[重启云电脑](superlink://vassistant?startmode=rebootClawEnv)。",
    );
  });
});
