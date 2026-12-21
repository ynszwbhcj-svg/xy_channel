// 对话管理层 —— 会话状态对象定义。
//
// ConversationSession 是对话管理层的核心状态载体，收拢了重构前散落在
// task-manager / subagent-wait-state / reply-dispatcher 闭包中的会话状态：
//   - tasks:        session 的 taskId/messageId 链（吸收自 task-manager）
//   - sessionKey:   openclaw 路由 sessionKey（吸收自 sessionKeyMap）
//   - subagentWaits: subagent 等待态（吸收自 subagent-wait-state）
//   - statusTimer:  30s 状态心跳定时器（由 manager 拥有）
//   - assembler:    流式文本装配器（model/injected 段拼接 + 权威文本修正）
//   - outboundQueue: 会话级出站 FIFO（帧时序唯一收口，coalescing/delayMs）

import { StreamAssembler } from "./stream-assembler.js";
import { OutboundQueue } from "./outbound-queue.js";

export interface TaskEntry {
  taskId: string;
  messageId: string;
  updatedAt: number;
}

export type SessionState =
  | "working"           // dispatcher 存活，agent turn 进行中
  | "waiting-subagent"  // 主 turn 已 idle，等待 subagent 完成
  | "completing"        // final 帧发送中（过渡态）
  | "completed"
  | "failed"
  | "canceled";

export interface SubagentWaitState {
  sessionId: string;
  sessionKey: string;
  taskId: string;
  messageId: string;
  artifactId: string;
  startedAt: number;
  expectedCompletions: number;
  deliveredCompletions: number;
  completionTexts: string[];
  parentSettled: boolean;
  finalizationClaimed: boolean;
  /**
   * final 帧开始交付（deliverSubagentFinalResult 入口）后置位。
   * 捕获窗口以此为准：grace 期间迟到的 announce 文本仍可并入 final；
   * 置位后到达的 sendText 不再捕获（等待态随即清除，回退 push 兜底）。
   */
  finalDeliveryStarted: boolean;
  /**
   * subagent 文本流专用 streamingTextId（高版本链路）：subagent 进程启动时
   * 下发 start 帧建立文本流，后续捕获的完成文本帧与合并终帧复用同一 id
   * —— subagent 场景不允许只发一个 final 帧。创建等待态时生成。
   */
  streamingTextId?: string;
  /** start 帧是否已下发（补发/重复 spawn 不重复下发）。 */
  startFrameSent?: boolean;
  /** 首次 sessions_yield 回合的 runId；仅高版本 yield 等待态使用。 */
  parentYieldRunId?: string;
  /** 当前活跃的父续跑 runId；续跑 end/error 后清除。 */
  parentContinuationRunId?: string;
  /** 原子任务已就绪、等待父续跑收口时才创建的延迟终态状态。 */
  yieldFinalWait?: {
    reason: string;
    readyAt: number;
    generation: number;
    startTimer?: NodeJS.Timeout;
    finalTimer?: NodeJS.Timeout;
  };
}

export interface SubagentWaitTransition {
  state: SubagentWaitState;
  isComplete: boolean;
  shouldFinalize: boolean;
}

export interface ConversationSession {
  /** A2A sessionId —— 注册表 key。 */
  sessionId: string;
  state: SessionState;
  /** taskId/messageId 链，最后一个为当前任务。 */
  tasks: TaskEntry[];
  /** openclaw 路由 sessionKey（首条消息时绑定）。 */
  sessionKey?: string;
  subagentWaits: SubagentWaitState[];
  /** manager 拥有的 30s 状态心跳定时器。 */
  statusTimer?: NodeJS.Timeout;
  /**
   * 当前 dispatcher 的流式文本装配器（model/injected 段拼接 + 权威文本修正）。
   * 生命周期随 dispatcher：dispatcher 创建时挂载，终态清理时卸载；
   * 挂在这里是为了让工具（display-a2ui-card 等）经 getSession 注入文本段。
   */
  assembler?: StreamAssembler;
  /** 会话级出站队列：所有出站帧的时序收口点，生命周期随 session。 */
  outboundQueue: OutboundQueue;
  /**
   * 在途 turn 的 taskId 集合（dispatch 时登记，onIdle/onSettled 时清除）。
   * subagent 终态帧的时机门控据此判断"session 内仍有 turn 在流式输出"，
   * 防止 final:true 提前截断在途回复（steer 重分发场景）。
   */
  inflightTurns: Set<string>;
  /** 最近创建 dispatcher 的 taskId；用于阻止被新 turn 接替的旧 turn 发出终帧。 */
  latestDispatchTaskId?: string;
  /** 已取消 turn 的 taskId；仅用于终止旧输出，不修改后续消息上下文。 */
  canceledTurnIds: Set<string>;
  lastActivityAt: number;
}

export function createConversationSession(sessionId: string): ConversationSession {
  return {
    sessionId,
    state: "working",
    tasks: [],
    subagentWaits: [],
    outboundQueue: new OutboundQueue(sessionId),
    inflightTurns: new Set(),
    canceledTurnIds: new Set(),
    lastActivityAt: Date.now(),
  };
}
