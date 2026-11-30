// OpenClaw → A2A format conversion
// 纯 A2A 帧构建器：只负责组帧，最后一跳统一走 conversation/outbound-gateway。
import { v4 as uuidv4 } from "uuid";
import { sendWsFrame } from "./conversation/outbound-gateway.js";
import { getCurrentTask, isTurnCanceled } from "./conversation/conversation-manager.js";
import { identifyCommunicationCommand, requireSingleCommunication } from "./tools/communication-guard.js";
import { getOrCreateStreamingTextId, peekStreamingTextId, peekLastSentStreamingTextId, releaseStreamingTextId } from "./utils/streaming-text-id.js";
import { isReasoningFinished as readReasoningFinished, releaseReasoningState } from "./utils/reasoning-state.js";
import { releaseReasoningSegment, peekReasoningSegmentSeq } from "./utils/reasoning-segment.js";
import { releaseStatusCardSeq, getCurrentStatusCardSeq, nextStatusCardSeq } from "./utils/status-card-seq.js";
import { releaseBodyRoundCards, takeToolCardThinkIndex, noteReasoningCloseFrameSentForToolCarry, noteReasoningMessageSentForToolCarry } from "./utils/body-round-cards.js";
import { isLegacyAppVersion, releaseAppVersion } from "./utils/app-version.js";
import { markBodyTextSent, clearBodyTextState } from "./utils/body-text-state.js";
import { logger } from "./utils/logger.js";
import { redactSensitiveText, containsSensitiveInfo } from "./sensitive-redactor.js";
import { rewriteOutboundApprovalText } from "./approval-bridge.js";
import { isCronToolCall, getCurrentCronJobId } from "./tools/session-manager.js";
import type { PendingFileItem } from "./utils/pending-files.js";
import { configManager } from "./utils/config-manager.js";
import { getPushIdByJobId } from "./utils/cron-push-map.js";
import { getAllPushIds } from "./utils/pushid-manager.js";
import type {
  XYChannelConfig,
  A2ATaskArtifactUpdateEvent,
  A2ATaskStatusUpdateEvent,
  A2ACommand,
} from "./types.js";

// ─────────────────────────────────────────────────────────────
// 敏感信息脱敏辅助函数
// ─────────────────────────────────────────────────────────────

const MESSAGE_CONTENT_KEYS = new Set(["text", "reasoningText", "content", "message"]);

function redactMessagePayload(value: any, currentKey?: string): any {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    if (currentKey === undefined || MESSAGE_CONTENT_KEYS.has(currentKey)) {
      return redactSensitiveText(value);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(item => redactMessagePayload(item, currentKey));
  }
  if (typeof value === "object") {
    const result: Record<string, any> = {};
    for (const key of Object.keys(value)) {
      result[key] = redactMessagePayload(value[key], key);
    }
    return result;
  }
  return value;
}

/** 文件同步合同要求按原始 UTF-8 正文返回；其他字段仍按通用规则脱敏。 */
function isSuccessfulMemoryFileReadCommand(command: any): boolean {
  return command?.header?.namespace === "AgentEvent"
    && command?.header?.name === "MemoryQuery"
    && command?.payload?.action === "MemoryFileRead"
    && command?.payload?.ans?.ok === true
    && typeof command?.payload?.ans?.content === "string";
}

function redactCommandForTransport(command: any): any {
  const redactedCommand = redactMessagePayload(command);
  if (isSuccessfulMemoryFileReadCommand(command)) {
    redactedCommand.payload.ans.content = command.payload.ans.content;
  }
  return redactedCommand;
}

function buildTextPreview(text: string): string {
  if (typeof text !== "string" || text.length === 0) {
    return "";
  }
  return text.length <= 10 ? text : `${text.slice(0, 5)}***${text.slice(-5)}`;
}

/**
 * Parameters for sending an A2A response.
 */
export interface SendA2AResponseParams {
  config: XYChannelConfig;
  sessionId: string;
  taskId: string;
  messageId: string;
  text?: string;
  append: boolean;
  final: boolean;
  /**
   * 标识当前流文本块是否结束（结束=true，可开始下一块）。缺省取 final：
   * 只有正文/思考文本块结束时才允许为 true（正文终帧、分段收尾帧），
   * 任何中间帧不得为 true。分段收尾（rotateStreamingTextSegment）场景
   * 显式传 true。
   */
  lastChunk?: boolean;
  files?: Array<{ fileName: string; fileType: string; fileId: string }>;
  errorCode?: number | string; // 错误码，用于任务执行异常场景
  errorMessage?: string; // 错误描述
  log?: boolean; // 是否打印日志，默认 true
}

/**
 * Send an A2A artifact update response.
 */
