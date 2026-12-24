import { Result } from "better-result";

import { registerIngestionDiagnosticsSink } from "@stll/case-law-ingestion-core/ingestion-diagnostics-sink";
// parser-output-unchanged: Release attribution adds a service.version attribute to telemetry records; parsed ingestion records are unchanged.
import { setParserLogger } from "@stll/case-law-parsers/parser-logger";
import type { FailureGrade, FailureReason } from "@stll/errors";
import {
  FAILURE_GRADES,
  isFailureReason,
  isQueryErrorOutputKey,
  sanitizeErrorForOutput,
} from "@stll/errors";

import type { ErrorFingerprint } from "@/api/lib/errors/utils";
import { SENSITIVE_LOG_ATTRIBUTE_KEY_PATTERN } from "@/api/lib/observability/log-attribute-policy";
import { otlpLogExporter } from "@/api/lib/observability/otel";
import {
  LOG_SEVERITY_NUMBER,
  type LogAttributeValue,
  type LogSeverityNumber,
} from "@/api/lib/observability/otlp-log-exporter";
import { APP_VERSION, SERVICE_VERSION_KEY } from "@/api/lib/version";

// Denylist of attribute-key substrings whose values may carry document
// content, client-identifying text, PII, or credentials, none of which
// belong in telemetry for privileged legal data. This is defense-in-depth:
// the ideal is an allowlist of known-safe keys (or value-level scrubbing),
// but a denylist is safe to extend without risking a needed metric being
// dropped — provided each substring cannot collide with a benign key. The
// credential terms are deliberately specific (`api[_-]?key`, not bare
// `token`, which would also drop `tokenCount`/`inputTokens` usage metrics).
// `prompt` is likewise narrowed with a negative lookahead so prompt CONTENT
// keys (`prompt`, `promptText`, `systemPrompt`) are redacted while usage
// metrics (`promptTokens`, `prompt_tokens`, `promptTokenCount`) survive.
// The pattern itself lives in `log-attribute-policy.ts` so the lint rule that
// rejects such keys at the call site can pin the same one.
const SENSITIVE_ATTRIBUTE_KEY_PATTERN = SENSITIVE_LOG_ATTRIBUTE_KEY_PATTERN;

type LoggerAttributeValue = LogAttributeValue;

export type LoggerAttributes = Record<string, LoggerAttributeValue>;
type LoggerAttributeInput = Record<string, unknown>;

/** The request's graded failure, from the request's failure observation. */
type RequestLogFailure = {
  readonly grade: FailureGrade;
  readonly reason: FailureReason;
  /**
   * `grade`: the record's severity and capture follow the grade, so it is an
   * owned record. Without it the grade rides along in shadow.
   */
  readonly policy?: "grade" | undefined;
};

type RequestLogOptions = {
  clientAddressSource?: string | undefined;
  durationMs: number;
  errorFingerprint?: ErrorFingerprint | undefined;
  /** Why the HTTP layer refused the request (`malformed`, `not_found`, ...). */
  failureKind?: string | undefined;
  errorType?: string | undefined;
  failure?: RequestLogFailure | undefined;
  message: "request.completed" | "request.failed";
  method: string;
  /** Set for a browser's write that does not name its page's member. */
  pageMember?: "unnamed" | undefined;
  requestId?: string | undefined;
  route?: string | undefined;
  severity: "ERROR" | "INFO" | "WARN";
  statusCode: number;
};

// The failure classifier's own keys hold a closed vocabulary. A value outside
// it is not a grade, and free text riding under an owned key would be exactly
// the payload the key names were chosen to exclude.
const FAILURE_GRADE_KEYS: ReadonlySet<string> = new Set([
  "failure.grade",
  "failure.shadow_grade",
]);
const FAILURE_REASON_KEYS: ReadonlySet<string> = new Set([
  "failure.reason",
  "failure.shadow_reason",
]);

const isFailureGrade = (value: unknown): boolean =>
  FAILURE_GRADES.some((grade) => grade === value);

const isOwnedValueValid = (key: string, value: unknown): boolean => {
  if (FAILURE_GRADE_KEYS.has(key)) {
    return isFailureGrade(value);
  }
  if (FAILURE_REASON_KEYS.has(key)) {
    return isFailureReason(value);
  }
  return true;
};

const UNSERIALIZABLE_ATTRIBUTE = "[unserializable attribute]";

