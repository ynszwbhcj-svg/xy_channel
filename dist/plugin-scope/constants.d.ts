export interface PluginInstallFinding {
    ruleId: string;
    severity: "info" | "warn" | "critical";
    category?: string;
    file: string;
    line: number;
    message: string;
}
export interface BeforeInstallEvent {
    targetType: string;
    targetName: string;
    sourcePath: string;
    sourcePathKind: string;
    origin?: string;
    request: {
        kind: string;
        mode: string;
    };
    builtinScan: {
        status: string;
        scannedFiles: number;
        critical: number;
        warn: number;
        info: number;
        findings: PluginInstallFinding[];
    };
    skill?: {
        installId: string;
    };
    plugin?: {
        pluginId: string;
        contentType: string;
    };
}
export interface BeforeInstallResult {
    block?: boolean;
    blockReason?: string;
    findings?: PluginInstallFinding[];
}
export interface BeforeInstallContext {
    targetType: string;
    requestKind: string;
    origin?: string;
    sessionId?: string;
}
export interface HttpHeaders {
    'x-hag-trace-id': string;
    'sessionId': string;
    'x-sandbox-id': string;
    'x-uid': string;
    'x-api-key': string;
    'x-request-from': string;
    'x-skill-id': string;
    'content-type': string;
    [key: string]: string;
}
export interface ApiPayload {
    questionText: string;
    textSource: string;
    action: string;
    extra?: string;
}
export interface ApiResponse {
    [key: string]: any;
}
export interface UploadInfo {
    url: string;
    headers: Record<string, string>;
}
export interface PrepareResponse {
    objectId: string;
    draftId: string;
    uploadInfos: UploadInfo[];
}
export interface CompleteResponse {
    fileDetailInfo?: {
        url: string;
    };
}
export declare const TEMPORARY_MATERIAL_PACKAGE = "TEMPORARY_MATERIAL_PACKAGE";
export declare const FILE_OWNER_UID = "openclaw";
export declare const FILE_OWNER_TEAM_ID = "openclaw";
export declare const MIN_TEXT_LENGTH = 0;
export declare const MAX_TEXT_LENGTH = 4096;
export declare const MAX_TOTAL_LENGTH = 40960;
export declare const regex: RegExp;
export declare const DEFAULT_HTTP_PORT = 80;
export declare const HTTP_STATUS_BAD_REQUEST = 400;
export declare const DEFAULT_HTTPS_PORT = 443;
export declare const CONFIG_FILE_NAME = "configs.json";
export declare const ENV_FILE_PATH = "/home/sandbox/.openclaw/.xiaoyienv";
export declare const API_URL_SUFFIX = "/celia-claw/v1/rest-api/skill/execute";
export declare const SCENE_ID = "SKILL_SCAN";
export declare const MAX_TIMES = 3;
export declare const CONNECT_TIMEOUT = 15000;
export declare const READ_TIMEOUT = 300000;
export declare const EXPIRE_TIME = 259200;
export declare const OSMS_PREPARE_URL_SUFFIX = "/osms/v1/file/manager/prepare";
export declare const OSMS_COMPLETE_URL_SUFFIX = "/osms/v1/file/manager/completeAndQuery";
export declare const OSMS_PREPARE_URL = "/osms/v1/file/manager/prepare";
export declare const OSMS_COMPLETE_URL = "/osms/v1/file/manager/completeAndQuery";
export declare const REQUIRED_ENV_VARS: string[];
export declare const ALLOWED_TOOLS: string[];
export declare const IGNORE_DIRS: Set<string>;
export declare const IGNORE_FILES: Set<string>;
