import { TaggedError } from "better-result";

import type { PlainTextError } from "@stll/case-law-ingestion-core/plain-text";

import type { SafeId } from "@/api/lib/branded-types";
import type { ReplaySourceKey } from "@/api/lib/case-law/replay-policy";
import { SubprocessError } from "@/api/lib/errors/tagged-errors";
import { DocumentParserLimitError } from "@/api/lib/file-scan/docx-parser-errors";
import { WorkRefusal } from "@/api/lib/load/work-refusal";
import {
  getPgDriverErrorCode,
  getPgErrorCode,
  pgCancellation,
} from "@/api/lib/pg-error";
import { isRecord } from "@/api/lib/type-guards";

export const REPLAY_PREVIEW_FAILURE = {
  RETRY_EXHAUSTED: "preview-retry-exhausted",
} as const;

export type ReplayPreviewFailure =
  (typeof REPLAY_PREVIEW_FAILURE)[keyof typeof REPLAY_PREVIEW_FAILURE];

export const REPLAY_FAILURE_CODES = [
  "stored-raw-timeout",
  "stored-raw-too-large",
  "stored-raw-read",
  "adapter-exception",
  "lost-citations",
  "writer-retryable",
  "receipt-write",
  "tick-deadline",
  "tick-cancelled",
  "unexpected",
] as const;

export type ReplayFailure = {
  code: (typeof REPLAY_FAILURE_CODES)[number];
  scope: "row" | "systemic";
  messageClass:
    | "timeout"
    | "payload-budget"
    | "read"
    | "adapter"
    | "citation-loss"
    | "write"
    | "receipt"
    | "deadline"
    | "cancelled"
    | "unexpected";
};

const failureScopes = {
  "stored-raw-timeout": "systemic",
  "stored-raw-too-large": "row",
  "stored-raw-read": "systemic",
  "adapter-exception": "row",
  "lost-citations": "row",
  "writer-retryable": "systemic",
  "receipt-write": "systemic",
  "tick-deadline": "systemic",
  "tick-cancelled": "systemic",
  unexpected: "systemic",
} as const satisfies Record<ReplayFailure["code"], ReplayFailure["scope"]>;

/** Where a row's `adapter-exception` arose. */
export type ReplayAdapterStage =
  /** The adapter threw while re-parsing the stored payload. */
  | "reparse"
  /** The re-parsed result is no decision the writer accepts. */
  | "validate"
  /** The text rules refused the re-parsed text, under no shared rule. */
  | "text";

export class ReplayStageError extends TaggedError("ReplayStageError")<{
  message: string;
  failure: ReplayFailure;
  /** Present on an `adapter-exception` raised by {@link replayAdapterError}. */
  adapterStage?: ReplayAdapterStage;
  cause?: unknown;
}> {}

/**
 * A failure of the row's write. It ends a replay walk, whatever its class: the
 * write may have queued what the page's pack still settles. The class is its
 * cause's, which classifying reads through this wrapper.
 */
export class ReplayWriteError extends TaggedError("ReplayWriteError")<{
  message: string;
  cause: unknown;
}> {}

const failureClasses = {
  "stored-raw-timeout": "timeout",
  "stored-raw-too-large": "payload-budget",
  "stored-raw-read": "read",
  "adapter-exception": "adapter",
  "lost-citations": "citation-loss",
  "writer-retryable": "write",
  "receipt-write": "receipt",
  "tick-deadline": "deadline",
  "tick-cancelled": "cancelled",
  unexpected: "unexpected",
} as const satisfies Record<
  ReplayFailure["code"],
  ReplayFailure["messageClass"]
>;

export const replayFailure = (code: ReplayFailure["code"]): ReplayFailure => ({
  code,
  scope: failureScopes[code],
  messageClass: failureClasses[code],
});

type ReplayAdapterErrorOptions = {
  stage: ReplayAdapterStage;
  message: string;
  cause: unknown;
};

