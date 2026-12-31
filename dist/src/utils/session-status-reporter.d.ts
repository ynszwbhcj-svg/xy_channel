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
/** start 是否已上报（catch 兜底 guard：未报过 start 的 turn 不报 error）。 */
export declare function wasSessionStartReported(sessionType: SessionType, sessionId: string, turnId?: string): boolean;
/** QUERY 路 id 派生：trace-id/interaction-id 从 taskId 拆解（provider.ts 同款约定）。 */
export declare function deriveQueryIds(sessionId: string, taskId?: string): {
    traceId: string;
    interactionId: string;
};
/** 文本判定超时类错误：锁超时本质是 timeout；传输/网关超时按特征串匹配。 */
export declare function isTimeoutLikeError(input: unknown): boolean;
/** 上报 start（按 start key 去重）。 */
export declare function reportSessionStart(r: Omit<SessionStatusReport, "status">): void;
/** 上报终态（error/timeout/final 共用 terminal 桶，先到者赢）。 */
export declare function reportSessionTerminal(r: Omit<SessionStatusReport, "status"> & {
    status: Exclude<SessionStatus, "start">;
}): void;
/**
 * 上报一个会话状态点。异步 fire-and-forget，失败仅记日志，绝不抛错。
 */
export declare function reportSessionStatus(r: SessionStatusReport): void;
