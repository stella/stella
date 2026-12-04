import { ACTION_ADMISSION_CODES } from "@stll/api-contract/action-admission";
import { MODEL_RUN_CAP_CODES } from "@stll/api-contract/model-run-caps";

import type { ChatToolErrorKind } from "@/api/lib/errors/tagged-errors";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import type { McpErrorCode } from "@/api/mcp/error-codes";
import type { InternalToolError } from "@/api/mcp/tool-types";

const MCP_CODE_TO_CHAT_KIND = {
  validation_error: "invalid-input",
  result_too_large: "invalid-input",
  missing_scope: "unavailable",
  feature_disabled: "unavailable",
  not_found: "not-found",
  confirmation_required: "invalid-input",
  permission_denied: "unavailable",
  usage_limited: "limit",
  [ACTION_ADMISSION_CODES.periodExhausted]: "limit",
  [ACTION_ADMISSION_CODES.notEnabled]: "unavailable",
  [ACTION_ADMISSION_CODES.featureDisabled]: "unavailable",
  [ACTION_ADMISSION_CODES.concurrencyBusy]: "transient",
  [ACTION_ADMISSION_CODES.storeUnavailable]: "transient",
  [ACTION_ADMISSION_CODES.configurationIncomplete]: "server-defect",
  [ACTION_ADMISSION_CODES.organizationStateUnreadable]: "transient",
  [ACTION_ADMISSION_CODES.leaseLost]: "transient",
  // Active runs free up as they finish; the daily cap holds until tomorrow.
  [MODEL_RUN_CAP_CODES.active]: "transient",
  [MODEL_RUN_CAP_CODES.daily]: "limit",
  // A 409 needs a different action (refetch state, rename, regenerate), which
  // is the model correcting its input, not a defect or a bare retry.
  conflict: "invalid-input",
  legal_hold_active: "invalid-input",
  rate_limited: "transient",
  attachment_required: "invalid-input",
  company_not_found: "not-found",
  filing_too_large: "invalid-input",
  no_digital_copy: "not-found",
  no_filings: "not-found",
  unsupported_format: "invalid-input",
  upstream_unavailable: "transient",
  public_read_timeout: "transient",
  search_index_unavailable: "transient",
  continuation_expired: "transient",
  public_read_unfinished: "transient",
  unknown_tool: "unavailable",
  internal_error: "server-defect",
} as const satisfies Record<McpErrorCode, ChatToolErrorKind>;

/**
 * Classify a typed registry error directly. Legacy code-less plain-text errors
 * default to `invalid-input`: the conservative non-blocking kind, since a
 * wrong `server-defect` would suppress legitimate corrected retries.
 */
export const classifyRegistryErrorKind = (
  error: InternalToolError,
): ChatToolErrorKind =>
  error.type === "structured"
    ? MCP_CODE_TO_CHAT_KIND[error.code]
    : "invalid-input";

/**
 * Project one canonical internal tool error to the chat model boundary.
 * Plain-text errors stay plain. Structured errors retain the same stable
 * envelope agents receive over MCP, but this projection consumes the typed
 * error directly instead of serializing and reparsing an MCP response.
 */
export const toRegistryChatToolError = (
  error: InternalToolError,
): ChatToolError => {
  if (error.type === "text") {
    return new ChatToolError({
      kind: classifyRegistryErrorKind(error),
      message: error.message,
    });
  }

  const { type: _type, ...details } = error;
  return new ChatToolError({
    kind: classifyRegistryErrorKind(error),
    message: JSON.stringify({ error: details }),
  });
};
