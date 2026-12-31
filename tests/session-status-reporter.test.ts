import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readReportEnvConfig: vi.fn(),
  postJson: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("../src/utils/report-env.js", () => ({
  readReportEnvConfig: mocks.readReportEnvConfig,
  postJson: mocks.postJson,
  REPORT_ENV_FILE_PATH: "/tmp/.xiaoyienv",
}));

vi.mock("../src/utils/logger.js", () => ({
  logger: { log: mocks.log, warn: mocks.warn, error: mocks.error, withContext: () => ({ log: mocks.log, error: mocks.error }) },
}));

import {
  reportSessionStatus,
  reportSessionStart,
  reportSessionTerminal,
  wasSessionStartReported,
  deriveQueryIds,
  isTimeoutLikeError,
} from "../src/utils/session-status-reporter.js";

const ENV = { sourceUrl: "https://svc.example:8443", uid: "uid-1", apiKey: "key-1" };

beforeEach(() => {
  mocks.readReportEnvConfig.mockReset().mockReturnValue(ENV);
  mocks.postJson.mockReset().mockResolvedValue({ status: 200, body: "ok" });
  mocks.log.mockClear();
  mocks.warn.mockClear();
  mocks.error.mockClear();
});

function lastRequest() {
  const call = mocks.postJson.mock.calls.at(-1);
  if (!call) return undefined;
  const [url, headers, body] = call as [string, Record<string, string>, string];
  return { url, headers, body: JSON.parse(body) };
}

let seq = 0;
function uniqueIds(prefix: string) {
  seq += 1;
  return { sessionId: `s-${prefix}-${seq}`, taskId: `t-${prefix}-${seq}&inter-${seq}` };
}

describe("reportSessionStatus", () => {
  it("skips without throwing when env is missing, and does not dedup", () => {
    mocks.readReportEnvConfig.mockReturnValue(null);
    const ids = uniqueIds("noenv");
    const r = { sessionType: "QUERY" as const, sessionId: ids.sessionId, turnId: ids.taskId, status: "start" as const };
    expect(() => reportSessionStatus(r)).not.toThrow();
    expect(mocks.postJson).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalled();
    // env 恢复后同 key 可再报（缺失时不记去重表）
    mocks.readReportEnvConfig.mockReturnValue(ENV);
    reportSessionStatus(r);
    expect(mocks.postJson).toHaveBeenCalledTimes(1);
  });

  it("sends full headers and body for a QUERY start", () => {
    const ids = uniqueIds("hdr");
    reportSessionStart({
      sessionType: "QUERY",
      sessionId: ids.sessionId,
      turnId: ids.taskId,
    });
    const req = lastRequest();
    expect(req?.url).toBe("https://svc.example:8443/fulfillment/v1/claw/sandbox/task/manage");
    expect(req?.headers["content-type"]).toBe("application/json");
    expect(req?.headers["x-hag-trace-id"]).toBe(ids.taskId);
    expect(req?.headers["x-uid"]).toBe("uid-1");
    expect(req?.headers["x-api-key"]).toBe("key-1");
    expect(req?.headers["x-request-from"]).toBe("openclaw");
    expect(req?.headers["X-businessid"]).toBe("voiceassistant");
    expect(req?.headers["x-session-id"]).toBe(ids.sessionId);
    expect(req?.headers["x-interaction-id"]).toBe(`inter-${seq}`);
    expect(req?.headers["content-length"]).toBe(String(Buffer.byteLength(JSON.stringify(req?.body))));
    expect(req?.body).toMatchObject({
      sessionId: ids.sessionId,
      sessionStatus: "start",
      sessionType: "QUERY",
    });
    expect(typeof req?.body.sandboxId).toBe("string");
  });

  it("dedups repeated start for the same turn", () => {
    const ids = uniqueIds("dup");
    const r = { sessionType: "QUERY" as const, sessionId: ids.sessionId, turnId: ids.taskId };
    reportSessionStart(r);
    reportSessionStart(r);
    expect(mocks.postJson).toHaveBeenCalledTimes(1);
    expect(wasSessionStartReported("QUERY", ids.sessionId, ids.taskId)).toBe(true);
  });

  it("terminal bucket is first-wins across error/timeout/final", () => {
    const ids = uniqueIds("term");
    reportSessionTerminal({ sessionType: "QUERY", sessionId: ids.sessionId, turnId: ids.taskId, status: "final" });
    reportSessionTerminal({ sessionType: "QUERY", sessionId: ids.sessionId, turnId: ids.taskId, status: "error" });
    reportSessionTerminal({ sessionType: "QUERY", sessionId: ids.sessionId, turnId: ids.taskId, status: "timeout" });
    expect(mocks.postJson).toHaveBeenCalledTimes(1);
    expect(lastRequest()?.body.sessionStatus).toBe("final");
  });

  it("error first also wins the terminal bucket", () => {
    const ids = uniqueIds("term2");
    reportSessionTerminal({ sessionType: "QUERY", sessionId: ids.sessionId, turnId: ids.taskId, status: "error" });
    reportSessionTerminal({ sessionType: "QUERY", sessionId: ids.sessionId, turnId: ids.taskId, status: "final" });
    expect(mocks.postJson).toHaveBeenCalledTimes(1);
    expect(lastRequest()?.body.sessionStatus).toBe("error");
  });

  it("reports separately per turnId within one sessionId (steer N/N+1)", () => {
    const sessionId = `s-steer-${seq}`;
    reportSessionStart({ sessionType: "QUERY", sessionId, turnId: "t-n&i1" });
    reportSessionStart({ sessionType: "QUERY", sessionId, turnId: "t-n1&i2" });
    reportSessionTerminal({ sessionType: "QUERY", sessionId, turnId: "t-n&i1", status: "final" });
    reportSessionTerminal({ sessionType: "QUERY", sessionId, turnId: "t-n1&i2", status: "final" });
    expect(mocks.postJson).toHaveBeenCalledTimes(4);
  });

  it("uses explicit interactionId when provided, and SCHEDULED defaults to turnId", () => {
    const ids = uniqueIds("iid");
    reportSessionStart({ sessionType: "QUERY", sessionId: ids.sessionId, turnId: ids.taskId, interactionId: "explicit" });
    expect(lastRequest()?.headers["x-interaction-id"]).toBe("explicit");

    const cronId = `cron_job1_${seq}`;
    reportSessionStart({ sessionType: "SCHEDULED", sessionId: cronId, turnId: cronId });
    const req = lastRequest();
    expect(req?.headers["x-interaction-id"]).toBe(cronId);
    expect(req?.body.sessionType).toBe("SCHEDULED");
    expect(req?.body.sessionId).toBe(cronId);
  });

  it("QUERY taskId without '&' yields empty interaction-id", () => {
    const ids = uniqueIds("plain");
    reportSessionStart({ sessionType: "QUERY", sessionId: ids.sessionId, turnId: "task-no-amp" });
    expect(lastRequest()?.headers["x-interaction-id"]).toBe("");
  });

  it("does not throw when postJson rejects; logs the error", async () => {
    mocks.postJson.mockRejectedValue(new Error("ECONNREFUSED"));
    const ids = uniqueIds("rej");
    expect(() => reportSessionStart({ sessionType: "QUERY", sessionId: ids.sessionId, turnId: ids.taskId })).not.toThrow();
    await vi.waitFor(() => expect(mocks.error).toHaveBeenCalled());
  });
});

