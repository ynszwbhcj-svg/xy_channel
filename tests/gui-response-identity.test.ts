// 贾维斯响应事件身份切换守卫（applyGuiResponseIdentity）测试：
// 事件通道不经 bot.ts steer 入口，守卫需自行保证——steer 推进不回退、
// 真实切换补起始卡（先卡后思考）、身份一致仅刷新。
import { describe, it, expect, vi, beforeEach } from "vitest";

const sendDisplayTaskCardData = vi.fn().mockResolvedValue(undefined);
const legacySendStatusUpdate = vi.fn().mockResolvedValue(undefined);
const isLegacyAppVersion = vi.fn().mockReturnValue(false);

vi.mock("../src/formatter.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/formatter.js")>();
  return { ...actual, sendDisplayTaskCardData: (...args: unknown[]) => sendDisplayTaskCardData(...args) };
});
vi.mock("../src/legacy/formatter.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/legacy/formatter.js")>();
  return { ...actual, sendStatusUpdate: (...args: unknown[]) => legacySendStatusUpdate(...args) };
});
vi.mock("../src/utils/app-version.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/utils/app-version.js")>();
  return { ...actual, isLegacyAppVersion: (taskId: string) => isLegacyAppVersion(taskId) };
});

import { applyGuiResponseIdentity } from "../src/tools/xiaoyi-gui-tool.js";
import { registerTask, getCurrentTaskId, completeTask } from "../src/conversation/conversation-manager.js";

const config = {} as never;
let seq = 0;
const newSession = () => `session-gui-${++seq}`;

/** 等待出站队列 drain（起始卡 send 闭包异步执行）。 */
const flushQueue = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

beforeEach(() => {
  sendDisplayTaskCardData.mockClear();
  legacySendStatusUpdate.mockClear();
  isLegacyAppVersion.mockReturnValue(false);
});

describe("applyGuiResponseIdentity", () => {
  it("身份一致：仅刷新登记，不补起始卡", async () => {
    const sessionId = newSession();
    registerTask(sessionId, "task-A", "msg-A");

    const result = applyGuiResponseIdentity({
      sessionId,
      invokeTaskId: "task-A",
      eventTaskId: "task-A",
      eventMessageId: "msg-A2",
      fallbackMessageId: "msg-A",
      config,
    });

    expect(result).toBe("refresh");
    expect(getCurrentTaskId(sessionId)).toBe("task-A");
    await flushQueue();
    expect(sendDisplayTaskCardData).not.toHaveBeenCalled();
    expect(legacySendStatusUpdate).not.toHaveBeenCalled();
    completeTask(sessionId);
  });

  it("真实切换：注册新身份并先补 DisplayTaskCardData 起始卡（先卡后思考）", async () => {
    const sessionId = newSession();
    registerTask(sessionId, "task-A", "msg-A");

    const result = applyGuiResponseIdentity({
      sessionId,
      invokeTaskId: "task-A",
      eventTaskId: "task-JARVIS",
      eventMessageId: "msg-J",
      fallbackMessageId: "msg-A",
      config,
    });

    expect(result).toBe("switched");
    expect(getCurrentTaskId(sessionId)).toBe("task-JARVIS");
    await flushQueue();
    expect(sendDisplayTaskCardData).toHaveBeenCalledTimes(1);
    expect(sendDisplayTaskCardData).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId,
        taskId: "task-JARVIS",
        messageId: "msg-J",
        index: 1,
        stepName: "任务正在处理中",
        isFinal: false,
      }),
    );
    expect(legacySendStatusUpdate).not.toHaveBeenCalled();
    completeTask(sessionId);
  });

  it("低版本链路：切换改发 legacy status-update working", async () => {
    const sessionId = newSession();
    registerTask(sessionId, "task-A", "msg-A");
    isLegacyAppVersion.mockReturnValue(true);

    const result = applyGuiResponseIdentity({
      sessionId,
      invokeTaskId: "task-A",
      eventTaskId: "task-JARVIS",
      eventMessageId: undefined,
      fallbackMessageId: "msg-A",
      config,
    });

    expect(result).toBe("switched");
    await flushQueue();
    expect(legacySendStatusUpdate).toHaveBeenCalledTimes(1);
    expect(legacySendStatusUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: "task-JARVIS", messageId: "msg-A", state: "working" }),
    );
    expect(sendDisplayTaskCardData).not.toHaveBeenCalled();
    completeTask(sessionId);
  });

  it("steer 推进后：不回退到事件携带的旧身份，不补卡", async () => {
    const sessionId = newSession();
    registerTask(sessionId, "task-A", "msg-A");
    // 用户在 Jarvis 等待期插话成功：链尾被推进到 N+1 轮
    registerTask(sessionId, "task-N1", "msg-N1");

    const result = applyGuiResponseIdentity({
      sessionId,
      invokeTaskId: "task-A",
      eventTaskId: "task-A",
      eventMessageId: "msg-A",
      fallbackMessageId: "msg-A",
      config,
    });

    expect(result).toBe("skipped-steer");
    // 链尾保持在 steer 后的 N+1 身份，不回退
    expect(getCurrentTaskId(sessionId)).toBe("task-N1");
    await flushQueue();
    expect(sendDisplayTaskCardData).not.toHaveBeenCalled();
    completeTask(sessionId);
  });
});