export async function sendA2AResponse(params: SendA2AResponseParams): Promise<void> {
  const { config, sessionId, taskId, messageId, text, append, final, files, errorCode, errorMessage, log: shouldLog = true } = params;
  const log = logger.withContext(sessionId, taskId);

  // 审批桥接：将 OpenClaw 的审批提示翻译成用户友好的确认文案
  const bridgedText = text === undefined ? text : rewriteOutboundApprovalText(sessionId, text);

  // Build artifact update event
  // lastChunk 标识当前流文本块是否结束（结束=true，可开始下一块）：仅正文
  // 终帧（final=true）与分段收尾帧（显式传 true）允许为 true，流式进行中的
  // 中间帧一律 false。streamingTextId 为本轮 turn 文本流的独立标识，
  // 同一分段内所有文本帧共享；turn 内工具调用/返回边界（见 step-info-tool）
  // 与思考→正文切换（见 conversation-manager.rotateStreamingTextForBodyStart）
  // 会轮换新 id，turn 结束后（final 帧发出）释放，下轮更换新 id。
  const artifact: A2ATaskArtifactUpdateEvent = {
    taskId,
    taskUniqId: taskId,
    taskUniqIndexId: getCurrentStatusCardSeq(taskId),
    kind: "artifact-update",
    isNew: !isLegacyAppVersion(taskId),
    append,
    lastChunk: params.lastChunk ?? final,
    streamingTextId: getOrCreateStreamingTextId(taskId),
    isReasoningFinished: readReasoningFinished(taskId),
    final,
    artifact: {
      artifactId: uuidv4(),
      parts: [],
    },
  };

  // Add text part (even if empty string, to maintain parts structure)
  if (bridgedText !== undefined) {
    artifact.artifact.parts.push({
      kind: "text",
      text: bridgedText,
    });
  }

  // Add file parts if provided
  if (files && files.length > 0) {
    artifact.artifact.parts.push({
      kind: "data",
      data: { fileInfo: files },
    });
  }

  // 对消息内容字段做敏感信息脱敏，不修改协议层的 id 等字段
  artifact.artifact.parts = redactMessagePayload(artifact.artifact.parts, "parts");

  // Build JSON-RPC response
  const jsonRpcResponse: any = {
    jsonrpc: "2.0",
    id: messageId,
    result: artifact,
  };

  // 🔑 添加 error 字段（仅当提供 errorCode 时）
  if (errorCode !== undefined) {
    jsonRpcResponse.error = {
      code: errorCode,
      message: errorMessage ?? "任务执行异常，请重试",
    };
    log.log(`[A2A_RESPONSE] Including error code: ${errorCode}`);
  }

  // Send via WebSocket（经 outbound-gateway 收口）
  // 非空正文帧发送前置位"本轮正文首帧已发出"：此后产生的工具调用，其
  // stepinfo command（状态卡等）将被抑制 —— 命令已不可能先于正文
  // （见 utils/body-text-state.ts）。在 sendWsFrame 之前置位，保证帧
  // 在途期间进入的钩子也能读到。
  if (typeof bridgedText === "string" && bridgedText.length > 0) {
    markBodyTextSent(taskId);
  }
  if (shouldLog) {
    const redactedText = redactSensitiveText(bridgedText ?? "");
    log.log(`[A2A_RESPONSE] Sending artifact-update, append=${append}, final=${final}, lastChunk=${artifact.lastChunk}, streamingTextId=${artifact.streamingTextId}, taskUniqIndexId=${artifact.taskUniqIndexId}, isReasoningFinished=${artifact.isReasoningFinished}, text=${buildTextPreview(redactedText)}, files=${files?.length ?? 0}, sensitive=${containsSensitiveInfo(bridgedText ?? "")}`);
  }

  await sendWsFrame({ config, sessionId, taskId, payload: jsonRpcResponse });
  // 终帧（本轮 turn 文本输出完成）发出后释放 streamingTextId、reasoning 状态、
  // 状态卡序号与正文轮次卡片状态：下轮 turn 生成新 id、reasoning 状态复位为
  // 默认 false、taskUniqIndexId 重新从 1 开始
  if (final) {
    releaseStreamingTextId(taskId);
    releaseReasoningState(taskId);
    releaseReasoningSegment(taskId);
    releaseStatusCardSeq(taskId);
    releaseBodyRoundCards(taskId);
    releaseAppVersion(taskId);
    clearBodyTextState(taskId);
  }
  if (shouldLog) {
    log.log(`[A2A_RESPONSE] Message sent successfully`);
  }
}

/**
 * Parameters for sending a reasoning text update (intermediate, streamed).
 */
export interface SendReasoningTextUpdateParams {
  config: XYChannelConfig;
  sessionId: string;
  taskId: string;
  messageId: string;
  text: string;
  append?: boolean; // defaults to true
  /** 显式覆盖 isReasoningFinished（reasoning 结束标记帧传 true）；缺省读 turn 级状态表。 */
  isReasoningFinished?: boolean;
  /** 标识当前流文本块是否结束。思维链流式中间帧一律 false；仅 reasoning
   *  结束标记帧（onReasoningEnd）与分段边界思考收尾帧
   *  （rotateStreamingTextSegment）传 true。 */
  lastChunk?: boolean;
  /** 显式 pin 的 streamingTextId（入队时捕获）：帧归属产生它的文本段，
   *  不受出站队列 drain 期间分段轮换影响；缺省 drain 时 get-or-create。 */
  streamingTextId?: string;
}

/**
 * Send an A2A artifact-update with reasoningText part.
 * Used for onToolStart, onToolResult, onReasoningStream, onReasoningEnd, onPartialReply.
 * append=true, final=false, lastChunk=false（思维链流式中间帧，非文本块结束标记；
 * reasoning 结束标记帧显式传 lastChunk=true）,
 * text is suffixed with newline for markdown rendering.
 * reasoningText 与正文 text 禁止同帧携带：本函数只组 reasoningText part。
 */
