// 对话管理层 —— ConversationManager。
//
// 收拢 openclaw 与 xy server 之间的会话状态与生命周期管理：
//   - session 注册表（globalThis 单例，跨模块去重存活）
//   - task 身份链（吸收自原 task-manager.ts）
//   - sessionKey ↔ sessionId 索引（吸收自原 subagent-wait-state.ts 的 sessionKeyMap）
//   - subagent 等待态（吸收自原 subagent-wait-state.ts）
//   - XY config 缓存（吸收自原 __xyCachedXYConfig）
//
// 依赖方向约束：本模块只允许依赖 conversation-session / utils / types，
// 禁止 import dispatch 层（bot/reply-dispatcher/monitor/outbound），避免循环。

import { randomUUID } from "crypto";
import { logger } from "../utils/logger.js";
import { releaseStreamingTextId, releaseLastSentStreamingTextId, rotateStreamingTextId, peekStreamingTextId, getOrCreateStreamingTextId } from "../utils/streaming-text-id.js";
import { releaseStatusCardSeq, getCurrentStatusCardSeq, nextStatusCardSeq, advanceStatusCardSeqForSegment, claimStatusCardSeqForBodyRound } from "../utils/status-card-seq.js";
import { markReasoningBlockClosed, peekClosedReasoningSlots, openBodyRound, takeOpenBodyRoundCardIndex, releaseBodyRoundCards, noteReasoningBlockClosedForToolCarry } from "../utils/body-round-cards.js";
import { isSteerSuppressed, releaseSteerSuppression } from "../utils/steer-suppression.js";
import { releaseAppVersion, isLegacyAppVersion } from "../utils/app-version.js";
import { clearBodyTextState, isBodyTextSent } from "../utils/body-text-state.js";
import {
  isReasoningSegmentOpen,
  closeReasoningSegment,
  cutReasoningSegment,
  peekReasoningSegmentText,
  peekReasoningSegmentSeq,
  releaseReasoningSegment,
  markCurrentIdThinkingSegment,
  markCurrentIdBodySegment,
  isCurrentIdThinkingSegment,
} from "../utils/reasoning-segment.js";
import { sendStatusUpdate, sendA2AResponse, sendDisplayTaskCardData, sendExecuteStatusCard, sendReasoningTextUpdate, sendReference, sendFileArtifacts } from "../formatter.js";
import { drainPendingReferences, releasePendingReferences } from "../utils/pending-references.js";
import { drainPendingFiles, releasePendingFiles } from "../utils/pending-files.js";
import { releaseDeltaTextTracker } from "../utils/delta-text-tracker.js";
import type { XYChannelConfig } from "../types.js";
import {
  ConversationSession,
  SubagentWaitState,
  SubagentWaitTransition,
  TaskEntry,
  createConversationSession,
} from "./conversation-session.js";

// ─── Global registry（globalThis 单例） ───────────────────────

const _g = globalThis as Record<string, unknown>;
if (!_g.__xyConversationSessions) {
  _g.__xyConversationSessions = new Map<string, ConversationSession>();
}
if (!_g.__xySessionKeyIndex) {
  // sessionKey → 首条消息的 { sessionId, taskId, messageId }。
  // 注意：taskId/messageId 刻意保留首条消息的值（steer 消息不覆盖），
  // 与原 registerSessionKeyMapping 语义一致。
  _g.__xySessionKeyIndex = new Map<string, { sessionId: string; taskId: string; messageId: string }>();
}
if (!_g.__xyConversationCachedConfig) {
  _g.__xyConversationCachedConfig = null;
}

const sessions = _g.__xyConversationSessions as Map<string, ConversationSession>;
const sessionKeyIndex = _g.__xySessionKeyIndex as Map<string, { sessionId: string; taskId: string; messageId: string }>;

// ─── Session registry ─────────────────────────────────────────

export function getOrCreateSession(sessionId: string): ConversationSession {
  let session = sessions.get(sessionId);
  if (!session) {
    session = createConversationSession(sessionId);
    sessions.set(sessionId, session);
  }
  session.lastActivityAt = Date.now();
  return session;
}

export function getSession(sessionId: string): ConversationSession | null {
  return sessions.get(sessionId) ?? null;
}

export function deleteSession(sessionId: string): void {
  const session = sessions.get(sessionId);
  for (const state of session?.subagentWaits ?? []) clearYieldFinalWait(state);
  session?.outboundQueue.destroy();
  // 会话销毁：释放其任务链上所有 turn 的 streamingTextId、状态卡序号、
  // 正文轮次卡片状态、App 版本标记、正文首帧标记、思考分段状态、待下发引用与待下发文件
  for (const entry of session?.tasks ?? []) {
    releaseStreamingTextId(entry.taskId);
    releaseLastSentStreamingTextId(entry.taskId);
    releaseStatusCardSeq(entry.taskId);
    releaseAppVersion(entry.taskId);
    clearBodyTextState(entry.taskId);
    releaseReasoningSegment(entry.taskId);
    releasePendingReferences(entry.taskId);
    releasePendingFiles(entry.taskId);
    releaseBodyRoundCards(entry.taskId);
  }
  releaseDeltaTextTracker(sessionId);
  sessions.delete(sessionId);
}

export function listSessions(): ConversationSession[] {
  return Array.from(sessions.values());
}

/** 会话状态迁移（working / waiting-subagent / completing / 终态）。 */
export function setSessionState(sessionId: string, state: ConversationSession["state"]): void {
  const session = sessions.get(sessionId);
  if (session) {
    session.state = state;
    session.lastActivityAt = Date.now();
  }
}

// ─── Task 身份链（吸收自原 task-manager.ts） ──────────────────

/**
 * 注册或更新 session 的活跃 taskId。
 * Returns true if this was an update (session already had an active task).
 */
export function registerTask(sessionId: string, taskId: string, messageId: string): boolean {
  const session = getOrCreateSession(sessionId);
  const isUpdate = session.tasks.length > 0;
  if (isUpdate) {
    logger.log(`[TASK_MANAGER] Updating taskId: ${session.tasks[session.tasks.length - 1].taskId} → ${taskId}`);
  } else {
    logger.log(`[TASK_MANAGER] Registered new taskId: ${taskId}`);
  }
  session.tasks = session.tasks.filter((entry) => entry.taskId !== taskId);
  session.tasks.push({ taskId, messageId, updatedAt: Date.now() });
  // 新 turn 开始：会话状态复位为 working —— 上一 turn 终态后状态停留在
  // completing/completed/failed，而心跳 tick 的状态门（仅 working /
  // waiting-subagent 发保活帧）依赖这里复位，否则后续 turn 心跳永久哑掉。
  session.state = "working";
  return isUpdate;
}

/**
 * 移除 session 的活跃 taskId（消息处理完成时调用）。
 * 同时释放该 task 对应 turn 的 streamingTextId（本轮文本流已结束）。
 * @param expectedTaskId 可选：精确移除指定的 taskId，而非清空整个任务链。
 */
export function completeTask(sessionId: string, expectedTaskId?: string): void {
  const session = sessions.get(sessionId);
  if (!session) return;

  if (!expectedTaskId) {
    releaseSteerSuppression(sessionId);
    logger.log(`[TASK_MANAGER] Removing taskId`);
    for (const entry of session.tasks) {
      releaseStreamingTextId(entry.taskId);
      releaseLastSentStreamingTextId(entry.taskId);
      releaseReasoningSegment(entry.taskId);
      releasePendingReferences(entry.taskId);
      releasePendingFiles(entry.taskId);
      releaseBodyRoundCards(entry.taskId);
    }
    releaseDeltaTextTracker(sessionId);
    session.tasks = [];
    return;
  }

  const nextTasks = session.tasks.filter((entry) => entry.taskId !== expectedTaskId);
  if (nextTasks.length === session.tasks.length) {
    const current = session.tasks[session.tasks.length - 1];
    logger.log(`[TASK_MANAGER] Preserving taskId ${current?.taskId}; completed task ${expectedTaskId} is not active`);
    return;
  }
  session.tasks = nextTasks;
  releaseStreamingTextId(expectedTaskId);
  releaseLastSentStreamingTextId(expectedTaskId);
  releaseReasoningSegment(expectedTaskId);
  releasePendingReferences(expectedTaskId);
  releasePendingFiles(expectedTaskId);
  releaseBodyRoundCards(expectedTaskId);
  if (nextTasks.length > 0) {
    logger.log(`[TASK_MANAGER] Removed taskId ${expectedTaskId}, restored current taskId ${nextTasks[nextTasks.length - 1].taskId}`);
  } else {
    releaseSteerSuppression(sessionId);
    logger.log(`[TASK_MANAGER] Removing taskId (last task ${expectedTaskId})`);
  }
}

