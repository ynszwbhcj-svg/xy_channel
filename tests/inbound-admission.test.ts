import { describe, expect, it } from "vitest";
import { createInboundAdmissionQueue } from "../src/dispatch/inbound-admission.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("image/model turn admission", () => {
  it("keeps image then text in order without blocking another session", async () => {
    const queue = createInboundAdmissionQueue();
    const current = deferred();
    const image = deferred();
    const order: string[] = [];
    const first = queue.enqueue("a", async () => { order.push("current"); await current.promise; });
    expect(queue.hasBarrier("a")).toBe(false); // normal text steer remains possible
    const second = queue.enqueue("a", async () => { order.push("image"); await image.promise; }, true);
    expect(queue.hasBarrier("a")).toBe(true); // set synchronously, before image starts
    const third = queue.enqueue("a", async () => { order.push("text"); }, true);
    await queue.enqueue("b", async () => { order.push("other-session"); });
    expect(order).toEqual(["current", "other-session"]);
    current.resolve();
    await first;
    await Promise.resolve();
    expect(order).toEqual(["current", "other-session", "image"]);
    expect(queue.hasBarrier("a")).toBe(true);
    image.resolve();
    await Promise.all([second, third]);
    expect(order).toEqual(["current", "other-session", "image", "text"]);
    expect(queue.hasBarrier("a")).toBe(false);
    expect(queue.hasQueued("a")).toBe(false);
  });

  it("releases barriers after a failed turn and admits the next request", async () => {
    const queue = createInboundAdmissionQueue();
    const failed = queue.enqueue("a", async () => { throw new Error("invalid image"); }, true);
    const next = queue.enqueue("a", async () => {}, true);
    await expect(failed).rejects.toThrow("invalid image");
    await next;
    expect(queue.hasQueued("a")).toBe(false);
  });

  it("tracks queued message identities by taskId until each task starts", async () => {
    const queue = createInboundAdmissionQueue();
    const running = deferred();
    const first = queue.enqueue("a", async () => { await running.promise; }, false,
      { taskId: "task-first", messageId: "message-first" });
    const second = queue.enqueue("a", async () => {}, false,
      { taskId: "task-second", messageId: "message-second" });

    expect(queue.queuedMessages("a").map((entry) => entry.taskId)).toEqual(["task-first", "task-second"]);
    await Promise.resolve();
    expect(queue.queuedMessages("a").map((entry) => entry.taskId)).toEqual(["task-second"]);

    running.resolve();
    await Promise.all([first, second]);
    expect(queue.queuedMessages("a")).toEqual([]);
  });
});

describe("queued message metadata", () => {
  const flush = () => new Promise<void>((done) => setImmediate(done));

  it("registers metas FIFO and removes each entry when its task starts", async () => {
    const queue = createInboundAdmissionQueue();
    const first = deferred();
    const second = deferred();
    const order: string[] = [];
    const p1 = queue.enqueue("a", async () => { order.push("one"); await first.promise; }, false,
      { taskId: "t1", messageId: "m1", isLegacy: false });
    const p2 = queue.enqueue("a", async () => { order.push("two"); await second.promise; }, false,
      { taskId: "t2", messageId: "m2", isLegacy: true });

    // 同步视角：两条都已登记（首个任务的包装器尚未进入微任务执行）
    expect(queue.queuedMessages("a")).toEqual([
      { taskId: "t1", messageId: "m1", isLegacy: false },
      { taskId: "t2", messageId: "m2", isLegacy: true },
    ]);

    await flush();
    expect(order).toEqual(["one"]);
    // 第一条开始执行即出队；第二条仍在排队
    expect(queue.queuedMessages("a")).toEqual([
      { taskId: "t2", messageId: "m2", isLegacy: true },
    ]);

    first.resolve();
    await p1;
    await flush();
    expect(order).toEqual(["one", "two"]);
    expect(queue.queuedMessages("a")).toEqual([]);
    second.resolve();
    await p2;
  });

  it("keeps meta registered while the task is blocked behind a running one", async () => {
    const queue = createInboundAdmissionQueue();
    const running = deferred();
    const p1 = queue.enqueue("a", async () => { await running.promise; }, false,
      { taskId: "t1", messageId: "m1", isLegacy: false });
    const p2 = queue.enqueue("a", async () => {}, false,
      { taskId: "t2", messageId: "m2", isLegacy: true });
    await flush();
    // t1 在跑（已出队），t2 在等（仍登记）—— 这正是排队保活要覆盖的集合
    expect(queue.queuedMessages("a").map(m => m.taskId)).toEqual(["t2"]);
    running.resolve();
    await Promise.all([p1, p2]);
    expect(queue.queuedMessages("a")).toEqual([]);
  });

  it("omits metadata-less tasks and clear() wipes queued metadata", async () => {
    const queue = createInboundAdmissionQueue();
    const gate = deferred();
    const p = queue.enqueue("a", async () => { await gate.promise; });
    await flush();
    expect(queue.queuedMessages("a")).toEqual([]);
    gate.resolve();
    await p;

    queue.enqueue("a", async () => {}, false, { taskId: "t3", messageId: "m3", isLegacy: false });
    expect(queue.queuedMessages("a").length).toBe(1);
    queue.clear();
    expect(queue.queuedMessages("a")).toEqual([]);
  });
});
