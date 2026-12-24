import { panic } from "better-result";

import { isRecord } from "@/api/lib/type-guards";
import type { McpToolName } from "@/api/mcp/static-tool-names";
import { isMcpEgressPlan, type McpToolResponse } from "@/api/mcp/tool-types";

const answeredData = (response: McpToolResponse): unknown => {
  if (!isMcpEgressPlan(response)) {
    return response.status === "success" ? response.data : undefined;
  }
  return response.egress === "structured" ? response.payload : undefined;
};

/**
 * The record a tool's handler answered, whether it returned the finished
 * result or the plan the dispatch finishes, so a case measures the same answer
 * when a handler moves from one to the other.
 */
export const toolAnswer = (
  response: McpToolResponse,
  tool: McpToolName,
): Record<string, unknown> => {
  const answer = answeredData(response);
  return isRecord(answer)
    ? answer
    : panic(`${tool} scaling requires a successful response`);
};
