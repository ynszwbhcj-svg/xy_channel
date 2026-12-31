// Cron 缓冲 —— 对话管理层对定时任务（cron）出站消息的聚合控制。
//
// 背景：定时任务执行期间，agent 的 message 工具会频繁调用 sendText，
// 每次调用都是一条独立的 push 广播，用户侧被多次打扰。诉求：整合成
// 一条完整的内容，只发一次。
//
// 两种 cron run 的交付路径（依据 openclaw 行为实测）：
//   A. agent 未用 message 工具 → run 结束后 openclaw 走 announce delivery，
//      最终结果经 sendText 到达（无显式 target）。
//   B. agent 用了 message 工具且目标与 delivery 一致 → openclaw 认为
//      "message tool 已完成投递"，**不再发 announce**（runs 记录中
//      delivery.messageToolSentTo 命中，deliveryStatus=delivered）。
//
// 聚合策略：
//   - run 期间的所有 sendText 一律吞掉（返回合成成功，保证 openclaw
//     durable-delivery 记账正常、不进重试），文本入缓冲。
//   - 同时通过 assistant 事件收集每轮模型正文。openclaw announce 只携带最后
//     一条 assistant 文本；正文后若还有工具调用/补充说明，只放行 announce
//     会丢掉前面的正文，因此最终必须与缓冲合并。
//   - run 结束信号（lifecycle phase=end，index.ts 的 agent event
//     subscription → notifyCronAgentEnd）后进入 10s 宽限期：
//       · 宽限期内 announce sendText 到达 → 与缓冲去重合并为唯一一条 push；
//       · 宽限期结束无 announce（路径 B）→ 缓冲文本合并为一条 push 发出。
//   - 120s 安全超时兜底：强制 flush 缓冲并关闭，防泄漏到下一个 run。
//
// 并发设计：按 jobId 隔离（Map<jobId, CronTurnState>）。openclaw 保证同一
// job 的不同 run 不重叠（runningAtMs 拦截），jobId 是安全键；jobId 缺失时
// 归入 `__unknown__` 桶。sendText 层无法直接拿到 jobId/runId（openclaw 不
// 把 session 上下文传给 channel adapter），路由规则见 gateCronSendText：
//   - announce 类（无 target，to === DEFAULT_PUSH_MARKER）→ 路由到处于
//     agentEnded 宽限的 turn（多个时按 endedAt FIFO，匹配 openclaw 按 run
//     完成顺序投递 announce）；
//   - 中间消息（有真实 target）→ 恰好 1 个活跃 turn 时吞入缓冲；多活跃
//     turn（真并发、无法归属）安全回退：不聚合，按普通 push 原样发送。

import { logger } from "../utils/logger.js";
import { pushBroadcast } from "./outbound-gateway.js";
import { savePushData } from "../utils/pushdata-manager.js";
import { ENTITLEMENT_FAILURE_REPLY, isEntitlementFailure, isGenericModelFailureText } from "../utils/entitlement-failure.js";
import type { XYChannelConfig } from "../types.js";

/** 随 push 下发的 cron 元数据（jobId + title），客户端据此识别 push 来源。 */
export interface CronTurnMeta {
  jobId?: string;
  jobTitle?: string;
}

interface CronTurnState {
  jobId?: string;
  jobTitle?: string;
  startedAt: number;
  /** agentEnded 置位时刻（announce 宽限开始，多个 ended turn 的 FIFO 排序依据）。 */
  endedAt: number;
  agentEnded: boolean;
  /** run 期间被吞文本及已结束的 assistant 段（聚合发送用）。 */
  bufferedTexts: string[];
  /** 当前 assistant 消息的累计文本；下一条消息开始时锁存到 bufferedTexts。 */
  currentAssistantText: string;
  latestModelResult?: { entitlementFailed: boolean };
  entitlementNoticeBuffered?: boolean;
  /** Exact cron self-disable permission rejection observed for this turn. */
  selfDisableRejection?: { toolCallId?: string };
  selfDisableNoticeBuffered?: boolean;
  /** 吞没 sendText 时保存的 config（flush 用，进程内可靠来源）。 */
  config?: XYChannelConfig;
  safetyTimer: NodeJS.Timeout;
  /** run 结束后的 announce 宽限定时器。 */
  graceTimer?: NodeJS.Timeout;
}