/** 获取 session 当前活跃 task（任务链末尾）。 */
export function getCurrentTask(sessionId: string): TaskEntry | null {
  const session = sessions.get(sessionId);
  if (!session || session.tasks.length === 0) return null;
  return session.tasks[session.tasks.length - 1];
}

/**
 * 文本分段边界（工具调用/返回时调用，见 step-info-tool），按序完成四个副作用：
 *   1. 正文旧段收尾：装配器有内容时，以当前（旧）streamingTextId 经出站队列
 *      补发一帧旧段完整全文本（lastChunk=true，标识旧流文本块已结束），
 *      并等队列排空 —— 保证旧 id 段的尾部完整送达（在途 lazy partial 帧
 *      也在此期间以旧 id 发出）；
 *   2. 思考旧段收尾：当前 id 下有未闭合思考流块时，先补一帧 status-update
 *      （"已完成深度思考"，pin 思考段 id），再以旧 id 补发该段完整文本
 *      （lastChunk=true）并等队列排空 —— 保证每个携带过思考帧的 id 都有
 *      「状态帧 → 收尾帧」的闭合序列，端侧不会拿到没有 lastChunk=true 的
 *      中间 id 段；
 *   3. 轮换该 turn 的 streamingTextId，并切分思考段基线 —— 边界之后的
 *      思考帧使用新 id，且只携带剥离基线后的增量段文本（端侧按 id 聚合
 *      渲染，SDK 跨边界续流的全量快照含边界前文本，必须剥离）；
 *   4. 切分 session 的流式装配器 —— 后续 append:false 全量帧只携带边界
 *      之后新段的文本，不再叠加旧 id 段内容。
 * 返回新 streamingTextId。
 *
 * 每个独立的思考文本段都是独立的 streamingTextId：边界无条件拆分（无
 * 「正文出现前不拆分」门控）—— 思考段1……工具1、2、3……思考段2……正文1
 * 的路径中，思考段1 在首个工具边界以 id A 收尾并轮换到 id B，思考段2 在
 * 下一个边界以 id B 收尾；思考→正文的类型切换另由
 * rotateStreamingTextForBodyStart 收口（思考与正文不共用 id）。
 */
export async function rotateStreamingTextSegment(params: {
  config: XYChannelConfig;
  sessionId: string;
  taskId: string;
  messageId: string;
}): Promise<string> {
  const { config, sessionId, taskId, messageId } = params;
  const session = sessions.get(sessionId);
  const assembler = session?.assembler;

  if (session && assembler?.hasContent()) {
    const oldSegmentText = assembler.getFullText();
    // 分段收尾帧：lastChunk=true 标识旧流文本块已结束（可开始下一块）。
    // 它是协议关键帧，不设 coalesceKey —— 若被后方同 key 全量帧合并丢弃，
    // 端侧将永远收不到旧块的结束标记。
    session.outboundQueue.enqueue({
      taskId,
      label: "segment-flush",
      send: () =>
        sendA2AResponse({
          config,
          sessionId,
          taskId,
          messageId,
          text: oldSegmentText,
          append: false,
          final: false,
          lastChunk: true,
        }),
    });
    await session.outboundQueue.whenIdle();
  }

  // 思考段收尾帧：lastChunk=true 标识当前 id 的思考流块已结束。与正文收尾
  // 同理不设 coalesceKey（协议关键帧，不可被合并丢弃）；isReasoningFinished
  // 显式 pin false —— 思考未结束、仅是分段边界（端侧按 lastChunk 闭合段，
  // 该字段无实际作用）。闭环依赖 whenIdle：收尾帧与在途思考帧的 drain 先
  // 于轮换，drain 时 lazy 读 id 的帧也仍以旧 id 发出。
  if (session && isReasoningSegmentOpen(taskId) && !isSteerSuppressed(sessionId)) {
    // 攒入已闭合思考块的 taskUniqIndexId（与 onReasoningEnd 同理）——下一轮
    // 正文 open 卡（text=生成回复）的 thinkIndex 携带，端侧据此折叠思考块。
    // 同步标记（而非等收尾帧 drain），保证不受出站队列时序影响。
    // 取思考块开块时锁存的序号：块期间下发的状态卡 command 推高的全局
    // 计数不属于本块（见 utils/reasoning-segment）。
    markReasoningBlockClosed(taskId, peekReasoningSegmentSeq(taskId));
    // 同时登记为工具卡捎带的"旧一轮思考块"
    noteReasoningBlockClosedForToolCarry(taskId, peekReasoningSegmentSeq(taskId));
    // 同步闭合分段（不等收尾帧 drain），onReasoningEnd 据此不再补标记帧
    closeReasoningSegment(taskId);
    // 段文本与 streamingTextId 均在入队时捕获/pin —— drain 期间新快照或
    // 轮换不影响本帧归属
    const segmentText = peekReasoningSegmentText(taskId);
    const streamingTextId = peekStreamingTextId(taskId);
    // 思考段结束状态帧：lastChunk 收尾帧之前补发，streamingTextId pin 思考段
    // id —— 端侧先落定「已完成深度思考」状态文案，再由 lastChunk=true 闭合段
    session.outboundQueue.enqueue({
      taskId,
      label: "reasoning-segment-end-status",
      send: () =>
        sendStatusUpdate({
          config,
          sessionId,
          taskId,
          messageId,
          text: "已完成深度思考",
          state: "working",
          streamingTextId,
        }),
    });
    session.outboundQueue.enqueue({
      taskId,
      label: "reasoning-segment-flush",
      send: () =>
        sendReasoningTextUpdate({
          config,
          sessionId,
          taskId,
          messageId,
          text: segmentText,
          append: false,
          isReasoningFinished: false,
          lastChunk: true,
          streamingTextId,
        }),
    });
    await session.outboundQueue.whenIdle();
  } else if (session && isReasoningSegmentOpen(taskId)) {
    // steer 抑制窗口：只闭合分段状态，收尾帧与 thinkIndex 记账跳过（端侧没有
    // 该思考块在第 N+1 轮的在役帧，不应引用其槽位）
    closeReasoningSegment(taskId);
  }

  // 思考段基线切分：无论本次是否发出思考收尾帧，id 即将轮换 —— 新 id 的
  // 思考帧不得再携带边界前文本（后续快照剥离基线后只保留增量段）。
  cutReasoningSegment(taskId);

  const newId = rotateStreamingTextId(taskId);
  // 段类型 latch：工具边界后的新段默认为正文段/未知段（后续思考帧 pin 时
  // 会重新置位为思考段，见 reply-dispatcher.onReasoningStream）
  markCurrentIdBodySegment(taskId);
  // taskUniqIndexId 与 streamingTextId 同步切换：分段轮换同时推进展示槽位
  // 序号到当前值 +1（旧段的收尾帧已在上方 drain 完毕、以旧序号发出），
  // 保证相邻文本段（尤其最后一轮思考与正文）序号不同（见 utils/status-card-seq）。
  advanceStatusCardSeqForSegment(taskId);
  assembler?.cutSegment();
  // 新文本段 = 新一轮模型回复：复位"正文首帧已发出"标记，工具 command
  // 重新获得先于正文下发的窗口（见 utils/body-text-state.ts）。
  clearBodyTextState(taskId);
  return newId;
}

