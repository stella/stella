/**
 * What a check that came back without an answer means for the person who asked:
 * a refusal that asking again cannot change, or a failure that it may.
 */

import { panic } from "better-result";

import {
  ACTION_ADMISSION_CODES,
  type ActionAdmissionCode,
} from "@stll/api-contract/action-admission";
import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import {
  CITATION_CHECK_CHAT_ANONYMIZED_CODE,
  type CitationCheckRefusalCode,
} from "@stll/api-contract/citation-check";
import {
  API_VALIDATION_ERROR_CODE,
  CHAT_THREAD_NOT_FOUND_ERROR_CODE,
} from "@stll/api-contract/error";

import type { UsageLimitExceededReason } from "@/components/usage/usage-limit-text";
import { extractFromError } from "@/components/usage/use-usage-limit";
import { APIError, isSessionRefusal } from "@/lib/errors/api";

/**
 * Why a check will not run, however often it is asked: the chat
 * the sentence came from used anonymized mode, the reader can no longer open
 * that chat, the check is not theirs to use, the selected sentence is longer
 * than a check judges, the request was turned down for a reason the app did
 * not expect, or the organization has no usage left to run it.
 */
export type CitationCheckRefusal =
  | {
      reason:
        | "chat_anonymized"
        | "chat_not_found"
        | "not_available"
        | "selection_too_long"
        | "not_checked";
    }
  | { reason: "usage_limit"; limit: UsageLimitExceededReason };

type CitationCheckOutcome =
  | Exclude<
      CitationCheckRefusal["reason"],
      "selection_too_long" | "not_checked"
    >
  | "unexpected"
  | "failed";

const ADMISSION_OUTCOME = {
  [ACTION_ADMISSION_CODES.periodExhausted]: "not_available",
  [ACTION_ADMISSION_CODES.notEnabled]: "not_available",
  [ACTION_ADMISSION_CODES.featureDisabled]: "not_available",
  [ACTION_ADMISSION_CODES.configurationIncomplete]: "not_available",
  [ACTION_ADMISSION_CODES.concurrencyBusy]: "failed",
  [ACTION_ADMISSION_CODES.storeUnavailable]: "failed",
  [ACTION_ADMISSION_CODES.organizationStateUnreadable]: "failed",
  [ACTION_ADMISSION_CODES.leaseLost]: "failed",
} as const satisfies Record<ActionAdmissionCode, CitationCheckOutcome>;

/** Total, so a code added to the contract is classified before it ships. */
const OUTCOME_OF_CODE = {
  ...ADMISSION_OUTCOME,
  [CITATION_CHECK_CHAT_ANONYMIZED_CODE]: "chat_anonymized",
  [CHAT_THREAD_NOT_FOUND_ERROR_CODE]: "chat_not_found",
  usage_limit_exceeded: "usage_limit",
  [AI_FAILURE_CODES.own_key_required]: "not_available",
  [AI_FAILURE_CODES.role_not_configured]: "not_available",
  access_denied: "not_available",
  account_access_unavailable: "not_available",
  ai_member_assignment_required: "not_available",
  forbidden: "not_available",
  permission_denied: "not_available",
  // The app sends only what the endpoint accepts, so the two disagree.
  [API_VALIDATION_ERROR_CODE]: "unexpected",
  PUBLIC_READ_TIMEOUT: "failed",
  ai_config_stored_unreadable: "failed",
  internal_error: "failed",
  internal_server_error: "failed",
  upstream_unavailable: "failed",
} as const satisfies Record<CitationCheckRefusalCode, CitationCheckOutcome>;

const isClassified = (code: string): code is CitationCheckRefusalCode =>
  Object.hasOwn(OUTCOME_OF_CODE, code);

export type CitationCheckFailure =
  | { type: "failed" }
  | { type: "refused"; refusal: CitationCheckRefusal }
  /** Final, but nothing the app expects: shown as a refusal, and reported. */
  | { type: "unexpected"; refusal: CitationCheckRefusal };

const NOT_AVAILABLE = {
  reason: "not_available",
} as const satisfies CitationCheckRefusal;
const UNEXPECTED = {
  type: "unexpected",
  refusal: { reason: "not_checked" },
} as const satisfies CitationCheckFailure;
const NOT_FOUND_STATUS = 404;
const TOO_MANY_REQUESTS_STATUS = 429;
const SERVER_ERROR_STATUS = 500;

export const citationCheckFailureOf = (
  error: unknown,
): CitationCheckFailure => {
  if (
    !APIError.is(error) ||
    error.transportKind !== undefined ||
    isSessionRefusal(error)
  ) {
    return { type: "failed" };
  }
  const { code, status } = error;
  // The status says the server could not answer now, whatever the code names.
  if (status === TOO_MANY_REQUESTS_STATUS || status >= SERVER_ERROR_STATUS) {
    return { type: "failed" };
  }
  // The feature gate answers as an absent route does: 404, without a code.
  if (code === undefined && status === NOT_FOUND_STATUS) {
    return { type: "refused", refusal: NOT_AVAILABLE };
  }
  if (code === undefined || !isClassified(code)) {
    return UNEXPECTED;
  }
  const outcome = OUTCOME_OF_CODE[code];
  switch (outcome) {
    case "failed":
      return { type: "failed" };
    case "unexpected":
      return UNEXPECTED;
    case "usage_limit":
      return {
        type: "refused",
        refusal: {
          reason: "usage_limit",
          limit: extractFromError(error)?.reason ?? "usage_limit_exceeded",
        },
      };
    case "chat_anonymized":
    case "chat_not_found":
    case "not_available":
      return { type: "refused", refusal: { reason: outcome } };
    default:
      outcome satisfies never;
      return panic("Unhandled citation-check outcome");
  }
};