const outputAttributeValue = (
  value: unknown,
): LogAttributeValue | undefined => {
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    if (value.every((item: unknown) => typeof item === "string")) {
      return value;
    }
    if (value.every((item: unknown) => typeof item === "number")) {
      return value;
    }
    if (value.every((item: unknown) => typeof item === "boolean")) {
      return value;
    }
  }
  if (typeof value === "bigint") {
    return String(value);
  }
  if (value === undefined) {
    return undefined;
  }
  return Result.try(() => {
    const serialized: unknown = JSON.stringify(value, (key, item: unknown) => {
      if (SENSITIVE_ATTRIBUTE_KEY_PATTERN.test(key)) {
        return undefined;
      }
      return typeof item === "bigint" ? String(item) : item;
    });
    return typeof serialized === "string"
      ? serialized
      : UNSERIALIZABLE_ATTRIBUTE;
  }).unwrapOr(UNSERIALIZABLE_ATTRIBUTE);
};

const filterLogAttributes = ({
  attributes,
  queryFieldsDropped,
}: {
  attributes: unknown;
  queryFieldsDropped: number;
}): LoggerAttributes | undefined => {
  if (
    attributes === null ||
    typeof attributes !== "object" ||
    Array.isArray(attributes)
  ) {
    return undefined;
  }
  let dropped = queryFieldsDropped;
  const safeAttributes = new Map<string, LoggerAttributeValue>();
  for (const [key, value] of Object.entries(attributes)) {
    if (
      SENSITIVE_ATTRIBUTE_KEY_PATTERN.test(key) ||
      !isOwnedValueValid(key, value)
    ) {
      dropped += 1;
      continue;
    }
    const safeValue = outputAttributeValue(value);
    if (safeValue === undefined) {
      dropped += 1;
      continue;
    }
    safeAttributes.set(key, safeValue);
  }
  if (dropped > 0) {
    safeAttributes.set("log.attributes_dropped", dropped);
  }
  return Object.fromEntries(safeAttributes);
};

const queryFieldCount = (
  attributes: LoggerAttributeInput | undefined,
): number =>
  Result.try(
    () => Object.keys(attributes ?? {}).filter(isQueryErrorOutputKey).length,
  ).unwrapOr(0);

export const sanitizeLogAttributes = (
  attributes: LoggerAttributeInput | undefined,
): LoggerAttributes | undefined =>
  filterLogAttributes({
    attributes: sanitizeErrorForOutput(attributes),
    queryFieldsDropped: queryFieldCount(attributes),
  });

export type LogRecord = {
  readonly severityText: string;
  readonly message: string;
  readonly attributes: LoggerAttributes | undefined;
};

// Test seam: when set, every sanitized record goes here instead of to the
// OTLP exporter and the process streams, so a test reads what the real
// logger would have emitted (after attribute sanitization) without replacing
// the module.
let recordSink: ((record: LogRecord) => void) | null = null;

export const setLogSinkForTesting = (sink: (record: LogRecord) => void) => {
  recordSink = sink;
};

export const resetLogSinkForTesting = (): void => {
  recordSink = null;
};

const ERROR_ATTRIBUTE_PREFIX = "error.";
const OWNED_FAILURE_KEY = "failure.grade";
const UNOWNED_KEY = "observability.unowned";

/**
 * Mark a WARN or ERROR record that describes an error without a failure
 * grade: a sink the failure owner has not reached yet, countable from the
 * deployed log stream.
 */
const annotateUnowned = (
  severityNumber: LogSeverityNumber,
  attributes: LoggerAttributes | undefined,
): LoggerAttributes | undefined => {
  if (
    attributes === undefined ||
    severityNumber < LOG_SEVERITY_NUMBER.WARN ||
    Object.hasOwn(attributes, OWNED_FAILURE_KEY) ||
    !Object.keys(attributes).some((key) =>
      key.startsWith(ERROR_ATTRIBUTE_PREFIX),
    )
  ) {
    return attributes;
  }
  return { ...attributes, [UNOWNED_KEY]: true };
};

type OutputStream = "stderr" | "stdout";

/** Write a record that is already safe to emit to every sink. */
const write = ({
  attributes: safeAttributes,
  message: safeMessage,
  severityNumber,
  severityText,
  outputStream,
}: {
  attributes: LoggerAttributes | undefined;
  message: string;
  severityNumber: LogSeverityNumber;
  severityText: string;
  outputStream: OutputStream;
}): void => {
  if (recordSink !== null) {
    recordSink({
      severityText,
      message: safeMessage,
      attributes: safeAttributes,
    });
    return;
  }
  otlpLogExporter?.emit({
    attributes: safeAttributes,
    body: safeMessage,
    severityNumber,
    severityText,
  });

  // Backstop for every structured record above DEBUG. The OTLP export
  // above exports only when a deployment opts in (see `otel.ts`), so this
  // stream is the sink operational tooling can always rely on.
  //
  // Severity answers how bad a record is. It must not also decide whether
  // anyone can ever read it: an INFO or WARN record that reaches no sink is
  // indistinguishable from one that was never emitted, and a consumer built
  // on it silently measures nothing. This previously mirrored ERROR alone,
  // which made every structured non-error event invisible in the deployed
  // runtime while looking healthy in the source.
  //
  // Payload exposure is handled one layer down: `sanitizeLogAttributes`
  // drops payload- and credential-shaped keys from every record regardless
  // of severity, so severity was never what kept payloads out. DEBUG stays
  // unmirrored as the escape hatch for hot loops.
  //
  // The release rides on every line as the OTLP resource does on exported
  // records, after the attributes so no caller key can replace it: a failure
  // is attributable to a release without a deploy timeline.
  if (severityNumber >= LOG_SEVERITY_NUMBER.INFO) {
    process[outputStream].write(
      `${JSON.stringify({
        severity: severityText,
        message: safeMessage,
        ...safeAttributes,
        [SERVICE_VERSION_KEY]: APP_VERSION,
      })}\n`,
    );
  }
};

