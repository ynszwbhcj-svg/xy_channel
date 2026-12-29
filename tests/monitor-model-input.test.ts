import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  ws: null as any,
  active: new Set<string>(),
  currentTask: new Map<string, string>(),
  canceledTasks: new Set<string>(),
  handle: vi.fn(),
  sendA2AResponse: vi.fn(),
  sendTasksCancelResponse: vi.fn(),
}));
vi.mock("../src/transport/client.js", () => ({
  getXYWebSocketManager: () => mocks.ws,
  diagnoseAllManagers: vi.fn(), cleanupOrphanConnections: vi.fn(), removeXYWebSocketManager: vi.fn(),
}));
vi.mock("../src/config.js", () => ({ resolveXYConfig: () => ({ enabled: true }) }));
vi.mock("../src/dispatch/bot.js", () => ({ handleXYMessage: mocks.handle }));
vi.mock("../src/conversation/conversation-manager.js", () => ({
  hasActiveTask: (sessionId: string) => mocks.active.has(sessionId), listActiveTaskBindings: () => [],
  getCurrentDispatchTaskId: () => null,
  getCurrentTaskId: (sessionId: string) => mocks.currentTask.get(sessionId) ?? null,
  isTurnCanceled: (_sessionId: string, taskId: string) => mocks.canceledTasks.has(taskId),
}));
vi.mock("../src/formatter.js", () => ({
  sendA2AResponse: mocks.sendA2AResponse,
  sendTasksCancelResponse: mocks.sendTasksCancelResponse,
  sendFileArtifacts: vi.fn(),
  sendDisplayTaskCardData: vi.fn(async () => {}),
}));
vi.mock("../src/legacy/formatter.js", () => ({ sendStatusUpdate: vi.fn(async () => {}) }));
vi.mock("../src/trigger-handler.js", () => ({ handleTriggerEvent: vi.fn() }));
vi.mock("../src/self-evolution-handler.js", () => ({ handleSelfEvolutionEvent: vi.fn(), handleSelfEvolutionStateGetEvent: vi.fn() }));
vi.mock("../src/login-token-handler.js", () => ({ handleLoginTokenEvent: vi.fn() }));
vi.mock("../src/cron-query-handler.js", () => ({ handleCronQueryEvent: vi.fn() }));
vi.mock("../src/memory-query-handler.js", () => ({ handleMemoryQueryEvent: vi.fn() }));
vi.mock("../src/update-task-conv-id-handler.js", () => ({ handleUpdateTaskConvIdEvent: vi.fn() }));
vi.mock("../src/dispatch/reply-dispatcher.js", () => ({ cleanupStaleTempFiles: vi.fn() }));
vi.mock("../src/utils/logger.js", () => ({ logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), withContext: () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() }) } }));

import { monitorXYProvider } from "../src/dispatch/monitor.js";
import { sendStatusUpdate as legacySendStatusUpdate } from "../src/legacy/formatter.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function drain() { for (let i = 0; i < 25; i++) await Promise.resolve(); }
function message(id: string, input: unknown = ["text", "image"], options: { session?: string; image?: boolean; model?: string; deviceType?: string } = {}) {
  const sessionId = options.session ?? "a";
  return {
    jsonrpc: "2.0", method: "tasks/send", id,
    params: { sessionId, id: `task-${id}`, message: { parts: [
      { kind: "text", text: id },
      { kind: "data", data: { variables: {
        clientVariables: { modelName: options.model ?? "Vision", modelInput: input },
        systemVariables: { device_type: options.deviceType },
      } } },
      ...(options.image ? [{ kind: "file", file: { name: "picture.png", mimeType: "image/png", uri: "https://image.invalid/picture.png" } }] : []),
    ] } },
  };
}

