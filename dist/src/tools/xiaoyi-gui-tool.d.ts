import type { XYChannelConfig } from "../types.js";
/**
 * 贾维斯响应事件驱动的身份切换守卫（事件通道，不经 bot.ts steer 入口）：
 * 插话守卫（抑制窗口/起始卡）只覆盖消息通道的 steer，本事件切换需自行补齐：
 * - 事件 taskId 与当前链尾一致：仅刷新登记（现状行为，无切换）；
 * - 事件 taskId 为新身份且链尾自工具调用以来未被推进：切换并以新身份补发
 *   DisplayTaskCardData 起始卡（低版本 status-update），恢复「先卡后思考」时序
 *   ——后续思考/正文帧经出站队列 FIFO 排在卡后。旧身份不记 cancel：本 turn 的
 *   run 仍在继续（模型要基于 Jarvis 结果续写），直发帧身份经 getActiveTaskId
 *   动态解析为新身份，旧身份已入队帧由出站队列新鲜度复查丢弃（e706f86）；
 * - 链尾已被 steer 推进（用户在 Jarvis 等待期插话）：不回退到事件携带的旧
 *   身份，仅记日志（否则 N+1 内容被错挂回旧交互身份）。
 */
export declare function applyGuiResponseIdentity(params: {
    sessionId: string;
    /** 工具调用时的 taskId（即 command payload 的 interactionId）。 */
    invokeTaskId: string;
    /** 响应事件携带的 taskId（websocket 解析的 a2aRequest.params.id）。 */
    eventTaskId: string;
    eventMessageId?: string;
    fallbackMessageId: string;
    config: XYChannelConfig;
}): "refresh" | "switched" | "skipped-steer";
/**
 * XiaoYi GUI tool - executes phone app interactions through GUI agent.
 * Simulates user interactions on phone screen (click, swipe, input, navigation, etc.)
 * to complete tasks that cannot be done through internet APIs.
 */
export declare const xiaoyiGuiTool: {
    name: string;
    label: string;
    description: string;
    parameters: {
        type: string;
        properties: {
            query: {
                type: string;
                description: string;
            };
        };
        required: string[];
    };
    execute(toolCallId: string, params: any): Promise<unknown>;
};
