/**
 * The failure emitter: one call observes a failure, and the owner decides the
 * record, its severity, whether it is captured, and what it counts.
 *
 * A sink passes a handle, never a severity. The handle's `legacy` pin keeps a
 * migrated site's log severity until data backs a change; the grade always
 * decides exception capture. The record is composed here, owned fields
 * last, so a context key can override neither the grade nor the identity.
 *
 * Returns nothing: retry, park and exit decisions keep their own predicates.
 */

import { Result } from "better-result";

import { registerIngestionFailureObserver } from "@stll/case-law-ingestion-core/ingestion-diagnostics-sink";
import {
  type ExceptionScope,
  type FailureGrade,
  type HandlerExceptionScope,
  type RequestExceptionScope,
  sanitizeQueryErrorText,
} from "@stll/errors";

import { captureObservedError } from "@/api/lib/analytics/capture";
import type {
  FailureGrading,
  FailureSink,
  OutputPolicy,
} from "@/api/lib/observability/failure";
import {
  errorFields,
  failureFields,
  failureSink,
  fingerprintDegradation,
  gradeFailure,
} from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import { failureOutputPolicy } from "@/api/lib/observability/failure-output-policy";
import {
  countFailureObservation,
  legacyChannelOf,
  reportEmitFailure,
} from "@/api/lib/observability/failure-shadow";
import type { LoggerAttributes } from "@/api/lib/observability/logger";
import { logger } from "@/api/lib/observability/logger";
import { ownedMessageOf } from "@/api/lib/observability/owned-message";
import { releaseFailureIdentity } from "@/api/lib/observability/release-failures";
import {
  getActiveRequest,
  getRequestContext,
  recordRequestFailure,
  requireRequestExceptionScope,
} from "@/api/lib/observability/request-context";
import { emitFailureMetric } from "@/api/lib/observability/request-metrics";

/**
 * Context keys a failure record may carry: correlation ids and reviewed,
 * bounded domain metadata. Closed, so a caller cannot attach a value the
 * review never saw; the lint rule and the type hold call sites to it, and the
 * runtime drops anything else and counts it.
 */
export const FAILURE_CONTEXT_KEYS = [
  "adapterKey",
  "decisionId",
  "documentId",
  "entityId",
  "eventId",
  "feature",
  "jobId",
  // Public corpus jurisdiction code.
  "jurisdiction",
  "method",
  "mode",
  "modelId",
  "operation",
  "organizationId",
  // What a read of stored data came to (`stored-ast-outcome.ts`): a closed
  // outcome name, never the data.
  "outcome",
  "parameterStoreReason",
  "phase",
  "queue",
  "requestId",
  "route",
  "runId",
  "source",
  "stage",
  "step",
  "threadId",
  "tool",
  "traceId",
  "userFileId",
  "versionId",
  // Stored vocabulary a reader did not declare (`block-type:sidebar`): parser
  // identifiers, each sanitized to an identifier by its owner.
  "vocabulary",
  "workspaceId",
] as const;

type FailureContextKey = (typeof FAILURE_CONTEXT_KEYS)[number];

export type FailureContext = Partial<Record<FailureContextKey, string>>;

const MAX_CONTEXT_VALUE_LENGTH = 128;

const FAILURE_CONTEXT_KEY_SET: ReadonlySet<string> = new Set(
  FAILURE_CONTEXT_KEYS,
);

type AcceptedContext = {
  readonly accepted: Record<string, string>;
  readonly rejected: number;
};

const acceptFailureContext = (
  ctx: Readonly<Record<string, unknown>> | undefined,
): AcceptedContext => {
  const accepted = new Map<string, string>();
  let rejected = 0;
  for (const [key, value] of Object.entries(ctx ?? {})) {
    if (
      FAILURE_CONTEXT_KEY_SET.has(key) &&
      typeof value === "string" &&
      value.length <= MAX_CONTEXT_VALUE_LENGTH
    ) {
      accepted.set(key, value);
    } else {
      rejected += 1;
    }
  }
  return { accepted: Object.fromEntries(accepted), rejected };
};

/**
 * Counts a failure record may carry beside its context, each as
 * `measure.<key>`. Closed like the context keys, and a value is a
 * non-negative safe integer, so a measure can carry a count and never text.
 */
const FAILURE_MEASURE_KEYS = [
  "astBlockIdentity",
  "astBlockRole",
  "astBlockType",
  "astHeadMatterOrder",
  "astInlineType",
  "parserVersion",
  // Parts of one file passed over for the same reason.
  "skippedParts",
] as const;

type FailureMeasureKey = (typeof FAILURE_MEASURE_KEYS)[number];

