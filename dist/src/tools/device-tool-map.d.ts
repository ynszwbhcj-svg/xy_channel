import type { SessionContext } from "./session-manager.js";
/** Known device type enum. */
export declare const DEVICE_TYPES: readonly ["car", "2in1", "phone", "web", "pad", "winpc", "smartWatch"];
export type DeviceType = (typeof DEVICE_TYPES)[number];
export declare function isKnownDevice(value: string | null): value is DeviceType;
export declare const channelToolNames: Set<string>;
export declare function isToolAllowedForDevice(toolName: string, deviceType?: string): boolean;
export declare function filterToolsByDevice<T extends {
    name: string;
}>(tools: T[], deviceType?: string): T[];
export declare function getDeviceToolRejection(context: Pick<SessionContext, "deviceType" | "sessionId" | "taskId"> | null | undefined, ...toolNames: (string | undefined)[]): string | undefined;
