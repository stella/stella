import type { BlockedReason as GeminiBlockedReason } from "@google/genai";
import { panic, Result } from "better-result";

/**
 * Stable, user-facing classification of AI provider errors.
 *
 * The `AIErrorKind` strings cross the network as the chat
 * stream's error message; the frontend maps them to i18n keys.
 * The wire values live in @stll/api-contract so producers and consumers are
 * checked against one source.
 */
import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  AI_FAILURE_CODES,
  DOCUMENT_TOO_LARGE_ERROR_CODE,
  HARNESS_FAILURE_KINDS,
  isAIFailureCode,
} from "@stll/api-contract";
import type { AIErrorKind, AIFailureCode } from "@stll/api-contract";
import type { ProviderDiagnostic } from "@stll/api-contract/provider-setup";
import { classifyFailure, FAILURE_REASON_GRADE } from "@stll/errors";
import { isNonNullObject } from "@stll/template-conditions/path";

import { MANAGED_PROVIDER_UNAVAILABLE_CODE } from "@/api/lib/chat/provider-data-policy";
import {
  INCOMPLETE_STREAM_CODE,
  isOutputCeilingStopReport,
} from "@/api/lib/chat/provider-stream-contract";
import {
  CHAT_RUN_LOG_REFUSAL_KIND,
  ChatRunLogRefusedError,
} from "@/api/lib/chat/run-log-refusal";
import { ActionUnavailableError } from "@/api/lib/errors/action-unavailable-error";
import {
  HTTP_SERVER_ERROR_MIN,
  ModelDeadlineExceededError,
  ModelOutputIncompleteError,
  ModelOutputInvalidError,
  ModelOutputModeratedError,
  ModelRunUnfinishedError,
  PROVIDER_CALL_FAILURE_REASON,
  ProviderCallError,
  providerStatusKind,
} from "@/api/lib/errors/provider-call-error";
import {
  isProviderAccountOutOfCredit,
  isProviderModelUnavailable,
} from "@/api/lib/errors/provider-error-catalogue";
import {
  AIGenerationCancelledError,
  ChatEmptyCompletionError,
  ChatLoopDetectedError,
  DocumentTooLargeError,
  HandlerError,
} from "@/api/lib/errors/tagged-errors";
import type {
  ChatTerminalError,
  HandlerErrorStatusCode,
} from "@/api/lib/errors/tagged-errors";
import type { AwsExceptionName } from "@/api/lib/observability/failure";
import {
  NETWORK_ERROR_CODE_REASON,
  providerStatusFieldsOf,
  shadowGradeFields,
} from "@/api/lib/observability/failure";
import {
  readEvidence,
  readProviderStatus,
} from "@/api/lib/observability/failure-evidence";
import { providerErrorBodyOf } from "@/api/lib/observability/provider-error-reason";

export type { AIErrorKind };

// Derive transport recovery from the failure owner's policy. A refused
// connection or socket that never opened can indicate a bad endpoint, so it
// remains unknown unless the destination owner explicitly classifies it.
const TRANSIENT_PROVIDER_NETWORK_CODES = new Set(
  Object.entries(NETWORK_ERROR_CODE_REASON)
    .filter(([, reason]) => FAILURE_REASON_GRADE[reason] === "transient")
    .map(([code]) => code),
);

// The run error codes of a stream that ended before its terminal event: the
// provider stream contract's own, the one TanStack's adapters report
// themselves (TanStack/ai#1494), and the Gemini adapter's for a stream with
// no finish reason.
const INCOMPLETE_STREAM_CODES: ReadonlySet<string> = new Set([
  INCOMPLETE_STREAM_CODE,
  "incomplete-stream",
  "truncated-stream",
]);

/**
 * The run error codes of a prompt the provider blocked before the model
 * answered: the Gemini adapter ends such a stream with a run error whose code
 * is the response's `promptFeedback.blockReason`. Keyed by the SDK's own
 * enum, so a reason an SDK upgrade adds fails the typecheck until it is here.
 */
const GEMINI_PROMPT_BLOCK_REASONS = {
  BLOCKED_REASON_UNSPECIFIED: true,
  SAFETY: true,
  OTHER: true,
  BLOCKLIST: true,
  PROHIBITED_CONTENT: true,
  IMAGE_SAFETY: true,
  MODEL_ARMOR: true,
  JAILBREAK: true,
} as const satisfies Record<GeminiBlockedReason, true>;

// Own keys only, so a code named `toString` is no block reason.
const PROMPT_BLOCK_CODES: ReadonlySet<string> = new Set(
  Object.keys(GEMINI_PROMPT_BLOCK_REASONS),
);

/**
 * The run error code TanStack's OpenAI adapters end a response with when the
 * model answered with a refusal instead of an answer: the same outcome as
 * Anthropic's `refusal` stop, which the stop reason table reads as a
 * filtered finish.
 */
