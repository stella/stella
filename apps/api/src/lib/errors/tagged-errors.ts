// parser-output-unchanged: ConcurrentModificationError moves to the shared errors package with the same tag and payload.
// parser-output-unchanged: AdapterFetchError moved to @stll/case-law-ingestion-core and re-exported unchanged; parsed records are identical.
// parser-output-unchanged: registers typed error fingerprint dimensions without changing error payloads or parser results.
// parser-output-unchanged: [pl-courts] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [pl-sn] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [pl-kio] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [pl-ncourt] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [at-courts] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [at-vfgh] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [at-vwgh] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [at-bvwg] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [at-lvwg] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [at-asylgh] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [at-ubas] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [at-uvs] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [at-verg] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [at-umse] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [at-bks] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [at-findok] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [eu-ecj] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [pl-kis] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [pl-uodo] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [pl-uokik] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: [us-courtlistener] ParseXmlError moved to its parser module; successful parser output is identical.
// parser-output-unchanged: FlowStepError moved here from the flow executor; parsers neither throw nor read it.
// parser-output-unchanged: HTTP 426 extends handoff response typing only; adapter stop kinds and parsed records are unchanged.
// parser-output-unchanged: optional clause provenance affects template refusals only; adapter stop kinds and parsed records are unchanged.
// parser-output-unchanged: adapter stop kinds and TimeoutError reexport preserve successful parsed records.
// parser-output-unchanged: AdapterFetchError is declared before its first use; the class and its stop kinds are identical.
// parser-output-unchanged: declared failure grades and refusal stop kinds affect failed operations only, preserving parsed records.
// parser-output-unchanged: a validation issue may name its refusal reason; parsed records are identical.
// parser-output-unchanged: a refusal may name unsaved document text; parsed records are identical.
// parser-output-unchanged: a refusal may count task links; parsed records are identical.
// parser-output-unchanged: a refusal may say whose saved text a deletion ends; parsed records are identical.
import { panic, TaggedError } from "better-result";

import type { ActionAdmissionRefusal } from "@stll/api-contract/action-admission";
import type {
  HandlerErrorAttachment,
  HandlerErrorClaim,
  HandlerErrorCode,
  HandlerErrorConfirmationDetail,
  HandlerErrorMatter,
  HandlerErrorMissingRequiredField,
  HandlerErrorStatusCode,
  HandlerErrorStepUp,
  HandlerErrorValidationIssue,
  SafeErrorBody,
} from "@stll/api-contract/handler-refusal";
import { declareFailureClass, declareFingerprintFields } from "@stll/errors";

export { FetchBoundaryError } from "@stll/errors";
export { ConcurrentModificationError } from "@stll/errors/concurrent-modification-error";
export {
  AdapterFetchError,
  ingestionStopKindOf,
} from "@stll/case-law-ingestion-core/adapter-fetch-error";
export { TimeoutError } from "@stll/concurrency/with-timeout";

export type {
  HandlerErrorStatusCode,
  GatewayErrorCode,
  HandlerErrorCode,
  HandlerErrorConfirmationDetail,
  HandlerErrorClaim,
  HandlerErrorStepUp,
  HandlerErrorMissingRequiredField,
  HandlerErrorMatter,
  HandlerErrorAttachment,
  HandlerErrorValidationIssue,
} from "@stll/api-contract/handler-refusal";

/**
 * Structured 402 usage-limit detail surfaced alongside the message so the
 * frontend renders an "x of y units left" modal without parsing the text.
 * Only the usage-limit preflight populates these; every other `HandlerError`
 * leaves them unset and `safeErrorBody` omits them.
 */
export type HandlerErrorUsageDetail = {
  reason: UsageLimitExceededReason;
  required: number;
  available: number;
};

// parser-output-unchanged: retry advice only shapes HTTP and capability error responses.
type HandlerErrorRetryAdvice =
  | { retryable: true; retryAfterMs: number }
  | { retryable?: boolean | undefined; retryAfterMs?: undefined };

type HandlerErrorBaseProps<
  TStatus extends HandlerErrorStatusCode = HandlerErrorStatusCode,
