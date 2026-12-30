import * as v from "valibot";

import {
  AI_ERROR_KINDS,
  aiErrorKindFromMessage,
  isFixedInAISettings,
  isFixedInDesktopSettings,
} from "@stll/api-contract/ai-errors";
import type {
  AIErrorKind,
  AISettingsFailureKind,
} from "@stll/api-contract/ai-errors";
import { CHAT_LOCAL_RUN_HARNESSES } from "@stll/api-contract/chat-run-target";
import type { ChatLocalRunHarness } from "@stll/api-contract/chat-run-target";
import { ORGANIZATION_AI_PROVIDER_BRANDS } from "@stll/api-contract/organization-ai-provider-brands";

import type { MobileMessages } from "@/i18n/catalogs";

const failedOutcomeSchema = v.looseObject({
  turnOutcome: v.looseObject({
    type: v.literal("failed"),
    error: v.optional(v.unknown()),
    providerDiagnostic: v.optional(v.unknown()),
    harness: v.optional(v.unknown()),
  }),
});

const diagnosticSchema = v.looseObject({ provider: v.string() });

/** The provider a diagnostic names, whatever else this build cannot read. */
const diagnosedProvider = (diagnostic: unknown): string | undefined => {
  const parsed = v.safeParse(diagnosticSchema, diagnostic);
  return parsed.success ? parsed.output.provider : undefined;
};

/**
 * Why a stored answer's turn failed, read from the message's metadata, or
 * undefined for a turn that did not fail. A kind this build does not know
 * yet reads as `unknown`, which has a text of its own.
 */
export const storedTurnFailure = (
  metadata: unknown,
): AIErrorKind | undefined => {
  const parsed = v.safeParse(failedOutcomeSchema, metadata);
  if (!parsed.success) {
    return undefined;
  }
  const { error } = parsed.output.turnOutcome;
  return AI_ERROR_KINDS.find((kind) => kind === error) ?? "unknown";
};

/** The provider a stored answer's failed turn names, if it names one. */
export const storedFailureProvider = (
  metadata: unknown,
): string | undefined => {
  const parsed = v.safeParse(failedOutcomeSchema, metadata);
  return parsed.success
    ? diagnosedProvider(parsed.output.turnOutcome.providerDiagnostic)
    : undefined;
};

/** The agent a stored answer's failure names, or null when it names none
 *  this build knows. */
export const storedFailureHarness = (
  metadata: unknown,
): ChatLocalRunHarness | null => {
  const parsed = v.safeParse(failedOutcomeSchema, metadata);
  return parsed.success
    ? (CHAT_LOCAL_RUN_HARNESSES.find(
        (harness) => harness === parsed.output.turnOutcome.harness,
      ) ?? null)
    : null;
};

const runErrorMetadataSchema = v.looseObject({
  providerDiagnostic: v.unknown(),
});

/** The provider a run's error event names in its metadata, if it names one. */
export const streamedFailureProvider = (
  metadata: unknown,
): string | undefined => {
  const parsed = v.safeParse(runErrorMetadataSchema, metadata);
  return parsed.success
    ? diagnosedProvider(parsed.output.providerDiagnostic)
    : undefined;
};

/** Why a streamed run failed, from the message of its error event. A kind
 *  this build does not know yet reads as `unknown`. */
export const streamedTurnFailure = (message: unknown): AIErrorKind =>
  aiErrorKindFromMessage(message) ?? "unknown";

/**
 * What each failure tells the person, by key under `chat.failure`. Total
 * over the kinds, so a new kind cannot ship without a text; the texts are
 * the web's, in every locale.
 */
