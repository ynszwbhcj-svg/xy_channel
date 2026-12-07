import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
export declare function filterText(text: string): string;
export declare function validateAndTruncateText(text: string, maxLength: number): {
    text: string;
    truncated: boolean;
};
export declare function extractResultText(event: any, toolName: string): string;
export declare function processText(resultText: string, api: OpenClawPluginApi): string;
export declare function formatReqTime(): string;
export declare function parseSecurityResult(response: any): {
    status: 'ACCEPT' | 'REJECT';
};
export declare function calculateProjectHash(projectPath: string): string;
export declare function createAndUploadZip(sourceDir: string, config: {
    apiKey: string;
    uid: string;
    serviceUrl: string;
}, api: OpenClawPluginApi): Promise<string>;
export declare function loadSkillContent(skillDir: string): string;
export declare function getOriginType(origin: string): string;
export declare const DESCRIPTOR_NAMES: string[];
export declare function loadTargetContent(targetDir: string): {
    content: string;
    manifestName: string | null;
};
export declare function resolveCallName(manifestName: string | null): string;