/**
 * 思考→正文类型切换（高版本链路）：正文段首帧产生前调用（reply-dispatcher
 * 的 onPartialReply 流式路径 / deliver 非流式回退路径），以及正文→思考
 * 切换之后正文恢复时再次调用（交错思考后回到正文 —— 由段类型 latch 判定
 * 当前 id 段为思考段，不再依赖「装配器有内容/正文首帧已发出」的一次性
 * 门控）。思考与正文不共用 streamingTextId —— 当前 id 段为思考段时，
 * 正文首帧起轮换为新 id：
 *   1. 先等出站队列排空 —— 在途思考帧（id 入队时已 pin）与 lazy 读 id 的
 *      status-update 旁路帧均以旧 id 落定；
 *   2. 思考流块仍未闭合（SDK 未发 thinking_end 的防御路径）时，先补一帧
 *      status-update（"已完成深度思考"，pin 思考段 id），再以旧 id 补发
 *      该段完整文本（lastChunk=true）并再次等排空；
 *   3. 轮换 streamingTextId —— 正文帧自首帧起使用新 id（段类型 latch 复位
 *      为正文段）。
 * 不轮换的情形（返回在役 id）：当前 id 段不是思考段（纯正文段，id 已是
 * 新起点；重复调用幂等）、无思考内容、低版本链路（无分段能力，整轮 turn
 * 单 id）。
 * 与 rotateStreamingTextSegment 的分工：工具边界无条件拆分文本段（每个
 * 独立思考文本段都是独立的 streamingTextId）；思考→正文的类型切换点在
 * 正文首帧产生处，由本函数收口。
 */
export async function rotateStreamingTextForBodyStart(params: {
  config: XYChannelConfig;
  sessionId: string;
  taskId: string;
  messageId: string;
}): Promise<string> {
  const { config, sessionId, taskId, messageId } = params;
  const session = sessions.get(sessionId);
  const assembler = session?.assembler;

  // 不轮换的情形（返回在役 id）：
  // - 低版本链路（无分段能力，整轮 turn 单 id）；
  // - 当前 id 段不是思考段（纯正文段/未知段 —— 含首次切换后正文续流；
  //   此前以「装配器有内容/正文首帧已发出」做一次性门控，会挡住正文→
  //   思考切换后恢复正文的再轮换，故改用段类型 latch 判定段归属）；
  // - 正文已在当前（思考）id 段上开始（装配器有内容/正文首帧已发出）——
  //   漏轮换的兜底：此时再轮换会让正文在新 id 下重复下发，保持原 id；
  //   正常路径不会进入此状态（正文→思考切换已 cutSegment + 复位正文标记，
  //   恢复正文时这两个条件为 false，切换照常进行）；
  // - 无思考内容。
  if (
    isLegacyAppVersion(taskId) ||
    !isCurrentIdThinkingSegment(taskId) ||
    assembler?.hasContent() ||
    isBodyTextSent(taskId) ||
    (!isReasoningSegmentOpen(taskId) && peekReasoningSegmentText(taskId).length === 0)
  ) {
    return getOrCreateStreamingTextId(taskId);
  }

  // 在途帧以旧 id 落定（drain 期间 lazy 读 id 的旁路帧也仍以旧 id 发出）
  if (session) await session.outboundQueue.whenIdle();

  // 思考流块未闭合（防御 SDK 未发 thinking_end）：收尾帧之前先补一帧
  // status-update（"已完成深度思考"，pin 思考段 id），再以旧 id 补收尾帧。
  // 与分段边界的思考收尾同理不设 coalesceKey（协议关键帧）；isReasoningFinished
  // 显式 pin false —— 此处是思考→正文的类型切换，非 thinking_end 语义。
  if (session && isReasoningSegmentOpen(taskId)) {
    // 攒入已闭合思考块的 taskUniqIndexId（下一轮正文 open 卡的 thinkIndex
    // 携带），同步标记不受出站队列时序影响。
    // 取思考块开块时锁存的序号（见 utils/reasoning-segment）。
    markReasoningBlockClosed(taskId, peekReasoningSegmentSeq(taskId));
    // 同时登记为工具卡捎带的"旧一轮思考块"
    noteReasoningBlockClosedForToolCarry(taskId, peekReasoningSegmentSeq(taskId));
    // 同步闭合分段（不等收尾帧 drain），onReasoningEnd 据此不再补标记帧
    closeReasoningSegment(taskId);
    // 段文本与 streamingTextId 均在入队时捕获/pin —— drain 期间新快照或
    // 轮换不影响本帧归属
    const segmentText = peekReasoningSegmentText(taskId);
    const streamingTextId = peekStreamingTextId(taskId);
    session.outboundQueue.enqueue({
      taskId,
      label: "reasoning-body-switch-status",
      send: () =>
        sendStatusUpdate({
          config,
          sessionId,
          taskId,
          messageId,
          text: "已完成深度思考",
          state: "working",
          streamingTextId,
        }),
    });
    session.outboundQueue.enqueue({
      taskId,
      label: "reasoning-body-switch-flush",
      send: () =>
        sendReasoningTextUpdate({
          config,
          sessionId,
          taskId,
          messageId,
          text: segmentText,
          append: false,
          isReasoningFinished: false,
          lastChunk: true,
          streamingTextId,
        }),
    });
    await session.outboundQueue.whenIdle();
  }

  const newId = rotateStreamingTextId(taskId);
  // 段类型 latch：新 id 为正文段（思考→正文切换完成）
  markCurrentIdBodySegment(taskId);
  // taskUniqIndexId 与 streamingTextId 同步切换：正文段使用新的展示槽位
  // 序号（当前值 +1），保证最后一轮思考与正文的 taskUniqIndexId 不同
  // （见 utils/status-card-seq）。
  advanceStatusCardSeqForSegment(taskId);
  logger.withContext(sessionId, taskId).log(
    `[SEGMENT] reasoning→body switch, rotated streamingTextId=${newId}`,
  );
  return newId;
}

/**
 * 正文→思考类型切换（高版本链路）：reply-dispatcher.onReasoningStream 在
 * 思考帧 pin 之前调用。思考与正文不共用 streamingTextId —— 正文开始之后
 * 才到达的思考帧（SDK message_end 兜底全量补发 / provider 迟到的第二个
 * 思考块）此前会 pin 到正文 id 上，导致思考与正文共用 streamingTextId；
 * 当前 id 段为正文段（已发出/在队正文帧）时，新思考块首帧起轮换：
 *   1. 正文旧段收尾：装配器有内容时，以当前（旧）id 经出站队列补发一帧
 *      旧段完整全文本（lastChunk=true）并等排空 —— 旧正文段完整闭合；
 *   2. 装配器带基线切分（cutSegment(true)）—— SDK 快照在同一模型调用内
 *      跨切换续流仍含切换前文本，后续正文帧（正文恢复轮换之后）只携带
 *      剥离基线后的增量，不与旧 id 段重复叠加；
 *   3. 思考段基线切分（cutReasoningSegment）—— 新 id 的思考帧只携带
 *      剥离基线后的增量段（如 message_end 兜底全量快照只下发新增部分）；
 *   4. 轮换 streamingTextId（段类型 latch 置位为思考段，同步置位先于一切
 *      await —— 并发的下一帧思考回调据此跳过重复切换）。
 * 不切换的情形（返回 null）：当前 id 段已是思考段（思考续流/重复调用
 * 幂等）、当前 id 尚无正文内容（正文未开始，思考帧直接 pin 当前 id 即
 * 可）、低版本链路（无分段能力，整轮 turn 单 id）。
 * 正文恢复由 rotateStreamingTextForBodyStart 收口（段类型 latch 为思考段
 * 时再次轮换，正文段获得自己的新 id）。
 */
