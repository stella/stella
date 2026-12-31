import { UnhandledException } from "better-result";

import { isActionAdmissionCode } from "@stll/api-contract/action-admission";
import { isAIFailureCode } from "@stll/api-contract/ai-errors";
import {
  API_VALIDATION_ERROR_CODE,
  SERVICE_BUSY_CODE,
} from "@stll/api-contract/error";
import type { ApiRefusalCode } from "@stll/api-contract/refusal-codes";
import { REQUEST_OUT_OF_TIME_CODE } from "@stll/api-contract/refusal-constants";

import { ChatAttachmentReadError } from "@/features/chat/lib/chat-attachment-read-error";
import {
  APIError,
  isCancellation,
  isDisplayableAPIError,
  isUnconfirmedWriteError,
  toAPIError,
  type ToAPIErrorProps,
} from "@/lib/errors/api";
import { AuthClientError } from "@/lib/errors/auth";
import {
  ClientOperationError,
  isUserSafeClientOperation,
} from "@/lib/errors/client";
import { UploadFileSizeError } from "@/lib/files/upload-file-validation";

const CLIENT_ERROR_THRESHOLD = 400;
const SERVER_ERROR_THRESHOLD = 500;

/**
 * A connector's authorization server caused these gateway errors, and trying
 * again does not clear them: the message names who can.
 */
const CONNECTOR_GATEWAY_CODES: ReadonlySet<string> = new Set([
  "mcp_oauth_binding_invalid",
  "mcp_oauth_client_metadata_rejected",
  "mcp_oauth_registration_unusable",
] as const satisfies readonly ApiRefusalCode[]);

/** A server error whose message says what the user can do about it. */
const isActionableServerError = ({ code }: APIError): boolean =>
  isAIFailureCode(code) ||
  code === REQUEST_OUT_OF_TIME_CODE ||
  code === SERVICE_BUSY_CODE ||
  code === "ai_config_provider_unavailable" ||
  (typeof code === "string" && CONNECTOR_GATEWAY_CODES.has(code));

const refusalMessage = (error: APIError): string | null => {
  if (isActionAdmissionCode(error.code)) {
    return error.message;
  }
  if (!isDisplayableAPIError(error)) {
    return null;
  }
  return error.status < SERVER_ERROR_THRESHOLD || isActionableServerError(error)
    ? error.message
    : null;
};

/**
 * Which text the user sees for an API error. A server error keeps the
 * caller's own fallback: its message describes the server, not the action.
 * The exceptions are typed failures whose message says what to do: an AI
 * failure (retry, fix the provider key), a request whose time ended and a
 * connector's failed sign-in setup.
 */
const displayedMessage = (error: APIError, fallback: string): string =>
  refusalMessage(error) ?? fallback;

export const userErrorMessage = (
  error: ToAPIErrorProps,
  fallback: string,
): string => displayedMessage(toAPIError(error), fallback);

/**
 * `Result.tryPromise` wraps whatever a call threw, so the typed error the
 * message depends on sits one level down. A lost connection or a timeout reads
 * the same whether or not a caller wrapped it. The other transport failures
 * have no message for a person, so the caller's own wording stands.
 */
const unwrapThrown = (error: unknown): unknown => {
  if (!UnhandledException.is(error)) {
    return error;
  }
  const { cause } = error;
  return APIError.is(cause) &&
    cause.transportKind !== undefined &&
    !isUnconfirmedWriteError(cause)
    ? error
    : cause;
};

/** The sentence for a lost connection or a timeout; null for other failures. */
export const connectionFailureMessage = (thrown: unknown): string | null => {
  const error = unwrapThrown(thrown);
  return isUnconfirmedWriteError(error) ? error.message : null;
};

export type APIFailureNotice =
  | { type: "expected_refusal"; message: string }
  | { type: "reported_failure"; message: string }
  | { type: "unexpected" };

/**
 * Classifies a failure for an inline surface that shows a localized API
 * message when one exists, while keeping telemetry on server failures (5xx)
 * and client validation bugs (4xx `validation`).
 */
export const classifyAPIFailureNotice = (thrown: unknown): APIFailureNotice => {
  const error = unwrapThrown(thrown);
  if (!APIError.is(error) || error.transportKind !== undefined) {
    return { type: "unexpected" };
  }
  const message = refusalMessage(error);
  if (message === null) {
    return { type: "unexpected" };
  }
  const isExpectedClientRefusal =
    error.status >= CLIENT_ERROR_THRESHOLD &&
    error.status < SERVER_ERROR_THRESHOLD &&
    error.code !== API_VALIDATION_ERROR_CODE;
  return isExpectedClientRefusal
    ? { type: "expected_refusal", message }
    : { type: "reported_failure", message };
};

export const userErrorFromThrown = (
  thrown: unknown,
  fallback: string,
): string => {
  const error = unwrapThrown(thrown);
  if (
    AuthClientError.is(error) ||
    UploadFileSizeError.is(error) ||
    ChatAttachmentReadError.is(error) ||
    (ClientOperationError.is(error) && isUserSafeClientOperation(error.action))
  ) {
    return error.message;
  }
  if (APIError.is(error)) {
    if (error.transportKind !== undefined) {
      // The message of a request that was called off is not for a person.
      return isCancellation(error) ? fallback : error.message;
    }
    return displayedMessage(error, fallback);
  }
  return fallback;
};