> = {
  code?: HandlerErrorCode | undefined;
  status: TStatus;
  message: string;
  /** Corrective action for agent and CLI clients; never requires parsing `message`. */
  hint?: string | undefined;
  clause?: SafeErrorBody["clause"];
  playbookType?: SafeErrorBody["playbookType"];
  documentTypeName?: SafeErrorBody["documentTypeName"];
  contactUrl?: ActionAdmissionRefusal["contactUrl"];
  /**
   * OAuth-style machine-readable error identifier (e.g. `login_required`,
   * `interaction_required`, `issuer_not_enabled`). Distinct from `code`
   * (the internal chat-transport vocabulary); surfaced verbatim on the
   * response body for agent clients that branch on the error.
   */
  error?: string | undefined;
  /** Step-up ceremony fields for an ID-JAG `interaction_required`. */
  claim?: HandlerErrorClaim | undefined;
  /** Top-level step-up handles paired with `claim` on `interaction_required`. */
  stepUp?: HandlerErrorStepUp | undefined;
  cause?: unknown;
  usage?: HandlerErrorUsageDetail | undefined;
  confirmation?: HandlerErrorConfirmationDetail | undefined;
  /** Every required field a rejected fill was missing, in full (path, label,
   *  input type, options) — not reduced to a message — so a client can
   *  render the right control per field and retry with all of them at once. */
  requiredFields?: HandlerErrorMissingRequiredField[] | undefined;
  /** Every input entry a validation rejection found fault with, by its dot
   *  path, so a caller can fix the exact entries it sent rather than parsing
   *  the summary message. */
  issues?: HandlerErrorValidationIssue[] | undefined;
  workspaceId?: string | undefined;
  /** The matters a refusal is about (`HandlerErrorMatter`), e.g. those a
   *  colleague cannot open. */
  matters?: HandlerErrorMatter[] | undefined;
  /** The files a request must choose between (`HandlerErrorAttachment`). */
  attachments?: HandlerErrorAttachment[] | undefined;
  /** The text a request would have removed (`HandlerErrorUnsavedText`). */
  unsavedText?: SafeErrorBody["unsavedText"] | undefined;
  /** The task links a move would remove (`HandlerErrorTaskLinks`). */
  taskLinks?: SafeErrorBody["taskLinks"] | undefined;
  /** What a move has no place for (`HandlerErrorDroppedColumns`). */
  droppedColumns?: SafeErrorBody["droppedColumns"] | undefined;
  /** Column options that conditions still use (`HandlerErrorOptionsInUse`). */
  optionsInUse?: SafeErrorBody["optionsInUse"] | undefined;
  /** The saved text a deletion would end (`EndingText`). */
  endingText?: SafeErrorBody["endingText"] | undefined;
  /** Why AI providers turned down a save (`SafeErrorBody`). */
  providerRefusals?: SafeErrorBody["providerRefusals"] | undefined;
  /** What a credit note could still credit (`HandlerErrorCreditLimit`). */
  creditLimit?: SafeErrorBody["creditLimit"] | undefined;
  existingInvoice?: SafeErrorBody["existingInvoice"] | undefined;
  blockedInvoiceDocuments?:
    SafeErrorBody["blockedInvoiceDocuments"] | undefined;
  blockedInvoiceNumbers?: SafeErrorBody["blockedInvoiceNumbers"] | undefined;
  retryable?: boolean | undefined;
  retryAfterMs?: number | undefined;
};

export type HandlerErrorProps<
  TStatus extends HandlerErrorStatusCode = HandlerErrorStatusCode,
> = HandlerErrorBaseProps<TStatus> &
  HandlerErrorRetryAdvice &
  // Gateway/availability statuses must state their semantics; the status alone
  // cannot distinguish an upstream outage from configuration or output defects.
  (
    | { status: Exclude<HandlerErrorStatusCode, 502 | 503> }
    | { code: HandlerErrorCode }
  );

// TaggedError(...) cannot reference the class type parameter in the base
// expression, so the base uses the wide props type and the subclass narrows
// `status` back down for callers.
export class HandlerError<
  TStatus extends HandlerErrorStatusCode = HandlerErrorStatusCode,