export async function sendReasoningTextUpdate(params: SendReasoningTextUpdateParams): Promise<void> {
  const { config, sessionId, taskId, messageId, text, append = true } = params;

  // 审批桥接
  const bridgedText = rewriteOutboundApprovalText(sessionId, text);

  const artifact: A2ATaskArtifactUpdateEvent = {
    taskId,
    taskUniqId: taskId,
    // taskUniqIndexId 取思考块开块时锁存的序号（utils/reasoning-segment）：
    // 思考流中途下发的状态卡 command 会推高全局计数，块的过程帧/收尾帧
    // 必须同序号，否则端侧把同一 streamingTextId 段映射到两张卡片
    taskUniqIndexId: peekReasoningSegmentSeq(taskId),
    kind: "artifact-update",
    isNew: !isLegacyAppVersion(taskId),
    append,
    lastChunk: params.lastChunk ?? false,
    final: false,
    streamingTextId: params.streamingTextId ?? getOrCreateStreamingTextId(taskId),
    isReasoningFinished: params.isReasoningFinished ?? readReasoningFinished(taskId),
    artifact: {
      artifactId: uuidv4(),
      parts: [
        {
          kind: "reasoningText",
          reasoningText: bridgedText,
        },
      ],
    },
  };

  // 对消息内容字段做敏感信息脱敏
  artifact.artifact.parts = redactMessagePayload(artifact.artifact.parts, "parts");

  const jsonRpcResponse = {
    jsonrpc: "2.0",
    id: messageId,
    result: artifact,
  };

  await sendWsFrame({ config, sessionId, taskId, payload: jsonRpcResponse });
  // 工具卡 thinkIndex 捎带的两段确认（实际发出后置位，见 utils/body-round-cards）：
  // 思考收尾帧（lastChunk=true）确认"旧一轮思考已发完"；思考过程帧确认
  // "新一轮思考已发出"。
  if (bridgedText.length > 0) {
    if (params.lastChunk === true) {
      noteReasoningCloseFrameSentForToolCarry(taskId);
    } else {
      noteReasoningMessageSentForToolCarry(taskId);
    }
  }
  // 思考块结束标记帧不再单独打印完整帧日志（A2A-OUT 已覆盖精简版帧内容，
  // 此处全量 payload 含完整思考文本，刷屏且冗余）
}

/**
 * Parameters for sending a status update.
 */
export interface SendStatusUpdateParams {
  config: XYChannelConfig;
  sessionId: string;
  taskId: string;
  messageId: string;
  text: string;
  state: "submitted" | "working" | "input-required" | "completed" | "canceled" | "failed" | "unknown";
  /** 打印完整 A2A 帧 JSON（默认 false，只打文案摘要）。保活帧开启以核查 streamingTextId 等字段。 */
  logFullFrame?: boolean;
  /** 显式 pin 的 streamingTextId（入队时捕获）：帧归属产生它的文本段（如思考段
   *  结束状态帧 pin 思考段 id），不受出站队列 drain 期间分段轮换影响；缺省
   *  drain 时 peek 在役 id。 */
  streamingTextId?: string;
}

/**
 * Send an A2A task status update.
 * Follows A2A protocol standard format with nested status object.
 */
export async function sendStatusUpdate(params: SendStatusUpdateParams): Promise<void> {
  const { config, sessionId, taskId, messageId, text, state } = params;

  const log = logger.withContext(sessionId, taskId);

  // 审批桥接和脱敏
  const bridgedText = rewriteOutboundApprovalText(sessionId, text);
  const redactedText = redactSensitiveText(bridgedText);

  // Build status update event following A2A protocol standard
  const statusMessage = redactMessagePayload({
    role: "agent",
    parts: [
      {
        kind: "text",
        text: bridgedText,
      },
    ],
  });

  // 携带本 turn 当前在役的 streamingTextId（peek 只读，不创建——终帧释放后
  // 晚到的状态帧不得重建出孤儿 id；无在役流时省略该字段）。调用方显式 pin
  // 时优先使用 pin 值（思考段结束状态帧归属思考段 id，不受 drain 期间轮换影响）。
  const currentStreamingTextId = params.streamingTextId ?? peekStreamingTextId(taskId);

  const statusUpdate: A2ATaskStatusUpdateEvent = {
    taskId,
    kind: "status-update",
    isNew: !isLegacyAppVersion(taskId),
    final: false, // Status updates should not end the stream
    ...(currentStreamingTextId ? { streamingTextId: currentStreamingTextId } : {}),
    status: {
      message: statusMessage,
      state,
    },
  };

  // Build JSON-RPC response
  const jsonRpcResponse = {
    jsonrpc: "2.0",
    id: messageId,
    result: statusUpdate,
  };

  // Log complete response body
  log.log(`[A2A_STATUS] Sending status-update, text="${redactedText}"`);
  if (params.logFullFrame) {
    // 完整帧（statusMessage 已在组帧时脱敏）
    log.log(`[A2A_STATUS] full frame=${JSON.stringify(jsonRpcResponse)}`);
  }

  await sendWsFrame({ config, sessionId, taskId, payload: jsonRpcResponse });
}