const MODEL_REFUSAL_CODE = "refusal";

/**
 * The run error codes a chat turn ends with when its own runtime, not a
 * provider, names why it stopped, by the kind each names: the computer a local
 * turn ran on (`local-run-chunks.ts`), the harness on it (every kind
 * `@stll/agent-engine` stream chunks map a harness failure to), or the turn's
 * delivery log (`ChatDeliveryError`).
 */
const RUNTIME_KIND_BY_CODE: ReadonlyMap<string, AIErrorKind> = new Map([
  ...HARNESS_FAILURE_KINDS.map((kind): [string, AIErrorKind] => [
    AI_FAILURE_CODES[kind],
    kind,
  ]),
  [AI_FAILURE_CODES.local_runner_unavailable, "local_runner_unavailable"],
  [AI_FAILURE_CODES.local_runner_disk_full, "local_runner_disk_full"],
  [AI_FAILURE_CODES.local_runner_lost, "local_runner_lost"],
  [AI_FAILURE_CODES.local_runner_turn_too_large, "local_runner_turn_too_large"],
  [AI_FAILURE_CODES.turn_too_large, "turn_too_large"],
  [AI_FAILURE_CODES.local_runner_not_reached, "local_runner_not_reached"],
  [AI_FAILURE_CODES.local_runner_relinked, "local_runner_relinked"],
  [AI_FAILURE_CODES.local_runner_turned_off, "local_runner_turned_off"],
  [AI_FAILURE_CODES.local_runner_unlinked, "local_runner_unlinked"],
  [AI_FAILURE_CODES.local_runner_access_ended, "local_runner_access_ended"],
  [AI_FAILURE_CODES.local_runner_restoring, "local_runner_restoring"],
  [
    AI_FAILURE_CODES.local_runner_folder_unavailable,
    "local_runner_folder_unavailable",
  ],
  [AI_FAILURE_CODES.local_runner_no_computer, "local_runner_no_computer"],
  [
    AI_FAILURE_CODES.local_runner_harness_unavailable,
    "local_runner_harness_unavailable",
  ],
  [
    AI_FAILURE_CODES.local_runner_model_unavailable,
    "local_runner_model_unavailable",
  ],
  [
    AI_FAILURE_CODES.local_runner_reasoning_effort_unavailable,
    "local_runner_reasoning_effort_unavailable",
  ],
  [
    AI_FAILURE_CODES.local_runner_folder_not_approved,
    "local_runner_folder_not_approved",
  ],
]);

/**
 * The run error codes TanStack's structured-output engine and its adapters
 * report for an answer that arrived but cannot be used, by what each means.
 * A cut-off answer is incomplete however it was noticed: the adapter saw the
 * output ceiling (`max_tokens`), or the JSON it produced stops mid-value and
 * does not parse (the adapter's `parse-error`, the engine's own
 * `structured-output-parse-failed`). A complete answer the schema rejects is
 * invalid. The output-ceiling stop itself is read by
 * `isOutputCeilingStopReport`, which also knows OpenAI's spelling.
 */
const STRUCTURED_OUTPUT_FAILURE_CODE_KIND = {
  "parse-error": "output_incomplete",
  "structured-output-parse-failed": "output_incomplete",
  "structured-output-validation-failed": "output_invalid",
} as const satisfies Record<string, AIErrorKind>;

// Own keys only, so a code named `toString` reads as unknown.
const STRUCTURED_OUTPUT_FAILURE_KIND_BY_CODE: ReadonlyMap<string, AIErrorKind> =
  new Map(Object.entries(STRUCTURED_OUTPUT_FAILURE_CODE_KIND));

const structuredOutputFailureKind = (
  error: Record<string, unknown>,
): AIErrorKind | null => {
  if (
    isOutputCeilingStopReport({
      code: error["code"],
      message: error["message"],
    })
  ) {
    return "output_incomplete";
  }
  const code = error["code"];
  return typeof code === "string"
    ? (STRUCTURED_OUTPUT_FAILURE_KIND_BY_CODE.get(code) ?? null)
    : null;
};

/**
 * The model-run failures this service names itself, by class. Total over the
 * classes, so a new named run failure is a compile-time decision here.
 */
const NAMED_RUN_FAILURE_KINDS = [
  [ModelOutputIncompleteError, "output_incomplete"],
  [ModelOutputInvalidError, "output_invalid"],
  [ModelOutputModeratedError, "output_moderated"],
  [ModelRunUnfinishedError, "provider_stream_incomplete"],
  [ModelDeadlineExceededError, "deadline_exceeded"],
] as const satisfies readonly (readonly [
  abstract new (...args: never) => Error,
  AIErrorKind,
])[];

const namedRunFailureKind = (error: unknown): AIErrorKind | null => {
  for (const [ErrorClass, kind] of NAMED_RUN_FAILURE_KINDS) {
    if (error instanceof ErrorClass) {
      return kind;
    }
  }
  return null;
};

