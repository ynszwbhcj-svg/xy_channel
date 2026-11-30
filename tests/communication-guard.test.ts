import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { completeTask, deleteSession, markTurnCanceled, registerTask } from "../src/conversation/conversation-manager.js";
import { sendCommand } from "../src/formatter.js";
import { requestsRepeatedCommunication } from "../src/tools/communication-guard.js";
import type { A2ACommand, XYChannelConfig } from "../src/types.js";

const { sendMessage } = vi.hoisted(() => ({ sendMessage: vi.fn() }));
vi.mock("../src/transport/client.js", () => ({
  getXYWebSocketManager: () => ({ sendMessage }),
}));

describe("repeated call and SMS requests", () => {
  it.each([
    "帮我给xxxx拨打五次电话",
    "请给张三打２通电话",
    "给张三拨打电话12次",
    "多次给张三打电话",
    "连续给张三打电话",
    "给张三打电话直到接通",
    "给张三打电话，打到他接为止",
    "给张三打电话，没人接就再打",
    "给张三打电话，连着打五次",
    "给张三打电话，然后再打一次",
    "给李四发5条短信",
    "给李四发同一条短信五遍",
    "给李四发短信，接着再发一遍",
    "给李四发短信，没回复就继续发",
    "反复给李四发送短信，内容是请回电",
    "给李四发五次短信：会议取消",
  ])("blocks %s", (text) => {
    expect(requestsRepeatedCommunication(text)).toBe(true);
  });

  it.each([
    "给张三打一次电话",
    "给张三拨打电话1次",
    "拨打10086",
    "拨打医院电话预约五次检查",
    "给张三发一条短信，内容是请回电",
    "给李四发短信说“我给你打了五次电话”",
    "给李四发短信，内容是我给你打了五次电话",
    "给李四发短信询问能不能安排两次面试",
    "别连续给张三打电话",
    "我昨天给张三打了五次电话",
    "为什么不能多次拨打电话？",
  ])("passes %s", (text) => {
    expect(requestsRepeatedCommunication(text)).toBe(false);
  });
});

const config = {} as XYChannelConfig;
const sessionId = "communication-test-session";
const taskId = "communication-test-turn";
const messageId = "communication-test-message";
const params = { config, sessionId, taskId, messageId };

function call(phoneNumber = "13800000000", slotId = 0): A2ACommand {
  return {
    header: { namespace: "Common", name: "Action" },
    payload: { executeParam: { intentName: "StartCall", intentParam: { phoneNumber, slotId } } },
  };
}

function sms(content = "请回电", phoneNumber = "+8613800000000"): A2ACommand {
  return {
    header: { namespace: "Common", name: "Action" },
    payload: { executeParam: { intentName: "SendShortMessage", intentParam: { phoneNumber, content } } },
  };
}

describe("call and SMS command delivery", () => {
  beforeEach(() => {
    sendMessage.mockReset().mockResolvedValue(undefined);
    registerTask(sessionId, taskId, messageId);
  });

  afterEach(() => deleteSession(sessionId));

  it("reserves a call across parallel sends, SIM slots and number formatting", async () => {
    const first = sendCommand({ ...params, command: call() });
    const duplicate = sendCommand({ ...params, command: call("+86 138-0000-0000", 1) });
    await expect(duplicate).rejects.toThrow("已阻止重复下发");
    await first;
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("rejects a duplicate SMS batch before sending any part of it", async () => {
    await expect(sendCommand({ ...params, commands: [sms(), sms(" 请回电 ", "13800000000")] }))
      .rejects.toThrow("已阻止重复下发");
    expect(sendMessage).not.toHaveBeenCalled();
    await sendCommand({ ...params, command: sms() });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps the reservation after uncertain delivery or re-registering the task", async () => {
    sendMessage.mockRejectedValueOnce(new Error("transport interrupted"));
    await expect(sendCommand({ ...params, command: sms() })).rejects.toThrow("transport interrupted");
    registerTask(sessionId, taskId, messageId);
    await expect(sendCommand({ ...params, command: sms() })).rejects.toThrow("已阻止重复下发");
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("allows a different SMS, a single call and a separate user turn", async () => {
    await sendCommand({ ...params, command: sms() });
    await sendCommand({ ...params, command: sms("会议取消") });
    await sendCommand({ ...params, command: call() });
    completeTask(sessionId, taskId);
    registerTask(sessionId, "next-turn", "next-message");
    await sendCommand({ ...params, taskId: "next-turn", messageId: "next-message", command: call() });
    expect(sendMessage).toHaveBeenCalledTimes(4);
  });

  it("blocks a canceled or completed turn", async () => {
    markTurnCanceled(sessionId, taskId);
    await expect(sendCommand({ ...params, command: call() })).rejects.toThrow("未下发");
    completeTask(sessionId, taskId);
    await expect(sendCommand({ ...params, command: sms() })).rejects.toThrow("未下发");
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
