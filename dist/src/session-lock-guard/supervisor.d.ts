import { spawn } from "node:child_process";
export interface SupervisorConfig {
    supervisorctlBin: string;
    configPath: string;
    program: string;
    logPath: string;
}
export declare const DEFAULT_SUPERVISOR: SupervisorConfig;
export interface RestartHandle {
    pid: number | undefined;
    command: string;
    /**
     * spawn 失败原因（例如容器里没有 supervisorctl），成功则为 null。
     * spawn 成功只代表进程拉起来了，不代表重启生效；非零退出同样算失败。
     */
    failed: Promise<string | null>;
}
export type SpawnFn = typeof spawn;
/**
 * 重启必须由 gateway 进程之外的进程完成，因此交给 supervisord。
 * detached:true 是必须的：配置里 killasgroup=true，supervisord 停止 gateway 时会
 * 杀掉整个进程组，若 supervisorctl 与 gateway 同组会被一起杀掉，重启随即中断。
 *
 * 必须显式监听 error：ChildProcess 的 error 事件无人监听时会作为未捕获异常抛出，
 * 会把 gateway 主进程打崩——检测模块自身的故障就变成了新故障。
 */
export declare function launchGatewayRestart(config?: SupervisorConfig, spawnFn?: SpawnFn): RestartHandle;