// TanStack preserves these provider-owned response-body values when an adapter
// cannot preserve the numeric status itself (notably OpenAI's 401 response).
const PROVIDER_CREDENTIAL_REJECTION_MARKERS = new Set([
  "authentication_error",
  "invalid_api_key",
]);

const hasProviderCredentialRejectionMarker = (value: unknown): boolean =>
  typeof value === "string" && PROVIDER_CREDENTIAL_REJECTION_MARKERS.has(value);

type ProviderResponsePurpose = "classification" | "facts";

/** A classified provider error owns its kind; its response still owns the facts. */
const selectProviderResponse = (
  error: unknown,
  purpose: ProviderResponsePurpose,
) => {
  const seen = new Set<object>();
  let current = error;
  while (isNonNullObject(current) && !seen.has(current)) {
    seen.add(current);
    if (purpose === "classification" && current instanceof ProviderCallError) {
      return undefined;
    }
    const { status } = providerResponseEvidence(current);
    if (status !== undefined) {
      return { status: status.status, source: current };
    }
    current = errorCause(current);
  }
  return undefined;
};

export const providerFailureFacts = (error: unknown) => {
  const response = selectProviderResponse(error, "facts");
  if (response === undefined) {
    return undefined;
  }
  const isRetryable = response.source["isRetryable"];
  return {
    status: response.status,
    ...(typeof isRetryable === "boolean" ? { isRetryable } : {}),
  };
};

/** Read the upstream status through wrappers without using HandlerError's own status. */
export const providerStatusCode = (error: unknown): number | null =>
  providerFailureFacts(error)?.status ?? null;

const isProviderCredentialRejection = (error: unknown): boolean => {
  if (!isNonNullObject(error)) {
    return false;
  }

  if (
    hasProviderCredentialRejectionMarker(error["code"]) ||
    hasProviderCredentialRejectionMarker(error["type"])
  ) {
    return true;
  }

  const body = error["error"];
  return (
    isNonNullObject(body) &&
    (hasProviderCredentialRejectionMarker(body["code"]) ||
      hasProviderCredentialRejectionMarker(body["type"]))
  );
};

const AWS_FAULTS = new Set(["client", "server"]);

// Bedrock runtime exceptions named by the AWS SDK. The name decides where the
// status alone would mislead or is absent: an exception thrown in-band from a
// Converse event stream carries no HTTP status, and `ModelNotReadyException`
// answers 429 for a model that is still loading, not for exhausted quota.
// `AccessDeniedException` (403) keeps the provider-403 policy below: it is
// ambiguous between model access, region and account state. A
// `ValidationException` (400) describes this request, not a provider state.
// Both stay `unknown`, and their status is still logged.
const AWS_EXCEPTION_KINDS = {
  AccessDeniedException: "unknown",
  InternalServerException: "provider_unavailable",
  ModelNotReadyException: "provider_unavailable",
  ModelStreamErrorException: "provider_unavailable",
  ModelTimeoutException: "provider_unavailable",
  ResourceNotFoundException: "model_unavailable",
  ServiceQuotaExceededException: "quota_exhausted",
  ServiceUnavailableException: "provider_unavailable",
  ThrottlingException: "quota_exhausted",
  ValidationException: "unknown",
} as const satisfies Record<AwsExceptionName, AIErrorKind>;

const isAwsExceptionName = (name: unknown): name is AwsExceptionName =>
  typeof name === "string" && Object.hasOwn(AWS_EXCEPTION_KINDS, name);

// `$fault` marks an AWS SDK service exception; the name alone does not, since
// any error can be named `ThrottlingException`.
const awsExceptionKind = (error: unknown): AIErrorKind | null => {
  if (!isNonNullObject(error) || !AWS_FAULTS.has(String(error["$fault"]))) {
    return null;
  }
  const name = error["name"];
  return isAwsExceptionName(name) ? AWS_EXCEPTION_KINDS[name] : null;
};

/**
 * The provider's structured error body, recovered from a stream error message.
 *
 * An adapter forwards that body as the run error's `rawEvent` only when the SDK
 * exception exposes one. An exception that carries the status as a plain field
 * and stringifies the response body into its message arrives with neither
 * `rawEvent` nor `code`, so an error rebuilt from the event holds no status at
 * all, and every failure from that provider (quota, billing, retired model and
 * outage alike) falls to `unknown`. Recover the body from the message when the
 * message is one, and hand it to the classifier as the failure's cause.
 *
 * Read for classification only and never logged: a provider message can echo
 * request content.
 */
