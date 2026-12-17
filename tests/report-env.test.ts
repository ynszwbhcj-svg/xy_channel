// 收敛适配自 ef76977 的 tests/report-env.test.ts：
// 被测代码在清单外 commit 919d635 中被搬进 src/utils/report-env.ts（本仓库未搬该重构），
// 同源代码位于 src/utils/work-activity-reporter.ts 内联版本，本文件测试该内联版本；
// 命名映射：readReportEnvConfig→readEnvConfig、REPORT_ENV_FILE_PATH→ENV_FILE_PATH。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  request: vi.fn(),
  httpsRequest: vi.fn(),
}));

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return {
    ...actual,
    existsSync: mocks.existsSync,
    readFileSync: mocks.readFileSync,
  };
});

vi.mock("http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("http")>();
  return { ...actual, request: mocks.request };
});

vi.mock("https", async (importOriginal) => {
  const actual = await importOriginal<typeof import("https")>();
  return { ...actual, request: mocks.httpsRequest };
});

import { readEnvConfig, postJson, ENV_FILE_PATH } from "../src/utils/work-activity-reporter.js";

// 生产代码对 VITEST 环境禁发（真实网络旁路保护）；本文件专门测该函数本身，
// 用例期间临时摘掉标记，结束恢复。
let savedVitest: string | undefined;
beforeEach(() => {
  savedVitest = process.env.VITEST;
  delete process.env.VITEST;
});
afterEach(() => {
  if (savedVitest === undefined) delete process.env.VITEST;
  else process.env.VITEST = savedVitest;
});

const ENV_OK = [
  "# comment line",
  "",
  "SERVICE_URL=https://example.test:8443/",
  "PERSONAL-UID=uid-1",
  "PERSONAL-API-KEY=key-1",
  "OTHER=ignored",
].join("\n");

describe("readEnvConfig", () => {
  beforeEach(() => {
    mocks.existsSync.mockReset();
    mocks.readFileSync.mockReset();
  });

  it("parses keys, skips comments/blank lines, strips trailing slashes", () => {
    mocks.existsSync.mockReturnValue(true);
    mocks.readFileSync.mockReturnValue(ENV_OK);
    expect(readEnvConfig()).toEqual({
      sourceUrl: "https://example.test:8443",
      uid: "uid-1",
      apiKey: "key-1",
    });
  });

  it("returns null when env file is missing", () => {
    mocks.existsSync.mockReturnValue(false);
    expect(readEnvConfig()).toBeNull();
  });

  it("returns null when any required key is missing", () => {
    mocks.existsSync.mockReturnValue(true);
    mocks.readFileSync.mockReturnValue("SERVICE_URL=https://example.test\nPERSONAL-UID=u\n");
    expect(readEnvConfig()).toBeNull();
  });

  it("returns null on read failure", () => {
    mocks.existsSync.mockReturnValue(true);
    mocks.readFileSync.mockImplementation(() => { throw new Error("EACCES"); });
    expect(readEnvConfig()).toBeNull();
  });

  it("exposes the env file path for diagnostics", () => {
    expect(ENV_FILE_PATH).toContain(".xiaoyienv");
  });
});

describe("postJson", () => {
  beforeEach(() => {
    mocks.request.mockReset();
    mocks.httpsRequest.mockReset();
  });

  function fakeRequestImpl(statusCode: number, responseBody: string) {
    return (_opts: unknown, cb: (res: unknown) => void) => {
      const listeners: Record<string, (...args: unknown[]) => void> = {};
      const res = {
        statusCode,
        on: (ev: string, fn: (...args: unknown[]) => void) => { listeners[ev] = fn; },
      };
      const req = {
        on: vi.fn(),
        write: vi.fn(),
        end: vi.fn(() => {
          cb(res);
          listeners["data"]?.(Buffer.from(responseBody));
          listeners["end"]?.();
        }),
        destroy: vi.fn(),
      };
      return req;
    };
  }

  it("resolves with status and full response body", async () => {
    mocks.httpsRequest.mockImplementation(fakeRequestImpl(200, `{"ok":true}`));
    const result = await postJson("https://example.test:8443/path", { "content-type": "application/json" }, "{}");
    expect(result).toEqual({ status: 200, body: `{"ok":true}` });
    const opts = mocks.httpsRequest.mock.calls[0][0] as Record<string, unknown>;
    expect(opts.method).toBe("POST");
    expect(opts.path).toBe("/path");
  });

  it("rejects on request error", async () => {
    const listeners: Record<string, (...args: unknown[]) => void> = {};
    mocks.httpsRequest.mockImplementation(() => ({
      on: (ev: string, fn: (...args: unknown[]) => void) => { listeners[ev] = fn; },
      write: vi.fn(),
      end: vi.fn(() => listeners["error"]?.(new Error("ECONNREFUSED"))),
      destroy: vi.fn(),
    }));
    await expect(postJson("https://example.test/x", {}, "{}")).rejects.toThrow("ECONNREFUSED");
  });

  it("https 地址走 https.request，无显式端口默认 443", async () => {
    mocks.httpsRequest.mockImplementation(fakeRequestImpl(200, ""));
    await postJson("https://example.test/x", {}, "{}");
    expect(mocks.httpsRequest).toHaveBeenCalledTimes(1);
    expect(mocks.request).not.toHaveBeenCalled();
    const opts = mocks.httpsRequest.mock.calls[0][0] as Record<string, unknown>;
    expect(opts.hostname).toBe("example.test");
    expect(opts.port).toBe(443);
  });

  it("https 显式端口透传", async () => {
    mocks.httpsRequest.mockImplementation(fakeRequestImpl(200, ""));
    await postJson("https://example.test:8443/x", {}, "{}");
    expect(mocks.httpsRequest).toHaveBeenCalledTimes(1);
    const opts = mocks.httpsRequest.mock.calls[0][0] as Record<string, unknown>;
    expect(opts.port).toBe("8443");
  });

  it("http 地址走 http.request，无显式端口默认 80", async () => {
    mocks.request.mockImplementation(fakeRequestImpl(200, ""));
    await postJson("http://example.test/x", {}, "{}");
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.httpsRequest).not.toHaveBeenCalled();
    const opts = mocks.request.mock.calls[0][0] as Record<string, unknown>;
    expect(opts.hostname).toBe("example.test");
    expect(opts.port).toBe(80);
  });
});
