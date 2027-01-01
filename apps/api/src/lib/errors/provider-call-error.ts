import type { AIErrorKind, AIFailureCode } from "@stll/api-contract";
import { TimeoutError } from "@stll/concurrency/with-timeout";
import { declareFailureClass } from "@stll/errors";
import type { FailureReason } from "@stll/errors";

import { MANAGED_PROVIDER_UNAVAILABLE_CODE } from "@/api/lib/chat/provider-data-policy";
import {
  INCOMPLETE_STREAM_CODE,
  TRUNCATED_AT_OUTPUT_CEILING_CODE,
} from "@/api/lib/chat/provider-stream-contract";
import type { ResolvedTanStackTextModelInfo } from "@/api/lib/chat/tanstack-ai-model-info";
import type { RedactedProviderDiagnostic } from "@/api/lib/errors/redacted-provider-diagnostic";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { HandlerErrorStatusCode } from "@/api/lib/errors/tagged-errors";

export const PROVIDER_CALL_ERROR_MESSAGE = "AI provider request failed";

export const MODEL_RUN_ERROR_MESSAGE = "AI model run failed";

/** The `code` for a provider value outside Stella's own codes. */
export const PROVIDER_ERROR_CODE = "provider_error";

/**
 * The codes a provider call error carries to HTTP bodies and telemetry. A
 * provider SDK `code` is arbitrary text (a gateway or BYOK endpoint chooses
 * it), so only Stella's own codes and the output-ceiling stop, which callers
 * treat as terminal, keep their value; the kind already carries the
 * classification.
 */
const PROVIDER_CALL_ERROR_CODES = [
  MANAGED_PROVIDER_UNAVAILABLE_CODE,
  INCOMPLETE_STREAM_CODE,
  TRUNCATED_AT_OUTPUT_CEILING_CODE,
  PROVIDER_ERROR_CODE,
] as const;

export type ProviderCallErrorCode = (typeof PROVIDER_CALL_ERROR_CODES)[number];

const isProviderCallErrorCode = (code: string): code is ProviderCallErrorCode =>
  PROVIDER_CALL_ERROR_CODES.some((known) => known === code);

export const providerCallErrorCode = (
  code: string | undefined,
): ProviderCallErrorCode | undefined => {
  if (code === undefined) {
    return undefined;
  }
  return isProviderCallErrorCode(code) ? code : PROVIDER_ERROR_CODE;
};

type ProviderCallErrorOptions = {
  model: Pick<ResolvedTanStackTextModelInfo, "provider" | "keySource">;
  status: HandlerErrorStatusCode;
  code?: ProviderCallErrorCode | AIFailureCode | undefined;
  kind: AIErrorKind;
  facts?: { status: number; isRetryable?: boolean } | undefined;
  requestId?: string | undefined;
  providerDiagnostic?: RedactedProviderDiagnostic | undefined;
  /** How long the provider asked to wait before a retry, when it said. */
  retryAfterMs?: number | undefined;
};

const diagnostics = new WeakMap<
  ProviderCallError,
  RedactedProviderDiagnostic
>();

export const HTTP_SERVER_ERROR_MIN = 500;

/**
 * What a provider's HTTP status alone says about the failure, or null when it
 * names none. A 403 is ambiguous (permission, region, or account state).
 */
export const providerStatusKind = (status: number) => {
  switch (status) {
    // The provider rejected the credentials it was called with: the
    // configured key is missing, revoked, or expired. An administrator has
    // to fix it, so retrying won't help.
    case 401:
      return "provider_credentials_rejected";
    // The upstream account's billing or credit problem, distinct from this
    // service's own usage preflight, which refuses before the model call.
    case 402:
      return "provider_billing";
    // The provider no longer serves the configured model (retired or renamed
    // upstream): a config problem, not a transient outage.
    case 404:
      return "model_unavailable";
    case 429:
      return "quota_exhausted";
    default:
      return status >= HTTP_SERVER_ERROR_MIN ? "provider_unavailable" : null;
  }
};