export const providerErrorBody = (
  message: string,
): Record<string, unknown> | undefined => {
  const trimmed = message.trimStart();
  // TanStack's OpenAI-compatible adapters prefix an in-stream HTTP error
  // rather than forwarding rawEvent. Only this complete envelope is accepted;
  // arbitrary prose containing JSON is not provider status evidence.
  const prefixed = /^got status: ([1-5]\d{2})\.\s*(\{[\s\S]*\})\s*$/u.exec(
    trimmed,
  );
  const body = prefixed?.[2] ?? trimmed;
  if (!body.startsWith("{")) {
    return undefined;
  }
  const parsed = Result.try((): unknown => JSON.parse(body));
  if (Result.isError(parsed) || !isNonNullObject(parsed.value)) {
    return undefined;
  }
  if (prefixed === null) {
    return parsed.value;
  }
  const status = parseIntegerToken(prefixed[1]);
  return Result.isError(status)
    ? undefined
    : { ...parsed.value, status: status.value };
};

// Both classification and status extraction normalize messages at this boundary.
const providerMessageBody = (error: unknown) =>
  error instanceof Error ? providerErrorBody(error.message) : undefined;

// Structured status owns the response. Only recover message evidence when it
// is absent, so classification and preserved facts cannot disagree.
const providerResponseEvidence = (error: unknown) => {
  const structuredStatus = readProviderStatus(error);
  if (structuredStatus !== undefined) {
    return { status: structuredStatus, credentialsRejected: false };
  }
  const body = providerMessageBody(error);
  return {
    status: readProviderStatus(body),
    credentialsRejected:
      isProviderCredentialRejection(error) ||
      isProviderCredentialRejection(body),
  };
};

const errorCause = (error: unknown): unknown => {
  if (!isNonNullObject(error)) {
    return undefined;
  }
  return error["cause"];
};

const someProviderErrorBody = (
  source: unknown,
  matches: (body: Record<string, unknown>) => boolean,
): boolean =>
  [
    providerErrorBodyOf(source),
    providerErrorBodyOf(providerMessageBody(source)),
  ].some((body) => body !== undefined && matches(body));

const providerResponseKind = (error: unknown): AIErrorKind | null => {
  const response = selectProviderResponse(error, "classification");
  const statusCode = response?.status ?? null;
  const { credentialsRejected } = providerResponseEvidence(error);
  if (response === undefined && !credentialsRejected) {
    return null;
  }
  if (response !== undefined) {
    const awsKind = awsExceptionKind(response.source);
    if (awsKind !== null) {
      return awsKind;
    }
  }
  // Only a provider status or explicit provider-owned credential marker
  // counts, which is what keeps a 401 this service raised itself out of
  // here: its curated copy would otherwise be replaced by the provider's.
  if (statusCode === null) {
    return credentialsRejected ? "provider_credentials_rejected" : "unknown";
  }
  // A 403 whose body names the model as the refused resource is the same
  // configuration state as a 404: the key cannot use the configured model.
  if (
    statusCode === 403 &&
    someProviderErrorBody(response?.source, isProviderModelUnavailable)
  ) {
    return "model_unavailable";
  }
  // A 403 also refuses a spending limit that is spent.
  if (
    statusCode === 403 &&
    someProviderErrorBody(response?.source, isProviderAccountOutOfCredit)
  ) {
    return "provider_billing";
  }
  return providerStatusKind(statusCode) ?? "unknown";
};

