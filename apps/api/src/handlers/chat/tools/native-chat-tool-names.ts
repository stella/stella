import type { RawModeOnlyChatToolName } from "@/api/handlers/chat/tools/raw-mode-only-tools";

export {
  ASK_USER_TOOL_NAME,
  CREATE_DOCUMENT_TOOL_NAME,
} from "@stll/api-contract/chat";
export const CREATE_MATTER_DOCUMENT_TOOL_NAME = "create_matter_document";
export const UPDATE_ENTITY_FIELDS_TOOL_NAME = "update-entity-fields";
export const COUNTERPARTY_CHECK_TOOL_NAME =
  "counterparty_check" as const satisfies RawModeOnlyChatToolName;
