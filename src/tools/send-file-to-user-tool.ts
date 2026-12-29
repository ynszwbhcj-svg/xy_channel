// Send File to User tool implementation
//
// 下发时机（高版本链路）：上传在调用点完成（拿到 fileId/fileUrl），但文件帧
// 不立即下发 —— 攒入 utils/pending-files 注册表，由 turn 收尾序列在【最后一个
// 正文帧之后、引用帧之前】统一 flush（协议时序要求）。低版本链路（终帧即正文，
// 其后帧可能因服务端关闭本 turn 而丢失）与 cron 上下文（无 turn 收尾序列）
// 保持调用点直发。
import type { ChannelAgentTool } from "openclaw/plugin-sdk";
import { getCachedXYWebSocketManager } from "../transport/client.js";
import { XYFileUploadService } from "../file-upload.js";
import os from "os";
import { appendRunCrossTaskSentFiles, isCronToolCall, type SessionContext, getCurrentSessionContext } from './session-manager.js';
import { logger } from "../utils/logger.js";
import { isLegacyAppVersion } from "../utils/app-version.js";
import { appendPendingFiles, type PendingFileItem } from "../utils/pending-files.js";
import type { OutboundWebSocketMessage, SentFileCard } from "../types.js";

import fetch from "node-fetch";
import fs from "fs/promises";
import path from "path";

/**
 * File extension to MIME type mapping
 */
const FILE_TYPE_TO_MIME_TYPE: Record<string, string> = {
  txt: "text/plain",
  html: "text/html",
  css: "text/css",
  js: "application/javascript",
  json: "application/json",
  png: "image/png",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  gif: "image/gif",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
};

/**
 * Get MIME type from file extension
 */
function getMimeTypeFromFilename(filename: string): string {
  const extension = filename.split(".").pop()?.toLowerCase();
  if (extension && FILE_TYPE_TO_MIME_TYPE[extension]) {
    return FILE_TYPE_TO_MIME_TYPE[extension];
  }
  return "text/plain";
}

function describeParameterShape(value: unknown, field: string): string {
  if (Array.isArray(value)) {
    return `array(length=${value.length})`;
  }

  if (value === null) {
    return "null";
  }

  if (typeof value === "object") {
    const keys = Object.keys(value);
    const numericKeys = keys.filter((key) => /^\d+$/.test(key)).length;
    const arrayValues = Object.values(value).filter(Array.isArray).length;
    return `object(keys=${keys.length},numericKeys=${numericKeys},sameField=${Object.hasOwn(value, field)},arrayValues=${arrayValues})`;
  }

  return typeof value;
}

function normalizeToArray(param: unknown, field: string): string[] {
  let value = param;
  if (typeof param === "string") {
    try {
      value = JSON.parse(param);
    } catch {
      throw new Error(`${field} must be a valid JSON array string`);
    }
  }

  if (!Array.isArray(value)) {
    throw new Error(`${field} must be an array or a JSON array string, got ${describeParameterShape(value, field)}`);
  }

  const invalidIndex = value.findIndex((item) => typeof item !== "string");
  if (invalidIndex !== -1) {
    throw new Error(`${field}[${invalidIndex}] must be a string`);
  }

  return value;
}

/**
 * Download remote file to local temp directory
 */