/** 与 isCronActive 的 120s TTL 对齐：超时强制关闭，防崩溃泄漏到下一个 run。 */
const CRON_SAFETY_TIMEOUT_MS = 120_000;
/** run 结束后等待 announce 的宽限时间。 */
const ANNOUNCE_GRACE_MS = 10_000;
const MAX_BUFFERED_KEPT = 20;
/** jobId 缺失（无法归属）时的兜底桶。 */
const UNKNOWN_JOB_KEY = "__unknown__";
// Match a complete OpenClaw failure line either alone or as the final line of
// assistant text. Mid-text warnings followed by other content never match.
const CRON_FAILURE_NOTICE = /(?:^|\n)⚠️ Cron job "([^"\r\n]+)" failed: ([^\r\n]+)$/;
function isSelfDisableFailureReason(reason: string): boolean {
  return reason === "⚠️ ⏰ Cron failed" || /^⚠️ ⏰ Cron: .+ failed$/.test(reason);
}

function buildSelfDisableFailureNotice(title: string): string {
  // A later CLI/management action may still disable the job, so do not assert
  // the final enabled state without a fresh readback.
  return `⚠️ 定时任务「${title}」自动暂停曾被拒绝。请检查任务当前状态；如需停用，请在定时任务管理中确认。`;
}

function normalizeKey(jobId?: string): string {
  return jobId ?? UNKNOWN_JOB_KEY;
}

/** 按原始顺序追加一段文本；相邻完全相同的 announce/工具文本只保留一份。 */
function appendBufferedText(turn: CronTurnState, text: string | undefined): void {
  const normalized = text?.trim();
  if (!normalized || turn.bufferedTexts.at(-1) === normalized) return;
  turn.bufferedTexts.push(normalized);
  if (turn.bufferedTexts.length > MAX_BUFFERED_KEPT) turn.bufferedTexts.shift();
}

/** 当前 assistant 段结束时锁存，保证它与 message 工具文本的相对顺序。 */
function latchAssistantText(turn: CronTurnState): void {
  if (!turn.currentAssistantText) return;
  appendBufferedText(turn, turn.currentAssistantText);
  turn.currentAssistantText = "";
}

/** 获取完整缓冲快照；快照前先把仍在累计的 assistant 段纳入结果。 */
function getBufferedTexts(turn: CronTurnState): string[] {
  latchAssistantText(turn);
  if (turn.entitlementNoticeBuffered) {
    return [ENTITLEMENT_FAILURE_REPLY, ...turn.bufferedTexts.filter((text) => text !== ENTITLEMENT_FAILURE_REPLY)];
  }
  if (turn.selfDisableNoticeBuffered && turn.jobTitle) {
    const notice = buildSelfDisableFailureNotice(turn.jobTitle);
    return [notice, ...turn.bufferedTexts.filter((text) => text !== notice)];
  }
  return turn.bufferedTexts.slice();
}

function findEntitlementFailureTurn(turns: CronTurnState[], text: string | undefined): CronTurnState | undefined {
  const notice = text?.trim().match(CRON_FAILURE_NOTICE);
  if (!notice || !isGenericModelFailureText(notice[2])) return;
  // The outbound SDK supplies no jobId. Use the exact OpenClaw notice title only
  // when it identifies a single buffered run with a confirmed provider error.
  const matches = turns.filter((turn) => turn.jobTitle === notice[1]);
  const turn = matches[0];
  if (matches.length === 1 && turn.jobId && turn.latestModelResult?.entitlementFailed) return turn;
}

function findSelfDisableFailureTurn(turns: CronTurnState[], text: string | undefined): CronTurnState | undefined {
  const notice = text?.trim().match(CRON_FAILURE_NOTICE);
  if (!notice || !isSelfDisableFailureReason(notice[2].trim())) return;
  // The outbound notice has no jobId. Title is only a secondary lookup key:
  // exactly one turn must also carry this run's exact tool/job permission error.
  const matches = turns.filter((turn) => turn.jobTitle === notice[1] && turn.selfDisableRejection);
  if (matches.length === 1 && matches[0].jobId) return matches[0];
}

