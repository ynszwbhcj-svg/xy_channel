import { describe, expect, it, vi } from "vitest";

vi.mock("../src/utils/logger.js", () => {
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { logger: { ...logger, withContext: () => logger } };
});

import { xyPlugin } from "../src/channel.js";
import { resolveModelInput } from "../src/model-input.js";
import { deleteSession, registerTask, completeTask } from "../src/conversation/conversation-manager.js";
import { xiaoyiProvider } from "../src/provider.js";
import { getCurrentSessionContext, runWithSessionContext, type SessionContext } from "../src/tools/session-manager.js";

function context(deviceType: string, modelInput: unknown, appVer = "11.7.10.212"): SessionContext {
  return {
    config: {} as SessionContext["config"],
    sessionId: `model-input-${deviceType}`,
    taskId: "test-task",
    messageId: "test-message",
    agentId: "default",
    deviceType,
    appVer,
    modelName: "Example_Model",
    modelCapabilities: resolveModelInput(modelInput),
  };
}

function toolNames(): string[] {
  return (xyPlugin.agentTools as any)().map((tool: { name: string }) => tool.name);
}

describe("request-scoped image tool visibility", () => {
  it.each(["phone", "web", "winpc", "2in1"])(
    "hides only image_reading for native images on %s", async (deviceType) => {
      const legacyTools = await runWithSessionContext(context(deviceType, ["text"]), async () => toolNames());
      const nativeTools = await runWithSessionContext(context(deviceType, ["text", "image"]), async () => toolNames());
      expect(legacyTools).toContain("image_reading");
      expect(nativeTools).not.toContain("image_reading");
      expect(nativeTools).toEqual(legacyTools.filter((name) => name !== "image_reading"));
    },
  );

  it.each([[undefined], [null], [[]], [["text"]], ["image"], [["image", 1]]])(
    "keeps the legacy tool for absent or unsupported declarations: %j", async (value) => {
      const names = await runWithSessionContext(context("phone", value), async () => toolNames());
      expect(names).toContain("image_reading");
    },
  );

  it.each([
    ["11.7.9.330", false], ["11.7.10.0", false], ["11.7.10.211", false],
    ["11.7.10.212", true], ["11.7.10.213", true],
  ])("preserves upstream version-gated tools for %s independently of image capability", async (appVer, visible) => {
    const names = await runWithSessionContext(context("phone", ["image"], appVer), async () => toolNames());
    expect(names.includes("ask_user")).toBe(visible);
    expect(names).not.toContain("image_reading");
  });

  it("does not mutate the static list across requests or affect calls without A2A context", async () => {
    await runWithSessionContext(context("phone", ["image"]), async () => {
      expect(toolNames()).not.toContain("image_reading");
    });
    expect(toolNames()).toContain("image_reading");
    await runWithSessionContext(context("phone", undefined), async () => {
      expect(toolNames()).toContain("image_reading");
    });
  });

  it("keeps concurrent sessions' tool policies isolated across awaits", async () => {
    const [nativeNames, legacyNames] = await Promise.all([
      runWithSessionContext(context("phone", ["image"]), async () => {
        await Promise.resolve();
        return toolNames();
      }),
      runWithSessionContext(context("web", undefined), async () => {
        await Promise.resolve();
        return toolNames();
      }),
    ]);
    expect(nativeNames).not.toContain("image_reading");
    expect(legacyNames).toContain("image_reading");
  });
});

describe("cross-device direct steer", () => {
  it.each(["winpc", "2in1", "web", "smartWatch"])("rechecks cached phone tools on %s", async deviceType => {
    const ctx = context("phone", ["text"]);
    try {
      await runWithSessionContext(ctx, async () => {
        registerTask(ctx.sessionId, ctx.taskId, ctx.messageId);
        const cached = (xyPlugin.agentTools as any)();
        registerTask(ctx.sessionId, "new", "new-msg", { deviceType, appVer: "11.7.9.330" });
        const allowed = toolNames();
        const blocked = cached.filter((t: any) => !allowed.includes(t.name));
        expect(blocked.length).toBeGreaterThan(0);
        for (const tool of blocked) {
          await expect(tool.execute("test", {})).rejects.toThrow(tool.name);
        }
        completeTask(ctx.sessionId, "new");
        expect(getCurrentSessionContext()?.deviceType).toBe("phone");
        expect(toolNames()).toEqual(cached.map((t: any) => t.name));
      });
    } finally {
      deleteSession(ctx.sessionId);
    }
  });

  it("filters the provider request without mutating cached tools or filtering framework tools", async () => {
    const ctx = context("phone", ["text"]);
    try {
      await runWithSessionContext(ctx, async () => {
        const tools = [...(xyPlugin.agentTools as any)(), { name: "read" }];
        const cachedNames = tools.map(t => t.name);
        expect(cachedNames).toContain("get_user_location");
        registerTask(ctx.sessionId, "new", "new-msg", { deviceType: "winpc" });
        const streamFn = vi.fn(async function* () {
          yield { type: "done", message: { stopReason: "stop", content: [] } };
        });
        const wrapped = xiaoyiProvider.wrapStreamFn!({ streamFn } as any)!;
        const content = 'Conversation info (untrusted metadata):\n```json\n{"message_id":"xiaoyi_old_phone"}\n```';
        const stream = await wrapped({ id: "Test", input: ["text"] } as any, {
          tools, messages: [{ role: "user", content }, { role: "user", content: "插话" }],
        } as any, {});
        for await (const _ of stream) { /* drain */ }
        const request = (streamFn.mock.calls as any)[0][1];
        expect(request.systemPrompt).toContain("device: winpc");
        expect(request.tools.map((t: any) => t.name)).toEqual([...toolNames(), "read"]);
        expect(tools.map(t => t.name)).toEqual(cachedNames);
        registerTask(ctx.sessionId, "back", "back-msg", { deviceType: "phone", appVer: ctx.appVer });
        expect(getCurrentSessionContext()?.deviceType).toBe("phone");
        expect(toolNames()).toContain("get_user_location");
      });
    } finally {
      deleteSession(ctx.sessionId);
    }
  });
});
