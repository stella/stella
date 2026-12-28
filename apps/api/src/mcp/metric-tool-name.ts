import {
  isExternalMcpToolName,
  isSkillToolName,
} from "@/api/lib/mcp-upstream/namespace";
import type { McpToolAudience } from "@/api/mcp/gateway/mode-policy";
import { getServedMcpToolDefinition } from "@/api/mcp/static-tool-definitions";

/** Keeps tenant-defined names out of telemetry while preserving static names. */
export const classifyMcpMetricToolName = (
  toolName: string,
  audience: McpToolAudience,
): string => {
  const definition = getServedMcpToolDefinition(toolName, audience);
  if (definition !== undefined) {
    return definition.name;
  }
  if (isExternalMcpToolName(toolName)) {
    return "external_mcp";
  }
  if (isSkillToolName(toolName)) {
    return "skill";
  }
  return "unknown";
};