describe("monitor multimodal admission", () => {
  let controller: AbortController;
  let running: Promise<void>;
  const gates = new Map<string, ReturnType<typeof deferred>>();
  const keepActive = new Set<string>();
  const rejected = new Set<string>();

  beforeEach(() => {
    mocks.active.clear();
    mocks.currentTask.clear();
    mocks.canceledTasks.clear();
    gates.clear();
    keepActive.clear();
    rejected.clear();
    mocks.ws = Object.assign(new EventEmitter(), {
      connect: vi.fn(async () => {}), disconnect: vi.fn(), setHealthEventCallback: vi.fn(),
    });
    mocks.handle.mockReset();
    mocks.sendA2AResponse.mockReset();
    mocks.sendA2AResponse.mockResolvedValue(undefined);
    mocks.sendTasksCancelResponse.mockReset();
    mocks.sendTasksCancelResponse.mockResolvedValue(undefined);
    mocks.handle.mockImplementation(async ({ message: msg, forceNewTurn, onTurnAdmitted }) => {
      if (msg.method === "tasks/send") {
        mocks.currentTask.set(msg.params.sessionId, msg.params.id);
        if (rejected.has(msg.id)) return; // e.g. image failed validation before dispatch
        if (!mocks.active.has(msg.params.sessionId) || forceNewTurn) onTurnAdmitted?.();
        mocks.active.add(msg.params.sessionId);
        const gate = gates.get(msg.id);
        if (gate) {
          await gate.promise;
          if (!keepActive.has(msg.id)) mocks.active.delete(msg.params.sessionId);
        }
      }
    });
    controller = new AbortController();
    running = monitorXYProvider({ config: { messages: { queue: { mode: "steer" } } }, abortSignal: controller.signal });
  });
  afterEach(async () => {
    for (const gate of gates.values()) gate.resolve();
    await drain();
    controller.abort();
    await running;
  });
  function emit(msg: ReturnType<typeof message> | any) {
    mocks.ws.emit("message", msg, msg.params?.sessionId ?? msg.sessionId, "test-server");
  }
  function ids() { return mocks.handle.mock.calls.map(([params]) => params.message.id); }

  it("preserves same-model text steer and replaces a queued image with later text", async () => {
    gates.set("first", deferred());
    gates.set("image", deferred());
    emit(message("first"));
    await drain();
    emit(message("steer"));
    await drain();
    expect(ids()).toEqual(["first", "steer"]);
    expect(mocks.handle.mock.calls[1][0].forceNewTurn).toBe(false);

    emit(message("image", ["text", "image"], { image: true }));
    emit(message("after-image"));
    emit(message("other-session", ["text"], { session: "b" }));
    await drain();
    expect(ids()).toEqual(["first", "steer", "other-session"]);
    gates.get("first")!.resolve();
    await drain();
    expect(ids()).toEqual(["first", "steer", "other-session", "after-image"]);
    expect(mocks.handle.mock.calls[3][0].forceNewTurn).toBe(true);
  });

  it("queues a canceled owner's next query with latest-wins until the old turn settles", async () => {
    gates.set("first", deferred());
    emit(message("first", ["text"]));
    await drain();
    mocks.canceledTasks.add("task-first");

    emit(message("old", ["text"]));
    emit(message("latest", ["text"]));
    await drain();

    expect(ids()).toEqual(["first"]);
    expect(mocks.sendA2AResponse).toHaveBeenCalledTimes(1);
    expect(mocks.sendA2AResponse).toHaveBeenCalledWith(expect.objectContaining({
      taskId: "task-old",
      final: true,
      text: "",
    }));

    gates.get("first")!.resolve();
    await drain();

    expect(ids()).toEqual(["first", "latest"]);
    expect(mocks.handle.mock.calls[1][0].forceNewTurn).toBe(true);
    expect(mocks.sendA2AResponse).toHaveBeenCalledTimes(1);
  });

  it.each([
    [["text"], "Vision"],
    [undefined, "Vision"],
    [["text", "image"], "DifferentModel"],
  ])("isolates model/capability switch %j/%s from the active run", async (input, selectedModel) => {
    gates.set("first", deferred());
    emit(message("first"));
    await drain();
    const changed = message("changed", input, { model: selectedModel });
    if (input === undefined) delete changed.params.message.parts[1].data.variables.clientVariables.modelInput;
    emit(changed);
    await drain();
    expect(ids()).toEqual(["first"]);
    gates.get("first")!.resolve();
    await drain();
    expect(ids()).toEqual(["first", "changed"]);
    expect(mocks.handle.mock.calls[1][0].forceNewTurn).toBe(true);
  });

  it.each([
    ["phone", "2in1"],
    ["phone", "winpc"],
    ["winpc", "phone"],
  ])("allows text steer from %s to %s while the original run is active", async (from, to) => {
    gates.set("first", deferred());
    emit(message("first", ["text"], { deviceType: from }));
    await drain();
    emit(message("next", ["text"], { deviceType: to }));
    await drain();
    expect(ids()).toEqual(["first", "next"]);
    expect(mocks.handle.mock.calls[1][0].forceNewTurn).toBe(false);
    gates.get("first")!.resolve();
    await drain();
  });

  it.each([undefined, "unknown-client"])("isolates phone from an unrecognized target %s", async deviceType => {
    gates.set("first", deferred());
    emit(message("first", ["text"], { deviceType: "phone" }));
    await drain();
    emit(message("next", ["text"], { deviceType }));
    await drain();
    expect(ids()).toEqual(["first"]);
    gates.get("first")!.resolve();
    await drain();
    expect(mocks.handle.mock.calls[1][0].forceNewTurn).toBe(true);
  });

  it("does not let a later text message pass a queued reset; cancel stays immediate", async () => {
    gates.set("first", deferred());
    emit(message("first"));
    await drain();
    emit({ method: "clearContext", id: "reset", sessionId: "a" });
    emit(message("after-reset"));
    emit({ method: "tasks/cancel", id: "cancel", sessionId: "a" });
    await drain();
    expect(ids()).toEqual(["first", "cancel"]);
    gates.get("first")!.resolve();
    await drain();
    expect(ids()).toEqual(["first", "cancel", "reset", "after-reset"]);
  });

  it("does not publish rejected image capabilities over an existing waiting task", async () => {
    gates.set("first", deferred());
    keepActive.add("first");
    rejected.add("bad-image");
    emit(message("first", ["text"]));
    await drain();
    emit(message("bad-image", ["text", "image"], { image: true }));
    gates.get("first")!.resolve();
    await drain();
    emit(message("native-text"));
    await drain();
    expect(ids()).toEqual(["first", "bad-image", "native-text"]);
    expect(mocks.handle.mock.calls[2][0].forceNewTurn).toBe(true);
  });

  it("keeps A2A conversations separate when they share a transport session", async () => {
    gates.set("a-first", deferred());
    gates.set("b-first", deferred());
    mocks.ws.emit("message", message("a-first", ["text"], { session: "a", model: "Text" }), "shared-socket", "server");
    mocks.ws.emit("message", message("b-first", ["text", "image"], { session: "b" }), "shared-socket", "server");
    await drain();
    expect(ids()).toEqual(["a-first", "b-first"]);
    mocks.ws.emit("message", message("a-steer", ["text"], { session: "a", model: "Text" }), "shared-socket", "server");
    mocks.ws.emit("message", message("b-steer", ["text", "image"], { session: "b" }), "shared-socket", "server");
    await drain();
    expect(ids()).toEqual(["a-first", "b-first", "a-steer", "b-steer"]);
    for (const [params] of mocks.handle.mock.calls) {
      expect(params.webSocketSessionId).toBe("shared-socket");
      expect(params.forceNewTurn).toBe(false);
    }
  });

  it("sends exactly one empty final when a waiting turn is evicted without cancel", async () => {
    gates.set("first", deferred());
    emit(message("first"));
    await drain();
    emit(message("old", ["text", "image"], { image: true }));
    emit(message("latest"));
    await drain();

    expect(ids()).toEqual(["first"]);
    expect(mocks.sendA2AResponse).toHaveBeenCalledTimes(1);
    expect(mocks.sendA2AResponse).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "a",
      taskId: "task-old",
      messageId: "old",
      text: "",
      append: true,
      final: true,
    }));

    gates.get("first")!.resolve();
    await drain();
    expect(ids()).toEqual(["first", "latest"]);
    expect(mocks.sendA2AResponse).toHaveBeenCalledTimes(1);
  });

  it("does not add an eviction final when tasks/cancel already targeted the waiting turn", async () => {
    gates.set("first", deferred());
    emit(message("first"));
    await drain();
    emit(message("old", ["text", "image"], { image: true }));
    emit({
      method: "tasks/cancel",
      id: "cancel-old",
      params: { sessionId: "a", id: "task-old" },
    });
    emit(message("latest"));
    await drain();

    expect(ids()).toEqual(["first"]);
    expect(mocks.sendTasksCancelResponse).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "a",
      taskId: "task-old",
      messageId: "cancel-old",
    }));
    expect(mocks.sendA2AResponse).not.toHaveBeenCalled();

    gates.get("first")!.resolve();
    await drain();
    expect(ids()).toEqual(["first", "latest"]);
    expect(mocks.sendA2AResponse).not.toHaveBeenCalled();
  });

  it("does not cancel a queued turn when the request taskId does not match its meta", async () => {
    gates.set("first", deferred());
    emit(message("first"));
    await drain();
    emit(message("old", ["text", "image"], { image: true }));
    emit({
      method: "tasks/cancel",
      id: "cancel-other",
      params: { sessionId: "a", id: "task-other" },
    });
    await drain();

    expect(ids()).toEqual(["first", "cancel-other"]);
    expect(mocks.sendTasksCancelResponse).not.toHaveBeenCalled();

    gates.get("first")!.resolve();
    await drain();
    expect(ids()).toEqual(["first", "cancel-other", "old"]);
  });

  it("does not start queued image turns after the monitor is stopped", async () => {
    gates.set("first", deferred());
    emit(message("first"));
    await drain();
    emit(message("image", ["text", "image"], { image: true }));
    controller.abort();
    await running;
    gates.get("first")!.resolve();
    await drain();
    expect(ids()).toEqual(["first"]);
  });

  it("sends a 30s keepalive round for each queued message until they start executing", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(legacySendStatusUpdate).mockClear();
      gates.set("first", deferred());
      emit(message("first"));
      await drain();
      // second 是图片消息：forceNewTurn → 入 admission 排队，启动本会话 30s 保活定时器
      emit(message("second", ["text", "image"], { image: true }));
      await drain();
      // third 入队时挤占 second：second 补空 final 并从排队登记移除，之后只对 third 发保活
      emit(message("third"));
      await drain();
      // 入队不发即时保活；第一轮在 30s 后
      expect(legacySendStatusUpdate).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(30_000);
      // 测试消息不带 app_ver/device_type → isLegacy → status-update 保活；
      // second 已被挤占移出登记，只发 third
      expect(vi.mocked(legacySendStatusUpdate).mock.calls.map(([p]) => p.taskId))
        .toEqual(["task-third"]);
      expect(vi.mocked(legacySendStatusUpdate).mock.calls.map(([p]) => p.messageId))
        .toEqual(["third"]);

      // first 完成 → second 的 wrapper 跳过（已挤占）、third 开始执行（出队）
      // → 队列排空 → 定时器自停，之后不再发
      gates.get("first")!.resolve();
      await drain();
      expect(ids()).toEqual(["first", "third"]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(vi.mocked(legacySendStatusUpdate).mock.calls.length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the fifth cross-session turn outside dispatch and sends queued keepalive", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(legacySendStatusUpdate).mockClear();
      for (const id of ["g1", "g2", "g3", "g4", "g5"]) gates.set(id, deferred());
      for (const [index, id] of ["g1", "g2", "g3", "g4", "g5"].entries()) {
        emit(message(id, ["text"], { session: `global-${index}` }));
      }
      await drain();
      expect(ids()).toEqual(["g1", "g2", "g3", "g4"]);
      expect(legacySendStatusUpdate).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(30_000);
      expect(vi.mocked(legacySendStatusUpdate).mock.calls.map(([p]) => p.taskId)).toEqual(["task-g5"]);

      gates.get("g1")!.resolve();
      await drain();
      expect(ids()).toEqual(["g1", "g2", "g3", "g4", "g5"]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(vi.mocked(legacySendStatusUpdate).mock.calls.length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