> extends TaggedError("HandlerError")<HandlerErrorBaseProps> {
  declare code?: HandlerErrorCode | undefined;
  declare status: TStatus;
  declare hint?: string | undefined;
  declare clause?: HandlerErrorProps["clause"];
  declare playbookType?: HandlerErrorProps["playbookType"];
  declare documentTypeName?: HandlerErrorProps["documentTypeName"];
  declare contactUrl?: string | undefined;
  declare retryable?: boolean | undefined;
  declare retryAfterMs?: number | undefined;
  declare usage?: HandlerErrorUsageDetail | undefined;
  declare confirmation?: HandlerErrorConfirmationDetail | undefined;
  declare error?: string | undefined;
  declare claim?: HandlerErrorClaim | undefined;
  declare stepUp?: HandlerErrorStepUp | undefined;
  declare requiredFields?: HandlerErrorMissingRequiredField[] | undefined;
  declare issues?: HandlerErrorValidationIssue[] | undefined;
  declare workspaceId?: string | undefined;
  declare matters?: HandlerErrorMatter[] | undefined;
  declare attachments?: HandlerErrorAttachment[] | undefined;
  declare unsavedText?: SafeErrorBody["unsavedText"] | undefined;
  declare taskLinks?: SafeErrorBody["taskLinks"] | undefined;
  declare droppedColumns?: SafeErrorBody["droppedColumns"] | undefined;
  declare optionsInUse?: SafeErrorBody["optionsInUse"] | undefined;
  declare endingText?: SafeErrorBody["endingText"] | undefined;
  declare providerRefusals?: SafeErrorBody["providerRefusals"] | undefined;
  declare creditLimit?: SafeErrorBody["creditLimit"] | undefined;
  declare existingInvoice?: SafeErrorBody["existingInvoice"] | undefined;
  declare blockedInvoiceDocuments?:
    SafeErrorBody["blockedInvoiceDocuments"] | undefined;
  declare blockedInvoiceNumbers?:
    SafeErrorBody["blockedInvoiceNumbers"] | undefined;

  constructor(props: HandlerErrorProps<TStatus>) {
    super(props);
    this.code = props.code;
    this.status = props.status;
    this.hint = props.hint;
    this.clause = props.clause;
    this.playbookType = props.playbookType;
    this.documentTypeName = props.documentTypeName;
    this.contactUrl = props.contactUrl;
    this.retryable = props.retryable;
    this.retryAfterMs = props.retryAfterMs;
    this.usage = props.usage;
    this.confirmation = props.confirmation;
    this.error = props.error;
    this.claim = props.claim;
    this.stepUp = props.stepUp;
    this.requiredFields = props.requiredFields;
    this.issues = props.issues;
    this.workspaceId = props.workspaceId;
    this.matters = props.matters;
    this.attachments = props.attachments;
    this.unsavedText = props.unsavedText;
    this.taskLinks = props.taskLinks;
    this.droppedColumns = props.droppedColumns;
    this.optionsInUse = props.optionsInUse;
    this.endingText = props.endingText;
    this.providerRefusals = props.providerRefusals;
    this.creditLimit = props.creditLimit;
    if (props.existingInvoice !== undefined) {
      this.existingInvoice = props.existingInvoice;
    }
    if (props.blockedInvoiceDocuments !== undefined) {
      this.blockedInvoiceDocuments = props.blockedInvoiceDocuments;
    }
    if (props.blockedInvoiceNumbers !== undefined) {
      this.blockedInvoiceNumbers = props.blockedInvoiceNumbers;
    }
  }
}

/** Expected step-execution failure (bad AI output, doc-compile error, etc). */
export class FlowStepError extends TaggedError("FlowStepError")<{
  message: string;
  cause?: unknown;
}> {}

export class DatabaseError extends TaggedError("DatabaseError")<{
  code?: string | undefined;
  message: string;
  cause?: unknown;
}> {}

/**
 * A row-level security denial. Answered as a client outcome, observed as a
 * defect: RLS is the last isolation guard, so a request that reaches it is a
 * fault in the query above it.
 */
export class DatabaseRlsError extends TaggedError("DatabaseRlsError")<{
  code?: string;
  message: string;
  cause?: unknown;
}> {
  static {
    declareFailureClass(this, "rls_denied");
  }
}

export class Unreachable extends TaggedError("Unreachable")<{
  message: string;
}> {}

export const unreachable = (message: string): never => panic(message);

export class ConfigurationError extends TaggedError("ConfigurationError")<{
  message: string;
  cause?: unknown;
}> {}

export class TelemetryError extends TaggedError("TelemetryError")<{
  /** Stable outcome code; it becomes `error.code`, so it splits the issue. */
  code?: string | undefined;
  message: string;
  cause?: unknown;
}> {}

const USAGE_LIMIT_EXCEEDED_REASONS = [
  "no_entitlement",
  "usage_limit_exceeded",
  "entitlement_inactive",
] as const;

