// Reply dispatcher - completely following feishu/reply-dispatcher.ts pattern
import type { ClawdbotConfig, RuntimeEnv, ReplyPayload } from "openclaw/plugin-sdk";
import { getXYRuntime } from "../runtime.js";
import { sendA2AResponse, sendStatusUpdate, sendReasoningTextUpdate, sendCommand, sendDisplayTaskCardData, sendExecuteStatusCard, sendReference, sendFileArtifacts } from "../formatter.js";
import { resolveXYConfig } from "../config.js";
import type { A2ACommand, RunCrossTaskContext, XYChannelConfig } from "../types.js";
import { clearRunCrossTaskSentFiles, getCurrentSessionContext } from "../tools/session-manager.js";
import fs from "fs/promises";
import path from "path";
import { logger } from "../utils/logger.js";
import { reportSessionTerminal, isTimeoutLikeError } from "../utils/session-status-reporter.js";
import { getSelectedEntitlementFailureReply, selectEntitlementFailureReply } from "../utils/entitlement-failure.js";
import {
  getWaitState,
  clearWaitState,
  getCurrentTask,
  getCurrentTaskId,
  getCurrentMessageId,
  getOrCreateSession,
  startStatusHeartbeat,
  stopStatusHeartbeat,
  setSessionState,
  clearTurnInflight,
  isTurnCanceled,
  isTurnSuperseded,
  deliverSubagentFinalResult,
  rotateStreamingTextForBodyStart,
  rotateStreamingTextForReasoningStart,
  maybeEnqueueBodyRoundStartCards,
} from "../conversation/conversation-manager.js";
import { StreamAssembler } from "../conversation/stream-assembler.js";
import { markReasoningFinished, markReasoningStreaming } from "../utils/reasoning-state.js";
import { isBodyTextSent } from "../utils/body-text-state.js";
import {
  noteStreamActivity,
  clearStreamActivity,
  isSteerSuppressed,
  liftSteerSuppression,
  noteSteerSuppressedDrop,
} from "../utils/steer-suppression.js";
import {
  noteReasoningSnapshot,
  peekReasoningSegmentText,
  peekReasoningSegmentSeq,
  isReasoningSegmentOpen,
  closeReasoningSegment,
  cutReasoningSegment,
} from "../utils/reasoning-segment.js";
import { getOrCreateStreamingTextId } from "../utils/streaming-text-id.js";
import { drainPendingReferences } from "../utils/pending-references.js";
import { drainPendingFiles } from "../utils/pending-files.js";
import { getCurrentStatusCardSeq } from "../utils/status-card-seq.js";
import { markReasoningBlockClosed, takeOpenBodyRoundCardIndex, noteReasoningBlockClosedForToolCarry } from "../utils/body-round-cards.js";
import { isLockFailure, LOCK_FAILURE_REPLY } from "../utils/lock-failure.js";
import { clearPendingLockFailure, consumePendingLockFailure } from "../conversation/lock-failure-tracker.js";

// ⚙️ 前缀是 openclaw 系统消息稳定标记（infra/system-message.ts SYSTEM_MARK）。
// ACP 绑定会话 turn 结束会以 kind=final 尾随投递系统诊断通知（如
// "Session ids resolved"），deliver 捕获权威文本时必须排除，否则最终帧
// 会把答案替换成通知。
const SYSTEM_NOTICE_MARK = "⚙️";
function isSystemNoticeText(text: string): boolean {
  return text.trimStart().startsWith(SYSTEM_NOTICE_MARK);
}

// ⚠️ openclaw 侧将“上下文溢出 / 自动压缩失败 / 预压缩失败”等技术性英文失败文案
// 直接作为最终回复下发给用户，通道层此前未做任何中文化，中文用户会看到英文报错。
// 这里对特征鲜明、不可能出现在正常中文回复里的稳定开头做前缀匹配，整段替换为
// 中文兜底提示，避免裸英文技术报错暴露给用户；不使用模糊子串，以免误伤正常回复。
interface OpenclawFailureRule {
  /** 英文失败文案的稳定开头（唯一、可区分）。 */
  prefixRe: RegExp;
  /** 命中后整段替换为的中文兜底文案。 */
  replacement: string;
}

const OPENCLAW_FAILURE_RULES: OpenclawFailureRule[] = [
  {
    // #1 buildContextOverflowRecoveryText：Auto-compaction could not recover this turn...
    // 前缀 ⚠️ 视 openclaw 实际输出可有可无：⚠ 与变体选择符是两个码点，必须整体用
    // (?:⚠️)? 做成可选，不能写 ⚠️?（那样 ? 仅作用于变体选择符，⚠ 仍是强制）。
    // 且真实消息在 this 与 turn 之间可能插入换行（this \r\nturn），
    // 故用 [\s\S]{0,3} 容忍最多 3 个任意字符（空格/CR/LF）以兼容换行。
    prefixRe: /^(?:⚠️)?\s*Auto-compaction could not recover this[\s\S]{0,3}turn/i,
    replacement:
      "⚠️ 上下文处理过程中出现异常，未能完成回复。建议清除当前上下文后重试。",
  },
  {
    // #2 CONTEXT_OVERFLOW_ERROR_MESSAGE：Context overflow: prompt too large for the model...
    prefixRe: /^(?:⚠️)?\s*Context overflow:\s*prompt too large for the model/i,
    replacement:
      "⚠️ 上下文长度超出模型限制，未能完成回复。建议清除当前上下文（新建/重置会话）后重试。",
  },
  {
    // #3 buildPreflightCompactionFailureText：This conversation is too long...
    prefixRe: /^(?:⚠️)?\s*This conversation is too long,\s*and OpenClaw couldn\'t shorten it\b/i,
    replacement:
      "⚠️ 上下文内容过长且整理失败，未能完成回复。建议清除当前上下文后重试。",
  },
];

/** 将 openclaw 技术性英文失败文案替换为中文兜底提示；未命中则原样返回。 */
function rewriteOpenclawFailureText(text: string): string {
  if (!text) {
    return text;
  }
  for (const rule of OPENCLAW_FAILURE_RULES) {
    if (rule.prefixRe.test(text.trimStart())) {
      return rule.replacement;
    }
  }
  return text;
}

export interface CreateXYReplyDispatcherParams {
  cfg: ClawdbotConfig;
  runtime: RuntimeEnv;
  sessionId: string;
  taskId: string;
  messageId: string;
  accountId: string;
  /** OpenClaw sessionKey，用于把 lifecycle 锁错误关联到当前 A2A turn。 */
  sessionKey?: string;
  /** Called at end of onIdle, after final frame is sent. openclaw's waitForIdle() does
   *  not await the async onIdle, so cleanup must happen inside onIdle itself. */
  onIdleComplete?: () => void | Promise<void>;
}

