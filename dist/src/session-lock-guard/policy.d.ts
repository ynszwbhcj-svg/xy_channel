export interface GuardPolicyConfig {
    enabled: boolean;
    /** gateway 启动后的判定静默期。 */
    startupGraceMs: number;
    /** 任意两次重启之间的最小间隔。 */
    cooldownMs: number;
    /** 同一把锁允许再次触发重启的间隔。 */
    perLockCooldownMs: number;
    /** 滚动窗口内允许的最大重启次数。 */
    maxRestartsPerWindow: number;
    restartWindowMs: number;
    /**
     * 等待其他会话自然结束超过此时长后，延期日志升级为 ERROR。
     * 等待本身不会放弃重启：受害会话已经不可用，继续等不会让它更糟，
     * 而其他会话一结束就能自动获救；若到期放弃，它就再无恢复机会。
     */
    deferAlertAfterMs: number;
    /**
     * 同一把锁需要观察到几次超时才认定为泄漏。
     * 单次超时可能只是正常的锁争用（旧 turn 尚未清理完），那种情况锁随后会释放、
     * 下一轮本可成功；若单次就重启，等于把可自愈的抖动放大成故障。
     * 每次超时本身要等待 60s，两次观察天然拉开了确认窗口。
     */
    requiredObservations: number;
}
export declare const DEFAULT_POLICY: GuardPolicyConfig;
export type Decision = {
    action: "restart";
} | {
    action: "defer";
    reason: string;
    activeSessions: string[];
    /** 本轮延期已持续的时长。 */
    waitingMs: number;
    /** 已等待超过 deferAlertAfterMs，需要升级日志换取人工介入。 */
    overdue: boolean;
} | {
    action: "skip";
    reason: SkipReason;
};
export type SkipReason = "disabled" | "startup-grace" | "unconfirmed" | "already-restarted" | "cooldown" | "same-lock" | "rate-limited";
export interface DecisionInput {
    now: number;
    startedAt: number;
    lockKey: string;
    /** 该锁在本进程内被观察到超时的次数（含本次）。 */
    observations: number;
    /** 除当前受害会话外仍在运行的会话 id。 */
    otherActiveSessions: string[];
}
export declare class RestartPolicy {
    private config;
    private lastRestartAt;
    private readonly restartHistory;
    private readonly lockRestartedAt;
    private firstDeferAt;
    /**
     * 已经为其重启过的锁，跨进程持久。
     * 去重状态若只放内存，进程重启后即丢失：一旦重启没有真正清掉锁，新进程会把同一把锁
     * 当成新故障再次重启，形成无限重启循环。该集合由接入方落盘并在启动时回灌。
     */
    private readonly handledLocks;
    constructor(config?: GuardPolicyConfig, handledLocks?: Iterable<string>);
    /** 需要持久化的已重启锁清单。 */
    get handledLockKeys(): string[];
    decide(input: DecisionInput): Decision;
    /** 仅在重启动作真正发出后调用。 */
    recordRestart(now: number, lockKey: string): void;
    /** 重启动作失败时回滚，否则冷却会把一次"以为重启了"的失败掩盖成十几分钟无人处理。 */
    undoRestart(lockKey: string): void;
    /** 新 gateway 实例启动时重置延期状态。 */
    markStarted(): void;
    private prune;
}