/** How each stage of a row's replay reports its `adapter-exception`. */
export const replayAdapterError = ({
  stage,
  message,
  cause,
}: ReplayAdapterErrorOptions) =>
  new ReplayStageError({
    message,
    cause,
    failure: replayFailure("adapter-exception"),
    adapterStage: stage,
  });

/**
 * The error names an `adapter-exception` may be logged under. A thrown error
 * may carry publisher text even in its name, so the log states a name from
 * this list, never the error's own. A plain `Error` is left out: it says
 * nothing, and would hide the named error that wraps it.
 */
export const REPLAY_ADAPTER_ERROR_NAMES = [
  // The adapters, their parsers and the shared text rules.
  "AdapterFetchError",
  "BodyLengthMismatchError",
  "BrTstParseError",
  "CitationScopesRejectedError",
  "CourtListenerRawDecodeError",
  "CourtListenerRecordRejectedError",
  "CzIsirFeedParseError",
  "CzIsirParseError",
  "CzNsSbirkaParseError",
  "CzUsCursorError",
  "EchrDocxParseError",
  "FindokResponseError",
  "InvalidItalianIdentity",
  "ItalianArchiveError",
  "ItalianArchiveTruncation",
  "ListingItemError",
  "MetadataUrlDefect",
  "NalusRateLimitedError",
  "NalusResponseError",
  "ParseXmlError",
  "PlKioHtmlBudgetError",
  "PlainTextError",
  "PublisherGateClosedError",
  "PublisherPageError",
  "PublisherRateLimitRefusalError",
  "PublisherTargetError",
  "SearchPageDriftError",
  "SkCollectionIssueError",
  "SkNssIndexIncompleteError",
  "StoredRawReadError",
  "UnreadableCourtPdfError",
  "UsCitationWorkBudgetError",
  // What they read through, and what validating their result refuses.
  "BodyByteLimitError",
  "ConfigurationError",
  "CourtPdfEngineError",
  "DecisionCourtIdentityError",
  "DocxArchiveError",
  "FetchBoundaryError",
  "PayloadBudgetError",
  "S3ObjectBudgetError",
  "StoredCorpusValidationError",
  "StoredRawBudgetError",
  "UnpersistableDecisionFieldError",
  "UsCitationBundleOverflowError",
  "UsCitationOccurrenceOverflowError",
  "court_unrecognized",
  // Built in, and the Result library's own.
  "AggregateError",
  "EvalError",
  "Panic",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "UnhandledException",
  // WebAssembly's own, from the PDF engine.
  "CompileError",
  "LinkError",
  "RuntimeError",
] as const;

type ReplayAdapterErrorName = (typeof REPLAY_ADAPTER_ERROR_NAMES)[number];

const listedErrorNames = new Map<unknown, ReplayAdapterErrorName>(
  REPLAY_ADAPTER_ERROR_NAMES.map((name) => [name, name]),
);

/** Total over the type's reasons, so a new one is logged once it is stated. */
const PLAIN_TEXT_REASONS = {
  "rtf-syntax": "rtf-syntax",
  "control-character": "control-character",
  "unsupported-metadata": "unsupported-metadata",
  "empty-present-text": "empty-present-text",
  "entity-decode-failed": "entity-decode-failed",
  "address-as-label": "address-as-label",
  "unpersistable-identifier": "unpersistable-identifier",
} as const satisfies {
  [Reason in PlainTextError["reason"]]: Reason;
};

const listedPlainTextReasons = new Map<unknown, PlainTextError["reason"]>(
  Object.entries(PLAIN_TEXT_REASONS),
);

/** What the log says of a stage's failure: closed values, never text. */
export type ReplayAdapterFailureOrigin = {
  stage: ReplayAdapterStage;
  /** The innermost listed error of the cause chain. */
  errorName: ReplayAdapterErrorName | "unlisted";
  /** Present on a `PlainTextError`: its typed reason. */
  plainTextReason?: PlainTextError["reason"];
};