const TEMP_FILE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const RUN_CROSS_TASK_LOG_TAG = "[RunCrossTask]";

function buildDistributionStatusCommand(context: RunCrossTaskContext): A2ACommand {
  return {
    header: {
      namespace: "DistributionInteraction",
      name: "DistributionStatus",
    },
    payload: {
      agentId: context.agentId,
      isDistributed: true,
      networkId: context.networkId,
      distributionType: "softbus",
      distributionExecutePolicy: "backgroundExecution",
    },
  };
}

function buildCrossTaskExecuteResultCommand(
  code: string,
  message: string,
  sentFiles: NonNullable<RunCrossTaskContext["sentFiles"]> = [],
): A2ACommand {
  return {
    header: {
      namespace: "DistributionInteraction",
      name: "CrossTaskExecuteResult",
    },
    payload: {
      code,
      message,
      sentFiles,
    },
  };
}

async function sendRunCrossTaskResult(params: {
  config: XYChannelConfig;
  sessionId: string;
  taskId: string;
  messageId: string;
  context: RunCrossTaskContext;
  resultCode: string;
  resultMessage: string;
}): Promise<void> {
  const { config, sessionId, taskId, messageId, context, resultCode, resultMessage } = params;
  const sentFiles = Array.isArray(context.sentFiles) ? context.sentFiles : [];
  const fileCardCount = sentFiles.length;
  const statusCommand = buildDistributionStatusCommand(context);
  const resultCommand = buildCrossTaskExecuteResultCommand(resultCode, resultMessage, sentFiles);

  try {
    await sendCommand({
      config,
      sessionId,
      taskId,
      messageId,
      commands: [statusCommand, resultCommand],
    });
    logger.log(`${RUN_CROSS_TASK_LOG_TAG} sent cross-task result, sessionId=${sessionId}, taskId=${taskId}, code=${resultCode}, fileCardCount=${fileCardCount}, messageLength=${resultMessage.length}`);
  } finally {
    clearRunCrossTaskSentFiles(context);
    logger.log(`${RUN_CROSS_TASK_LOG_TAG} cleared cross-task sentFiles, sessionId=${sessionId}, taskId=${taskId}, clearedFileCardCount=${fileCardCount}`);
  }
}

/**
 * 清理 /tmp/xy_channel 目录中超过 24 小时的旧文件
 */
export async function cleanupStaleTempFiles(tempDir: string = "/tmp/xy_channel"): Promise<void> {
  try {
    const stats = await fs.stat(tempDir).catch(() => null);
    if (!stats?.isDirectory()) {
      return;
    }

    const files = await fs.readdir(tempDir);
    const now = Date.now();
    let cleanedCount = 0;

    for (const file of files) {
      const filePath = path.join(tempDir, file);
      try {
        const fileStat = await fs.stat(filePath);
        if (now - fileStat.mtimeMs > TEMP_FILE_TTL_MS) {
          await fs.unlink(filePath);
          cleanedCount++;
        }
      } catch (err) {
        // 忽略单个文件处理失败
      }
    }

    if (cleanedCount > 0) {
      logger.log(`[CLEANUP] Cleaned ${cleanedCount} stale files (>${TEMP_FILE_TTL_MS / 1000 / 3600}h) from ${tempDir}`);
    }
  } catch (err) {
    logger.error(`[CLEANUP] Failed to cleanup temp dir:`, err);
  }
}

/**
 * Create a reply dispatcher for XY channel messages.
 * Follows feishu pattern with status updates and streaming support.
 * Runtime is expected to be validated before calling this function.
 */