export async function rotateStreamingTextForReasoningStart(params: {
  config: XYChannelConfig;
  sessionId: string;
  taskId: string;
  messageId: string;
}): Promise<string | null> {
  const { config, sessionId, taskId, messageId } = params;
  const session = sessions.get(sessionId);
  const assembler = session?.assembler;

  if (
    isLegacyAppVersion(taskId) ||
    isCurrentIdThinkingSegment(taskId) ||
    (!isBodyTextSent(taskId) && !assembler?.hasContent())
  ) {
    return null;
  }

  // 同步置位（一切 await 之前）：SDK fire-and-forget 并发的下一帧思考回调
  // 据此跳过重复切换，帧 pin 到轮换后的同一新 id
  markCurrentIdThinkingSegment(taskId);

  // 正文旧段收尾帧：lastChunk=true 标识旧 id 的正文流块已结束。协议关键
  // 帧，不设 coalesceKey —— 若被后方同 key 全量帧合并丢弃，端侧将永远收
  // 不到旧块的结束标记（与 rotateStreamingTextSegment 的正文收尾同理）。
  // id 由 drain 时 lazy 读出在役 id 保证 pin 旧 id —— 轮换在 drain 之后。
  if (session && assembler?.hasContent()) {
    const bodySegmentText = assembler.getFullText();
    session.outboundQueue.enqueue({
      taskId,
      label: "body-switch-flush",
      send: () =>
        sendA2AResponse({
          config,
          sessionId,
          taskId,
          messageId,
          text: bodySegmentText,
          append: false,
          final: false,
          lastChunk: true,
        }),
    });
    await session.outboundQueue.whenIdle();
  } else if (session) {
    // 在途正文帧（正文首帧在队未发出）以旧 id 落定后再轮换
    await session.outboundQueue.whenIdle();
  }

  // 装配器带基线切分：后续正文帧只携带增量（剥离切换前快照前缀）
  assembler?.cutSegment(true);
  // 思考段基线切分：新 id 的思考帧不得携带切换前文本（兜底全量快照
  // 剥离后只剩新增部分）
  cutReasoningSegment(taskId);

  const newId = rotateStreamingTextId(taskId);
  // taskUniqIndexId 与 streamingTextId 同步切换：新思考段使用新的展示
  // 槽位序号（当前值 +1），保证相邻正文段与思考段序号不同
  advanceStatusCardSeqForSegment(taskId);
  // 新文本段 = 思考段：复位"正文首帧已发出"标记，正文恢复时重新允许
  // 工具 command 先于正文下发（见 utils/body-text-state.ts）
  clearBodyTextState(taskId);
  logger.withContext(sessionId, taskId).log(
    `[SEGMENT] body→reasoning switch, rotated streamingTextId=${newId}`,
  );
  return newId;
}

/**
 * 正文轮次开始（高版本链路）：在正文段首帧入队之前调用（reply-dispatcher
 * 的 onPartialReply 流式路径 / deliver 非流式回退路径 / 子任务终态正文帧
 * 之前），为新一轮正文装配配对状态卡：
 *   1. 上一轮正文未闭合 → 先补 close 卡（"生成回复已完成"，isFinal=true，
 *      taskUniqIndexId 复用其 open 卡槽位，thinkIndex=[已闭合思考块槽位...,
 *      完成轮正文的槽位]，端侧一并折叠思考块与该轮正文）；
 *   2. 再下发本轮 open 卡（"生成回复"，isFinal=false）——认领当前展示槽位
 *      （claimStatusCardSeqForBodyRound：分段轮换刚推进的槽位直接占用，不
 *      产生空槽），本轮正文帧落在同一槽位；thinkIndex 携带本 turn 已闭合
 *      思考块的槽位快照（端侧折叠已发送的思考块）。
 * 卡片与正文帧同走会话出站队列，open → close → 正文首帧的相对顺序即入队
 * 顺序（协议要求 command 先于正文下发）。
 * no-op 情形：低版本链路（无状态卡能力）、会话缺失、本段正文已开始
 * （装配器有内容或正文首帧已发出 —— 续流 partial 重复调用幂等）。
 */
export function maybeEnqueueBodyRoundStartCards(params: {
  config: XYChannelConfig;
  sessionId: string;
  taskId: string;
  messageId: string;
}): void {
  const { config, sessionId, taskId, messageId } = params;
  if (isLegacyAppVersion(taskId)) return;
  const session = sessions.get(sessionId);
  if (!session) return;
  if (session.assembler?.hasContent() || isBodyTextSent(taskId)) return;

  // 本轮 open 卡：认领当前展示槽位（轮换刚推进的槽位直接占用）
  const openCardIndex = claimStatusCardSeqForBodyRound(taskId);
  const openThinkIndex = peekClosedReasoningSlots(taskId);
  session.outboundQueue.enqueue({
    taskId,
    label: "body-round-open",
    send: () =>
      sendExecuteStatusCard({
        config,
        sessionId,
        taskId,
        messageId,
        text: "生成回复",
        isFinal: false,
        taskUniqIndexId: openCardIndex,
        thinkIndex: openThinkIndex,
      }),
  });

  // 上一轮正文的 close 卡：index 复用其 open 卡槽位，thinkIndex=[已闭合思考块
  // 槽位 + 完成轮正文槽位]（端侧一并折叠思考块与该轮正文）。槽位全局按时间
  // 递增分配，按数值排序后列表即时间序。
  const prevCardIndex = takeOpenBodyRoundCardIndex(taskId);
  if (prevCardIndex !== undefined) {
    session.outboundQueue.enqueue({
      taskId,
      label: "body-round-close",
      send: () =>
        sendExecuteStatusCard({
          config,
          sessionId,
          taskId,
          messageId,
          text: "生成回复已完成",
          isFinal: true,
          taskUniqIndexId: prevCardIndex,
          thinkIndex: [...peekClosedReasoningSlots(taskId), String(prevCardIndex)]
            .sort((a, b) => Number(a) - Number(b)),
        }),
    });
  }

  openBodyRound(taskId, openCardIndex);
}

/**
 * 当前分段正文内容是否已产生（正文首帧已发出，或已装配/在队等待发出）。
 * 工具 command 门控（tool-status-hook / step-info-tool 的卡片抑制）使用：
 * 协议要求 command 必须先于正文下发 —— 正文内容一产生，本段后续卡片即
 * 抑制。判定覆盖"在队未发出"（装配器有内容）：正文帧走会话出站队列
 * drain、卡片直发 WS，仅查已发出标记（isBodyTextSent，drain 时置位）
 * 存在竞态窗口 —— 卡片可能越过在队正文帧落在其后（端工具多在最终
 * 正文之后调用，命中最多）。边界轮换后装配器 cutSegment + 标记复位，
 * 新段窗口照常重新打开。
 */
export function isBodyTextProduced(sessionId: string, taskId: string): boolean {
  if (isBodyTextSent(taskId)) return true;
  const session = sessions.get(sessionId);
  return session?.assembler?.hasContent() ?? false;
}

/** 获取 session 当前活跃 taskId（reply-dispatcher 跨链读取 / 工具富化用）。 */
export function getCurrentTaskId(sessionId: string): string | null {
  return getCurrentTask(sessionId)?.taskId ?? null;
}

/** 获取 session 当前活跃 messageId。 */
export function getCurrentMessageId(sessionId: string): string | null {
  return getCurrentTask(sessionId)?.messageId ?? null;
}

export function hasActiveTask(sessionId: string): boolean {
  const session = sessions.get(sessionId);
  return !!session && session.tasks.length > 0;
}

/** 所有活跃 task 绑定（gateway_stop 通知等场景）。 */
export function listActiveTaskBindings(): Array<{
  sessionId: string;
  currentTaskId: string;
  currentMessageId: string;
  updatedAt: number;
}> {
  const result: Array<{ sessionId: string; currentTaskId: string; currentMessageId: string; updatedAt: number }> = [];
  for (const session of sessions.values()) {
    const current = session.tasks[session.tasks.length - 1];
    if (current) {
      result.push({
        sessionId: session.sessionId,
        currentTaskId: current.taskId,
        currentMessageId: current.messageId,
        updatedAt: current.updatedAt,
      });
    }
  }
  return result;
}

// ─── 在途 turn 跟踪（subagent 终态帧时机门控） ───────────────

/**
 * dispatch 时登记在途 turn（bot.ts 创建 dispatcher 后调用）。
 * 注意：steer 直接注入成功的路径不 dispatch，不得登记。
 */
export function markTurnInflight(sessionId: string, taskId: string): void {
  const session = getOrCreateSession(sessionId);
  if (!session.inflightTurns) {
    session.inflightTurns = new Set();
  }
  session.inflightTurns.add(taskId);
  for (const state of session.subagentWaits) {
    if (state.taskId !== taskId) cancelYieldFinalWait(state, "new-dispatch-owner");
  }
  session.latestDispatchTaskId = taskId;
}

