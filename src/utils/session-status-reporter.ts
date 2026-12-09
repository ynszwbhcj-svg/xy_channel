// 会话状态上报（fulfillment/v1/claw/sandbox/task/manage）。
//
// 在会话的 start / error / timeout / final / cancel 五个状态点，异步 POST：
//   header：content-type、x-hag-trace-id、x-uid、x-api-key、
//           x-request-from=openclaw、X-businessid=voiceassistant、
//           x-session-id、x-interaction-id
//   body：{ sessionId, sessionStatus, sessionType, sandboxId }
//
// 取值约定：
//   - QUERY：x-hag-trace-id = taskId；x-interaction-id = taskId 按 "&" 拆出的
//     第二段（provider.ts 现存唯一权威约定，无 "&" 时给空串）；body.sessionId
//     与 x-session-id 均为 A2A 会话 sessionId。
//   - SCHEDULED（cron）：四者统一用 cron-buffer 生成的 runSessionId（含 jobId）。
//   - sandboxId = process.env.HOSTNAME。
//
// 去重（进程内）：
//   - start 按 `sessionType|sessionId|turnId|start` 防重 —— steer 双 registerTask、
//     重派发不会虚报第二次 start。
//   - error/timeout/final 共用一个 terminal 桶（先到者赢）——根治 final↔error
//     竞态、onIdle 失败分支与 catch 兜底的双覆盖；terminal 入桶时删除对应
//     start key（同 turn 不再出现新的 start）。
//   - Set 超 10_000 条时按插入序驱逐一半，防长跑膨胀。
//
// env 缺失（SERVICE_URL/PERSONAL-UID/PERSONAL-API-KEY 任一）跳过不抛错、不记
// 去重表，env 修复后下个触发点可正常上报；env 每次现读不缓存。

import { randomUUID } from "crypto";
import { logger } from "./logger.js";
import { readReportEnvConfig, postJson, REPORT_ENV_FILE_PATH } from "./report-env.js";
import { parseSessionWriteLockTimeout } from "../session-lock-guard/lock-error.js";

/** 上报接口路径（端口后的固定部分）；完整地址 = 环境变量 SERVICE_URL + 本路径。 */
const REPORT_API_PATH = "/fulfillment/v1/claw/sandbox/task/manage";
const REQUEST_TIMEOUT_MS = 10_000;
const REQUEST_FROM = "openclaw";
const BUSINESS_ID = "voiceassistant";
const LOG_TAG = "[SESSION-REPORT]";
const MAX_DEDUP_KEYS = 10_000;

export type SessionStatus = "start" | "error" | "timeout" | "final" | "cancel";
export type SessionType = "QUERY" | "SCHEDULED";

export interface SessionStatusReport {
  sessionType: SessionType;
  /** QUERY=A2A 会话 sessionId；SCHEDULED=runSessionId。 */
  sessionId: string;
  /** QUERY=taskId；SCHEDULED=runSessionId；缺省回退 sessionId。 */
  turnId?: string;
  status: SessionStatus;
  /** 缺省：turnId → sessionId → randomUUID。 */
  traceId?: string;
  /** QUERY 缺省：taskId.split("&")[1] ?? ""；SCHEDULED 缺省：runSessionId。 */
  interactionId?: string;
}

/** 进程内去重表（start 与各 turn 的 terminal 桶）。 */
const reportedKeys = new Set<string>();

function dedupKeyOf(r: SessionStatusReport, kind: "start" | "terminal"): string {
  const turnId = r.turnId ?? r.sessionId;
  return `${r.sessionType}|${r.sessionId}|${turnId}|${kind}`;
}

function markReported(r: SessionStatusReport, kind: "start" | "terminal"): boolean {
  if (reportedKeys.size >= MAX_DEDUP_KEYS) {
    // 超上限按插入序驱逐一半（Set 迭代序即插入序）
    let drop = MAX_DEDUP_KEYS / 2;
    for (const key of reportedKeys) {
      reportedKeys.delete(key);
      if (--drop <= 0) break;
    }
  }
  const key = dedupKeyOf(r, kind);
  if (reportedKeys.has(key)) return false;
  reportedKeys.add(key);
  return true;
}