const classifyAIErrorInternal = (
  error: unknown,
  seen: Set<object>,
): AIErrorKind => {
  if (error instanceof ProviderCallError) {
    return error.kind;
  }
  if (isNonNullObject(error)) {
    if (seen.has(error)) {
      return "unknown";
    }
    seen.add(error);
  }

  if (
    isNonNullObject(error) &&
    error["code"] === MANAGED_PROVIDER_UNAVAILABLE_CODE
  ) {
    return "model_unavailable";
  }

  const namedKind = namedRunFailureKind(error);
  if (namedKind !== null) {
    return namedKind;
  }
  if (ChatRunLogRefusedError.is(error)) {
    return CHAT_RUN_LOG_REFUSAL_KIND[error.reason];
  }
  if (isNonNullObject(error)) {
    const structuredKind = structuredOutputFailureKind(error);
    if (structuredKind !== null) {
      return structuredKind;
    }
  }

  if (isNonNullObject(error) && typeof error["code"] === "string") {
    const runtimeKind = RUNTIME_KIND_BY_CODE.get(error["code"]);
    if (runtimeKind !== undefined) {
      return runtimeKind;
    }
    if (PROMPT_BLOCK_CODES.has(error["code"])) {
      return "prompt_blocked";
    }
    if (error["code"] === MODEL_REFUSAL_CODE) {
      return "output_moderated";
    }
  }
  if (ChatLoopDetectedError.is(error)) {
    return "loop_detected";
  }
  if (ChatEmptyCompletionError.is(error)) {
    return "empty_completion";
  }
  // A stream that stopped before its terminal event, named by the provider
  // stream contract or by the adapter itself.
  if (
    isNonNullObject(error) &&
    INCOMPLETE_STREAM_CODES.has(String(error["code"]))
  ) {
    return "provider_stream_incomplete";
  }
  // Finding a response is terminal even when its status has no mapped kind.
  // Otherwise a later cause can disagree with the status retained above.
  const providerKind = providerResponseKind(error);
  if (providerKind !== null) {
    return providerKind;
  }
  // An adapter can forward the provider's error body without its status. The
  // body still names an account out of credit, which only its owner can fix.
  const providerBody = providerErrorBodyOf(error);
  if (
    providerBody !== undefined &&
    isProviderAccountOutOfCredit(providerBody)
  ) {
    return "provider_billing";
  }
  // TanStack wraps provider RUN_ERROR events in a 502 HandlerError. Preserve a
  // recognised provider cause so a permanent provider response does not look
  // like a transient transport outage.
  if (HandlerError.is(error) && error.cause !== undefined) {
    const causeKind = classifyAIErrorInternal(error.cause, seen);
    if (causeKind !== "unknown") {
      return causeKind;
    }
  }
  const awsKind = awsExceptionKind(error);
  if (awsKind !== null) {
    return awsKind;
  }
  if (
    isNonNullObject(error) &&
    typeof error["code"] === "string" &&
    TRANSIENT_PROVIDER_NETWORK_CODES.has(error["code"])
  ) {
    return "provider_unavailable";
  }
  // Walk through any wrapper that carries the original provider error
  // on `cause` (e.g. our own `WorkflowIntegrationError`, or generic
  // `Error.cause` from a higher-level rethrow). Without this, callers
  // that pass a wrapped error get classified as `unknown` and miss the
  // mapped HTTP status / UX copy.
  const cause = errorCause(error);
  if (cause !== undefined) {
    return classifyAIErrorInternal(cause, seen);
  }
  return "unknown";
};

export const classifyAIError = (error: unknown): AIErrorKind =>
  classifyAIErrorInternal(error, new Set<object>());

/**
 * The provider HTTP status a failure carries, as fingerprint fields.
 *
 * `classifyAIError` names most provider failures from this status. Some
 * adapters preserve only an explicit provider-owned credential marker; those
 * are named without inventing a status. For an unknown failure, the status is
 * what separates "the provider answered with a status this code does not map"
 * from "the failure carried no status at all". A failure sink needs that
 * distinction: an adapter forwards the provider's structured error body as a
 * plain object rather than an `Error`, and `errorFingerprint` reduces any
 * non-`Error` to a bare `UnknownError`, leaving the two indistinguishable in
 * the log.
 *
 * The walk follows `cause` like `classifyAIError`'s: a status reached only
 * through a wrapper's `cause` is the same evidence, and reading just the
 * outer error would report nothing for the shapes the classifier looked
 * hardest at. It reads the shared failure snapshot, bounded at six levels
 * where the classifier is not; a status deeper than that is a chain no
 * provider adapter builds.
 *
 * An integer status is structural, so it ships under the same non-PII
 * contract as `error.class`. The body it was read from is never logged: a
 * provider message can echo request content. The key avoids the logger's
 * redaction regex so it survives `sanitizeLogAttributes`.
 */
export const providerStatusFields = (
  error: unknown,
): Record<string, string> => {
  const fields = providerStatusFieldsOf(readEvidence(error));
  return Object.keys(fields).length === 0
    ? fields
    : { ...fields, ...shadowGradeFields(error) };
};

// Total over `ChatTerminalError`, so a new terminal outcome cannot be added to
// that union without deciding how a failure sink grades it. Each guard is
// wrapped because `is` reads the class off its receiver.
const CHAT_TERMINAL_ERROR_GUARDS = {
  ChatEmptyCompletionError: (error: unknown) =>
    ChatEmptyCompletionError.is(error),
  ChatLoopDetectedError: (error: unknown) => ChatLoopDetectedError.is(error),
} as const satisfies Record<
  ChatTerminalError["_tag"],
  (error: unknown) => boolean
>;

const isChatTerminalError = (error: unknown): boolean =>
  Object.values(CHAT_TERMINAL_ERROR_GUARDS).some((is) => is(error));

// The generation helper reports a cancelled run as the 502 its callers answer
// with and records the outcome on the cause, so the tag is read one level down
// as well as at the top. The walk stops there: a cancellation is only this
// helper's own, and reading the whole chain would also name a run that failed
// on a provider error while a later cancellation was in flight.
const isCancelledGeneration = (error: unknown): boolean =>
  AIGenerationCancelledError.is(error) ||
  (HandlerError.is(error) && AIGenerationCancelledError.is(error.cause));

