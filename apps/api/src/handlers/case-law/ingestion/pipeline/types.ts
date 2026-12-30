import type { Result } from "better-result";

import type {
  DecisionLanguageIdentity,
  StatedEcliIdentity,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { CitationArrivalDrainOwner } from "@/api/handlers/case-law/citation-arrivals";
import type { FailureEvidenceClaim } from "@/api/handlers/case-law/ingestion/failure-evidence-retry-types";
import type { VerifiedReplacement } from "@/api/handlers/case-law/ingestion/pipeline/decision-reread";
import type {
  CaseLawCorpusDependencies,
  CaseLawJudgeDependencies,
} from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import type { GraphTurn } from "@/api/handlers/case-law/ingestion/pipeline/graph-turns";
import type { AttachToHeldDecisionOptions } from "@/api/handlers/case-law/ingestion/pipeline/held-decision-attachment";
import type {
  ProcessResult,
  StoredRederivation,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import type { SourceDatePolicy } from "@/api/handlers/case-law/ingestion/pipeline/source-date-policy";
import type { SourceRetention } from "@/api/handlers/case-law/ingestion/retention/retention-sources";
import type { AbsorptionWithdrawalEnd } from "@/api/handlers/case-law/ingestion/supplement-absorption";
import type { ErasureWithdrawalEnd } from "@/api/handlers/case-law/ingestion/supplement-erasure";
import type { RuleCache } from "@/api/handlers/case-law/polarity/rule-engine";
import type { SafeId } from "@/api/lib/branded-types";
import { INGESTION_PARK_KIND } from "@/api/lib/case-law/ingestion-failure-identity";
import type { CaseLawPayloadOwner } from "@/api/lib/case-law/payload-read-admission";
import type { RereadGateDecision } from "@/api/lib/case-law/reread-gate";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import type { CorpusPayload } from "@/api/lib/legal-search/corpus-content-hash";
import type { CorpusPackBatch } from "@/api/lib/legal-search/corpus-pack-batch";
import type { HeldDecisionAttachment } from "@/api/lib/legal-search/held-decision-attachment";
import type { RawSourceUploadAdmission } from "@/api/lib/legal-search/raw-source-storage";
import type { WithdrawalHoldOwnerRef } from "@/api/lib/legal-search/withdrawal-hold-store";
import type { S3CredentialRefreshOptions } from "@/api/lib/s3/credential-guard";

export const CONTENTION_RECONCILIATION = {
  INITIAL: "initial",
  RETRY: "retry",
} as const;

type ContentionReconciliation =
  (typeof CONTENTION_RECONCILIATION)[keyof typeof CONTENTION_RECONCILIATION];

/**
 * What a phase of a decision attempt answers when a concurrent writer moved
 * the row under it. The attempt runs once more from the start; on that second
 * run the same answer holds the page's cursor instead.
 */
export const RECONCILE_CONTENTION = { status: "reconcile-contention" } as const;

export const FOREIGN_OWNER = "foreign-owner" as const;

/**
 * A stored decision this observation reached that another source owns. An
 * observation refreshes only its own source's decisions: enriching another
 * source's decision is the held-decision attachment's, and pointing one
 * source's publication at another's decision is the republication link's.
 */
export type ForeignOwnedDecision = {
  decisionId: SafeId<"caseLawDecision">;
  ownerSourceId: SafeId<"caseLawSource">;
};

/**
 * A phase's answer when the row it reached is another source's: the attempt
 * writes nothing to it. A fresh observation is parked for review; a stored
 * re-parse or a recovery reconciles it as contention.
 */
export type ForeignOwnerStep = ForeignOwnedDecision & {
  status: typeof FOREIGN_OWNER;
};

/**
 * A phase's answer: the attempt's outcome, a contention to reconcile, or a
 * decision another source owns.
 */
export type AttemptStep =
  ProcessResult | typeof RECONCILE_CONTENTION | ForeignOwnerStep;

export const DECISION_ROW_WRITE_STATUS = {
  APPLIED: "applied",
  HELD_IDENTITY_CONFLICT: INGESTION_PARK_KIND.HELD_IDENTITY_CONFLICT,
  /** The row the update was planned against belongs to another source. */
  FOREIGN_OWNER,
  /** A compatible fallback publication appeared after identity resolution. */
  IDENTITY_MOVED: "identity-moved",
  /** The docket's supplements changed after this write composed them. */
  SUPPLEMENTS_MOVED: "supplements-moved",
  PROCEEDING_STRUCK_OFF: "proceeding-struck-off",
  WINNER_PENDING: "winner-pending",
  WINNER_REDACTED: "winner-redacted",
  WINNER_SETTLED: "winner-settled",
  /** A changed publisher observation needs a worker with the row's rule epoch. */
  NEWER_RULE_EPOCH: "newer-rule-epoch",
  /**
   * An observation the pipeline would write, or a row whose mirror is
   * pending, needs a worker with at least the parser that read the row.
   */
  NEWER_PARSER_VERSION: "newer-parser-version",
  /**
   * The row this attempt planned against changed its payload before the
   * write, while this observation still owns it: plan again from the row.
   */
  STALE_PAYLOAD: "stale-payload",
  /**
   * An optional re-read gate refused, moved, or found unchanged the planned
   * overwrite before any change landed on `case_law_decisions`.
   */
  REREAD_REFUSED: "reread-refused",
} as const;

export type DecisionRowWriteStatus =
  (typeof DECISION_ROW_WRITE_STATUS)[keyof typeof DECISION_ROW_WRITE_STATUS];

/** One canonical identity plus a small, explicit set of publisher aliases. */
// NALUS can name three exact publisher IDs and eight visible/legacy repair digests.
export const MAX_SOURCE_IDENTITY_CANDIDATES = 11;

/**
 * Legacy null-id rows one docket may hold. A docket publishes a handful of
 * documents at most; the bound keeps a pathological docket from loading an
 * unbounded row set inside the identity transaction.
 */
export const MAX_LEGACY_DOCKET_CANDIDATES = 32;

/**
 * Log event emitted when a source states a decision date the ingestion
 * boundary cannot accept — a non-calendar day or a year outside the range a
 * decision can carry. Reported at WARN: the document is still stored, with
 * no date, and the raw value is carried so the publisher's shape is
 * recoverable without re-fetching.
 */
export const DECISION_DATE_OUT_OF_BOUNDS =
  "case_law.ingestion.decision_date_out_of_bounds";

/** Enough of the rejected value to identify its shape, not a payload. */
export const MAX_LOGGED_DECISION_DATE_LENGTH = 64;

/**
 * An observed docket its jurisdiction's grammar does not accept as written:
 * `outcome` says whether ingestion cut a tail from it (`trimmed`), left one
 * because the row is keyed by its docket (`unkeyed`), or found no docket in
 * it at all (`unparsed`).
 */
export const DECISION_DOCKET_NOT_CANONICAL =
  "case_law.ingestion.docket_not_canonical";

export const MAX_LOGGED_DOCKET_LENGTH = 128;

/**
 * A stored decision a publisher reissued under a new document id, recognised
 * by its stated ECLI, docket, date and language: the row now carries the new
 * id, and the old one stays reserved for it.
 */
export const DECISION_REKEYED_BY_ECLI = "case_law.ingestion.decision_rekeyed";

/**
 * More than one stored decision of the source matches the observation's ECLI,
 * docket, date and language, so none is adopted and the observation is stored
 * as a decision of its own.
 */
export const DECISION_ECLI_IDENTITY_AMBIGUOUS =
  "case_law.ingestion.decision_ecli_identity_ambiguous";

/**
 * An observation whose publisher identity resolved to a decision another
 * source owns, parked instead of written. Reported at WARN with both sources
 * and the decision.
 */
export const DECISION_FOREIGN_OWNER_PARKED =
  "case_law.ingestion.decision_foreign_owner_parked";

/**
 * Stored rows an ECLI can name and still be adopted: one. The lookup reads one
 * more as a sentinel, since a second row is a conflict, not an answer.
 */
export const ECLI_IDENTITY_ADOPTABLE_ROWS = 1;

export const DECISION_REFRESH = {
  /**
   * Skip a decision whose source hash and metadata are unchanged: a crawl
   * that re-reads the same document has nothing new to store.
   */
  WHEN_SOURCE_CHANGED: "when-source-changed",
  /**
   * Write the result even when the source hash is unchanged. This is what a
   * re-parse of an already-stored payload needs: the source hash covers the
   * publisher's document, not what a parser derives from it, so a parser
   * that restructures a document without changing its words leaves the hash
   * exactly where it was.
   */
  ALWAYS: "always",
  /**
   * Apply a completion whose stored statements were protected and whose
   * approved receipt fences the canonical write. An optional part can stay
   * pending while newly supplied surfaces are stored.
   */
  PROTECTED_SECONDARY_COMPLETION: "protected-secondary-completion",
} as const;

export type DecisionRefresh =
  (typeof DECISION_REFRESH)[keyof typeof DECISION_REFRESH];

/** The selected observation a single-decision recovery is allowed to replace. */
export type DecisionRecoveryFence = {
  decisionId: SafeId<"caseLawDecision">;
  sourceDocumentId: string;
  sourceHash: string | null;
  sourceHashVersion: number;
  sourceRawS3Key: string | null;
  sourceObservationOrder: bigint | null;
  rowFingerprint: string;
} & (
  | { scope?: "published" | "formex"; quarantineCaseNumber?: never }
  | { scope?: never; quarantineCaseNumber: string }
);

export type ProtectedReplacement = {
  readonly mode: "reread";
  readonly item: {
    runId: SafeId<"caseLawRereadRun">;
    seq: number;
    leaseUntil?: Date;
    readerContext?: string;
  };
  readonly gate: RereadGateDecision;
  /** Payload already read from the prior corpus addresses. Never persisted in the ledger. */
  readonly prior: CorpusPayload;
  readonly original: Uint8Array;
};

/** A fresh observation or the exact immutable object a stored parse consumed. */
export type DecisionInputProvenance =
  | { type: "observation" }
  | { type: "recovery"; fence: DecisionRecoveryFence }
  | {
      type: "stored";
      /** Exact stored spelling proved by a document-keyed replay, outside the parsed text. */
      replayCaseNumber?: string | undefined;
      replacement?: VerifiedReplacement;
      sourceRawS3Key: string;
      decisionId: SafeId<"caseLawDecision">;
    };

/**
 * The end of one withdrawal from publication (`withdraw-document.ts`), built
 * only by the owner that wrote it and only for the withdrawal it wrote: the
 * erasure's rebuild of a holding judgment (`supplement-erasure.ts`) and the
 * revert of an absorbed supplement (`supplement-absorption.ts`), each
 * matched by the instant its own mark recorded.
 *
 * Each kind of withdrawal brings its own end; a document arriving by any
 * other way, from the publisher or from storage, never ends one.
 */
export type OwnWithdrawalEnd = ErasureWithdrawalEnd | AbsorptionWithdrawalEnd;

/** Which withdrawal of the row, if any, this attempt's document may end. */
export type WithdrawalEnd =
  /** Only the one `owner` holds at `since`. */
  | {
      type: "own-mark";
      since: TimestampCasToken;
      owner: WithdrawalHoldOwnerRef;
    }
  | { type: "none" };

/** The end an attempt carries, for the one row its owner built it for. */
export const withdrawalEndFor = (
  end: OwnWithdrawalEnd | undefined,
  decisionId: SafeId<"caseLawDecision"> | undefined,
): WithdrawalEnd =>
  end !== undefined && decisionId !== undefined && end.decisionId === decisionId
    ? { type: "own-mark", since: end.since, owner: end.owner }
    : { type: "none" };

export type ProcessDecisionAttemptOptions = {
  retainedEvidenceClaim?: FailureEvidenceClaim;
  inputProvenance: DecisionInputProvenance;
  /** Set only by a withdrawal's own owner (`OwnWithdrawalEnd`). */
  endsWithdrawal?: OwnWithdrawalEnd | undefined;
  /** The source's registry key (`SourceContract`). */
  adapterKey: string;
  rawUploadAdmission?: RawSourceUploadAdmission;
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  metadataUrlSchema?: unknown;
  datePolicy?: SourceDatePolicy | undefined;
  statedEcliIdentity: StatedEcliIdentity;
  /** What the source declares groups its language versions. */
  languageIdentity: DecisionLanguageIdentity;
  /** See `HeldDecisionAttachment`; null for a source that does not declare one. */
  heldDecisionAttachment: HeldDecisionAttachment<string> | null;
  heldDecisionPayloadWriter?: AttachToHeldDecisionOptions["rawPayloadWriter"];
  retention: SourceRetention;
  input: IngestionResult;
  /** An exact caller-provided failure identity, independent of host identity. */
  recordIdentity?: string | undefined;
  judges: CaseLawJudgeDependencies;
  sourceId: SafeId<"caseLawSource">;
  scopedDb: ScopedDb;
  observedAt: Date;
  observationOrder: bigint;
  contentionReconciliation: ContentionReconciliation;
  refresh: DecisionRefresh;
  sourceFingerprintVersion: number;
  sourceFingerprintFromStoredRaw: (
    key: string,
    owner: CaseLawPayloadOwner,
  ) => Promise<Result<string, unknown>>;
  corpus: CaseLawCorpusDependencies;
  /**
   * The batch this decision's payloads join. A caller processing a page
   * passes one batch for the page and flushes it when the page is done; a
   * caller with a single decision omits it and the decision is flushed as a
   * batch of its own.
   */
  corpusBatch?: CorpusPackBatch | undefined;
  /**
   * The runner of a decision's own corpus batch, when it has no
   * `corpusBatch`: the batch reserves its pack and queues cleanups there;
   * settling stays on `scopedDb`. `scopedDb` when omitted. A caller whose
   * `scopedDb` admits the citation graph up front passes one that does not:
   * a pack reservation takes its address locks before the graph
   * (`CASE_LAW_CORPUS_LOCK_ORDER`).
   */
  corpusDb?: ScopedDb | undefined;
  /**
   * Compiled polarity rules, reused across the decisions of one run. Omitted,
   * each decision reads the rules for its own language once; a crawl passes
   * one cache so the whole cycle reads them once per language.
   */
  polarityRules?: RuleCache | undefined;
  /**
   * Admits the decision's row write, the citation graph transaction. A batch
   * writing decisions concurrently passes one, so they take the graph lock
   * in turn; a decision written on its own omits it.
   */
  graphTurn?: GraphTurn | undefined;
  /**
   * A replay's re-derivation of the row's citations and reviews from its
   * stored document. A partial observation that finds them behind writes it
   * with its watermark. Without one (every crawl), that observation moves
   * only its watermark, and the row stays behind until a replay or a
   * complete observation derives them.
   */
  storedRederivation?: StoredRederivation | undefined;
};

export type ProcessDecisionOptions = Omit<
  ProcessDecisionAttemptOptions,
  | "adapterKey"
  | "inputProvenance"
  | "contentionReconciliation"
  | "corpus"
  | "judges"
  | "refresh"
  | "metadataUrlSchema"
  | "datePolicy"
  | "statedEcliIdentity"
  | "languageIdentity"
  | "heldDecisionAttachment"
  | "retention"
  | "sourceFingerprintVersion"
  | "sourceFingerprintFromStoredRaw"
> & {
  /** Defaults to `WHEN_SOURCE_CHANGED`, which is what a crawl wants. */
  refresh?: DecisionRefresh;
  /**
   * Who drains the citation arrivals the decision's write enqueues
   * (`citation-arrivals.ts`). A caller processing a page passes `PAGE` and
   * drains once when the page is done; a caller with a single decision omits
   * it and the decision drains after its own write.
   */
  citationArrivals?: CitationArrivalDrainOwner | undefined;
  corpus?: CaseLawCorpusDependencies;
  judges?: CaseLawJudgeDependencies;
  /** Test seam for the external raw-object store. */
  sourceFingerprintFromStoredRaw?:
    ((key: string, owner: CaseLawPayloadOwner) => Promise<string>) | undefined;
};
