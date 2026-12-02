import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  sendMessage: vi.fn(), dispatch: vi.fn(), download: vi.fn(), loadImages: vi.fn(),
}));
vi.mock("../src/transport/client.js", () => ({
  getXYWebSocketManager: () => ({ sendMessage: mocks.sendMessage }),
}));
vi.mock("../src/runtime.js", () => ({
  getXYRuntime: () => ({ channel: {
    routing: { resolveAgentRoute: ({ peer }: any) => ({ sessionKey: `agent:main:direct:${peer.id}`, accountId: "default" }) },
    reply: { dispatchReplyFromConfig: mocks.dispatch },
  } }),
}));
vi.mock("openclaw/plugin-sdk/conversation-runtime", () => ({
  resolveRuntimeConversationBindingRoute: ({ route }: any) => ({ route }),
}));
vi.mock("../src/config.js", () => ({
  resolveXYConfig: () => ({ agentId: "test-agent", pinnedSessionIds: [], terminalFrameDelayMs: 0 }),
}));
vi.mock("../src/file-download.js", () => ({ downloadFilesFromParts: mocks.download }));
vi.mock("../src/native-images.js", () => ({
  NATIVE_IMAGE_MAX_BYTES: 6 * 1024 * 1024,
  NativeImageInputError: class NativeImageInputError extends Error {},
  loadNativeImages: mocks.loadImages,
}));
vi.mock("../src/utils/runtime-manager.js", () => ({ saveRuntimeInfo: async () => {} }));
vi.mock("../src/utils/self-evolution-manager.js", () => ({ selfEvolutionManager: { isEnabled: async () => false } }));
vi.mock("../src/sensitive-redactor.js", () => ({ redactSensitiveText: (text: string) => text, containsSensitiveInfo: () => false }));
vi.mock("../src/utils/logger.js", () => {
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { logger: { ...logger, withContext: () => logger }, isA2AOutLogEnabled: () => true };
});

// Deliberately use the real current formatter, legacy formatter, outbound
// gateway and per-session queue; only the WebSocket transport is intercepted.
import { handleXYMessage } from "../src/dispatch/bot.js";
import { bindSessionKey, deleteSession, getCurrentTaskId, getOrCreateSession, listSessions, registerTask } from "../src/conversation/conversation-manager.js";
import { releaseAppVersion } from "../src/utils/app-version.js";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sendMessage.mockResolvedValue(undefined);
  mocks.download.mockResolvedValue([]); // force a missing native image
});
afterEach(() => {
  for (const session of listSessions()) deleteSession(session.sessionId);
});

describe("native image failures through upstream A2A formatters", () => {
  it.each([
    ["11.7.9.330", false], ["11.7.10.211", false], ["11.7.10.212", true],
  ])("preserves %s framing and the older active task", async (appVer, modern) => {
    const sessionId = `native-failure-${appVer}`;
    const taskId = `incoming-${appVer}`;
    registerTask(sessionId, "old-task", "old-message");
    bindSessionKey(`agent:main:direct:${sessionId}`, sessionId, "old-task", "old-message");
    getOrCreateSession(sessionId).state = "waiting-subagent";
    const admitted = vi.fn();
    const message = {
      jsonrpc: "2.0", method: "tasks/send", id: "new-message",
      params: { id: taskId, sessionId, message: { role: "user", parts: [
        { kind: "file", file: { name: "missing.png", mimeType: "image/png", uri: "https://image.invalid/missing.png" } },
        { kind: "data", data: { variables: {
          clientVariables: { modelName: "Vision", modelInput: ["text", "image"] },
          systemVariables: { device_type: "phone", app_ver: appVer },
        } } },
      ] } },
    } as any;

    await handleXYMessage({ cfg: {}, runtime: { error: vi.fn() }, accountId: "default", message, onTurnAdmitted: admitted });

    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(admitted).not.toHaveBeenCalled();
    expect(getCurrentTaskId(sessionId)).toBe("old-task");
    expect(getOrCreateSession(sessionId).state).toBe("waiting-subagent");
    const envelopes = mocks.sendMessage.mock.calls.map(([, envelope]) => envelope);
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]).toMatchObject({ taskId, sessionId });
    const response = JSON.parse(envelopes[0].msgDetail);
    expect(response).not.toHaveProperty("error");
    expect(response.result).toMatchObject({
      kind: "artifact-update", final: true, append: false, lastChunk: true,
      artifact: { parts: [{ kind: "text", text: expect.stringContaining("图片下载失败") }] },
    });
    if (modern) {
      expect(response.result.isNew).toBe(true);
      expect(response.result.streamingTextId).toEqual(expect.any(String));
    } else {
      expect(response.result).not.toHaveProperty("isNew");
    }
    releaseAppVersion(taskId);
  });
});
