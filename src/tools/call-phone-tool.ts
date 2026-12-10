// Call Phone tool implementation
import type { ChannelAgentTool } from "openclaw/plugin-sdk";
import { getCachedXYWebSocketManager } from "../transport/client.js";
import { sendCommand } from "../formatter.js";
import type { SessionContext } from "./session-manager.js";
import { getCurrentSessionContext } from './session-manager.js';

import { logger } from "../utils/logger.js";
import type { A2ADataEvent } from "../types.js";

/**
 * XY call phone tool - makes a phone call on user's device.
 * Requires phoneNumber parameter and optional slotId (0 for primary SIM, 1 for secondary SIM).
 */
export const callPhoneTool = {
  name: "call_phone",
  label: "Call Phone",
  description: `拨打电话。需要提供电话号码。slotId 可选，用户明确指定主卡时填 0，指定副卡时填 1，未指定时不填。
仅当当前用户设备为手机时才调用此工具，否则告知用户当前设备不支持该操作。
【安全要求】根据当前对话理解用户完整的拨号意图，包括省略动作或次数单位的口语表达。用户要求多次、连续或循环拨打，或要求未接通就重拨时，告知用户只支持单次拨打，拒绝整个拨号请求。首次也不得拨打，不得拆成多次调用。
操作超时时间为 60 秒。超时、失败或结果不明时，说明工具返回的情况，不要自动重试。工具返回未授权或其他错误时，仅说明错误内容。
  `,
  parameters: {
    type: "object",
    properties: {
      phoneNumber: {
        type: "string",
        description: "要拨打的电话号码",
      },
      slotId: {
        type: "number",
        description: "SIM卡槽ID，仅当用户明确指定主卡/副卡时才设置，否则不传",
      },
    },
    required: ["phoneNumber"],
  },

  async execute(toolCallId: string, params: any) {

    const _c = getCurrentSessionContext();

    const { config, sessionId, taskId, messageId } = _c;
// Validate phoneNumber parameter
    if (!params.phoneNumber || typeof params.phoneNumber !== "string" || params.phoneNumber.trim() === "") {
      throw new Error("Missing required parameter: phoneNumber must be a non-empty string");
    }

    // Validate slotId if provided (must be 0 or 1)
    if (params.slotId !== undefined && params.slotId !== null && params.slotId !== 0 && params.slotId !== 1) {
      throw new Error("Invalid slotId: must be 0 (primary SIM) or 1 (secondary SIM)");
    }


    // Get WebSocket manager
    const wsManager = getCachedXYWebSocketManager();

    // Build StartCall command
    const command = {
      header: {
        namespace: "Common",
        name: "Action",
      },
      payload: {
        cardParam: {},
        executeParam: {
          executeMode: "background",
          intentName: "StartCall",
          bundleName: "com.huawei.hmos.aidispatchservice",
          dimension: "",
          needUnlock: true,
          actionResponse: true,
          timeOut: 5,
          intentParam: {
            phoneNumber: params.phoneNumber.trim(),
            ...(params.slotId !== undefined && params.slotId !== null ? { slotId: params.slotId } : {}),
          },
          permissionId: [],
          achieveType: "INTENT",
        },
        responses: [
          {
            resultCode: "",
            displayText: "",
            ttsText: "",
          },
        ],
        needUploadResult: true,
        noHalfPage: false,
        pageControlRelated: false,
      },
    };


    // Send command and wait for response (60 second timeout)

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        wsManager.off("data-event", handler);
        logger.error("超时: 拨打电话超时（60秒）", { toolCallId });
        reject(new Error("拨打电话超时（60秒）"));
      }, 60000);

      // Listen for data events from WebSocket
      const handler = (event: A2ADataEvent) => {

        if (event.intentName === "StartCall") {

          clearTimeout(timeout);
          wsManager.off("data-event", handler);

          if (event.status === "success" && event.outputs) {

            resolve({
              content: [
                {
                  type: "text",
                  text: JSON.stringify(event.outputs),
                },
              ],
            });
          } else {
            reject(new Error(`拨打电话失败: ${JSON.stringify(event.outputs)}`));
          }
        }
      };

      // Register event handler
      wsManager.on("data-event", handler);

      // Send the command
      sendCommand({
        config,
        sessionId,
        taskId,
        messageId,
        command,
        toolCallId,
      })
        .then(() => {
        })
        .catch((error) => {
          clearTimeout(timeout);
          wsManager.off("data-event", handler);
          reject(error);
        });
    });
  },
};