// Every provider outcome owns a grade, including an unrecognized response.
export const PROVIDER_CALL_FAILURE_REASON = {
  quota_exhausted: "quota_exhausted",
  provider_billing: "provider_billing",
  provider_credentials_rejected: "provider_credentials_rejected",
  model_unavailable: "model_unavailable",
  provider_unavailable: "provider_unavailable",
  provider_stream_incomplete: "provider_stream_incomplete",
  output_incomplete: "model_output_incomplete",
  output_invalid: "model_output_invalid",
  output_moderated: "model_output_moderated",
  prompt_blocked: "provider_prompt_blocked",
  deadline_exceeded: "model_deadline_exceeded",
  loop_detected: "chat_loop_detected",
  empty_completion: "chat_empty_completion",
  local_runner_needs_login: "provider_credentials_rejected",
  local_runner_limit_reached: "quota_exhausted",
  local_runner_unavailable: "provider_unavailable",
  local_runner_disk_full: "provider_unavailable",
  local_runner_lost: "provider_unavailable",
  local_runner_failed: "provider_unavailable",
  local_runner_turn_too_large: "request_invalid",
  turn_too_large: "usage_limited",
  local_runner_not_reached: "provider_unavailable",
  local_runner_relinked: "provider_unavailable",
  local_runner_turned_off: "provider_unavailable",
  local_runner_unlinked: "provider_unavailable",
  local_runner_access_ended: "provider_unavailable",
  local_runner_restoring: "provider_unavailable",
  local_runner_folder_unavailable: "provider_unavailable",
  local_runner_no_computer: "provider_unavailable",
  local_runner_harness_unavailable: "provider_unavailable",
  local_runner_model_unavailable: "provider_unavailable",
  local_runner_reasoning_effort_unavailable: "provider_unavailable",
  local_runner_approvals_unavailable: "provider_unavailable",
  local_runner_permissions_not_kept: "provider_unavailable",
  local_runner_permissions_changed: "provider_unavailable",
  local_runner_folder_not_approved: "provider_unavailable",
  local_runner_tools_unavailable: "provider_unavailable",
  local_runner_actions_unchecked: "provider_unavailable",
  local_runner_network_policy_unavailable: "provider_unavailable",
  unknown: "unclassified",
} as const satisfies Record<AIErrorKind, FailureReason>;

export class ProviderCallError extends HandlerError {
  static {
    declareFailureClass(
      this,
      (error) => PROVIDER_CALL_FAILURE_REASON[error.kind],
    );
  }

  declare code?: ProviderCallErrorCode | AIFailureCode | undefined;
  readonly provider: ResolvedTanStackTextModelInfo["provider"];
  readonly keySource: ResolvedTanStackTextModelInfo["keySource"];
  readonly providerStatus: number | undefined;
  readonly requestId: string | undefined;
  readonly kind: AIErrorKind;
  override readonly retryAfterMs: number | undefined;

  get providerDiagnostic(): RedactedProviderDiagnostic | undefined {
    return diagnostics.get(this);
  }