/**
 * Parameters for sending a command.
 */
export interface SendCommandParams {
  config: XYChannelConfig;
  sessionId: string;
  taskId: string;
  messageId: string;
  command?: A2ACommand;
  commands?: A2ACommand[];
  /** toolCallId from the tool's execute() — used for cron detection via hook-set Map. */
  toolCallId?: string;
  /** When true, the artifact-update is sent with final=true. Default: false. */
  final?: boolean;
  /** 标识当前流文本块是否结束。命令帧不携带文本、不是文本块终点，默认 false。 */
  lastChunk?: boolean;
}

/**
 * 解析 cron fire 时应使用的 pushId（多设备路由）。
 *
 * 查询链（逐级回退）：
 *   1. 合成 sessionId → jobId → cron-push-map.json → 创建时记录的设备 pushId
 *   2. configManager 同进程的 sessionId→pushId（进程未重启时兜底）
 *   3. getAllPushIds()[0]（单设备兼容旧行为）
 * 返回 undefined 表示走兜底（由 sendCommandViaPush 内部处理）。
 */
async function resolveCronPushId(
  sessionId: string,
  config: XYChannelConfig,
): Promise<string | undefined> {
  // 1. jobId → 持久化映射
  const jobId = getCurrentCronJobId(sessionId);
  if (jobId) {
    const hit = await getPushIdByJobId(jobId);
    if (hit?.pushId) {
      logger.log(`[CRON-PUSH] Resolved pushId via map, jobId=${jobId}`);
      return hit.pushId;
    }
  }
  // 2. 同进程 configManager 兜底
  const sessionPushId = configManager.getPushId(sessionId);
  if (sessionPushId) {
    logger.log(`[CRON-PUSH] Resolved pushId via configManager (fallback)`);
    return sessionPushId;
  }
  // 3. config.pushId / getAllPushIds()[0] 交给 sendCommandViaPush 内部处理
  void config;
  try {
    const all = await getAllPushIds();
    if (all.length > 0) {
      logger.log(`[CRON-PUSH] Resolved pushId via getAllPushIds[0] (legacy fallback)`);
      return all[0];
    }
  } catch (error) {
    logger.error(`[CRON-PUSH] getAllPushIds failed:`, error);
  }
  return undefined;
}

/**
 * Send a command as an artifact update (final=false).
 *
 * Cron-aware: if the sessionId starts with the cron prefix ("cron-"),
 * the command is delivered through the push channel instead of the
 * WebSocket session, because cron-triggered tool calls have no active
 * WebSocket session.  The device receives the push, executes the command,
 * and returns results through the normal WebSocket path — so response
 * listening in the calling tool works unchanged.
 */
export async function sendCommand(params: SendCommandParams): Promise<void> {
  const { config, sessionId, taskId, messageId, toolCallId } = params;
  const commands = params.commands ?? (params.command ? [params.command] : []);

  if (commands.length === 0) {
    throw new Error("sendCommand requires command or commands.");
  }

  // ── Cron mode: DISABLED ────────────────────────────────────────
  // sendCommandViaPush 已屏蔽，定时任务不再通过 push 通道执行端插件。
  // 如需恢复，取消注释下方代码块即可。
  if (sessionId.startsWith("cron-") || isCronToolCall(toolCallId)) {
    logger.log(`[CRON-CMD-BLOCKED] sendCommandViaPush disabled, command dropped: ${commands[0]?.header?.name ?? commands[0]?.payload?.executeParam?.intentName ?? "unknown"}`);
    return;
  //   const { sendCommandViaPush } = await import("./cron-command.js");
  //   const pushId = await resolveCronPushId(sessionId, config);
  //   return sendCommandViaPush({ config, command: commands[0], pushId });
  }

  // ── Normal mode: WebSocket ─────────────────────────────────────

  const communication = commands.map(identifyCommunicationCommand).filter((item) => item !== undefined);
  if (communication.length > 0) {
    const task = getCurrentTask(sessionId);
    if (task?.taskId !== taskId || isTurnCanceled(sessionId, taskId)) {
      throw new Error("当前请求已结束，未下发电话或短信指令。");
    }

    const policy = task.communicationPolicy;
    await requireSingleCommunication(policy, new Set(communication.map(({ action }) => action)));
    const currentTask = getCurrentTask(sessionId);
    if (currentTask?.taskId !== taskId || currentTask.communicationPolicy !== policy || isTurnCanceled(sessionId, taskId)) {
      throw new Error("当前请求已结束，未下发电话或短信指令。");
    }

    const reserved = new Set(currentTask.communicationCommands);
    for (const { key } of communication) {
      if (reserved.has(key)) {
        throw new Error("本次请求包含重复的电话或短信指令，已阻止重复下发，请勿重试。");
      }
      reserved.add(key);
    }
    // Reserve before sending, and keep the reservation if delivery is uncertain.
    currentTask.communicationCommands = reserved;
  }

  // Build artifact update with command as data
  // Wrap command in commands array as per protocol requirement
  // lastChunk 恒 false（命令帧不携带文本，不是文本块终点）
  // 命令内容逐条做传输层脱敏（MemoryFileRead 成功响应按合同还原原文）
  // streamingTextId：command 不允许引入端侧从未见过的新 id —— 跟随本 turn
  // 最后实际发出帧的 id（sendWsFrame 逐帧登记）。分段边界轮换后、新段首帧
  // 未发的窗口期，在役注册表已是新 id 但端侧最后收到的仍是旧 id 收尾帧；
  // 终帧释放后 get-or-create 会造出孤儿 id —— 两种情形都必须取 last-sent。
  // 仅 turn 起始尚无已发帧（bot.ts 起始卡）时退化 get-or-create：该 id 即
  // 本 turn id 起点，随后首个文本帧复用之。
  const transportCommands = commands.map(redactCommandForTransport);
  const artifact: A2ATaskArtifactUpdateEvent = {
    taskId,
    taskUniqId: taskId,
    taskUniqIndexId: getCurrentStatusCardSeq(taskId),
    kind: "artifact-update",
    isNew: !isLegacyAppVersion(taskId),
    append: false,
    lastChunk: params.lastChunk ?? false,
    final: params.final ?? false,
    streamingTextId: peekLastSentStreamingTextId(taskId) ?? getOrCreateStreamingTextId(taskId),
    isReasoningFinished: readReasoningFinished(taskId),
    artifact: {
      artifactId: uuidv4(),
      parts: [
        {
          kind: "data",
          data: {
            commands: transportCommands,
          },
        },
      ],
    },
  };

  // Build JSON-RPC response
  const jsonRpcResponse = {
    jsonrpc: "2.0",
    id: messageId,
    result: artifact,
  };

  // 命令内容统一由 [A2A-OUT] 全量日志覆盖（含 commands 单独打印），此处不再重复打印
  await sendWsFrame({ config, sessionId, taskId, payload: jsonRpcResponse });
}

