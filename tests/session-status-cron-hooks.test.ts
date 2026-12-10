import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  reportSessionStart: vi.fn(),
  reportSessionTerminal: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  pushBroadcast: vi.fn(),
  savePushData: vi.fn(),
}));

vi.mock("../src/utils/session-status-reporter.js", () => ({
  reportSessionStart: mocks.reportSessionStart,
  reportSessionTerminal: mocks.reportSessionTerminal,
}));

vi.mock("../src/utils/logger.js", () => ({
  logger: { log: mocks.log, warn: mocks.warn, error: mocks.error, withContext: () => ({ log: mocks.log, error: mocks.error }) },
}));

vi.mock("../src/conversation/outbound-gateway.js", () => ({
  pushBroadcast: mocks.pushBroadcast,
}));

vi.mock("../src/utils/pushdata-manager.js", () => ({
  savePushData: mocks.savePushData,
}));

import {
  notifyCronDetected,
  closeCronTurn,
  noteCronRunError,
} from "../src/conversation/cron-buffer.js";

let seq = 0;
function jobId() {
  seq += 1;
  return `job-${seq}-${Date.now()}`;
}

beforeEach(() => {
  mocks.reportSessionStart.mockClear();
  mocks.reportSessionTerminal.mockClear();
  mocks.log.mockClear();
  mocks.warn.mockClear();
  mocks.error.mockClear();
  mocks.pushBroadcast.mockReset().mockResolvedValue(undefined);
  mocks.savePushData.mockReset().mockResolvedValue("pd-1");
});

describe("cron session status reporting", () => {
  it("reports start once when a new cron turn is detected, not on repeated detection", () => {
    const id = jobId();
    notifyCronDetected(id, "定时任务");
    expect(mocks.reportSessionStart).toHaveBeenCalledTimes(1);
    const arg = mocks.reportSessionStart.mock.calls[0][0];
    expect(arg.sessionType).toBe("SCHEDULED");
    expect(arg.sessionId).toMatch(new RegExp(`^cron_${id}_\\d+$`));
    expect(arg.turnId).toBe(arg.sessionId);

    // 同一 job 重复检测：只刷新定时器，不重复报 start
    notifyCronDetected(id, "定时任务");
    expect(mocks.reportSessionStart).toHaveBeenCalledTimes(1);

    closeCronTurn(id, "announce-delivered");
  });

  it("closeCronTurn with announce-delivered reports final", () => {
    const id = jobId();
    notifyCronDetected(id);
    closeCronTurn(id, "announce-delivered");
    expect(mocks.reportSessionTerminal).toHaveBeenCalledTimes(1);
    expect(mocks.reportSessionTerminal.mock.calls[0][0]).toMatchObject({
      sessionType: "SCHEDULED",
      status: "final",
    });
    expect(mocks.reportSessionTerminal.mock.calls[0][0].sessionId).toMatch(/^cron_/);
  });

  it("closeCronTurn with announce-grace-expired reports final", () => {
    const id = jobId();
    notifyCronDetected(id);
    closeCronTurn(id, "announce-grace-expired");
    expect(mocks.reportSessionTerminal).toHaveBeenCalledTimes(1);
    expect(mocks.reportSessionTerminal.mock.calls[0][0].status).toBe("final");
  });

  it("safety-timeout reports timeout without error signal, error after noteCronRunError", () => {
    const id1 = jobId();
    notifyCronDetected(id1);
    closeCronTurn(id1, "safety-timeout");
    expect(mocks.reportSessionTerminal.mock.calls.at(-1)?.[0].status).toBe("timeout");

    const id2 = jobId();
    notifyCronDetected(id2);
    noteCronRunError(id2, "LLM request failed: provider 500");
    closeCronTurn(id2, "safety-timeout");
    expect(mocks.reportSessionTerminal.mock.calls.at(-1)?.[0].status).toBe("error");
  });

  it("does not report on unknown close reason; unknown job is a no-op", () => {
    const id = jobId();
    notifyCronDetected(id);
    closeCronTurn(id, "mystery-reason");
    expect(mocks.reportSessionTerminal).not.toHaveBeenCalled();
    expect(mocks.warn).toHaveBeenCalled();

    expect(() => closeCronTurn("never-opened", "safety-timeout")).not.toThrow();
    expect(mocks.reportSessionTerminal).not.toHaveBeenCalled();
  });

  it("keeps per-job isolation: two jobs report their own starts", () => {
    const id1 = jobId();
    const id2 = jobId();
    notifyCronDetected(id1);
    notifyCronDetected(id2);
    expect(mocks.reportSessionStart).toHaveBeenCalledTimes(2);
    const s1 = mocks.reportSessionStart.mock.calls[0][0].sessionId;
    const s2 = mocks.reportSessionStart.mock.calls[1][0].sessionId;
    expect(s1).not.toBe(s2);
    closeCronTurn(id1, "announce-delivered");
    closeCronTurn(id2, "announce-delivered");
  });
});