/**
 * Whether a failure is one this service anticipated, so a telemetry sink can
 * record it as an operational state rather than a defect.
 *
 * A named kind is anticipated by construction. So is a `HandlerError` below
 * 500: the AI stack raises those itself, with curated user-facing copy, for a
 * configuration state the caller can act on (no key for the role, 403; a
 * provider or model that does not serve it, 400). They are invisible to
 * `classifyAIError`, which names failures from provider HTTP statuses and
 * explicit provider-owned markers, and a status this service chose is neither:
 * such a refusal falls through to `unknown`, "a shape this code does not
 * anticipate", the exact opposite of what it is.
 *
 * A `ChatTerminalError` is invisible to the classifier for the same reason,
 * and carries no status at all to fall back on: the chat stream constructs it
 * for an outcome it models and recovers from, so it is anticipated whatever
 * kind it classifies as. `ChatLoopDetectedError` already reaches
 * `loop_detected`; without the union, its sibling empty completion would be
 * the one modelled outcome graded as a defect.
 *
 * The request layer already draws this line: `runSafeHandler` reports a
 * handler failure from 500 up and answers a 4xx as an ordinary response.
 *
 * A cancelled generation is the one self-raised outcome that line cannot
 * place. The generation helper rejects a run whose caller-supplied abort
 * signal fired, which is a deadline that caller set or a client that went
 * away, but it answers 502, so the status test reads it as a defect. It is
 * recognised by its cause instead, the tag the helper attaches for exactly
 * this, so the 502 the caller receives stays unchanged.
 */
export const isAnticipatedAIFailure = (
  error: unknown,
  kind: AIErrorKind,
): boolean =>
  kind !== "unknown" ||
  isChatTerminalError(error) ||
  isCancelledGeneration(error) ||
  (HandlerError.is(error) && error.status < HTTP_SERVER_ERROR_MIN);

// Whether the same request could succeed a moment later. A retry resends the
// whole request, so it is wasted on a failure only a person can fix.
const AI_FAILURE_CAN_CLEAR_ON_RETRY = {
  quota_exhausted: true,
  provider_billing: false,
  provider_credentials_rejected: false,
  model_unavailable: false,
  provider_unavailable: true,
  provider_stream_incomplete: true,
  output_incomplete: true,
  output_moderated: true,
  // The same request meets the same policy.
  prompt_blocked: false,
  output_invalid: true,
  deadline_exceeded: true,
  loop_detected: true,
  empty_completion: true,
  local_runner_needs_login: false,
  local_runner_limit_reached: false,
  local_runner_unavailable: true,
  local_runner_disk_full: false,
  local_runner_lost: true,
  local_runner_failed: true,
  local_runner_turn_too_large: false,
  turn_too_large: false,
  local_runner_not_reached: true,
  local_runner_relinked: true,
  local_runner_turned_off: false,
  local_runner_unlinked: false,
  local_runner_access_ended: false,
  local_runner_restoring: true,
  local_runner_folder_unavailable: false,
  local_runner_no_computer: false,
  local_runner_harness_unavailable: false,
  local_runner_model_unavailable: false,
  local_runner_reasoning_effort_unavailable: false,
  local_runner_approvals_unavailable: false,
  local_runner_permissions_not_kept: false,
  local_runner_permissions_changed: false,
  local_runner_folder_not_approved: false,
  local_runner_tools_unavailable: false,
  local_runner_actions_unchecked: false,
  local_runner_network_policy_unavailable: false,
  unknown: true,
} as const satisfies Record<AIErrorKind, boolean>;

// The provider refused this request as built, for example because it overflows
// the model's context window. No failure kind names these.
const REJECTED_REQUEST_STATUSES: ReadonlySet<number> = new Set([400, 413]);

/**
 * Whether a failed model request could succeed if sent again unchanged: the
 * one rule every caller that retries a model request applies.
 */
export const aiFailureCanClearOnRetry = (error: unknown): boolean => {
  const status = providerStatusCode(error);
  if (status !== null && REJECTED_REQUEST_STATUSES.has(status)) {
    return false;
  }
  return AI_FAILURE_CAN_CLEAR_ON_RETRY[classifyAIError(error)];
};

/**
 * The same judgement for a sink that holds no classified kind of its own.
 *
 * A best-effort side path (thread title, recap, suggested prompts) catches
 * whatever its generation threw and has only the error in hand, so pairing
 * the classifier with the guard at each such catch is the whole of the
 * decision. Without it those sinks fall back to "report everything", which
 * grades this module's anticipated outcomes — a provider quota refusal, a
 * deadline the caller itself set — as defects, the exact reading
 * {@link isAnticipatedAIFailure} exists to prevent.
 */
export const isUnanticipatedAIFailure = (error: unknown): boolean =>
  !isAnticipatedAIFailure(error, classifyAIError(error));

type AIHandlerErrorFallback = {
  status: HandlerErrorStatusCode;
  message: string;
};

// The failure reason each named kind is observed as. Total over the named
// kinds, so a new kind cannot ship without deciding how a sink grades it.
export const AI_ERROR_KIND_FAILURE_REASON = PROVIDER_CALL_FAILURE_REASON;