export const CHAT_FAILURE_KEYS = {
  quota_exhausted: "sendErrorQuotaExhausted",
  provider_billing: "sendErrorProviderBilling",
  provider_credentials_rejected: "sendErrorProviderCredentialsRejected",
  model_unavailable: "sendErrorModelUnavailable",
  provider_unavailable: "sendErrorProviderUnavailable",
  provider_stream_incomplete: "sendErrorStreamIncomplete",
  output_incomplete: "sendErrorStreamIncomplete",
  output_moderated: "aiOutputModerated",
  prompt_blocked: "aiPromptBlocked",
  output_invalid: "aiOutputInvalid",
  deadline_exceeded: "aiDeadlineExceeded",
  loop_detected: "sendErrorLoopDetected",
  empty_completion: "sendErrorEmptyCompletion",
  turn_too_large: "sendErrorTurnTooLarge",
  local_runner_needs_login: "errorNeedsLogin",
  local_runner_limit_reached: "errorLimitReached",
  local_runner_unavailable: "errorUnavailable",
  local_runner_lost: "errorLost",
  local_runner_failed: "errorFailed",
  local_runner_turn_too_large: "refusalTooLarge",
  local_runner_not_reached: "errorNotReached",
  local_runner_relinked: "errorRelinked",
  local_runner_turned_off: "errorTurnedOff",
  local_runner_unlinked: "errorUnlinked",
  local_runner_access_ended: "errorAccessEnded",
  local_runner_restoring: "errorRestoring",
  local_runner_folder_unavailable: "errorFolderUnavailable",
  local_runner_no_computer: "refusalNoComputer",
  local_runner_harness_unavailable: "refusalHarnessUnavailable",
  local_runner_model_unavailable: "refusalModelUnavailable",
  local_runner_reasoning_effort_unavailable:
    "refusalReasoningEffortUnavailable",
  local_runner_approvals_unavailable: "refusalPermissionUnavailable",
  local_runner_folder_not_approved: "refusalFolderNotApproved",
  local_runner_tools_unavailable: "errorToolsUnavailable",
  local_runner_actions_unchecked: "errorActionsUnchecked",
  local_runner_network_policy_unavailable: "errorNetworkPolicyUnavailable",
  local_runner_permissions_not_kept: "errorPermissionsNotKept",
  local_runner_permissions_changed: "errorPermissionsChanged",
  unknown: "aiUnknown",
} as const satisfies Record<
  AIErrorKind,
  keyof MobileMessages["chat"]["failure"]
>;

type HarnessNamedFailure = Extract<
  AIErrorKind,
  "local_runner_permissions_changed" | "local_runner_permissions_not_kept"
>;

const HARNESS_NAMED_KEYS = {
  local_runner_permissions_not_kept: "errorPermissionsNotKeptBy",
  local_runner_permissions_changed: "errorPermissionsChangedBy",
} as const satisfies Record<
  HarnessNamedFailure,
  keyof MobileMessages["chat"]["failure"]
>;

/** The text that names the agent on the computer, by key under
 *  `chat.failure`, or null for a failure that names none. */
export const harnessFailureKey = (failure: AIErrorKind) =>
  failure === "local_runner_permissions_not_kept" ||
  failure === "local_runner_permissions_changed"
    ? HARNESS_NAMED_KEYS[failure]
    : null;

const DESKTOP_SETTINGS_STEPS =
  "desktopSettingsSteps" satisfies keyof MobileMessages["chat"]["localRun"];

/**
 * The way to the fix a failure adds under its reason, by key under
 * `chat.localRun`, or `null` when it adds none. An agent to sign in or
 * install is fixed in stella desktop's Settings on the person's computer,
 * which the phone cannot open, so it says where that is; the web says the
 * same beside its button that opens it.
 */
export const chatFailureStepsKey = (failure: AIErrorKind) =>
  isFixedInDesktopSettings(failure) ? DESKTOP_SETTINGS_STEPS : null;

type AccountFailureTexts = MobileMessages["chat"]["accountFailure"];

/** What someone who may change the AI settings is told, by key under
 *  `chat.accountFailure`; the texts are the web's, in every locale. */
const ACCOUNT_FAILURE_KEYS = {
  provider_billing: "billing",
  provider_credentials_rejected: "key",
} as const satisfies Record<AISettingsFailureKind, keyof AccountFailureTexts>;

type ProviderName =
  | { type: "brand"; brand: string }
  | { type: "message"; key: "openAICompatible" & keyof AccountFailureTexts };

const PROVIDER_BRANDS = new Map<string, string>(
  Object.entries(ORGANIZATION_AI_PROVIDER_BRANDS),
);

/** A provider's name, or null for one this build does not know. */
const providerName = (provider: string): ProviderName | null => {
  if (provider === "openai_compatible") {
    return { type: "message", key: "openAICompatible" };
  }
  const brand = PROVIDER_BRANDS.get(provider);
  return brand === undefined ? null : { type: "brand", brand };
};

type AccountFailureOptions = {
  failure: AIErrorKind;
  /** Whether the person may change the organization's AI settings. */
  mayChangeSettings: boolean;
  /** The provider the failure names, if it names one. */
  provider: string | undefined;
};

/**
 * The provider that refused the organization's account and the text that says
 * what to do, for someone who may change the AI settings; null where the
 * failure's own text (`CHAT_FAILURE_KEYS`) says more.
 */
export const accountFailure = ({
  failure,
  mayChangeSettings,
  provider,
}: AccountFailureOptions) => {
  if (
    !mayChangeSettings ||
    provider === undefined ||
    !isFixedInAISettings(failure)
  ) {
    return null;
  }
  const name = providerName(provider);
  return name === null ? null : { key: ACCOUNT_FAILURE_KEYS[failure], name };
};