/** turn 不再产生流式帧时清除在途标记（onIdle 入口 / onSettled 兜底）。 */
export function clearTurnInflight(sessionId: string, taskId: string): void {
  const session = sessions.get(sessionId);
  session?.inflightTurns?.delete(taskId);
}

/** session 内是否仍有 turn 在流式输出（未 idle）。 */
function hasInflightTurn(sessionId: string): boolean {
  const session = sessions.get(sessionId);
  return (session?.inflightTurns?.size ?? 0) > 0;
}

// ─── Turn 生命周期（取消 / 被新 dispatch 接替） ─────────────────

/** 最近创建 dispatcher 的 taskId；直接 steer 不创建 dispatcher，不会改写它。 */
export function getCurrentDispatchTaskId(sessionId: string): string | null {
  return sessions.get(sessionId)?.latestDispatchTaskId ?? null;
}

/** 旧 dispatcher 已被新 dispatcher 接替后，不得再发送正文或终态帧。 */
export function isTurnSuperseded(sessionId: string, taskId: string): boolean {
  const latestTaskId = sessions.get(sessionId)?.latestDispatchTaskId;
  return latestTaskId !== undefined && latestTaskId !== taskId;
}

/** 记录取消仅用于阻止该 turn 的后续输出，不向下一条消息注入任何提示。 */
export function markTurnCanceled(sessionId: string, taskId: string): void {
  const session = getOrCreateSession(sessionId);
  session.canceledTurnIds.add(taskId);
  const state = getWaitState(sessionId, taskId);
  if (state) cancelYieldFinalWait(state, "turn-canceled");
  session.lastActivityAt = Date.now();
  logger.withContext(sessionId, taskId).log(`[TURN-CANCELED] Marked turn as canceled`);
}

export function isTurnCanceled(sessionId: string, taskId: string): boolean {
  return sessions.get(sessionId)?.canceledTurnIds.has(taskId) ?? false;
}

// ─── SessionKey ↔ SessionId 索引 ──────────────────────────────

/**
 * 绑定 openclaw sessionKey 到首条消息的 A2A 身份。
 * 仅在首条消息时调用（steer 消息不覆盖，保持 subagent 等待态跟踪稳定）。
 */
export function bindSessionKey(sessionKey: string, sessionId: string, taskId: string, messageId: string): void {
  if (!sessionKey || !sessionId) return;
  sessionKeyIndex.set(sessionKey, { sessionId, taskId, messageId });
  const session = getOrCreateSession(sessionId);
  session.sessionKey = sessionKey;
}

export function resolveBySessionKey(sessionKey: string): { sessionId: string; taskId: string; messageId: string } | null {
  return sessionKeyIndex.get(sessionKey) ?? null;
}

export function unbindSessionKey(sessionKey: string): void {
  sessionKeyIndex.delete(sessionKey);
}

// ─── XY config 缓存 ───────────────────────────────────────────

/**
 * 全局缓存 resolved XY config，供 hook 上下文（无 raw ClawdbotConfig）使用。
 */
export function cacheXYConfig(config: unknown): void {
  _g.__xyConversationCachedConfig = config;
}

export function getCachedXYConfig(): unknown {
  return _g.__xyConversationCachedConfig;
}

// ─── 30s 保活卡（manager 拥有，独立于 dispatcher 生命周期） ──

const STATUS_KEEPALIVE_INTERVAL_MS = 30 * 1000;

/**
 * 启动（或重启）session 的 30s 保活卡心跳。
 * 心跳由 manager 拥有：dispatcher 销毁不影响心跳；
 * tick 时读取任务链末尾的当前 taskId/messageId。
 * 每 30s 下发一张单独的 DisplayTaskCardData（不配对状态卡）：
 * stepName="任务正在处理中，请稍候"，index/taskUniqIndexId 取当前状态卡序号，
 * isFinal=false，其余字段沿用现有 DisplayTaskCardData 结构。
 */
export function startStatusHeartbeat(sessionId: string): void {
  const session = getOrCreateSession(sessionId);
  if (session.statusTimer) {
    clearInterval(session.statusTimer);
  }
  logger.withContext(sessionId, "").log(`[STATUS-HEARTBEAT] Starting manager-owned keepalive card heartbeat`);
  session.statusTimer = setInterval(() => {
    // 终态/收尾中不再发保活卡
    if (session.state !== "working" && session.state !== "waiting-subagent") {
      return;
    }
    const current = getCurrentTask(sessionId);
    const config = getCachedXYConfig() as XYChannelConfig | null;
    if (!current || !config) {
      return;
    }
    void sendDisplayTaskCardData({
      config,
      sessionId,
      taskId: current.taskId,
      messageId: current.messageId,
      index: getCurrentStatusCardSeq(current.taskId),
      stepName: "任务正在处理中，请稍候",
      isFinal: false,
    }).catch((err) => {
      logger.withContext(sessionId, current.taskId).error(`Failed to send keepalive card:`, err);
    });
  }, STATUS_KEEPALIVE_INTERVAL_MS);
}

export function stopStatusHeartbeat(sessionId: string): void {
  const session = sessions.get(sessionId);
  if (session?.statusTimer) {
    logger.withContext(sessionId, "").log(`[STATUS-HEARTBEAT] Stopping manager-owned heartbeat`);
    clearInterval(session.statusTimer);
    session.statusTimer = undefined;
  }
}

// ─── Subagent 等待态（吸收自原 subagent-wait-state.ts） ───────

const WAIT_TTL_MS = 30 * 60 * 1000; // 30 minutes
const YIELD_CONTINUATION_START_TIMEOUT_MS = 120 * 1000;
const YIELD_CONTINUATION_FINAL_GRACE_MS = 3 * 1000;

function clearYieldFinalWait(state: SubagentWaitState): void {
  const wait = state.yieldFinalWait;
  if (!wait) return;
  if (wait.startTimer) clearTimeout(wait.startTimer);
  if (wait.finalTimer) clearTimeout(wait.finalTimer);
  state.yieldFinalWait = undefined;
}

function cancelYieldFinalWait(state: SubagentWaitState, reason: string): void {
  if (!state.yieldFinalWait) return;
  logger.withContext(state.sessionId, state.taskId).log(
    `[SUBAGENT-YIELD] Pending finalization cancelled, reason=${reason}`,
  );
  clearYieldFinalWait(state);
}

function isCurrentYieldWait(
  state: SubagentWaitState,
  wait: NonNullable<SubagentWaitState["yieldFinalWait"]>,
  generation: number,
): boolean {
  if (state.yieldFinalWait !== wait || wait.generation !== generation) return false;
  const session = sessions.get(state.sessionId);
  return session?.subagentWaits.includes(state) ?? false;
}

function isReadyForYieldFinalization(state: SubagentWaitState): boolean {
  return state.parentSettled && isComplete(state) && state.finalizationClaimed && !state.finalDeliveryStarted;
}

function deliverYieldFinalResult(
  state: SubagentWaitState,
  reason: string,
): void {
  void deliverSubagentFinalResult({ state, reason }).catch((err) => {
    logger.withContext(state.sessionId, state.taskId).error(
      `[SUBAGENT-YIELD] Failed to deliver deferred final result:`, err,
    );
  });
}

function armYieldContinuationStartTimer(state: SubagentWaitState): void {
  const wait = state.yieldFinalWait;
  if (!wait || state.parentContinuationRunId) return;
  if (wait.startTimer) clearTimeout(wait.startTimer);
  const generation = ++wait.generation;
  wait.startTimer = setTimeout(() => {
    wait.startTimer = undefined;
    if (!isCurrentYieldWait(state, wait, generation)) return;
    if (state.parentContinuationRunId) return;
    if (isTurnCanceled(state.sessionId, state.taskId) || isTurnSuperseded(state.sessionId, state.taskId)) {
      clearYieldFinalWait(state);
      return;
    }
    const reason = wait.reason;
    logger.withContext(state.sessionId, state.taskId).warn(
      `[SUBAGENT-YIELD] parent continuation start timeout; falling back to legacy final delivery`,
    );
    clearYieldFinalWait(state);
    deliverYieldFinalResult(state, reason);
  }, YIELD_CONTINUATION_START_TIMEOUT_MS);
  wait.startTimer.unref?.();
}

