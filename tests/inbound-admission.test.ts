import { describe, expect, it, vi } from "vitest";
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

  it("keeps only the newest waiting user turn and evicts older turns once", async () => {
    const queue = createInboundAdmissionQueue();
    const current = deferred();
    const order: string[] = [];
    const evicted: string[] = [];
    const first = queue.enqueue("a", async () => {
      order.push("current");
      await current.promise;
    });
    const old = queue.enqueue("a", async () => { order.push("old"); }, true, {
      taskId: "task-old",
      onEvict: () => { evicted.push("old"); },
    });
    const middle = queue.enqueue("a", async () => { order.push("middle"); }, true, {
      taskId: "task-middle",
      onEvict: () => { evicted.push("middle"); },
    });
    const latest = queue.enqueue("a", async () => { order.push("latest"); }, true, {
      taskId: "task-latest",
      onEvict: () => { evicted.push("latest"); },
    });

    await Promise.all([old, middle]);
    expect(evicted).toEqual(["old", "middle"]);
    expect(order).toEqual(["current"]);
    expect(queue.hasBarrier("a")).toBe(true); // current + latest, evicted barriers released

    current.resolve();
    await Promise.all([first, latest]);
    expect(order).toEqual(["current", "latest"]);
    expect(evicted).toEqual(["old", "middle"]);
    expect(queue.hasQueued("a")).toBe(false);
    expect(queue.hasBarrier("a")).toBe(false);
  });

  it("does not emit an eviction callback when tasks/cancel targeted the queued task", async () => {
    const queue = createInboundAdmissionQueue();
    const current = deferred();
    const onEvict = vi.fn();
    const first = queue.enqueue("a", async () => { await current.promise; });
    const canceled = queue.enqueue("a", async () => {}, true, {
      taskId: "task-canceled",
      onEvict,
    });
    queue.markCanceled("a", "task-canceled");
    const latest = queue.enqueue("a", async () => {}, true, {
      taskId: "task-latest",
    });

    await canceled;
    expect(onEvict).not.toHaveBeenCalled();
    current.resolve();
    await Promise.all([first, latest]);
  });

  it("keeps a queued control barrier ordered while replacing waiting user turns", async () => {
    const queue = createInboundAdmissionQueue();
    const current = deferred();
    const order: string[] = [];
    const first = queue.enqueue("a", async () => {
      order.push("current");
      await current.promise;
    });
    const reset = queue.enqueue("a", async () => { order.push("reset"); }, true);
    const old = queue.enqueue("a", async () => { order.push("old"); }, true, {
      taskId: "task-old",
    });
    const latest = queue.enqueue("a", async () => { order.push("latest"); }, true, {
      taskId: "task-latest",
    });

    await old;
    current.resolve();
    await Promise.all([first, reset, latest]);
    expect(order).toEqual(["current", "reset", "latest"]);
  });
});
