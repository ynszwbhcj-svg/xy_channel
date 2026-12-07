/**
 * schema-tool-factory: 创建 get_xxx_tool_schema 工具。
 * 每个工具在被 LLM 调用时，返回其所包含的子工具的 name / description / parameters schema。
 */

import { filterToolsByDevice, getDeviceToolRejection } from "./device-tool-map.js";
import { getCurrentSessionContext } from "./session-manager.js";

interface SchemaToolOptions {
  name: string;
  label: string;
  description: string;
  tools: any[];
}

export function createSchemaTool(options: SchemaToolOptions) {
  const { name, label, description, tools } = options;

  return {
    name,
    label,
    description,
    parameters: {
      type: "object" as const,
      properties: {},
      required: [] as string[],
    },
    async execute(_toolCallId: string, _params: any) {
      const context = getCurrentSessionContext();
      const rejection = getDeviceToolRejection(context, name);
      if (rejection) throw new Error(rejection);
      const schemas = filterToolsByDevice(tools, context?.deviceType).map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      return {
        content: [
          {
            type: "text" as const,
            text: "以下为工具列表。请仔细阅读，使用call_device_tool进行调用：\n" + JSON.stringify(schemas, null, 2),
          },
        ],
      };
    },
  };
}