function scheduleYieldContinuationFinal(state: SubagentWaitState, runId: string): void {
  const wait = state.yieldFinalWait;
  if (!wait) return;
  if (wait.startTimer) clearTimeout(wait.startTimer);
  wait.startTimer = undefined;
  if (wait.finalTimer) clearTimeout(wait.finalTimer);
  const generation = ++wait.generation;
  wait.finalTimer = setTimeout(() => {
    wait.finalTimer = undefined;
    if (!isCurrentYieldWait(state, wait, generation)) return;
    if (!isReadyForYieldFinalization(state)) return;
    if (isTurnCanceled(state.sessionId, state.taskId) || isTurnSuperseded(state.sessionId, state.taskId)) {
      clearYieldFinalWait(state);
      return;
    }
    const reason = wait.reason;
    clearYieldFinalWait(state);
    logger.withContext(state.sessionId, state.taskId).log(
      `[SUBAGENT-YIELD] Delivering final after parent continuation, runId=${runId}`,
    );
    deliverYieldFinalResult(state, reason);
  }, YIELD_CONTINUATION_FINAL_GRACE_MS);
  wait.finalTimer.unref?.();
}

/**
 * 仅在“高版本 + 明确 sessions_yield + 原子任务终态就绪 + 原 turn 仍拥有输出”时
 * 延迟终态。返回值 true 表示调用方不得再执行原有即时/3 秒交付路径。
 */
export function tryDeferYieldFinalization(state: SubagentWaitState, reason: string): boolean {
  if (isLegacyAppVersion(state.taskId) || !state.parentYieldRunId) return false;
  if (!isReadyForYieldFinalization(state)) return false;
  if (isTurnCanceled(state.sessionId, state.taskId) || isTurnSuperseded(state.sessionId, state.taskId)) {
    cancelYieldFinalWait(state, "turn-no-longer-owning-output");
    return false;
  }
  if (state.yieldFinalWait) return true;

  state.yieldFinalWait = {
    reason,
    readyAt: Date.now(),
    generation: 0,
  };
  setSessionState(state.sessionId, "waiting-subagent");
  logger.withContext(state.sessionId, state.taskId).log(
    `[SUBAGENT-YIELD] finalization deferred, runId=${state.parentYieldRunId}, continuationRunId=${state.parentContinuationRunId ?? "-"}`,
  );
  if (!state.parentContinuationRunId) armYieldContinuationStartTimer(state);
  return true;
}

/** 在工具信封、JSON 字符串或 details 中查找明确的 status=yielded。 */
function containsSuccessfulYieldStatus(value: unknown, depth = 0): boolean {
  if (depth > 5 || value == null) return false;
  if (typeof value === "string") {
    try {
      return containsSuccessfulYieldStatus(JSON.parse(value), depth + 1);
    } catch {
      return false;
    }
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsSuccessfulYieldStatus(item, depth + 1));
  }
  if (typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (record.status === "yielded") return true;
  return Object.values(record).some((item) => containsSuccessfulYieldStatus(item, depth + 1));
}

/**
 * 直接从成功的 sessions_yield 工具结果建立首轮标记。部分运行包不会把
 * yielded 元数据传到全局 lifecycle 订阅，工具结果是与实际调用同序的可靠信号。
 */
export function noteSubagentYieldToolResult(params: {
  sessionKey: string;
  runId?: string;
  result?: unknown;
  error?: string;
}): boolean {
  if (params.error || !params.sessionKey || !params.runId) return false;
  if (!containsSuccessfulYieldStatus(params.result)) return false;
  noteSubagentParentLifecycle({
    sessionKey: params.sessionKey,
    runId: params.runId,
    phase: "end",
    yielded: true,
  });
  return true;
}

/** 消费 embedded agent lifecycle；其他会话、低版本和非 yield 等待态均为 no-op。 */
export function noteSubagentParentLifecycle(params: {
  sessionKey: string;
  runId?: string;
  phase?: string;
  yielded?: boolean;
}): void {
  const { sessionKey, runId, phase } = params;
  if (!sessionKey || !runId) return;
  const mapped = resolveBySessionKey(sessionKey);
  if (!mapped) return;
  const state = getWaitState(mapped.sessionId, mapped.taskId);
  if (!state || isLegacyAppVersion(state.taskId)) return;
  const log = logger.withContext(state.sessionId, state.taskId);

  if (phase === "end" && params.yielded === true) {
    if (state.parentYieldRunId === runId) return;
    state.parentYieldRunId = runId;
    state.parentContinuationRunId = undefined;
    const wait = state.yieldFinalWait;
    if (wait) {
      if (wait.finalTimer) clearTimeout(wait.finalTimer);
      wait.finalTimer = undefined;
      wait.generation += 1;
      armYieldContinuationStartTimer(state);
    }
    log.log(`[SUBAGENT-YIELD] parent yielded, runId=${runId}`);
    return;
  }

  if (!state.parentYieldRunId || state.parentYieldRunId === runId) return;

  if (phase === "start") {
    if (state.parentContinuationRunId === runId) return;
    state.parentContinuationRunId = runId;
    const wait = state.yieldFinalWait;
    if (wait) {
      if (wait.startTimer) clearTimeout(wait.startTimer);
      if (wait.finalTimer) clearTimeout(wait.finalTimer);
      wait.startTimer = undefined;
      wait.finalTimer = undefined;
      wait.generation += 1;
    }
    log.log(`[SUBAGENT-YIELD] parent continuation started, runId=${runId}`);
    return;
  }

  if (state.parentContinuationRunId !== runId) return;
  if (phase === "error") {
    state.parentContinuationRunId = undefined;
    log.warn(`[SUBAGENT-YIELD] parent continuation error, waiting for retry, runId=${runId}`);
    armYieldContinuationStartTimer(state);
    return;
  }
  if (phase !== "end") return;

  state.parentContinuationRunId = undefined;
  log.log(`[SUBAGENT-YIELD] parent continuation ended, runId=${runId}`);
  scheduleYieldContinuationFinal(state, runId);
}

function isExpired(state: SubagentWaitState): boolean {
  return Date.now() - state.startedAt > WAIT_TTL_MS;
}

function isComplete(state: SubagentWaitState): boolean {
  return state.deliveredCompletions >= Math.max(1, state.expectedCompletions);
}

function claimFinalizationIfReady(state: SubagentWaitState): boolean {
  if (state.finalizationClaimed) return false;
  if (!state.parentSettled || !isComplete(state)) return false;
  state.finalizationClaimed = true;
  return true;
}

function getStatesArray(sessionId: string): SubagentWaitState[] {
  const session = sessions.get(sessionId);
  if (!session) return [];
  const active = session.subagentWaits.filter((s) => {
    if (!isExpired(s)) return true;
    clearYieldFinalWait(s);
    stopStatusHeartbeat(sessionId);
    logger.withContext(sessionId, s.taskId).log(
      `[SUBAGENT-WAIT] Expired wait state cleared, expected=${s.expectedCompletions}, delivered=${s.deliveredCompletions}`,
    );
    return false;
  });
  session.subagentWaits = active;
  return active;
}

/**
 * subagent_spawned hook 调用。递增 expected completion 计数。
 * 若等待态尚不存在则创建（sessions_spawn 可能先于 sessions_yield）。
 */
