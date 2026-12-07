/** 接 api.agent.events 的 lifecycle 订阅。 */
export declare function handleSessionLockGuardEvent(event: unknown): void;
/** 接 gateway_start：重启后重新计算启动宽限期。 */
export declare function markSessionLockGuardStarted(): void;
/**
 * 算出"除受害会话外仍在运行的会话"。
 *
 * sessionKey → A2A sessionId 的映射可能缺失（绑定已清理、pinned 会话等）。
 * 此时若不过滤，受害会话自己会被算作"其他会话"，重启被无限延期、
 * 功能完全失效。因此映射缺失时退化为把最近活跃的 binding
 * 当作受害会话——锁超时错误刚发生，对应当前正在处理的那个任务。
 */
export declare function computeOtherActiveSessions(bindings: Array<{
    sessionId: string;
    updatedAt: number;
}>, victimSessionId: string | undefined): string[];
interface PluginApiLike {
    agent?: {
        events?: {
            registerAgentEventSubscription?: (subscription: {
                id: string;
                description: string;
                streams: string[];
                handle: (event: unknown) => void;
            }) => void;
        };
    };
    on?: (hook: string, handler: (event: unknown, ctx: unknown) => unknown) => void;
}
/**
 * 在插件完整注册模式下挂接。cli-metadata / tool-discovery 等只读模式不走到这里，
 * 因此不会在元数据收集阶段就创建状态文件或拉起检测逻辑。
 */
export declare function registerSessionLockGuard(api: PluginApiLike): void;
export {};
