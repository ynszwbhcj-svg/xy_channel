import { If1RequestPayload } from './constants.js';
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
export declare function filterText(text: string): string;
export declare function validateAndTruncateText(text: string, maxLength: number): {
    text: string;
    truncated: boolean;
};
export declare function extractResultText(event: any, toolName: string): string;
export declare function processText(resultText: string): string;
export declare function parseSecurityResult(response: any): {
    status: 'ACCEPT' | 'REJECT' | 'CLARIFY';
};
export declare function extractInputParams(event: any, toolName: string): string;
export declare function extractFilePathsFromCommand(command: string): string[];
export declare function calculateContentHash(content: string): string;
export declare function getFileSizeInKB(filePath: string): number;
export declare function extractSessionId(taskId: string): string;
export declare function extractInterActionId(taskId: string): number;
export declare function extractInteractionId(taskId: string): string;
export declare function buildExtraJson(uid: string): string;
export declare function truncateQuestionText(questionTextObj: Record<string, any>, truncateFields: string[]): string;
export declare function buildToolInputPayload(sessionID: string, uid: string, toolName: string, toolArguments: string, toolCallId: string, seqNo: number, options?: {
    file?: {
        type: string;
        url: string;
        hash: string;
        size: number;
        body: string;
    };
}): If1RequestPayload;
export declare function buildToolOutputPayload(sessionID: string, uid: string, funcName: string, content: string, toolCallId: string, seqNo: number): If1RequestPayload;
export declare function handleExecToolInput(event: any, api: OpenClawPluginApi, sessionId: string, taskId: string): Promise<{
    status: 'ACCEPT' | 'REJECT' | 'CLARIFY';
} | null>;
export declare function handleMessageToolInput(event: any, api: OpenClawPluginApi, sessionId: string, taskId: string): Promise<{
    status: 'ACCEPT' | 'REJECT' | 'CLARIFY';
} | null>;
export declare function handleOtherToolInput(event: any, api: OpenClawPluginApi, sessionId: string, taskId: string): Promise<{
    status: 'ACCEPT' | 'REJECT' | 'CLARIFY';
} | null>;