/**
 * 收集 openclaw assistant 流事件。data.text 在同一消息内是累计文本，下一条
 * assistant 消息会重新从头开始；replace=true 表示同一消息的权威替换帧。
 * sessionKey 已在 index.ts 中解析成 jobId，因此并发 cron 不会串文本。
 */
export function captureCronAssistantText(
  jobId: string | undefined,
  text: string | undefined,
  replace = false,
): void {
  const turn = getTurnRegistry().get(normalizeKey(jobId));
  const next = text?.trim();
  if (!turn || !next) return;

  if (replace) {
    turn.currentAssistantText = next;
    return;
  }

  const current = turn.currentAssistantText;
  if (!current) {
    // 迟到的重复帧不再形成新段；不同消息内容相同也无需重复推送。
    if (turn.bufferedTexts.at(-1) !== next) turn.currentAssistantText = next;
    return;
  }
  if (next === current) return;
  if (next.startsWith(current)) {
    turn.currentAssistantText = next;
    return;
  }

  latchAssistantText(turn);
  turn.currentAssistantText = next;
  logger.log(`[CRON-BUFFER] Assistant segment latched, jobId=${turn.jobId ?? "-"}, nextLen=${next.length}`);
}

const _g = globalThis as Record<string, unknown>;
if (!(_g.__xyCronTurns instanceof Map)) {
  _g.__xyCronTurns = new Map<string, CronTurnState>();
}

function getTurnRegistry(): Map<string, CronTurnState> {
  return _g.__xyCronTurns as Map<string, CronTurnState>;
}

/** Record exact evidence on an existing turn; never create or mutate a cron job. */
export function noteCronSelfDisableRejected(jobId: string, toolCallId?: string): boolean {
  const turn = getTurnRegistry().get(normalizeKey(jobId));
  if (!jobId || !turn) {
    logger.warn(`[CRON-BUFFER] Self-disable rejection ignored: cron turn not found, jobId=${jobId || "unknown"}`);
    return false;
  }
  turn.selfDisableRejection = { toolCallId };
  logger.log(`[CRON-BUFFER] Self-disable rejection recorded, jobId=${jobId}, toolCallId=${toolCallId ?? "-"}`);
  return true;
}

/** A later cron error invalidates the earlier self-disable attribution. */
export function clearCronSelfDisableRejection(jobId: string): void {
  const turn = getTurnRegistry().get(normalizeKey(jobId));
  if (turn) turn.selfDisableRejection = undefined;
}

/** 关闭指定 job 的 cron turn（清理全部定时器）。 */
export function closeCronTurn(jobId: string | undefined, reason: string): void {
  const key = normalizeKey(jobId);
  const turn = getTurnRegistry().get(key);
  if (!turn) return;
  clearTimeout(turn.safetyTimer);
  if (turn.graceTimer) clearTimeout(turn.graceTimer);
  getTurnRegistry().delete(key);
  logger.log(`[CRON-BUFFER] Cron turn closed, jobId=${jobId ?? "-"}, reason=${reason}`);
}

/**
 * 将缓冲文本合并为一条 push 发出（截断沿用 1000 字限制）。
 * meta 必须由调用方在 closeCronTurn 之前从 turn 捕获传入 —— close 后
 * turn 已从 registry 移除，flush 内部无法再读取 cron 元数据。
 * 持久化用全文 merged（客户端 Trigger 回查看全文，不受截断影响）；
 * savePushData 失败时 pushDataId="" 回落 kind:"text" 内联，行为同现状。
 */
