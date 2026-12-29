// subagent 首内容帧建流（方案一）测试：
// spawn 不再下发空文本 start 帧（不占文本流锚点），第一张过程帧即文本流首帧，
// 端侧按流首帧位置锚定排布时，spawn 后产生的状态卡得以排在正文之前。
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bindSessionKey,
  unbindSessionKey,
  clearWaitState,
  completeTask,
  getOrCreateSession,
  getWaitState,
  markSubagentSpawned,
} from "../src/conversation/conversation-manager.js";

const SESSION_ID = "sess-sub-noframe";
const SESSION_KEY = "agent:test:sub-noframe";
const TASK_ID = "task-sub-noframe";
const MSG_ID = "msg-sub-noframe";

function cleanup(): void {
  clearWaitState(SESSION_ID, "test-cleanup", TASK_ID);
  completeTask(SESSION_ID);
  unbindSessionKey(SESSION_KEY);
}

afterEach(cleanup);

describe("subagent spawn：首内容帧建流（不再下发空文本 start 帧）", () => {
  it("markSubagentSpawned 只登记等待态与专用 streamingTextId，不向出站队列入队任何帧", () => {
    bindSessionKey(SESSION_KEY, SESSION_ID, TASK_ID, MSG_ID);
    const session = getOrCreateSession(SESSION_ID);
    const enqueueSpy = vi.spyOn(session.outboundQueue, "enqueue");

    const expected = markSubagentSpawned(SESSION_KEY);

    expect(expected).toBe(1);
    // 等待态已建立，专用 streamingTextId 已生成（过程帧/合并终帧复用）
    const state = getWaitState(SESSION_ID, TASK_ID);
    expect(state).not.toBeNull();
    expect(state?.streamingTextId).toBeTruthy();
    // spawn 不下发空文本 start 帧（无 subagent-start 入队，也无任何其它帧）
    expect(enqueueSpy).not.toHaveBeenCalled();
    enqueueSpy.mockRestore();
  });

  it("重复 spawn 同一任务也不产生任何入队帧", () => {
    bindSessionKey(SESSION_KEY, SESSION_ID, TASK_ID, MSG_ID);
    const session = getOrCreateSession(SESSION_ID);
    const enqueueSpy = vi.spyOn(session.outboundQueue, "enqueue");

    expect(markSubagentSpawned(SESSION_KEY)).toBe(1);
    expect(markSubagentSpawned(SESSION_KEY)).toBe(2);

    expect(enqueueSpy).not.toHaveBeenCalled();
    enqueueSpy.mockRestore();
  });
});
