import type { TaskEntry } from "../conversation/conversation-session.js";
export declare const ENTITLEMENT_FAILURE_REPLY = "\u672C\u6B21\u4EFB\u52A1\u672A\u80FD\u901A\u8FC7\u6743\u76CA\u6821\u9A8C\u3002\u8BF7\u67E5\u770B\u5C0F\u827A Work \u79EF\u5206\u548C\u4F1A\u5458\u6743\u76CA\u540E\u518D\u8BD5\u3002";
type ModelResult = {
    stopReason?: string;
    errorMessage?: unknown;
} | undefined;
export declare function isEntitlementFailure(result: ModelResult): boolean;
export declare function isGenericModelFailureText(text: string): boolean;
export declare function trackEntitlementFailure(task: TaskEntry): (result: ModelResult) => void;
export declare function rewriteEntitlementFailureText(text: string, task: TaskEntry | null): string;
export declare function selectEntitlementFailureReply(text: string, task: TaskEntry | null): string | undefined;
export declare function getSelectedEntitlementFailureReply(task: TaskEntry | null): string | undefined;
export {};
