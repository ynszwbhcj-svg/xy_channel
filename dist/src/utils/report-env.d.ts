/** 环境文件（与 invoke 同一约定）：~/.openclaw/.xiaoyienv，KEY=VALUE 行、# 注释。 */
export declare const REPORT_ENV_FILE_PATH: string;
/**
 * 从 .xiaoyienv 读上报所需环境配置：
 *   SERVICE_URL       → 接口地址前缀（剥离尾部斜杠）
 *   PERSONAL-UID      → x-uid
 *   PERSONAL-API-KEY  → x-api-key
 * 任一键缺失/读失败返回 null（调用方跳过上报，不抛错）。每次现读不缓存。
 */
export declare function readReportEnvConfig(): {
    sourceUrl: string;
    uid: string;
    apiKey: string;
} | null;
/**
 * 读取 .xiaoyienv 中任意键的值（KEY=VALUE 行、# 注释、键名两端空白容忍）。
 * 文件缺失/键缺失/读失败返回 null，绝不抛错。每次现读不缓存。
 * 供 A2A-OUT 日志开关等"读不到即关闭"型的运行时开关使用。
 */
export declare function readEnvValue(key: string, filePath?: string): string | null;
export interface PostJsonResult {
    status: number;
    body: string;
}
/** POST JSON，收集响应全文，resolve { status, body }；网络/超时错误 reject。 */
export declare function postJson(url: string, headers: Record<string, string>, body: string, timeoutMs?: number): Promise<PostJsonResult>;