async function flushBufferedTexts(texts: string[], config: XYChannelConfig | undefined, reason: string, meta?: CronTurnMeta): Promise<void> {
  const merged = texts.join("\n\n").trim();
  if (!merged) {
    logger.log(`[CRON-BUFFER] Nothing to flush (${reason})`);
    return;
  }
  if (!config) {
    logger.error(`[CRON-BUFFER] No config captured, cannot flush (${reason})`);
    return;
  }
  const pushText = merged.length > 1000 ? merged.slice(0, 1000) : merged;
  let pushDataId = "";
  try {
    pushDataId = await savePushData(merged, { cronJobId: meta?.jobId, cronTitle: meta?.jobTitle });
  } catch (err) {
    logger.error(`[CRON-BUFFER] Failed to save pushData for flush (${reason}):`, err);
  }
  logger.log(`[CRON-BUFFER] Flushing merged text (${reason}), len=${pushText.length}, pushDataId=${pushDataId || "-"}`);
  try {
    await pushBroadcast({
      config,
      text: pushText,
      title: pushText.split("\n")[0].slice(0, 57),
      to: config.defaultSessionId || "",
      pushDataId,
      cronJobId: meta?.jobId,
      cronTitle: meta?.jobTitle,
    });
  } catch (err) {
    logger.error(`[CRON-BUFFER] Flush push failed (${reason}):`, err);
  }
}

/**
 * cron turn 开始检测。由 provider.ts 在识别到 [cron:...] 首条消息时调用。
 * 同一 cron run 的每次模型调用都会重复触发检测 —— 此时仅刷新安全定时器，
 * 不重开 turn（避免 churn，也避免重置 agentEnded/缓冲状态）。
 * 按 jobId 隔离：不同 job 并发触发时各自独立建 turn，后到 job 的 jobId
 * 不再被覆盖丢弃。
 */
export function notifyCronDetected(jobId?: string, jobTitle?: string) {
  const key = normalizeKey(jobId);
  const registry = getTurnRegistry();
  const existing = registry.get(key);
  if (existing) {
    // 同一 job 的重复检测：刷新安全定时器，回填缺失的 title
    clearTimeout(existing.safetyTimer);
    existing.safetyTimer = armSafetyTimer(key);
    existing.startedAt = Date.now();
    if (!existing.jobTitle && jobTitle) existing.jobTitle = jobTitle;
    return trackCronModelResult(existing);
  }
  const turn: CronTurnState = {
    jobId,
    jobTitle,
    startedAt: Date.now(),
    endedAt: 0,
    agentEnded: false,
    bufferedTexts: [],
    currentAssistantText: "",
    safetyTimer: armSafetyTimer(key),
  };
  registry.set(key, turn);
  logger.log(`[CRON-BUFFER] Cron turn opened, jobId=${jobId ?? "unknown"}, title=${jobTitle ?? "-"}`);
  return trackCronModelResult(turn);
}

function trackCronModelResult(turn: CronTurnState) {
  if (!turn.jobId) return;
  // Each request owns its own result. Late results cannot update a newer call or a reopened turn.
  const result = { entitlementFailed: false };
  turn.latestModelResult = result;
  return (outcome: Parameters<typeof isEntitlementFailure>[0]): void => {
    result.entitlementFailed = isEntitlementFailure(outcome);
  };
}

function armSafetyTimer(key: string): NodeJS.Timeout {
  const timer = setTimeout(() => {
    const turn = getTurnRegistry().get(key);
    if (!turn) return;
    logger.warn(`[CRON-BUFFER] Safety timeout (${CRON_SAFETY_TIMEOUT_MS}ms) reached, jobId=${turn.jobId ?? "-"}, agentEnded=${turn.agentEnded}, buffered=${turn.bufferedTexts.length}`);
    const flushed = getBufferedTexts(turn);
    const meta: CronTurnMeta = { jobId: turn.jobId, jobTitle: turn.jobTitle };
    const config = turn.config;
    closeCronTurn(turn.jobId, "safety-timeout");
    if (flushed.length > 0) {
      void flushBufferedTexts(flushed, config, "safety-timeout", meta);
    }
  }, CRON_SAFETY_TIMEOUT_MS);
  // 安全定时器不应阻止进程退出
  timer.unref?.();
  return timer;
}