export type FailureMeasures = Partial<Record<FailureMeasureKey, number>>;

const FAILURE_MEASURE_KEY_SET: ReadonlySet<string> = new Set(
  FAILURE_MEASURE_KEYS,
);

type AcceptedMeasures = {
  readonly accepted: Record<string, number>;
  readonly rejected: number;
};

const acceptFailureMeasures = (
  measures: Readonly<Record<string, unknown>> | undefined,
): AcceptedMeasures => {
  const accepted = new Map<string, number>();
  let rejected = 0;
  for (const [key, value] of Object.entries(measures ?? {})) {
    if (
      FAILURE_MEASURE_KEY_SET.has(key) &&
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= 0
    ) {
      accepted.set(`measure.${key}`, value);
    } else {
      rejected += 1;
    }
  }
  return { accepted: Object.fromEntries(accepted), rejected };
};

type ResolvedPolicy = OutputPolicy & { readonly source: "grade" | "legacy" };

const resolvePolicy = (
  sink: FailureSink,
  grade: FailureGrade,
  escalation: "sustained" | undefined,
): ResolvedPolicy => {
  const policy = failureOutputPolicy(grade);
  if (sink.legacy !== undefined) {
    return {
      severity: sink.legacy.severity,
      capture: policy.capture && sink.legacy.capture,
      source: "legacy",
    };
  }
  const escalated =
    escalation !== undefined && policy.escalation === escalation;
  return {
    severity: escalated ? "ERROR" : policy.severity,
    capture: policy.capture,
    source: "grade",
  };
};

type ObserveFailureOptions = {
  readonly sink: FailureSink;
  readonly ctx?: FailureContext | undefined;
  readonly measures?: FailureMeasures | undefined;
  readonly escalation?: "sustained" | undefined;
} & (
  | {
      readonly request: Request;
      readonly scope: RequestExceptionScope | HandlerExceptionScope;
    }
  | { readonly request?: undefined; readonly scope?: ExceptionScope }
);

const requestFields = (onRequest: boolean): LoggerAttributes => {
  const requestId = onRequest ? getRequestContext()?.requestId : undefined;
  return requestId === undefined ? {} : { "request.id": requestId };
};

const observedStoreRequests = new WeakSet<object>();

const captureFailure = (
  error: unknown,
  options: Parameters<typeof captureObservedError>[1],
): void => {
  captureObservedError(error, options);
};

/**
 * `onRequest`: the failure belongs to the request in flight, so its record
 * carries the request id and the request keeps the observation for its
 * completion record. A request handle implies it.
 */
const observe = (
  error: unknown,
  options: ObserveFailureOptions,
  onRequest: boolean,
): void => {
  const { sink, ctx, request, escalation } = options;
  const evidence = readEvidence(error);
  const grading: FailureGrading = gradeFailure(evidence, sink, {
    requestAborted: request?.signal.aborted,
  });
  const requestContext = getRequestContext();
  if (
    grading.reason === "limiter_store_unavailable" &&
    requestContext !== undefined
  ) {
    if (observedStoreRequests.has(requestContext)) {
      return;
    }
    observedStoreRequests.add(requestContext);
  }
  const policy = resolvePolicy(sink, grading.grade, escalation);
  const context = acceptFailureContext(ctx);
  const measured = acceptFailureMeasures(options.measures);
  const rejectedContext = context.rejected + measured.rejected;
  const summary = ownedMessageOf(error);
  const attributes: LoggerAttributes = {
    ...context.accepted,
    ...measured.accepted,
    ...requestFields(onRequest),
    ...errorFields(evidence),
    ...(summary === undefined
      ? {}
      : { "cause.summary": sanitizeQueryErrorText(summary) }),
    ...failureFields(grading, sink, { error }),
    "failure.policy": sanitizeQueryErrorText(policy.source),
    ...(rejectedContext > 0 ? { "failure.ctx_rejected": rejectedContext } : {}),
  };

  if (onRequest || grading.reason === "limiter_store_unavailable") {
    recordRequestFailure({
      grade: grading.grade,
      reason: grading.reason,
      sink: sink.event,
    });
    if (grading.grade === "transient") {
      emitFailureMetric({ sink: sink.event, reason: grading.reason });
    }
  }
  countFailureObservation({
    sink,
    grading,
    channel: legacyChannelOf(policy),
    degradation: fingerprintDegradation(evidence),
    route: undefined,
    identity: releaseFailureIdentity(evidence),
  });

  if (policy.severity === "ERROR") {
    logger.error(sink.event, attributes);
  } else {
    logger.warn(sink.event, attributes);
  }
  if (policy.capture) {
    const capture = {
      scope: { type: "handler", handlerId: sink.event },
      fingerprintKey: `observe.${sink.event}`,
      context: context.accepted,
      observation: grading,
    } as const;
    const captureOptions =
      options.request !== undefined
        ? { ...capture, request: options.request, scope: options.scope }
        : {
            ...capture,
            scope: options.scope ?? capture.scope,
          };
    captureFailure(error, captureOptions);
  }
};

