/**
 * 计算正文增量：fullText 相对已下发内容的新增部分。
 * fullText 延伸已下发内容时增量为延伸段；不再延伸（跨模型轮重置 /
 * canonical 权威改写）时判定新一轮，已下发基线复位，整段作为增量叠加。
 * 下发的增量同时累加进 bodyAccumulated（端侧展示内容，供终帧对齐）。
 */
export declare function computeBodyDelta(sessionId: string, fullText: string): string;
/**
 * 计算终帧正文增量（合并终帧专用）：canonical 对齐端侧已展示内容。
 * SDK 按 content 块给正文快照时（text/thinking/text 交错，后块从 0 重新
 * 累计），流式增量序列拼接 = canonical，但 bodySent 只记最后一块——普通
 * computeBodyDelta 判定不延伸会把 canonical 整段二次下发（端侧 append
 * 叠加显示重复）。本函数按四档对齐：
 *   1. canonical 延伸上一块快照（patched-tail 缺尾补齐）→ 只发尾段；
 *   2. 已展示累计覆盖 canonical（含相等、canonical 截断更短）→ 空载；
 *   3. canonical 延伸已展示累计 → 只发尾段；
 *   4. 忽略 CR/LF 后可对齐 → canonical 有真实尾段则只发尾段，已覆盖或
 *      canonical 更短则空载（append-only 旧端无法向中间补分隔符或撤回文本）；
 *   5. 非换行内容分叉 → 整段（跨轮叠加兜底语义，同 computeBodyDelta 复位分支）。
 */
export declare function computeFinalBodyDelta(sessionId: string, canonical: string): string;
/**
 * 计算思考增量：SDK 思考块全量快照相对已下发快照的延伸部分；
 * 新思考块（快照不再延伸）整段作为增量叠加。
 */
export declare function computeReasoningDelta(sessionId: string, snapshot: string): string;
/** 释放指定会话的增量状态（turn 结束 / 任务链清理 / 会话销毁时调用）。幂等。 */
export declare function releaseDeltaTextTracker(sessionId: string): void;