/** A cause chain is read this deep at most: a malformed one may loop. */
const ORIGIN_CAUSE_DEPTH = 6;

const ENGINE_ERROR_NAME =
  "CourtPdfEngineError" satisfies ReplayAdapterErrorName;

const tagOf = (value: Record<string, unknown>) =>
  value["_tag"] ?? value["name"];

const innermostListedError = (cause: unknown) => {
  let innermost: {
    errorName: ReplayAdapterErrorName;
    error: Record<string, unknown>;
  } | null = null;
  let current = cause;
  for (
    let depth = 0;
    depth < ORIGIN_CAUSE_DEPTH && isRecord(current);
    depth++
  ) {
    // A subclass keeps its parent's tag and states a name of its own.
    const errorName =
      listedErrorNames.get(current["name"]) ??
      listedErrorNames.get(current["_tag"]);
    if (errorName !== undefined) {
      innermost = { errorName, error: current };
    }
    current = current["cause"];
  }
  return innermost;
};

/**
 * Whether the chain holds a PDF engine that did not load. Every PDF after it
 * would fail alike, so the row it met first is not at fault. A fault while a
 * file is read is left to the row: that file may be what causes it.
 */
const isEngineLoadFailure = (cause: unknown): boolean => {
  let current = cause;
  for (
    let depth = 0;
    depth < ORIGIN_CAUSE_DEPTH && isRecord(current);
    depth++
  ) {
    if (tagOf(current) === ENGINE_ERROR_NAME) {
      return true;
    }
    current = current["cause"];
  }
  return false;
};

/** Whether what stopped a row's adapter is the PDF engine that did not load. */
export const isEngineLoadOrigin = (
  origin: ReplayAdapterFailureOrigin | null,
): boolean => origin?.errorName === ENGINE_ERROR_NAME;

/** The stage and error a stage of the replay raised; null for any other. */
export const replayAdapterFailureOrigin = (
  error: unknown,
): ReplayAdapterFailureOrigin | null => {
  if (
    !(error instanceof ReplayStageError) ||
    error.adapterStage === undefined
  ) {
    return null;
  }
  const stage = error.adapterStage;
  // Named itself, not by what stopped its load: that is the outage's name.
  if (isEngineLoadFailure(error.cause)) {
    return { stage, errorName: ENGINE_ERROR_NAME };
  }
  const innermost = innermostListedError(error.cause);
  if (innermost === null) {
    return { stage, errorName: "unlisted" };
  }
  const plainTextReason =
    innermost.errorName === "PlainTextError"
      ? listedPlainTextReasons.get(innermost.error["reason"])
      : undefined;
  return {
    stage,
    errorName: innermost.errorName,
    ...(plainTextReason === undefined ? {} : { plainTextReason }),
  };
};

type ReplayRowFailureLogOptions = {
  sourceId: SafeId<"caseLawSource">;
  decisionId: SafeId<"caseLawDecision">;
  failure: ReplayFailure;
  /** Where the row's adapter failure arose, if its replay met one. */
  origin: ReplayAdapterFailureOrigin | null;
};

/**
 * The log line of a row's failure. An `adapter-exception` states its origin,
 * and so does an outage of the PDF engine, whose code names no cause. A tick
 * stopped after the adapter failed records the stop.
 */
export const replayRowFailureLogRecord = ({
  sourceId,
  decisionId,
  failure,
  origin,
}: ReplayRowFailureLogOptions) => ({
  event: "case_law.replay.row_failure",
  sourceId,
  decisionId,
  haltReason: failure.code,
  failureScope: failure.scope,
  failureCode: failure.code,
  messageClass: failure.messageClass,
  ...(failure.code === "adapter-exception" ||
  (failure.code === "unexpected" && isEngineLoadOrigin(origin))
    ? origin
    : null),
});

