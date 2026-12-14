import type { XYChannelConfig } from "../types.js";
export type WorkActivityTaskType = "work_generate_ppt" | "work_deep_research" | "work_generate_video" | "work_scheduled_tasks" | "work_upload_to_cloud" | "work_generate_picture" | "work_generate_html" | "work_generate_music";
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
