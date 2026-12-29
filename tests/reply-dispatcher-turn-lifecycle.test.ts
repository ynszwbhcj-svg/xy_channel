import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createDispatcher: vi.fn(),
  sendA2AResponse: vi.fn(),
  sendStatusUpdate: vi.fn(),
  sendReasoningTextUpdate: vi.fn(),
  sendCommand: vi.fn(),
  sendExecuteStatusCard: vi.fn(),
  sendDisplayTaskCardData: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("../src/runtime.js", () => ({
  getXYRuntime: () => ({
    channel: {
      reply: {
        createReplyDispatcherWithTyping: mocks.createDispatcher,
        resolveHumanDelayConfig: () => undefined,
      },
    },
  }),
}));

vi.mock("../src/config.js", () => ({
  resolveXYConfig: () => ({ terminalFrameDelayMs: 0 }),
}));

vi.mock("../src/formatter.js", () => ({
  sendA2AResponse: mocks.sendA2AResponse,
  sendStatusUpdate: mocks.sendStatusUpdate,
  sendReasoningTextUpdate: mocks.sendReasoningTextUpdate,
  sendCommand: mocks.sendCommand,
  sendExecuteStatusCard: mocks.sendExecuteStatusCard,
  sendDisplayTaskCardData: mocks.sendDisplayTaskCardData,
  sendFileArtifacts: vi.fn(),
}));

vi.mock("../src/tools/session-manager.js", () => ({
  clearRunCrossTaskSentFiles: vi.fn(),
  getCurrentSessionContext: () => undefined,
}));

vi.mock("../src/utils/logger.js", () => ({
  logger: {
    withContext: () => ({ log: mocks.log, warn: mocks.warn, error: mocks.error }),
    log: mocks.log,
    warn: mocks.warn,
    error: mocks.error,
  },
}));

import { createXYReplyDispatcher } from "../src/dispatch/reply-dispatcher.js";
import { LOCK_FAILURE_REPLY } from "../src/utils/lock-failure.js";
import { noteLockFailureLifecycleEvent } from "../src/conversation/lock-failure-tracker.js";
import {
  deleteSession,
  getOrCreateSession,
  listSessions,
  markTurnCanceled,
  noteDispatcherTaskId,
  registerTask,
  bindSessionKey,
  rotateStreamingTextSegment,
} from "../src/conversation/conversation-manager.js";
import { peekStreamingTextId } from "../src/utils/streaming-text-id.js";
import { nextStatusCardSeq, getCurrentStatusCardSeq } from "../src/utils/status-card-seq.js";
import { peekReasoningSegmentSeq } from "../src/utils/reasoning-segment.js";

function mockDispatcherFactory() {
  mocks.createDispatcher.mockImplementation((options) => ({
    dispatcher: options,
    replyOptions: {},
    markDispatchIdle: vi.fn(),
  }));
}

function createDispatcher(sessionId: string, taskId: string, messageId: string, sessionKey?: string) {
  const created = createXYReplyDispatcher({
    cfg: {},
    runtime: { error: mocks.error },
    sessionId,
    taskId,
    messageId,
    accountId: "default",
    sessionKey,
  });
  noteDispatcherTaskId(sessionId, taskId);
  return created;
}

