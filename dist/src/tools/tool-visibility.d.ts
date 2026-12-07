/**
 * 按 App 版本过滤动态工具。版本缺失时不暴露门控工具，避免向无法渲染
 * 对应交互卡片的客户端下发指令；未门控工具保持原有行为。
 */
export declare function filterToolsByAppVersion(tools: any[], appVer?: string): any[];
export declare function isToolVisibleForAppVersion(toolName: string, appVer?: string): boolean;