/**
 * Observe one failure through its sink handle. Never throws: a failure while
 * observing is reported through the plain logger and the caller carries on
 * with its own answer.
 */
export const observeFailure = (
  error: unknown,
  options: ObserveFailureOptions,
): void => {
  const observed = Result.try(() => {
    observe(error, options, options.request !== undefined);
  });
  if (Result.isError(observed)) {
    reportEmitFailure("observe", observed.error);
  }
};

/** Capture an already-counted unobserved answer through the failure owner. */
export const captureUnobservedAnswerFailure = (
  error: unknown,
  {
    context,
    observation,
    request,
    scope,
  }: {
    readonly context: Record<string, string>;
    readonly observation: FailureGrading;
    readonly request: Request;
    readonly scope: RequestExceptionScope | HandlerExceptionScope;
  },
): void => {
  captureFailure(error, {
    scope,
    fingerprintKey: "observability.unobservedServerError",
    request,
    context,
    observation,
  });
};

/**
 * Observe the cause of the answer the request in flight is about to send,
 * reading the request from its async scope instead of a handle. The record
 * carries the request id, and the completion record grades the answer by
 * this observation. Never throws, like {@link observeFailure}.
 *
 * Only the answer owner (`server-error-answer.ts`) calls this: the failure
 * an answer reports is the one it was chosen from.
 */
export const observeAnswerFailure = (
  error: unknown,
  {
    sink,
    ctx,
  }: { readonly sink: FailureSink; readonly ctx?: FailureContext | undefined },
): void => {
  const observed = Result.try(() => {
    const request = getActiveRequest();
    observe(
      error,
      request === undefined
        ? { sink, ctx }
        : {
            sink,
            ctx,
            request,
            scope: requireRequestExceptionScope(request),
          },
      true,
    );
  });
  if (Result.isError(observed)) {
    reportEmitFailure("observe", observed.error);
  }
};

const ingestionItemBuildFailed = failureSink({
  event: "case_law.ingestion.item_build_failed",
  expected: [],
});
const ingestionDetailFetchFailed = failureSink({
  event: "case_law.ingestion.detail_fetch_failed",
  expected: [],
});
const ingestionDetailParseFailed = failureSink({
  event: "case_law.ingestion.detail_parse_failed",
  expected: [],
});
const ingestionDocumentFetchFailed = failureSink({
  event: "case_law.ingestion.document_fetch_failed",
  expected: [],
});
const ingestionDocumentParseFailed = failureSink({
  event: "case_law.ingestion.document_parse_failed",
  expected: [],
});
const ingestionOtherFailed = failureSink({
  event: "case_law.ingestion.failure",
  expected: [],
});

const toFailureContext = (
  ctx: Readonly<Record<string, unknown>> | undefined,
): FailureContext | undefined => {
  if (ctx === undefined) {
    return undefined;
  }
  const entries: [FailureContextKey, string][] = [];
  for (const key of FAILURE_CONTEXT_KEYS) {
    const value = ctx[key];
    if (typeof value === "string") {
      entries.push([key, value]);
    }
  }
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
};

registerIngestionFailureObserver((error, { event, ctx }) => {
  const failureCtx = toFailureContext(ctx);
  switch (event) {
    case "case_law.ingestion.item_build_failed":
      observeFailure(error, {
        sink: ingestionItemBuildFailed,
        ctx: failureCtx,
      });
      break;
    case "case_law.ingestion.detail_fetch_failed":
      observeFailure(error, {
        sink: ingestionDetailFetchFailed,
        ctx: failureCtx,
      });
      break;
    case "case_law.ingestion.detail_parse_failed":
      observeFailure(error, {
        sink: ingestionDetailParseFailed,
        ctx: failureCtx,
      });
      break;
    case "case_law.ingestion.document_fetch_failed":
      observeFailure(error, {
        sink: ingestionDocumentFetchFailed,
        ctx: failureCtx,
      });
      break;
    case "case_law.ingestion.document_parse_failed":
      observeFailure(error, {
        sink: ingestionDocumentParseFailed,
        ctx: failureCtx,
      });
      break;
    default:
      observeFailure(error, {
        sink: ingestionOtherFailed,
        ctx: failureCtx,
      });
      break;
  }
});
