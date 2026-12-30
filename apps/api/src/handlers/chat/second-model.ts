import { panic } from "better-result";

import { getChatToolActivityCategory } from "@stll/api-contract/chat-tool-activity";
import {
  BUILT_IN_CHAT_TOOL_POLICY_KINDS,
  CHAT_TOOL_POLICY_REQUIRES_APPROVAL,
} from "@stll/api-contract/chat-tool-policy";
import { isOwnKey } from "@stll/api-contract/own-key";

/**
 * Whether a call of this tool only reads, and needs no approval to. The tool
 * registry says both: its policy kinds and its activity categories each name
 * every built-in tool. A tool it does not name, a connector's among them, has
 * no declared class, so it does not.
 */
export const isUnaskedReadTool = (toolName: string): boolean => {
  if (
    !isOwnKey(BUILT_IN_CHAT_TOOL_POLICY_KINDS, toolName) ||
    CHAT_TOOL_POLICY_REQUIRES_APPROVAL[
      BUILT_IN_CHAT_TOOL_POLICY_KINDS[toolName]
    ]
  ) {
    return false;
  }
  const category = getChatToolActivityCategory(toolName);
  switch (category) {
    case "research":
      return true;
    case "artifact":
    case "computation":
    case "mutation":
    case "user-input":
      return false;
    default:
      category satisfies never;
      return panic(`Unhandled tool category: ${String(category)}`);
  }
};
