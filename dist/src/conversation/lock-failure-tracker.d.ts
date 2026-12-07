/**
 * 记录 lifecycle 中的锁错误。非 lifecycle error、无活跃 A2A 绑定、非锁错误均忽略。
 * 返回 true 表示当前 A2A 会话已登记一条待消费锁错误。
 */
export declare function noteLockFailureLifecycleEvent(event: unknown): boolean;
/** 当前 turn 收尾时消费一次；重复 onIdle 不得重复命中同一事件。 */
export declare function consumePendingLockFailure(sessionKey?: string): boolean;
/** 新 turn 或已结束 turn 清理旧事件，防止错误跨 turn 漂移。 */
export declare function clearPendingLockFailure(sessionKey?: string): void;
