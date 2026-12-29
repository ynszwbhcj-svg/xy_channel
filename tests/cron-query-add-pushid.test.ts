// CronQuery add 上行 push_id 存取测试：
// 上行请求 systemVariables 携带 push_id 时，按正常对话同款逻辑存取
// （configManager.updatePushId 内存映射 + pushid-manager 持久化列表），
// 后续 persistCronPushMap 据此把 jobId 路由到正确设备。
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  callGatewayTool: vi.fn(),
  addPushId: vi.fn(),
  setJobPushId: vi.fn(),
  reportWorkActivity: vi.fn(),
}));

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", () => ({
  callGatewayTool: mocks.callGatewayTool,
}));
vi.mock("../src/utils/pushid-manager.js", () => ({
  addPushId: mocks.addPushId,
  getAllPushIds: vi.fn().mockResolvedValue([]),
  clearAllPushIds: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/utils/cron-push-map.js", () => ({
  setJobPushId: mocks.setJobPushId,
  getPushIdByJobId: vi.fn(),
}));
vi.mock("../src/utils/work-activity-reporter.js", () => ({
  reportWorkActivity: mocks.reportWorkActivity,
  reportSkillInvocation: vi.fn(),
}));

import { handleCronQueryEvent } from "../src/cron-query-handler.js";
import { configManager } from "../src/utils/config-manager.js";

describe("cron-query add：上行 push_id 存取", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configManager.clear();
    mocks.callGatewayTool.mockResolvedValue({ id: "job-123" });
    mocks.addPushId.mockResolvedValue(undefined);
    mocks.setJobPushId.mockResolvedValue(undefined);
  });

  it("systemVariables 携带 push_id：存内存映射 + 持久化，并把新 job 路由到该设备", async () => {
    await handleCronQueryEvent(
      {
        action: "add",
        params: { job: { name: "测试任务" } },
        sessionId: "sess-A",
        taskId: "task-A",
        messageId: "msg-A",
        systemVariables: { push_id: "push-device-A" },
      },
      undefined,
    );

    // 与正常对话同款存取：configManager 内存映射 + pushid-manager 持久化
    expect(configManager.getPushId("sess-A")).toBe("push-device-A");
    expect(mocks.addPushId).toHaveBeenCalledWith("push-device-A");
    expect(mocks.callGatewayTool).toHaveBeenCalledWith(
      "cron.add",
      expect.anything(),
      expect.anything(),
    );
    // persistCronPushMap 读取刚存下的 pushId 完成 jobId↔pushId 映射
    expect(mocks.setJobPushId).toHaveBeenCalledWith("job-123", {
      pushId: "push-device-A",
      sessionId: "sess-A",
      source: "cron-query",
    });
  });

  it("systemVariables 无 push_id：不存取，job 映射因无 pushId 跳过", async () => {
    await handleCronQueryEvent(
      {
        action: "add",
        params: { job: { name: "测试任务" } },
        sessionId: "sess-B",
        taskId: "task-B",
        messageId: "msg-B",
      },
      undefined,
    );

    expect(mocks.addPushId).not.toHaveBeenCalled();
    expect(configManager.getPushId("sess-B")).toBeNull();
    expect(mocks.setJobPushId).not.toHaveBeenCalled();
  });

  it("push_id 为空白字符串：视为缺失，不存取", async () => {
    await handleCronQueryEvent(
      {
        action: "add",
        params: { job: { name: "测试任务" } },
        sessionId: "sess-C",
        taskId: "task-C",
        messageId: "msg-C",
        systemVariables: { push_id: "   " },
      },
      undefined,
    );

    expect(mocks.addPushId).not.toHaveBeenCalled();
    expect(configManager.getPushId("sess-C")).toBeNull();
    expect(mocks.setJobPushId).not.toHaveBeenCalled();
  });

  it("push_id 为非字符串：视为缺失，不存取", async () => {
    await handleCronQueryEvent(
      {
        action: "add",
        params: { job: { name: "测试任务" } },
        sessionId: "sess-D",
        taskId: "task-D",
        messageId: "msg-D",
        systemVariables: { push_id: 12345 },
      },
      undefined,
    );

    expect(mocks.addPushId).not.toHaveBeenCalled();
    expect(configManager.getPushId("sess-D")).toBeNull();
  });
});
