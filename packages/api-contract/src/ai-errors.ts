export const AI_ERROR_KINDS = [
  "quota_exhausted",
  "provider_billing",
  "provider_credentials_rejected",
  "model_unavailable",
  "provider_unavailable",
  "provider_stream_incomplete",
  "output_incomplete",
  "output_moderated",
  // The provider refused the request itself under its content policy, before
  // the model answered (a Gemini prompt block).
  "prompt_blocked",
  "output_invalid",
  "deadline_exceeded",
  "loop_detected",
  "empty_completion",
  // A chat turn whose own output grew past what one delivered run may hold.
  "turn_too_large",
  // A chat turn run by a harness on the member's own computer.
  "local_runner_needs_login",
  "local_runner_limit_reached",
  "local_runner_disk_full",
  "local_runner_unavailable",
  "local_runner_lost",
  "local_runner_failed",
  "local_runner_turn_too_large",
  "local_runner_not_reached",
  "local_runner_relinked",
  "local_runner_turned_off",
  "local_runner_unlinked",
  "local_runner_access_ended",
  "local_runner_restoring",
  "local_runner_folder_unavailable",
  "local_runner_no_computer",
  "local_runner_harness_unavailable",
  "local_runner_model_unavailable",
  "local_runner_reasoning_effort_unavailable",
  "local_runner_approvals_unavailable",
  "local_runner_permissions_not_kept",
  "local_runner_permissions_changed",
  "local_runner_folder_not_approved",
  "local_runner_tools_unavailable",
  "local_runner_actions_unchecked",
  // The organization limits what a run on a computer may reach, and the
  // computer or its coding agent cannot keep the turn to that limit.
  "local_runner_network_policy_unavailable",
  "unknown",
] as const;

export type AIErrorKind = (typeof AI_ERROR_KINDS)[number];

/**
 * Failures the member fixes at a coding agent's sign-in or install in stella
 * desktop's Settings; every client that shows one says how to get there.
 */
const AI_ERROR_KINDS_FIXED_IN_DESKTOP_SETTINGS = [
  "local_runner_needs_login",
  "local_runner_harness_unavailable",
] as const satisfies readonly AIErrorKind[];

export const isFixedInDesktopSettings = (kind: AIErrorKind) =>
  AI_ERROR_KINDS_FIXED_IN_DESKTOP_SETTINGS.some((fixed) => fixed === kind);

/**
 * Failures of the account behind the AI provider's key: only someone who may
 * change the organization's AI settings can fix them, there or with the
 * provider.
 */
export const AI_SETTINGS_FAILURE_KINDS = [
  "provider_billing",
  "provider_credentials_rejected",
] as const satisfies readonly AIErrorKind[];

export type AISettingsFailureKind = (typeof AI_SETTINGS_FAILURE_KINDS)[number];

export const isFixedInAISettings = (
  kind: unknown,
): kind is AISettingsFailureKind =>
  AI_SETTINGS_FAILURE_KINDS.some((fixed) => fixed === kind);

/**
 * The kinds a turn run by a harness on the member's computer ends with when
 * the harness names why (`@stll/agent-engine` stream chunks map every
 * harness failure to one). The API reads each from its code, so every one
 * reaches the chat with a next step, never as `unknown`.
 */
export const HARNESS_FAILURE_KINDS = [
  "local_runner_needs_login",
  "local_runner_limit_reached",
  "local_runner_failed",
  "local_runner_model_unavailable",
  "local_runner_approvals_unavailable",
  "local_runner_permissions_not_kept",
  "local_runner_permissions_changed",
  "local_runner_tools_unavailable",
  "local_runner_actions_unchecked",
  "local_runner_network_policy_unavailable",
  "provider_unavailable",
  "deadline_exceeded",
] as const satisfies readonly Exclude<AIErrorKind, "unknown">[];

export type HarnessFailureKind = (typeof HARNESS_FAILURE_KINDS)[number];

/**
 * How the RUN_ERROR that ends a failed chat run names its failure. Clients
 * read the message (`aiErrorKindFromMessage`), never the code: a delivery
 * failure carries the same message with its REST code.
 */