/** start 是否已上报（catch 兜底 guard：未报过 start 的 turn 不报 error）。 */
export function wasSessionStartReported(
  sessionType: SessionType,
  sessionId: string,
  turnId?: string,
): boolean {
  return reportedKeys.has(`${sessionType}|${sessionId}|${turnId ?? sessionId}|start`);
}

/** QUERY 路 id 派生：trace-id/interaction-id 从 taskId 拆解（provider.ts 同款约定）。 */
export function deriveQueryIds(sessionId: string, taskId?: string): {
  traceId: string;
  interactionId: string;
} {
  const base = taskId || sessionId || randomUUID();
  return {
    traceId: base,
    interactionId: taskId ? (taskId.split("&")[1] ?? "") : "",
  };
}

/** 文本判定超时类错误：锁超时本质是 timeout；传输/网关超时按特征串匹配。 */
export function isTimeoutLikeError(input: unknown): boolean {
  if (input == null) return false;
  if (parseSessionWriteLockTimeout(input)) return true;
  const text = input instanceof Error ? `${input.name}: ${input.message}` : String(input);
  return /timed?\s*out|ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_\w*TIMEOUT|timeout after/i.test(text);
}

/** 上报 start（按 start key 去重）。 */
export function reportSessionStart(r: Omit<SessionStatusReport, "status">): void {
  reportSessionStatus({ ...r, status: "start" });
}

/** 上报终态（error/timeout/final 共用 terminal 桶，先到者赢）。 */
export function reportSessionTerminal(r: Omit<SessionStatusReport, "status"> & { status: Exclude<SessionStatus, "start"> }): void {
  reportSessionStatus(r);
}

/**
 * 上报一个会话状态点。异步 fire-and-forget，失败仅记日志，绝不抛错。
 */
export function reportSessionStatus(r: SessionStatusReport): void {
  try {
    const envCfg = readReportEnvConfig();
    if (!envCfg) {
      logger.warn(
        `${LOG_TAG} skip ${r.status}: SERVICE_URL/PERSONAL-UID/PERSONAL-API-KEY not fully set in ${REPORT_ENV_FILE_PATH}`,
      );
      return;
    }

    const kind = r.status === "start" ? "start" : "terminal";
    if (!markReported(r, kind)) return;
    if (kind === "terminal") reportedKeys.delete(dedupKeyOf(r, "start"));

    const turnId = r.turnId ?? r.sessionId;
    const traceId = r.traceId ?? turnId ?? randomUUID();
    const interactionId = r.interactionId ??
      (r.sessionType === "QUERY" && r.turnId ? (r.turnId.split("&")[1] ?? "") : turnId);

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-hag-trace-id": traceId,
      "x-uid": envCfg.uid,
      "x-api-key": envCfg.apiKey,
      "x-request-from": REQUEST_FROM,
      "X-businessid": BUSINESS_ID,
      "x-session-id": r.sessionId,
      "x-interaction-id": interactionId,
    };
    const body = JSON.stringify({
      sessionId: r.sessionId,
      sessionStatus: r.status,
      sessionType: r.sessionType,
      sandboxId: process.env.HOSTNAME ?? "",
    });
    headers["content-length"] = String(Buffer.byteLength(body));

    const url = `${envCfg.sourceUrl}${REPORT_API_PATH}`;
    logger.log(
      `${LOG_TAG}[DEBUG] POST ${url} sessionType=${r.sessionType} status=${r.status} ` +
      `sessionId=${r.sessionId} turnId=${turnId}\nheaders=${JSON.stringify(headers)}\nbody=${body}`,
    );

    postJson(url, headers, body, REQUEST_TIMEOUT_MS)
      .then((res) => {
        logger.log(`${LOG_TAG}[DEBUG] ${r.status} sessionId=${r.sessionId} -> HTTP ${res.status}: ${res.body}`);
      })
      .catch((err) => {
        logger.error(`${LOG_TAG} ${r.status} sessionId=${r.sessionId} request failed: ${describeError(err)}`);
      });
  } catch (err) {
    logger.error(`${LOG_TAG} ${r.status} sessionId=${r.sessionId} unexpected failure: ${describeError(err)}`);
  }
}

/** 错误对象可读化（含 stack / cause 链）。 */
function describeError(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    return `${err.name}: ${err.message}${err.stack ? `\n${err.stack}` : ""}` +
      (cause ? `\ncaused by: ${String(cause)}` : "");
  }
  return String(err);
}
