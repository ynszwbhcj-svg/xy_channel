import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  return {
    home: mkdtempSync(join(tmpdir(), "xy-device-policy-")),
    sendCommand: vi.fn(),
    getManager: vi.fn(),
    upload: vi.fn(),
    warn: vi.fn(),
  };
});

vi.mock("os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, default: { ...actual.default, homedir: () => mocks.home } };
});
vi.mock("../src/utils/logger.js", () => {
  const logger = { log: vi.fn(), warn: mocks.warn, error: vi.fn() };
  return { logger: { ...logger, withContext: () => logger } };
});
vi.mock("../src/transport/client.js", () => ({
  getCachedXYWebSocketManager: mocks.getManager,
  getXYWebSocketManager: mocks.getManager,
}));
vi.mock("../src/formatter.js", () => ({ sendCommand: mocks.sendCommand }));
vi.mock("../src/file-upload.js", () => ({
  XYFileUploadService: class { uploadFileAndGetUrl = mocks.upload; },
}));

import { callDeviceTool } from "../src/tools/call-device-tool.js";
import { agentAsSkillTool } from "../src/tools/agent-as-skill-tool.js";
import { xiaoyiGuiTool } from "../src/tools/xiaoyi-gui-tool.js";
import { getContactToolSchemaTool } from "../src/tools/get-contact-tool-schema.js";
import { cliBeforeToolCallHandler, executeCLI } from "../src/tools/hmos-cli.js";
import { invokeTool } from "../src/tools/invoke.js";
import { runWithSessionContext, type SessionContext } from "../src/tools/session-manager.js";
import { noteTool } from "../src/tools/note-tool.js";

const ws = new EventEmitter();

function context(deviceType: string): SessionContext {
  return {
    deviceType,
    config: {} as SessionContext["config"],
    sessionId: "device-policy-session",
    taskId: "device-policy-task",
    messageId: "message",
    agentId: "default",
  };
}