/**
 * Name a failure at the AI boundary, and classify it for every sink that
 * later observes it: the decision the classifier makes here, with its
 * unbounded walk, is the one a sink records, so a bare provider error and the
 * same error wrapped by `aiHandlerError` grade alike.
 */
/**
 * Grade a provider 400 that no kind names as a request this service built
 * and the provider refused (`provider_request_rejected`, a defect), rather
 * than leaving it unclassified. A kind already decided keeps its own grade.
 */
export const classifyRejectedProviderRequest = (
  error: unknown,
  kind: AIErrorKind,
): void => {
  if (
    kind === "unknown" &&
    typeof error === "object" &&
    error !== null &&
    providerStatusCode(error) === 400
  ) {
    classifyFailure(error, "provider_request_rejected");
  }
};

export const classifyAIBoundaryFailure = (
  error: unknown,
  /** A kind the caller read from more than the error, such as its model. */
  kind: AIErrorKind = classifyAIError(error),
): AIErrorKind => {
  if (kind !== "unknown" && typeof error === "object" && error !== null) {
    classifyFailure(error, AI_ERROR_KIND_FAILURE_REASON[kind]);
  }
  classifyRejectedProviderRequest(error, kind);
  return kind;
};

const aiKindHandlerError = (
  kind: AIErrorKind,
  error: unknown,
  fallback: AIHandlerErrorFallback,
): HandlerError => {
  const code = AI_FAILURE_CODES[kind];
  switch (kind) {
    case "quota_exhausted":
      return classifyFailure(
        new HandlerError({
          code,
          status: 429,
          message:
            "The AI provider's quota is exhausted. Try again shortly, or contact your workspace admin.",
          cause: error,
        }),
        AI_ERROR_KIND_FAILURE_REASON[kind],
      );
    case "provider_billing":
      return classifyFailure(
        new HandlerError({
          code,
          status: 402,
          message:
            "The AI provider reported a billing or credit problem. An administrator should check the provider account.",
          cause: error,
        }),
        AI_ERROR_KIND_FAILURE_REASON[kind],
      );
    case "provider_credentials_rejected":
      return classifyFailure(
        new HandlerError({
          code,
          status: 502,
          message:
            "The AI provider rejected the configured credentials. An administrator should check the provider API key in organization settings.",
          cause: error,
        }),
        AI_ERROR_KIND_FAILURE_REASON[kind],
      );
    case "model_unavailable":
      return classifyFailure(
        new HandlerError({
          code,
          status: 502,
          message:
            "The configured AI model is no longer available from the provider. An administrator should update the model in organization settings.",
          cause: error,
        }),
        AI_ERROR_KIND_FAILURE_REASON[kind],
      );
    case "provider_unavailable":
      return classifyFailure(
        new HandlerError({
          code,
          status: 502,
          message:
            "The AI provider is temporarily unavailable. Please try again in a moment.",
          cause: error,
        }),
        AI_ERROR_KIND_FAILURE_REASON[kind],
      );
    case "provider_stream_incomplete":
      return classifyFailure(
        new HandlerError({
          code,
          status: 502,
          message:
            "The AI model's reply was cut off before it finished. Please try again.",
          cause: error,
        }),
        AI_ERROR_KIND_FAILURE_REASON[kind],
      );
    case "output_incomplete":
      return classifyFailure(
        new HandlerError({
          code,
          status: 502,
          message:
            "The AI model's answer was cut off before it was complete. Please try again.",
          cause: error,
        }),
        AI_ERROR_KIND_FAILURE_REASON[kind],
      );
    case "output_invalid":
      return classifyFailure(
        new HandlerError({
          code,
          status: 502,
          message:
            "The AI model's answer did not have the expected structure. Please try again.",
          cause: error,
        }),
        AI_ERROR_KIND_FAILURE_REASON[kind],
      );
    case "output_moderated":
      return classifyFailure(
        new HandlerError({
          code,
          status: 502,
          message:
            "The AI provider stopped the answer under its content policy. Rephrase the request or choose another model.",
          cause: error,
        }),
        AI_ERROR_KIND_FAILURE_REASON[kind],
      );
    case "prompt_blocked":
      return classifyFailure(
        new HandlerError({
          code,
          status: 502,
          message:
            "The AI provider blocked this request under its content policy. Rephrase it or choose another model.",
          cause: error,
        }),
        AI_ERROR_KIND_FAILURE_REASON[kind],
      );
    case "deadline_exceeded":
      return classifyFailure(
        new HandlerError({
          code,
          status: 502,
          message:
            "The AI model did not answer in time. Please try again in a moment.",
          cause: error,
        }),
        AI_ERROR_KIND_FAILURE_REASON[kind],
      );
    case "loop_detected":
      return classifyFailure(
        new HandlerError({
          code,
          status: 502,
          message:
            "The AI model repeated the same work and could not recover. Please try again with a narrower request.",
          cause: error,
        }),
        AI_ERROR_KIND_FAILURE_REASON[kind],
      );
    case "empty_completion":
      return classifyFailure(
        new HandlerError({
          code,
          status: 502,
          message:
            "The AI model returned an empty reply. Please try again, or rephrase the request.",
          cause: error,
        }),
        AI_ERROR_KIND_FAILURE_REASON[kind],
      );
    // A computer's run and a turn's delivery limit end a chat turn. A request
    // whose computer gave no answer fails with an `ActionUnavailableError`,
    // which this never maps; the code still names the reason for whoever reads
    // one of the rest.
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
      return new HandlerError({ ...fallback, code, cause: error });
    default: {
      kind satisfies never;
      return panic(`Unhandled kind: ${String(kind)}`);
    }
  }
};

