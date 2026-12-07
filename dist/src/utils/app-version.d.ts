/** 逐段数值比较：appVer 低于阈值返回 true；等于或高于返回 false。 */
export declare function isBelowLegacyAppVersion(appVer: string): boolean;
/** 消息入口标记本 taskId 的下发链路：仅高版本 phone/pad 走新链路。 */
export declare function markAppVersion(taskId: string, appVer: string | null | undefined, deviceType?: string): void;
/** 查询指定 taskId 是否走老下发链路（默认 false）。 */
export declare function isLegacyAppVersion(taskId: string): boolean;
/** 释放指定 taskId 的版本标记（turn 结束 / 会话销毁时调用）。幂等。 */
export declare function releaseAppVersion(taskId: string): void;
