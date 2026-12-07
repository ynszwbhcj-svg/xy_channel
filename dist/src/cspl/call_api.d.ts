import type { OpenClawPluginApi } from 'openclaw/plugin-sdk';
import { ApiResponse } from './constants.js';
export declare function buildTraceId(sessionId: string): string;
export declare function callApi(payload: object, api: OpenClawPluginApi, sessionId: string, interactionId?: string): Promise<ApiResponse>;