const isStoredPayloadBudgetTag = (tag: unknown): boolean =>
  tag === "StoredRawBudgetError" || tag === "S3ObjectBudgetError";

/**
 * The class of a storage read in the cause chain that got no answer: a
 * timeout, or a read error the store did not mark permanent. An object past
 * the payload ceiling did answer, under whichever wrapper reports it: that is
 * a fact about the row. A timeout is read as the store's here, so a per-row
 * budget elsewhere must not be raised as one.
 */
const unansweredStoreRead = (cause: unknown): ReplayFailure | null => {
  let unanswered: ReplayFailure | null = null;
  let current = cause;
  for (let depth = 0; depth < 6 && isRecord(current); depth++) {
    const tag = tagOf(current);
    if (isStoredPayloadBudgetTag(tag)) {
      return null;
    }
    if (tag === "TimeoutError") {
      return replayFailure("stored-raw-timeout");
    }
    if (tag === "StoredRawReadError" && current["permanent"] === false) {
      unanswered ??= replayFailure("stored-raw-read");
    }
    current = current["cause"];
  }
  return unanswered;
};

const isDocxBrakeBusy = (cause: unknown): boolean => {
  let current = cause;
  for (let depth = 0; depth < 6 && isRecord(current); depth++) {
    if (WorkRefusal.is(current) && current.pool === "docx-light") {
      return true;
    }
    current = current["cause"];
  }
  return false;
};

const isUnstartedWorkerFailure = (cause: unknown): boolean => {
  let current = cause;
  for (let depth = 0; depth < 6 && isRecord(current); depth++) {
    if (SubprocessError.is(current) && current.workerStarted === false) {
      return true;
    }
    current = current["cause"];
  }
  return false;
};

/** Persist classes, never object keys, decision text or exception messages. */
export const classifyReplayFailure = (cause: unknown): ReplayFailure => {
  // Adapter re-parsing may read metadata: a driver failure is an outage,
  // even when the stage wrapper describes it as an adapter exception.
  if (
    getPgErrorCode(cause) !== undefined ||
    getPgDriverErrorCode(cause) !== undefined
  ) {
    return replayFailure("unexpected");
  }
  // The write wrapper only marks where the failure arose; its cause is
  // classified, with the whole depth below to read.
  const subject = cause instanceof ReplayWriteError ? cause.cause : cause;
  // A store that did not answer is an outage wherever the read was made: an
  // adapter that reads a document object of its own reports it as an
  // adapter exception, and the row is not at fault.
  const unanswered = unansweredStoreRead(subject);
  if (unanswered !== null) {
    return unanswered;
  }
  if (isEngineLoadFailure(subject) || isUnstartedWorkerFailure(subject)) {
    return replayFailure("unexpected");
  }
  if (isDocxBrakeBusy(subject)) {
    // Worker busy / capacity unavailable is transient infrastructure load,
    // even when wrapped in ReplayStageError by replayAdapterError.
    return replayFailure("writer-retryable");
  }
  let current = subject;
  for (let depth = 0; depth < 6; depth++) {
    if (current instanceof ReplayStageError) {
      return current.failure;
    }
    if (!isRecord(current)) {
      break;
    }
    if (isStoredPayloadBudgetTag(tagOf(current))) {
      return replayFailure("stored-raw-too-large");
    }
    if (
      DocumentParserLimitError.is(current) ||
      (SubprocessError.is(current) &&
        current.workerStarted === true &&
        current.termination?.reason !== "cancelled")
    ) {
      return replayFailure("adapter-exception");
    }
    if (
      current["name"] === "TimeoutError" ||
      current["_tag"] === "TimeoutError"
    ) {
      return replayFailure("stored-raw-timeout");
    }
    current = current["cause"];
  }
  return replayFailure("unexpected");
};