describe("reply dispatcher turn ownership", () => {
  beforeEach(() => {
    mockDispatcherFactory();
    mocks.sendA2AResponse.mockResolvedValue(undefined);
    mocks.sendStatusUpdate.mockResolvedValue(undefined);
    mocks.sendReasoningTextUpdate.mockResolvedValue(undefined);
    mocks.sendCommand.mockResolvedValue(undefined);
    mocks.sendExecuteStatusCard.mockResolvedValue(undefined);
    mocks.sendDisplayTaskCardData.mockResolvedValue(undefined);
  });

  afterEach(() => {
    for (const session of listSessions()) {
      deleteSession(session.sessionId);
    }
    vi.clearAllMocks();
  });

  it("canceled turn does not emit a failure final after tasks/cancel", async () => {
    const sessionId = "sess-canceled-final";
    registerTask(sessionId, "task-old", "message-old");
    const { dispatcher } = createDispatcher(sessionId, "task-old", "message-old");
    markTurnCanceled(sessionId, "task-old");

    await dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    expect(mocks.sendA2AResponse).not.toHaveBeenCalled();
    expect(mocks.sendStatusUpdate).not.toHaveBeenCalled();
  });

  it("canceled old final reply cannot leak into or terminate the replacement turn", async () => {
    const sessionId = "sess-canceled-late-final-reply";
    registerTask(sessionId, "task-old", "message-old");
    const oldTurn = createDispatcher(sessionId, "task-old", "message-old");
    markTurnCanceled(sessionId, "task-old");

    registerTask(sessionId, "task-new", "message-new");
    const newTurn = createDispatcher(sessionId, "task-new", "message-new");
    const staleReply = "上一轮合成回复";
    const currentReply = "当前任务合成回复";

    // Match DTS2026112830623: the replacement has started producing its answer
    // before the canceled old turn's non-error final and onIdle arrive late.
    await newTurn.replyOptions.onPartialReply({ text: currentReply });
    await oldTurn.dispatcher.deliver({ text: staleReply }, { kind: "final" });
    await oldTurn.dispatcher.onIdle();
    await newTurn.dispatcher.deliver({ text: currentReply }, { kind: "final" });
    await newTurn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const outbound = mocks.sendA2AResponse.mock.calls.map(([params]) => params);
    expect(outbound).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: staleReply }),
      ]),
    );
    const finalCalls = outbound.filter((params) => params.final === true);
    expect(finalCalls).toHaveLength(1);
    expect(finalCalls[0]).toMatchObject({
      taskId: "task-new",
      messageId: "message-new",
      text: currentReply,
      append: false,
      lastChunk: true,
    });
  });

  it("superseded failure cannot truncate the replacement turn's full final text", async () => {
    const sessionId = "sess-superseded-final";
    registerTask(sessionId, "task-old", "message-old");
    const oldTurn = createDispatcher(sessionId, "task-old", "message-old");

    registerTask(sessionId, "task-new", "message-new");
    const newTurn = createDispatcher(sessionId, "task-new", "message-new");
    const prefix = "已经把快速排序添加到「算法」文件夹：冒泡排序.py（含优化的提前";
    const fullText = `${prefix}结束判断），快速排序.py（递归分治实现）。两个文件都能直接运行。`;

    await newTurn.replyOptions.onPartialReply({ text: prefix });
    // The canceled old dispatcher idles late with no visible response. Before
    // the fix it emitted 99921111 using task-new and terminated this partial.
    await oldTurn.dispatcher.onIdle();
    await newTurn.dispatcher.deliver({ text: fullText }, { kind: "final" });
    await newTurn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    expect(mocks.sendA2AResponse).not.toHaveBeenCalledWith(
      expect.objectContaining({ errorCode: 99921111 }),
    );
    // 权威全文本由合并终帧携带（lastChunk=true 且 final=true：正文收尾与
    // 对话终态合并为同一帧）
    const finalCalls = mocks.sendA2AResponse.mock.calls
      .map(([params]) => params)
      .filter((params) => params.final === true);
    expect(finalCalls).toHaveLength(1);
    expect(finalCalls[0]).toMatchObject({
      taskId: "task-new",
      messageId: "message-new",
      text: fullText,
      append: false,
      lastChunk: true,
    });
    // 不再有独立的正文完成帧（lastChunk=true, final=false）
    expect(
      mocks.sendA2AResponse.mock.calls.filter(
        ([params]) => params.lastChunk === true && params.final !== true,
      ),
    ).toHaveLength(0);
  });

  it("direct steer keeps the original dispatcher but uses the latest A2A identity", async () => {
    const sessionId = "sess-direct-steer";
    registerTask(sessionId, "task-old", "message-old");
    const directTurn = createDispatcher(sessionId, "task-old", "message-old");
    registerTask(sessionId, "task-steered", "message-steered");

    await directTurn.replyOptions.onPartialReply({ text: "完整回复" });
    await directTurn.dispatcher.deliver({ text: "完整回复" }, { kind: "final" });
    await directTurn.dispatcher.onIdle();

    // 权威全文本由合并终帧携带（lastChunk=true 且 final=true），
    // 身份跟随任务链末尾（steer 后的最新 taskId/messageId）
    const finalCalls = mocks.sendA2AResponse.mock.calls
      .map(([params]) => params)
      .filter((params) => params.final === true);
    expect(finalCalls).toHaveLength(1);
    expect(finalCalls[0]).toMatchObject({
      taskId: "task-steered",
      messageId: "message-steered",
      text: "完整回复",
      append: false,
      lastChunk: true,
    });
    // 不再有独立的正文完成帧（lastChunk=true, final=false）
    expect(
      mocks.sendA2AResponse.mock.calls.filter(
        ([params]) => params.lastChunk === true && params.final !== true,
      ),
    ).toHaveLength(0);
  });

  it("rotates the streamingTextId at a tool boundary even before any body paragraph", async () => {
    const sessionId = "sess-reasoning-seg";
    registerTask(sessionId, "task-r", "msg-r");
    const turn = createDispatcher(sessionId, "task-r", "msg-r");

    // 思考段1 流式帧（id A）
    await turn.replyOptions.onReasoningStream({ text: "思考前半段" });
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();
    const idA = peekStreamingTextId("task-r");
    expect(idA).toBeDefined();

    // 分段边界（工具调用）：无条件拆分 —— 思考段1 以 id A 收尾（状态帧 +
    // lastChunk 帧），轮换到 id B，基线切分
    await rotateStreamingTextSegment({ config: {} as never, sessionId, taskId: "task-r", messageId: "msg-r" });
    const idB = peekStreamingTextId("task-r");
    expect(idB).toBeDefined();
    expect(idB).not.toBe(idA);

    // SDK 跨工具边界续流：全量快照含边界前文本 → 剥离基线后只下发增量段（id B）
    await turn.replyOptions.onReasoningStream({ text: "思考前半段思考后半段" });
    await turn.replyOptions.onReasoningEnd();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const reasoningCalls = mocks.sendReasoningTextUpdate.mock.calls.map(([params]) => params);
    const streamFrames = reasoningCalls.filter((params) => params.lastChunk !== true);
    const closeFrames = reasoningCalls.filter((params) => params.lastChunk === true);
    // 流式帧：段1 归 id A，段2 增量段归 id B
    expect(streamFrames).toHaveLength(2);
    expect(streamFrames[0]).toMatchObject({ text: "思考前半段", streamingTextId: idA });
    expect(streamFrames[1]).toMatchObject({ text: "思考后半段", streamingTextId: idB });
    // 收尾帧两帧：边界收尾（id A，isReasoningFinished=false）+ 思考结束标记帧
    // （id B，isReasoningFinished=true）
    expect(closeFrames).toHaveLength(2);
    expect(closeFrames[0]).toMatchObject({
      text: "思考前半段",
      streamingTextId: idA,
      isReasoningFinished: false,
    });
    expect(closeFrames[1]).toMatchObject({
      text: "思考后半段",
      streamingTextId: idB,
      isReasoningFinished: true,
    });

    // 每个思考段结束前各补一帧 status-update（已完成深度思考），pin 该段 id，
    // 且必须先于其 lastChunk=true 帧
    const statusCalls = mocks.sendStatusUpdate.mock.calls
      .map(([params], idx) => ({ params, idx }))
      .filter(({ params }) => params.text === "已完成深度思考");
    expect(statusCalls).toHaveLength(2);
    expect(statusCalls[0].params.streamingTextId).toBe(idA);
    expect(statusCalls[1].params.streamingTextId).toBe(idB);
    const boundaryFlushIdx = mocks.sendReasoningTextUpdate.mock.calls.findIndex(
      ([params]) => params.lastChunk === true && params.streamingTextId === idA,
    );
    const endMarkerIdx = mocks.sendReasoningTextUpdate.mock.calls.findIndex(
      ([params]) => params.lastChunk === true && params.streamingTextId === idB,
    );
    expect(mocks.sendStatusUpdate.mock.invocationCallOrder[statusCalls[0].idx]).toBeLessThan(
      mocks.sendReasoningTextUpdate.mock.invocationCallOrder[boundaryFlushIdx],
    );
    expect(mocks.sendStatusUpdate.mock.invocationCallOrder[statusCalls[1].idx]).toBeLessThan(
      mocks.sendReasoningTextUpdate.mock.invocationCallOrder[endMarkerIdx],
    );
  });

  it("switches to a new streamingTextId when body text starts after reasoning", async () => {
    const sessionId = "sess-think-body-switch";
    registerTask(sessionId, "task-tb", "msg-tb");
    const turn = createDispatcher(sessionId, "task-tb", "msg-tb");

    // 思考段1（id A）→ 工具边界（无条件拆分：id A 收尾，轮换到 id B）→
    // 思考段2（id B，独立 id）
    await turn.replyOptions.onReasoningStream({ text: "思考段1" });
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();
    const idA = peekStreamingTextId("task-tb");
    await rotateStreamingTextSegment({ config: {} as never, sessionId, taskId: "task-tb", messageId: "msg-tb" });
    const idB = peekStreamingTextId("task-tb");
    expect(idB).not.toBe(idA);

    await turn.replyOptions.onReasoningStream({ text: "思考段1思考段2" });
    await turn.replyOptions.onReasoningEnd();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();
    expect(peekStreamingTextId("task-tb")).toBe(idB);

    // 正文段开始（思考→正文切换）：正文首帧起轮换为新 id —— 思考与正文不共用 id
    await turn.replyOptions.onPartialReply({ text: "正文1" });
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();
    const bodyId = peekStreamingTextId("task-tb");
    expect(bodyId).toBeDefined();
    expect(bodyId).not.toBe(idA);
    expect(bodyId).not.toBe(idB);

    // 思考段1 的帧归 id A，思考段2 的帧（流式帧 + 结束标记帧）归 id B（入队时 pin）
    const reasoningCalls = mocks.sendReasoningTextUpdate.mock.calls.map(([params]) => params);
    expect(reasoningCalls.length).toBeGreaterThan(0);
    const segmentAFrames = reasoningCalls.filter((params) => params.text === "思考段1");
    const segmentBFrames = reasoningCalls.filter((params) => params.text === "思考段2");
    expect(segmentAFrames.length).toBeGreaterThan(0);
    expect(segmentBFrames.length).toBeGreaterThan(0);
    expect(segmentAFrames.every((params) => params.streamingTextId === idA)).toBe(true);
    expect(segmentBFrames.every((params) => params.streamingTextId === idB)).toBe(true);
    // 正文帧确实发出（id 由 formatter 在 drain 时读取在役注册表 = 切换后的新 id）
    const bodyFrames = mocks.sendA2AResponse.mock.calls
      .map(([params]) => params)
      .filter((params) => (params.text ?? "").length > 0);
    expect(bodyFrames.length).toBeGreaterThan(0);
  });

  it("does not emit an empty reasoning-end marker when the body-start switch already closed the segment", async () => {
    const sessionId = "sess-reasoning-closed";
    registerTask(sessionId, "task-r2", "msg-r2");
    const turn = createDispatcher(sessionId, "task-r2", "msg-r2");

    await turn.replyOptions.onReasoningStream({ text: "思考内容" });
    // 正文段开始（思考→正文切换）：思考段仍未闭合（SDK 未发 thinking_end
    // 的防御路径）→ 切换前以旧 id 补收尾帧
    await turn.replyOptions.onPartialReply({ text: "正文段" });
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    // 思考随即结束（无新增量）：分段已在切换时闭合，不再以新 id 补空标记帧
    await turn.replyOptions.onReasoningEnd();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const closeFrames = mocks.sendReasoningTextUpdate.mock.calls
      .map(([params]) => params)
      .filter((params) => params.lastChunk === true);
    expect(closeFrames).toHaveLength(1);
    expect(closeFrames[0]).toMatchObject({ text: "思考内容", isReasoningFinished: false });
  });

  it("body round gets a paired status card; open card carries closed reasoning slots (think+body, no tools)", async () => {
    const sessionId = "sess-think-body-same-slot";
    registerTask(sessionId, "task-tb", "msg-tb");
    const turn = createDispatcher(sessionId, "task-tb", "msg-tb");

    // 思考块 pin 在 seq=1（起始卡槽位）→ thinking_end 收尾（登记为已闭合
    // 思考块）；正文经思考→正文切换推进到 seq=2，open 卡直接认领该槽位
    await turn.replyOptions.onReasoningStream({ text: "思考内容" });
    await turn.replyOptions.onReasoningEnd();
    expect(peekReasoningSegmentSeq("task-tb")).toBe(1);
    await turn.replyOptions.onPartialReply({ text: "正文" });
    // 核心断言：最后一轮思考与正文（含其 open 卡）的 taskUniqIndexId 不同
    expect(getCurrentStatusCardSeq("task-tb")).toBe(2);
    await turn.dispatcher.deliver({ text: "正文" }, { kind: "final" });
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const cards = mocks.sendExecuteStatusCard.mock.calls.map(([params]) => params);
    // open 卡：正文首帧之前下发，text=生成回复，isFinal=false，
    // thinkIndex 携带已闭合思考块槽位（思考块 seq=1）
    const openCards = cards.filter((p) => p.text === "生成回复");
    expect(openCards).toHaveLength(1);
    expect(openCards[0]).toMatchObject({ isFinal: false, taskUniqIndexId: 2, thinkIndex: ["1"] });
    // open 卡必须排在首个正文帧之前
    const firstBodyIdx = mocks.sendA2AResponse.mock.calls.findIndex(
      ([params]) => (params.text ?? "").length > 0,
    );
    expect(firstBodyIdx).toBeGreaterThanOrEqual(0);
    expect(mocks.sendExecuteStatusCard.mock.invocationCallOrder[cards.indexOf(openCards[0])]).toBeLessThan(
      mocks.sendA2AResponse.mock.invocationCallOrder[firstBodyIdx],
    );
    // 末轮正文的 close 卡由终态序列补发：同 index，isFinal=true，thinkIndex
    // 增量迁移 open 卡携带值（仅已闭合思考块 seq=1），不携带本完成轮正文
    // 槽位（最后一轮正文保持展开，不被折叠）
    const closeCards = cards.filter((p) => p.text === "生成回复已完成");
    expect(closeCards).toHaveLength(1);
    expect(closeCards[0]).toMatchObject({ isFinal: true, taskUniqIndexId: 2, thinkIndex: ["1"] });
    // 终态汇总状态卡已下线：不再发送"任务处理已完成" status 卡
    expect(cards.filter((p) => p.text === "任务处理已完成")).toHaveLength(0);
  });

  it("per-round paired cards carry thinkIndex across rounds; summary card stays clean", async () => {
    const sessionId = "sess-think-index";
    registerTask(sessionId, "task-t", "msg-t");
    const turn = createDispatcher(sessionId, "task-t", "msg-t");

    // 思考块一（seq=1 —— 起始卡槽位）→ thinking_end 收尾
    await turn.replyOptions.onReasoningStream({ text: "思考块一" });
    await turn.replyOptions.onReasoningEnd();
    // 正文段一：思考→正文切换推进到 seq=2，open 卡认领该槽（thinkIndex=["1"]），
    // 正文段一与 open 卡同槽（seq=2）
    await turn.replyOptions.onPartialReply({ text: "正文段一" });
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();
    // 工具边界：正文段一冲刷，轮换后再推进 → seq=3
    await rotateStreamingTextSegment({ config: {} as never, sessionId, taskId: "task-t", messageId: "msg-t" });

    // 两张工具状态卡推进 seq 到 4、5 —— 思考块二落到 seq=5
    nextStatusCardSeq("task-t");
    nextStatusCardSeq("task-t");

    // 思考块二（seq=5）→ thinking_end 收尾
    await turn.replyOptions.onReasoningStream({ text: "思考块一思考块二" });
    await turn.replyOptions.onReasoningEnd();

    // 再一张状态卡推进到 6
    nextStatusCardSeq("task-t");

    // 正文段二：思考→正文切换推进到 seq=7，open 卡二认领（thinkIndex=["1","5"]）；
    // 正文段一的 close 卡随之下发（index=2，thinkIndex=已闭合思考块+完成轮正文）
    await turn.replyOptions.onPartialReply({ text: "正文" });
    await turn.dispatcher.deliver({ text: "正文" }, { kind: "final" });
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const cards = mocks.sendExecuteStatusCard.mock.calls.map(([params]) => params);
    const openCards = cards.filter((p) => p.text === "生成回复");
    const closeCards = cards.filter((p) => p.text === "生成回复已完成");

    // 两轮正文各一张 open 卡：思考块槽位全量快照逐轮累积
    expect(openCards).toHaveLength(2);
    expect(openCards[0]).toMatchObject({ isFinal: false, taskUniqIndexId: 2, thinkIndex: ["1"] });
    expect(openCards[1]).toMatchObject({ isFinal: false, taskUniqIndexId: 7, thinkIndex: ["1", "5"] });

    // close 卡两张：段一的由下一轮正文开始触发（thinkIndex=已闭合思考块
    // 槽位+完成轮正文槽位，轮中折叠完成轮正文），末轮的由终态序列补发
    // （增量迁移 open 卡二携带的 ["1","5"]，不携带本完成轮正文槽位 ——
    // 最后一轮正文保持展开）
    expect(closeCards).toHaveLength(2);
    expect(closeCards[0]).toMatchObject({ isFinal: true, taskUniqIndexId: 2, thinkIndex: ["1", "2", "5"] });
    expect(closeCards[1]).toMatchObject({ isFinal: true, taskUniqIndexId: 7, thinkIndex: ["1", "5"] });

    // 时序：open 卡二先于段一的 close 卡（"下一个正文发送开始之后"），
    // 两者都排在正文段二首帧之前
    const open2CallIdx = cards.indexOf(openCards[1]);
    const close1CallIdx = cards.indexOf(closeCards[0]);
    expect(mocks.sendExecuteStatusCard.mock.invocationCallOrder[open2CallIdx]).toBeLessThan(
      mocks.sendExecuteStatusCard.mock.invocationCallOrder[close1CallIdx],
    );

    // 汇总状态卡已下线：不再发送"任务处理已完成" status 卡
    expect(cards.filter((p) => p.text === "任务处理已完成")).toHaveLength(0);
  });

  it("closes the current body round promptly at body→thinking switch", async () => {
    const sessionId = "sess-switch-close";
    registerTask(sessionId, "task-sw", "msg-sw");
    const turn = createDispatcher(sessionId, "task-sw", "msg-sw");

    // 思考块一（seq=1）→ thinking_end 收尾（登记已闭合思考块 "1"）
    await turn.replyOptions.onReasoningStream({ text: "思考块一" });
    await turn.replyOptions.onReasoningEnd();
    // 正文段一：思考→正文切换推进到 seq=2，open 卡认领（thinkIndex=["1"]）
    await turn.replyOptions.onPartialReply({ text: "正文段一" });
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();
    // 正文→思考切换（思考块二开始）：当前正文轮次应立即补发 close 卡，
    // 不等下一轮正文 open 卡 —— thinkIndex=已闭合思考块 ["1"] + 完成轮
    // 正文槽位 2
    await turn.replyOptions.onReasoningStream({ text: "思考块二" });
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const closeCards = mocks.sendExecuteStatusCard.mock.calls
      .map(([params]) => params)
      .filter((p) => p.text === "生成回复已完成");
    expect(closeCards).toHaveLength(1);
    expect(closeCards[0]).toMatchObject({
      isFinal: true,
      taskUniqIndexId: 2,
      thinkIndex: ["1", "2"],
    });

    // 思考块二（seq=3）→ thinking_end 收尾；正文段二 open 卡不再重复补发
    // 段一的 close 卡（已在切换点消费）；终态序列补发段二 close 卡 ——
    // 仅已闭合思考块 ["1","3"]，末轮正文保持展开
    await turn.replyOptions.onReasoningEnd();
    await turn.replyOptions.onPartialReply({ text: "正文段二" });
    await turn.dispatcher.deliver({ text: "正文段二" }, { kind: "final" });
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const allCloseCards = mocks.sendExecuteStatusCard.mock.calls
      .map(([params]) => params)
      .filter((p) => p.text === "生成回复已完成");
    expect(allCloseCards).toHaveLength(2);
    expect(allCloseCards[0]).toMatchObject({ taskUniqIndexId: 2, thinkIndex: ["1", "2"] });
    expect(allCloseCards[1]).toMatchObject({ isFinal: true, thinkIndex: ["1", "3"] });
  });

  it("wraps session write lock errors in the response body", async () => {
    const sessionId = "sess-lock-deliver";
    registerTask(sessionId, "task-lock", "msg-lock");
    const turn = createDispatcher(sessionId, "task-lock", "msg-lock");

    await turn.dispatcher.deliver({
      text: "SessionWriteLockTimeoutError: session file locked (timeout 60000ms): pid=885 alive=true /tmp/session.jsonl.lock",
      isError: true,
    }, { kind: "final" });
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const finalCalls = mocks.sendA2AResponse.mock.calls
      .map(([params]) => params)
      .filter((params) => params.final === true);
    expect(finalCalls).toHaveLength(1);
    expect(finalCalls[0]).toMatchObject({
      text: LOCK_FAILURE_REPLY,
      append: false,
      final: true,
    });
  });

  it("does not rewrite a normal answer that mentions a lock error", async () => {
    const sessionId = "sess-lock-normal-answer";
    registerTask(sessionId, "task-normal", "msg-normal");
    const turn = createDispatcher(sessionId, "task-normal", "msg-normal");
    const answer = "SessionWriteLockTimeoutError 表示会话写锁等待超时，可以从并发任务入手排查。";

    await turn.dispatcher.deliver({ text: answer }, { kind: "final" });
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const finalCalls = mocks.sendA2AResponse.mock.calls
      .map(([params]) => params)
      .filter((params) => params.final === true);
    expect(finalCalls).toHaveLength(1);
    expect(finalCalls[0].text).toBe(answer);
  });

  it("wraps onError lock failures without changing A2A status updates", async () => {
    const sessionId = "sess-lock-on-error";
    registerTask(sessionId, "task-error", "msg-error");
    const turn = createDispatcher(sessionId, "task-error", "msg-error");

    await turn.dispatcher.onError(
      new Error("SessionWriteLockTimeoutError: session file locked (timeout 60000ms)"),
      { kind: "run" },
    );
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const failureFinal = mocks.sendA2AResponse.mock.calls
      .map(([params]) => params)
      .find((params) => params.errorCode === 99921111);
    expect(failureFinal).toMatchObject({
      text: LOCK_FAILURE_REPLY,
      append: false,
      final: true,
      errorMessage: "任务执行异常，请重试",
    });
    expect(mocks.sendStatusUpdate.mock.calls.map(([params]) => ({
      text: params.text,
      state: params.state,
    }))).toEqual([
      { text: "处理失败，请稍后重试", state: "failed" },
      { text: "任务处理中断了", state: "failed" },
    ]);
  });

  it("sends the lock reply after a real lifecycle error without an onError callback", async () => {
    const sessionId = "sess-real-lock-lifecycle";
    const taskId = "task-real-lock-lifecycle";
    const messageId = "msg-real-lock-lifecycle";
    const sessionKey = "agent:main:direct:sess-real-lock-lifecycle";
    bindSessionKey(sessionKey, sessionId, taskId, messageId);
    registerTask(sessionId, taskId, messageId);
    const turn = createDispatcher(sessionId, taskId, messageId, sessionKey);

    // xdy-lock.log 2026-12-03T12:02:26：OpenClaw 只发 lifecycle error 后抛出，
    // dispatcher.onError 不会收到该 agent 运行错误。
    expect(noteLockFailureLifecycleEvent({
      runId: "run-real-lock",
      sessionKey,
      stream: "lifecycle",
      data: {
        phase: "error",
        error: "session file locked (timeout 60000ms): pid=877 alive=true ageMs=75441 /home/sandbox/.openclaw/agents/main/sessions/ae33af88-07d6-41f5-833a-b493521b4f2b.jsonl.lock",
      },
    })).toBe(true);
    // 真实 Channel 日志随后收到的是 110 字符的通用错误正文，而非锁错误原文。
    await turn.dispatcher.deliver({
      text: "⚠️ Something went wrong while processing your request. Please try again, or use /new to start a fresh session.",
    }, { kind: "final" });
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const finalCalls = mocks.sendA2AResponse.mock.calls
      .map(([params]) => params)
      .filter((params) => params.final === true);
    expect(finalCalls).toHaveLength(1);
    expect(finalCalls[0]).toMatchObject({
      sessionId,
      taskId,
      messageId,
      text: LOCK_FAILURE_REPLY,
      append: false,
      final: true,
    });
    expect(mocks.sendStatusUpdate).not.toHaveBeenCalled();
  });

  it("keeps earlier model progress out of the high-version terminal frame", async () => {
    const sessionId = "sess-final-canonical-only";
    registerTask(sessionId, "task-final", "msg-final");
    const turn = createDispatcher(sessionId, "task-final", "msg-final");

    await turn.replyOptions.onPartialReply({ text: "过程段A" });
    await turn.replyOptions.onPartialReply({ text: "过程段B" });
    const assembler = getOrCreateSession(sessionId).assembler;
    if (!assembler) throw new Error("expected an active assembler");
    assembler.injectArtifact("<card/>");
    await turn.dispatcher.deliver({ text: "最终答案" }, { kind: "final" });
    await turn.dispatcher.onIdle();
    await getOrCreateSession(sessionId).outboundQueue.whenIdle();

    const finalCalls = mocks.sendA2AResponse.mock.calls
      .map(([params]) => params)
      .filter((params) => params.final === true);
    expect(finalCalls).toHaveLength(1);
    expect(finalCalls[0]).toMatchObject({
      text: "最终答案\n<card/>",
      append: false,
      lastChunk: true,
    });
    expect(finalCalls[0].text).not.toContain("过程段");
  });
});