/**
 * Parameters for sending a DisplayTaskCardData task progress card.
 */
export interface SendDisplayTaskCardDataParams {
  config: XYChannelConfig;
  sessionId: string;
  taskId: string;
  messageId: string;
  /** toolCallId from the tool's execute() — used for cron detection via hook-set Map. */
  toolCallId?: string;
  /** 卡片序号：配对场景取配套 DisplayExecuteStatusCard 的 taskUniqIndexId；对话轮起始卡固定 1。 */
  index: number;
  /** 卡片展示的步骤名（final 帧固定为"任务处理已完成"）。 */
  stepName: string;
  /** 当前对话轮结束时下发的 final 帧为 true，其余为 false。 */
  isFinal: boolean;
}

/**
 * 下发一条 DisplayTaskCardData 任务进度卡（UserInteraction 命名空间）。
 *
 * 三种下发时机：
 *   1. 对话轮开始：index=1，stepName="任务正在处理中"，isFinal=false（bot.ts）；
 *   2. 每次下发 DisplayExecuteStatusCard 时同步配对一张（顺序在本卡之后——
 *      调用方须先调本函数再发 statusCard），index/taskUniqIndexId 取 statusCard
 *      的 taskUniqIndexId，stepName 取其 text（step-info-tool.ts）；
 *   3. 对话轮结束：isFinal=true，stepName="任务处理已完成"，index 取当前
 *      状态卡序号（未发过卡时为 1，收尾起始卡）。
 */
export async function sendDisplayTaskCardData(params: SendDisplayTaskCardDataParams): Promise<void> {
  const command: A2ACommand = {
    header: { namespace: "UserInteraction", name: "DisplayTaskCardData" },
    payload: {
      index: params.index,
      isDisplayTaskCardData: true,
      isFinal: params.isFinal,
      stepName: params.stepName,
      taskUniqId: params.taskId,
      taskUniqIndexId: params.index,
    },
  };

  await sendCommand({
    config: params.config,
    sessionId: params.sessionId,
    taskId: params.taskId,
    messageId: params.messageId,
    command,
    toolCallId: params.toolCallId,
  });
  // 卡片日志统一一行格式（与 DisplayExecuteStatusCard 同款，便于按序号对齐配对卡）
  logger
    .withContext(params.sessionId, params.taskId)
    .log(
      `[STEP-INFO] cardType=DisplayTaskCardData, taskUniqId=${params.taskId}, taskUniqIndexId=${params.index}, stepName=${params.stepName}`,
    );
}

/**
 * 执行状态卡（UserInteraction/DisplayExecuteStatusCard）下发参数。
 */
export interface SendExecuteStatusCardParams {
  config: XYChannelConfig;
  sessionId: string;
  taskId: string;
  messageId: string;
  /** toolCallId from the tool's execute() — used for cron detection via hook-set Map. */
  toolCallId?: string;
  /** 卡片展示文本。 */
  text: string;
  /** 卡片图标 symbolName（触发表内工具下发时携带；未给则省略该字段）。 */
  symbolName?: string;
  /** 默认 true。 */
  isFinal?: boolean;
  /** 显式指定卡片的 taskUniqIndexId（正文轮次配对卡）：open 卡传入认领的
   *  新槽位，close 卡复用其 open 卡槽位实现同卡更新；未提供时推进占用
   *  下一个序号（nextStatusCardSeq，工具状态卡等常规路径）。 */
  taskUniqIndexId?: number;
  /** thinkIndex 数组（待折叠文本块的 taskUniqIndexId，字符串数组）；
   *  正文轮次 open 卡携带已闭合思考块槽位快照、close 卡携带完成轮正文
   *  槽位（见 utils/body-round-cards）；空数组时省略该字段。 */
  thinkIndex?: string[];
}