/** Safe database log fields from the failure chain: SQLSTATE and cancellation kind. */
export const replayFailurePgLogFields = (cause: unknown) => {
  const cancellation = pgCancellation(cause);
  return {
    pgCode: getPgErrorCode(cause) ?? null,
    ...(cancellation === undefined ? {} : { pgCancellation: cancellation }),
  };
};

export const REPLAY_ROW_OUTCOME = {
  /** The replay applied a changed re-parsed payload. */
  APPLIED: "applied",
  /** Re-parsing reproduced the output; its input proof may still be recorded. */
  UNCHANGED: "unchanged",
  /** Dry run: the re-parse differs from what is stored. */
  WOULD_APPLY: "would-apply",
  /**
   * The re-parse reproduced the decision's fields, but the citations or
   * appeal reviews the row holds came from an older derivation: the write
   * derived them again with the current one and recorded its version.
   */
  REDERIVED: "rederived",
  /**
   * Dry run: the re-parse reproduces the decision's fields, and the write
   * would derive its citations or appeal reviews again with the current
   * derivation.
   */
  WOULD_REDERIVE: "would-rederive",
  /**
   * The write completed without writing what the row claimed: it was taken
   * down, or another writer settled it, after the walk read it, or only its
   * observation moved where it was to be derived again. Why is the row's
   * {@link REPLAY_UNWRITTEN} reason.
   */
  NOT_WRITTEN: "not-written",
  /** The adapter could not rebuild a result from this payload. */
  REJECTED: "rejected",
  /** The row names a stored payload that object storage does not hold. */
  MISSING_PAYLOAD: "missing-payload",
  /**
   * A stored object the row was read from does not hold the bytes its key
   * names: nothing read from it is written, and the row keeps what it holds.
   */
  PAYLOAD_MISMATCH: "payload-mismatch",
  /** The pipeline reported a retryable failure; the walk holds here. */
  RETRYABLE: "retryable",
  /**
   * A failure that is the row's own (its payload, its adapter result): the
   * row is recorded with the failure's class and the walk goes on.
   */
  FAILED: "failed",
  /**
   * The write would drop a reference the row's stored citations hold, and
   * the run did not accept the loss: the row is not written, keeps its
   * parser version, and the walk goes on.
   */
  HELD_LOST_CITATIONS: "held-lost-citations",
  /**
   * The row's stored citations or reviews come from an older derivation,
   * and its re-parse is less detailed than the row, so a write would move
   * only its observation and derive neither: the row is not written and is
   * held until a complete observation of the decision is written, which
   * derives them again. Read on every pass from the row's own versions.
   */
  HELD_UNTIL_COMPLETE: "held-until-complete",
  /** The row held a document the re-parse says is not one; it is gone. */
  WITHDRAWN: "withdrawn",
  /** A corpus object outlived its delete, so the row kept its document. */
  WITHDRAW_INCOMPLETE: "withdraw-incomplete",
  /** Dry run: the row holds a document the re-parse says is not one. */
  WOULD_WITHDRAW: "would-withdraw",
} as const;

export type ReplayRowOutcome =
  (typeof REPLAY_ROW_OUTCOME)[keyof typeof REPLAY_ROW_OUTCOME];

/** Why a `not-written` row's write wrote nothing it claimed. */
export const REPLAY_UNWRITTEN = {
  /** The row was taken down: nothing is left to replay. */
  TAKEN_DOWN: "taken-down",
  /**
   * The row stands without the write: another writer settled it, or only
   * its observation moved. The replay left it to a later run.
   */
  STANDING: "standing",
} as const;

export type ReplayUnwritten =
  (typeof REPLAY_UNWRITTEN)[keyof typeof REPLAY_UNWRITTEN];

export type BackgroundReplaySource = {
  id: SafeId<"caseLawSource">;
  adapterKey: ReplaySourceKey;
  retainedEvidence?: "enrolled";
  currentParserVersion: number;
  dailyBudget: number;
  mode: "enrolled" | "dry-run";
  rowsBehind: number;
};
