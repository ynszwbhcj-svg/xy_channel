import { type GuardPolicyConfig } from "./policy.js";
import { type RestartHandle, type SupervisorConfig } from "./supervisor.js";
export interface AgentEventLike {
    runId?: string;
    stream?: string;
    sessionKey?: string;
    sessionId?: string;
    ts?: number;
    data?: Record<string, unknown>;
}
export interface GuardLogger {
    log(message: string): void;
    error(message: string): void;
}
export interface GuardDeps {
    /**
     * openclaw 的 sessionKey 与 A2A sessionId 不是同一命名空间，受害者绑定关系的
     * 排除必须由调用方完成，否则当前会话会被算作“其他活跃会话”而永远延期。
     */
    listOtherActiveSessions: (victim: {
        sessionKey?: string;
        sessionId?: string;
    }) => string[];
    logger: GuardLogger;
    now?: () => number;
    restart?: () => RestartHandle;
}
export interface GuardOptions {
    policy?: Partial<GuardPolicyConfig>;
    supervisor?: SupervisorConfig;
    /** 重启动作失败时的兜底（例如由接入方决定 process.exit）。 */
    onRestartFailed?: (reason: string) => void;
    /**
     * 已重启锁清单的落盘路径。去重状态必须跨进程保存，否则进程重启后内存清空，
     * 同一把未被清掉的锁会被当成新故障再次重启，形成无限重启循环。
     */
    statePath?: string;
}
export declare class GatewayLockGuard {
    private readonly deps;
    private readonly policy;
    private readonly supervisor;
    private readonly onRestartFailed?;
    private readonly now;
    private readonly suspects;
    private readonly statePath?;
    private startedAt;
    private inFlight;
    constructor(deps: GuardDeps, options?: GuardOptions);
    /** 接 openclaw 的 gateway_start 钩子，重启后重新计算宽限期。 */
    markGatewayStarted(): void;
    handleAgentEvent(evt: AgentEventLike): Promise<void>;
    private persistHandledLocks;
}
