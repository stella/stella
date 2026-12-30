import { panic } from "better-result";
import type { SQL } from "drizzle-orm";

import { sanitizeErrorAttributesForOutput } from "@stll/errors";

import type { Transaction } from "@/api/db/types";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { errorSystemFields } from "@/api/lib/errors/utils";
import type { CorpusPackBatchOutcome } from "@/api/lib/legal-search/corpus-pack-batch";
import type { RawSourceWriteFailure } from "@/api/lib/legal-search/raw-source-storage";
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
  IDENTITY_CONFLICT: "identity-conflict",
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
  /**
   * Nothing: the input names another ruling than the row, which an attached
   * record depends on. The input is parked, and the same input ends here
   * again.
   */
  RULING_IDENTITY: "ruling-identity",
} as const;

type ProcessDecisionKept =
  (typeof PROCESS_DECISION_KEPT)[keyof typeof PROCESS_DECISION_KEPT];

/**
 * The versions of the derivations a row holds beside its parse: its
 * citations and its appeal reviews. Null records none.
 */
export type DerivedOutputVersions = {
  citationExtractionVersion: number | null;
  reviewExtractionVersion: number | null;
};

type StoredRederivationTransaction = CitationGraphTransaction<Transaction>;

/**
 * A row's citations and reviews derived again from its stored document,
 * planned before the write that moves its observation. That write applies
 * it, in its own transaction, only while the row still holds the document
 * it was planned from and its derivations are still behind.
 */
export type StoredRederivation = {
  /**
   * Whether the row is still the version the plan read its document from,
   * asked of the row the observation's update returns.
   */
  asPlanned: SQL<boolean>;
  /** Whether the row's derivations are behind what a complete write derives. */
  behind: (versions: DerivedOutputVersions) => boolean;
  /**
   * Write the planned derivations under the citation-graph lock the
   * transaction holds, and answer the versions the row then holds.
   */
  write: (
    tx: StoredRederivationTransaction,
    options: { observedAt: Date },
  ) => Promise<DerivedOutputVersions>;
};

export type RulingIdentityKept = {
  status: typeof PROCESS_DECISION_STATUS.COMPLETE;
  inserted: false;
  kept: typeof PROCESS_DECISION_KEPT.RULING_IDENTITY;
  searchVectorFailed: false;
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
       * The derivations the row holds once the write moved its observation,
       * read from the write itself.
       */
      derived: DerivedOutputVersions;
      /**
       * Whether the write derived them again from the row's stored document
       * (a replay's stored re-derivation). Otherwise it derived neither.
       */
      rederived: boolean;
      searchVectorFailed: boolean;
    }
  | {
      status: typeof PROCESS_DECISION_STATUS.COMPLETE;
      inserted: false;
      kept: Exclude<
        ProcessDecisionKept,
        | typeof PROCESS_DECISION_KEPT.OBSERVATION
        | typeof PROCESS_DECISION_KEPT.RULING_IDENTITY
      >;
      searchVectorFailed: boolean;
    }
  | RulingIdentityKept
  | {
      status: typeof PROCESS_DECISION_STATUS.RETRYABLE;
      inserted: boolean;
      reason: (typeof PROCESS_DECISION_RETRY_REASON)[keyof typeof PROCESS_DECISION_RETRY_REASON];
      /** Set when the retry is a raw-source write that did not land. */
      rawWriteFailure?: RawWriteFailureKind;
    };

export type StoredIdentityConflictResult = {
  status: typeof PROCESS_DECISION_STATUS.IDENTITY_CONFLICT;
  inserted: false;
  sourceDocumentId: string;
  ownerDecisionId?: SafeId<"caseLawDecision">;
  retired?: boolean;
  /** The decision has an attached record, and the input names another ruling. */
  attached?: boolean;
};

/**
 * Stored-raw replay can also end with a typed identity conflict: adopting a
 * publisher document id already held or claimed by another decision of the
 * same source, or naming another ruling than a decision an attached record
 * depends on.
 */
export type StoredProcessResult =
  Exclude<ProcessResult, RulingIdentityKept> | StoredIdentityConflictResult;

/**
 * Why a raw-source write did not land: the failure's own tag, or `thrown`
 * for a read or check of its source that threw.
 */
export type RawWriteFailureKind = RawSourceWriteFailure["_tag"] | "thrown";

/**
 * Why a decision's share of a pack write did not settle: its outcome, no
 * outcome at all (`missing`), or the whole pack's flush failing.
 */
type CorpusWriteFailureKind =
  | Exclude<CorpusPackBatchOutcome["type"], "settled" | "redacted-or-missing">
  | "missing"
  | "pack-flush";

/**
 * Why a write a batch counts as failed did not land. `unattributed` is a
 * retry whose path does not yet name its cause.
 */
export type WriteFailureKind =
  RawWriteFailureKind | CorpusWriteFailureKind | "unattributed";

/** The kind of a corpus outcome that holds its decision for a retry. */
export const corpusWriteFailureKind = (
  outcome: CorpusPackBatchOutcome | undefined,
): CorpusWriteFailureKind | null => {
  if (outcome === undefined) {
    return "missing";
  }
  switch (outcome.type) {
    case "busy":
    case "retry":
    case "failed":
      return outcome.type;
    case "settled":
    case "redacted-or-missing":
      return null;
    default:
      outcome satisfies never;
      return panic(`Unhandled corpus batch outcome: ${String(outcome)}`);
  }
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