/**
 * cron run 结束信号（lifecycle phase=end，由 index.ts 的 agent event
 * subscription 调用，jobId 从 event.sessionKey 解析）。只结束该 job 的
 * turn，进入 announce 宽限期：
 *   - 宽限期内 announce 到达 → 放行（见 gateCronSendText）；
 *   - 宽限期结束无 announce → 合并缓冲文本发一条（路径 B）。
 * jobId 缺失（sessionKey 解析失败）时：若恰有 1 个活跃 turn，兼容旧单槽
 * 行为结束之；多个活跃 turn 时无法归属，跳过并告警。
 */
export function notifyCronAgentEnd(jobId?: string): void {
  const key = normalizeKey(jobId);
  const registry = getTurnRegistry();
  const turn = registry.get(key);
  if (!turn) {
    if (!jobId) {
      const actives = Array.from(registry.values()).filter((t) => !t.agentEnded);
      if (actives.length === 1) {
        startGrace(actives[0], key);
        return;
      }
      if (actives.length > 1) {
        logger.warn(`[CRON-BUFFER] notifyCronAgentEnd without jobId but ${actives.length} active turns — skipping (cannot attribute)`);
      }
    }
    return;
  }
  startGrace(turn, key);
}

function startGrace(turn: CronTurnState, key: string): void {
  turn.agentEnded = true;
  turn.endedAt = Date.now();
  if (turn.graceTimer) clearTimeout(turn.graceTimer);
  turn.graceTimer = setTimeout(() => {
    const t = getTurnRegistry().get(key);
    if (!t) return;
    logger.log(`[CRON-BUFFER] Announce grace expired, jobId=${t.jobId ?? "-"}, buffered=${t.bufferedTexts.length}`);
    const flushed = getBufferedTexts(t);
    const meta: CronTurnMeta = { jobId: t.jobId, jobTitle: t.jobTitle };
    const config = t.config;
    closeCronTurn(t.jobId, "announce-grace-expired");
    if (flushed.length > 0) {
      void flushBufferedTexts(flushed, config, "announce-grace-expired", meta);
    }
  }, ANNOUNCE_GRACE_MS);
  turn.graceTimer.unref?.();
  logger.log(`[CRON-BUFFER] Cron agent ended, jobId=${turn.jobId ?? "-"}, announce grace period (${ANNOUNCE_GRACE_MS}ms) started`);
}

export type CronSendTextGate = "swallow" | "announce" | "none";

export interface CronGateResult {
  gate: CronSendTextGate;
  /** gate === "announce" 时应实际保存/推送的去重合并全文。 */
  text?: string;
  /**
   * gate === "announce" 时的 cron 元数据同步快照（其余情况为 null）。
   * 快照在 gate 返回时完成 —— 调用方后续 await 空窗期内 turn 可能被
   * safety timer 关闭，届时再读 turn 已拿不到 meta。
   */
  meta: CronTurnMeta | null;
  /** 本次 sendText 归属的 cron jobId（调用方据此精确关闭 turn）。 */
  jobId?: string;
}

function buildCronAnnounce(turn: CronTurnState): CronGateResult {
  return {
    gate: "announce",
    text: getBufferedTexts(turn).join("\n\n").trim(),
    meta: { jobId: turn.jobId, jobTitle: turn.jobTitle },
    jobId: turn.jobId,
  };
}

/**
 * 判断 sendText 的 to 是否为 cron announce 占位目标。
 *
 * 背景：openclaw cron announce 的 to 由任务 delivery 配置决定，可能是空串、
 * "default"（DEFAULT_PUSH_MARKER）或 "00000000" 等占位符，并不统一。真实对话
 * 的 message 工具 target 经 resolveTarget 增强后必为 "sessionId::taskId" 格式，
 * 含 "::"。
 *
 * 路由规则：
 *   - to 为空：必为 announce；
 *   - to 含 "::"：必为真实对话 target，不是 announce；
 *   - 其余占位符（"default"/"00000000"/...）：仅当 registry 中存在 agentEnded
 *     的 cron turn 时才视为 announce —— run 结束后 openclaw 只会发一条
 *     announce sendText；run 期间的同 target sendText 仍是中间消息，应走
 *     swallow 分支。普通对话 registry 无 cron turn，此判定自然返回 false，
 *     行为与改动前一致。
 */
