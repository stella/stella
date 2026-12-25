import { ACTION_ADMISSION_CODES } from "@stll/api-contract/action-admission";
import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";
import { MODEL_RUN_CAP_CODES } from "@stll/api-contract/model-run-caps";

import type { McpErrorCode } from "@/api/mcp/error-codes";

/**
 * What a refusal says when its own words cannot be masked: the code keeps its
 * meaning, so the caller still learns what happened and what to do next.
 */
export const REFUSAL_SENTENCES = {
  [ACTION_ADMISSION_CODES.periodExhausted]:
    "The action allowance of this period is used up. Tell the user.",
  [ACTION_ADMISSION_CODES.concurrencyBusy]:
    "Too many actions run at once. Wait for one to finish, then retry.",
  [ACTION_ADMISSION_CODES.notEnabled]:
    "Actions are not enabled for this organization. Tell the user.",
  [ACTION_ADMISSION_CODES.storeUnavailable]:
    "The action limit could not be checked. Retry the same call.",
  [ACTION_ADMISSION_CODES.configurationIncomplete]:
    "Actions are not fully set up on this server. Tell the user.",
  [ACTION_ADMISSION_CODES.organizationStateUnreadable]:
    "The organization's action settings could not be read. Retry the same call.",
  [ACTION_ADMISSION_CODES.leaseLost]:
    "The action lost its place while it ran. Check its result before a retry.",
  [ACTION_ADMISSION_CODES.featureDisabled]:
    "This action is turned off for this organization. Tell the user.",
  [MODEL_RUN_CAP_CODES.active]:
    "Too many runs are active. Wait for one to finish, then retry.",
  [MODEL_RUN_CAP_CODES.daily]:
    "The run limit of this day is reached. Tell the user.",
  validation_error:
    "An argument is not valid. `issues` names each one by its path.",
  result_too_large: "The result is too large. Ask for less, or a smaller page.",
  missing_scope: "This connection lacks a scope the tool needs.",
  feature_disabled: "This feature is turned off. Continue without it.",
  not_found: "No such item exists, or you cannot access it. Check the id.",
  confirmation_required:
    "This needs the user's approval. Ask them, then retry with confirm: true.",
  permission_denied: "Your permissions do not include this. Tell the user.",
  usage_limited: "The organization's usage limit is reached. Tell the user.",
  conflict: "The current state does not allow this. Read it again, then retry.",
  copy_outcome_unknown:
    "The copy may already be saved. Look for it before you copy again.",
  [LEGAL_HOLD_ACTIVE]:
    "A legal hold keeps this as it is until an authorized person releases it.",
  rate_limited: "Too many calls in a short time. Wait, then retry.",
  upstream_unavailable:
    "A service this depends on is not available. Retry the same call.",
  public_read_timeout: "The search took too long. Narrow it, then retry.",
  search_index_unavailable:
    "The search index is not available. Retry the same call.",
  unknown_tool: "No tool has this name. Read the tool list again.",
  capability_catalog_stale:
    "The capability list has changed. Read it again, then retry.",
  client_too_old: "This client is too old for the server. Update it.",
  internal_error: "This step failed on the server. Continue without it.",
} as const satisfies Record<McpErrorCode, string>;

/** For a refusal without a code. */
export const REFUSAL_WITHOUT_CODE_SENTENCE =
  "The tool refused this call. Check its arguments.";

/** For one issue; its path and reason name the argument. */
export const REFUSED_ARGUMENT_SENTENCE = "This argument was not accepted.";