export const aiRunFailure = (kind: AIErrorKind) => ({
  message: kind,
  code: kind,
});

/** The failure a RUN_ERROR's message names, or undefined when it names none. */
export const aiErrorKindFromMessage = (
  message: unknown,
): AIErrorKind | undefined => AI_ERROR_KINDS.find((kind) => kind === message);

/** Stable REST error codes for failures at an AI boundary. */
export const AI_FAILURE_CODES = {
  quota_exhausted: "ai_quota_exhausted",
  provider_billing: "ai_provider_billing",
  provider_credentials_rejected: "ai_provider_credentials_rejected",
  model_unavailable: "ai_model_unavailable",
  provider_unavailable: "ai_provider_unavailable",
  provider_stream_incomplete: "ai_provider_stream_incomplete",
  output_incomplete: "ai_output_incomplete",
  output_moderated: "ai_output_moderated",
  prompt_blocked: "ai_prompt_blocked",
  output_invalid: "ai_output_invalid",
  deadline_exceeded: "ai_deadline_exceeded",
  loop_detected: "ai_loop_detected",
  empty_completion: "ai_empty_completion",
  turn_too_large: "ai_turn_too_large",
  local_runner_needs_login: "ai_local_runner_needs_login",
  local_runner_limit_reached: "ai_local_runner_limit_reached",
  local_runner_disk_full: "ai_local_runner_disk_full",
  local_runner_unavailable: "ai_local_runner_unavailable",
  local_runner_lost: "ai_local_runner_lost",
  local_runner_failed: "ai_local_runner_failed",
  local_runner_turn_too_large: "ai_local_runner_turn_too_large",
  local_runner_not_reached: "ai_local_runner_not_reached",
  local_runner_relinked: "ai_local_runner_relinked",
  local_runner_turned_off: "ai_local_runner_turned_off",
  local_runner_unlinked: "ai_local_runner_unlinked",
  local_runner_access_ended: "ai_local_runner_access_ended",
  local_runner_restoring: "ai_local_runner_restoring",
  local_runner_folder_unavailable: "ai_local_runner_folder_unavailable",
  local_runner_no_computer: "ai_local_runner_no_computer",
  local_runner_harness_unavailable: "ai_local_runner_harness_unavailable",
  local_runner_model_unavailable: "ai_local_runner_model_unavailable",
  local_runner_reasoning_effort_unavailable:
    "ai_local_runner_reasoning_effort_unavailable",
  local_runner_approvals_unavailable: "ai_local_runner_approvals_unavailable",
  local_runner_permissions_not_kept: "ai_local_runner_permissions_not_kept",
  local_runner_permissions_changed: "ai_local_runner_permissions_changed",
  local_runner_folder_not_approved: "ai_local_runner_folder_not_approved",
  local_runner_tools_unavailable: "ai_local_runner_tools_unavailable",
  local_runner_actions_unchecked: "ai_local_runner_actions_unchecked",
  local_runner_network_policy_unavailable:
    "ai_local_runner_network_policy_unavailable",
  unknown: "ai_unknown",
  role_not_configured: "ai_role_not_configured",
  own_key_required: "ai_own_key_required",
  provider_task_unsupported: "ai_provider_task_unsupported",
  managed_provider_unavailable: "ai_managed_provider_unavailable",
} as const satisfies Record<AIErrorKind | AIFailureConfigurationKind, string>;

type AIFailureConfigurationKind =
  | "role_not_configured"
  | "own_key_required"
  | "provider_task_unsupported"
  | "managed_provider_unavailable";

export type AIFailureCode =
  (typeof AI_FAILURE_CODES)[keyof typeof AI_FAILURE_CODES];

const AI_FAILURE_CODE_SET: ReadonlySet<string> = new Set(
  Object.values(AI_FAILURE_CODES),
);

/** Whether a handler's code is one of the AI failure codes. */
export const isAIFailureCode = (value: unknown): value is AIFailureCode =>
  typeof value === "string" && AI_FAILURE_CODE_SET.has(value);
