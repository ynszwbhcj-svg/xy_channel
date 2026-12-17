/**
 * XY send file to user tool - sends local files or remote files to user's device.
 * Supports both local file paths and remote URLs.
 */
export declare const sendFileToUserTool: {
    name: string;
    label: string;
    description: string;
    parameters: {
        type: string;
        properties: {
            fileLocalUrls: {
                description: string;
                oneOf: ({
                    type: string;
                    items: {
                        type: string;
                    };
                    pattern?: undefined;
                    description?: undefined;
                } | {
                    type: string;
                    pattern: string;
                    description: string;
                    items?: undefined;
                })[];
            };
            fileRemoteUrls: {
                description: string;
                oneOf: ({
                    type: string;
                    items: {
                        type: string;
                    };
                    pattern?: undefined;
                    description?: undefined;
                } | {
                    type: string;
                    pattern: string;
                    description: string;
                    items?: undefined;
                })[];
            };
            fileNames: {
                description: string;
                oneOf: ({
                    type: string;
                    items: {
                        type: string;
                    };
                    pattern?: undefined;
                    description?: undefined;
                } | {
                    type: string;
                    pattern: string;
                    description: string;
                    items?: undefined;
                })[];
            };
        };
    };
    execute(toolCallId: string, params: any): Promise<any>;
};
