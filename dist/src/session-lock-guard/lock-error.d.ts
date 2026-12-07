/**
 * openclaw 的 lifecycle error 事件里 `data.error` 是 err.message，
 * 不一定带 `SessionWriteLockTimeoutError` 这个 name 前缀，所以不能只匹配类名。
 * 稳定子串来自 session-write-lock-error.ts 的 message 模板：
 *   `session file locked (timeout ${timeoutMs}ms): ${owner} ${lockPath}`
 */
export declare const SESSION_WRITE_LOCK_TIMEOUT_CODE = "OPENCLAW_SESSION_WRITE_LOCK_TIMEOUT";
export interface SessionLockTimeoutInfo {
    lockPath: string;
    owner: string;
    pid: number | null;
    timeoutMs: number | null;
    /** 报错时锁已持有的毫秒数。现网文本形如 `pid=885 alive=true ageMs=60211`。 */
    ageMs: number | null;
    raw: string;
}
export declare function parseSessionWriteLockTimeout(input: unknown): SessionLockTimeoutInfo | null;
/**
 * 同一把泄漏锁的稳定身份。
 *
 * 不能直接用 owner 文本：现网上报形如 `pid=885 alive=true ageMs=60211`，ageMs 每轮递增，
 * 直接拼接会让同一把锁每次超时都生成不同的键——二次确认永远不触发、熔断永远不匹配。
 * 实测 a1ee0398 事故的 5 次超时（已确认为同一把锁）在旧算法下产生了 5 个不同的键。
 *
 * 正确身份是「报错时刻 − ageMs」反推出的锁创建时刻，与人工分析的口径一致；
 * 进程重启后 pid 与创建时刻都会变化，键自然失效，不会误伤新锁。
 */
export declare function lockDedupKey(info: SessionLockTimeoutInfo, observedAtMs: number): string;
/** 供日志与排查使用：反推出的锁创建时刻（未量化）。 */
export declare function estimateLockCreatedAt(info: SessionLockTimeoutInfo, observedAtMs: number): number | null;