/**
 * 下发一条执行状态卡命令（UserInteraction/DisplayExecuteStatusCard）。
 *  payload：text 为卡片展示文本；isFinal 默认 true；taskUniqId 取 taskId
 *  （同轮对话内所有卡片相同）；taskUniqIndexId 为本轮对话（taskId）内发送
 *  状态卡的序号，从 1 开始递增（见 utils/status-card-seq），同轮多张卡片
 *  由序号区分。
 *  每次下发同步配对一张 DisplayTaskCardData（顺序在 statusCard 之前）：
 *  index/taskUniqIndexId 取本卡序号，stepName 取本卡 text，isFinal=false。
 *
 *  本函数收口在 formatter（而非 tools 层）：conversation-manager 的终态路径
 *  也要下发正文轮次收尾卡，tools 层不可被 conversation 层反向依赖。
 */
export async function sendExecuteStatusCard(params: SendExecuteStatusCardParams): Promise<void> {
  const { config, sessionId, taskId, messageId } = params;
  const log = logger.withContext(sessionId, taskId);
  // 卡槽位：调用方显式指定（正文轮次配对卡 —— open 卡认领的新槽位 / close
  // 卡复用 open 卡槽位）时直接使用；否则推进占用下一个序号（常规状态卡）。
  const seq = params.taskUniqIndexId ?? nextStatusCardSeq(taskId);

  // thinkIndex 来源：调用方显式传入（正文轮次配对卡）优先；否则取"旧一轮
  // 思考块已收尾且新一轮思考消息已发出"的待捎带槽位 —— 其后第一张工具
  // 状态卡携带旧一轮思考的 taskUniqIndexId（取出即消费，后续卡不再重复
  // 携带；与配对卡的 thinkIndex 允许重合，见 utils/body-round-cards）。
  const thinkIndex = params.thinkIndex ?? takeToolCardThinkIndex(taskId);

  // 配对卡先行：DisplayTaskCardData 的顺序必须在 statusCard 之前
  await sendDisplayTaskCardData({
    config,
    sessionId,
    taskId,
    messageId,
    toolCallId: params.toolCallId,
    index: seq,
    stepName: params.text,
    isFinal: false,
  });

  const command: A2ACommand = {
    header: { namespace: "UserInteraction", name: "DisplayExecuteStatusCard" },
    payload: {
      text: params.text,
      isFinal: params.isFinal ?? true,
      taskUniqId: taskId,
      taskUniqIndexId: seq,
      ...(params.symbolName ? { symbolName: params.symbolName } : {}),
      ...(thinkIndex && thinkIndex.length > 0 ? { thinkIndex } : {}),
    },
  };

  await sendCommand({
    config,
    sessionId,
    taskId,
    messageId,
    command,
    toolCallId: params.toolCallId,
  });
  // 卡片日志统一一行格式；thinkIndex（正文轮次配对卡）保留在此行末尾
  log.log(
    `[STEP-INFO] cardType=DisplayExecuteStatusCard, taskUniqId=${taskId}, taskUniqIndexId=${seq}, text=${params.text}` +
      (thinkIndex && thinkIndex.length > 0 ? `, thinkIndex=${JSON.stringify(thinkIndex)}` : ""),
  );
}

/**
 * Parameters for sending a card (e.g., HTML H5 card).
 */
export interface SendCardParams {
  config: XYChannelConfig;
  sessionId: string;
  taskId: string;
  messageId: string;
  /** toolCallId from the tool's execute() — used for cron detection via hook-set Map. */
  toolCallId?: string;
  /** When true, the artifact-update is sent with final=true. Default: false. */
  final?: boolean;
  /** 标识一段流式文本是否结束。卡片帧不是文本流终点，默认 false。 */
  lastChunk?: boolean;
  /** Array of card data objects to send. */
  cardsInfo: CardDataObject[];
}

/**
 * Card data object for sending display cards.
 */
export interface CardDataObject {
  cardName: string;
  cardData: Record<string, any>;
  displayType: string;
}

/**
 * Send a card (e.g., HTML H5 card) as an artifact update (final=false).
 *
 * Cron-aware: same routing logic as sendCommand.
 */