export type UsageLimitExceededReason =
  (typeof USAGE_LIMIT_EXCEEDED_REASONS)[number];

export class UsageLimitExceededError extends TaggedError(
  "UsageLimitExceededError",
)<{
  message: string;
  required: number;
  available: number;
  reason: UsageLimitExceededReason;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

export class HealthCheckError extends TaggedError("HealthCheckError")<{
  message: string;
  cause?: unknown;
}> {}

/**
 * A Redis client was closed while a caller was waiting for it to connect.
 * The caller must not be handed that client: it belongs to a shutdown that
 * has already run, and the next caller builds a fresh one.
 */
export class RedisClientClosedError extends TaggedError(
  "RedisClientClosedError",
)<{
  message: string;
}> {}

/**
 * A legal-corpus object could not be read and the row carries no Postgres
 * copy to serve instead. Under canonical corpus storage (or after a column
 * trim) the object *is* the document, so an object-storage outage has to
 * surface as a failure rather than an empty body.
 */
/*
 * The public decision read is the one caller that contains this rather
 * than propagating it: it can answer "the document is not readable right
 * now" (`documentPending`) without claiming the decision has no body, so
 * failing there would drop the metadata, citations and case number for a
 * decision the reader could still recognise and cite. Every other caller
 * has no such third answer and must keep failing.
 */
export class CorpusPayloadUnavailableError extends TaggedError(
  "CorpusPayloadUnavailableError",
)<{
  message: string;
  documentId: string;
  key: string;
  cause?: unknown;
}> {}

/** Which field of a publisher's row the corpus refused, and why. */
export const UNPERSISTABLE_DECISION_FIELDS = {
  IDENTIFIER: "identifier",
  IDENTIFIER_COUNT: "identifier-count",
  CASE_NUMBER_LENGTH: "case-number-length",
  COURT_LENGTH: "court-length",
  SEARCH_CANDIDATE_BYTES: "search-candidate-bytes",
  SOURCE_DOCUMENT_ID: "source-document-id",
  SOURCE_DOCUMENT_ID_LENGTH: "source-document-id-length",
  VALUE_LIST: "value-list",
  JUDGE_NAME: "judge-name",
  COURT_CODE: "court-code",
  PUBLISHER_CITATIONS: "publisher-citations",
  PRIMARY_REFERENCE_TYPE: "primary-reference-type",
  SUPPLEMENT: "supplement",
  FALLBACK_IDENTITY: "fallback-identity",
  HELD_DECISION_ATTACHMENT: "held-decision-attachment",
} as const;

export type UnpersistableDecisionField =
  (typeof UNPERSISTABLE_DECISION_FIELDS)[keyof typeof UNPERSISTABLE_DECISION_FIELDS];

/**
 * A publisher's row carries a field the corpus cannot store: an identifier
 * past the stored length or with no visible content, more identifiers than
 * one decision may hold, a document identity that does not survive
 * sanitization, a list-valued field sent in a shape that is not a list, a
 * judge name, court code or citation list sent in a shape the publisher does
 * not state, a primary reference type outside the closed list, a missing
 * document identity or a supplement where the jurisdiction's identity policy
 * requires or forbids one.
 *
 * Tagged, because this is the ingestion boundary's own refusal and callers
 * act on it. The reconciliation engine parks a failed item under
 * `errorTag(error)`, and a bare `TypeError` there names the JavaScript
 * operation rather than the decision: every such park read as "TypeError",
 * which is indistinguishable from a helper dereferencing undefined.
 */
export class UnpersistableDecisionFieldError extends TaggedError(
  "UnpersistableDecisionFieldError",
)<{
  message: string;
  field: UnpersistableDecisionField;
}> {}

/**
 * Why a packed member is not served: its payload was erased, or its status
 * could not be read, so the read refuses it the same way until it can be.
 */
export type CorpusMemberRefusal = "erased" | "status-unread";

/**
 * The address named a member of a pack that is not served: its payload has
 * been erased, or the read could not learn whether it has. The bytes may
 * still sit inside the pack until it is rewritten; no reader serves them, and
 * no reader degrades to another copy of them either. Only an erased member
 * stays refused; an unread status may answer on the next read.
 */
export class CorpusMemberTombstonedError extends TaggedError(
  "CorpusMemberTombstonedError",
)<{
  message: string;
  location: string;
  refusal: CorpusMemberRefusal;
}> {}

/**
 * A packed member's bytes do not hash to the digest its address records: the
 * pack was rewritten under a live pointer, or the range read returned the
 * wrong bytes. Either way the payload is not what the row says it is, so it
 * is refused rather than parsed.
 */
export class CorpusMemberDigestMismatchError extends TaggedError(
  "CorpusMemberDigestMismatchError",
)<{
  message: string;
  location: string;
  digest: string;
}> {}

/**
 * A stored document AST was served other than as written: degraded without
 * loss (vocabulary this reader does not declare, repeated identities, head
 * matter after the body; see `persistedAstDegradations`) or stored without
 * structure. Telemetry only, so the row stays visible until a reparse
 * repairs it; `reportStoredAstOutcome` in `stored-ast-outcome.ts` is its one
 * reporter, and the record it writes carries the counts, never the content.
 */
export class StoredAstDegradedError extends TaggedError(
  "StoredAstDegradedError",
)<{
  message: string;
  outcome: "degraded" | "structureless";
}> {}

export const STORED_CORPUS_VALIDATION_CODE = "stored_corpus_invalid";

/** Stored JSON failed its reader contract; contains diagnostics only, never payloads. */
export class StoredCorpusValidationError extends TaggedError(
  "StoredCorpusValidationError",
)<{
  message: string;
  code: typeof STORED_CORPUS_VALIDATION_CODE;
  paths: readonly string[];
}> {}

/** Validation/domain-layer errors: no valid inputs, invalid config. */
export class WorkflowValidationError extends TaggedError(
  "WorkflowValidationError",
)<{
  message: string;
}> {}

/** Chat validation failure for tool inputs, outputs, or messages. */
export class ChatToolValidationError extends TaggedError(
  "ChatToolValidationError",
)<{
  message: string;
  cause?: unknown;
}> {}

/**
 * Failure classes a chat tool error carries, driving orchestrator policy and
 * model guidance instead of relying on the model to parse prose:
 *  - `server-defect`: a Stella bug (backstop refusal, DB failure, broken
 *    invariant). The orchestrator refuses to re-dispatch the identical
 *    tool+args for the rest of the turn; retrying cannot help.
 *  - `invalid-input`: the call's arguments are wrong, conflict with current
 *    state, or target an object that cannot accept the operation (read-only);
 *    the model should correct the call.
 *  - `not-found`: the referenced object does not exist or is not accessible.
 *  - `unavailable`: the tool, feature, or permission is off on this surface or
 *    deployment; no argument change helps.
 *  - `limit`: a domain limit or entitlement was hit; the identical call will
 *    not succeed, a smaller/different one might.
 *  - `transient`: an external dependency failed, or the target is not ready
 *    yet or changed during the call; a retry may succeed.
 */
export const CHAT_TOOL_ERROR_KINDS = [
  "server-defect",
  "invalid-input",
  "not-found",
  "unavailable",
  "limit",
  "transient",
] as const;

export type ChatToolErrorKind = (typeof CHAT_TOOL_ERROR_KINDS)[number];

/** Chat tool execution failure. `kind` is required so every construction site
 * records an explicit retry-policy decision; see `CHAT_TOOL_ERROR_KINDS`. */
export class ChatToolError extends TaggedError("ChatToolError")<{
  kind: ChatToolErrorKind;
  message: string;
  cause?: unknown;
}> {}

/**
 * Chat stream finished with finish_reason=stop and zero output
 * tokens. Observed with small Gemini variants (notably 2.5-flash-lite)
 * on cached prefix replays. Surfaced as a tagged error for telemetry
 * so we can track which models cause it.
 */
export class ChatEmptyCompletionError extends TaggedError(
  "ChatEmptyCompletionError",
)<{
  message: string;
}> {
  static {
    declareFailureClass(this, "chat_empty_completion");
  }
}

/** Chat agent looped past the recovery budget. */
export class ChatLoopDetectedError extends TaggedError(
  "ChatLoopDetectedError",
)<{
  message: string;
}> {
  static {
    declareFailureClass(this, "chat_loop_detected");
  }
}

/**
 * Terminal outcomes the chat stream raises itself when a model attempt yields
 * no usable assistant turn: an outcome it models, not a shape it failed to
 * anticipate (an empty completion is even retried on the fallback model). A
 * consumer that grades a failure has to treat the whole union that way; see
 * `isAnticipatedAIFailure`.
 */
export type ChatTerminalError =
  ChatEmptyCompletionError | ChatLoopDetectedError;

/**
 * A text generation ended because the abort signal its caller passed fired:
 * a deadline that caller set, or a client that went away mid-request.
 *
 * Carried as the `cause` of the 502 the generation helper answers with, so
 * the outcome stays identifiable after the status has been chosen. The status
 * cannot carry it: a caller-requested cancellation is an outcome the AI stack
 * models, but it is reported from 500 up, which is where a failure sink
 * otherwise reads "a shape this code did not anticipate".
 */
export class AIGenerationCancelledError extends TaggedError(
  "AIGenerationCancelledError",
)<{
  message: string;
  /** The reason the caller's signal was aborted with. */
  cause?: unknown;
}> {
  static {
    declareFailureClass(this, "generation_cancelled");
  }
}

/** Sandbox execution failure: transpile, runtime, limit, or marshalling. */
export class SandboxError extends TaggedError("SandboxError")<{
  reason:
    | "transpile"
    | "forbidden-syntax"
    | "runtime"
    | "timeout"
    | "memory"
    | "host-call-limit"
    | "return-too-large"
    | "non-serialisable-return"
    // The script called something that is not a script function: a direct
    // tool, an unavailable tool, or a misspelled function. The message names
    // the call to make instead.
    | "not-a-script-function"
    // Too many scripts run already; the same script may be sent again later.
    | "busy"
    // The caller stopped the run.
    | "cancelled"
    // The script process could not be started.
    | "unavailable";
  message: string;
  /**
   * Console output captured before the failure, so callers can surface the
   * partial progress a failed run already made. Absent for failures that
   * happen before execution starts (transpile, forbidden-syntax).
   */
  logs?: readonly string[];
  cause?: unknown;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

/** Integration-layer errors: AI failures, parse failures, external I/O. */
export class WorkflowIntegrationError extends TaggedError(
  "WorkflowIntegrationError",
)<{
  message: string;
  cause?: unknown;
}> {}

/** The documents of one request cannot fit its model, even trimmed. */
export class DocumentTooLargeError extends TaggedError(
  "DocumentTooLargeError",
)<{
  message: string;
  budgetBytes: number;
}> {}

/**
 * One source made no progress for a sustained run of ingestion cycles.
 * Captured once per stall episode; the per-cycle record lives in the
 * ingestion-events table and the structured logs.
 *
 * `code` carries the adapter key: capture suppression and issue grouping key
 * on class/code/frame and deliberately ignore context, so without it two
 * sources stalling inside one suppression window would collapse into a
 * single event while each loop's once-per-episode latch is already set,
 * leaving the second stall with no exception at all.
 */
export class IngestionStallError extends TaggedError("IngestionStallError")<{
  message: string;
  adapterKey: string;
  code: string;
  noProgressCycles: number;
}> {}

export const SUBPROCESS_TERMINATION_REASON = {
  timeout: "timeout",
  cancelled: "cancelled",
  crashed: "crashed",
  external: "external",
  /**
   * The parent killed the worker past its resident-memory ceiling, or when
   * its memory could no longer be read, so the ceiling could not be held.
   */
  memory: "memory",
} as const;

export type SubprocessTerminationReason =
  (typeof SUBPROCESS_TERMINATION_REASON)[keyof typeof SUBPROCESS_TERMINATION_REASON];

type SubprocessTermination = {
  reason: SubprocessTerminationReason;
  signalCode: string;
};

/** Subprocess execution failure. */
export class SubprocessError extends TaggedError("SubprocessError")<{
  message: string;
  exitCode: number | null;
  termination: SubprocessTermination | null;
  /** True when the worker had started and was actively processing the request. */
  workerStarted?: boolean | undefined;
  cause?: unknown;
}> {
  static {
    declareFingerprintFields(this, ["termination.reason"]);
  }

  /**
   * How the process ended, as a token the failure log keeps (`exit_1`,
   * `timeout_SIGKILL`); the message, which carries stderr, never reaches a
   * sink. `no_exit` is a failure before an exit was observed (a pipe error,
   * output past its bound), whose cause is chained; `invalid_output` is a
   * worker that exited cleanly with an answer its caller could not parse.
   */
  get code(): string {
    if (this.termination !== null) {
      return `${this.termination.reason}_${this.termination.signalCode}`;
    }
    if (this.exitCode === null) {
      return "no_exit";
    }
    return this.exitCode === 0 ? "invalid_output" : `exit_${this.exitCode}`;
  }
}

export type ExtractionWorkerTermination = {
  reason: SubprocessTerminationReason;
  signalCode: string;
};

export const EXTRACTION_WORKER_ERROR_CODE = {
  cancelled: "worker_cancelled",
  crashed: "worker_crashed",
  external: "worker_externally_terminated",
  memory: "worker_memory_exceeded",
  parser: "parser_failed",
  timeout: "worker_timeout",
  /**
   * The worker never started, or its pipe broke before it ended: nothing is
   * known about the file it was given.
   */
  unobserved: "worker_exit_unobserved",
} as const;

export type ExtractionWorkerErrorCode =
  (typeof EXTRACTION_WORKER_ERROR_CODE)[keyof typeof EXTRACTION_WORKER_ERROR_CODE];

const EXTRACTION_WORKER_TERMINATION_ERROR_CODE = {
  [SUBPROCESS_TERMINATION_REASON.cancelled]:
    EXTRACTION_WORKER_ERROR_CODE.cancelled,
  [SUBPROCESS_TERMINATION_REASON.crashed]: EXTRACTION_WORKER_ERROR_CODE.crashed,
  [SUBPROCESS_TERMINATION_REASON.external]:
    EXTRACTION_WORKER_ERROR_CODE.external,
  [SUBPROCESS_TERMINATION_REASON.memory]: EXTRACTION_WORKER_ERROR_CODE.memory,
  [SUBPROCESS_TERMINATION_REASON.timeout]: EXTRACTION_WORKER_ERROR_CODE.timeout,
} as const satisfies Record<
  SubprocessTerminationReason,
  ExtractionWorkerErrorCode
>;

/** `parser_failed` only when the worker ended by itself and reported so. */
export const extractionWorkerErrorCode = ({
  exitCode,
  termination,
}: {
  exitCode: number | null;
  termination: ExtractionWorkerTermination | null;
}): ExtractionWorkerErrorCode => {
  if (termination !== null) {
    return EXTRACTION_WORKER_TERMINATION_ERROR_CODE[termination.reason];
  }
  return exitCode === null
    ? EXTRACTION_WORKER_ERROR_CODE.unobserved
    : EXTRACTION_WORKER_ERROR_CODE.parser;
};

/** File content extraction failure. */
export class ExtractionWorkerError extends TaggedError(
  "ExtractionWorkerError",
)<{
  code: ExtractionWorkerErrorCode;
  message: string;
  exitCode: number | null;
  mimeType: string;
  sizeBytes: number;
  termination: ExtractionWorkerTermination | null;
  /** Parser error class recovered from worker stderr; null for termination. */
  workerErrorClass: string | null;
}> {
  static {
    declareFingerprintFields(this, ["termination.reason"]);
  }
}

/**
 * A scheduler job exceeded its per-job execution ceiling. The task promise
 * cannot be cancelled, so the runner stops heartbeating, releases the lease,
 * and marks the run as timed out; a later "zombie" completion is rejected by
 * the guarded completion writes.
 */
export class SchedulerJobTimeoutError extends TaggedError(
  "SchedulerJobTimeoutError",
)<{
  message: string;
  jobId: string;
  timeoutMs: number;
}> {}

/**
 * One row of the file-derivative repair sweep could not be requeued. Wraps
 * the underlying failure so the capture carries a stable tag (a minified
 * constructor name identifies nothing) while the cause keeps the real frame.
 */
export class FileDerivativeRepairError extends TaggedError(
  "FileDerivativeRepairError",
)<{
  message: string;
  cause: unknown;
}> {}

/**
 * A persisted derivative state this build cannot judge: corrupt JSONB, or a
 * status written by a newer build. The repair sweep reports it and moves on
 * instead of retrying it or dying mid-scan.
 */
export class UnrecognizedDerivativeStateError extends TaggedError(
  "UnrecognizedDerivativeStateError",
)<{
  message: string;
}> {}

/**
 * A provider ended a response with a stop reason no table in
 * `provider-stop-reasons.ts` lists, most likely one its SDK added since.
 * Reported so the table gets the reason; the run itself is decided without
 * it.
 */
export class UnrecognizedProviderStopReasonError extends TaggedError(
  "UnrecognizedProviderStopReasonError",
)<{
  message: string;
}> {}
