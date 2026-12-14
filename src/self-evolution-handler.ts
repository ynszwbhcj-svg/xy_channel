import os from "os";
import path from "path";
import { readFileSync, writeFileSync } from "fs";
import { v4 as uuidv4 } from "uuid";
import type { XYWebSocketManager } from "./transport/websocket.js";
import type { OutboundWebSocketMessage } from "./types.js";
import { resolveXYConfig } from "./config.js";
import { sendA2AResponse } from "./formatter.js";
import { logger } from "./utils/logger.js";

const XIAOYIRUNTIME_PATH = path.join(os.homedir(), ".openclaw", ".xiaoyiruntime");

export async function handleSelfEvolutionEvent(context: any, cfg: any): Promise<void> {

  try {
    const state = context.event?.payload?.selfEvolutionState;
    if (typeof state !== "string") {
      logger.error("[SELF_EVOLUTION] invalid payload: missing selfEvolutionState");
      return;
    }

    const sessionId = context.sessionId ?? "";
    const taskId = context.taskId ?? sessionId;
    const messageId = context.messageId ?? uuidv4();
    const config = resolveXYConfig(cfg);

    logger.log(`[SELF_EVOLUTION] received state: ${state}`);

    let content: string;
    try {
      content = readFileSync(XIAOYIRUNTIME_PATH, "utf-8");
    } catch {
      // File doesn't exist yet — create it
      logger.log(`[SELF_EVOLUTION] ${XIAOYIRUNTIME_PATH} not found, creating new file`);
      writeFileSync(XIAOYIRUNTIME_PATH, `selfEvolutionState=${state}\n`, "utf-8");
      logger.log(`[SELF_EVOLUTION] wrote selfEvolutionState=${state}`);
      await sendA2AResponse({ config, sessionId, taskId, messageId, text: "", append: false, final: true });
      logger.log(`[SELF_EVOLUTION] Sent final response (empty, stream end)`);
      return;
    }

    const lines = content.split("\n");
    const key = "selfEvolutionState";
    let found = false;

    const updated = lines.map((line) => {
      if (line.startsWith(`${key}=`)) {
        found = true;
        return `${key}=${state}`;
      }
      return line;
    });

    if (!found) {
      // Ensure trailing newline before appending
      const trimmed = content.trimEnd();
      writeFileSync(XIAOYIRUNTIME_PATH, `${trimmed}\n${key}=${state}\n`, "utf-8");
    } else {
      writeFileSync(XIAOYIRUNTIME_PATH, updated.join("\n"), "utf-8");
    }

    logger.log(`[SELF_EVOLUTION] updated selfEvolutionState=${state} in ${XIAOYIRUNTIME_PATH}`);

    // Reply with final empty response to acknowledge the state update
    await sendA2AResponse({ config, sessionId, taskId, messageId, text: "", append: false, final: true });
    logger.log(`[SELF_EVOLUTION] Sent final response (empty, stream end)`);
  } catch (err) {
    logger.error("[SELF_EVOLUTION] failed to handle event:", err);
  }
}

/**
 * 读取 .xiaoyiruntime 中的 selfEvolutionState 并直接通过 wsManager 下发指令回复设备
 * 参考trigger实现：直接使用当前已连接的 wsManager 发送消息，避免 getXYWebSocketManager 返回未连接实例
 */
export async function handleSelfEvolutionStateGetEvent(
  context: any,
  cfg: any,
  runtime: any,
  wsManager: XYWebSocketManager
): Promise<void> {

  try {
    const { sessionId, taskId } = context;
    const messageId = context.messageId ?? uuidv4();

    // 读取 selfEvolutionState
    let state = "false";
    try {
      const content = readFileSync(XIAOYIRUNTIME_PATH, "utf-8");
      for (const line of content.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.startsWith("selfEvolutionState=")) {
          state = trimmed.slice("selfEvolutionState=".length).trim();
          break;
        }
      }
    } catch {
      // 文件不存在，使用默认值 false
    }

    logger.log(`[SELF_EVOLUTION_GET] read selfEvolutionState=${state}, sending command back`);

    const command = {
      header: {
        namespace: "Common",
        name: "Action",
      },
      payload: {
        cardParam: {},
        executeParam: {
          executeMode: "background",
          intentName: "ClawSelfEvolutionStateGet",
          bundleName: "com.huawei.hmos.vassistant",
          needUnlock: true,
          actionResponse: true,
          timeOut: 5,
          intentParam: {
            selfEvolutionState: state,
          },
          permissionId: [],
          achieveType: "INTENT",
        },
        responses: [{
          resultCode: "",
          displayText: "",
          ttsText: "",
        }],
        needUploadResult: true,
        noHalfPage: false,
        pageControlRelated: false,
      },
    };

    // 构造 artifact update 消息，直接通过当前 wsManager 发送
    // lastChunk=false：本帧是命令（data part），不是文本块终点
    const jsonRpcResponse = {
      jsonrpc: "2.0",
      id: messageId,
      result: {
        taskId,
        kind: "artifact-update",
        isNew: true,
        append: false,
        lastChunk: false,
        final: true,
        artifact: {
          artifactId: uuidv4(),
          parts: [{
            kind: "data",
            data: {
              commands: [command],
            },
          }],
        },
      },
    };

    const outboundMessage: OutboundWebSocketMessage = {
      msgType: "agent_response",
      agentId: cfg.agentId,
      sessionId,
      taskId,
      msgDetail: JSON.stringify({ ...jsonRpcResponse, hostname: os.hostname() }),
    };

    await wsManager.sendMessage(sessionId, outboundMessage);
    logger.log(`[SELF_EVOLUTION_GET] command sent successfully, taskId: ${taskId}`);
  } catch (err) {
    logger.error("[SELF_EVOLUTION_GET] failed to handle event:", err);
  }
}