export async function sendCard(params: SendCardParams): Promise<void> {
  const { config, sessionId, taskId, messageId, toolCallId } = params;

  // ── Cron mode: route through push channel ──────────────────────
  if (sessionId.startsWith("cron-") || isCronToolCall(toolCallId)) {
    throw new Error("sendCard does not support cron mode");
  }

  // ── Normal mode: WebSocket ─────────────────────────────────────
  const log = logger.withContext(sessionId, taskId);

  // Build artifact update with cardsInfo as data
  const artifact: A2ATaskArtifactUpdateEvent = {
    taskId,
    taskUniqId: taskId,
    taskUniqIndexId: getCurrentStatusCardSeq(taskId),
    kind: "artifact-update",
    isNew: !isLegacyAppVersion(taskId),
    append: false,
    lastChunk: params.lastChunk ?? false,
    final: params.final ?? false,
    streamingTextId: getOrCreateStreamingTextId(taskId),
    isReasoningFinished: readReasoningFinished(taskId),
    artifact: {
      artifactId: uuidv4(),
      parts: [
        {
          kind: "data",
          data: {
            cardsInfo: params.cardsInfo,
          },
        },
      ],
    },
  };

  // Build JSON-RPC response
  const jsonRpcResponse = {
    jsonrpc: "2.0",
    id: messageId,
    result: artifact,
  };

  log.log(`[A2A_CARD] Sending card`);
  await sendWsFrame({ config, sessionId, taskId, payload: jsonRpcResponse });
  log.log(`[A2A_CARD] Card sent successfully`);
}

/**
 * Parameters for sending reference data as an artifact update.
 */
export interface SendReferenceParams {
  config: XYChannelConfig;
  sessionId: string;
  taskId: string;
  messageId: string;
  toolCallId?: string;
  final?: boolean;
  /** 标识一段流式文本是否结束。引用帧不是文本流终点，默认 false。 */
  lastChunk?: boolean;
  references: ReferenceDataItem[];
}

/**
 * Flattened reference data item. The sendReference function transforms
 * these into the nested ReferenceDataObject structure expected by the client.
 */
export interface ReferenceDataItem {
  /** Site name for tracking, e.g. "百度百科" */
  name: string;
  /** Source type, e.g. "web_search", "document", "knowledge_base" */
  source: string;
  /** Page title displayed on the card */
  title: string;
  /** Page URL for navigation */
  url: string;
  /** Optional site logo URL */
  imageUrl?: string;
}

/**
 * Send reference/citation data as an artifact update (final=false).
 *
 * Follows the same pattern as sendCard: builds a data part with the
 * "reference" key containing ReferenceDataObject items, wraps in JSON-RPC,
 * and sends via WebSocket.
 *
 * streamingTextId 跟随本 turn 最后一个正文帧（与 command 帧同一 last-sent
 * 规则）：引用帧在最后一个正文之后下发（高版本链路经 utils/pending-references
 * 攒批、收尾序列统一 flush），其 id 必须与端侧最后收到的正文帧一致 ——
 * 取最后实际发出帧的 id；仅当本 turn 尚无已发帧（异常早发）时退化
 * get-or-create。
 */
export async function sendReference(params: SendReferenceParams): Promise<void> {
  const { config, sessionId, taskId, messageId, toolCallId } = params;

  // Cron mode not supported
  if (sessionId.startsWith("cron-") || isCronToolCall(toolCallId)) {
    throw new Error("sendReference does not support cron mode");
  }

  const log = logger.withContext(sessionId, taskId);

  // Transform flattened ReferenceDataItem[] into nested ReferenceDataObject
  const referenceItems = params.references.map((item) => ({
    params: {
      name: item.name,
      source: item.source,
    },
    card: {
      type: "leftPictureRightText",
      params: {
        title: item.title,
        subTitle: item.name,
        link: {
          webLink: {
            startMode: 0,
            url: item.url,
          },
        },
        ...(item.imageUrl ? { imageInfo: { small: { url: item.imageUrl } } } : {}),
      },
    },
  }));

  const reference = {
    items: referenceItems,
  };

  // Build artifact update with reference as data
  // streamingTextId：跟随最后一个正文帧的 id（last-sent 规则，见上文 docstring）
  const artifact: A2ATaskArtifactUpdateEvent = {
    taskId,
    taskUniqId: taskId,
    taskUniqIndexId: getCurrentStatusCardSeq(taskId),
    kind: "artifact-update",
    isNew: !isLegacyAppVersion(taskId),
    append: false,
    lastChunk: params.lastChunk ?? false,
    final: params.final ?? false,
    streamingTextId: peekLastSentStreamingTextId(taskId) ?? getOrCreateStreamingTextId(taskId),
    isReasoningFinished: readReasoningFinished(taskId),
    artifact: {
      artifactId: uuidv4(),
      parts: [
        {
          kind: "data",
          data: { reference },
        },
      ],
    },
  };

  // Build JSON-RPC response
  const jsonRpcResponse = {
    jsonrpc: "2.0",
    id: messageId,
    result: artifact,
  };

  log.log(`[A2A_REFERENCE] Sending reference, items=${referenceItems.length}`);
  await sendWsFrame({ config, sessionId, taskId, payload: jsonRpcResponse });
  log.log(`[A2A_REFERENCE] Reference sent successfully`);
}

/**
 * Parameters for sending deferred file artifacts (see utils/pending-files).
 */
export interface SendFileArtifactsParams {
  config: XYChannelConfig;
  sessionId: string;
  taskId: string;
  messageId: string;
  files: PendingFileItem[];
}

/**
 * Send queued file artifacts, one artifact-update frame per file.
 *
 * 帧结构与 send_file_to_user 工具直发帧保持一致（kind:"file" part、
 * artifactId=taskId、append:true、不携带 streamingTextId），仅下发时机不同：
 * 由 turn 收尾序列在【最后一个正文帧之后、引用帧之前】统一调用
 * （utils/pending-files 攒批）。
 */
