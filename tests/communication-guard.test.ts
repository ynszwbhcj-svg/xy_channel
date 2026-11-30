import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { completeTask, deleteSession, getCurrentTask, markTurnCanceled, registerTask } from "../src/conversation/conversation-manager.js";
import { sendCommand } from "../src/formatter.js";
import {
  createCommunicationClassifier,
  REPEATED_COMMUNICATION_MESSAGE,
  UNCONFIRMED_COMMUNICATION_MESSAGE,
  type CommunicationDecision,
} from "../src/tools/communication-guard.js";
import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import type { A2ACommand, XYChannelConfig } from "../src/types.js";

const { sendMessage } = vi.hoisted(() => ({ sendMessage: vi.fn() }));
vi.mock("../src/transport/client.js", () => ({
  getXYWebSocketManager: () => ({ sendMessage }),
}));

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

function modelReply(text: string, stopReason = "stop") {
  return { stopReason, content: [{ type: "text", text }] } as AssistantMessage;
}

function registerReview(
  query: string,
  stream = vi.fn(async () => modelReply("single")),
  turnId = taskId,
) {
  registerTask(sessionId, turnId, messageId, query);
  const task = getCurrentTask(sessionId)!;
  task.communicationPolicy!.classify = createCommunicationClassifier(stream, query);
  return stream;
}

describe("call and SMS command delivery", () => {
  beforeEach(() => {
    sendMessage.mockReset().mockResolvedValue(undefined);
    registerReview("给张三打个电话，再发条短信");
  });

  afterEach(() => {
    vi.useRealTimers();
    deleteSession(sessionId);
  });

  it.each([
    ["帮我给张三拨打五次电话", call(), "StartCall"],
    ["给张三打个六次", call(), "StartCall"],
    ["给他打个七次", call(), "StartCall"],
    ["打到他肯接为止", call(), "StartCall"],
    ["给李四发短信，隔一会儿再发一遍", sms(), "SendShortMessage"],
  ] as const)("blocks %s before the first device command when the reviewer returns repeat", async (query, command, action) => {
    const stream = registerReview(query, vi.fn(async () => modelReply("repeat")));
    await expect(sendCommand({ ...params, command })).rejects.toThrow(REPEATED_COMMUNICATION_MESSAGE);
    expect(sendMessage).not.toHaveBeenCalled();
    const [reviewContext] = stream.mock.calls[0] as unknown as [{ messages: Array<{ content: string }>; tools?: unknown[] }];
    expect(JSON.parse(reviewContext.messages[0].content)).toEqual({ query, action });
    expect(reviewContext.tools).toBeUndefined();
  });

  it.each([["unclear", "stop"], ["single", "length"], ["single.", "stop"]] as const)(
    "blocks an unconfirmed review (%s, %s)",
    async (text, reason) => {
      registerReview("给张三打个电话", vi.fn(async () => modelReply(text, reason)));
      await expect(sendCommand({ ...params, command: call() })).rejects.toThrow(UNCONFIRMED_COMMUNICATION_MESSAGE);
      expect(sendMessage).not.toHaveBeenCalled();
    },
  );

  it("blocks a missing classifier or a failed model review", async () => {
    registerTask(sessionId, taskId, messageId, "打个电话");
    await expect(sendCommand({ ...params, command: call() })).rejects.toThrow(UNCONFIRMED_COMMUNICATION_MESSAGE);
    registerReview("打个电话", vi.fn().mockRejectedValue(new Error("review unavailable")));
    await expect(sendCommand({ ...params, command: call() })).rejects.toThrow(UNCONFIRMED_COMMUNICATION_MESSAGE);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("aborts a timed-out review and sends zero device commands", async () => {
    vi.useFakeTimers();
    let reviewSignal: AbortSignal | undefined;
    const classify = createCommunicationClassifier(async (_context, signal) => {
      reviewSignal = signal;
      return new Promise(() => {});
    }, "给张三打个电话");
    getCurrentTask(sessionId)!.communicationPolicy!.classify = classify;
    const done = expect(sendCommand({ ...params, command: call() })).rejects.toThrow(UNCONFIRMED_COMMUNICATION_MESSAGE);
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(reviewSignal?.aborted).toBe(true);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("checks that the reviewed turn is still active after waiting for the model", async () => {
    let resolve: (decision: CommunicationDecision) => void;
    getCurrentTask(sessionId)!.communicationPolicy!.classify = () => new Promise((done) => { resolve = done; });
    const done = expect(sendCommand({ ...params, command: call() })).rejects.toThrow("当前请求已结束");
    registerReview("给李四发一条短信", undefined, "new-turn");
    resolve!("single");
    await done;
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("rejects an approval from before a successful steer while the old turn is closing", async () => {
    let resolve: (decision: CommunicationDecision) => void;
    const task = getCurrentTask(sessionId)!;
    task.communicationPolicy!.classify = () => new Promise((done) => { resolve = done; });
    const done = expect(sendCommand({ ...params, command: call() })).rejects.toThrow("当前请求已结束");
    task.communicationPolicy = undefined;
    resolve!("single");
    await done;
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("reserves a call across parallel sends, SIM slots and number formatting", async () => {
    const stream = registerReview("给张三打个电话");
    const first = sendCommand({ ...params, command: call() });
    const duplicate = sendCommand({ ...params, command: call("+86 138-0000-0000", 1) });
    await expect(duplicate).rejects.toThrow("已阻止重复下发");
    await first;
    expect(stream).toHaveBeenCalledTimes(1);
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
    registerReview("给张三打个电话", undefined, "next-turn");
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