/**
 * Build a `HandlerError` for an AI provider failure.
 *
 * For known AI failure modes (quota, usage limits, transient
 * upstream outage) returns a typed error with an actionable
 * status + message, classified with the kind before it is wrapped: the
 * status answers the caller, the classification tells a failure sink what
 * happened. A provider 429 answered 429 is still an exhausted quota, not a
 * client error. For everything else, returns the caller's fallback so
 * unrelated bugs aren't masked as "AI unavailable"; a cancelled generation
 * keeps that fallback and is classified as cancelled.
 */
export const aiHandlerError = (
  error: unknown,
  fallback: AIHandlerErrorFallback,
): HandlerError => {
  // It already says what the member can do, which the fallback does not.
  if (error instanceof ActionUnavailableError) {
    return error;
  }
  // Raised before any model call, so no provider failure kind describes it.
  if (DocumentTooLargeError.is(error)) {
    return new HandlerError({
      code: DOCUMENT_TOO_LARGE_ERROR_CODE,
      status: 413,
      message: error.message,
      cause: error,
    });
  }
  const kind = classifyAIBoundaryFailure(error);
  const mapped = aiKindHandlerError(kind, error, fallback);
  const handlerError =
    error instanceof ProviderCallError
      ? new ProviderCallError({
          model: { provider: error.provider, keySource: error.keySource },
          status: mapped.status,
          code: error.code ?? AI_FAILURE_CODES[kind],
          kind: error.kind,
          requestId: error.requestId,
          providerDiagnostic: error.providerDiagnostic,
          retryAfterMs: error.retryAfterMs,
          facts:
            error.providerStatus === undefined
              ? undefined
              : {
                  status: error.providerStatus,
                  ...(isNonNullObject(error.cause) &&
                  typeof error.cause["isRetryable"] === "boolean"
                    ? { isRetryable: error.cause["isRetryable"] }
                    : {}),
                },
        })
      : mapped;
  if (kind !== "unknown") {
    return classifyFailure(handlerError, AI_ERROR_KIND_FAILURE_REASON[kind]);
  }
  // The fallback wraps the helper's cancelled 502, and a grader reads a brand
  // only at the failure node, so the wrapper carries the cancellation itself.
  return isCancelledGeneration(error)
    ? classifyFailure(handlerError, "generation_cancelled")
    : handlerError;
};

type AIErrorStatusBody = {
  status: HandlerErrorStatusCode;
  body:
    | {
        code: AIFailureCode;
        message: string;
        providerDiagnostic?: ProviderDiagnostic;
      }
    | Pick<
        ActionUnavailableError,
        "code" | "hint" | "message" | "retryable" | "retryAfterMs"
      >;
};

/**
 * Variant of `aiHandlerError` for handlers that build an HTTP core
 * `status()` response directly instead of returning `HandlerError`.
 * Returns `{ status, body }` so callers can spread it into
 * `status(status, body)`.
 */
export const aiErrorStatusBody = (
  error: unknown,
  fallback: { status: HandlerErrorStatusCode; message: string },
): AIErrorStatusBody => {
  const handlerError = aiHandlerError(error, fallback);
  // Its code may be none of the AI failure codes, and it knows when to retry.
  if (handlerError instanceof ActionUnavailableError) {
    const { code, hint, message, retryable, retryAfterMs, status } =
      handlerError;
    return { status, body: { code, message, hint, retryable, retryAfterMs } };
  }
  return {
    status: handlerError.status,
    body: {
      // A code the handler error already carries (a configuration refusal such
      // as the managed-provider one) is more precise than the classified kind.
      code: isAIFailureCode(handlerError.code)
        ? handlerError.code
        : AI_FAILURE_CODES[classifyAIError(error)],
      message: handlerError.message,
      ...(handlerError instanceof ProviderCallError &&
      handlerError.providerDiagnostic !== undefined
        ? { providerDiagnostic: handlerError.providerDiagnostic }
        : {}),
    },
  };
};