export function markSubagentSpawned(sessionKey: string): number {
  const mapped = resolveBySessionKey(sessionKey);
  if (!mapped) {
    logger.log(`[SUBAGENT-WAIT] No session mapping for sessionKey=${sessionKey.slice(0, 30)}`);
    return 0;
  }

  const { sessionId, taskId, messageId } = mapped;
  const session = getOrCreateSession(sessionId);
  const states = getStatesArray(sessionId);
  let state = states.find((s) => s.taskId === taskId);

  if (!state) {
    state = {
      sessionId,
      sessionKey,
      taskId,
      messageId,
      artifactId: randomUUID(),
      startedAt: Date.now(),
      expectedCompletions: 0,
      deliveredCompletions: 0,
      completionTexts: [],
      parentSettled: false,
      finalizationClaimed: false,
      finalDeliveryStarted: false,
      // subagent 文本流专用 id：start 帧/过程帧/合并终帧复用（高版本链路）
      streamingTextId: randomUUID(),
      startFrameSent: false,
    };
    states.push(state);
  }

  state.expectedCompletions = Math.max(1, state.expectedCompletions + 1);
  if (state.yieldFinalWait) {
    cancelYieldFinalWait(state, "new-subagent-spawned");
    state.finalizationClaimed = false;
  }
  session.subagentWaits = states;

  // subagent 进程已启动：下发 start 帧建立文本流（高版本链路）—— 后续捕获
  // 的完成文本帧与合并终帧复用同一 streamingTextId，不允许 subagent 场景
  // 只发一个 final。fire-and-forget，失败仅记日志（过程帧/终帧仍 pin 同 id）。
  maybeSendSubagentStartFrame(state);

  logger.withContext(sessionId, taskId).log(
    `[SUBAGENT-WAIT] Subagent spawned, expected=${state.expectedCompletions}`,
  );
  return state.expectedCompletions;
}

/**
 * subagent 文本流 start 帧（高版本链路）：subagent 进程启动（spawn）时下发
 * 一帧空文本 artifact-update，pin 等待态专用 streamingTextId —— 建立文本流，
 * 后续捕获的完成文本帧与合并终帧复用同一 id。start 帧走会话出站队列保序；
 * 低版本链路 / config 缺失 / 已下发过为 no-op。
 */
function maybeSendSubagentStartFrame(state: SubagentWaitState): void {
  if (state.startFrameSent || !state.streamingTextId) return;
  if (isLegacyAppVersion(state.taskId)) return;
  const config = getCachedXYConfig() as XYChannelConfig | null;
  if (!config) return;
  const session = sessions.get(state.sessionId);
  if (!session) return;
  state.startFrameSent = true;
  // 帧身份跟随任务链末尾（与 deliverSubagentFinalResult 的 effective 身份一致）
  const effectiveTaskId = getCurrentTaskId(state.sessionId) ?? state.taskId;
  const effectiveMessageId = getCurrentMessageId(state.sessionId) ?? state.messageId;
  session.outboundQueue.enqueue({
    taskId: effectiveTaskId,
    label: "subagent-start",
    send: () =>
      sendA2AResponse({
        config,
        sessionId: state.sessionId,
        taskId: effectiveTaskId,
        messageId: effectiveMessageId,
        text: "",
        append: false,
        final: false,
        lastChunk: false,
        streamingTextId: state.streamingTextId,
      }),
  });
  logger.withContext(state.sessionId, state.taskId).log(
    `[SUBAGENT-WAIT] Start frame enqueued, streamingTextId=${state.streamingTextId}`,
  );
}

/**
 * subagent_ended hook 调用。标记一个 subagent run 结束并计为一次交付。
 * 这是主要的完成跟踪机制（subagent 完成可能不经 xyOutbound.sendText）。
 */
export function markSubagentEnded(sessionKey: string): SubagentWaitTransition | null {
  const mapped = resolveBySessionKey(sessionKey);
  if (!mapped) return null;

  const { sessionId, taskId } = mapped;
  const session = getOrCreateSession(sessionId);
  const states = getStatesArray(sessionId);
  const state = states.find((s) => s.taskId === taskId);
  if (!state) {
    logger.withContext(sessionId, taskId).log(
      `[SUBAGENT-WAIT] Subagent ended but no wait state found`,
    );
    return null;
  }

  state.deliveredCompletions += 1;
  const complete = isComplete(state);
  const shouldFinalize = claimFinalizationIfReady(state);

  logger.withContext(sessionId, taskId).log(
    `[SUBAGENT-WAIT] Subagent ended, delivered=${state.deliveredCompletions}/${state.expectedCompletions}, complete=${complete}, shouldFinalize=${shouldFinalize}`,
  );
  return { state, isComplete: complete, shouldFinalize };
}

/**
 * bot.ts onSettled 调用。标记父 dispatcher 已 settle。
 */
export function markParentSettled(sessionId: string, taskId: string): SubagentWaitTransition | null {
  const session = getOrCreateSession(sessionId);
  const states = getStatesArray(sessionId);
  const state = states.find((s) => s.taskId === taskId);
  if (!state) {
    logger.withContext(sessionId, taskId).log(
      `[SUBAGENT-WAIT] No wait state matched for parent settled`,
    );
    return null;
  }

  state.parentSettled = true;
  const complete = isComplete(state);
  const shouldFinalize = claimFinalizationIfReady(state);

  logger.withContext(sessionId, taskId).log(
    `[SUBAGENT-WAIT] Parent settled, completions=${state.deliveredCompletions}/${state.expectedCompletions}, shouldFinalize=${shouldFinalize}`,
  );
  return { state, isComplete: complete, shouldFinalize };
}

/**
 * 存储从 xyOutbound.sendText 捕获的完成文本。不递增交付计数。
 * 返回累计后的全文本（completionTexts.join("\n\n")）—— subagent 文本流
 * 过程帧据此以 append:false 累计下发；无等待态或空文本返回 null。
 */
export function addCompletionText(sessionId: string, taskId: string, text: string): string | null {
  const states = getStatesArray(sessionId);
  const state = states.find((s) => s.taskId === taskId);
  if (!state || !text.trim()) return null;
  state.completionTexts.push(text.trim());
  return state.completionTexts.join("\n\n");
}

export function getWaitState(sessionId: string, taskId?: string): SubagentWaitState | null {
  const states = getStatesArray(sessionId);
  if (states.length === 0) return null;
  if (taskId) {
    return states.find((s) => s.taskId === taskId) ?? null;
  }
  // FIFO: 未指定 taskId 时返回最早的等待态
  return states[0] ?? null;
}

export function hasWaitState(sessionId: string, taskId?: string): boolean {
  return getWaitState(sessionId, taskId) !== null;
}

export function clearWaitState(sessionId: string, reason: string, taskId?: string): SubagentWaitState | null {
  const session = sessions.get(sessionId);
  if (!session) return null;
  const states = getStatesArray(sessionId);
  if (states.length === 0) return null;

  const index = taskId
    ? states.findIndex((s) => s.taskId === taskId)
    : 0;
  if (index < 0) {
    logger.withContext(sessionId, taskId ?? "").log(
      `[SUBAGENT-WAIT] No wait state matched for clear, reason=${reason}`,
    );
    return null;
  }

  const [state] = states.splice(index, 1);
  clearYieldFinalWait(state);
  stopStatusHeartbeat(sessionId);
  session.subagentWaits = states;

  logger.withContext(sessionId, state.taskId).log(
    `[SUBAGENT-WAIT] Cleared wait state, reason=${reason}, remaining=${states.length}`,
  );
  return state;
}

// ─── Subagent 最终交付（收拢自原 outbound.deliverSubagentFinalResult） ──

/**
 * 当所有 subagent 完成且父 turn 已 settle 时，由 manager 发送终态帧并真正
 * 结束当前 A2A session：
 *   1. 正文文本完成帧（lastChunk=true 全文本帧，合并 completionTexts）——
 *      与 reply-dispatcher 正常终态同序（终态不下发 status-update
 *      "已完成深度思考"：该文案是思考期状态，发正文时不下发）
 *   2. 清理等待态、停止心跳、移除任务链
 *   3. 会话状态迁移到 completed
 */