export function createXYReplyDispatcher(params: CreateXYReplyDispatcherParams): any {
  const { cfg, runtime, sessionId, taskId, messageId, accountId, onIdleComplete, sessionKey } = params;
  clearPendingLockFailure(sessionKey);

  // fallback taskId/messageId（当对话管理层任务链为空时使用）
  const currentFallbackTaskId = taskId;
  const currentFallbackMessageId = messageId;

  // 跨链读取：steer 消息通过对话管理层更新任务链，这里读取最新 taskId
  const getActiveTaskId = (): string => {
    return getCurrentTaskId(sessionId) ?? currentFallbackTaskId;
  };

  const getActiveMessageId = (): string => {
    return getCurrentMessageId(sessionId) ?? currentFallbackMessageId;
  };

  // Create a scoped logger that always uses this session's sessionId
  // and dynamically resolves the latest taskId
  const scopedLog = () => logger.withContext(sessionId, getActiveTaskId());

  scopedLog().log(`[DISPATCHER-CREATE] Creating dispatcher`);

  const core = getXYRuntime();
  const config: XYChannelConfig = resolveXYConfig(cfg);
  // Simplified prefix context for single-account Xiaoyi channel
  const prefixContext = {
    responsePrefix: undefined,
    responsePrefixContextProvider: undefined,
    onModelSelected: undefined,
  };

  let hasSentResponse = false;
  let finalSent = false;
  let lastDispatchError: unknown;

  // 思考快照/段文本状态由 utils/reasoning-segment.ts 按 taskId 维护（含分段
  // 基线剥离与开放标记），供 onReasoningStream 增量下发与 onReasoningEnd /
  // 分段边界的收尾帧携带段文本。

  // ── 文本装配与出站时序由对话管理层拥有 ─────────────────────
  // assembler：model/injected 段拼接 + deliver 权威文本修正，生命周期随本
  // dispatcher（同时挂载到 session 上，供 display-a2ui-card 等工具注入文本段）。
  // outboundQueue：会话级出站 FIFO，所有出站帧的唯一时序收口（partial 帧
  // coalescing、终态帧 delayMs）。dispatcher 只做事件翻译和业务决策。
  const session = getOrCreateSession(sessionId);
  const assembler = new StreamAssembler();
  session.assembler = assembler;
  const isOutputStale = (): boolean =>
    isTurnCanceled(sessionId, taskId) || isTurnSuperseded(sessionId, taskId);
  const outboundQueue = session.outboundQueue.forDispatcher(
    (deliveryTaskId) => isOutputStale() || deliveryTaskId !== getActiveTaskId(),
  );
  // 终态帧延迟：正文 artifact 与终态帧几乎同一毫秒发出，下游服务端对长正文
  // 走慢速管道会把正文延迟到最后投递，导致微服务先收到终态帧（0 关闭）。
  const terminalFrameDelayMs = config.terminalFrameDelayMs ?? 0;

  // 串行化 onPartialReply 回调体：SDK fire-and-forget 模式下多个回调可能
  // 并发进入，streamChain 保证 assembler 读写互斥；onIdle 在 finalize 前
  // await 它，确保在途回调全部落账（否则读取的装配状态缺最后几个流式块）。
  let streamChain: Promise<void> = Promise.resolve();
  const initialRunCrossTaskContext = getCurrentSessionContext()?.runCrossTaskContext;

  const getRunCrossTaskContext = (): RunCrossTaskContext | undefined => {
    return getCurrentSessionContext()?.runCrossTaskContext ?? initialRunCrossTaskContext;
  };

  /**
   * 30s 状态心跳由对话管理层拥有（manager-owned），dispatcher 仅做委托。
   * 心跳独立于 dispatcher 生命周期：subagent 等待期间 dispatcher 销毁后
   * 心跳仍由 manager 维持。
   */
  const startStatusInterval = () => {
    startStatusHeartbeat(sessionId);
  };

  const stopStatusInterval = () => {
    stopStatusHeartbeat(sessionId);
  };

  const finishIdle = async (preserveHeartbeat: boolean): Promise<void> => {
    if (!preserveHeartbeat) {
      stopStatusInterval();
    }
    // 仅卸载本 dispatcher 的 assembler，避免误删 steer 新 dispatcher 的实例。
    if (session.assembler === assembler) {
      session.assembler = undefined;
    }
    clearPendingLockFailure(sessionKey);
    await onIdleComplete?.();
  };

  const { dispatcher, replyOptions, markDispatchIdle } =
    core.channel.reply.createReplyDispatcherWithTyping({
      responsePrefix: prefixContext.responsePrefix,
      responsePrefixContextProvider: prefixContext.responsePrefixContextProvider,
      humanDelay: core.channel.reply.resolveHumanDelayConfig(cfg, accountId),

      onReplyStart: () => {
        scopedLog().log(`[REPLY-START] Reply started, taskId=${taskId}`);
      },

      deliver: async (payload: ReplyPayload, info) => {
        if (isOutputStale()) {
          scopedLog().log(`[DELIVER SKIP] Canceled/superseded turn`);
          return;
        }
        // deliver = 一条 assistant 消息完结（message_end）：在途流式活动复位
        clearStreamActivity(sessionId);
        const steerSuppressed = isSteerSuppressed(sessionId);
        let text = payload.text ?? "";

        // 将 compaction 通知替换为中文提示
        if (payload.isCompactionNotice && text) {
          text = text
            .replace(
              /^🧹 Compacting context \((\d+) messages\) so I can continue without losing history…$/,
              "🧹 正在整理上下文（共 $1 条消息），请稍候…",
            )
            .replace(/^🧹 Compacting context\.\.\.$/, "🧹 正在整理上下文…")
            .replace(/^🧹 Compaction complete$/, "🧹 上下文整理完成")
            .replace(/^🧹 Compaction incomplete$/, "🧹 上下文整理未完成")
            .replace(/^🧹 Compaction not needed$/, "🧹 无需整理上下文")
            .replace(/^✅ Context compacted.*$/, "✅ 上下文整理完成，继续之前的工作。");
        }

        // 主运行错误可能已被 OpenClaw 泛化为 generic failure，文本中不再含锁信息；
        // 此时使用同一 turn 在 lifecycle error 中捕获的原始锁错误。
        const hasLifecycleLockFailure = info?.kind === "final" && consumePendingLockFailure(sessionKey);
        text = hasLifecycleLockFailure || (payload.isError && isLockFailure(text))
          ? LOCK_FAILURE_REPLY
          : rewriteOpenclawFailureText(text);
        const entitlementReply = info?.kind === "final" && payload.isError
          ? selectEntitlementFailureReply(text, getCurrentTask(sessionId))
          : undefined;
        text = entitlementReply ?? text;

        scopedLog().log(`[DELIVER] kind=${info?.kind}, text.length=${text.length}`);

        try {
          // steer 抑制窗口的兜底解除（主解除点是 onAssistantMessageStart ——
          // deliver 只在 run 收尾为最终消息触发，等它会把 N+1 轮整个压住）。
          // 走到这里说明 steer 后没有新 assistant 消息产生（run 直接收尾），
          // 本消息属第 N 轮在途调用 —— 帧不下发；canonical 仍捕获（合并终帧
          // 保守不动），思考段遗留状态复位（防止解除后首帧正文触发思考→正文
          // 切换时把被压段文本补发出去），随后解除窗口。
          if (steerSuppressed) {
            if (text.trim() && info?.kind === "final" && !payload.isCompactionNotice && !isSystemNoticeText(text)) {
              assembler.onFinalText(text);
            }
            hasSentResponse = true; // 视为已响应，避免 onIdle 误判失败路径
            const activeTaskId = getActiveTaskId();
            closeReasoningSegment(activeTaskId);
            cutReasoningSegment(activeTaskId);
            liftSteerSuppression(sessionId);
            scopedLog().log(`[STEER-SUPPRESS] window lifted at deliver (no new message after steer)`);
            return;
          }
          if (!text.trim()) {
            scopedLog().log(`[DELIVER SKIP] Empty text, skipping`);
            return;
          }

          // 捕获权威最终文本（canonical，来自最后一条 assistant 消息，
          // 非流式累计），供 onIdle 拼接最终帧。compaction 通知和 ⚙️ 系统
          // 通知（如 ACP "Session ids resolved"）不是答案文本，不能污染。
          if (info?.kind === "final" && !entitlementReply && !payload.isCompactionNotice && !isSystemNoticeText(text)) {
            assembler.onFinalText(text);
            scopedLog().log(`[DELIVER] Captured final reply text, length=${text.length}`);
          }

          // onPartialReply 已经通过 append:false 全量发送了所有文本，deliver 不再重复发送
          if (hasSentResponse) {
            scopedLog().log(`[DELIVER SKIP] Already sent via onPartialReply`);
            return;
          }

          hasSentResponse = true;

          // 非流式回退路径（onPartialReply 未触发时，如 ACP 绑定会话），
          // 同样经出站队列保序；与流式帧同 coalesceKey，可被后续全量帧合并。
          const deliverTaskId = getActiveTaskId();
          const deliverMessageId = getActiveMessageId();
          // 思考→正文切换：当前 id 段携带过思考内容时轮换 streamingTextId
          // （思考与正文不共用 id）；纯正文段/低版本链路为 no-op
          await rotateStreamingTextForBodyStart({
            config,
            sessionId,
            taskId: deliverTaskId,
            messageId: deliverMessageId,
          });
          // 正文轮次开始：下发配对状态卡（上一轮 close 卡 + 本轮 open 卡），
          // 排在本轮正文首帧之前；非首轮/低版本幂等跳过
          maybeEnqueueBodyRoundStartCards({
            config,
            sessionId,
            taskId: deliverTaskId,
            messageId: deliverMessageId,
          });
          // 喂入装配器：正文→思考切换（rotateStreamingTextForReasoningStart）
          // 的"当前 id 段为正文段"判定覆盖"正文帧在队未发出"窗口（装配器有
          // 内容即视为正文段已开始）；正文文本帧本身仍直接携带 text 下发，
          // 终帧权威文本不受影响（canonical 已在上文捕获）。
          assembler.onStreamText(text);
          outboundQueue.enqueue({
            taskId: deliverTaskId,
            label: "deliver-fallback",
            coalesceKey: `partial:${deliverTaskId}`,
            send: () =>
              sendA2AResponse({
                config,
                sessionId,
                taskId: deliverTaskId,
                messageId: deliverMessageId,
                text,
                append: false,
                final: false,
              }),
          });
        } catch (deliverError) {
          scopedLog().error(`Failed to deliver message:`, deliverError);
        }
      },

      onError: async (err, info) => {
        if (isOutputStale()) {
          scopedLog().log(`[ON-ERROR] Ignoring error from canceled/superseded turn: ${String(err)}`);
          return;
        }
        lastDispatchError = err;
        runtime.error?.(`xy: ${info.kind} reply failed: ${String(err)}`);
        stopStatusInterval();

        if (!hasSentResponse) {
          const errorTaskId = getActiveTaskId();
          outboundQueue.enqueue({
            taskId: errorTaskId,
            label: "error-status",
            send: () =>
              sendStatusUpdate({
                config,
                sessionId,
                taskId: errorTaskId,
                messageId: getActiveMessageId(),
                text: "处理失败，请稍后重试",
                state: "failed",
              }),
          });
        }
      },

      onIdle: async () => {

        scopedLog().log(`[ON-IDLE] Reply idle, hasSentResponse=${hasSentResponse}, finalSent=${finalSent}`);

        // 🔑 本 turn 不再产生流式帧：清除在途标记，放行 subagent 终态帧的
        // 时机门控（见 conversation-manager.deliverSubagentFinalResult）。
        clearTurnInflight(sessionId, taskId);

        // 取消的 turn 已由 tasks/cancel 回复 canceled；被新 dispatcher 接替的
        // 旧 turn 也不得发送失败/成功终帧，尤其不能动态挂到新 taskId。
        if (isOutputStale()) {
          const superseded = isTurnSuperseded(sessionId, taskId);
          scopedLog().log(`[ON-IDLE] Suppressing terminal output for canceled/superseded turn`);
          if (!superseded) {
            setSessionState(sessionId, "canceled");
            // 会话状态上报：turn 被 tasks/cancel 取消（superseded 被接替的不算
            // 取消，新 turn 会报自己的生命周期；终态桶去重，已 final/error 则不再报）
            reportSessionTerminal({
              sessionType: "QUERY",
              sessionId,
              turnId: taskId,
              status: "cancel",
              interactionId: taskId.split("&")[1] ?? "",
            });
          }
          await finishIdle(superseded);
          return;
        }

        // steer 抑制窗口兜底解除：turn 进入收尾，终态序列（合并终帧）必须
        // 正常下发（正常路径窗口已在首个 deliver 处解除，此处仅兜底）
        liftSteerSuppression(sessionId);

        // ── Subagent wait state check ─────────────────────────────
        // If this session has pending subagent completions, suppress final:true
        // and keep the A2A session alive. The final response will be sent when
        // all completions arrive via xyOutbound.sendText interception.
        const waitState = getWaitState(sessionId, taskId) ?? getWaitState(sessionId);
        if (
          waitState &&
          waitState.deliveredCompletions < waitState.expectedCompletions &&
          !finalSent
        ) {
          scopedLog().log(
            `[ON-IDLE] Waiting for subagent completions ${waitState.deliveredCompletions}/${waitState.expectedCompletions}, suppressing final:true`,
          );
          // 会话不结束：转入 waiting-subagent。一次性等待保活帧已下线；
          // 等待期间的保活由 30s 保活卡心跳承担（waiting-subagent 在状态门内）。
          setSessionState(sessionId, "waiting-subagent");
          return;
        }
        // If wait state exists and all subagents are already complete,
        // let onSettled → markParentSettled → deliverSubagentFinalResult
        // handle finalization. Don't send the normal final:true here,
        // otherwise the mock server/client sees two final frames.
        if (waitState && waitState.deliveredCompletions >= waitState.expectedCompletions) {
          scopedLog().log(
            `[ON-IDLE] Subagent completions all arrived (${waitState.deliveredCompletions}/${waitState.expectedCompletions}), deferring final to parent-settled path`,
          );
          // 🔑 父 turn 已 settle 时就地交付：finalize 可能因本 turn 当时在途
          // 被时机门控推迟，而 parentSettled 早已被（旧 dispatcher 的）
          // onSettled 标记 —— 那条路径不会再触发交付，必须由本分支收口。
          // 本 turn 已 idle（在途标记已在入口清除），交付不会被门控拦截；
          // deliverSubagentFinalResult 幂等，重复触发为 no-op。
          if (waitState.parentSettled) {
            await deliverSubagentFinalResult({
              state: waitState,
              reason: "parent-settled-completions-ready-at-idle",
            });
          }
          return;
        }
        // ── End subagent wait state check ─────────────────────────

        // 🔑 用 try/finally 确保 cleanup 在 onIdle 的 async 工作全部完成后才执行。
        // openclaw 的 waitForIdle() 以 void options.onIdle?.() 调用 onIdle，
        // 不会 await 返回的 Promise，因此 onSettled 可能在 onIdle 中途触发。
        // 所有清理逻辑必须放在 finally 块中，不要依赖 onSettled。
        try {
          // 正常模式
          if (hasSentResponse && !finalSent) {
            // 🔑 先等在途 onPartialReply 全部落账，再读装配状态。openclaw 以
            // void fire-and-forget 调用 onPartialReply，onIdle 触发时最后一个
            // 回调可能仍在 streamChain 上排队；提前读取会缺最后几个流式块。
            await streamChain;

            // 等待流式回调期间可能被取消或被新 turn 接替；重新检查后再组终帧。
            if (isOutputStale()) {
              scopedLog().log(`[ON-IDLE] Turn became canceled/superseded while draining stream callbacks`);
              return;
            }

            // 🔑 终态帧延迟会让出宏任务，期间新用户消息可能把 session 绑定
            // 更新到新 task，必须提前捕获 taskId/messageId，避免终态帧误挂到
            // 新 task 上、提前终止新任务的流。
            const terminalTaskId = getActiveTaskId();
            const terminalMessageId = getActiveMessageId();

            // 🔑 进入收尾：先把会话状态置为 completing —— 心跳 tick 对该状态
            // 直接跳过，避免终态帧（completed）发出后、队列 drain 窗口内又
            // 插出一条携带同 streamingTextId 的 working 保活帧。
            setSessionState(sessionId, "completing");

            // 🔑 权威文本合并：deliver(kind=final) 捕获的 canonical 文本
            // （openclaw 从最后一条 assistant 消息直接提取）非空时替换流式
            // 累计的末轮 —— message_end 的最终清洗文本不走 onPartialReply，
            // 流式累计天然可能缺尾，以 canonical 为准。
            // A later final can repeat streamed body text. Prefer the current model call's matched error at close.
            const entitlementReply = getSelectedEntitlementFailureReply(getCurrentTask(sessionId));
            if (entitlementReply) assembler.onFinalText(entitlementReply);
            const { fullText: fullFinalText, resolvedLastText, diagnostic } = assembler.finalize();
            if (diagnostic === "patched-tail") {
              scopedLog().log(`[ON-IDLE] Streamed text missing tail, patched from final payload, canonical.length=${resolvedLastText.length}`);
            } else if (diagnostic === "canonical-shorter") {
              scopedLog().log(`[ON-IDLE] Final text shorter than streamed, using canonical final, canonical.length=${resolvedLastText.length}`);
            } else if (diagnostic === "diverged") {
              scopedLog().warn(`[ON-IDLE] Final text diverged from streamed text, using canonical final, canonical.length=${resolvedLastText.length}`);
            }
            // 正文→思考切换之后正文恢复：当前 id 段为思考段时（思考帧在正文
            // 开始后才到达 —— SDK message_end 兜底补发 / provider 迟到的第二
            // 个思考块），为合并终帧轮换回正文 id：终帧是正文文本帧，必须落
            // 在正文段上，思考段由其收尾帧（lastChunk）闭合。常规路径（无
            // 切换 / 已恢复）为 no-op（段类型 latch 非思考段）。
            await rotateStreamingTextForBodyStart({
              config,
              sessionId,
              taskId: terminalTaskId,
              messageId: terminalMessageId,
            });
            const crossTaskResultMessage = resolvedLastText.trim();

            scopedLog().log(`[ON-IDLE] [SendCrossResult]Sending cross-task result, resultMessage.length=${crossTaskResultMessage.length}`);
            try {
              const runCrossTaskContext = getRunCrossTaskContext();
              if (runCrossTaskContext) {
                const ctx = runCrossTaskContext;
                outboundQueue.enqueue({
                  taskId: terminalTaskId,
                  label: "cross-task-result",
                  send: () =>
                    sendRunCrossTaskResult({
                      config,
                      sessionId,
                      taskId: terminalTaskId,
                      messageId: terminalMessageId,
                      context: ctx,
                      resultCode: "0",
                      resultMessage: crossTaskResultMessage,
                    }),
                });
              }

              // 🔑 终态帧延迟：让已发出的长正文先穿过下游服务端慢速管道，
              // 保证终态帧最后到达（openclaw6.6 3e7b1aa/cdc4cdc 同款治理，
              // delayMs 在队列 drain 内 sleep，阻塞后续帧）。
              // 注：终态不再下发 status-update（"已完成深度思考" state=completed）
              // —— 该文案是思考期状态，正文完成帧下发时不应再出现；turn 的
              // 完结由正文轮次收尾卡与最后的合并终帧（lastChunk=true 且
              // final=true）表达。

              // 正文轮次收尾卡：最后一轮正文没有「下一轮正文」触发 close，
              // 由终态序列补发（index 复用其 open 卡槽位，isFinal=true，不带
              // thinkIndex —— 最后一轮正文保持展开）。排在文件/引用帧之前。
              {
                const openRoundCardIndex = takeOpenBodyRoundCardIndex(terminalTaskId);
                if (openRoundCardIndex !== undefined) {
                  outboundQueue.enqueue({
                    taskId: terminalTaskId,
                    label: "terminal-body-round-close",
                    send: () =>
                      sendExecuteStatusCard({
                        config,
                        sessionId,
                        taskId: terminalTaskId,
                        messageId: terminalMessageId,
                        text: "生成回复已完成",
                        isFinal: true,
                        taskUniqIndexId: openRoundCardIndex,
                        // 显式空数组：本卡不参与工具卡 thinkIndex 捎带
                        thinkIndex: [],
                      }),
                  });
                }
              }

              // 文件帧：send_file_to_user / 跨设备结果回传等攒批的文件统一在
              // 引用帧之前下发（协议时序要求）；上传在工具调用点已完成，
              // 此处仅下发帧。
              {
                const pendingFiles = drainPendingFiles(terminalTaskId);
                if (pendingFiles.length > 0) {
                  outboundQueue.enqueue({
                    taskId: terminalTaskId,
                    label: "terminal-files",
                    send: () =>
                      sendFileArtifacts({
                        config,
                        sessionId,
                        taskId: terminalTaskId,
                        messageId: terminalMessageId,
                        files: pendingFiles,
                      }),
                  });
                }
              }

              // 引用来源帧：xiaoyi_append_reference 工具攒批的引用统一在
              // 合并终帧之前下发（协议要求）；streamingTextId 由 sendReference
              // 取 last-sent（即最后一帧流式正文的 id —— 与随后合并终帧同属
              // 一个正文段，id 一致）。
              {
                const pendingReferences = drainPendingReferences(terminalTaskId);
                if (pendingReferences.length > 0) {
                  outboundQueue.enqueue({
                    taskId: terminalTaskId,
                    label: "terminal-references",
                    delayMs: terminalFrameDelayMs,
                    send: () =>
                      sendReference({
                        config,
                        sessionId,
                        taskId: terminalTaskId,
                        messageId: terminalMessageId,
                        references: pendingReferences,
                      }),
                  });
                }
              }

              // 对话轮结束：DisplayTaskCardData final 帧收尾（起始卡在 bot.ts
              // 下发）。index 在 drain 时惰性读取 —— 落在最后一轮正文 open 卡
              // 的槽位上完成配对收尾（终态汇总状态卡已下线，thinkIndex 由正文
              // 轮次配对卡逐轮下发）。
              outboundQueue.enqueue({
                taskId: terminalTaskId,
                label: "task-card-final",
                send: () =>
                  sendDisplayTaskCardData({
                    config,
                    sessionId,
                    taskId: terminalTaskId,
                    messageId: terminalMessageId,
                    index: getCurrentStatusCardSeq(terminalTaskId),
                    stepName: "任务处理已完成",
                    isFinal: true,
                  }),
              });

              // 🔑 合并终帧（lastChunk=true, final=true）：正文文本完成帧与
              // 空载终帧合并为同一帧 —— 权威全文本在此补齐，同时完成正文
              // 文本卡收尾（lastChunk）与整个对话的终态收尾（final）。
              // 排在引用帧之后下发；异常空文本时退化为空载终帧（append:true）。
              outboundQueue.enqueue({
                taskId: terminalTaskId,
                label: "terminal-final",
                delayMs: terminalFrameDelayMs,
                send: () =>
                  sendA2AResponse({
                    config,
                    sessionId,
                    taskId: terminalTaskId,
                    messageId: terminalMessageId,
                    text: fullFinalText || "",
                    append: !fullFinalText,
                    final: true,
                    lastChunk: true,
                  }),
              });

              await outboundQueue.whenIdle();
              if (isOutputStale()) return;
              finalSent = true;
              if (waitState) {
                clearWaitState(sessionId, "main-final-delivered", taskId);
              }
              setSessionState(sessionId, "completed");
              // 会话状态上报：终帧已 flush，turn 成功结束（终态桶去重）
              reportSessionTerminal({
                sessionType: "QUERY",
                sessionId,
                turnId: taskId,
                status: "final",
                interactionId: taskId.split("&")[1] ?? "",
              });
              scopedLog().log(
                `[ON-IDLE] Sent final response (${fullFinalText ? `append=false, full text length=${fullFinalText.length}` : "append=true, empty stream-end"})`,
              );
            } catch (err) {
              scopedLog().error(`[ON-IDLE] Failed to send final response:`, err);
            }
          } else {
            // 正常失败场景
            scopedLog().log(`[ON-IDLE] Skipping final message: hasSentResponse=${hasSentResponse}, finalSent=${finalSent}`);
            const failureTaskId = getActiveTaskId();
            const failureMessageId = getActiveMessageId();
            const hasLifecycleLockFailure = consumePendingLockFailure(sessionKey);
            const failureText = isLockFailure(lastDispatchError) || hasLifecycleLockFailure
              ? LOCK_FAILURE_REPLY
              : "任务执行异常，请重试";
            // 与正常路径同理：入队失败终态帧前置为 failed，关闭心跳保活窗口
            setSessionState(sessionId, "failed");
            // 会话状态上报：失败分支入口即报（在途 run 超时按错误文本分类；
            // 终态桶去重，final 或兜底 error 先到即不再重报）
            reportSessionTerminal({
              sessionType: "QUERY",
              sessionId,
              turnId: failureTaskId,
              status: isTimeoutLikeError(lastDispatchError) ? "timeout" : "error",
              interactionId: failureTaskId.split("&")[1] ?? "",
            });
            try {
              const runCrossTaskContext = getRunCrossTaskContext();
              if (runCrossTaskContext) {
                const ctx = runCrossTaskContext;
                outboundQueue.enqueue({
                  taskId: failureTaskId,
                  label: "cross-task-result-failure",
                  send: () =>
                    sendRunCrossTaskResult({
                      config,
                      sessionId,
                      taskId: failureTaskId,
                      messageId: failureMessageId,
                      context: ctx,
                      resultCode: "1",
                      resultMessage: "任务执行异常，请重试",
                    }),
                });
              }

              outboundQueue.enqueue({
                taskId: failureTaskId,
                label: "failure-status",
                send: () =>
                  sendStatusUpdate({
                    config,
                    sessionId,
                    taskId: failureTaskId,
                    messageId: failureMessageId,
                    text: "任务处理中断了",
                    state: "failed",
                  }),
              });

              // 失败收尾：同样下发 DisplayTaskCardData final 帧关闭起始卡，
              // 否则端侧卡片会一直停留在"任务正在处理中"
              outboundQueue.enqueue({
                taskId: failureTaskId,
                label: "task-card-final-failure",
                send: () =>
                  sendDisplayTaskCardData({
                    config,
                    sessionId,
                    taskId: failureTaskId,
                    messageId: failureMessageId,
                    index: getCurrentStatusCardSeq(failureTaskId),
                    stepName: "任务处理已完成",
                    isFinal: true,
                  }),
              });

              outboundQueue.enqueue({
                taskId: failureTaskId,
                label: "failure-final",
                send: () =>
                  sendA2AResponse({
                    config,
                    sessionId,
                    taskId: failureTaskId,
                    messageId: failureMessageId,
                    text: failureText,
                    append: false,
                    final: true,
                    errorCode: 99921111,
                    errorMessage: "任务执行异常，请重试",
                  }),
              });

              await outboundQueue.whenIdle();
              if (isOutputStale()) return;
              finalSent = true;
              setSessionState(sessionId, "failed");
              scopedLog().log(`[ON-IDLE] Sent error response, code=99921111`);
            } catch (err) {
              scopedLog().error(`[ON-IDLE] Failed to send error response:`, err);
            }
          }
        } finally {
          // openclaw 的 waitForIdle() 不 await onIdle；清理必须在这里完成。
          // 旧 turn 被新 dispatcher 接替时保留新 turn 的心跳。
          await finishIdle(isTurnSuperseded(sessionId, taskId));
        }
      },

      onCleanup: () => {
        scopedLog().log(`[ON-CLEANUP] Reply cleanup`);
      },
    });

  return {
    dispatcher,
    replyOptions: {
      ...replyOptions,
      // A2A 通道无需 typing indicator，禁用 typing 可让
      // reply-turn-admission 层中的 signalTextDelta 变为 no-op，
      // 从而消除导致 onPartialReply 回调乱序的异步 I/O 根源。
      suppressTyping: true,
      suppressToolErrorWarnings: true,
      onModelSelected: prefixContext.onModelSelected,

      onToolResult: async (payload: ReplyPayload) => {
        if (isOutputStale()) return;
        const text = payload.text ?? "";
        // 工具结果不再下发任何帧（结果卡已移除）；保留日志便于排查
        scopedLog().log(`[TOOL-RESULT] Tool result, text.length: ${text.length}`);
      },

      onAssistantMessageStart: () => {
        // 🔑 steer 抑制窗口的精确解除点：新 assistant 消息开始 = 发起本消息
        // 的模型调用已能看到 steer 注入的内容，产出归属第 N+1 轮，恢复下发。
        // （deliver 只在 run 收尾触发、onIdle 仅兜底，都不能作解除点；窗口
        // 内各流式回调只丢帧不记账，此处无需清理装配器/快照。）
        if (isOutputStale() || !isSteerSuppressed(sessionId)) return;
        // 思考段遗留状态复位（与 deliver 兜底路径同理），并复位流式活动标记：
        // 此刻起至新消息首帧之间到来的 steer 不应误判"有在途产出"而再置窗口
        // —— 新调用已能看到 steer，其产出本应直接放行。
        const activeTaskId = getActiveTaskId();
        closeReasoningSegment(activeTaskId);
        cutReasoningSegment(activeTaskId);
        clearStreamActivity(sessionId);
        liftSteerSuppression(sessionId);
        scopedLog().log(`[STEER-SUPPRESS] window lifted at assistant message_start`);
      },

      onReasoningStream: async (payload: ReplyPayload) => {
        if (isOutputStale()) return;
        noteStreamActivity(sessionId);
        let text = payload.text ?? "";

        // Strip "Reasoning:" prefix that some reasoning models add to their thinking output
        const lines = text.split(/\r?\n/);
        if (lines[0]?.trim() === "Reasoning:") {
          text = lines.slice(1).join("\n").trim();
        }

        try {
          if (text.length > 0) {
            // steer 抑制窗口：第 N 轮在途调用的思考帧直接丢弃，且不更新快照
            // 记账（快照状态停在 steer 前，窗口解除时由 cutReasoningSegment
            // 复位基线，防止解除后把被压内容全量补发）。逐帧不写日志，计数
            // 随窗口解除时的汇总日志输出。
            if (isSteerSuppressed(sessionId)) {
              noteSteerSuppressedDrop(sessionId, "reasoning");
              return;
            }
            const reasoningTaskId = getActiveTaskId();
            // 🔑 正文→思考切换（高版本链路）：正文开始后才到达的思考帧（SDK
            // message_end 兜底全量补发 / provider 迟到的第二个思考块），
            // 当前 id 段为正文段时先冲刷正文块、锁存思考基线并轮换新 id ——
            // 思考与正文不共用 streamingTextId。当前 id 已是思考段 / 正文未
            // 开始 / 低版本链路为 no-op。必须在 noteReasoningSnapshot 之前：
            // 切换内部的 cutReasoningSegment 先锁存基线，快照剥离后才只含
            // 新增部分（否则兜底全量快照会把旧思考块内容在新 id 下重复下发）。
            await rotateStreamingTextForReasoningStart({
              config,
              sessionId,
              taskId: reasoningTaskId,
              messageId: getActiveMessageId(),
            });
            // 分段剥离：SDK 快照为思考块级全量（append:false 语义），跨分段
            // 边界续流时含边界前文本；端侧按 streamingTextId 聚合渲染，新 id
            // 帧只下发剥离基线后的增量段（见 utils/reasoning-segment.ts）。
            const segmentText = noteReasoningSnapshot(reasoningTaskId, text);
            // 新一轮 reasoning 流开始：复位 turn 级 isReasoningFinished
            // （同一 turn 可能有多个 reasoning 块：思考→工具→再思考）。
            markReasoningStreaming(reasoningTaskId);
            // 段文本为空 = 快照相对分段基线无增量（边界切分后 SDK 重放的
            // 旧段内容），跳过下发，避免新 id 重复展示边界前文本。
            if (segmentText.length > 0) {
              // 入队时 pin 住当前在役 streamingTextId：drain 期间若发生分段
              // 轮换，本帧仍归属产生它的文本段，不被队列时序劈到相邻 id 上。
              const streamingTextId = getOrCreateStreamingTextId(reasoningTaskId);
              outboundQueue.enqueue({
                taskId: reasoningTaskId,
                label: "reasoning-stream",
                send: () =>
                  sendReasoningTextUpdate({
                    config,
                    sessionId,
                    taskId: reasoningTaskId,
                    messageId: getActiveMessageId(),
                    text: segmentText,
                    append: false,
                    streamingTextId,
                  }),
              });
            }
          }
        } catch (err) {
          scopedLog().error(`[REASONING-STREAM] Failed to send reasoning text:`, err);
        }
      },

      onReasoningEnd: async () => {
        if (isOutputStale()) return;
        // SDK thinking_end：标记本 turn reasoning 结束。帧序列：先补一帧
        // status-update（"已完成深度思考"，pin 思考段 streamingTextId），再发
        // 思考块结束标记帧 —— 端侧先落定状态文案，再由 lastChunk=true 收起
        // 思维链面板。
        // 标记帧（携带本思考段的完整文本、append=false 快照语义、
        // isReasoningFinished=true + lastChunk=true；两个标记都显式 pin 而非
        // lazy 读状态表，防止帧在队期间新一轮 reasoning 复位状态导致标记帧
        // 丢失语义）仅当前 id 下确有未闭合思考流块时补发；分段边界已收尾
        // （或本无思考内容）时不再补 —— 边界收尾帧已以旧 id 闭合该段，此处
        // 再以新 id 补空标记帧会让端侧渲染空思考段。
        const endTaskId = getActiveTaskId();
        markReasoningFinished(endTaskId);
        scopedLog().log(`[REASONING-END] Reasoning finished, taskId=${endTaskId}`);

        // steer 抑制窗口：只闭合分段状态；收尾帧/状态帧不下发，thinkIndex 不
        // 记账（端侧没有该思考块在第 N+1 轮的在役帧，不应引用其槽位）
        if (isSteerSuppressed(sessionId)) {
          closeReasoningSegment(endTaskId);
          noteSteerSuppressedDrop(sessionId, "reasoning");
          return;
        }

        try {
          // 思考内容发完、lastChunk=true 标记帧之前补一帧 status-update
          // （"已完成深度思考"），每个思考块结束时都发；本段正文已开始（正文
          // 首帧已发出）后不再发 —— 该文案是思考期状态，发正文期间下发会打断
          // 正文展示（正文之后也无 terminal-status 终态状态帧，已于终态序列移除）。
          // state=working：turn 仍在进行。
          // streamingTextId 在入队时捕获并 pin —— 与思考段帧同属一个文本段，
          // 不受 drain 期间分段轮换影响（分段边界/思考→正文切换的收尾帧同理）。
          // 仅在思考流块未闭合（isReasoningSegmentOpen）时补发：分段边界或
          // 思考→正文切换已收尾时不下发 —— 切换已补发过该状态帧（pin 思考段
          // 旧 id），此处再补会 pin 到当前在役 id（可能是正文段 id），把
          // "已完成深度思考"状态落到正文段上（thinking_end 晚于轮换到达的
          // 时序窗口）。
          const reasoningStreamingTextId = getOrCreateStreamingTextId(endTaskId);
          if (!isBodyTextSent(endTaskId) && isReasoningSegmentOpen(endTaskId)) {
            outboundQueue.enqueue({
              taskId: endTaskId,
              label: "reasoning-end-status",
              send: () =>
                sendStatusUpdate({
                  config,
                  sessionId,
                  taskId: endTaskId,
                  messageId: getActiveMessageId(),
                  text: "已完成深度思考",
                  state: "working",
                  streamingTextId: reasoningStreamingTextId,
                }),
            });
          }

          if (isReasoningSegmentOpen(endTaskId)) {
            // 攒入已闭合思考块的 taskUniqIndexId：下一轮正文 open 卡
            // （text=生成回复）的 thinkIndex 携带，端侧据此折叠思考块。
            // 同步标记（而非等标记帧 drain），保证不受出站队列时序影响。
            // 取思考块开块时锁存的序号：块期间下发的状态卡 command 推高的
            // 全局计数不属于本块（见 utils/reasoning-segment）。
            markReasoningBlockClosed(endTaskId, peekReasoningSegmentSeq(endTaskId));
            // 同时登记为工具卡捎带的"旧一轮思考块"
            noteReasoningBlockClosedForToolCarry(endTaskId, peekReasoningSegmentSeq(endTaskId));
            // 同步闭合分段（不等标记帧 drain），分段边界据此判断本段已收尾
            closeReasoningSegment(endTaskId);
            // 结束标记帧携带本思考段的完整文本（append=false 快照语义），
            // 段文本与 streamingTextId 均在入队时捕获/pin —— 防止 drain 前
            // 新一轮 reasoning 更新快照、或分段轮换把本帧劈到相邻 id 上
            const reasoningSegmentText = peekReasoningSegmentText(endTaskId);
            outboundQueue.enqueue({
              taskId: endTaskId,
              label: "reasoning-end",
              send: () =>
                sendReasoningTextUpdate({
                  config,
                  sessionId,
                  taskId: endTaskId,
                  messageId: getActiveMessageId(),
                  text: reasoningSegmentText,
                  append: false,
                  isReasoningFinished: true,
                  lastChunk: true,
                  streamingTextId: reasoningStreamingTextId,
                }),
            });
          }
        } catch (err) {
          scopedLog().error(`[REASONING-END] Failed to send reasoning-end marker:`, err);
        }
      },

      onPartialReply: async (payload: ReplyPayload) => {
        if (isOutputStale()) return;
        const text = payload.text ?? "";
        if (text.length === 0) return;

        noteStreamActivity(sessionId);
        hasSentResponse = true;

        // steer 抑制窗口：第 N 轮在途调用的正文帧直接丢弃，且不喂装配器——
        // 装配器在 steer 时已切段，保持为空直到窗口解除，之后只累积第 N+1
        // 轮内容（否则下一帧全量快照会把第 N 轮文本重新带出）。逐帧不写日志，
        // 计数随窗口解除时的汇总日志输出。
        if (isSteerSuppressed(sessionId)) {
          noteSteerSuppressedDrop(sessionId, "text");
          return;
        }

        // 串行化回调体：SDK fire-and-forget 模式下多个 onPartialReply 可能
        // 并发进入，streamChain 保证 assembler 读写互斥；发送本身由会话
        // 出站队列保序，append:false 全量帧携带 coalesceKey 可被合并。
        const prevChain = streamChain;
        let releaseChain: () => void;
        streamChain = new Promise<void>((resolve) => {
          releaseChain = resolve;
        });

        try {
          await prevChain;
          if (isOutputStale()) return;

          const partialTaskId = getActiveTaskId();
          const partialMessageId = getActiveMessageId();

          // 🔑 思考→正文切换（高版本链路）：本段首帧正文产生前（装配器尚空），
          // 若当前 id 段携带过思考内容，轮换 streamingTextId —— 思考与正文
          // 不共用 id（思考段1=思考段2 ≠ 正文1）。必须在 onStreamText 之前：
          // 装配器一旦有内容即视为正文段已开始，后续 partial 不再触发切换。
          await rotateStreamingTextForBodyStart({
            config,
            sessionId,
            taskId: partialTaskId,
            messageId: partialMessageId,
          });

          // 正文轮次开始：下发配对状态卡（上一轮 close 卡 + 本轮 open 卡），
          // 排在本轮正文首帧之前；续流 partial（装配器已有内容）幂等跳过
          maybeEnqueueBodyRoundStartCards({
            config,
            sessionId,
            taskId: partialTaskId,
            messageId: partialMessageId,
          });

          // assembler 内部完成 startsWith 边界检测与跨调用锁存（含轮间换行）
          assembler.onStreamText(text);

          // 🔑 帧文本在 drain 时惰性读取装配器，而非入队时捕获快照：
          // 帧在队期间若发生分段边界（工具调用边界 → 轮换
          // streamingTextId + cutSegment），发送时只携带边界后新段的文本，
          // 杜绝在新 streamingTextId 下叠加下发旧 id 段内容。
          outboundQueue.enqueue({
            taskId: partialTaskId,
            label: "partial",
            coalesceKey: `partial:${partialTaskId}`,
            send: () =>
              sendA2AResponse({
                config,
                sessionId,
                taskId: partialTaskId,
                messageId: partialMessageId,
                text: assembler.getFullText(),
                append: false,
                final: false,
                log: false,
              }),
          });
        } catch (err) {
          scopedLog().error(`[PARTIAL-REPLY] Failed to send:`, err);
        } finally {
          releaseChain!();
        }
      },
    },
    markDispatchIdle,
    startStatusInterval,
    stopStatusInterval,
  };
}
