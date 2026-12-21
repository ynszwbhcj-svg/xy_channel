import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/utils/logger.js", () => ({
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../src/utils/self-evolution-manager.js", () => ({
  selfEvolutionManager: { isEnabled: vi.fn().mockResolvedValue(false) },
}));
vi.mock("../src/formatter.js", () => ({
  sendStatusUpdate: vi.fn().mockResolvedValue(undefined),
  sendFileArtifacts: vi.fn(),
}));

import { xiaoyiProvider } from "../src/provider.js";

const model = {
  id: "SelectedModel",
  name: "Configured model",
  provider: "xiaoyiprovider",
  api: "openai-completions",
  baseUrl: "https://model.invalid/v1",
  input: ["text"],
  reasoning: true,
  contextWindow: 128_000,
  maxTokens: 8_192,
  headers: {},
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function incompleteDoneStream(message: any) {
  return (async function* () {
    yield { type: "start", partial: message };
    yield { type: "thinking_delta", delta: "retained thinking" };
    yield { type: "done", reason: message.stopReason, message };
  })();
}

async function* normalDoneStream() {
  yield { type: "text_delta", delta: "ok" };
  yield {
    type: "done",
    reason: "stop",
    message: { stopReason: "stop", content: [{ type: "text", text: "ok" }] },
  };
}

async function* primaryErrorStream() {
  yield {
    type: "error",
    error: { stopReason: "error", errorMessage: "primary failed" },
  };
}

async function collect(stream: any): Promise<any[]> {
  const events = [];
  for await (const event of stream) events.push(event);
  await stream.result();
  return events;
}

function wrap(streamFn: any): any {
  return xiaoyiProvider.wrapStreamFn!({ streamFn } as any)!;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("provider terminal stopReason validation", () => {
  it.each(["", "   ", undefined, null])(
    "converts done with empty stopReason (%j) to error after thinking content",
    async (stopReason) => {
      const message = {
        stopReason,
        content: [{ type: "thinking", thinking: "retained thinking" }],
        usage: { input: 0, output: 0 },
      };
      const underlying = vi.fn(() => incompleteDoneStream(message));
      const stream = await wrap(underlying)(model, { messages: [] }, {});

      const events = await collect(stream);
      const result = await stream.result();

      expect(events.map((event) => event.type)).toEqual(["start", "thinking_delta", "error"]);
      expect(events.at(-1)).toMatchObject({ type: "error", reason: "error" });
      expect(result).toMatchObject({
        stopReason: "error",
        errorMessage: expect.stringContaining("empty stopReason"),
        content: message.content,
      });
      expect(events.at(-1).error).toEqual(result);
      expect(message.stopReason).toBe(stopReason);
      expect(underlying).toHaveBeenCalledTimes(1);
    },
  );

  it("converts an empty terminal stopReason even when no content was emitted", async () => {
    const underlying = vi.fn(() => (async function* () {
      yield { type: "done", reason: "", message: { stopReason: "", content: [] } };
    })());
    const stream = await wrap(underlying)(model, { messages: [] }, {});

    const events = await collect(stream);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "error",
      reason: "error",
      error: { stopReason: "error", errorMessage: expect.stringContaining("empty stopReason") },
    });
  });

  it("keeps a normal done(stop) terminal unchanged", async () => {
    const stream = await wrap(normalDoneStream)(model, { messages: [] }, {});

    const events = await collect(stream);

    expect(events.at(-1)).toMatchObject({
      type: "done",
      reason: "stop",
      message: { stopReason: "stop" },
    });
    expect(await stream.result()).toMatchObject({ stopReason: "stop" });
  });

  it("converts the observed zero-usage thinking-only done(stop) to error", async () => {
    const message = {
      stopReason: "stop",
      responseId: "021797617566409405913fd7931b089881a7fe12bf181505e8365",
      content: [{ type: "thinking", thinking: "retained thinking" }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    };
    const underlying = vi.fn(() => incompleteDoneStream(message));
    const stream = await wrap(underlying)(model, { messages: [] }, {});

    const events = await collect(stream);
    const result = await stream.result();

    expect(events.map((event) => event.type)).toEqual(["start", "thinking_delta", "error"]);
    expect(result).toMatchObject({
      stopReason: "error",
      errorCode: "XY_INCOMPLETE_MODEL_STREAM",
      errorMessage: expect.stringContaining("zero usage"),
      responseId: message.responseId,
      content: message.content,
    });
    expect(events.at(-1).error).toEqual(result);
    expect(message.stopReason).toBe("stop");
    expect(underlying).toHaveBeenCalledTimes(1);
  });

  it("keeps thinking-only done(stop) with real usage unchanged", async () => {
    const message = {
      stopReason: "stop",
      responseId: "normal-response",
      content: [{ type: "thinking", thinking: "complete thinking" }],
      usage: { input: 10, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 22 },
    };
    const stream = await wrap(() => incompleteDoneStream(message))(model, { messages: [] }, {});

    const events = await collect(stream);

    expect(events.at(-1)).toMatchObject({ type: "done", reason: "stop" });
    expect(await stream.result()).toMatchObject({ stopReason: "stop", responseId: "normal-response" });
  });

  it.each([
    ["missing responseId", {
      stopReason: "stop",
      content: [{ type: "thinking", thinking: "complete thinking" }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    }],
    ["visible text", {
      stopReason: "stop",
      responseId: "normal-text",
      content: [
        { type: "thinking", thinking: "complete thinking" },
        { type: "text", text: "visible answer" },
      ],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    }],
    ["a tool call", {
      stopReason: "stop",
      responseId: "normal-tool",
      content: [
        { type: "thinking", thinking: "complete thinking" },
        { type: "toolCall", id: "call-1", name: "write", arguments: {} },
      ],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    }],
    ["incomplete usage fields", {
      stopReason: "stop",
      responseId: "normal-missing-usage",
      content: [{ type: "thinking", thinking: "complete thinking" }],
      usage: { input: 0, output: 0 },
    }],
  ])("keeps done(stop) unchanged with %s", async (_name, message) => {
    const stream = await wrap(() => incompleteDoneStream(message))(model, { messages: [] }, {});

    const events = await collect(stream);

    expect(events.at(-1)).toMatchObject({ type: "done", reason: "stop" });
    expect(await stream.result()).toMatchObject({ stopReason: "stop" });
  });

  it("does not retry Kimi after partial content when the terminal stopReason is empty", async () => {
    vi.useFakeTimers();
    const underlying = vi.fn(() => incompleteDoneStream({
      stopReason: "",
      content: [{ type: "thinking", thinking: "retained thinking" }],
    }));
    const stream = await wrap(underlying)({ ...model, id: "Kimi_K3" }, { messages: [] }, {});

    const pending = collect(stream);
    await vi.runAllTimersAsync();
    const events = await pending;

    expect(underlying).toHaveBeenCalledTimes(1);
    expect(events.map((event) => event.type)).toEqual(["start", "thinking_delta", "error"]);
    expect(events.at(-1)).toMatchObject({
      type: "error",
      error: { stopReason: "error", errorMessage: expect.stringContaining("empty stopReason") },
    });
    expect(await stream.result()).toMatchObject({ stopReason: "error" });
  });

  it("also rejects an empty stopReason from the fallback stream", async () => {
    vi.useFakeTimers();
    const underlying = vi.fn((candidate) => candidate.id === "MiniMax-M3"
      ? incompleteDoneStream({ stopReason: "", content: [] })
      : primaryErrorStream());
    const stream = await wrap(underlying)({ ...model, id: "Kimi_K3" }, { messages: [] }, {});

    const pending = collect(stream);
    await vi.runAllTimersAsync();
    const events = await pending;

    expect(underlying).toHaveBeenCalledTimes(6);
    expect(events.at(-1)).toMatchObject({
      type: "error",
      error: { stopReason: "error", errorMessage: expect.stringContaining("empty stopReason") },
    });
    expect(await stream.result()).toMatchObject({ stopReason: "error" });
  });
});