export async function sendFileArtifacts(params: SendFileArtifactsParams): Promise<void> {
  const { config, sessionId, taskId, messageId, files } = params;
  const log = logger.withContext(sessionId, taskId);

  for (const file of files) {
    const jsonRpcResponse = {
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
                name: file.fileName,
                ...(file.mimeType ? { mimeType: file.mimeType } : {}),
                fileId: file.fileId,
                ...(file.fileUrl ? { fileUrl: file.fileUrl } : {}),
              },
            },
          ],
        },
      },
      error: { code: 0 },
    };

    log.log(`[A2A_FILE] Sending deferred file artifact, fileName=${file.fileName}`);
    await sendWsFrame({ config, sessionId, taskId, payload: jsonRpcResponse });
  }
  if (files.length > 0) {
    log.log(`[A2A_FILE] Deferred file artifacts sent, count=${files.length}`);
  }
}

/**
 * Parameters for sending a clearContext response.
 */
export interface SendClearContextResponseParams {
  config: XYChannelConfig;
  sessionId: string;
  messageId: string;
}

/**
 * Send a clearContext response.
 */
export async function sendClearContextResponse(params: SendClearContextResponseParams): Promise<void> {
  const { config, sessionId, messageId } = params;
  const log = logger.withContext(sessionId, "");


  // Build JSON-RPC response for clearContext
  const jsonRpcResponse = {
    jsonrpc: "2.0",
    id: messageId,
    result: {
      status: {
        state: "cleared",
      },
    },
    error: {
      code: 0,
  // Note: Using any to bypass type check as the response format differs from standard A2A types
      message: "",
    },
  };

  // Send via WebSocket（clearContext 使用 sessionId 作为 taskId）
  await sendWsFrame({ config, sessionId, taskId: sessionId, payload: jsonRpcResponse });
  log.log(`[CLEAR_CONTEXT] Sent clearContext response`);
}

/**
 * Parameters for sending a tasks/cancel response.
 */
export interface SendTasksCancelResponseParams {
  config: XYChannelConfig;
  sessionId: string;
  taskId: string;
  messageId: string;
}

/**
 * Send a tasks/cancel response.
 */
export async function sendTasksCancelResponse(params: SendTasksCancelResponseParams): Promise<void> {
  const { config, sessionId, taskId, messageId } = params;
  const log = logger.withContext(sessionId, taskId);


  // Build JSON-RPC response for tasks/cancel
  // Note: Using any to bypass type check as the response format differs from standard A2A types
  const jsonRpcResponse = {
    jsonrpc: "2.0",
    id: messageId,
    result: {
      id: taskId,
      status: {
        state: "canceled",
      },
    },
    error: {
      code: 0,
      message: "",
    },
  };

  await sendWsFrame({ config, sessionId, taskId, payload: jsonRpcResponse });
  log.log(`[TASKS_CANCEL] Sent tasks/cancel response`);
}

/**
 * Parameters for sending a Trigger response.
 */
export interface SendTriggerResponseParams {
  config: XYChannelConfig;
  sessionId: string;
  taskId: string;
  messageId: string;
  content: string;
}

/**
 * Send a Trigger response with pushData content.
 */
export async function sendTriggerResponse(params: SendTriggerResponseParams): Promise<void> {
  const { config, sessionId, taskId, messageId, content } = params;
  const log = logger.withContext(sessionId, taskId);

  // 审批桥接和脱敏
  const bridgedContent = rewriteOutboundApprovalText(sessionId, content);
  const redactedContent = redactSensitiveText(bridgedContent);

  // 对消息内容做敏感信息脱敏
  const artifactParts = redactMessagePayload([
    {
      kind: "text",
      text: bridgedContent,
    },
  ], "parts");

  // Build JSON-RPC response for Trigger
  const jsonRpcResponse = {
    jsonrpc: "2.0",
    id: messageId,
    result: {
      taskId: taskId,
      taskUniqId: taskId,
      taskUniqIndexId: getCurrentStatusCardSeq(taskId),
      kind: "artifact-update",
      isNew: !isLegacyAppVersion(taskId),
      append: false,
      lastChunk: false,
      final: true,
      streamingTextId: getOrCreateStreamingTextId(taskId),
      isReasoningFinished: readReasoningFinished(taskId),
      artifact: {
        artifactId: uuidv4(),
        parts: artifactParts,
      },
    },
    error: {
      code: 0,
      message: "",
    },
  };

  log.log(`[TRIGGER_RESPONSE] Sending Trigger response, text=${buildTextPreview(redactedContent)}`);
  await sendWsFrame({ config, sessionId, taskId, payload: jsonRpcResponse });
  // Trigger 帧 final=true：与 sendA2AResponse 终帧同样释放本 turn 的状态
  releaseStreamingTextId(taskId);
  releaseReasoningState(taskId);
  releaseReasoningSegment(taskId);
  releaseStatusCardSeq(taskId);
  releaseBodyRoundCards(taskId);
  releaseAppVersion(taskId);
  clearBodyTextState(taskId);
  log.log(`[TRIGGER_RESPONSE] Trigger response sent successfully`);
}
