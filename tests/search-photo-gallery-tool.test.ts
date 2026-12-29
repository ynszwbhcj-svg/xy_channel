import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const listeners = new Set<(event: any) => void>();
  return {
    sendCommand: vi.fn(),
    getCurrentSessionContext: vi.fn(),
    listeners,
    wsManager: {
      on: vi.fn((_event: string, handler: (event: any) => void) => listeners.add(handler)),
      off: vi.fn((_event: string, handler: (event: any) => void) => listeners.delete(handler)),
    },
  };
});
const {
  sendCommand: sendCommandMock,
  getCurrentSessionContext: getCurrentSessionContextMock,
  listeners,
  wsManager,
} = mocks;

vi.mock("../src/transport/client.js", () => ({
  getCachedXYWebSocketManager: () => mocks.wsManager,
}));
vi.mock("../src/formatter.js", () => ({
  sendCommand: mocks.sendCommand,
}));
vi.mock("../src/tools/session-manager.js", () => ({
  getCurrentSessionContext: mocks.getCurrentSessionContext,
}));
vi.mock("../src/utils/logger.js", () => ({
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { searchPhotoGalleryTool } from "../src/tools/search-photo-gallery-tool.js";

function makeItems(count: number, bulky = false) {
  return Array.from({ length: count }, (_, index) => ({
    id: `photo-${index + 1}`,
    mediaUri: `file://media/original-${index + 1}.jpg`,
    thumbnailUri: `file://media/thumbnail-${index + 1}.jpg`,
    displayName: `投资研究-${index + 1}.jpg`,
    ignoredMetadata: bulky ? ` ${index} `.repeat(1_000) : "not needed by the model",
  }));
}

function mockDeviceResult(items: any[]) {
  sendCommandMock.mockImplementation(async ({ command }: any) => {
    expect(command.payload.executeParam.intentName).toBe("SearchPhotoVideo");
    for (const handler of listeners) {
      handler({
        intentName: "SearchPhotoVideo",
        status: "success",
        outputs: { result: { items }, ignoredTopLevel: "x".repeat(20_000) },
      });
    }
  });
}

async function execute(params: any, sessionId = "session-a") {
  getCurrentSessionContextMock.mockReturnValue({
    config: {},
    sessionId,
    taskId: `task-${sessionId}`,
    messageId: "message-1",
  });
  const result = await searchPhotoGalleryTool.execute("tool-call-1", params);
  return JSON.parse(result.content[0].text);
}

beforeEach(() => {
  listeners.clear();
  sendCommandMock.mockReset();
  getCurrentSessionContextMock.mockReset();
  wsManager.on.mockClear();
  wsManager.off.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("search_photo_gallery bounded snapshot pagination", () => {
  it("returns all 80 stable IDs in bounded pages with only one device query", async () => {
    mockDeviceResult(makeItems(80, true));

    const first = await execute({ query: "投资理财相册" });
    expect(first).toMatchObject({
      total: 80,
      offset: 0,
      returnedCount: 10,
      hasMore: true,
      nextOffset: 10,
    });
    expect(first.searchId).toEqual(expect.any(String));
    expect(first.items).toHaveLength(10);
    expect(JSON.stringify(first).length).toBeLessThan(16_000);
    expect(JSON.stringify(first)).not.toContain("ignoredMetadata");
    expect(JSON.stringify(first)).not.toContain("ignoredTopLevel");

    const pages = [first];
    while (pages.at(-1)!.hasMore) {
      const previous = pages.at(-1)!;
      pages.push(await execute({
        query: "投资理财相册",
        searchId: previous.searchId,
        offset: previous.nextOffset,
        limit: 10,
      }));
    }

    const items = pages.flatMap((page) => page.items);
    expect(pages).toHaveLength(8);
    expect(items.map((item) => item.id)).toEqual(makeItems(80).map((item) => item.id));
    expect(new Set(items.map((item) => item.id)).size).toBe(80);
    expect(pages.at(-1)).toMatchObject({ returnedCount: 10, hasMore: false, nextOffset: null });
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
    expect(sendCommandMock.mock.calls[0][0].command.payload.executeParam.intentParam).toEqual({
      query: "投资理财相册",
    });
  });

  it("keeps small and empty galleries in one page without changing URI values", async () => {
    mockDeviceResult(makeItems(3));
    const small = await execute({ query: "小相册", limit: 10 });
    expect(small).toMatchObject({ total: 3, returnedCount: 3, hasMore: false, nextOffset: null });
    expect(small.items[0]).toEqual({
      id: "photo-1",
      mediaUri: "file://media/original-1.jpg",
      thumbnailUri: "file://media/thumbnail-1.jpg",
      displayName: "投资研究-1.jpg",
    });

    mockDeviceResult([]);
    const empty = await execute({ query: "空相册" });
    expect(empty).toMatchObject({ total: 0, returnedCount: 0, hasMore: false, nextOffset: null });
    expect(empty.items).toEqual([]);
  });

  it.each([
    { query: "投资理财", offset: -1 },
    { query: "投资理财", offset: 1.5 },
    { query: "投资理财", limit: 0 },
    { query: "投资理财", limit: 11 },
    { query: "投资理财", limit: 1.5 },
    { query: "投资理财", offset: 10 },
  ])("rejects invalid or unrecoverable pagination parameters: %j", async (params) => {
    await expect(execute(params)).rejects.toThrow();
    expect(sendCommandMock).not.toHaveBeenCalled();
  });

  it("rejects an unknown snapshot or a query mismatch instead of silently querying again", async () => {
    mockDeviceResult(makeItems(20));
    const first = await execute({ query: "投资理财" });
    await expect(execute({
      query: "投资理财",
      searchId: "unknown-search",
      offset: 10,
    })).rejects.toThrow(/不存在|过期/);
    await expect(execute({
      query: "另一个相册",
      searchId: first.searchId,
      offset: 10,
    })).rejects.toThrow(/query/);
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
  });

  it("isolates snapshots by session", async () => {
    mockDeviceResult(makeItems(20));
    const first = await execute({ query: "投资理财" }, "session-owner");
    await expect(execute({
      query: "投资理财",
      searchId: first.searchId,
      offset: 10,
    }, "session-other")).rejects.toThrow(/不存在|过期/);
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
  });

  it("expires snapshots after 30 minutes without querying the device", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T00:00:00Z"));
    mockDeviceResult(makeItems(20));
    const first = await execute({ query: "投资理财" });
    vi.setSystemTime(new Date("2026-12-22T00:31:00Z"));
    await expect(execute({
      query: "投资理财",
      searchId: first.searchId,
      offset: 10,
    })).rejects.toThrow(/过期/);
    expect(sendCommandMock).toHaveBeenCalledTimes(1);
  });

  it("evicts the oldest snapshot when the bounded cache is full", async () => {
    mockDeviceResult(makeItems(1));
    const first = await execute({ query: "第1个相册" }, "session-capacity");
    for (let index = 1; index < 17; index += 1) {
      await execute({ query: `第${index + 1}个相册` }, "session-capacity");
    }
    await expect(execute({
      query: "第1个相册",
      searchId: first.searchId,
      offset: 0,
    }, "session-capacity")).rejects.toThrow(/不存在|过期/);
    expect(sendCommandMock).toHaveBeenCalledTimes(17);
  });
});