  constructor({
    model,
    status,
    code,
    kind,
    facts,
    requestId,
    providerDiagnostic,
    retryAfterMs,
  }: ProviderCallErrorOptions) {
    const causeProp =
      facts === undefined
        ? {}
        : {
            cause: {
              status: facts.status,
              ...(facts.isRetryable === undefined
                ? {}
                : { isRetryable: facts.isRetryable }),
            },
          };
    super(
      retryAfterMs === undefined
        ? {
            message: PROVIDER_CALL_ERROR_MESSAGE,
            status,
            code: code ?? PROVIDER_ERROR_CODE,
            ...causeProp,
          }
        : {
            message: PROVIDER_CALL_ERROR_MESSAGE,
            status,
            code: code ?? PROVIDER_ERROR_CODE,
            retryable: true,
            retryAfterMs,
            ...causeProp,
          },
    );
    if (providerDiagnostic !== undefined) {
      diagnostics.set(this, providerDiagnostic);
    }
    this.name = "ProviderCallError";
    this.provider = model.provider;
    this.keySource = model.keySource;
    this.providerStatus = facts?.status;
    this.requestId = requestId;
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * How a model run ended, as a failure records it for telemetry. `finish` is
 * the finish the run was graded by (`unfinished` when the stream ended
 * without one), and `providerStopReason` the stop reason the provider
 * reported, when its table lists it (`provider-stop-reasons.ts`).
 */
export type ModelRunFinish = {
  finish:
    "content_filter" | "length" | "none" | "stop" | "tool_calls" | "unfinished";
  providerStopReason?: string | undefined;
};

type ModelRunErrorOptions = {
  model: Pick<ResolvedTanStackTextModelInfo, "provider" | "keySource">;
  /** The finish the run ended with, where one was observed. */
  finish?: ModelRunFinish | undefined;
};

/**
 * A model run that failed without a provider answer to name: the engine could
 * not parse or validate the structured output, or a library threw while the
 * run was in flight. Those messages quote model output, so the error owns a
 * fixed message and keeps no cause.
 */
export class ModelRunError extends HandlerError {
  readonly provider: ResolvedTanStackTextModelInfo["provider"];
  readonly keySource: ResolvedTanStackTextModelInfo["keySource"];
  readonly finish: ModelRunFinish | undefined;

  constructor(
    { model, finish }: ModelRunErrorOptions,
    message: string = MODEL_RUN_ERROR_MESSAGE,
  ) {
    super({ message, status: 502, code: PROVIDER_ERROR_CODE });
    this.name = "ModelRunError";
    this.provider = model.provider;
    this.keySource = model.keySource;
    this.finish = finish;
  }
}

export const MODEL_OUTPUT_INCOMPLETE_MESSAGE =
  "The AI model's answer was cut off before it was complete";

/**
 * The model's answer ended before it was whole: the run stopped at its output
 * budget (a `length` finish, a `max_tokens` stop), or the structured output it
 * produced was cut off and does not parse. Named rather than left a bare
 * `ModelRunError`, so every sink records it as the incomplete answer it is and
 * a caller can tell the user so.
 */
export class ModelOutputIncompleteError extends ModelRunError {
  static {
    declareFailureClass(this, "model_output_incomplete");
  }

  constructor(options: ModelRunErrorOptions) {
    super(options, MODEL_OUTPUT_INCOMPLETE_MESSAGE);
    this.name = "ModelOutputIncompleteError";
  }
}

const MODEL_OUTPUT_MODERATED_MESSAGE =
  "The AI provider stopped the answer under its content policy";

/**
 * The provider filtered the model's answer (a `content_filter` finish): the
 * provider's policy decision, not a fault of this service, and not an answer
 * a caller can use.
 */
export class ModelOutputModeratedError extends ModelRunError {
  static {
    declareFailureClass(this, "model_output_moderated");
  }

  constructor(options: ModelRunErrorOptions) {
    super(options, MODEL_OUTPUT_MODERATED_MESSAGE);
    this.name = "ModelOutputModeratedError";
  }
}

const MODEL_RUN_UNFINISHED_MESSAGE =
  "The AI model ended its run without an answer";

/**
 * A text run that ended without a finished answer: it stopped to call a tool
 * the run did not offer, its provider reported no finish, or its stream
 * closed before the finish. The provider stopped short of an answer, so it is
 * graded as an incomplete provider stream.
 */
export class ModelRunUnfinishedError extends ModelRunError {
  static {
    declareFailureClass(this, "provider_stream_incomplete");
  }

  constructor(options: ModelRunErrorOptions) {
    super(options, MODEL_RUN_UNFINISHED_MESSAGE);
    this.name = "ModelRunUnfinishedError";
  }
}

const MODEL_OUTPUT_INVALID_MESSAGE =
  "The AI model's answer did not match the requested structure";

/**
 * A complete structured answer the requested schema rejects. The schema's own
 * issue text can quote the answer, so like its parent it keeps a fixed
 * message and no cause.
 */
export class ModelOutputInvalidError extends ModelRunError {
  static {
    declareFailureClass(this, "model_output_invalid");
  }

  constructor(options: ModelRunErrorOptions) {
    super(options, MODEL_OUTPUT_INVALID_MESSAGE);
    this.name = "ModelOutputInvalidError";
  }
}

const MODEL_DEADLINE_EXCEEDED_MESSAGE =
  "The AI model did not answer within the time allowed";

/**
 * A run that outlived the deadline its caller set. Distinct from a
 * cancellation (the caller or its client went away): the provider was slower
 * than the budget, so the caller says so instead of reporting an abort. The
 * deadline bounds model resolution too, so a run that never reached a model
 * ends this way as well, and the error names no provider.
 */
export class ModelDeadlineExceededError extends HandlerError {
  /**
   * The deadline's length; undefined when a platform timer
   * (`AbortSignal.timeout`) set it, whose signal does not state it.
   */
  readonly deadlineMs: number | undefined;

  static {
    declareFailureClass(this, "model_deadline_exceeded");
  }

  constructor({
    cause,
    deadlineMs,
  }: {
    /** The timer's abort reason, which the runs it cut were aborted with. */
    cause?: unknown;
    deadlineMs: number | undefined;
  }) {
    super({
      message: MODEL_DEADLINE_EXCEEDED_MESSAGE,
      status: 502,
      code: "ai_deadline_exceeded",
      ...(cause === undefined ? {} : { cause }),
    });
    this.name = "ModelDeadlineExceededError";
    this.deadlineMs = deadlineMs;
  }
}

/**
 * The deadline a run's abort reason names, or null for any other abort (its
 * caller's cancellation). Both timers a run's signal can carry count: the
 * shared `withTimeout` (`TimeoutError`) and the platform's
 * `AbortSignal.timeout` (a `DOMException` named `TimeoutError`).
 */
export const deadlineCutOf = (
  reason: unknown,
): ModelDeadlineExceededError | null => {
  if (TimeoutError.is(reason)) {
    return new ModelDeadlineExceededError({
      cause: reason,
      deadlineMs: reason.timeoutMs,
    });
  }
  if (reason instanceof DOMException && reason.name === "TimeoutError") {
    return new ModelDeadlineExceededError({
      cause: reason,
      deadlineMs: undefined,
    });
  }
  return null;
};
