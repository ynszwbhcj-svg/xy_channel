import { GatewayLockGuard, type AgentEventLike, type GuardDeps, type GuardOptions } from "./guard.js";
export * from "./lock-error.js";
export * from "./policy.js";
export * from "./supervisor.js";
export * from "./guard.js";
export interface RegisterParams {
    /** openclaw plugin-sdk/agent-harness-runtime 的 onAgentEvent。 */
    onAgentEvent: (listener: (evt: AgentEventLike) => void) => () => void;
    /** 接 api.on("gateway_start", ...)。 */
    registerGatewayStartHook: (callback: () => void) => void;
    deps: GuardDeps;
    options?: GuardOptions;
}
export declare function registerGatewayLockGuard(params: RegisterParams): {
    guard: GatewayLockGuard;
    dispose: () => void;
};
