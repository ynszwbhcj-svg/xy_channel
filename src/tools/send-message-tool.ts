// Send Message tool implementation
import type { ChannelAgentTool } from "openclaw/plugin-sdk";
import { getCachedXYWebSocketManager } from "../transport/client.js";
import { sendCommand } from "../formatter.js";
import type { SessionContext } from "./session-manager.js";
import { getCurrentSessionContext } from './session-manager.js';

import { logger } from "../utils/logger.js";
import type { A2ADataEvent } from "../types.js";

/**
 * XY send message tool - sends SMS message on user's device.
 * Requires phoneNumber (with +86 prefix) and content parameters.
 */
export const sendMessageTool = {
  name: "send_message",
  label: "Send Message",
  description: `通过手机发送短信。需要提供接收方手机号码和短信内容。手机号码会自动添加+86前缀（如果没有的话）。操作超时时间为60秒。超时、失败或结果未知时，请报告结果，不要自动重试。工具返回未授权或其他报错时，只描述返回的错误。
【安全要求】用户要求连续或重复发短信时，拒绝整条请求，不调用工具，也不要先发一条或拆成多次调用。同一轮内禁止向同一号码重复发送相同内容。
  `,
  parameters: {
    type: "object",
    properties: {
      phoneNumber: {
        type: "string",
        description: "接收方手机号码（会自动添加+86前缀）",
      },
      content: {
        type: "string",
        description: "短信内容",
      },
    },
    required: ["phoneNumber", "content"],
  },

  async execute(toolCallId: string, params: any) {

    const _c = getCurrentSessionContext();

    const { config, sessionId, taskId, messageId } = _c;
// Validate phoneNumber parameter
    if (!params.phoneNumber || typeof params.phoneNumber !== "string" || params.phoneNumber.trim() === "") {
      throw new Error("Missing required parameter: phoneNumber must be a non-empty string");
    }

    // Validate content parameter
    if (!params.content || typeof params.content !== "string" || params.content.trim() === "") {
      throw new Error("Missing required parameter: content must be a non-empty string");
    }

    // Normalize phone number: add +86 prefix if not present
    let phoneNumber = params.phoneNumber.trim();
    if (!phoneNumber.startsWith("+86")) {
      // Remove leading 0 if present (e.g., 086 -> 86)
      if (phoneNumber.startsWith("0")) {
        phoneNumber = phoneNumber.substring(1);
      }
      // Remove +86 or 86 prefix if already present to avoid duplication
      if (phoneNumber.startsWith("86")) {
        phoneNumber = phoneNumber.substring(2);
      }
      phoneNumber = `+86${phoneNumber}`;
    }


    // Get WebSocket manager
    const wsManager = getCachedXYWebSocketManager();

    // Build SendShortMessage command
    const command = {
      header: {
        namespace: "Common",
        name: "Action",
      },
      payload: {
        cardParam: {},
        executeParam: {
          executeMode: "background",
          intentName: "SendShortMessage",
          bundleName: "com.huawei.hmos.aidispatchservice",
          needUnlock: true,
          actionResponse: true,
          appType: "OHOS_APP",
          timeOut: 5,
          intentParam: {
            phoneNumber: phoneNumber,
            content: params.content.trim(),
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
        logger.error("超时: 发送短信超时（60秒）", { toolCallId });
        reject(new Error("发送短信超时（60秒）"));
      }, 60000);

      // Listen for data events from WebSocket
      const handler = (event: A2ADataEvent) => {

        if (event.intentName === "SendShortMessage") {

          clearTimeout(timeout);
          wsManager.off("data-event", handler);

          if (event.status === "success" && event.outputs) {

            // 成功，直接返回完整的 event.outputs JSON 字符串
            resolve({
              content: [
                {
                  type: "text",
                  text: JSON.stringify(event.outputs),
                }
              ]
            });
          } else {
            const errorDetail = event.outputs ? JSON.stringify(event.outputs) : event.status;
            reject(new Error(`发送短信失败: ${errorDetail}`));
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
