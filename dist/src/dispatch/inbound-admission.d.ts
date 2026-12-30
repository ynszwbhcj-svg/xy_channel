/**
 * Serial full turns with a barrier that prevents text steer from overtaking a
 * queued image/model-change turn. The initial turn alone does not block steer.
 */
/** 排队中消息的 A2A 身份与下发链路（入队保活帧用）。 */
export interface QueuedInboundMessage {
    taskId: string;
    messageId: string;
    /** 该消息自身的下发链路判定（与 bot.ts markAppVersion/isLegacyAppVersion 同口径）；
     *  缺省按新链路处理（与 isLegacyAppVersion 默认 false 一致）。 */
    isLegacy?: boolean;
}
export declare function createInboundAdmissionQueue(maxConcurrent?: number): {
    hasQueued: (sessionId: string) => boolean;
    hasBarrier: (sessionId: string) => boolean;
    /**
     * 该 session 仍在排队等待的消息快照（FIFO 顺序；已开始执行的不在列）。
     * 用于新消息入队时对排队中的消息遍历补发保活帧（见 monitor.ts）。
     */
    queuedMessages: (sessionId: string) => QueuedInboundMessage[];
    /**
     * 按 taskId 移除仍在排队的消息 meta（挤占/取消场景：任务已补空 final 或
     * cancel 响应，不再参与 30s 排队保活）。无匹配返回 false。
     */
    removeQueuedMessage: (sessionId: string, taskId: string) => boolean;
    enqueue(sessionId: string, task: () => Promise<void>, barrier?: boolean, meta?: QueuedInboundMessage): Promise<void>;
    clear: () => void;
};
