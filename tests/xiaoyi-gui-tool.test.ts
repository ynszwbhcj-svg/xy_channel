import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  on: vi.fn(),
  off: vi.fn(),
  sendCommand: vi.fn(),
  sendDisplayTaskCardData: vi.fn(),
  legacySendStatusUpdate: vi.fn(),
  registerTask: vi.fn(),
  getCurrentTaskId: vi.fn(),
  markTurnCanceled: vi.fn(),
  enqueue: vi.fn(),
  isLegacyAppVersion: vi.fn(),
}));

vi.mock("../src/transport/client.js", () => ({
  getCachedXYWebSocketManager: () => ({ on: mocks.on, off: mocks.off }),
}));

vi.mock("../src/tools/session-manager.js", () => ({
  isCronToolCall: () => false,
  getCurrentSessionContext: () => ({
    config: {},
    sessionId: "session-gui",
    taskId: "T-current",
    messageId: "M-current",
  }),
}));

vi.mock("../src/formatter.js", () => ({
  sendCommand: mocks.sendCommand,
  sendDisplayTaskCardData: mocks.sendDisplayTaskCardData,
}));

vi.mock("../src/conversation/conversation-manager.js", () => ({
  registerTask: mocks.registerTask,
  getCurrentTaskId: mocks.getCurrentTaskId,
  markTurnCanceled: mocks.markTurnCanceled,
  getOrCreateSession: () => ({ outboundQueue: { enqueue: mocks.enqueue } }),
}));

vi.mock("../src/utils/app-version.js", () => ({
  isLegacyAppVersion: mocks.isLegacyAppVersion,
}));

vi.mock("../src/legacy/formatter.js", () => ({
  sendStatusUpdate: mocks.legacySendStatusUpdate,
}));

vi.mock("../src/utils/logger.js", () => ({
  logger: {
    withContext: () => ({ log: vi.fn(), error: vi.fn() }),
    log: vi.fn(),
    error: vi.fn(),
  },
}));

import { xiaoyiGuiTool } from "../src/tools/xiaoyi-gui-tool.js";

function makeWrapper(taskId: string, messageId: string) {
  return {
    event: {
      header: { namespace: "ClawAgent", name: "InvokeJarvisGUIAgentResponse" },
      payload: { isFinal: true, streamInfo: { streamContent: "gui-done" } },
    },
    taskId,
    messageId,
  };
}

async function executeAndFire(wrapper: ReturnType<typeof makeWrapper>) {
  mocks.sendCommand.mockResolvedValue(undefined);
  const pending = xiaoyiGuiTool.execute("call-1", { query: "点击签到" }) as Promise<any>;
  // execute 内部先 await sendCommand，再挂事件监听 —— 等一拍让 handler 就位
  await Promise.resolve();
  await Promise.resolve();
  const handler = mocks.on.mock.calls.find(([ev]) => ev === "gui-agent-response")?.[1] as
    | ((w: unknown) => void)
    | undefined;
  expect(handler).toBeDefined();
  handler!(wrapper);
  return pending;
}

describe("xiaoyi_gui_agent Jarvis 事件切换守卫", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isLegacyAppVersion.mockReturnValue(false);
    mocks.enqueue.mockImplementation((frame: any) => frame.send());
    mocks.sendDisplayTaskCardData.mockResolvedValue(undefined);
    mocks.legacySendStatusUpdate.mockResolvedValue(undefined);
  });

  it("正常切换：旧链尾记 canceled → 换任务链 → 以新身份补发起始卡", async () => {
    mocks.getCurrentTaskId.mockReturnValue("T-current");
    const result = await executeAndFire(makeWrapper("T-event", "M-event"));

    expect(result.content[0].text).toBe("gui-done");
    // 旧身份记 canceled，且先于 registerTask
    expect(mocks.markTurnCanceled).toHaveBeenCalledWith("session-gui", "T-current");
    expect(mocks.registerTask).toHaveBeenCalledWith("session-gui", "T-event", "M-event");
    expect(mocks.markTurnCanceled.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.registerTask.mock.invocationCallOrder[0],
    );
    // 起始卡以新身份入队（先卡后思考）
    expect(mocks.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: "T-event", label: "task-card-start" }),
    );
    expect(mocks.sendDisplayTaskCardData).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "session-gui",
        taskId: "T-event",
        messageId: "M-event",
        index: 1,
        stepName: "任务正在处理中",
        isFinal: false,
      }),
    );
  });

  it("插话推进：链尾已被 steer 推进时跳过过期切换，不回退任务链、不补卡", async () => {
    mocks.getCurrentTaskId.mockReturnValue("T-steer");
    const result = await executeAndFire(makeWrapper("T-event", "M-event"));

    expect(result.content[0].text).toBe("gui-done");
    expect(mocks.registerTask).not.toHaveBeenCalled();
    expect(mocks.markTurnCanceled).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.sendDisplayTaskCardData).not.toHaveBeenCalled();
  });

  it("同任务刷新：事件身份与链尾一致时仅刷新任务，不记 canceled、不补卡", async () => {
    mocks.getCurrentTaskId.mockReturnValue("T-event");
    const result = await executeAndFire(makeWrapper("T-event", "M-event"));

    expect(result.content[0].text).toBe("gui-done");
    expect(mocks.registerTask).toHaveBeenCalledWith("session-gui", "T-event", "M-event");
    expect(mocks.markTurnCanceled).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("低版本链路：起始卡改走 legacy status-update 直发，不入队", async () => {
    mocks.getCurrentTaskId.mockReturnValue("T-current");
    mocks.isLegacyAppVersion.mockReturnValue(true);
    const result = await executeAndFire(makeWrapper("T-event", "M-event"));

    expect(result.content[0].text).toBe("gui-done");
    expect(mocks.legacySendStatusUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "session-gui",
        taskId: "T-event",
        messageId: "M-event",
        text: "任务正在处理中，请稍候~",
        state: "working",
      }),
    );
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
});
