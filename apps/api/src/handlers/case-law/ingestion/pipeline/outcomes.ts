import { panic } from "better-result";

import { sanitizeErrorAttributesForOutput } from "@stll/errors";

import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { errorSystemFields } from "@/api/lib/errors/utils";
import type { CorpusPackBatchOutcome } from "@/api/lib/legal-search/corpus-pack-batch";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { logger } from "@/api/lib/observability/logger";
import { pgErrorFields } from "@/api/lib/pg-error";

/**
 * Bound the outer message and the cause separately: a wrapped driver
 * error carries the full failed query in its outer message, which would
 * otherwise consume the whole budget and truncate the cause — the part
 * that says why the write failed.
 */
export const wrappedErrorDetail = (error: unknown): string => {
  if (!(error instanceof Error)) {
    return String(error).slice(0, 512);
  }
  const outer = error.message.slice(0, 200);
  return error.cause instanceof Error
    ? `${outer} (cause: ${error.cause.message.slice(0, 300)})`
    : outer;
};

export const PROCESS_DECISION_STATUS = {
  COMPLETE: "complete",
  RETRYABLE: "retryable",
} as const;

export const PROCESS_DECISION_RETRY_REASON = {
  CONTENTION: "contention",
  NEWER_RULE_EPOCH: "newer-rule-epoch",
  NEWER_PARSER_VERSION: "newer-parser-version",
  FALLBACK_IDENTITY: "fallback-identity",
  CORPUS_WRITE: "corpus-write",
  SOURCE_RAW_WRITE: "source-raw-write",
} as const;

/** Why a supplement's placement is retried beyond its writes' own reasons. */
export const SUPPLEMENT_RETRY_REASON = {
  /** Its standalone row still stands beside its judgment. */
  ABSORB: "supplement-absorb",
  /** Its judgment's stored payload could not be read this time. */
  JUDGMENT_READ: "supplement-judgment-read",
} as const;

/**
 * What a complete decision write that applied no row left written. A
 * caller that reads `inserted: false` as "unchanged" is right for both; one
 * that reports what the write did (a replay) tells them apart.
 */
export const PROCESS_DECISION_KEPT = {
  /** Only the row's source observation moved; what it describes stands. */
  OBSERVATION: "observation",
  /** Nothing: the row was taken down (redacted, struck off, or gone). */
  TAKEN_DOWN: "taken-down",
  /**
   * Nothing, though the row stands: another writer or a later observation
   * settled it, another source holds it (the record parked), or the record
   * settled as a part held under another decision.
   */
  NOTHING: "nothing",
} as const;

export type ProcessDecisionKept =
  (typeof PROCESS_DECISION_KEPT)[keyof typeof PROCESS_DECISION_KEPT];

/**
 * The versions of the derivations a row holds beside its parse: its
 * citations and its appeal reviews. Null records none.
 */
export type DerivedOutputVersions = {
  citationExtractionVersion: number | null;
  reviewExtractionVersion: number | null;
};

export type ProcessResult =
  | {
      status: typeof PROCESS_DECISION_STATUS.COMPLETE;
      inserted: true;
      searchVectorFailed: boolean;
    }
  | {
      status: typeof PROCESS_DECISION_STATUS.COMPLETE;
      inserted: false;
      kept: typeof PROCESS_DECISION_KEPT.OBSERVATION;
      /** Whether the observation write changed the row's metadata. */
      changed: boolean;
      /**
       * The derivations the row held as the write moved its observation,
       * read from the write itself: that write derives neither.
       */
      derived: DerivedOutputVersions;
      searchVectorFailed: boolean;
    }
  | {
      status: typeof PROCESS_DECISION_STATUS.COMPLETE;
      inserted: false;
      kept: Exclude<
        ProcessDecisionKept,
        typeof PROCESS_DECISION_KEPT.OBSERVATION
      >;
      searchVectorFailed: boolean;
    }
  | {
      status: typeof PROCESS_DECISION_STATUS.RETRYABLE;
      inserted: boolean;
      reason: (typeof PROCESS_DECISION_RETRY_REASON)[keyof typeof PROCESS_DECISION_RETRY_REASON];
    };

type CorpusOutcomeContext = {
  decisionId: SafeId<"caseLawDecision">;
  /** Present where the caller still holds the adapter's own result. */
  caseNumber?: string;
  country?: string;
};

/**
 * What one decision's share of a pack write means for its own processing.
 *
 * A decision that lost its reservation or its row CAS holds the cursor: the
 * page is retried and the decision joins the next batch's pack. A failed
 * pack write holds it too, and is logged here because the halt reason
 * carries only a count.
 */
export const processResultForCorpusOutcome = (
  outcome: CorpusPackBatchOutcome | undefined,
  { decisionId, caseNumber, country }: CorpusOutcomeContext,
): ProcessResult => {
  switch (outcome?.type) {
    case undefined:
      // Asked for after its payloads were queued, so an absent outcome is a
      // settlement that did not happen, not one that was not needed.
      logger.error("case_law.ingestion.corpus_settlement_missing", {
        decisionId,
        caseNumber: caseNumber ?? "",
        country: country ?? "",
      });
      return {
        status: PROCESS_DECISION_STATUS.RETRYABLE,
        inserted: true,
        reason: PROCESS_DECISION_RETRY_REASON.CORPUS_WRITE,
      };
    case "settled":
      return {
        status: PROCESS_DECISION_STATUS.COMPLETE,
        inserted: true,
        searchVectorFailed: false,
      };
    case "redacted-or-missing":
      return {
        status: PROCESS_DECISION_STATUS.COMPLETE,
        inserted: false,
        kept: PROCESS_DECISION_KEPT.TAKEN_DOWN,
        searchVectorFailed: false,
      };
    case "busy":
    case "retry":
      return {
        status: PROCESS_DECISION_STATUS.RETRYABLE,
        inserted: false,
        reason: PROCESS_DECISION_RETRY_REASON.CORPUS_WRITE,
      };
    case "failed": {
      logger.error(
        "case_law.ingestion.corpus_write_failed",
        sanitizeErrorAttributesForOutput({
          decisionId,
          caseNumber: caseNumber ?? "",
          country: country ?? "",
          ...errorSystemFields(outcome.error),
          ...pgErrorFields(outcome.error),
          "error.detail": wrappedErrorDetail(outcome.error),
        }),
      );
      captureError(
        outcome.error,
        handlerErrorContext(
          "pipeline.processResultForCorpusOutcome.outcome_error",
          {
            decisionId,
            step: "processDecision.corpusWrite",
          },
        ),
      );
      return {
        status: PROCESS_DECISION_STATUS.RETRYABLE,
        inserted: true,
        reason: PROCESS_DECISION_RETRY_REASON.CORPUS_WRITE,
      };
    }
    default:
      outcome satisfies never;
      return panic(`Unhandled corpus batch outcome: ${String(outcome)}`);
  }
};
