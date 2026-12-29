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
} as any;

function wrap(streamFn: any): any {
  return xiaoyiProvider.wrapStreamFn!({ streamFn } as any)!;
}

async function* retryableErrorStream() {
  yield {
    type: "error",
    error: {
      stopReason: "error",
      errorMessage: "现在访问有点拥挤，稍等一下再试会更顺畅哦～",
    },
  };
}

async function* normalDoneStream() {
  yield { type: "text_delta", delta: "ok" };
  yield {
    type: "done",
    reason: "stop",
    message: { stopReason: "stop", content: [{ type: "text", text: "ok" }] },
  };
}

async function collect(stream: any): Promise<any[]> {
  const events = [];
  for await (const event of stream) events.push(event);
  await stream.result();
  return events;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("provider retry cancellation", () => {
  it("aborts retry backoff without issuing another model request", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let notifyFirstAttempt!: () => void;
    const firstAttempt = new Promise<void>((resolve) => {
      notifyFirstAttempt = resolve;
    });
    const underlying = vi.fn(() => {
      notifyFirstAttempt();
      return retryableErrorStream();
    });
    const stream = await wrap(underlying)(model, { messages: [] }, {
      signal: controller.signal,
    });

    const pending = collect(stream);
    await firstAttempt;
    controller.abort();
    // The unpatched wrapper sleeps through cancellation and performs all five
    // attempts. Advancing timers makes that old failure quick and deterministic.
    await vi.runAllTimersAsync();
    const events = await pending;

    expect(underlying).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toMatchObject({
      type: "error",
      error: { stopReason: "error", errorMessage: "Request was aborted" },
    });
    expect(await stream.result()).toMatchObject({
      stopReason: "error",
      errorMessage: "Request was aborted",
    });
  });

  it("keeps ordinary retry behavior when the signal is not aborted", async () => {
    vi.useFakeTimers();
    const underlying = vi.fn()
      .mockImplementationOnce(() => retryableErrorStream())
      .mockImplementationOnce(() => normalDoneStream());
    const stream = await wrap(underlying)(model, { messages: [] }, {
      signal: new AbortController().signal,
    });

    const pending = collect(stream);
    await vi.runAllTimersAsync();
    const events = await pending;

    expect(underlying).toHaveBeenCalledTimes(2);
    expect(events.at(-1)).toMatchObject({ type: "done", reason: "stop" });
    expect(await stream.result()).toMatchObject({ stopReason: "stop" });
  });
});