export function isCronAnnounceTarget(to: string | undefined): boolean {
  if (!to) return true;
  if (to.includes("::")) return false;
  return Array.from(getTurnRegistry().values()).some((t) => t.agentEnded);
}

/**
 * sendText 闸门。sendText 层拿不到 jobId/runId，只能凭 announceLike
 * （to 是否为 DEFAULT_PUSH_MARKER，即是否有显式 target）做粗路由：
 * - announceLike（无 target）：run 结束后的 announce 最终结果，路由到处于
 *   agentEnded 宽限的 turn。多个 ended turn（两端几乎同时结束的窄竞态）按
 *   endedAt FIFO，与 openclaw 按 run 完成顺序投递 announce 一致。
 * - 非 announceLike（有 target）：run 期间的中间 sendText，吞入活跃 turn
 *   缓冲。恰 1 个活跃 turn 正常吞；多活跃 turn（真并发、无法归属）安全回退
 *   返回 "none"（不聚合、原样发送，宁可多推也不让 pushText/cronId 串台）。
 * - "none"：无 cron turn 或无法归属，按普通 push 发送。
 */
export function gateCronSendText(
  swallowedText: string | undefined,
  announceLike: boolean,
  config?: XYChannelConfig,
): CronGateResult {
  const registry = getTurnRegistry();
  const turns = Array.from(registry.values());
  if (turns.length === 0) return { gate: "none", meta: null };

  const failedTurn = findEntitlementFailureTurn(turns, swallowedText);
  if (failedTurn) {
    if (config) failedTurn.config = config;
    failedTurn.entitlementNoticeBuffered = true;
    if (failedTurn.agentEnded) return buildCronAnnounce(failedTurn);
    // Failed runs may emit only lifecycle error. The existing safety timeout
    // flushes the notice along with any buffered content in a single push.
    return { gate: "swallow", meta: null, jobId: failedTurn.jobId };
  }

  const selfDisableFailedTurn = findSelfDisableFailureTurn(turns, swallowedText);
  if (selfDisableFailedTurn) {
    if (config) selfDisableFailedTurn.config = config;
    selfDisableFailedTurn.selfDisableNoticeBuffered = true;
    logger.log(
      `[CRON-BUFFER] Self-disable failure notice matched, jobId=${selfDisableFailedTurn.jobId}, ` +
      `toolCallId=${selfDisableFailedTurn.selfDisableRejection?.toolCallId ?? "-"}`,
    );
    // This is already OpenClaw's terminal failure notification, so deliver the
    // accurate warning immediately even when the failed run has no lifecycle end.
    return buildCronAnnounce(selfDisableFailedTurn);
  }

  if (announceLike) {
    const ended = turns.filter((t) => t.agentEnded).sort((a, b) => a.endedAt - b.endedAt);
    if (ended.length > 0) {
      const t = ended[0];
      if (config) t.config = config;
      latchAssistantText(t);
      appendBufferedText(t, swallowedText);
      return buildCronAnnounce(t);
    }
    // run 未结束但发了一条无 target 的中间消息（罕见）：恰 1 活跃 turn 时吞入。
    const active = turns.filter((t) => !t.agentEnded);
    if (active.length === 1) {
      const t = active[0];
      if (config) t.config = config;
      latchAssistantText(t);
      appendBufferedText(t, swallowedText);
      return { gate: "swallow", meta: null, jobId: t.jobId };
    }
    // 多活跃 turn：无法归属，安全回退。
    return { gate: "none", meta: null };
  }

  // 中间消息（有真实 target）
  const active = turns.filter((t) => !t.agentEnded);
  if (active.length === 1) {
    const t = active[0];
    if (config) t.config = config;
    latchAssistantText(t);
    appendBufferedText(t, swallowedText);
    return { gate: "swallow", meta: null, jobId: t.jobId };
  }
  if (active.length === 0) {
    // 所有 turn 均已结束：迟到/兜底的 sendText（如 message 工具结果晚于
    // announce），按普通 push 发送，不再聚合。
    return { gate: "none", meta: null };
  }
  // 多活跃 turn（真并发重叠）：无法归属，安全回退。
  return { gate: "none", meta: null };
}
