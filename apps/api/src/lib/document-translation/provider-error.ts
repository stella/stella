import { panic } from "better-result";

import { BodyByteLimitError } from "@stll/fetch/body-reader";

import { classifyAIError } from "@/api/lib/ai-error";
import { DeepLTimeoutError, DeepLUpstreamError } from "@/api/lib/deepl/errors";
import type { DocumentTranslationRunErrorCode } from "@/api/lib/document-translation/contract";

const isDeepLProviderUnavailable = (error: unknown): boolean =>
  DeepLTimeoutError.is(error) ||
  (DeepLUpstreamError.is(error) &&
    error.httpStatus !== undefined &&
    error.httpStatus >= 500);

/**
 * Reduces an untrusted provider failure to the bounded, durable run contract.
 * Provider response bodies can contain document-derived content, so they never
 * cross this boundary.
 */
export const documentTranslationProviderErrorCode = (
  error: unknown,
): DocumentTranslationRunErrorCode => {
  // Preserve the existing terminal result of the document publication limit.
  if (DeepLUpstreamError.is(error) && BodyByteLimitError.is(error.cause)) {
    return "internal";
  }
  if (isDeepLProviderUnavailable(error)) {
    return "provider_unavailable";
  }

  const kind = classifyAIError(error);
  switch (kind) {
    case "provider_unavailable":
    case "provider_stream_incomplete":
    case "deadline_exceeded":
      return "provider_unavailable";
    case "output_incomplete":
    case "output_invalid":
    case "output_moderated":
    case "prompt_blocked":
    case "empty_completion":
    case "loop_detected":
    case "model_unavailable":
    case "provider_billing":
    case "provider_credentials_rejected":
    case "quota_exhausted":
    case "local_runner_needs_login":
    case "local_runner_limit_reached":
    case "local_runner_unavailable":
    case "local_runner_disk_full":
    case "local_runner_lost":
    case "local_runner_failed":
    case "local_runner_turn_too_large":
    case "turn_too_large":
    case "local_runner_not_reached":
    case "local_runner_relinked":
    case "local_runner_turned_off":
    case "local_runner_unlinked":
    case "local_runner_access_ended":
    case "local_runner_restoring":
    case "local_runner_folder_unavailable":
    case "local_runner_no_computer":
    case "local_runner_harness_unavailable":
    case "local_runner_model_unavailable":
    case "local_runner_reasoning_effort_unavailable":
    case "local_runner_approvals_unavailable":
    case "local_runner_permissions_not_kept":
    case "local_runner_permissions_changed":
    case "local_runner_folder_not_approved":
    case "local_runner_tools_unavailable":
    case "local_runner_actions_unchecked":
    case "local_runner_network_policy_unavailable":
    case "unknown":
      return "translation_failed";
    default: {
      kind satisfies never;
      return panic(`Unhandled kind: ${String(kind)}`);
    }
  }
};