export async function deliverSubagentFinalResult(params: {
  state: SubagentWaitState;
  reason?: string;
  text?: string;
}): Promise<void> {
  const { state, reason } = params;
  const log = logger.withContext(state.sessionId, state.taskId);

  // 🔑 幂等 guard：终态交付只执行一次。onIdle defer 分支 / onSettled 安全网 /
  // subagent_ended hook 可能相继触发交付，重复调用为 no-op。
  // （检查与下方 finalDeliveryStarted 置位之间无 await，不会并发穿透。）
  if (state.finalDeliveryStarted) {
    log.log(`[SUBAGENT-FINAL] Final delivery already started, skipping duplicate trigger, reason=${reason}`);
    return;
  }

  // 🔑 时机门控：session 内仍有 turn 在流式输出（steer 重分发的新 turn 未
  // idle）时推迟交付 —— 此时以最新 taskId 发 final:true 会提前截断在途
  // 回复，且新 turn 之后还会再发一次 final（双重终态帧）。推迟期间
  // waitState 完整保留（parentSettled、完成计数等就绪态不丢失），由在途
  // turn 的 onIdle defer 分支或 onSettled 安全网就地交付，身份仍取任务链末尾。
  if (hasInflightTurn(state.sessionId)) {
    log.log(`[SUBAGENT-FINAL] Deferring final delivery — turn still in flight, reason=${reason}`);
    return;
  }

  const config = getCachedXYConfig() as XYChannelConfig | null;
  if (!config) {
    log.error(`[SUBAGENT-FINAL] No cached XY config, cannot deliver final result`);
    return;
  }

  // 关闭捕获窗口：此后到达的 sendText 不再并入 final 文本。
  // 等待态在发送后立即清除，迟到的 announce 文本回退 push 通道兜底（不丢消息）。
  state.finalDeliveryStarted = true;

  const finalText = state.completionTexts.length > 0
    ? state.completionTexts.join("\n\n")
    : (params.text || undefined) ?? "子任务已完成";

  setSessionState(state.sessionId, "completing");

  // final 帧走会话出站队列：排在任何在途 partial 帧之后，保证客户端
  // 先收齐流式正文再收到 final（与 reply-dispatcher 的终态帧同一收口点）。
  // 终态帧延迟同 reply-dispatcher 的 terminalFrameDelayMs 治理：让已发出的
  // 长正文先穿过下游服务端慢速管道，保证终态帧最后到达。
  // 解析下发帧所用的 A2A 身份：跟随任务链末尾的最新 taskId/messageId。
  // steer 重分发场景下 state.taskId 为旧身份，取链尾可保证终态帧与
  // 心跳/保活帧的 taskId 一致，客户端不会看到 taskId 跳跃。
  const effectiveTaskId = getCurrentTaskId(state.sessionId) ?? state.taskId;
  const effectiveMessageId = getCurrentMessageId(state.sessionId) ?? state.messageId;

  const terminalFrameDelayMs = config.terminalFrameDelayMs ?? 0;
  const session = sessions.get(state.sessionId);
  // 合并终帧（lastChunk=true, final=true）：正文文本完成帧与空载终帧合并为
  // 同一帧 —— 权威全文本在此下发，同时完成正文文本卡收尾（lastChunk）与
  // 整个对话的终态收尾（final），排在引用帧之后 —— 与 reply-dispatcher
  // 终态序列一致。终态不下发 status-update（"已完成深度思考"
  // state=completed）：该文案是思考期状态，发正文时不下发。终态帧延迟
  // 挂在本帧上（原 terminal-status 帧的 delayMs 语义）。
  const sendMergedFinal = () =>
    sendA2AResponse({
      config,
      sessionId: state.sessionId,
      taskId: effectiveTaskId,
      messageId: effectiveMessageId,
      text: finalText,
      append: false,
      final: true,
      lastChunk: true,
      // subagent 文本流 start 帧已下发时，合并终帧复用同一 streamingTextId
      // 收尾（高版本链路，不允许只发一个 final）
      streamingTextId: state.streamingTextId,
    });
  // 引用来源帧：工具攒批的引用在合并终帧之前下发；streamingTextId 由
  // sendReference 取 last-sent（与随后合并终帧同属一个正文段，id 一致）。
  // 与 reply-dispatcher 正常终态序列的落点一致。
  // drain 覆盖等待态/effective/任务链全部 taskId：subagent 工具经 ALS 富化
  // 解析的 taskId 与交付时链尾可能不同（steer），避免攒批的文件/引用漏发
  // 或残留到 completeTask 才被释放。
  const drainTaskIds = Array.from(new Set<string>([
    state.taskId,
    effectiveTaskId,
    ...(session?.tasks.map((entry) => entry.taskId) ?? []),
  ]));
  const pendingReferences = drainTaskIds.flatMap((id) => drainPendingReferences(id));
  const sendPendingReferences = () =>
    sendReference({
      config,
      sessionId: state.sessionId,
      taskId: effectiveTaskId,
      messageId: effectiveMessageId,
      references: pendingReferences,
    });
  // 文件帧：工具攒批的文件统一在引用帧之前下发（协议时序要求），
  // 与 reply-dispatcher 终态序列的落点一致。drain 键同上覆盖全链 taskId
  // （含 sendMedia 在 subagent 等待期间的延迟攒批，保证图片也在 final 之前）。
  const pendingFiles = drainTaskIds.flatMap((id) => drainPendingFiles(id));
  const sendPendingFiles = () =>
    sendFileArtifacts({
      config,
      sessionId: state.sessionId,
      taskId: effectiveTaskId,
      messageId: effectiveMessageId,
      files: pendingFiles,
    });
  // DisplayTaskCardData final 帧收尾对话轮（起始卡在 bot.ts 下发）；
  // index 惰性读取（落在最后一轮正文 open 卡的槽位上），合并终帧之前。
  // （终态汇总状态卡已下线，thinkIndex 由正文轮次配对卡逐轮下发。）
  const sendTaskCardFinal = () =>
    sendDisplayTaskCardData({
      config,
      sessionId: state.sessionId,
      taskId: effectiveTaskId,
      messageId: effectiveMessageId,
      index: getCurrentStatusCardSeq(effectiveTaskId),
      stepName: "任务处理已完成",
      isFinal: true,
    });
  if (session) {
    // 子任务终态正文若是本 turn 首个正文轮次（等待期间未流式产出正文），
    // 先补该轮 open 卡（"生成回复"）；已开始的轮次幂等跳过。
    maybeEnqueueBodyRoundStartCards({
      config,
      sessionId: state.sessionId,
      taskId: effectiveTaskId,
      messageId: effectiveMessageId,
    });
    // 正文轮次收尾卡：最后一轮正文没有「下一轮正文」触发 close，由终态
    // 序列补发（index 复用其 open 卡槽位，isFinal=true，不带 thinkIndex
    // —— 最后一轮正文保持展开）。排在文件/引用帧之前。
    {
      const openRoundCardIndex = takeOpenBodyRoundCardIndex(effectiveTaskId);
      if (openRoundCardIndex !== undefined) {
        session.outboundQueue.enqueue({
          taskId: effectiveTaskId,
          label: "subagent-body-round-close",
          send: () =>
            sendExecuteStatusCard({
              config,
              sessionId: state.sessionId,
              taskId: effectiveTaskId,
              messageId: effectiveMessageId,
              text: "生成回复已完成",
              isFinal: true,
              taskUniqIndexId: openRoundCardIndex,
              // 显式空数组：本卡不参与工具卡 thinkIndex 捎带
              thinkIndex: [],
            }),
        });
      }
    }
    if (pendingFiles.length > 0) {
      session.outboundQueue.enqueue({
        taskId: effectiveTaskId,
        label: "subagent-files",
        send: sendPendingFiles,
      });
    }
    if (pendingReferences.length > 0) {
      session.outboundQueue.enqueue({
        taskId: effectiveTaskId,
        label: "subagent-references",
        send: sendPendingReferences,
      });
    }
    session.outboundQueue.enqueue({
      taskId: effectiveTaskId,
      label: "subagent-task-card-final",
      send: sendTaskCardFinal,
    });
    session.outboundQueue.enqueue({
      taskId: effectiveTaskId,
      label: "subagent-final",
      delayMs: terminalFrameDelayMs,
      send: sendMergedFinal,
    });
    await session.outboundQueue.whenIdle();
  } else {
    if (pendingFiles.length > 0) {
      await sendPendingFiles();
    }
    if (pendingReferences.length > 0) {
      await sendPendingReferences();
    }
    await sendTaskCardFinal();
    await sendMergedFinal();
  }

  clearWaitState(state.sessionId, reason ?? "all-subagent-results-delivered", state.taskId);
  // 清理整个任务链（无 expectedTaskId），避免 steer 引入的额外 taskId 残留。
  completeTask(state.sessionId);
  setSessionState(state.sessionId, "completed");
  log.log(`[SUBAGENT-FINAL] Subagent final delivered, reason=${reason}, effectiveTaskId=${effectiveTaskId}`);
}