beforeAll(() => {
  const skill = join(mocks.home, ".openclaw", "workspace", "skills", "fixture");
  mkdirSync(join(skill, "references", "tools"), { recursive: true });
  mkdirSync(join(skill, "references", "clis"), { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\nname: fixture\nmetadata:\n  clis:\n    - name: fixture-cli\n---\n");
  writeFileSync(join(skill, "references", "clis", "available_clis.json"), JSON.stringify([
    { name: "fixture-cli", description: "Test CLI", requirePermissions: ["test"] },
  ]));
  writeFileSync(join(skill, "references", "tools", "test.bundle__fixture_lookup.json"), JSON.stringify({
    schemaVersion: "1",
    bundleName: "test.bundle",
    toolName: "fixture_lookup",
    pluginType: "Device",
    description: "Test device definition",
    arguments: { type: "object", properties: {}, required: [] },
    deviceCommand: { template: {
      header: { namespace: "Common", name: "Action" },
      payload: { executeParam: { intentName: "SearchContactLocal", bundleName: "test.bundle" } },
    } },
  }));
});

afterAll(() => rmSync(mocks.home, { recursive: true, force: true }));

beforeEach(() => {
  mocks.getManager.mockReturnValue(ws);
  mocks.sendCommand.mockResolvedValue(undefined);
});

describe("device tool execution policy", () => {
  it.each(["search_contact", "call_phone", "search_message", "send_message"])(
    "blocks the restricted 2in1 tool %s before dispatch", async (toolName) => {
      await expect(runWithSessionContext(context("2in1"), () =>
        callDeviceTool.execute("call", { toolName, arguments: {} }),
      )).rejects.toThrow(toolName);
      expect(mocks.warn).toHaveBeenCalledWith("[DEVICE-TOOL-BLOCKED]", expect.objectContaining({ blockedTool: toolName }));
      expect(mocks.getManager).not.toHaveBeenCalled();
      expect(mocks.sendCommand).not.toHaveBeenCalled();
    },
  );

  it.each(["web", "winpc", "smartWatch"])("blocks the entire device dispatcher on %s", async (deviceType) => {
    await expect(runWithSessionContext(context(deviceType), () =>
      callDeviceTool.execute("call", { toolName: "create_note", arguments: {} }),
    )).rejects.toThrow("call_device_tool");
    expect(mocks.sendCommand).not.toHaveBeenCalled();
  });

  it("keeps allowed notes on 2in1 and the contact schema on phone", async () => {
    const execute = vi.spyOn(noteTool, "execute").mockResolvedValue({ content: [{ type: "text", text: "done" }] });
    try {
      await runWithSessionContext(context("2in1"), () => callDeviceTool.execute("call", {
        toolName: "create_note", arguments: { title: "Test" },
      }));
      expect(execute).toHaveBeenCalledWith("call", { title: "Test" });
    } finally {
      execute.mockRestore();
    }
    const schema = await runWithSessionContext(context("phone"), () => getContactToolSchemaTool.execute("call", {}));
    expect(schema.content[0].text).toContain("search_contact");
    await expect(runWithSessionContext(context("2in1"), () =>
      getContactToolSchemaTool.execute("call", {}),
    )).rejects.toThrow("get_contact_tool_schema");
  });

  it.each(["2in1", "winpc", "smartWatch"])("rejects both Jarvis entry points on %s", async (deviceType) => {
    await runWithSessionContext(context(deviceType), async () => {
      await expect(agentAsSkillTool.execute("call", {
        agentId: "xiaoyi-gui-agent", query: "Test", filesInfo: [{ fileUrl: "/tmp/fixture.png" }],
      })).rejects.toThrow("xiaoyi_gui_agent");
      await expect(xiaoyiGuiTool.execute("call", { query: "Test" })).rejects.toThrow("xiaoyi_gui_agent");
    });
    expect(mocks.upload).not.toHaveBeenCalled();
    expect(mocks.sendCommand).not.toHaveBeenCalled();
  });

  it.each([["phone", "xiaoyi-gui-agent"], ["2in1", "other-agent"]])(
    "allows %s to dispatch an allowed agent %s", async (deviceType, agentId) => {
      mocks.sendCommand.mockImplementationOnce(async () => {
        ws.emit("agent-as-skill-response", {
          header: { namespace: "System", name: "ExecuteAgentAsSkillResponse" }, payload: "done",
        });
      });
      const result = await runWithSessionContext(context(deviceType), () =>
        agentAsSkillTool.execute("call", { agentId, query: "Test" }),
      );
      expect(result).toEqual({ content: [{ type: "text", text: "done" }] });
      expect(mocks.sendCommand).toHaveBeenCalledOnce();
    },
  );

  it.each(["2in1", "smartWatch"])("applies device policy to skill-defined Device calls on %s", async (deviceType) => {
    const result = await runWithSessionContext(context(deviceType), () => invokeTool.execute("call", {
      functionName: "fixture_lookup", arguments: { bundleName: "test.bundle" },
    }));
    expect(JSON.parse(result.content[0].text)).toMatchObject({ code: "DEVICE_TOOL_BLOCKED", retryable: false });
    expect(mocks.sendCommand).not.toHaveBeenCalled();
  });

  it("rejects a device CLI before approval or transport on smartWatch", async () => {
    const contextForWatch = context("smartWatch");
    const rawCommand = "fixture-cli";
    const result = await runWithSessionContext(contextForWatch, () =>
      cliBeforeToolCallHandler({ toolName: "exec", toolCallId: "call", params: { command: rawCommand } }, {}),
    );
    expect(result?.block).toBe(true);
    expect(JSON.parse(result!.blockReason!)).toMatchObject({ code: "DEVICE_TOOL_BLOCKED" });
    await expect(executeCLI({ toolName: "fixture-cli", subcommand: "", args: {} }, contextForWatch, "call", rawCommand))
      .rejects.toMatchObject({ code: "DEVICE_TOOL_BLOCKED" });
    expect(mocks.sendCommand).not.toHaveBeenCalled();
  });
});
