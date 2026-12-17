import type { XYChannelConfig } from "../types.js";
/** 环境文件（与 invoke 同一约定）：~/.openclaw/.xiaoyienv，KEY=VALUE 行、# 注释。 */
export declare const ENV_FILE_PATH: string;
/**
 * 从 .xiaoyienv 读上报所需环境配置（invoke 同款解析、同款键名）：
 *   SERVICE_URL       → 接口地址前缀
 *   PERSONAL-UID      → x-uid
 *   PERSONAL-API-KEY  → x-api-key
 * 任一键缺失/读失败返回 null（调用方跳过上报，不抛错）。地址前缀剥离尾部斜杠。
 */
export declare function readEnvConfig(): {
    sourceUrl: string;
    uid: string;
    apiKey: string;
} | null;
export type WorkActivityTaskType = "work_generate_ppt" | "work_deep_research" | "work_generate_video" | "work_scheduled_tasks" | "work_upload_to_cloud" | "work_generate_picture" | "work_generate_html" | "work_generate_music";
export interface PostJsonResult {
    status: number;
    body: string;
}
/** POST JSON，收集响应全文，resolve { status, body }；网络/超时错误 reject。 */
export declare function postJson(url: string, headers: Record<string, string>, body: string): Promise<PostJsonResult>;
export interface WorkActivityReportContext {
    /** 当前会话 A2A sessionId（进 x-session-id，兼作 taskId 缺失时的去重降级键）；
     *  缺失按空串处理。 */
    sessionId?: string;
    /** 上行 A2A taskId：去重主键（一轮对话一个轮次），兼填 x-hag-trace-id；
     *  缺失时去重降级 sessionId → 空串，trace-id 降级 sessionId → uuid。 */
    taskId?: string;
    /** 已废弃：凭证改由 .xiaoyienv（PERSONAL-UID/PERSONAL-API-KEY）读取，
     *  本字段不再使用，仅为兼容调用方签名保留。 */
    config?: XYChannelConfig | null;
    /** 去重键后缀：cron 场景传 jobId（每次创建各报一次）；不传则同轮次同场景只报一次。 */
    dedupKey?: string;
}
/** 上报一次工作场景。同步校验+去重，请求异步发出；永不抛错。 */
export declare function reportWorkActivity(taskType: WorkActivityTaskType, ctx?: WorkActivityReportContext): void;
/** 技能调用上报：不在观注表内的技能 no-op。 */
export declare function reportSkillInvocation(skillName: string, ctx?: WorkActivityReportContext): void;