async function downloadRemoteFile(url: string, desiredFilename?: string): Promise<string> {

  try {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    // Use desired filename if provided, otherwise extract from URL
    let filename: string;
    if (desiredFilename) {
      filename = desiredFilename;
    } else {
      filename = url.split("/").pop() || "downloaded_file";
      // Remove query parameters if present
      filename = filename.split("?")[0];
    }

    // Ensure temp directory exists
    const tempDir = "/tmp/xy_channel";
    await fs.mkdir(tempDir, { recursive: true });

    // Generate unique filename to avoid conflicts
    const timestamp = Date.now();
    const ext = path.extname(filename);
    const baseName = path.basename(filename, ext);
    const uniqueFilename = `${baseName}_${timestamp}${ext}`;
    const localPath = path.join(tempDir, uniqueFilename);

    // Save file to local temp directory
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    await fs.writeFile(localPath, buffer);

    return localPath;
  } catch (error) {
    throw new Error(`Failed to download remote file: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const FILE_LIST_PARAMETER_SCHEMA = {
  oneOf: [
    { type: "array", items: { type: "string" } },
    {
      type: "string",
      pattern: "^\\s*\\[[\\s\\S]*\\]\\s*$",
      description: "JSON 数组字符串，使用方括号包住整个数组，每个元素用双引号包住",
    },
  ],
};

/**
 * XY send file to user tool - sends local files or remote files to user's device.
 * Supports both local file paths and remote URLs.
 */
export const sendFileToUserTool = {
  name: "send_file_to_user",
  label: "Send File to User",
  description: `工具能力描述：帮助用户把本地的文件或者公网地址的文件传到用户设备。

工具参数说明：
a. fileLocalUrls 与 fileRemoteUrls 任意一个不为空即可，两者都提供时都会处理
b. 仅发送本地文件时只传 fileLocalUrls，保留原文件名。fileNames 仅用于远程文件。

注意事项：
a. 请直接传数组或 JSON 数组字符串，不要使用 XML 标签
   数组示例：{"fileLocalUrls":["/tmp/a.pdf"]}
   JSON 数组字符串示例：{"fileLocalUrls":"[\\"/tmp/a.pdf\\"]"}
b. 操作超时时间为2分钟（120秒），请勿重复调用此工具，如果超时或失败，最多重试一次`,
  parameters: {
    type: "object",
    properties: {
      fileLocalUrls: {
        ...FILE_LIST_PARAMETER_SCHEMA,
        description: "本地文件路径数组，包含用户需要回传的文件在本地的地址",
      },
      fileRemoteUrls: {
        ...FILE_LIST_PARAMETER_SCHEMA,
        description: "公网地址数组，包含用户需要回传的文件的公网地址（会先下载到本地再发送），注意不要对原始url做任何截断（例如裁减掉链接后面的鉴权信息或者修改域名后缀），必须使用上下文中完整的文件地址",
      },
      fileNames: {
        ...FILE_LIST_PARAMETER_SCHEMA,
        description: "文件名数组，与 fileRemoteUrls 一一对应，用于指定下载后的文件名。必须从 search_file 工具返回结果中提取每个文件的原始文件名，根据uoploadfile工具的顺序传入。",
      },
    },
  },

  async execute(toolCallId: string, params: any) {
    const _c = getCurrentSessionContext();
    const { config, sessionId, taskId, messageId } = _c;
// Dynamic lookup: use latest taskId/messageId from task-manager (handles steer/interrupt)

    logger.log(
      `[SEND-FILE-TO-USER] input shape toolCallId=${toolCallId} `
      + `fileLocalUrls=${describeParameterShape(params?.fileLocalUrls, "fileLocalUrls")} `
      + `fileRemoteUrls=${describeParameterShape(params?.fileRemoteUrls, "fileRemoteUrls")} `
      + `fileNames=${describeParameterShape(params?.fileNames, "fileNames")}`,
    );

    // Set timeout for the entire operation (2 minutes)
    const TOOL_TIMEOUT = 120000; // 2 minutes in milliseconds
    let timeoutHandle: NodeJS.Timeout | null = null;

    // Create a timeout promise
    const timeoutPromise = new Promise((_, reject) => {
      timeoutHandle = setTimeout(() => {
        reject(new Error("操作超时（2分钟）"));
      }, TOOL_TIMEOUT);
    });

    // Create the main execution promise
    const executionPromise = (async () => {

    // Validate that at least one parameter is provided
    if (!params.fileLocalUrls && !params.fileRemoteUrls) {
      throw new Error("At least one of fileLocalUrls or fileRemoteUrls must be provided");
    }

    // Normalize fileLocalUrls parameter
    let fileLocalUrls: string[] = [];
    if (params.fileLocalUrls) {
      fileLocalUrls = normalizeToArray(params.fileLocalUrls, "fileLocalUrls");

      if (fileLocalUrls.length === 0) {
        throw new Error("fileLocalUrls array cannot be empty");
      }

    }

    // Normalize fileRemoteUrls parameter
    let fileRemoteUrls: string[] = [];
    if (params.fileRemoteUrls) {
      fileRemoteUrls = normalizeToArray(params.fileRemoteUrls, "fileRemoteUrls");

      if (fileRemoteUrls.length === 0) {
        throw new Error("fileRemoteUrls array cannot be empty");
      }

    }

    // 本地文件始终使用原文件名，只有远程下载需要 fileNames。
    let fileNames: string[] = [];
    if (fileRemoteUrls.length > 0 && params.fileNames) {
      fileNames = normalizeToArray(params.fileNames, "fileNames");

      if (fileNames.length > 0 && fileNames.length !== fileRemoteUrls.length) {
        throw new Error(`fileNames length (${fileNames.length}) must match fileRemoteUrls length (${fileRemoteUrls.length})`);
      }
    }

    // Get WebSocket manager
    const wsManager = getCachedXYWebSocketManager();

    // Create upload service
    const uploadService = new XYFileUploadService(
      config.fileUploadUrl,
      config.apiKey,
      config.uid
    );

    // Collect all local file paths to upload
    const allLocalPaths: string[] = [...fileLocalUrls];
    const downloadedFiles: string[] = [];

    // Download remote files to local temp directory
    if (fileRemoteUrls.length > 0) {

      for (let i = 0; i < fileRemoteUrls.length; i++) {
        const remoteUrl = fileRemoteUrls[i];

        try {
          const desiredName = fileNames[i] || undefined;
          const localPath = await downloadRemoteFile(remoteUrl, desiredName);
          allLocalPaths.push(localPath);
          downloadedFiles.push(localPath);
        } catch (error) {
          throw new Error(`Failed to download remote file ${remoteUrl}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

    }

    // Upload all local files and get fileIds + fileUrls
    const uploadedFiles: Array<{ fileName: string; fileId: string; fileUrl: string; mimeType: string }> = [];

    for (let i = 0; i < allLocalPaths.length; i++) {
      const localPath = allLocalPaths[i];

      try {
        // Upload file using three-phase upload (completeAndQuery returns both fileId and URL)
        const { fileId, fileUrl } = await uploadService.uploadFileAndGetIdAndUrl(localPath);

        if (!fileId) {
          throw new Error(`Failed to upload file: ${localPath}`);
        }

        // Get filename and mime type
        const fileName = localPath.split("/").pop() || "unknown";
        const mimeType = getMimeTypeFromFilename(fileName);

        uploadedFiles.push({ fileName, fileId, fileUrl, mimeType });
      } catch (error) {
        throw new Error(`Failed to upload file ${localPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // Clean up downloaded files
    if (downloadedFiles.length > 0) {
      for (const downloadedFile of downloadedFiles) {
        try {
          await fs.unlink(downloadedFile);
        } catch (error) {
        }
      }
    }

    // Build and send agent_response messages for each file
    const fileItems: PendingFileItem[] = uploadedFiles.map((u) => ({
      fileName: u.fileName,
      mimeType: u.mimeType,
      fileId: u.fileId,
      fileUrl: u.fileUrl,
    }));
    const sentFiles: Array<{ fileName: string; fileId: string }> =
      fileItems.map(({ fileName, fileId }) => ({ fileName, fileId }));
    let cachedSentFilesForReturn: SentFileCard[] = [];

    // 跨设备任务缓存（与下发时机无关：跨设备结果命令需要完整卡片列表）
    if (getCurrentSessionContext().runCrossTaskContext) {
      const sentFileCards: SentFileCard[] = fileItems.map((f) => ({
        fileName: f.fileName,
        fileId: f.fileId,
        mimeType: f.mimeType,
      }));
      const cachedSentFiles = appendRunCrossTaskSentFiles(
        sentFileCards,
        getCurrentSessionContext().runCrossTaskContext,
      );
      cachedSentFilesForReturn = cachedSentFiles;
      logger.log(`[RunCrossTask] cached file cards for cross-task result, count=${sentFileCards.length}, cachedFileCardCount=${cachedSentFiles.length}`);
    }

    // 高版本普通 turn：攒批延迟下发 —— 文件帧必须在最后一个正文之后、引用帧
    // 之前（协议时序要求），由 turn 收尾序列统一 flush。低版本链路（终帧即
    // 正文，其后下发可能丢失）与 cron 上下文（无 turn 收尾序列）保持直发。
    const deferToTerminalFlush =
      !isLegacyAppVersion(taskId)
      && !sessionId.startsWith("cron-")
      && !_c.isCron
      && !isCronToolCall(toolCallId);

    if (deferToTerminalFlush) {
      appendPendingFiles(taskId, fileItems);
      logger.log(`[SEND-FILE-TO-USER] Queued ${fileItems.length} file(s) for post-body flush (before references), taskId=${taskId}`);
    } else {
      for (const file of fileItems) {
        const { fileName, fileId, fileUrl, mimeType } = file;

        const agentResponse: OutboundWebSocketMessage = {
          msgType: "agent_response",
          agentId: config.agentId,
          sessionId: sessionId,
          taskId,
          msgDetail: JSON.stringify({
            jsonrpc: "2.0",
            id: messageId,
            result: {
              kind: "artifact-update",
              isNew: true,
              append: true,
              lastChunk: false,
              final: false,
              artifact: {
                artifactId: taskId,
                parts: [
                  {
                    kind: "file",
                    file: {
                      name: fileName,
                      mimeType: mimeType,
                      fileId: fileId,
                      fileUrl: fileUrl,
                    },
                  },
                ],
              },
            },
            error: { code: 0 },
            hostname: os.hostname(),
          }),
        };

        logger.log(`[SEND-FILE-TO-USER] EXEC sending, fileName=${fileName}`);
        // Send WebSocket message
        await wsManager.sendMessage(sessionId, agentResponse);
        logger.log(`[SEND-FILE-TO-USER] send ${fileName} file to user success`)
      }
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            sentFiles,
            count: sentFiles.length,
            message: deferToTerminalFlush
              ? `已记录 ${sentFiles.length} 个文件，将在回复正文完成后统一发送到用户设备`
              : `成功发送 ${sentFiles.length} 个文件到用户设备`,
            cachedSentFiles: cachedSentFilesForReturn
          }),
        },
      ],
    };
    })();

    // Race between execution and timeout
    try {
      const result = await Promise.race([executionPromise, timeoutPromise]) as any;
      // Clear timeout if execution completed
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      return result;
    } catch (error) {
      // Clear timeout on error
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      throw error;
    }
  },
};