describe("deriveQueryIds", () => {
  it("derives trace-id and interaction-id from taskId", () => {
    expect(deriveQueryIds("sess", "sess&inter&task")).toEqual({ traceId: "sess&inter&task", interactionId: "inter" });
  });
  it("falls back to sessionId and empty interaction-id without taskId", () => {
    const r = deriveQueryIds("sess-only");
    expect(r.traceId).toBe("sess-only");
    expect(r.interactionId).toBe("");
  });
});

describe("isTimeoutLikeError", () => {
  it("matches SessionWriteLockTimeoutError text", () => {
    expect(isTimeoutLikeError(new Error("SessionWriteLockTimeoutError: session file locked (timeout 60000ms)"))).toBe(true);
  });
  it("matches undici timeout codes and generic timeout text", () => {
    expect(isTimeoutLikeError("UND_ERR_HEADERS_TIMEOUT")).toBe(true);
    expect(isTimeoutLikeError(new Error("timeout after 10000ms"))).toBe(true);
    expect(isTimeoutLikeError("connect ETIMEDOUT 10.0.0.1:443")).toBe(true);
  });
  it("rejects non-timeout errors and nullish input", () => {
    expect(isTimeoutLikeError(new Error("model overloaded"))).toBe(false);
    expect(isTimeoutLikeError(undefined)).toBe(false);
    expect(isTimeoutLikeError(null)).toBe(false);
  });
});

describe("cancel status", () => {
  it("reports cancel as a terminal with correct body fields", () => {
    const ids = uniqueIds("cancel");
    reportSessionStart({ sessionType: "QUERY", sessionId: ids.sessionId, turnId: ids.taskId });
    reportSessionTerminal({ sessionType: "QUERY", sessionId: ids.sessionId, turnId: ids.taskId, status: "cancel" });
    expect(mocks.postJson).toHaveBeenCalledTimes(2);
    expect(lastRequest()?.body).toMatchObject({
      sessionId: ids.sessionId,
      sessionStatus: "cancel",
      sessionType: "QUERY",
    });
  });

  it("cancel wins the terminal bucket against a later final", () => {
    const ids = uniqueIds("cancelwin");
    reportSessionTerminal({ sessionType: "QUERY", sessionId: ids.sessionId, turnId: ids.taskId, status: "cancel" });
    reportSessionTerminal({ sessionType: "QUERY", sessionId: ids.sessionId, turnId: ids.taskId, status: "final" });
    expect(mocks.postJson).toHaveBeenCalledTimes(1);
    expect(lastRequest()?.body.sessionStatus).toBe("cancel");
  });

  it("an already-final turn does not get re-reported as cancel", () => {
    const ids = uniqueIds("cancelfirst");
    reportSessionTerminal({ sessionType: "QUERY", sessionId: ids.sessionId, turnId: ids.taskId, status: "final" });
    reportSessionTerminal({ sessionType: "QUERY", sessionId: ids.sessionId, turnId: ids.taskId, status: "cancel" });
    expect(mocks.postJson).toHaveBeenCalledTimes(1);
    expect(lastRequest()?.body.sessionStatus).toBe("final");
  });
});

describe("[SESSION-REPORT] log", () => {
  it("prints sessionId/sessionStatus/sessionType for SCHEDULED report", () => {
    const cronId = `cron_job-log_${seq}`;
    reportSessionStart({ sessionType: "SCHEDULED", sessionId: cronId, turnId: cronId });
    const line = mocks.log.mock.calls
      .map((args) => args[0])
      .find((msg) => typeof msg === "string" && msg.startsWith("[SESSION-REPORT] "));
    expect(line).toBe(
      `[SESSION-REPORT] sessionId=${cronId}, sessionStatus=start, sessionType=SCHEDULED`,
    );
  });
});