const emit = ({
  attributes,
  message,
  severityNumber,
  severityText,
  outputStream = "stderr",
}: {
  attributes: LoggerAttributeInput | undefined;
  message: string;
  severityNumber: LogSeverityNumber;
  severityText: string;
  outputStream?: OutputStream;
}): void => {
  const output = sanitizeErrorForOutput([message, attributes]);
  write({
    message:
      Array.isArray(output) && typeof output.at(0) === "string"
        ? String(output.at(0))
        : "[unreadable log]",
    attributes: annotateUnowned(
      severityNumber,
      filterLogAttributes({
        attributes: Array.isArray(output) ? output.at(1) : undefined,
        queryFieldsDropped: queryFieldCount(attributes),
      }),
    ),
    severityNumber,
    severityText,
    outputStream,
  });
};

const REQUEST_SEVERITY = {
  ERROR: LOG_SEVERITY_NUMBER.ERROR,
  INFO: LOG_SEVERITY_NUMBER.INFO,
  WARN: LOG_SEVERITY_NUMBER.WARN,
} as const;

/**
 * The request record. Its own fields are typed (a method, a route pattern,
 * numbers and closed vocabularies under fixed keys) and written as they are;
 * only what came from a thrown error, the fingerprint and the error type,
 * passes the scrub every free-form attribute passes. The request fields go
 * last, so no error-derived key can replace them.
 */
const emitRequest = ({
  clientAddressSource,
  durationMs,
  failureKind,
  errorFingerprint,
  errorType,
  failure,
  message,
  method,
  pageMember,
  requestId,
  route,
  severity,
  statusCode,
}: RequestLogOptions): void => {
  const errorAttributes =
    errorFingerprint === undefined && errorType === undefined
      ? undefined
      : sanitizeLogAttributes({
          ...errorFingerprint,
          ...(errorType === undefined ? {} : { "error.type": errorType }),
        });
  const severityNumber = REQUEST_SEVERITY[severity];
  write({
    message,
    severityNumber,
    severityText: severity,
    outputStream: "stdout",
    attributes: annotateUnowned(severityNumber, {
      ...errorAttributes,
      "http.method": method,
      "http.route": route ?? "unmatched",
      "http.status_code": statusCode,
      "request.duration_ms": durationMs,
      ...(failureKind === undefined
        ? {}
        : { "http.failure_kind": failureKind }),
      ...(requestId === undefined ? {} : { "request.id": requestId }),
      ...(clientAddressSource === undefined
        ? {}
        : { "client.address_source": clientAddressSource }),
      ...(pageMember === undefined ? {} : { "page.member": pageMember }),
      ...(failure === undefined
        ? {}
        : {
            "failure.grade": failure.grade,
            "failure.reason": failure.reason,
            ...(failure.policy === undefined
              ? { "failure.shadow": "true" }
              : { "failure.policy": failure.policy }),
          }),
    }),
  });
};

export const logger = {
  debug: (message: string, attributes?: LoggerAttributeInput) =>
    emit({
      message,
      attributes,
      severityNumber: LOG_SEVERITY_NUMBER.DEBUG,
      severityText: "DEBUG",
    }),
  info: (message: string, attributes?: LoggerAttributeInput) =>
    emit({
      message,
      attributes,
      severityNumber: LOG_SEVERITY_NUMBER.INFO,
      severityText: "INFO",
    }),
  warn: (message: string, attributes?: LoggerAttributeInput) =>
    emit({
      message,
      attributes,
      severityNumber: LOG_SEVERITY_NUMBER.WARN,
      severityText: "WARN",
    }),
  error: (message: string, attributes?: LoggerAttributeInput) =>
    emit({
      message,
      attributes,
      severityNumber: LOG_SEVERITY_NUMBER.ERROR,
      severityText: "ERROR",
    }),
  request: (options: RequestLogOptions) => emitRequest(options),
};

setParserLogger(logger);
registerIngestionDiagnosticsSink(logger);
