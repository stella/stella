import { panic, Result } from "better-result";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  not,
  or,
  type SQL,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";

import {
  DECISION_TEXT_ABSENCE_METADATA_KEY,
  DECISION_TEXT_ABSENCE_VERSION_METADATA_KEY,
  DECISION_TEXT_FIELD,
  DECISION_TEXT_FIELD_KEYS,
  type DecisionTextFieldKey,
} from "@stll/api-contract/case-law-text-field";
import {
  ADAPTER_KEYS,
  type AdapterKey,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import { getIngestionDiagnosticsSink } from "@stll/case-law-ingestion-core/ingestion-diagnostics-sink";
import {
  STORED_RAW_REPARSE_REJECTION,
  StoredRawReadError,
  storedRawResultReader,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  SourceAdapter,
  StoredRawReparseInput,
  StoredRawReparseOutcome,
  StoredRawReparseRejection,
  StoredRawResultReader,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  PARSER_REPARSE_FEATURES,
  PARSER_VERSION_SCOPES,
  storedFeaturesForParserReparseScope,
} from "@stll/case-law-ingestion-core/parser-reparse-scopes";
import type { ParserReparseScope } from "@stll/case-law-ingestion-core/parser-reparse-scopes";
import { PlainTextError } from "@stll/case-law-ingestion-core/plain-text";
import {
  SHARED_TEXT_RULE_BASELINE_EPOCH,
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
  sharedTextRuleEpoch,
  type SharedTextRuleId,
  type SharedTextRuleVersionVector,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import { CITATION_SCOPE_METADATA_KEY } from "@stll/case-law-parsers/citation-scopes";
import { CZ_NS_SBIRKA_MAIN_READING_RUN_COUNT_EVENT } from "@stll/case-law-parsers/cz-ns-sbirka";
import type { DecisionPrimaryReferenceType } from "@stll/legal-ast/decision-identifier";
import { hasReadableAst, hasUsableAst } from "@stll/legal-ast/document-ast";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { DecisionSection, EmptyAst } from "@stll/legal-ast/document-types";

import { storedDecisionSharedTextRuleEpoch } from "@/api/db/case-law-parsed-input-state";
// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
import { allOf, anyOf } from "@/api/db/predicates";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawReplayBatches,
  caseLawReplayBlocked,
  PARSED_INPUT_STATE,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  CASE_LAW_CITATION_EXTRACTION_VERSION,
  writeRewritesCitations,
} from "@/api/handlers/case-law/ingestion/citation-extraction-version";
import { metadataUrlSchemaForAdapter } from "@/api/handlers/case-law/ingestion/metadata-url-schemas";
import {
  caseLawCanonicalPayload,
  isRefreshComparedColumn,
  storedColumnsDiffer,
} from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
import type { RefreshComparedColumn } from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
import { processStoredDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { partialObservationMetadata } from "@/api/handlers/case-law/ingestion/pipeline/decision-existing";
import {
  checkStoredIdentityConflictTx,
  findIdentityRowTx,
  type IdentityRow,
  persistedSourceDocumentIdOf,
  readObservedDecision,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import {
  planDecisionPayload,
  readPreservedPayload,
  reusedCitationScopeEnvelopeOf,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-plan";
import { planDecisionProjection } from "@/api/handlers/case-law/ingestion/pipeline/decision-projection";
import {
  describeDecisionRow,
  identifiersRewritten,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-row-update";
import {
  planStoredDerivations,
  STORED_DERIVATION_REFUSAL,
  type StoredDerivationRefusal,
  storedDerivationVersions,
  writeStoredDerivationsTx,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-stored-derivations";
import { caseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { classifyObservation } from "@/api/handlers/case-law/ingestion/pipeline/observation-shape";
import {
  type DerivedOutputVersions,
  PROCESS_DECISION_KEPT,
  PROCESS_DECISION_STATUS,
  type ProcessResult,
  processResultForCorpusOutcome,
  type StoredProcessResult,
  type StoredRederivation,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import {
  createSourceContractResolver,
  type SourceContract,
  type SourceContractResolver,
} from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { readStoredCorpusCopy } from "@/api/handlers/case-law/ingestion/pipeline/stored-corpus-copy";
import { plainTextRefusalOf } from "@/api/handlers/case-law/ingestion/plain-text-refusal";
import { shouldSkipRefresh } from "@/api/handlers/case-law/ingestion/refresh-policy";
import {
  REPLAY_ROW_OUTCOME,
  REPLAY_UNWRITTEN,
  type ReplayRowOutcome,
  type ReplayUnwritten,
} from "@/api/handlers/case-law/ingestion/replay-failure";
import { planDecisionReviews } from "@/api/handlers/case-law/ingestion/review-extractors";
import { CASE_LAW_REVIEW_EXTRACTION_VERSION } from "@/api/handlers/case-law/ingestion/review-outcomes";
import { olderSharedTextRule } from "@/api/handlers/case-law/ingestion/shared-text-rule-replay";
import { composeWithStoredSupplements } from "@/api/handlers/case-law/ingestion/supplement-composition";
import {
  DOCUMENT_REMOVAL,
  withdrawCaseLawDecisionDocument,
} from "@/api/handlers/case-law/withdraw-document";
import type { WithdrawCaseLawDecisionDocumentOutcome } from "@/api/handlers/case-law/withdraw-document";
import type { SafeId } from "@/api/lib/branded-types";
import { preserveStoredTextAfterParseFailure } from "@/api/lib/case-law/decision-text";
import {
  type DecisionTextAvailabilityColumns,
  decisionTextAvailabilitySelection,
} from "@/api/lib/case-law/decision-text-availability";
import {
  bindAdmittedCaseLawEnvelopeObjects,
  type CaseLawPayloadOwner,
  caseLawPayloadOwnerFromRow,
  caseLawPayloadOwnerFromSelection,
  type CaseLawPayloadRawReader,
  readAdmittedCaseLawPayload,
} from "@/api/lib/case-law/payload-read-admission";
import {
  type StoredDocumentPart,
  storedDocumentParts,
  type StoredDocumentReadOptions,
} from "@/api/lib/case-law/stored-document";
import { corpusCarriesDocument } from "@/api/lib/case-law/stored-payload";
import { lockCaseLawDecisionRows } from "@/api/lib/db/aggregate-lock";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import {
  timestampCasToken,
  timestampMatchesCasToken,
} from "@/api/lib/db/timestamp-cas";
import { CorpusMemberDigestMismatchError } from "@/api/lib/errors/tagged-errors";
import type { DatabaseError } from "@/api/lib/errors/tagged-errors";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { openCorpusPackBatch } from "@/api/lib/legal-search/corpus-pack-batch";
import type {
  CorpusPackBatch,
  CorpusPackBatchOutcomes,
} from "@/api/lib/legal-search/corpus-pack-batch";
import {
  corpusContentHash,
  corpusReadFailureIsPermanent,
  storedCorpusWrite,
} from "@/api/lib/legal-search/corpus-storage";
import type { CorpusPayload } from "@/api/lib/legal-search/corpus-storage";
import { sessionTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
import { readStoredCzNsCollectionEntry } from "@/api/lib/legal-search/cz-ns-collection-entry";
import { payloadCarriesDocument } from "@/api/lib/legal-search/decision-body-state";
import {
  assertDecisionLanguageIdentity,
  decisionReplayIdentity,
} from "@/api/lib/legal-search/decision-language-identity";
import { decisionSections } from "@/api/lib/legal-search/decision-payload";
import {
  checkStoredPayloadDigest,
  UNNAMED_PAYLOAD_KEY,
} from "@/api/lib/legal-search/raw-source-storage";
import type { UnnamedPayloadKey } from "@/api/lib/legal-search/raw-source-storage";
import type { S3CredentialRefreshOptions } from "@/api/lib/s3/credential-guard";

import {
  addCitationComparison,
  addLawLinks,
  citationsRewritten,
  compareReplayCitations,
  emptyCitationTotals,
  emptyLawLinkTotals,
  plannedReplayCitations,
  readReplayLawLinks,
  REPLAY_CITATION_LOSS_POLICY,
  type ReplayCitationComparison,
  type ReplayCitationLossPolicy,
  type ReplayCitationTotals,
  type ReplayLawLinks,
  type ReplayLawLinkTotals,
  type ReplayPlannedCitations,
  storedPlanCitations,
} from "./replay-citations";
/**
 * Re-parse decisions a source already ingested, from the raw payload stored
 * with them, without asking the publisher for anything.
 *
 * Two properties shape everything below.
 *
 * The re-parsed result goes through `processStoredDecision`, the same
 * persistence owner a crawl feeds, with the captured raw input fenced. Corpus-object storage, the content hash, the search
 * projection's staleness marker and citation extraction therefore behave
 * exactly as they do on a live crawl. Writing `fulltext`/`document_ast`
 * straight onto the row would bypass all of it and leave the projection
 * pointing at superseded content.
 *
 * The walk is a keyset over `(created_at, id)` whose boundary is resolved
 * in-database from the cursor row's id. `created_at` does not move when a
 * replay rewrites a row, so the traversal order is stable across runs, and
 * the boundary never round-trips through a millisecond-precision JS `Date`,
 * so it can neither re-serve nor skip the row it stopped on.
 *
 * What counts as a change is the payload the row would store, not the source
 * hash. The source hash covers the publisher's document, which by definition
 * did not move here: the whole point of a replay is that the bytes are the
 * ones already stored. A parser that restructures a document without
 * changing its words leaves that hash exactly where it was, so a replay
 * keyed on it would report every such migration as "unchanged" and apply
 * none of them. The comparison is therefore over the canonical payload the
 * row would store and the source-side refresh check; where it says the row
 * would change, the write is made under
 * `DECISION_REFRESH.ALWAYS`, since the pipeline's own dedup asks the
 * source-hash question this one deliberately does not.
 *
 * Equal output may still need a provenance write when its parser or input
 * proof changed. Once the exact current input and parser are proved, another
 * equal parse leaves the decision and watermark untouched. The corpus writer
 * also skips re-uploading objects whose derived keys already match.
 *
 * One outcome is outside that path. A row whose payload re-parses to no
 * document produces no result for the pipeline to write, so what is stored
 * stands however wrong a later parser says it was. Under
 * `REPLAY_REJECTION_POLICY.WITHDRAW_NO_DOCUMENT` such a row has its document
 * taken back instead — the row, its metadata and its stored payload are
 * kept, so a parser fix can still replay it into a document later. A row a
 * shared text rule refused keeps its document under either policy: the
 * refusal says nothing about whether the source holds one.
 */
import {
  classifyReplayFailure,
  isEngineLoadOrigin,
  REPLAY_PREVIEW_FAILURE,
  replayAdapterError,
  type ReplayAdapterFailureOrigin,
  replayAdapterFailureOrigin,
  type ReplayFailure,
  replayFailure,
  ReplayStageError,
  ReplayWriteError,
} from "./replay-failure";
import { replayInputOpen, replayRawAvailable } from "./replay-input";

export { REPLAY_ROW_OUTCOME, REPLAY_UNWRITTEN };
export type { ReplayRowOutcome, ReplayUnwritten };

/**
 * Columns a replay reads: everything the adapter needs to rebuild its
 * result, plus what decides whether replaying it would change the row.
 */
export type ReplayDecisionRow = DecisionTextAvailabilityColumns & {
  id: SafeId<"caseLawDecision">;
  caseNumber: string;
  caseNumberType: DecisionPrimaryReferenceType;
  country: string;
  sourceDocumentId: string | null;
  language: string;
  court: string;
  ecli: string | null;
  decisionDate: string | null;
  decisionType: string | null;
  sourceUrl: string | null;
  documentUrl: string | null;
  metadata: Record<string, unknown> | null;
  sourceHash: string | null;
  /**
   * Hash of the stored canonical payload. Null while the payload lives only
   * in the row's own columns; see {@link storedPayloadMatches}.
   */
  contentHash: string | null;
  parserVersion: number | null;
  /** Exact revision compared under the fixed-point row lock, not a batch identity. */
  updateToken: TimestampCasToken;
  sourceRawS3Key: string;
  sourceRawContentType: string | null;
  corpusMirrorStatus: (typeof CASE_LAW_CORPUS_MIRROR_STATUS)[keyof typeof CASE_LAW_CORPUS_MIRROR_STATUS];
  /** The identifier rows it holds, read once for its whole page. */
  identifiers: HeldIdentifier[];
};

/** One stored identifier row, as the writer compares it with its own. */
type HeldIdentifier = NonNullable<
  Parameters<typeof identifiersRewritten>[1]
>["identifiers"][number];

/**
 * What a run does with a row whose re-parse yields no document.
 *
 * Reporting is the default because a re-parse that finds nothing is
 * usually the adapter, not the row: a payload it cannot read today may
 * replay cleanly after the next parser fix. Withdrawing is the opposite
 * claim — the stored text was never a document — and is opted into per
 * run, since it is the one replay outcome that removes text.
 */
export const REPLAY_REJECTION_POLICY = {
  /** Count it, name it in the report, leave the row alone. */
  REPORT: "report",
  /** Take back the stored document of a row that re-parses to none. */
  WITHDRAW_NO_DOCUMENT: "withdraw-no-document",
} as const;

export type ReplayRejectionPolicy =
  (typeof REPLAY_REJECTION_POLICY)[keyof typeof REPLAY_REJECTION_POLICY];

/**
 * The withdrawal a run performs, as a seam.
 *
 * Structural rather than the imported function's own type, so a test can
 * stand in for it without reaching object storage, and so the module
 * depends on the shape it calls rather than on that function's options.
 */
type WithdrawDocument = (options: {
  decisionId: SafeId<"caseLawDecision">;
  /** Replay removes only what a re-parse found to be no document. */
  removal: typeof DOCUMENT_REMOVAL.PARSE_YIELDED_NO_DOCUMENT;
  reason: string;
  scopedDb: ScopedDb;
}) => Promise<Result<WithdrawCaseLawDecisionDocumentOutcome, DatabaseError>>;

export const CASE_LAW_REPLAY_SCOPE = {
  SOURCE: { type: "source" },
} as const;

/**
 * Exact subset of one source a replay walks. A discriminator makes adding a
 * future dependency scope an explicit query and cursor-boundary decision.
 */
export type CaseLawReplayScope =
  | (typeof CASE_LAW_REPLAY_SCOPE)[keyof typeof CASE_LAW_REPLAY_SCOPE]
  | { type: "decision"; decisionId: SafeId<"caseLawDecision"> }
  /** The decisions an operator names (`--decision`), each of this source. */
  | {
      type: "decisions";
      decisionIds: readonly [
        SafeId<"caseLawDecision">,
        ...SafeId<"caseLawDecision">[],
      ];
    }
  | { type: "court"; court: string }
  | { type: "celex"; celex: string }
  /**
   * The decisions a parser version wrote. A version that stored a defect is
   * a window of rows, and naming it replays that window and nothing else.
   */
  | { type: "parser-version"; parserVersion: number };

const replayScopePredicate = (scope: CaseLawReplayScope): SQL | undefined => {
  switch (scope.type) {
    case "source":
      return undefined;
    case "decision":
      return eq(caseLawDecisions.id, scope.decisionId);
    case "decisions":
      return inArray(caseLawDecisions.id, [...scope.decisionIds]);
    case "court":
      return eq(caseLawDecisions.court, scope.court);
    case "celex":
      return sql`${caseLawDecisions.metadata}->>'celex' = ${scope.celex}`;
    case "parser-version":
      return eq(caseLawDecisions.parserVersion, scope.parserVersion);
    default:
      scope satisfies never;
      return panic(`Unhandled scope: ${String(scope)}`);
  }
};

/** Operator replay keeps its timestamp order; background work walks only parser lag by ID. */
export const BACKGROUND_REPLAY_PREVIEW_SUFFIX = ":dry-run";

type ReplaySelection =
  | { type: "operator" }
  | {
      type: "background";
      adapterKey?: AdapterKey;
      currentParserVersion: number;
      targetSharedTextRuleVersions?: SharedTextRuleVersionVector;
      mode: "enrolled" | "dry-run";
    };

const targetRuleEpoch = (target = SHARED_TEXT_RULE_CURRENT_VERSIONS) =>
  sharedTextRuleEpoch(target);

const OPERATOR_REPLAY_SELECTION = { type: "operator" } as const;

type SelectReplayPageOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  scope: CaseLawReplayScope;
  selection?: ReplaySelection;
  /** Boundary row id; the page returns rows strictly after it. */
  after: SafeId<"caseLawDecision"> | null;
  /** Last row of the run; the page returns nothing past it. */
  until: SafeId<"caseLawDecision">;
  limit: number;
};

/**
 * The rows a replay may visit: this source, this scope, a stored payload to
 * replay from, and text that is shown.
 *
 * A redacted or withdrawn row is excluded because its payload was taken off
 * deliberately and a replay must not put text back on it; only its owner
 * ends a withdrawal (`OwnWithdrawalEnd`). A row without a stored key is
 * excluded because there is nothing local to replay from; those rows are
 * counted separately by {@link countReplayability}. Shared by the page query
 * and the end boundary so the two cannot disagree about what the scope holds.
 */
const replayableRows = (
  sourceId: SafeId<"caseLawSource">,
  scope: CaseLawReplayScope,
): SQL | undefined =>
  and(
    eq(caseLawDecisions.sourceId, sourceId),
    replayScopePredicate(scope),
    replayRawAvailable(),
  );

/** The rows an operator walk visits after `after`, in its `(created_at, id)` order. */
const operatorAfter = (
  after: SafeId<"caseLawDecision"> | null,
): SQL | undefined =>
  after === null
    ? undefined
    : sql`(${caseLawDecisions.createdAt}, ${caseLawDecisions.id}) > (select b.created_at, b.id from case_law_decisions b where b.id = ${after})`;

/**
 * The comparison of a row's stored parse with its current input, made by the
 * database function the `parsed_input_state` trigger also calls.
 */
const parsedInputStateOf = () =>
  sql<string>`case_law_parsed_input_state(
    ${caseLawDecisions.sourceHash},
    ${caseLawDecisions.sourceHashVersion},
    ${caseLawDecisions.sourceRawS3Key},
    ${caseLawDecisions.parsedSourceHash},
    ${caseLawDecisions.parsedSourceHashVersion},
    ${caseLawDecisions.parsedSourceRawS3Key}
  )`;

/** One database predicate owns successful parsing of the current raw input. */
export const parsedReplayInputPredicate = (
  targetParserVersion: number,
  target = SHARED_TEXT_RULE_CURRENT_VERSIONS,
) =>
  sql<boolean>`coalesce((
    ${caseLawDecisions.parserVersion} >= ${targetParserVersion}
    AND NOT (${olderSharedTextRule("replay", target)})
    AND ${parsedInputStateOf()} = ${PARSED_INPUT_STATE.PARSED}
  ), false)`;

/**
 * The rows background replay has not brought current, as disjoint arms.
 * Native parser arms use the replay-pending index. The shared-rule arm uses
 * the epoch index to exclude current rows before checking its predicates.
 */
const REGISTERED_BACKGROUND_REPLAY_ARMS = [
  "unversioned",
  "older-parser",
  "older-shared-text-rule",
  "unparsed",
  "underived",
] as const;

export type BackgroundReplayArm =
  (typeof REGISTERED_BACKGROUND_REPLAY_ARMS)[number];

const nativeBackgroundReplayArms = REGISTERED_BACKGROUND_REPLAY_ARMS.filter(
  (arm) => arm !== "older-shared-text-rule",
);
const backgroundReplayArms = (target?: SharedTextRuleVersionVector) =>
  targetRuleEpoch(target) > SHARED_TEXT_RULE_BASELINE_EPOCH
    ? REGISTERED_BACKGROUND_REPLAY_ARMS
    : nativeBackgroundReplayArms;

export const BACKGROUND_REPLAY_ARMS = backgroundReplayArms();

export const backgroundReplayArmPredicate = (
  arm: BackgroundReplayArm,
  currentParserVersion: number,
  target = SHARED_TEXT_RULE_CURRENT_VERSIONS,
): SQL | undefined => {
  switch (arm) {
    case "unversioned":
      return isNull(caseLawDecisions.parserVersion);
    case "older-parser":
      return lt(caseLawDecisions.parserVersion, currentParserVersion);
    case "older-shared-text-rule":
      return targetRuleEpoch(target) > SHARED_TEXT_RULE_BASELINE_EPOCH
        ? and(
            eq(caseLawDecisions.parserVersion, currentParserVersion),
            olderSharedTextRule("replay", target),
            or(
              eq(caseLawDecisions.parsedInputState, PARSED_INPUT_STATE.PARSED),
              and(
                isNull(caseLawDecisions.parsedInputState),
                sql`${parsedInputStateOf()} = ${PARSED_INPUT_STATE.PARSED}`,
              ),
            ),
          )
        : sql`false`;
    case "unparsed":
      return and(
        eq(caseLawDecisions.parserVersion, currentParserVersion),
        eq(caseLawDecisions.parsedInputState, PARSED_INPUT_STATE.UNPARSED),
      );
    // A row written before the state trigger and not yet derived falls back
    // to the same comparison, so the selection is the same before and after
    // derivation. The arm goes once every row is derived.
    case "underived":
      return and(
        eq(caseLawDecisions.parserVersion, currentParserVersion),
        isNull(caseLawDecisions.parsedInputState),
        sql`${parsedInputStateOf()} = ${PARSED_INPUT_STATE.UNPARSED}`,
      );
    default:
      arm satisfies never;
      return panic(`Unhandled background replay arm: ${String(arm)}`);
  }
};

// The installed baseline is null. Keep this fence off the epoch expression
// index so a native replay still reads through the parser-lag indexes.
const sharedTextRuleEpochCanBeReplayed = (target: number) =>
  or(
    isNull(caseLawDecisions.sharedTextRuleEpoch),
    lte(caseLawDecisions.sharedTextRuleEpoch, target),
  );

export type ReplayReadmissionTarget = {
  versions: SharedTextRuleVersionVector;
  rejectionEpoch?: number | SQLWrapper;
};

const DEFAULT_REPLAY_READMISSION_TARGET = {
  versions: SHARED_TEXT_RULE_CURRENT_VERSIONS,
};

/** Old writers may restore an earlier parser, but replay never downgrades one. */
export const replayReadmissionInputPredicate = (
  targetParserVersion: number,
  {
    versions,
    rejectionEpoch,
  }: ReplayReadmissionTarget = DEFAULT_REPLAY_READMISSION_TARGET,
) =>
  sql<boolean>`coalesce((${and(
    replayRawAvailable(),
    eq(
      caseLawDecisions.corpusMirrorStatus,
      CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
    ),
    or(
      isNull(caseLawDecisions.parserVersion),
      lte(caseLawDecisions.parserVersion, targetParserVersion),
    ),
    sharedTextRuleEpochCanBeReplayed(sharedTextRuleEpoch(versions)),
    rejectionEpoch === undefined
      ? not(parsedReplayInputPredicate(targetParserVersion, versions))
      : olderSharedTextRule("replay", versions, rejectionEpoch),
  )}), false)`;

const REPLAY_READMISSION_DISPOSITIONS = [
  {
    status: "completed",
    outcomes: [REPLAY_ROW_OUTCOME.APPLIED, REPLAY_ROW_OUTCOME.UNCHANGED],
    result: "success",
  },
  { status: "superseded", outcomes: [null], result: "unconsumed" },
  {
    status: "blocked",
    outcomes: [REPLAY_ROW_OUTCOME.REJECTED],
    result: "older-shared-rule",
  },
  // Held where the write could not derive the row's citations or reviews:
  // read once more in this parser generation, so a row held before a
  // replay could derive them from its stored document is derived. A row
  // held again stays held.
  {
    status: "blocked",
    outcomes: [REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE],
    result: "held-once",
  },
] as const;

type ReplayReadmissionRow = Pick<
  typeof caseLawReplayBatches.$inferSelect,
  | "status"
  | "outcome"
  | "applied"
  | "blocked"
  | "readmissions"
  | "sharedTextRuleEpoch"
>;

/**
 * Whether a blocked receipt was rejected, so its readmission is read against
 * the shared rule epoch that rejected it. A held receipt's row is read as
 * every other receipt's: whether its input is still to be parsed.
 */
export const replayReceiptRejected = (
  row: Pick<ReplayReadmissionRow, "status" | "outcome">,
) => row.status === "blocked" && row.outcome === REPLAY_ROW_OUTCOME.REJECTED;

export const canReadmitReplayBatch = (
  row: ReplayReadmissionRow,
  targetSharedTextRuleEpoch: number,
) =>
  REPLAY_READMISSION_DISPOSITIONS.some(
    (rule) =>
      row.status === rule.status &&
      rule.outcomes.some((outcome) => row.outcome === outcome) &&
      (rule.result !== "unconsumed" ||
        (row.applied === 0 && row.blocked === 0)) &&
      (rule.result !== "older-shared-rule" ||
        row.sharedTextRuleEpoch < targetSharedTextRuleEpoch) &&
      (rule.result !== "held-once" || row.readmissions === 0),
  );

/** The selector and locked owner consume the same readmission dispositions. */
const replayBatchReadmissionPredicate = (
  target = SHARED_TEXT_RULE_CURRENT_VERSIONS,
) => {
  const targetEpoch = sharedTextRuleEpoch(target);
  return sql<boolean>`coalesce((${anyOf(
    REPLAY_READMISSION_DISPOSITIONS.filter(
      (rule) =>
        rule.result !== "older-shared-rule" ||
        targetEpoch > SHARED_TEXT_RULE_BASELINE_EPOCH,
    ).map((rule) =>
      and(
        eq(caseLawReplayBatches.status, rule.status),
        anyOf(
          rule.outcomes.map((outcome) =>
            outcome === null
              ? isNull(caseLawReplayBatches.outcome)
              : eq(caseLawReplayBatches.outcome, outcome),
          ),
        ),
        rule.result === "unconsumed"
          ? and(
              eq(caseLawReplayBatches.applied, 0),
              eq(caseLawReplayBatches.blocked, 0),
            )
          : undefined,
        rule.result === "older-shared-rule"
          ? and(
              lt(caseLawReplayBatches.sharedTextRuleEpoch, targetEpoch),
              olderSharedTextRule(
                "replay",
                target,
                caseLawReplayBatches.sharedTextRuleEpoch,
              ),
            )
          : undefined,
        rule.result === "held-once"
          ? eq(caseLawReplayBatches.readmissions, 0)
          : undefined,
      ),
    ),
  )}), false)`;
};

type BackgroundReplaySelection = Extract<
  ReplaySelection,
  { type: "background" }
>;

/** A terminal receipt identifies a decision's exact retained input and native parser. */
export const replayBlockedRawGeneration = (targetParserVersion: number) =>
  and(
    eq(caseLawReplayBlocked.sourceId, caseLawDecisions.sourceId),
    eq(caseLawReplayBlocked.decisionId, caseLawDecisions.id),
    // Unknown legacy receipts cannot identify a consumed object.
    eq(caseLawReplayBlocked.sourceRawS3Key, caseLawDecisions.sourceRawS3Key),
    eq(caseLawReplayBlocked.parserVersionTo, targetParserVersion),
  );

const sharedOrAdapterReplayScope = (
  adapterKey: AdapterKey | undefined,
  target: SharedTextRuleVersionVector | undefined,
) => {
  const scope = parserScopePredicate(adapterKey);
  return scope === undefined ||
    targetRuleEpoch(target) === SHARED_TEXT_RULE_BASELINE_EPOCH
    ? scope
    : or(scope, olderSharedTextRule("replay", target));
};

const blockedReplayReceiptOutcome = ({
  currentParserVersion,
  targetSharedTextRuleVersions,
}: Pick<
  BackgroundReplaySelection,
  "currentParserVersion" | "targetSharedTextRuleVersions"
>) => {
  const targetEpoch = targetRuleEpoch(targetSharedTextRuleVersions);
  const rejected = eq(
    caseLawReplayBlocked.outcome,
    REPLAY_ROW_OUTCOME.REJECTED,
  );
  const parsed = parsedReplayInputPredicate(
    currentParserVersion,
    targetSharedTextRuleVersions,
  );
  // Keep the installed baseline on the original native receipt plan.
  if (targetEpoch === SHARED_TEXT_RULE_BASELINE_EPOCH) {
    return or(rejected, parsed);
  }
  return or(
    and(
      rejected,
      or(
        gte(caseLawReplayBlocked.sharedTextRuleEpoch, targetEpoch),
        not(
          olderSharedTextRule(
            "replay",
            targetSharedTextRuleVersions,
            caseLawReplayBlocked.sharedTextRuleEpoch,
          ),
        ),
      ),
    ),
    and(ne(caseLawReplayBlocked.outcome, REPLAY_ROW_OUTCOME.REJECTED), parsed),
  );
};

/** What excludes a pending row from the background replay, whatever its arm. */
const backgroundReplayExclusions = (
  selection: BackgroundReplaySelection,
  tx: Pick<Transaction, "select">,
): SQL | undefined =>
  and(
    sharedTextRuleEpochCanBeReplayed(
      targetRuleEpoch(selection.targetSharedTextRuleVersions),
    ),
    sharedOrAdapterReplayScope(
      selection.adapterKey,
      selection.targetSharedTextRuleVersions,
    ),
    // Durable reservations are recovered through pendingBatch; the sweep
    // must not bypass a row's backoff or reselect a terminal receipt.
    // Existence predicates let the planner combine receipt exclusions
    // with owner RLS checks; scalar subplans repeat their startup cost.
    sql<boolean>`NOT EXISTS (${tx
      .select({ present: sql<boolean>`true` })
      .from(caseLawReplayBatches)
      .where(
        and(
          eq(caseLawReplayBatches.sourceId, caseLawDecisions.sourceId),
          // Exhausted previews exclude only this dry-run parser generation.
          or(
            sql`right(${caseLawReplayBatches.id}, length(${BACKGROUND_REPLAY_PREVIEW_SUFFIX})) <> ${BACKGROUND_REPLAY_PREVIEW_SUFFIX}`,
            selection.mode === "dry-run"
              ? eq(
                  caseLawReplayBatches.outcome,
                  REPLAY_PREVIEW_FAILURE.RETRY_EXHAUSTED,
                )
              : undefined,
          ),
          eq(caseLawReplayBatches.firstDecisionId, caseLawDecisions.id),
          eq(
            caseLawReplayBatches.sourceRawS3Key,
            caseLawDecisions.sourceRawS3Key,
          ),
          eq(
            caseLawReplayBatches.parserVersionTo,
            selection.currentParserVersion,
          ),
          // Reopening is bounded and fenced by the locked reservation owner.
          not(
            replayBatchReadmissionPredicate(
              selection.targetSharedTextRuleVersions,
            ),
          ),
        ),
      )
      .limit(1)})`,
    noBlockingReplayReceipt(selection, tx),
  );

/**
 * No terminal receipt ends the row's current raw input for this parser: the
 * one rule that keeps a row out of the background replay, asked by the
 * selection the reservation and its allowance probe both sweep with.
 */
const noBlockingReplayReceipt = (
  selection: Pick<
    BackgroundReplaySelection,
    "currentParserVersion" | "targetSharedTextRuleVersions"
  >,
  tx: Pick<Transaction, "select">,
) =>
  sql<boolean>`NOT EXISTS (${tx
    .select({ present: sql<boolean>`true` })
    .from(caseLawReplayBlocked)
    .where(
      and(
        replayBlockedRawGeneration(selection.currentParserVersion),
        blockedReplayReceiptOutcome(selection),
      ),
    )
    .limit(1)})`;

export const replaySelectionPredicate = (
  selection: ReplaySelection,
  tx: Pick<Transaction, "select">,
): SQL | undefined => {
  switch (selection.type) {
    case "operator":
      return undefined;
    case "background":
      return and(
        anyOf(
          backgroundReplayArms(selection.targetSharedTextRuleVersions).map(
            (arm) =>
              backgroundReplayArmPredicate(
                arm,
                selection.currentParserVersion,
                selection.targetSharedTextRuleVersions,
              ),
          ),
        ),
        backgroundReplayExclusions(selection, tx),
      );
    default:
      selection satisfies never;
      return panic(`Unhandled replay selection: ${String(selection)}`);
  }
};

const parserReparseScopeForAdapter = (
  adapterKey: AdapterKey,
): ParserReparseScope => PARSER_VERSION_SCOPES[adapterKey].scope;

const parserScopePredicate = (
  adapterKey: AdapterKey | undefined,
): SQL | undefined => {
  if (adapterKey === undefined) {
    return undefined;
  }
  const scope = parserReparseScopeForAdapter(adapterKey);
  if (scope.type === "all") {
    return undefined;
  }
  const selectors = storedFeaturesForParserReparseScope(
    scope,
    PARSER_REPARSE_FEATURES,
  );
  return anyOf(
    selectors.map((feature) => {
      const column = sql.identifier(feature.column);
      if (feature.jsonbPath === undefined) {
        return isNotNull(column);
      }
      return sql`${column} #> ${feature.jsonbPath} IS NOT NULL`;
    }),
  );
};

type SelectScopeEndOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  scope: CaseLawReplayScope;
  selection?: ReplaySelection;
};

/**
 * Last row the run will visit, read once before the walk starts.
 *
 * An unleased run (every dry run) walks alongside the source's ingestion, so
 * without a frozen end the scope grows under the walk and rows written after
 * the run began are replayed by it. Freezing the end also bounds the walk:
 * it terminates on the rows that existed when it was asked to.
 *
 * Null where the scope holds nothing to replay.
 */
type ReplayScopeEndQueryOptions = Omit<SelectScopeEndOptions, "scopedDb">;
export const buildReplayScopeEndQuery = (
  tx: Transaction,
  {
    sourceId,
    scope,
    selection = OPERATOR_REPLAY_SELECTION,
  }: ReplayScopeEndQueryOptions,
) =>
  tx
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .where(
      and(
        replayableRows(sourceId, scope),
        replaySelectionPredicate(selection, tx),
      ),
    )
    .orderBy(() => [
      ...(selection.type === "background"
        ? [desc(caseLawDecisions.id)]
        : [desc(caseLawDecisions.createdAt), desc(caseLawDecisions.id)]),
    ])
    .limit(1);

export const selectScopeEnd = async ({
  scopedDb,
  sourceId,
  scope,
  selection = OPERATOR_REPLAY_SELECTION,
}: SelectScopeEndOptions): Promise<SafeId<"caseLawDecision"> | null> => {
  const last = (
    await scopedDb((tx) =>
      buildReplayScopeEndQuery(tx, { sourceId, scope, selection }),
    )
  ).at(0);
  return last?.id ?? null;
};

/** Production query builder exposed so planner guards explain the actual selector. */
export const buildReplayPageQuery = (
  tx: Transaction,
  {
    sourceId,
    scope,
    after,
    until,
    limit,
    selection = OPERATOR_REPLAY_SELECTION,
  }: Omit<SelectReplayPageOptions, "scopedDb">,
) => {
  const afterPredicate = () => {
    if (after === null) {
      return undefined;
    }
    if (selection.type === "background") {
      return gt(caseLawDecisions.id, after);
    }
    return operatorAfter(after);
  };
  return tx
    .select({
      id: caseLawDecisions.id,
      caseNumber: caseLawDecisions.caseNumber,
      caseNumberType: caseLawDecisions.caseNumberType,
      country: caseLawDecisions.country,
      sourceDocumentId: caseLawDecisions.sourceDocumentId,
      language: caseLawDecisions.language,
      court: caseLawDecisions.court,
      ecli: caseLawDecisions.ecli,
      decisionDate: caseLawDecisions.decisionDate,
      decisionType: caseLawDecisions.decisionType,
      sourceUrl: caseLawDecisions.sourceUrl,
      documentUrl: caseLawDecisions.documentUrl,
      metadata: caseLawDecisions.metadata,
      sourceHash: caseLawDecisions.sourceHash,
      contentHash: caseLawDecisions.contentHash,
      parserVersion: caseLawDecisions.parserVersion,
      updateToken: timestampCasToken(caseLawDecisions.updatedAt),
      sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
      sourceRawContentType: caseLawDecisions.sourceRawContentType,
      corpusMirrorStatus: caseLawDecisions.corpusMirrorStatus,
      ...decisionTextAvailabilitySelection(caseLawDecisions),
    })
    .from(caseLawDecisions)
    .where(
      and(
        replayableRows(sourceId, scope),
        replaySelectionPredicate(selection, tx),
        // Both boundary rows' `(created_at, id)` are looked up by id inside
        // the database, so the comparisons stay at the column's microsecond
        // precision. A boundary carried out as a JS `Date` would be
        // truncated to milliseconds, and an ascending keyset over a
        // truncated boundary re-serves the row it stopped on forever.
        afterPredicate(),
        selection.type === "background"
          ? lte(caseLawDecisions.id, until)
          : sql`(${caseLawDecisions.createdAt}, ${caseLawDecisions.id}) <= (select e.created_at, e.id from case_law_decisions e where e.id = ${until})`,
      ),
    )
    .orderBy(() => [
      ...(selection.type === "background"
        ? [asc(caseLawDecisions.id)]
        : [asc(caseLawDecisions.createdAt), asc(caseLawDecisions.id)]),
    ])
    .limit(limit);
};

/** One page of the run's rows, oldest first, up to its frozen end. */
export const selectReplayPage = async ({
  scopedDb,
  ...options
}: SelectReplayPageOptions): Promise<ReplayDecisionRow[]> =>
  await scopedDb(async (tx) => {
    const rows = (await buildReplayPageQuery(tx, options)).flatMap((row) =>
      row.sourceRawS3Key === null
        ? []
        : [{ ...row, sourceRawS3Key: row.sourceRawS3Key }],
    );
    if (rows.length === 0) {
      return [];
    }
    // One read for the page: whether a write would rewrite a row's
    // identifiers is part of whether it would change the row at all.
    const identifiers = await tx
      .select({
        decisionId: caseLawDecisionIdentifiers.decisionId,
        type: caseLawDecisionIdentifiers.type,
        normalizedValue: caseLawDecisionIdentifiers.normalizedValue,
        value: caseLawDecisionIdentifiers.value,
        declaredAt: caseLawDecisionIdentifiers.declaredAt,
        independentClaims: caseLawDecisionIdentifiers.independentClaims,
      })
      .from(caseLawDecisionIdentifiers)
      .where(
        inArray(
          caseLawDecisionIdentifiers.decisionId,
          rows.map(({ id }) => id),
        ),
      );
    // Every row holds a list, empty until its rows are added.
    const held = new Map<string, HeldIdentifier[]>(
      rows.map(({ id }) => [id, []]),
    );
    for (const { decisionId, ...identifier } of identifiers) {
      held.get(decisionId)?.push(identifier);
    }
    return rows.map((row) => ({
      ...row,
      identifiers:
        held.get(row.id) ?? panic("A page row's identifier list is missing"),
    }));
  });

/**
 * Each arm reads in its index order and stops at the first match. Native
 * parser arms use the replay-pending index. Shared-rule work uses the
 * source's stale epoch range.
 */
export const buildBackgroundReplayProbe = (
  tx: Transaction,
  {
    sourceId,
    adapterKey,
    currentParserVersion,
    targetSharedTextRuleVersions,
    mode,
  }: {
    sourceId: SafeId<"caseLawSource">;
    adapterKey?: AdapterKey;
    currentParserVersion: number;
    targetSharedTextRuleVersions?: SharedTextRuleVersionVector;
    mode: "enrolled" | "dry-run";
  },
) => {
  const selection = {
    type: "background",
    ...(adapterKey === undefined ? {} : { adapterKey }),
    currentParserVersion,
    ...(targetSharedTextRuleVersions === undefined
      ? {}
      : { targetSharedTextRuleVersions }),
    mode,
  } as const satisfies BackgroundReplaySelection;
  const [first, second, ...rest] = backgroundReplayArms(
    targetSharedTextRuleVersions,
  ).map((arm) =>
    tx
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(
        and(
          replayableRows(sourceId, CASE_LAW_REPLAY_SCOPE.SOURCE),
          backgroundReplayArmPredicate(
            arm,
            currentParserVersion,
            targetSharedTextRuleVersions,
          ),
          backgroundReplayExclusions(selection, tx),
        ),
      )
      .orderBy(() => [
        asc(caseLawDecisions.sourceId),
        ...(arm === "older-shared-text-rule"
          ? [
              asc(
                storedDecisionSharedTextRuleEpoch(
                  caseLawDecisions.sharedTextRuleEpoch,
                ),
              ),
            ]
          : [
              asc(caseLawDecisions.parserVersion),
              asc(caseLawDecisions.parsedInputState),
            ]),
        asc(caseLawDecisions.id),
      ])
      .limit(1),
  );
  if (first === undefined || second === undefined) {
    return panic("The background replay probe reads at least two arms");
  }
  let merged = unionAll(first, second);
  for (const arm of rest) {
    merged = unionAll(first, arm);
  }
  return merged.limit(1);
};

export type ReplayabilitySplit = {
  /** Rows the run's walk will re-parse from their stored payload. */
  storedLocally: number;
  /**
   * Rows with no stored payload between the walked ones, which the walk
   * steps over; only a re-fetch can re-parse them.
   */
  needsRefetch: number;
  /** The run walks past what was counted: `storedLocally` is a lower bound. */
  storedAtLeast: boolean;
  /** `needsRefetch` is a lower bound: its read or the walk's was cut off. */
  refetchAtLeast: boolean;
};

/** The most rows each preflight read takes, whatever the run's bound. */
const REPLAY_PREFLIGHT_MAX_ROWS = 10_000;

type CountReplayabilityOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  scope: CaseLawReplayScope;
  after: SafeId<"caseLawDecision"> | null;
  bound: ReplayVisitBound;
};

/**
 * How much of what the run will walk can be replayed without the publisher,
 * read over exactly the stretch the walk covers: its first rows after
 * `after`, in its order, then the payload-less rows between `after` and the
 * last of them. Each read takes at most
 * `min(bound, REPLAY_PREFLIGHT_MAX_ROWS)` rows of its own range, so a
 * preflight never reads more of a source than its run will. Redacted rows
 * are in neither count: they are not re-parsed by any path.
 *
 * A boundary outside the scope is refused, as the run itself refuses it.
 */
export const countReplayability = async ({
  scopedDb,
  sourceId,
  scope,
  after,
  bound,
}: CountReplayabilityOptions): Promise<
  | ({ type: "split" } & ReplayabilitySplit)
  | { type: "unknown-boundary"; after: SafeId<"caseLawDecision"> }
> => {
  if (
    after !== null &&
    !(await boundaryBelongsToScope({ after, scopedDb, sourceId, scope }))
  ) {
    return { type: "unknown-boundary", after };
  }
  const rows =
    bound.type === "all"
      ? REPLAY_PREFLIGHT_MAX_ROWS
      : Math.min(bound.limit, REPLAY_PREFLIGHT_MAX_ROWS);
  const { walked, skipped } = await scopedDb(async (tx) => {
    const walkedRows = await tx
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(and(replayableRows(sourceId, scope), operatorAfter(after)))
      .orderBy(asc(caseLawDecisions.createdAt), asc(caseLawDecisions.id))
      .limit(rows);
    // The walk ends on its last row, so the stretch does too: a payload-less
    // tail past it is never read, and counting it would read up to the
    // scope's end for a handful of matches. The end is a key bound of its
    // own, so this read stays inside the range the walk itself reads.
    const last = walkedRows.at(-1)?.id;
    if (last === undefined) {
      return { walked: 0, skipped: 0 };
    }
    const skippedRows = tx
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, sourceId),
          replayScopePredicate(scope),
          isNull(caseLawDecisions.sourceRawS3Key),
          replayInputOpen(),
          operatorAfter(after),
          sql`(${caseLawDecisions.createdAt}, ${caseLawDecisions.id}) < (select e.created_at, e.id from case_law_decisions e where e.id = ${last})`,
        ),
      )
      .orderBy(asc(caseLawDecisions.createdAt), asc(caseLawDecisions.id))
      .limit(rows)
      .as("skipped_rows");
    const [counted] = await tx
      .select({ rows: sql<number>`count(*)::int` })
      .from(skippedRows);
    return { walked: walkedRows.length, skipped: counted?.rows ?? 0 };
  });
  const storedAtLeast =
    walked === rows && (bound.type === "all" || bound.limit > rows);

  return {
    type: "split",
    storedLocally: walked,
    needsRefetch: skipped,
    storedAtLeast,
    refetchAtLeast: storedAtLeast || skipped === rows,
  };
};

export type ReplayCapability =
  | {
      type: "supported";
      reparse: NonNullable<SourceAdapter["reparseStoredRaw"]>;
    }
  | { type: "unsupported"; adapterKey: string };

/**
 * Whether this adapter can map one stored payload back to one decision.
 *
 * An adapter that cannot is reported, never treated as a run with nothing to
 * do: the two look identical in a summary line, and only one of them means
 * the operator has to re-fetch from the publisher instead.
 */
export const replayCapability = (adapter: SourceAdapter): ReplayCapability =>
  adapter.reparseStoredRaw === undefined
    ? { type: "unsupported", adapterKey: adapter.key }
    : { type: "supported", reparse: adapter.reparseStoredRaw };

/**
 * What a write may change that replay does not compare, so a dry run's
 * `unchanged` is never "nothing would change":
 *
 * - `host-identifier-claims`: the host claims on the identifier rows;
 * - `judge-rows`: the decision's judge rows;
 * - `corpus-object-pointers`: the corpus object keys, with their upload
 *   reservations and the cleanup of replaced objects, when the stored
 *   content hash already matches;
 * - `inline-payload-columns`: in-row text, sections and tree the write
 *   clears under corpus storage, when the content hash already matches;
 * - `docket-family-key`: the derived docket family key;
 * - `fallback-identity-aliases`: the fallback identity alias rows;
 * - `source-identity-reservations`: the publisher document ids reserved
 *   for the decision;
 * - `review-rows`: the decision's review rows, the review extraction
 *   version stamped on the decision, and the reconciliation's audit records;
 *   a row whose citations or reviews an older derivation stored reads
 *   `rederived` (`would-rederive` in a dry run), not
 *   `unchanged`, since its write derives them again;
 * - `citation-graph-rows`: the citation rows drawn from the document and
 *   those pointing at it, their resolution, and the arrival work they
 *   queue, when its content hash already matches; only which references
 *   the outgoing rows name is compared, as counts (`citations`);
 * - `provision-citation-rows`: the provision and statute references, which
 *   the provision extraction reads out again after a write that changes
 *   the content hash or the decision date; a preview counts them
 *   (`lawLinks`);
 * - `provenance`: the parser stamp, the parsed-input proof and the
 *   observation watermark, which the input proof answers for on a write and
 *   a dry run does not consult;
 * - `raw-source-storage`: how the publisher's raw bytes are held: the
 *   in-row copy the write clears, the raw content type it fills, a legacy
 *   raw key it moves, the source hash version it restamps, and the sweep
 *   jobs that erase raw copies it no longer needs;
 * - `supplement-rows`: the supplements composed into the decision: the
 *   merged marker the write restamps on each, the ones it detaches when the
 *   document leaves them out, the raw copies it moves to the decision's own
 *   storage (or clears when the copy is gone), and standalone supplement
 *   rows it absorbs and withdraws;
 * - `search-projection-state`: the search index's desired state for the
 *   decision and its projection epoch, which the write repairs when they
 *   drifted, on every path;
 * - `anchor-redirects`: where an anchor the replaced document dropped now
 *   points, and the redirect chains rewritten to follow it.
 */
export const REPLAY_NOT_COMPARED = [
  "host-identifier-claims",
  "judge-rows",
  "corpus-object-pointers",
  "inline-payload-columns",
  "docket-family-key",
  "fallback-identity-aliases",
  "source-identity-reservations",
  "review-rows",
  "citation-graph-rows",
  "provision-citation-rows",
  "provenance",
  "raw-source-storage",
  "supplement-rows",
  "search-projection-state",
  "anchor-redirects",
] as const;

export type ReplayRowReport = {
  id: SafeId<"caseLawDecision">;
  caseNumber: string;
  language: string;
  outcome: ReplayRowOutcome;
  /** Raw generation actually read, independent of later decision updates. */
  replayedSourceRawS3Key?: string;
  /**
   * Present on `rejected`, `retryable`, `missing-payload`,
   * `payload-mismatch` and `failed`.
   */
  detail?: string | undefined;
  rejection?: StoredRawReparseRejection | undefined;
  /** Present on a `rejected` row whose text a shared text rule refused. */
  refusedTextRule?: SharedTextRuleId | undefined;
  /**
   * Present on a `failed` or `held-lost-citations` row: the class of its
   * row-scoped failure.
   */
  failure?: ReplayFailure | undefined;
  /** Present on a dry run's `would-apply`: what the write would change. */
  fieldPreview?: ReplayFieldPreview | undefined;
  /**
   * The row's outgoing citations against those its write would leave, as
   * counts: on every row a write reached or was held from, and on a dry
   * run's previewed row a write would reach.
   */
  citations?: ReplayCitationComparison | undefined;
  /** Present on a row written although its write dropped a stored reference. */
  citationLossAccepted?: true | undefined;
  /** Present on a `not-written` row: why its write wrote nothing it claimed. */
  unwritten?: ReplayUnwritten | undefined;
  /**
   * Present on a row whose write recorded only its observation, over a
   * decision it keeps, and left no derivation behind: the kept document is
   * not this observation's parse, so the row's parser provenance stays. A
   * dry run marks the row a write would reach that way.
   */
  keptObservation?: true | undefined;
  /**
   * Present on a row read from stored objects whose keys name no digest:
   * how many, by why, so their bytes are known to be unchecked.
   */
  unnamedPayloads?: Record<UnnamedPayloadKey, number> | undefined;
  /** Present on every dry-run row, whatever its outcome. */
  notCompared?: typeof REPLAY_NOT_COMPARED | undefined;
};

/**
 * A column the write describes and compares with the stored row: which ones
 * is the writer's projection ({@link describeDecisionRow}), never a list here.
 */
type ReplayChangedColumn = RefreshComparedColumn;

/** One part of a held or would-be document, as counts. */
export type ReplayDocumentSide = {
  /** UTF-16 code units; `none` when the side holds no text. */
  text:
    | { type: "none" }
    | { type: "read"; length: number }
    | { type: "unreadable" };
  /** The document tree's top-level blocks; `none` when it holds no usable tree. */
  tree:
    | { type: "none" }
    | { type: "read"; blocks: number }
    | { type: "unreadable" };
  sections: { type: "read"; count: number } | { type: "unreadable" };
};

/** How the write would leave one of the row's stated text fields. */
type ReplayTextFieldChange =
  /** The re-parse states what the row holds. */
  | "unchanged"
  /** The re-parse states something else, and the write keeps the held one. */
  | "kept"
  /** The write replaces what the row holds. */
  | "replaced";

/**
 * What a dry run's write would change in the row, field by field.
 *
 * Content-free: flags, names and counts only. Every reason the replay found
 * for writing the row is here, so a row that would apply is never
 * unexplained. `row-changed` when the row moved after the walk read it: its
 * parts would describe two versions, so none is given.
 */
export type ReplayFieldPreview =
  | { type: "row-changed" }
  | {
      type: "previewed";
      /**
       * A less detailed observation: no described column or source hash is
       * written; a read outcome it carries is (`metadataChanged`).
       */
      keepsExistingDetail: boolean;
      /** The row's corpus mirror is not settled, which the write settles. */
      mirrorPending: boolean;
      /** The publisher hash, or a refresh marker in the metadata, differs. */
      sourceChanged: boolean;
      /** The metadata the write stores differs from the row's, text fields included. */
      metadataChanged: boolean;
      /** A stated text field, or why one is absent, would be written differently. */
      textFieldsChanged: boolean;
      /** The stored payload differs from the re-parsed one. */
      payloadChanged: boolean;
      caseNumberChanged: boolean;
      courtChanged: boolean;
      decisionDateChanged: boolean;
      documentUrlChanged: boolean;
      identifiersChanged: boolean;
      /**
       * The described columns that change other than those flagged above.
       * A changed language or country is never here: replay's identity check
       * rejects the row before.
       */
      otherColumnsChanged: ReplayChangedColumn[];
      textFields: Record<DecisionTextFieldKey, ReplayTextFieldChange>;
      /** The provision and statute references, counted and not compared. */
      lawLinks: ReplayLawLinks;
      document: {
        /**
         * The write keeps the row's settled document: the re-parse carries
         * none, or it is less detailed than the row. False for a pending
         * mirror, whose payload the write settles (unchanged when the held
         * one is valid).
         */
        keptByWrite: boolean;
        before: ReplayDocumentSide;
        after: ReplayDocumentSide;
        /** Null when either side's text could not be read. */
        textChanged: boolean | null;
        textShorter: boolean | null;
        /**
         * The row holds a document tree and the write would leave none; null
         * when the held tree could not be read.
         */
        treeLost: boolean | null;
      };
    };

/**
 * One line of an operator run's results file: the row's outcome and, for a
 * dry run's `would-apply`, what the write would change. Flags, names and
 * counts only, never text.
 */
export const replayResultLine = (row: ReplayRowReport): string =>
  `${JSON.stringify({
    id: row.id,
    caseNumber: row.caseNumber,
    language: row.language,
    outcome: row.outcome,
    rejection: row.rejection ?? null,
    refusedTextRule: row.refusedTextRule ?? null,
    failure: row.failure?.code ?? null,
    detail: row.detail ?? null,
    fieldPreview: row.fieldPreview ?? null,
    citations: row.citations ?? null,
    citationLossAccepted: row.citationLossAccepted ?? false,
    unwritten: row.unwritten ?? null,
    ...(row.unnamedPayloads === undefined
      ? {}
      : { unnamedPayloads: row.unnamedPayloads }),
    ...(row.notCompared === undefined ? {} : { notCompared: row.notCompared }),
  })}\n`;

/** Content-free terminal result for a receipt at one parser generation. */
export type ReplayRowResult = {
  decisionId: SafeId<"caseLawDecision">;
  targetParserVersion: number;
} & (
  | { outcome: "changed" }
  | { outcome: "unchanged" }
  | {
      outcome: "rejected";
      reason: StoredRawReparseRejection | "missing-payload";
    }
);

/** Retryable work has no terminal receipt; dry runs describe the prospective result. */
export const replayRowResult = (
  report: ReplayRowReport,
  targetParserVersion: number,
): ReplayRowResult | null => {
  const base = { decisionId: report.id, targetParserVersion };
  // A row whose citations or reviews were derived again changed too.
  switch (report.outcome) {
    case REPLAY_ROW_OUTCOME.APPLIED:
    case REPLAY_ROW_OUTCOME.WOULD_APPLY:
    case REPLAY_ROW_OUTCOME.REDERIVED:
    case REPLAY_ROW_OUTCOME.WOULD_REDERIVE:
      return { ...base, outcome: "changed" };
    case REPLAY_ROW_OUTCOME.UNCHANGED:
      return { ...base, outcome: "unchanged" };
    case REPLAY_ROW_OUTCOME.MISSING_PAYLOAD:
      return { ...base, outcome: "rejected", reason: "missing-payload" };
    // The stored bytes are not the source's own; the receipt's reasons are a
    // closed column, and this is the one that says so.
    case REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH:
      return {
        ...base,
        outcome: "rejected",
        reason: STORED_RAW_REPARSE_REJECTION.RAW_FIDELITY_LOST,
      };
    case REPLAY_ROW_OUTCOME.REJECTED:
    case REPLAY_ROW_OUTCOME.WITHDRAWN:
    case REPLAY_ROW_OUTCOME.WOULD_WITHDRAW:
      if (report.rejection === undefined) {
        return panic("Rejected replay row has no classified reason");
      }
      return { ...base, outcome: "rejected", reason: report.rejection };
    // Unwritten, the row's own state is the receipt's to read again.
    case REPLAY_ROW_OUTCOME.NOT_WRITTEN:
    case REPLAY_ROW_OUTCOME.RETRYABLE:
    case REPLAY_ROW_OUTCOME.WITHDRAW_INCOMPLETE:
    case REPLAY_ROW_OUTCOME.FAILED:
    case REPLAY_ROW_OUTCOME.HELD_LOST_CITATIONS:
    case REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE:
      return null;
    default:
      report.outcome satisfies never;
      return panic("Unhandled replay row outcome");
  }
};

export type ReplayRunReport = {
  visited: number;
  writeOutcomes: ReplayWriteOutcomeCounts;
  outcomes: Record<ReplayRowOutcome, number>;
  /**
   * Rows written (or, in a dry run, that a write would reach) over a
   * decision they keep, recording only the observation: counted within
   * `outcomes` and on their own, never as rejections.
   */
  keptObservation: number;
  /**
   * Stored objects the run read whose keys name no digest, by why: read as
   * before, their bytes not compared here.
   */
  unnamedPayloads: Record<UnnamedPayloadKey, number>;
  rejections: Record<StoredRawReparseRejection, number>;
  /**
   * `not-written` rows by why: one taken down is finished, one standing is
   * work the run left.
   */
  unwritten: Record<ReplayUnwritten, number>;
  /**
   * Rows that produced no result, so advancing is auditable, at most
   * {@link REPLAY_LISTED_PROBLEMS_PER_OUTCOME} per outcome, except that every
   * `payload-mismatch` row is listed: each is a stored copy to repair. The
   * counts above stay exact whatever the run's size.
   */
  problems: ReplayRowReport[];
  /** Problem rows the run counted but did not list. */
  omittedProblems: number;
  /**
   * Id of the last row this run finished, or null when it finished none.
   * Passing it back as `after` resumes exactly where the run stopped, and
   * the boundary comparison is exact, so the row is neither repeated nor
   * skipped.
   */
  resumeAfter: SafeId<"caseLawDecision"> | null;
  /** Why the run stopped before its limit, if it did. */
  haltReason: string | null;
  /** The class of the failure that stopped the run, if one did. */
  failure?: ReplayFailure;
  /**
   * The class of the first row-scoped failure the run recorded and went on
   * past. A run over one row reports that row's failure here.
   */
  rowFailure?: ReplayFailure;
  /** The rows' citation comparisons, summed. */
  citations: ReplayCitationTotals;
  /** A dry run's provision references the writes would re-extract. */
  lawLinks: ReplayLawLinkTotals;
  /**
   * The named decisions (`decisions` scope) the run did not visit, each
   * with why, so a decision an operator asked for is never skipped unsaid.
   */
  unvisitedNamed?: readonly UnvisitedNamedDecision[];
};

/** Why a decision the operator named was not visited. */
export const UNVISITED_NAMED_REASON = {
  /** No row of this id in the replayed source. */
  NOT_IN_SOURCE: "not-in-source",
  /** The row holds no stored raw: only a re-fetch can re-parse it. */
  NO_STORED_RAW: "no-stored-raw",
  /** The row's document was taken down; a replay never restores it. */
  REDACTED: "redacted",
  /**
   * Replayable, but the run did not get past it: it stopped (on this row's
   * retryable outcome too), its bound ran out, or its `after` lay past the
   * row.
   */
  NOT_REACHED: "not-reached",
  /** The row could not be read back to say why (the database failed). */
  UNCHECKED: "unchecked",
} as const;

type UnvisitedNamedReason =
  (typeof UNVISITED_NAMED_REASON)[keyof typeof UNVISITED_NAMED_REASON];

type UnvisitedNamedDecision = {
  id: SafeId<"caseLawDecision">;
  reason: UnvisitedNamedReason;
};

/**
 * The named decisions a run did not visit, with the reason for each; a run
 * that named none reports nothing.
 */
const unvisitedNamedPart = async ({
  scopedDb,
  sourceId,
  scope,
  visitedIds,
}: {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  scope: CaseLawReplayScope;
  visitedIds: ReadonlySet<string>;
}): Promise<Pick<ReplayRunReport, "unvisitedNamed">> => {
  if (scope.type !== "decisions") {
    return {};
  }
  return {
    unvisitedNamed: await unvisitedNamedDecisions({
      scopedDb,
      sourceId,
      unvisited: scope.decisionIds.filter((id) => !visitedIds.has(id)),
    }),
  };
};

const unvisitedNamedDecisions = async ({
  scopedDb,
  sourceId,
  unvisited,
}: {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  unvisited: readonly SafeId<"caseLawDecision">[];
}): Promise<readonly UnvisitedNamedDecision[]> => {
  if (unvisited.length === 0) {
    return [];
  }
  // Read after the walk, which may have stopped on a database failure: one
  // here must not cost the report its halt reason and resume point.
  const rows = await Result.tryPromise(
    async () =>
      await scopedDb((tx) =>
        tx
          .select({
            id: caseLawDecisions.id,
            sourceRawS3Key: caseLawDecisions.sourceRawS3Key,
            redactedAt: caseLawDecisions.redactedAt,
          })
          .from(caseLawDecisions)
          .where(
            and(
              eq(caseLawDecisions.sourceId, sourceId),
              inArray(caseLawDecisions.id, [...unvisited]),
            ),
          ),
      ),
  );
  if (Result.isError(rows)) {
    return unvisited.map((id) => ({
      id,
      reason: UNVISITED_NAMED_REASON.UNCHECKED,
    }));
  }
  const held = new Map(rows.value.map((row) => [row.id, row]));
  return unvisited.map((id) => ({
    id,
    reason: unvisitedNamedReason(held.get(id)),
  }));
};

/** Why a named decision the walk did not visit was not, first cause first. */
const unvisitedNamedReason = (
  row: { sourceRawS3Key: string | null; redactedAt: Date | null } | undefined,
): UnvisitedNamedReason => {
  if (row === undefined) {
    return UNVISITED_NAMED_REASON.NOT_IN_SOURCE;
  }
  if (row.redactedAt !== null) {
    return UNVISITED_NAMED_REASON.REDACTED;
  }
  if (row.sourceRawS3Key === null) {
    return UNVISITED_NAMED_REASON.NO_STORED_RAW;
  }
  return UNVISITED_NAMED_REASON.NOT_REACHED;
};

export type ReplayWriteOutcomeCounts = {
  unchanged: number;
  rewritten: number;
  failed: number;
};

const writeOutcomeOf = (
  outcome: ReplayRowOutcome,
): keyof ReplayWriteOutcomeCounts => {
  switch (outcome) {
    case REPLAY_ROW_OUTCOME.APPLIED:
    case REPLAY_ROW_OUTCOME.REDERIVED:
    case REPLAY_ROW_OUTCOME.WITHDRAWN:
      return "rewritten";
    case REPLAY_ROW_OUTCOME.UNCHANGED:
      return "unchanged";
    case REPLAY_ROW_OUTCOME.WOULD_APPLY:
    case REPLAY_ROW_OUTCOME.WOULD_REDERIVE:
    case REPLAY_ROW_OUTCOME.WOULD_WITHDRAW:
    case REPLAY_ROW_OUTCOME.REJECTED:
    case REPLAY_ROW_OUTCOME.MISSING_PAYLOAD:
    case REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH:
    case REPLAY_ROW_OUTCOME.NOT_WRITTEN:
    case REPLAY_ROW_OUTCOME.RETRYABLE:
    case REPLAY_ROW_OUTCOME.WITHDRAW_INCOMPLETE:
    case REPLAY_ROW_OUTCOME.FAILED:
    case REPLAY_ROW_OUTCOME.HELD_LOST_CITATIONS:
    case REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE:
      return "failed";
    default:
      outcome satisfies never;
      return panic("Unhandled replay write outcome");
  }
};

const emptyWriteOutcomeCounts = (): ReplayWriteOutcomeCounts => ({
  unchanged: 0,
  rewritten: 0,
  failed: 0,
});

// Both counters are annotated with a total `Record` over their union, so a
// new outcome or rejection reason fails to compile until it is counted here.
const emptyOutcomeCounts = (): Record<ReplayRowOutcome, number> => ({
  [REPLAY_ROW_OUTCOME.APPLIED]: 0,
  [REPLAY_ROW_OUTCOME.UNCHANGED]: 0,
  [REPLAY_ROW_OUTCOME.WOULD_APPLY]: 0,
  [REPLAY_ROW_OUTCOME.REDERIVED]: 0,
  [REPLAY_ROW_OUTCOME.WOULD_REDERIVE]: 0,
  [REPLAY_ROW_OUTCOME.REJECTED]: 0,
  [REPLAY_ROW_OUTCOME.MISSING_PAYLOAD]: 0,
  [REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH]: 0,
  [REPLAY_ROW_OUTCOME.NOT_WRITTEN]: 0,
  [REPLAY_ROW_OUTCOME.RETRYABLE]: 0,
  [REPLAY_ROW_OUTCOME.FAILED]: 0,
  [REPLAY_ROW_OUTCOME.HELD_LOST_CITATIONS]: 0,
  [REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE]: 0,
  [REPLAY_ROW_OUTCOME.WITHDRAWN]: 0,
  [REPLAY_ROW_OUTCOME.WITHDRAW_INCOMPLETE]: 0,
  [REPLAY_ROW_OUTCOME.WOULD_WITHDRAW]: 0,
});

const emptyRejectionCounts = (): Record<StoredRawReparseRejection, number> => ({
  [STORED_RAW_REPARSE_REJECTION.INCOMPLETE_METADATA]: 0,
  [STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH]: 0,
  [STORED_RAW_REPARSE_REJECTION.RAW_FIDELITY_LOST]: 0,
  [STORED_RAW_REPARSE_REJECTION.UNSUPPORTED_CONTENT]: 0,
  [STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT]: 0,
  [STORED_RAW_REPARSE_REJECTION.UNSETTLED_DOCUMENT]: 0,
  [STORED_RAW_REPARSE_REJECTION.UNRESOLVED_OVERLAP]: 0,
  [STORED_RAW_REPARSE_REJECTION.SUPPLEMENT]: 0,
});

/**
 * Whether a run left work an operator has to see to: it halted, held a row
 * for its citations or until a complete observation, left a row standing
 * unwritten, or did not visit a decision it was named. A row taken down
 * before its write is finished.
 */
export const replayLeftWork = (report: ReplayRunReport): boolean =>
  report.haltReason !== null ||
  report.outcomes[REPLAY_ROW_OUTCOME.HELD_LOST_CITATIONS] > 0 ||
  report.outcomes[REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE] > 0 ||
  report.unwritten[REPLAY_UNWRITTEN.STANDING] > 0 ||
  (report.unvisitedNamed !== undefined && report.unvisitedNamed.length > 0);

const emptyUnnamedPayloadCounts = (): Record<UnnamedPayloadKey, number> => ({
  [UNNAMED_PAYLOAD_KEY.PACKED]: 0,
  [UNNAMED_PAYLOAD_KEY.OTHER]: 0,
});

const emptyUnwrittenCounts = (): Record<ReplayUnwritten, number> => ({
  [REPLAY_UNWRITTEN.TAKEN_DOWN]: 0,
  [REPLAY_UNWRITTEN.STANDING]: 0,
});

/** A recovered reservation needs no source read to report a verified stamp. */
export const replaySingleRowReport = (
  row: ReplayRowReport,
): ReplayRunReport => ({
  citations: emptyCitationTotals(),
  lawLinks: emptyLawLinkTotals(),
  visited: 1,
  writeOutcomes: {
    ...emptyWriteOutcomeCounts(),
    [writeOutcomeOf(row.outcome)]: 1,
  },
  outcomes: { ...emptyOutcomeCounts(), [row.outcome]: 1 },
  keptObservation: row.keptObservation === true ? 1 : 0,
  unnamedPayloads: row.unnamedPayloads ?? emptyUnnamedPayloadCounts(),
  rejections: emptyRejectionCounts(),
  unwritten: {
    ...emptyUnwrittenCounts(),
    ...(row.unwritten === undefined ? {} : { [row.unwritten]: 1 }),
  },
  problems: [],
  omittedProblems: 0,
  resumeAfter: row.id,
  haltReason: null,
});

/**
 * Problem rows listed per outcome. A run over a whole source can report
 * hundreds of thousands of them, and the report is held in memory until the
 * run ends: the counts carry the size, the listing carries the examples.
 */
export const REPLAY_LISTED_PROBLEMS_PER_OUTCOME = 20;

const REPLAY_OUTCOME_DISPOSITION = {
  [REPLAY_ROW_OUTCOME.APPLIED]: "ok",
  [REPLAY_ROW_OUTCOME.UNCHANGED]: "ok",
  [REPLAY_ROW_OUTCOME.WOULD_APPLY]: "ok",
  [REPLAY_ROW_OUTCOME.REDERIVED]: "ok",
  [REPLAY_ROW_OUTCOME.WOULD_REDERIVE]: "ok",
  [REPLAY_ROW_OUTCOME.REJECTED]: "problem",
  [REPLAY_ROW_OUTCOME.MISSING_PAYLOAD]: "problem",
  [REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH]: "problem",
  [REPLAY_ROW_OUTCOME.NOT_WRITTEN]: "problem",
  [REPLAY_ROW_OUTCOME.RETRYABLE]: "problem",
  [REPLAY_ROW_OUTCOME.FAILED]: "problem",
  [REPLAY_ROW_OUTCOME.HELD_LOST_CITATIONS]: "problem",
  [REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE]: "problem",
  // A withdrawal is intended, and still a row that lost its text: it is
  // listed so the operator sees which decisions the run emptied.
  [REPLAY_ROW_OUTCOME.WITHDRAWN]: "problem",
  [REPLAY_ROW_OUTCOME.WITHDRAW_INCOMPLETE]: "problem",
  [REPLAY_ROW_OUTCOME.WOULD_WITHDRAW]: "problem",
} as const satisfies Record<ReplayRowOutcome, "ok" | "problem">;

/**
 * Which outcome of a dry run over one row lets a background apply write it:
 * a row the write would change, derive again, or stamp unchanged, and a row
 * read held, whose write says itself whether it is. Total over the
 * outcomes, so a new one fails to compile until it is decided here.
 */
const PREVIEW_ADMITS_WRITE = {
  [REPLAY_ROW_OUTCOME.APPLIED]: false,
  [REPLAY_ROW_OUTCOME.UNCHANGED]: true,
  [REPLAY_ROW_OUTCOME.WOULD_APPLY]: true,
  [REPLAY_ROW_OUTCOME.REDERIVED]: false,
  [REPLAY_ROW_OUTCOME.WOULD_REDERIVE]: true,
  [REPLAY_ROW_OUTCOME.REJECTED]: false,
  [REPLAY_ROW_OUTCOME.MISSING_PAYLOAD]: false,
  [REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH]: false,
  [REPLAY_ROW_OUTCOME.NOT_WRITTEN]: false,
  [REPLAY_ROW_OUTCOME.RETRYABLE]: false,
  [REPLAY_ROW_OUTCOME.FAILED]: false,
  [REPLAY_ROW_OUTCOME.HELD_LOST_CITATIONS]: false,
  [REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE]: true,
  [REPLAY_ROW_OUTCOME.WITHDRAWN]: false,
  [REPLAY_ROW_OUTCOME.WITHDRAW_INCOMPLETE]: false,
  [REPLAY_ROW_OUTCOME.WOULD_WITHDRAW]: false,
} as const satisfies Record<ReplayRowOutcome, boolean>;

/** Whether a one-row dry run's outcomes let the write that follows it run. */
export const previewAdmitsWrite = (
  outcomes: ReplayRunReport["outcomes"],
): boolean =>
  Object.values(REPLAY_ROW_OUTCOME).some(
    (outcome) => PREVIEW_ADMITS_WRITE[outcome] && outcomes[outcome] === 1,
  );

const storedInputFor = (
  row: ReplayDecisionRow,
  raw: Uint8Array,
): StoredRawReparseInput => ({
  raw,
  contentType: row.sourceRawContentType,
  caseNumber: row.caseNumber,
  sourceDocumentId: row.sourceDocumentId,
  language: row.language,
  court: row.court,
  ecli: row.ecli,
  decisionDate: row.decisionDate,
  decisionType: row.decisionType,
  sourceUrl: row.sourceUrl,
  documentUrl: row.documentUrl,
  metadata: row.metadata ?? {},
});

type ReplayRowOptions = {
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  resolveSourceContract: SourceContractResolver;
  metadataUrlSchema?: unknown;
  row: ReplayDecisionRow;
  /** The payload this replay read, as stored. */
  raw: Uint8Array;
  reparsed: StoredRawReparseOutcome;
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  /** Present only when the run writes; a dry run holds no lease. */
  sourceLease: CaseLawSourceIngestionLease | null;
  /**
   * Whether a dry run's `would-apply` rows say what the write would change.
   * Its reads are paid only when set, and never by a run that writes.
   */
  fieldPreview: boolean;
  rejectionPolicy: ReplayRejectionPolicy;
  citationLossPolicy: ReplayCitationLossPolicy;
  /** Test seam, threaded to the withdrawal's corpus-object delete. */
  withdraw: WithdrawDocument;
  corpus: CaseLawCorpusDependencies;
  /**
   * The page's pack. A written row's payloads join it, and its outcome is
   * settled when the page flushes it, not here.
   */
  corpusBatch: CorpusPackBatch;
  /** Prospective ids adopted earlier in the same dry-run batch. */
  previewAdoptedIds?: Map<string, SafeId<"caseLawDecision">>;
};

/**
 * Whether the row still holds a document to withdraw.
 *
 * Asked the same two ways `storedPayloadMatches` asks its question, and
 * for the same reason: the payload lives either in object storage, where
 * the content hash names it, or in the row's own columns.
 */
const rowHoldsDocument = async ({
  row,
  scopedDb,
}: {
  row: ReplayDecisionRow;
  scopedDb: ScopedDb;
}): Promise<boolean> => {
  if (row.contentHash !== null) {
    return corpusCarriesDocument(row.contentHash);
  }
  const stored = await scopedDb((tx) =>
    tx
      .select({
        documentAst: caseLawDecisions.documentAst,
        fulltext: caseLawDecisions.fulltext,
        sections: caseLawDecisions.sections,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, row.id))
      .limit(1),
  );
  const columns = stored.at(0);
  return payloadCarriesDocument({
    ast: columns?.documentAst ?? null,
    sections: columns?.sections ?? null,
    text: columns?.fulltext ?? null,
  });
};

/**
 * Take back the document of a row whose payload re-parses to none.
 *
 * Never reached for a refusal under a shared text rule ({@link refusedTextRow}).
 * A rejection is reported and nothing else, unless this run opted into
 * withdrawing and the adapter's reason is that the payload holds no
 * document at all: every other rejection says the replay could not read
 * the row, which is not a statement about what the row holds. A row that
 * holds no document already is reported as the rejection it is, so a
 * second run over the same rows withdraws nothing.
 */
const withdrawRejectedRow = async ({
  row,
  rejection,
  detail,
  rejectionPolicy,
  scopedDb,
  sourceLease,
  withdraw,
}: {
  row: ReplayDecisionRow;
  rejection: StoredRawReparseRejection;
  detail: string;
  rejectionPolicy: ReplayRejectionPolicy;
  scopedDb: ScopedDb;
  sourceLease: CaseLawSourceIngestionLease | null;
  withdraw: WithdrawDocument;
}): Promise<ReplayRowReport> => {
  const rejected: ReplayRowReport = {
    id: row.id,
    caseNumber: row.caseNumber,
    language: row.language,
    outcome: REPLAY_ROW_OUTCOME.REJECTED,
    rejection,
    detail,
  };

  if (
    rejectionPolicy !== REPLAY_REJECTION_POLICY.WITHDRAW_NO_DOCUMENT ||
    rejection !== STORED_RAW_REPARSE_REJECTION.NO_DOCUMENT ||
    !(await rowHoldsDocument({ row, scopedDb }))
  ) {
    return rejected;
  }

  if (sourceLease === null) {
    return { ...rejected, outcome: REPLAY_ROW_OUTCOME.WOULD_WITHDRAW };
  }

  await sourceLease.beforeDatabaseMark();
  const attempt = await withdraw({
    decisionId: row.id,
    removal: DOCUMENT_REMOVAL.PARSE_YIELDED_NO_DOCUMENT,
    reason: `re-parse yielded no document under parser version ${row.parserVersion ?? 0}: ${detail}`,
    scopedDb,
  });
  // A withdrawal that could not fence the row says nothing about the row.
  // Reported as retryable, which holds the walk where it is: skipping past
  // it would leave a forward-only traversal with no way back to it.
  if (Result.isError(attempt)) {
    return {
      ...rejected,
      outcome: REPLAY_ROW_OUTCOME.RETRYABLE,
      detail: `${detail}; withdrawal failed: ${attempt.error.message}`,
    };
  }

  const withdrawn = attempt.value;
  switch (withdrawn.type) {
    case "withdrawn":
      return { ...rejected, outcome: REPLAY_ROW_OUTCOME.WITHDRAWN };
    case "corpus-objects-remain":
      // Nothing was written: the row names an object that cannot be deleted,
      // so it keeps its document. Reported rather than held, because the walk
      // only moves forward and one undeletable object must not stop every row
      // behind it from being visited.
      return {
        ...rejected,
        outcome: REPLAY_ROW_OUTCOME.WITHDRAW_INCOMPLETE,
        detail: `${detail}; a corpus object still holds the payload`,
      };
    case "not-found":
      return {
        ...rejected,
        detail: `${detail}; the row was gone before it could be withdrawn`,
      };
    // A newer write reached the row before its emptying; that write, not
    // this re-parse, is what the row now holds.
    case "superseded":
      return {
        ...rejected,
        detail: `${detail}; the row changed before it could be withdrawn`,
      };
    default: {
      withdrawn satisfies never;
      return panic(`Unhandled withdrawal outcome: ${String(withdrawn)}`);
    }
  }
};

/**
 * Whether the row already holds this payload.
 *
 * Asked two ways, because the payload is stored two ways. Where the corpus
 * write recorded a content hash, that hash *is* the stored payload's
 * identity, and the incoming payload is hashed by the same function that
 * produced it. Where the payload lives in the row's own jsonb columns there
 * is no such hash, and one cannot be taken over them either: jsonb does not
 * preserve object key order, so re-serializing what comes back would differ
 * from the value that was written even when the document is identical.
 * Those are compared structurally, which key order does not affect.
 */
const storedPayloadMatches = async ({
  payload,
  row,
  scopedDb,
}: {
  payload: CorpusPayload;
  row: ReplayDecisionRow;
  scopedDb: ScopedDb;
}): Promise<boolean> => {
  if (row.contentHash !== null) {
    return row.contentHash === corpusContentHash(payload);
  }
  const stored = await scopedDb((tx) =>
    tx
      .select({
        documentAst: caseLawDecisions.documentAst,
        fulltext: caseLawDecisions.fulltext,
        sections: caseLawDecisions.sections,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, row.id))
      .limit(1),
  );
  const columns = stored.at(0);
  return Bun.deepEquals(
    {
      ast: columns?.documentAst ?? null,
      sections: columns?.sections ?? null,
      text: columns?.fulltext ?? null,
    },
    payload,
  );
};

/** The content hash is the canonical decision-output identity used by writes. */
export const parsedOutputRequiresWrite = (
  storedHash: string,
  parsedHash: string,
): boolean => storedHash !== parsedHash;

/** Why a replay would write its row, read the way the writer reads it. */
type ReplayRowChange = {
  mirrorPending: boolean;
  keepsExistingDetail: boolean;
  keepsStoredDocument: boolean;
  /** The described columns the write would change. */
  columns: ReplayChangedColumn[];
  /** The metadata the write stores differs from the row's. */
  metadataChanged: boolean;
  /** Whether the write would rewrite the identifier rows it holds. */
  identifiersChanged: boolean;
  sourceChanged: boolean;
  textFieldsChanged: boolean;
  payloadChanged: boolean;
};

/** The change, and the observation and payload the write would store. */
type ReplayRowReading = {
  change: ReplayRowChange;
  result: IngestionResult;
  payload: CorpusPayload;
  /** The citation rows the write would leave, read the writer's way. */
  citations: ReplayPlannedCitations;
  /**
   * Whether the write restates the row's appeal reviews: the writer's own
   * plan names them (`planDecisionReviews`), and a write whose plan names
   * none leaves the stored ones and their version as they are.
   */
  restatesReviews: boolean;
  /**
   * What a complete write of this observation derives, by the writer's own
   * rules: the write's own plan where it writes the row, and where it moves
   * only the observation, what a complete observation's write would derive.
   * The input proof asks these versions, and a write that derives neither
   * reads the row held when they are behind.
   */
  completeDerives: CompleteWriteDerives;
  /**
   * The versions the reading's identity read found behind, where the write
   * would move only the row's observation over derivations an older version
   * made; null when none are. Only a dry run answers from it; a write
   * answers from what it read itself.
   */
  heldAtRead: DerivedOutputVersions | null;
};

/** A reading that names no change. */
const unchangedRow = (): ReplayRowChange => ({
  mirrorPending: false,
  keepsExistingDetail: false,
  keepsStoredDocument: false,
  columns: [],
  metadataChanged: false,
  identifiersChanged: false,
  sourceChanged: false,
  textFieldsChanged: false,
  payloadChanged: false,
});

const rowChangeApplies = ({
  columns,
  identifiersChanged,
  metadataChanged,
  mirrorPending,
  payloadChanged,
  sourceChanged,
  textFieldsChanged,
}: ReplayRowChange): boolean =>
  mirrorPending ||
  columns.length > 0 ||
  metadataChanged ||
  identifiersChanged ||
  sourceChanged ||
  textFieldsChanged ||
  payloadChanged;

/** The metadata keys the stated text fields are written under. */
const TEXT_FIELD_METADATA_KEYS: readonly string[] = [
  ...DECISION_TEXT_FIELD_KEYS,
  DECISION_TEXT_ABSENCE_METADATA_KEY,
  DECISION_TEXT_ABSENCE_VERSION_METADATA_KEY,
];

/**
 * How the write would leave each stated text field, by the writer's own
 * rule: a field the re-parse failed to read keeps the held one.
 */
const textFieldChanges = ({
  heldMetadata,
  keepsExistingDetail,
  result,
}: {
  heldMetadata: Record<string, unknown> | null;
  keepsExistingDetail: boolean;
  result: IngestionResult;
}): {
  fields: Record<DecisionTextFieldKey, ReplayTextFieldChange>;
  /** A stated field, or why one is absent, would be written differently. */
  changed: boolean;
} => {
  const held = heldMetadata ?? {};
  const stated = preserveStoredTextAfterParseFailure({
    incomingMetadata: result.metadata,
    storedMetadata: null,
    textFields: result.textFields,
  });
  const written = keepsExistingDetail
    ? held
    : preserveStoredTextAfterParseFailure({
        incomingMetadata: result.metadata,
        storedMetadata: heldMetadata,
        textFields: result.textFields,
      });
  const changeOf = (key: DecisionTextFieldKey): ReplayTextFieldChange => {
    if (!Bun.deepEquals(written[key], held[key])) {
      return "replaced";
    }
    return Bun.deepEquals(stated[key], held[key]) ? "unchanged" : "kept";
  };
  return {
    fields: {
      [DECISION_TEXT_FIELD.ABSTRACT]: changeOf(DECISION_TEXT_FIELD.ABSTRACT),
      [DECISION_TEXT_FIELD.HEADNOTE]: changeOf(DECISION_TEXT_FIELD.HEADNOTE),
      [DECISION_TEXT_FIELD.LEGAL_SENTENCE]: changeOf(
        DECISION_TEXT_FIELD.LEGAL_SENTENCE,
      ),
      [DECISION_TEXT_FIELD.SUMMARY]: changeOf(DECISION_TEXT_FIELD.SUMMARY),
    },
    changed: TEXT_FIELD_METADATA_KEYS.some(
      (key) => !Bun.deepEquals(written[key], held[key]),
    ),
  };
};

/** A write that carries no new evidence derives nothing again. */
const UNTOUCHED_DERIVED_OUTPUTS = {
  citations: { type: "untouched" },
  restatesReviews: false,
} as const satisfies Pick<ReplayRowReading, "citations" | "restatesReviews">;

/**
 * What an operator reads for a held row: why its stored document cannot
 * derive its citations or reviews again, and what clears the hold. A
 * crawl's partial observation carries no stored re-derivation; a replay
 * derives them again wherever the stored document can.
 */
const heldUntilCompleteDetail = (refusal: StoredDerivationRefusal) =>
  `citations or reviews from an older derivation, which the stored document cannot derive again (${refusal}); cleared when a complete observation of the decision is written`;

/**
 * Why a write that moved only the watermark left derivations behind the
 * stored document can derive: the row was written since the walk read it.
 */
const ROW_MOVED_BEFORE_REDERIVE =
  "the row was written since the walk read it, so its derivations were not derived again; a later pass reads it again";

/**
 * Whether a run reads the row held before any write: a dry run, from the
 * reading's identity read, on every pass. A write goes on, and reads it from
 * what the write itself read (`rowAfterWrite`).
 */
const heldOnDryRun = ({
  reading,
  writes,
}: {
  reading: Pick<ReplayRowReading, "heldAtRead">;
  writes: boolean;
}): boolean => !writes && reading.heldAtRead !== null;

/** Which derivations a complete write of an observation makes. */
type CompleteWriteDerives = { citations: boolean; reviews: boolean };

const versionBehind = (stored: number | null, current: number): boolean =>
  stored === null || stored < current;

/**
 * Whether a row's stored citations or reviews come from an older
 * derivation than a complete write of the observation makes: the one rule
 * for "derivations behind", asked of the versions a dry run's identity read
 * found, or of the ones the write that moved the observation read itself.
 */
const derivationsBehind = (
  versions: DerivedOutputVersions,
  derives: CompleteWriteDerives,
): boolean =>
  (derives.citations &&
    versionBehind(
      versions.citationExtractionVersion,
      CASE_LAW_CITATION_EXTRACTION_VERSION,
    )) ||
  (derives.reviews &&
    versionBehind(
      versions.reviewExtractionVersion,
      CASE_LAW_REVIEW_EXTRACTION_VERSION,
    ));

/**
 * Whether a stored row proves its citations without a parse: a complete
 * write of a document rewrites them wherever its country reads them from
 * the document, and records their version. A row that does not prove it
 * (an older writer recorded none) is parsed again.
 */
export const storedCitationsCurrent = (row: {
  country: string;
  citationExtractionVersion: number | null;
}): boolean =>
  !derivationsBehind(
    {
      citationExtractionVersion: row.citationExtractionVersion,
      reviewExtractionVersion: null,
    },
    {
      citations: writeRewritesCitations({
        country: row.country,
        incomingCarriesDocument: true,
      }),
      reviews: false,
    },
  );

/**
 * What the write derives beside the parse: its citations, and its reviews.
 * A complete write derives them by the current rules, so it holds nothing.
 */
const plannedDerivedOutputs = (
  options: Parameters<typeof plannedReplayCitations>[0] & {
    projection: { sections: readonly DecisionSection[] };
  },
): Pick<
  ReplayRowReading,
  "citations" | "restatesReviews" | "completeDerives" | "heldAtRead"
> => {
  const citations = plannedReplayCitations(options);
  const restatesReviews = writeRestatesReviews(
    options.input,
    options.projection,
  );
  return {
    citations,
    restatesReviews,
    completeDerives: {
      citations: citations.type === "rewritten",
      reviews: restatesReviews,
    },
    heldAtRead: null,
  };
};

/**
 * The reading of a write that leaves the document as it is: a row removed
 * since the page was read, or a less detailed observation of a settled row,
 * which only moves its watermark and writes the partial observation's own
 * metadata. It derives nothing; what a complete write would derive, by the
 * writer's rules and over the sections it reads reviews from
 * (`decisionSections`: the observation's own, or its fulltext segmented),
 * is what the proof and the hold ask.
 */
const readDocumentKeptChange = async ({
  composed,
  existing,
  row,
  scopedDb,
  shape,
}: {
  composed: IngestionResult;
  existing: IdentityRow | undefined;
  row: ReplayDecisionRow;
  scopedDb: ScopedDb;
  shape: ReturnType<typeof classifyObservation> | undefined;
}): Promise<Result<ReplayRowReading, unknown>> => {
  const canonical = caseLawCanonicalPayload(composed);
  if (canonical.isErr()) {
    return canonical;
  }
  const partialMetadata =
    existing === undefined ? undefined : partialObservationMetadata(composed);
  const completeDerives: CompleteWriteDerives =
    shape === undefined
      ? { citations: false, reviews: false }
      : {
          citations: writeRewritesCitations({
            country: composed.country,
            incomingCarriesDocument: shape.incomingCarriesDocument,
          }),
          reviews: writeRestatesReviews(composed, {
            sections: decisionSections(composed),
          }),
        };
  return Result.ok({
    change: {
      ...unchangedRow(),
      keepsExistingDetail: existing !== undefined,
      keepsStoredDocument: true,
      metadataChanged:
        partialMetadata !== undefined &&
        (await storedMetadataDiffers({
          id: row.id,
          metadata: partialMetadata,
          scopedDb,
        })),
    },
    result: composed,
    payload: canonical.value,
    ...UNTOUCHED_DERIVED_OUTPUTS,
    completeDerives,
    heldAtRead:
      existing !== undefined && derivationsBehind(existing, completeDerives)
        ? {
            citationExtractionVersion: existing.citationExtractionVersion,
            reviewExtractionVersion: existing.reviewExtractionVersion,
          }
        : null,
  });
};

/** Whether the write restates appeal reviews: its own plan names some. */
const writeRestatesReviews = (
  composed: Pick<IngestionResult, "country" | "metadata">,
  projection: { sections: readonly DecisionSection[] },
): boolean =>
  planDecisionReviews({
    country: composed.country,
    sections: projection.sections,
    metadata: composed.metadata,
  }) !== null;

/**
 * What replaying this observation would change in the row, and why: the one
 * reading the decision to write and a dry run's preview both take.
 *
 * Read through the writer's own steps. The observation is the writer's
 * (`readObservedDecision`: the court and docket as stored, the date rule),
 * composed with the row's supplements as the writer composes it, and shaped
 * by the writer's `classifyObservation`. An observation less detailed than
 * the row writes none of its described columns or source hash, only the read
 * outcome it carries into the metadata; one that carries no document over a
 * row that holds one keeps that document.
 *
 * - every column the write describes, and the metadata it stores, from the
 *   writer's own projection (`planDecisionProjection`, `describeDecisionRow`)
 *   compared with the stored row by the writer's own comparison; the parser
 *   stamp is provenance, which the input proof answers for (a row the writer
 *   only moves the watermark of is never proved, so it is read again on each
 *   run and reads unchanged);
 * - the identifier rows the write would rewrite;
 * - the source-side refresh check the pipeline itself applies, which covers
 *   the publisher's hash and the refresh markers in the metadata;
 * - the canonical payload's content hash, which is what a restructure moves
 *   while the flattened text stays identical: the case a source-hash
 *   comparison alone would report as unchanged and never apply.
 *
 * Unless `explain` is set, it stops at the first reason: a write needs one,
 * and only a dry run's preview names them all.
 */
const readReplayRowChange = async ({
  corpus,
  explain,
  heldDecisionAttachment,
  languageIdentity,
  metadataUrlSchema,
  reparsed,
  row,
  scopedDb,
  sourceId,
}: {
  corpus: CaseLawCorpusDependencies;
  explain: boolean;
  /** The source's attachment declaration, as the writer reads it. */
  heldDecisionAttachment: SourceContract["heldDecisionAttachment"];
  languageIdentity: SourceContract["languageIdentity"];
  metadataUrlSchema?: unknown;
  reparsed: IngestionResult;
  row: ReplayDecisionRow;
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
}): Promise<Result<ReplayRowReading, unknown>> => {
  const observation = readObservedDecision({
    heldDecisionAttachment,
    metadataUrlSchema,
    input: reparsed,
  });
  if (Result.isError(observation)) {
    return observation;
  }
  const { observed, persistedDecisionDate, storageIdentity } =
    observation.value;
  // The source keys the row by its declared identity: here its document id.
  const { sourceDocumentId } = observed;
  assertDecisionLanguageIdentity({ languageIdentity, sourceDocumentId });
  // The row holds the document its supplements were composed into, which
  // is what the write would store again.
  const composed = await composeWithStoredSupplements({
    metadataUrlSchema,
    scopedDb,
    sourceId,
    decisionId: row.id,
    observation: observed,
  });
  // The row as the writer reads it, without the lock its write takes.
  const stored = await scopedDb(
    async (tx) => await findIdentityRowTx(tx, { matchedBy: "id", id: row.id }),
  );
  const existing = stored.type === "found" ? stored.row : undefined;
  const mirrorPending =
    row.corpusMirrorStatus === CASE_LAW_CORPUS_MIRROR_STATUS.PENDING;
  const shape =
    existing === undefined
      ? undefined
      : classifyObservation({ result: composed, existing });
  // A row removed since the page was read has nothing left a write could
  // change; a less detailed observation of a settled row only moves its
  // watermark. Either way the write leaves the document as it is, and
  // settles the row before it would plan a projection, so neither does the
  // reading.
  if (
    existing === undefined ||
    shape === undefined ||
    (shape.preservesExistingDetail && !mirrorPending)
  ) {
    return await readDocumentKeptChange({
      composed,
      existing,
      row,
      scopedDb,
      shape,
    });
  }
  // What the write stores, planned by the writer's own projection.
  const projected = planDecisionProjection({
    languageIdentity,
    metadataUrlSchema,
    result: composed,
    sourceId,
  });
  if (Result.isError(projected)) {
    return projected;
  }
  const projection = projected.value;
  const result = projection.preparedResult;
  const keepsExistingDetail = shape.preservesExistingDetail;
  const derived = plannedDerivedOutputs({
    citingDecisionId: row.id,
    incomingCarriesDocument: shape.incomingCarriesDocument,
    input: composed,
    projection,
  });
  const preserved = await readPreservedPayload({
    existing,
    incomingCarriesDocument: shape.incomingCarriesDocument,
    scopedDb,
  });
  if (preserved.isErr()) {
    return preserved;
  }
  const { preserveStoredDocument, pendingMirrorPayload } = preserved.value;
  // The payload the write stores, and its recording columns, by the
  // writer's own payload projection: a pending mirror's own payload, as
  // repaired, and the extraction warnings among them.
  const planned = planDecisionPayload({
    result,
    existing,
    decisionId: row.id,
    corpus,
    preserveStoredDocument,
    pendingMirrorPayload,
    confirmedWrite: storedCorpusWrite(existing),
    sourceId,
  });
  if (planned.isErr()) {
    return planned;
  }
  const { corpusPayload, extractionWarnings } = planned.value;
  const payload: CorpusPayload = {
    text: corpusPayload.text,
    sections: corpusPayload.sections,
    ast: corpusPayload.ast,
  };
  const change: ReplayRowChange = {
    mirrorPending,
    keepsExistingDetail,
    // The write's own condition for leaving the held document in place.
    keepsStoredDocument:
      preserveStoredDocument && pendingMirrorPayload === null,
    columns: [],
    metadataChanged: false,
    // A less detailed observation leaves the identity as it is.
    identifiersChanged:
      !keepsExistingDetail &&
      identifiersRewritten(projection, { identifiers: row.identifiers }),
    sourceChanged:
      !keepsExistingDetail &&
      !shouldSkipRefresh({
        existingMetadata: row.metadata,
        existingSourceHash: row.sourceHash,
        incomingMetadata: result.metadata,
        incomingRawHash: result.rawHash,
      }),
    textFieldsChanged: textFieldChanges({
      heldMetadata: row.metadata,
      keepsExistingDetail,
      result,
    }).changed,
    payloadChanged: false,
  };
  if (!explain && rowChangeApplies(change)) {
    return Result.ok({ change, result, payload, ...derived });
  }
  const described = describeDecisionRow({
    write: {
      result,
      persistedSourceDocumentId: persistedSourceDocumentIdOf({
        observed,
        existing,
        adoptedByEcli: false,
      }).persistedSourceDocumentId,
      persistedDecisionDate,
      storageIdentity,
      shape,
      plan: {
        docketColumns: projection.docketColumns,
        languageGroupKey: projection.languageGroupKey,
        pendingMirrorPayload,
        preparedMetadata: projection.preparedMetadata,
        reusedCitationScopeEnvelope: reusedCitationScopeEnvelopeOf({
          existing,
          incomingCarriesDocument: shape.incomingCarriesDocument,
        }),
      },
    },
    existing,
    // Only read where the observation carries no document, which is the
    // one place the write asks whether the row holds one.
    replacedState: {
      metadata: existing.metadata,
      holdsDocument: preserveStoredDocument,
    },
  });
  const differences = await describedRowDifferences({
    columns: {
      ...described.columns,
      // Recorded with the payload, and written whatever else the write does.
      ...(extractionWarnings === undefined ? {} : { extractionWarnings }),
    },
    comparedMetadata: described.comparedMetadata,
    id: row.id,
    scopedDb,
  });
  change.columns = differences.columns;
  change.metadataChanged = differences.metadata;
  if (!explain && rowChangeApplies(change)) {
    return Result.ok({ change, result, payload, ...derived });
  }
  // The stored hash answers what reading the stored payload back would, as
  // long as readers serve that payload: a refused one is stored again.
  change.payloadChanged =
    !change.keepsStoredDocument &&
    ((row.contentHash === null
      ? !(await storedPayloadMatches({ payload, row, scopedDb }))
      : parsedOutputRequiresWrite(
          row.contentHash,
          corpusContentHash(payload),
        )) ||
      (
        await readStoredCorpusCopy({
          existing,
          withdrawalEnd: { type: "none" },
          scopedDb,
        })
      ).type === "unproven");
  return Result.ok({ change, result, payload, ...derived });
};

/**
 * Which of the columns a write describes, and whether its metadata, differ
 * from the stored row: the writer's own comparison, asked in one read.
 */
const describedRowDifferences = async ({
  columns,
  comparedMetadata,
  id,
  scopedDb,
}: {
  columns: Record<string, unknown>;
  comparedMetadata: SQL;
  id: SafeId<"caseLawDecision">;
  scopedDb: ScopedDb;
}): Promise<{ columns: ReplayChangedColumn[]; metadata: boolean }> => {
  const differs = storedColumnsDiffer(columns);
  const [stored] = await scopedDb(
    async (tx) =>
      await tx
        .select({
          // One answer per described column, under the column's own name.
          ...differs,
          [METADATA_DIFFERS]: sql<boolean>`${caseLawDecisions.metadata} IS DISTINCT FROM ${comparedMetadata}`,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, id))
        .limit(1),
  );
  // A row removed meanwhile has nothing left a write could change.
  if (stored === undefined) {
    return { columns: [], metadata: false };
  }
  const answers: Record<string, unknown> = stored;
  return {
    columns: Object.keys(differs).flatMap((column) => {
      if (!isRefreshComparedColumn(column)) {
        return panic(`Replay cannot name column ${column}`);
      }
      return answers[column] === true ? [column] : [];
    }),
    metadata: answers[METADATA_DIFFERS] === true,
  };
};

/** The diff read's metadata answer: a name no column of the row has. */
const METADATA_DIFFERS = "metadata differs";

/** Whether the stored metadata differs from this value, as SQL over the row. */
const storedMetadataDiffers = async ({
  id,
  metadata,
  scopedDb,
}: {
  id: SafeId<"caseLawDecision">;
  metadata: SQL;
  scopedDb: ScopedDb;
}): Promise<boolean> => {
  const [stored] = await scopedDb(
    async (tx) =>
      await tx
        .select({
          differs: sql<boolean>`${caseLawDecisions.metadata} IS DISTINCT FROM ${metadata}`,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, id))
        .limit(1),
  );
  return stored?.differs === true;
};

type HeldRow = {
  metadata: Record<string, unknown> | null;
  text: StoredDocumentPart<string | null>;
  sections: StoredDocumentPart<DecisionSection[] | null>;
  tree: StoredDocumentPart<DocumentAst | EmptyAst | null>;
};

type HeldRowReadOptions = {
  corpus: CaseLawCorpusDependencies;
  row: ReplayDecisionRow;
  scopedDb: ScopedDb;
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  underBrake?: StoredDocumentReadOptions["underBrake"];
};

/**
 * The row's stored document as the walk read it, or null when the row has
 * moved since: its columns are read under the walk's update token, so a
 * write that lands after the walk's page read fails the token and no reader
 * mixes versions. Its parts are read, when asked for, by the shared stored
 * document reader.
 */
const readHeldDocument = async ({
  corpus,
  row,
  scopedDb,
  signal,
  s3Policy,
  underBrake,
}: HeldRowReadOptions) => {
  const stored = await scopedDb(async (tx) => {
    const [held] = await tx
      .select({
        metadata: caseLawDecisions.metadata,
        caseNumber: caseLawDecisions.caseNumber,
        caseNumberType: caseLawDecisions.caseNumberType,
        ecli: caseLawDecisions.ecli,
        fulltext: caseLawDecisions.fulltext,
        sections: caseLawDecisions.sections,
        documentAst: caseLawDecisions.documentAst,
        textS3Key: caseLawDecisions.textS3Key,
        normalizedS3Key: caseLawDecisions.normalizedS3Key,
        astS3Key: caseLawDecisions.astS3Key,
      })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.id, row.id),
          timestampMatchesCasToken(caseLawDecisions.updatedAt, row.updateToken),
          // Read only while shown, not by the update time's precision alone.
          replayInputOpen(),
        ),
      )
      .limit(1);
    return held ?? null;
  });
  if (stored === null) {
    return null;
  }
  return {
    metadata: stored.metadata,
    identity: {
      caseNumber: stored.caseNumber,
      caseNumberType: stored.caseNumberType,
      ecli: stored.ecli,
    },
    parts: storedDocumentParts(stored, {
      owner: caseLawPayloadOwnerFromSelection({
        decisionId: row.id,
        generation: row.updateToken,
      }),
      ...(corpus.readBytes === undefined
        ? {}
        : { readBytes: corpus.readBytes }),
      readTombstones: sessionTombstoneReader(scopedDb),
      ...(signal === undefined ? {} : { signal }),
      ...(s3Policy === undefined ? {} : { s3Policy }),
      ...(underBrake === undefined ? {} : { underBrake }),
    }),
  };
};

/**
 * What a replay makes of a row whose write would move only its observation
 * over derivations behind: their re-derivation from the row's stored
 * document, planned and ready for the write; its refusal, which leaves the
 * row held; that the row moved since the walk read it; or that an object of
 * its stored document is gone for good, a stop that names the row.
 */
type StoredRederivationReading =
  | {
      type: "planned";
      rederivation: StoredRederivation;
      /** The citations the re-derivation would leave, keyed as a write's are. */
      citations: ReplayPlannedCitations;
    }
  | { type: "refused"; detail: string }
  | { type: "moved" }
  | { type: "missing"; detail: string };

/**
 * A stored document part that could not be read: gone for good, which stops
 * the row, or a store that did not answer, which holds the walk here. Never
 * a reason to derive from the re-parse instead.
 */
const unreadStoredPart = (
  part: string,
  cause: unknown,
): Result<StoredRederivationReading, ReplayStageError> =>
  corpusReadFailureIsPermanent(cause)
    ? Result.ok({
        type: "missing",
        detail: `the stored document's ${part} object is gone; it holds no document to derive from`,
      })
    : Result.err(
        new ReplayStageError({
          message: "Stored document could not be read",
          cause,
          failure: replayFailure("stored-raw-read"),
        }),
      );

/**
 * Plan the re-derivation of a held row's citations and reviews from the
 * document it stores, read under the walk's update token and the run's
 * brake. Its sections are read, or its text where it stores none; its AST
 * only where its metadata scopes its citations, the one use the derivation
 * has for it. Only the observation's identity comes from the re-parse.
 */
const readStoredRederivation = async ({
  behind,
  completeDerives,
  identity,
  ...options
}: HeldRowReadOptions & {
  /** The versions the reading found behind. */
  behind: DerivedOutputVersions;
  completeDerives: CompleteWriteDerives;
  identity: IngestionResult;
}): Promise<Result<StoredRederivationReading, ReplayStageError>> => {
  const { row, scopedDb } = options;
  const held = await readHeldDocument(options);
  if (held === null) {
    return Result.ok({ type: "moved" });
  }
  const storedSections = await held.parts.sections();
  if (storedSections.type === "unreadable") {
    return unreadStoredPart("sections", storedSections.cause);
  }
  const holdsSections = (storedSections.value?.length ?? 0) > 0;
  // Stored sections are what the row's writes derived from; the text is
  // read only where they hold none.
  const text = holdsSections
    ? ({ type: "read", value: null } as const)
    : await held.parts.text();
  if (text.type === "unreadable") {
    return unreadStoredPart("text", text.cause);
  }
  const metadata = held.metadata ?? {};
  // The tree carries the citation scopes, and is the document itself where
  // the row stores neither sections nor text.
  const tree =
    metadata[CITATION_SCOPE_METADATA_KEY] !== undefined ||
    (!holdsSections && (text.value ?? "") === "")
      ? await held.parts.tree()
      : ({ type: "read", value: null } as const);
  if (tree.type === "unreadable") {
    return unreadStoredPart("AST", tree.cause);
  }
  // A row that stores no document, by the rule a complete write records
  // its citation version by, has nothing to derive from.
  if (
    !holdsSections &&
    !payloadCarriesDocument({
      text: text.value,
      sections: storedSections.value,
      ast: tree.value,
    })
  ) {
    return Result.ok({
      type: "refused",
      detail: heldUntilCompleteDetail(STORED_DERIVATION_REFUSAL.NO_DOCUMENT),
    });
  }
  const sections =
    storedSections.value ??
    decisionSections({
      sections: undefined,
      fulltext: text.value ?? undefined,
    });
  const planned = await planStoredDerivations({
    decisionId: row.id,
    country: row.country,
    identity,
    stored: {
      sections,
      documentAst: tree.value,
      metadata,
      identity: held.identity,
    },
    scopedDb,
  });
  if (planned.isErr()) {
    return Result.ok({
      type: "refused",
      detail: heldUntilCompleteDetail(planned.error.refusal),
    });
  }
  const plan = planned.value;
  // What the stored document derives must bring the row current: one that
  // names no reviews a complete observation's write would restate cannot.
  if (
    derivationsBehind(storedDerivationVersions(plan, behind), completeDerives)
  ) {
    return Result.ok({
      type: "refused",
      detail: heldUntilCompleteDetail(STORED_DERIVATION_REFUSAL.INCOMPLETE),
    });
  }
  return Result.ok({
    type: "planned",
    citations: storedPlanCitations(plan),
    rederivation: {
      // Derived again only from a document still shown: a withdrawal marked
      // since the plan read it leaves the row's derivations as they are.
      asPlanned: sql<boolean>`(${timestampMatchesCasToken(
        caseLawDecisions.updatedAt,
        row.updateToken,
      )} AND ${replayInputOpen()})`,
      behind: (versions) => derivationsBehind(versions, completeDerives),
      write: async (tx, { observedAt }) =>
        await writeStoredDerivationsTx(tx, plan, { observedAt }),
    },
  });
};

/** The held row with every part of its document read, for the preview. */
const readHeldRow = async (
  options: HeldRowReadOptions,
): Promise<HeldRow | null> => {
  const held = await readHeldDocument(options);
  if (held === null) {
    return null;
  }
  return {
    metadata: held.metadata,
    text: await held.parts.text(),
    sections: await held.parts.sections(),
    tree: await held.parts.tree(),
  };
};

const textSideOf = (text: HeldRow["text"]): ReplayDocumentSide["text"] => {
  if (text.type === "unreadable") {
    return { type: "unreadable" };
  }
  const value = text.value ?? "";
  return value === ""
    ? { type: "none" }
    : { type: "read", length: value.length };
};

const treeSideOf = (
  tree: HeldRow["tree"],
  accepts: typeof hasReadableAst,
): ReplayDocumentSide["tree"] => {
  if (tree.type === "unreadable") {
    return { type: "unreadable" };
  }
  return accepts(tree.value)
    ? { type: "read", blocks: tree.value.blocks.length }
    : { type: "none" };
};

const documentSideOf = (
  { sections, text, tree }: Pick<HeldRow, "sections" | "text" | "tree">,
  accepts: typeof hasReadableAst,
): ReplayDocumentSide => ({
  text: textSideOf(text),
  tree: treeSideOf(tree, accepts),
  sections:
    sections.type === "unreadable"
      ? { type: "unreadable" }
      : { type: "read", count: sections.value?.length ?? 0 },
});

const NAMED_COLUMNS: ReadonlySet<ReplayChangedColumn> = new Set([
  "caseNumber",
  "court",
  "decisionDate",
  "documentUrl",
]);

/**
 * What the write would change, for a dry run's preview: the reasons the
 * replay found, and the held row against what the write would leave in it.
 * Only a dry run reads this; a write never does.
 */
const previewReplayFields = async ({
  corpus,
  reading: { change, payload, result },
  row,
  scopedDb,
  signal,
  s3Policy,
}: {
  corpus: CaseLawCorpusDependencies;
  reading: ReplayRowReading;
  row: ReplayDecisionRow;
  scopedDb: ScopedDb;
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
}): Promise<ReplayFieldPreview> => {
  const held = await readHeldRow({
    corpus,
    row,
    scopedDb,
    ...(signal === undefined ? {} : { signal }),
    ...(s3Policy === undefined ? {} : { s3Policy }),
  });
  if (held === null) {
    return { type: "row-changed" };
  }
  const before = documentSideOf(held, hasReadableAst);
  const after = change.keepsStoredDocument
    ? before
    : documentSideOf(
        {
          text: { type: "read", value: payload.text },
          sections: { type: "read", value: payload.sections },
          tree: { type: "read", value: payload.ast },
        },
        hasUsableAst,
      );
  const heldText = held.text.type === "read" ? (held.text.value ?? "") : null;
  const writtenText = change.keepsStoredDocument
    ? heldText
    : (payload.text ?? "");
  const textCompared = heldText !== null && writtenText !== null;
  const decisionDateChanged = change.columns.includes("decisionDate");
  // The provision extraction's other inputs, the country and the language,
  // never change under a replay: its identity check rejects such a row.
  const lawLinks = await readReplayLawLinks({
    decisionId: row.id,
    reextracted: change.payloadChanged || decisionDateChanged,
    scopedDb,
  });
  return {
    type: "previewed",
    keepsExistingDetail: change.keepsExistingDetail,
    mirrorPending: change.mirrorPending,
    sourceChanged: change.sourceChanged,
    metadataChanged: change.metadataChanged,
    textFieldsChanged: change.textFieldsChanged,
    payloadChanged: change.payloadChanged,
    caseNumberChanged: change.columns.includes("caseNumber"),
    courtChanged: change.columns.includes("court"),
    decisionDateChanged,
    documentUrlChanged: change.columns.includes("documentUrl"),
    identifiersChanged: change.identifiersChanged,
    otherColumnsChanged: change.columns.filter(
      (column) => !NAMED_COLUMNS.has(column),
    ),
    textFields: textFieldChanges({
      heldMetadata: held.metadata,
      keepsExistingDetail: change.keepsExistingDetail,
      result,
    }).fields,
    lawLinks,
    document: {
      keptByWrite: change.keepsStoredDocument,
      before,
      after,
      textChanged: textCompared ? heldText !== writtenText : null,
      textShorter:
        heldText === null || writtenText === null
          ? null
          : writtenText.length < heldText.length,
      treeLost:
        before.tree.type === "unreadable"
          ? null
          : before.tree.type === "read" && after.tree.type === "none",
    },
  };
};

type ProvedReplayInputOptions = Pick<
  ReplayRowOptions,
  "row" | "sourceId" | "scopedDb" | "resolveSourceContract"
> & { result: IngestionResult };

/**
 * The versions of what the write derives beside the parse, which the proof
 * also holds: the stored citations and appeal reviews come from code no
 * parser version covers. Each is asked only when a complete write of the
 * observation derives it, so a row no write stamps is not read as stale
 * forever; one whose write moves only the observation is still asked, and
 * reads stale while its derivations are behind.
 */
const derivedOutputCurrent = (derives: CompleteWriteDerives): SQL[] => [
  ...(derives.citations
    ? [
        gte(
          caseLawDecisions.citationExtractionVersion,
          CASE_LAW_CITATION_EXTRACTION_VERSION,
        ),
      ]
    : []),
  ...(derives.reviews
    ? [
        gte(
          caseLawDecisions.reviewExtractionVersion,
          CASE_LAW_REVIEW_EXTRACTION_VERSION,
        ),
      ]
    : []),
];

/**
 * Whether the row's input is already proved for this parse. Parser changes
 * invalidate the tuple; the final stamp binds its parser again. So does an
 * older derivation of the citations or reviews the write restates: a null
 * version records none, and reads as stale. `derivationStale` says the
 * write would derive those again, whatever else the proof lacks.
 */
type ReplayInputProof =
  { type: "proved" } | { type: "stale"; derivationStale: boolean };

const replayInputProof = async ({
  row,
  sourceId,
  scopedDb,
  resolveSourceContract,
  result,
  derives,
  locks,
}: ProvedReplayInputOptions & {
  derives: CompleteWriteDerives;
  /**
   * Whether the answer orders a write, which takes the row's lock; a dry
   * run's preview takes no lock.
   */
  locks: boolean;
}): Promise<ReplayInputProof> => {
  const { sourceFingerprintVersion } = await resolveSourceContract(sourceId);
  const parserVersion = result.parserVersion ?? 0;
  const derivationCurrent = allOf(derivedOutputCurrent(derives)) ?? sql`true`;
  const [proof] = await scopedDb(async (tx) => {
    if (locks) {
      await lockCaseLawDecisionRows({ tx, decisionIds: [row.id] });
    }
    return await tx
      .select({
        inputProved: sql<boolean>`coalesce(${and(
          eq(caseLawDecisions.sourceRawS3Key, row.sourceRawS3Key),
          timestampMatchesCasToken(caseLawDecisions.updatedAt, row.updateToken),
          eq(caseLawDecisions.parserVersion, parserVersion),
          eq(caseLawDecisions.sourceHash, result.rawHash),
          eq(caseLawDecisions.sourceHashVersion, sourceFingerprintVersion),
          parsedReplayInputPredicate(parserVersion),
          eq(
            caseLawDecisions.corpusMirrorStatus,
            CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
          ),
          replayInputOpen(),
        )}, false)`,
        derivationCurrent: sql<boolean>`coalesce(${derivationCurrent}, false)`,
      })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.id, row.id),
          eq(caseLawDecisions.sourceId, sourceId),
        ),
      )
      .limit(1);
  });
  if (proof?.inputProved === true && proof.derivationCurrent) {
    return { type: "proved" };
  }
  return {
    type: "stale",
    derivationStale: proof !== undefined && !proof.derivationCurrent,
  };
};

/** Whether the row is still the version the walk read. */
const rowStillAsWalked = async ({
  row,
  scopedDb,
}: {
  row: ReplayDecisionRow;
  scopedDb: ScopedDb;
}): Promise<boolean> => {
  const [still] = await scopedDb(
    async (tx) =>
      await tx
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(
          and(
            eq(caseLawDecisions.id, row.id),
            timestampMatchesCasToken(
              caseLawDecisions.updatedAt,
              row.updateToken,
            ),
          ),
        )
        .limit(1),
  );
  return still !== undefined;
};

/** Bounded, printable context for a row's refusal or a failure that halted the run. */
const FAILURE_DETAIL_LIMIT = 300;

/** A row's input refused under a shared text rule. */
type TextRuleRefusal = {
  rejection: StoredRawReparseRejection;
  refusedTextRule: SharedTextRuleId;
  detail: string;
};

/**
 * A plain-text refusal under a shared text rule, as every path that
 * re-derives a decision maps it ({@link plainTextRefusalOf}); `null` for a
 * refusal no shared rule makes, which the walk records as the row's
 * adapter failure.
 */
const textRuleRefusal = (error: PlainTextError): TextRuleRefusal | null => {
  const { reason, refusedTextRule } = plainTextRefusalOf(error);
  return refusedTextRule === undefined
    ? null
    : { rejection: reason, refusedTextRule, detail: error.message };
};

/**
 * A row whose input a shared text rule refused. A fact about the row's own
 * input, so the walk records it and goes on: halting would hold the cursor
 * behind it, and every resume would stop there again. The stored document
 * stays, whatever the rejection policy: the refusal is no reading that the
 * source holds no document, and only a later version of the rule or the
 * parser changes the row's outcome.
 */
const refusedTextRow = (
  row: ReplayDecisionRow,
  { rejection, refusedTextRule, detail }: TextRuleRefusal,
): ReplayRowReport => ({
  id: row.id,
  caseNumber: row.caseNumber,
  language: row.language,
  replayedSourceRawS3Key: row.sourceRawS3Key,
  outcome: REPLAY_ROW_OUTCOME.REJECTED,
  rejection,
  refusedTextRule,
  detail: detail.slice(0, FAILURE_DETAIL_LIMIT),
});

/** One row's replay, with anything it throws as its error. */
const attemptReplayRow = async (
  options: Parameters<typeof completeReplayRow>[0],
): Promise<Result<ReplayRowReport, unknown>> =>
  (
    await Result.tryPromise({
      try: async () => await completeReplayRow(options),
      catch: (cause) => cause,
    })
  ).andThen((result) => result);

/**
 * The `failed` row a row-scoped failure records, with that failure's class;
 * null for a failure that says nothing about the row (a read that did not
 * confirm absence, a database error), which stops the run instead.
 */
const rowOwnFailure = (
  row: ReplayDecisionRow,
  error: unknown,
): (ReplayRowReport & { failure: ReplayFailure }) | null => {
  const failure = classifyReplayFailure(error);
  return failure.scope === "row"
    ? {
        id: row.id,
        caseNumber: row.caseNumber,
        language: row.language,
        outcome: REPLAY_ROW_OUTCOME.FAILED,
        failure,
        detail: failureDetail(error),
      }
    : null;
};

/**
 * A plain-text refusal recorded as the row's: under a shared text rule, a
 * rejection; under none, the same row-scoped adapter failure as an adapter
 * that throws it, which the walk records as a failed row.
 */
const plainTextRefusalResult = (
  row: ReplayDecisionRow,
  error: PlainTextError,
): Result<ReplayRowReport, ReplayStageError> => {
  const refusal = textRuleRefusal(error);
  return refusal === null
    ? Result.err(
        replayAdapterError({
          stage: "text",
          message: "Stored replay adapter result was refused",
          cause: error,
        }),
      )
    : Result.ok(refusedTextRow(row, refusal));
};

/**
 * What a read row reports before any write, or what its write takes along.
 *
 * A dry run's reading reads the page snapshot and the live row; a row
 * written in between would mix two versions in its answer. Said so, rather
 * than reported as one. A write's proof checks the same token.
 *
 * A row whose write would move only its watermark over derivations behind
 * (as the reading's identity read finds them) reads its stored document,
 * under the brake the run reads its raw payloads under, and its write
 * derives them again from it. A gone part ends the row as a missing payload;
 * a dry run reports the row it would derive or hold. A row with current
 * derivations reads nothing more.
 */
const settleBeforeWrite = async ({
  base,
  changed,
  previews,
  reading,
  sourceLease,
  ...options
}: Omit<HeldRowReadOptions, "underBrake"> & {
  base: Omit<ReplayRowReport, "outcome">;
  changed: boolean;
  previews: boolean;
  reading: ReplayRowReading;
  sourceLease: CaseLawSourceIngestionLease | null;
}): Promise<
  Result<
    | { type: "report"; report: ReplayRowReport }
    | {
        type: "write";
        /** Why the stored document cannot derive the row again, if read and it cannot. */
        refusal: string | null;
        /**
         * The citations the write would leave: the stored document's where
         * it derives them again, else the reading's.
         */
        citations: ReplayPlannedCitations;
        storedRederivation: StoredRederivation | undefined;
      },
    unknown
  >
> => {
  const { row, scopedDb } = options;
  const writes = sourceLease !== null;
  const rowChanged: { type: "report"; report: ReplayRowReport } = {
    type: "report",
    report: {
      ...base,
      outcome: changed
        ? REPLAY_ROW_OUTCOME.WOULD_APPLY
        : REPLAY_ROW_OUTCOME.UNCHANGED,
      fieldPreview: { type: "row-changed" },
    },
  };
  if (!writes && !(await rowStillAsWalked({ row, scopedDb }))) {
    return Result.ok(rowChanged);
  }
  const stored =
    reading.heldAtRead === null
      ? Result.ok(null)
      : await readStoredRederivation({
          ...options,
          ...(sourceLease === null
            ? {}
            : { underBrake: sourceLease.beforeRemoteEffect }),
          completeDerives: reading.completeDerives,
          behind: reading.heldAtRead,
          identity: reading.result,
        });
  if (stored.isErr()) {
    return Result.err(stored.error);
  }
  const rederiving = stored.value;
  if (rederiving?.type === "missing") {
    return Result.ok({
      type: "report",
      report: {
        ...base,
        outcome: REPLAY_ROW_OUTCOME.MISSING_PAYLOAD,
        detail: rederiving.detail,
      },
    });
  }
  // Written since the revision check: a dry run says so, as that check does.
  if (!writes && rederiving?.type === "moved") {
    return Result.ok(rowChanged);
  }
  const refusal = rederiving?.type === "refused" ? rederiving.detail : null;
  const citations =
    rederiving?.type === "planned" ? rederiving.citations : reading.citations;
  // Read after the revision check, so the hold a dry run reports comes
  // from a row still as the walk read it. A write that also changes the
  // row's metadata reports it applied, as `rowAfterWrite` does, and a
  // preview shows what it changes and the citations it would leave.
  if (heldOnDryRun({ reading, writes })) {
    return Result.ok({
      type: "report",
      report:
        rederiving?.type === "planned"
          ? {
              ...base,
              outcome: changed
                ? REPLAY_ROW_OUTCOME.WOULD_APPLY
                : REPLAY_ROW_OUTCOME.WOULD_REDERIVE,
              ...keptOnDryRun(reading),
              ...(previews
                ? await previewStoredRederivation({
                    ...options,
                    changed,
                    reading: { ...reading, citations },
                  })
                : {}),
            }
          : {
              ...base,
              outcome: REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE,
              // A row read held was read from its stored document, which
              // planned its derivations, moved or refused them.
              detail:
                refusal ??
                panic(
                  "A held row's stored document neither planned nor refused",
                ),
            },
    });
  }
  return Result.ok({
    type: "write",
    refusal,
    citations,
    storedRederivation:
      rederiving?.type === "planned" ? rederiving.rederivation : undefined,
  });
};

/**
 * A dry run's mark on a row its write would reach over the decision it
 * keeps, as `rowAfterWrite` marks the row it wrote that way. Asked only of
 * a row a write would reach.
 */
const keptOnDryRun = (
  reading: Pick<ReplayRowReading, "change">,
): Pick<ReplayRowReport, "keptObservation"> =>
  // A pending mirror's write settles the row in full instead, as
  // `resolveExistingDecisionPolicy` does.
  reading.change.keepsExistingDetail && !reading.change.mirrorPending
    ? { keptObservation: true }
    : {};

type VerifyReplayRowIdentityOptions = {
  base: Omit<ReplayRowReport, "outcome">;
  reparsed: Extract<StoredRawReparseOutcome, { type: "parsed" }>;
  resolveSourceContract: SourceContractResolver;
  row: ReplayDecisionRow;
  sourceId: SafeId<"caseLawSource">;
};

const verifyReplayRowIdentity = async ({
  base,
  reparsed,
  resolveSourceContract,
  row,
  sourceId,
}: VerifyReplayRowIdentityOptions) => {
  // A legacy spelling the adapter vouched for stands in for the regenerated
  // docket, and only on a row the write locates by publisher document: one
  // keyed by its docket would be inserted again under the new spelling.
  const replayCaseNumber = reparsed.result.sourceDocumentId
    ? reparsed.legacyCaseNumber
    : undefined;
  // A null-id row may adopt a publisher document id only when the adapter
  // explicitly declares that exact id; a row holding an id never gets another.
  const adoptedSourceDocumentId =
    row.sourceDocumentId === null &&
    reparsed.adoptedSourceDocumentId !== undefined &&
    reparsed.adoptedSourceDocumentId === reparsed.result.sourceDocumentId
      ? reparsed.adoptedSourceDocumentId
      : null;
  const { heldDecisionAttachment, languageIdentity } =
    await resolveSourceContract(sourceId);
  const regeneratedIdentity = decisionReplayIdentity(languageIdentity, {
    caseNumber: replayCaseNumber ?? reparsed.result.caseNumber,
    country: reparsed.result.country,
    language: reparsed.result.language,
    sourceDocumentId:
      adoptedSourceDocumentId !== null
        ? null
        : (reparsed.result.sourceDocumentId ?? null),
  });
  const selectedIdentity = decisionReplayIdentity(languageIdentity, row);
  if (!Bun.deepEquals(regeneratedIdentity, selectedIdentity)) {
    return {
      type: "rejected" as const,
      report: {
        ...base,
        outcome: REPLAY_ROW_OUTCOME.REJECTED,
        rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
        detail: `selected ${JSON.stringify(selectedIdentity)}, regenerated ${JSON.stringify(regeneratedIdentity)}`,
      },
    };
  }
  return {
    type: "matched" as const,
    replayCaseNumber,
    heldDecisionAttachment,
    languageIdentity,
    adoptedSourceDocumentId,
  };
};

type CheckPreviewIdentityOptions = {
  base: Omit<ReplayRowReport, "outcome">;
  row: ReplayDecisionRow;
  result: IngestionResult;
  sourceId: SafeId<"caseLawSource">;
  scopedDb: ScopedDb;
  adoptedSourceDocumentId: string | null;
  previewAdoptedIds: Map<string, SafeId<"caseLawDecision">> | undefined;
};

const checkPreviewIdentityConflict = async ({
  base,
  row,
  sourceId,
  scopedDb,
  adoptedSourceDocumentId,
  result,
  candidateIds,
  previewAdoptedIds,
}: CheckPreviewIdentityOptions & {
  candidateIds: readonly string[];
}): Promise<ReplayRowReport | null> => {
  if (previewAdoptedIds !== undefined && candidateIds.length > 0) {
    const batchOwner = candidateIds
      .map((id) => previewAdoptedIds.get(id))
      .find((owner): owner is SafeId<"caseLawDecision"> => owner !== undefined);
    if (batchOwner !== undefined && batchOwner !== row.id) {
      return {
        ...base,
        outcome: REPLAY_ROW_OUTCOME.REJECTED,
        rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
        detail: `source document id ${adoptedSourceDocumentId ?? result.sourceDocumentId ?? ""} is already adopted in this batch by ${batchOwner}`,
      };
    }
  }
  const conflict = await scopedDb(
    async (tx) =>
      await checkStoredIdentityConflictTx(tx, {
        sourceId,
        decisionId: row.id,
        sourceDocumentIds: candidateIds,
      }),
  );
  if (conflict !== null) {
    return {
      ...base,
      outcome: REPLAY_ROW_OUTCOME.REJECTED,
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      detail:
        conflict.type === "retired"
          ? `decision ${conflict.decisionId} is retired into an alias`
          : `source document id ${adoptedSourceDocumentId ?? result.sourceDocumentId ?? ""} is already held by ${conflict.ownerDecisionId}`,
    };
  }
  return null;
};

const previewReplayWouldApply = async ({
  base,
  row,
  result,
  sourceId,
  scopedDb,
  adoptedSourceDocumentId,
  previewAdoptedIds,
  citationLossPolicy,
  citations,
  corpus,
  reading,
  previews,
  readOptions,
}: CheckPreviewIdentityOptions & {
  citationLossPolicy: ReplayCitationLossPolicy;
  citations: ReplayRowReading["citations"];
  corpus: CaseLawCorpusDependencies;
  reading: ReplayRowReading;
  previews: boolean;
  readOptions: Pick<ReplayRowOptions, "signal" | "s3Policy">;
}): Promise<ReplayRowReport> => {
  const candidateSet = new Set<string>();
  if (result.sourceDocumentId !== undefined) {
    candidateSet.add(result.sourceDocumentId);
  }
  if (result.sourceDocumentIdAliases !== undefined) {
    for (const alias of result.sourceDocumentIdAliases) {
      candidateSet.add(alias);
    }
  }
  const candidateIds = [...candidateSet];
  // Check citation loss before recording any prospective batch adoption so a
  // row that would be held never excludes a later candidate in the same batch.
  const citationVerdict = await readCitationVerdict({
    citationLossPolicy,
    planned: citations,
    row,
    scopedDb,
  });
  const conflictReport = await checkPreviewIdentityConflict({
    base,
    row,
    result,
    sourceId,
    scopedDb,
    adoptedSourceDocumentId,
    candidateIds,
    previewAdoptedIds,
  });
  if (conflictReport !== null) {
    return citationVerdict.type === "held"
      ? { ...base, ...citationVerdict.report }
      : conflictReport;
  }
  if (citationVerdict.type !== "held" && previewAdoptedIds !== undefined) {
    for (const id of candidateIds) {
      previewAdoptedIds.set(id, row.id);
    }
  }
  return {
    ...base,
    outcome: REPLAY_ROW_OUTCOME.WOULD_APPLY,
    ...keptOnDryRun(reading),
    ...(previews
      ? await previewWouldApplyRow({
          corpus,
          reading,
          row,
          scopedDb,
          ...readOptions,
        })
      : {}),
  };
};

/**
 * Apply one re-parsed result, or say what applying it would do.
 *
 * Missing or invalidated proof reaches the writer even for identical output;
 * an already-proved same-parser input is a fixed point. Writes use
 * `DECISION_REFRESH.ALWAYS`, because the pipeline's
 * own dedup asks only whether the publisher's document moved, and here it
 * did not: the payload the parser derives from it did.
 */
const replayRow = async ({
  resolveSourceContract,
  metadataUrlSchema,
  row,
  raw,
  reparsed,
  rejectionPolicy,
  citationLossPolicy,
  scopedDb,
  sourceId,
  sourceLease,
  fieldPreview,
  withdraw,
  corpus,
  corpusBatch,
  previewAdoptedIds,
  ...readOptions // the run's signal and S3 policy, as every read takes them
}: ReplayRowOptions): Promise<Result<ReplayRowReport, unknown>> => {
  readOptions.signal?.throwIfAborted();
  const base = {
    id: row.id,
    caseNumber: row.caseNumber,
    language: row.language,
    replayedSourceRawS3Key: row.sourceRawS3Key,
  };

  if (reparsed.type === "supplement") {
    // Written over its own row, a supplement would stay the standalone
    // decision it is not. `supplement-fold.ts` folds it into its judgment.
    return Result.ok({
      ...base,
      outcome: REPLAY_ROW_OUTCOME.REJECTED,
      rejection: STORED_RAW_REPARSE_REJECTION.SUPPLEMENT,
      detail: `a ${reparsed.supplement.kind} supplement; fold it instead`,
    });
  }

  if (reparsed.type === "rejected") {
    const refusedTextRule =
      reparsed.status === undefined ? reparsed.refusedTextRule : undefined;
    if (refusedTextRule !== undefined) {
      return Result.ok(
        refusedTextRow(row, {
          rejection: reparsed.rejection,
          refusedTextRule,
          detail: reparsed.detail,
        }),
      );
    }
    return Result.ok(
      await withdrawRejectedRow({
        row,
        rejection: reparsed.rejection,
        detail: reparsed.detail,
        rejectionPolicy,
        scopedDb,
        sourceLease,
        withdraw,
      }),
    );
  }

  // Text the text rules refused: the adapter kept the record as a
  // quarantined observation under a placeholder docket. Asked before the
  // identity, which that placeholder would fail, so every adapter's
  // refusal is recorded the same way.
  const { plainTextOutcome } = reparsed.result;
  if (plainTextOutcome.type === "item_build_failed") {
    return plainTextRefusalResult(row, plainTextOutcome.error);
  }

  const identityCheck = await verifyReplayRowIdentity({
    base,
    reparsed,
    resolveSourceContract,
    row,
    sourceId,
  });
  if (identityCheck.type === "rejected") {
    return Result.ok(identityCheck.report);
  }
  const { heldDecisionAttachment, languageIdentity } = identityCheck;

  // Only a dry run previews, and only when its caller asked: a write, and
  // the inspection that precedes one, pay for no reading beyond the first
  // reason to write.
  const previews = fieldPreview && sourceLease === null;
  const reading = await readReplayRowChange({
    corpus,
    explain: previews,
    heldDecisionAttachment,
    languageIdentity,
    metadataUrlSchema,
    reparsed: reparsed.result,
    row,
    scopedDb,
    sourceId,
  });
  if (reading.isErr()) {
    // The same refusal can first surface in the projection of the composed
    // decision, after sanitizing or with the stored supplements.
    // The reading returns only what validating the re-parsed result
    // refused (a database failure throws), so the failure is the row's.
    return reading.error instanceof PlainTextError
      ? plainTextRefusalResult(row, reading.error)
      : Result.err(
          replayAdapterError({
            stage: "validate",
            message: "Stored replay result is no valid decision",
            cause: reading.error,
          }),
        );
  }
  const changed = rowChangeApplies(reading.value.change);
  const rederiving = await settleBeforeWrite({
    base,
    changed,
    previews,
    corpus,
    reading: reading.value,
    row,
    scopedDb,
    sourceLease,
    ...readOptions,
  });
  if (rederiving.isErr()) {
    return Result.err(rederiving.error);
  }
  if (rederiving.value.type === "report") {
    return Result.ok(rederiving.value.report);
  }
  const { refusal, citations, storedRederivation } = rederiving.value;

  const unchanged = changed
    ? null
    : await unchangedRowReport({
        derived: reading.value,
        previews,
        resolveSourceContract,
        result: reparsed.result,
        row,
        scopedDb,
        sourceId,
        writes: sourceLease !== null,
      });
  if (unchanged?.type === "report") {
    return Result.ok({ ...base, ...unchanged.report });
  }
  const candidate = {
    outcome: REPLAY_ROW_OUTCOME.WOULD_APPLY,
    result: reparsed.result,
    replayCaseNumber: identityCheck.replayCaseNumber,
    raw,
    sourceRawContentType: row.sourceRawContentType,
    sourceRawS3Key: row.sourceRawS3Key,
    decisionId: row.id,
  } as const satisfies ReplayWriteCandidate;
  if (sourceLease === null) {
    return Result.ok(
      await previewReplayWouldApply({
        ...identityCheck,
        base,
        row,
        result: reparsed.result,
        sourceId,
        scopedDb,
        previewAdoptedIds,
        citationLossPolicy,
        citations,
        corpus,
        reading: reading.value,
        previews,
        readOptions,
      }),
    );
  }
  const citationVerdict = await readCitationVerdict({
    citationLossPolicy,
    // A stored re-derivation drops references by the same rule a write does.
    planned: citations,
    row,
    scopedDb,
  });
  if (citationVerdict.type === "held") {
    return Result.ok({ ...base, ...citationVerdict.report });
  }
  const written = await writeReplayRow({
    ...readOptions,
    candidate,
    sourceLease,
    scopedDb,
    sourceId,
    resolveSourceContract,
    corpus,
    corpusBatch,
    ...(storedRederivation === undefined ? {} : { storedRederivation }),
  });
  if (written.isErr()) {
    return written;
  }
  return Result.ok(
    rowAfterWrite({
      row: base,
      claim: {
        changed,
        citations: citationVerdict.report,
        rederives: unchanged?.rederives === true,
        completeDerives: reading.value.completeDerives,
        refusal,
      },
      disposition: written.value,
    }),
  );
};

/**
 * What a row's write would do, should it write the row: change its fields,
 * rewrite its citations (with the loss it accepted), derive its citations
 * or reviews again.
 */
type ReplayWriteClaim = {
  changed: boolean;
  citations: Pick<ReplayRowReport, "citations" | "citationLossAccepted">;
  rederives: boolean;
  /** What a complete write of the observation derives. */
  completeDerives: CompleteWriteDerives;
  /**
   * Why the row's stored document cannot derive its derivations again, when
   * the run read it and it cannot: the only reason a row ends held.
   */
  refusal: string | null;
};

/**
 * A row whose citations no write rewrote: it carries no citation verdict,
 * so the run counts no reference, and no accepted loss, for it. A retryable
 * row's citations are counted when it is read again.
 */
const withoutCitationVerdict = (
  report: Omit<ReplayRowReport, "outcome">,
  outcome: ReplayRowOutcome,
  detail?: string,
): ReplayRowReport => {
  const {
    citations: _citations,
    citationLossAccepted: _accepted,
    ...kept
  } = report;
  return { ...kept, outcome, ...(detail === undefined ? {} : { detail }) };
};

const notWritten = (
  report: Omit<ReplayRowReport, "outcome">,
  unwritten: ReplayUnwritten,
): ReplayRowReport => ({
  ...withoutCitationVerdict(report, REPLAY_ROW_OUTCOME.NOT_WRITTEN),
  unwritten,
});

/**
 * The one place a replay write's row reads as written, from the write's
 * own disposition:
 * - the row written: a write that changed only the row's references still
 *   changed it, and one that derived its citations or reviews again, with
 *   its fields equal, is no `unchanged` row either;
 * - only its source observation moved: when the derivations the write left
 *   are still behind what a complete write derives, `held-until-complete`
 *   where the stored document cannot derive them and `retryable` where the
 *   row was written since the walk; otherwise `applied` when that write
 *   changed the row's metadata,
 *   as it reports, `rederived` when it derived them again from the stored
 *   document, and `unchanged` when neither;
 * - nothing kept (the row taken down, or settled by another writer, since
 *   the walk read it): `not-written`;
 * - retryable: `retryable`.
 */
const rowAfterWrite = ({
  row,
  claim,
  disposition,
}: {
  row: Omit<ReplayRowReport, "outcome">;
  claim: ReplayWriteClaim;
  disposition: StoredProcessResult;
}): ReplayRowReport => {
  switch (disposition.status) {
    case PROCESS_DECISION_STATUS.COMPLETE:
      if (disposition.inserted) {
        let outcome: ReplayRowOutcome = REPLAY_ROW_OUTCOME.UNCHANGED;
        if (claim.changed || citationsRewritten(claim.citations.citations)) {
          outcome = REPLAY_ROW_OUTCOME.APPLIED;
        } else if (claim.rederives) {
          outcome = REPLAY_ROW_OUTCOME.REDERIVED;
        }
        return { ...row, outcome, ...claim.citations };
      }
      switch (disposition.kept) {
        case PROCESS_DECISION_KEPT.OBSERVATION:
          // Whether derivations stay behind is read from the versions the
          // write itself left, so a complete write that brought them current
          // since the walk, or this write's own stored re-derivation, leaves
          // none. Held only where the stored document cannot derive them;
          // otherwise the row was written since the walk read it, and a
          // later pass reads it again.
          if (derivationsBehind(disposition.derived, claim.completeDerives)) {
            return claim.refusal === null
              ? withoutCitationVerdict(
                  row,
                  REPLAY_ROW_OUTCOME.RETRYABLE,
                  ROW_MOVED_BEFORE_REDERIVE,
                )
              : withoutCitationVerdict(
                  row,
                  REPLAY_ROW_OUTCOME.HELD_UNTIL_COMPLETE,
                  claim.refusal,
                );
          }
          // A stored re-derivation rewrote the citations: the row carries
          // their verdict, as any write that rewrites them does.
          if (disposition.rederived) {
            return {
              ...row,
              outcome: disposition.changed
                ? REPLAY_ROW_OUTCOME.APPLIED
                : REPLAY_ROW_OUTCOME.REDERIVED,
              ...claim.citations,
              keptObservation: true,
            };
          }
          // Otherwise read only from the write: the walk's comparison can
          // be overtaken before it (a mirror settled, metadata recorded).
          return {
            ...withoutCitationVerdict(
              row,
              disposition.changed
                ? REPLAY_ROW_OUTCOME.APPLIED
                : REPLAY_ROW_OUTCOME.UNCHANGED,
            ),
            keptObservation: true,
          };
        case PROCESS_DECISION_KEPT.TAKEN_DOWN:
          return notWritten(row, REPLAY_UNWRITTEN.TAKEN_DOWN);
        case PROCESS_DECISION_KEPT.NOTHING:
          return notWritten(row, REPLAY_UNWRITTEN.STANDING);
        default:
          disposition satisfies never;
          return panic("Unhandled kept decision write");
      }
    case PROCESS_DECISION_STATUS.RETRYABLE:
      return withoutCitationVerdict(
        row,
        REPLAY_ROW_OUTCOME.RETRYABLE,
        disposition.reason,
      );
    case PROCESS_DECISION_STATUS.IDENTITY_CONFLICT: {
      let detail = `source document id ${disposition.sourceDocumentId} is already held by another decision`;
      if (disposition.retired === true) {
        detail = `decision ${row.id} is retired into an alias`;
      } else if (disposition.attached === true) {
        detail = `decision ${row.id} has an attached record and the input names another ruling`;
      } else if (disposition.ownerDecisionId !== undefined) {
        detail = `source document id ${disposition.sourceDocumentId} is already held by ${disposition.ownerDecisionId}`;
      }
      return {
        ...withoutCitationVerdict(row, REPLAY_ROW_OUTCOME.REJECTED, detail),
        rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      };
    }
    default:
      disposition satisfies never;
      return panic("Unhandled replay write disposition");
  }
};

/**
 * A written row once the page pack settled its payloads: written still, or
 * taken down meanwhile (nothing of the write is kept), or retryable.
 */
const rowAfterSettlement = (
  report: ReplayRowReport,
  settled: ProcessResult,
): ReplayRowReport => {
  switch (settled.status) {
    case PROCESS_DECISION_STATUS.COMPLETE:
      if (settled.inserted) {
        return report;
      }
      // Only a row taken down, or gone, leaves a written row's payloads
      // unsettled and complete.
      if (settled.kept !== PROCESS_DECISION_KEPT.TAKEN_DOWN) {
        return panic("A settled replay write kept less than its row");
      }
      return notWritten(report, REPLAY_UNWRITTEN.TAKEN_DOWN);
    case PROCESS_DECISION_STATUS.RETRYABLE:
      return withoutCitationVerdict(
        report,
        REPLAY_ROW_OUTCOME.RETRYABLE,
        settled.reason,
      );
    default:
      settled satisfies never;
      return panic("Unhandled replay settlement");
  }
};

/**
 * The row's write. One that throws is as much the write's failure as one
 * that returns, and either is a {@link ReplayWriteError}.
 */
const writeReplayRow = async (options: WriteReplayCandidateOptions) =>
  (
    await Result.tryPromise({
      try: async () => await writeReplayCandidate(options),
      catch: (cause) => cause,
    })
  )
    .andThen((result) => result)
    .mapError(
      (cause) =>
        new ReplayWriteError({ message: "Stored replay write failed", cause }),
    );

/** A dry run's `would-apply` row: what its write would change. */
const previewWouldApplyRow = async (
  options: Parameters<typeof previewReplayFields>[0],
): Promise<Pick<ReplayRowReport, "fieldPreview" | "citations">> => ({
  fieldPreview: await previewReplayFields(options),
  citations: await compareReplayCitations({
    decisionId: options.row.id,
    planned: options.reading.citations,
    scopedDb: options.scopedDb,
  }),
});

/**
 * A dry run's row its write would derive again from the stored document:
 * the fields it changes where it changes any, as a `would-apply` row shows
 * them, and the citations the stored document's derivation would leave.
 */
const previewStoredRederivation = async ({
  changed,
  ...options
}: Parameters<typeof previewReplayFields>[0] & {
  changed: boolean;
}): Promise<Pick<ReplayRowReport, "fieldPreview" | "citations">> =>
  changed
    ? await previewWouldApplyRow(options)
    : {
        citations: await compareReplayCitations({
          decisionId: options.row.id,
          planned: options.reading.citations,
          scopedDb: options.scopedDb,
        }),
      };

/**
 * Whether a write reaches a row the reading found unchanged, and its report
 * when none does. An unchanged row is still written when its input proof is
 * stale, and that write rewrites its citations: a preview asks, without the
 * lock a write takes, and counts them. `write` when the write goes ahead,
 * or, in a preview, when it would change the row's references: that write
 * changes the row, so the row would apply. `rederives` says the write
 * derives the row's citations or reviews again, so it is no `unchanged` row.
 */
const unchangedRowReport = async ({
  derived,
  previews,
  resolveSourceContract,
  result,
  row,
  scopedDb,
  sourceId,
  writes,
}: Omit<ProvedReplayInputOptions, "result"> & {
  derived: Pick<ReplayRowReading, "citations" | "completeDerives" | "change">;
  previews: boolean;
  result: IngestionResult;
  /** Whether the run writes; a dry run only says what its write would do. */
  writes: boolean;
}): Promise<
  | {
      type: "report";
      report: Pick<
        ReplayRowReport,
        "outcome" | "citations" | "keptObservation"
      >;
    }
  | { type: "write"; rederives: boolean }
> => {
  const proof = await replayInputProof({
    row,
    sourceId,
    scopedDb,
    resolveSourceContract,
    result,
    derives: derived.completeDerives,
    locks: writes,
  });
  if (proof.type === "proved") {
    return {
      type: "report",
      report: { outcome: REPLAY_ROW_OUTCOME.UNCHANGED },
    };
  }
  if (writes) {
    return { type: "write", rederives: proof.derivationStale };
  }
  // A dry run that compares no citations still says the write would derive
  // them, or the reviews, again: its `unchanged` would hide that write.
  if (!previews) {
    return {
      type: "report",
      report: {
        outcome: proof.derivationStale
          ? REPLAY_ROW_OUTCOME.WOULD_REDERIVE
          : REPLAY_ROW_OUTCOME.UNCHANGED,
        ...keptOnDryRun(derived),
      },
    };
  }
  const citations = await compareReplayCitations({
    decisionId: row.id,
    planned: derived.citations,
    scopedDb,
  });
  if (citationsRewritten(citations)) {
    return { type: "write", rederives: proof.derivationStale };
  }
  return {
    type: "report",
    report: {
      outcome: proof.derivationStale
        ? REPLAY_ROW_OUTCOME.WOULD_REDERIVE
        : REPLAY_ROW_OUTCOME.UNCHANGED,
      citations,
      ...keptOnDryRun(derived),
    },
  };
};

/**
 * What the write would do to the row's citations, and whether the run holds
 * it. A write never drops a reference the row holds unless the run accepted
 * the loss: the row is held instead, unwritten at its parser version.
 */
const readCitationVerdict = async ({
  citationLossPolicy,
  planned,
  row,
  scopedDb,
}: {
  citationLossPolicy: ReplayCitationLossPolicy;
  planned: ReplayPlannedCitations;
  row: ReplayDecisionRow;
  scopedDb: ScopedDb;
}): Promise<
  | {
      type: "held";
      report: Pick<
        ReplayRowReport,
        "outcome" | "failure" | "detail" | "citations"
      >;
    }
  | {
      type: "write";
      report: Pick<ReplayRowReport, "citations" | "citationLossAccepted">;
    }
> => {
  const citations = await compareReplayCitations({
    decisionId: row.id,
    planned,
    scopedDb,
  });
  if (citations.type !== "compared" || citations.lost === 0) {
    return { type: "write", report: { citations } };
  }
  if (citationLossPolicy === REPLAY_CITATION_LOSS_POLICY.ACCEPT) {
    return {
      type: "write",
      report: { citations, citationLossAccepted: true },
    };
  }
  return {
    type: "held",
    report: {
      outcome: REPLAY_ROW_OUTCOME.HELD_LOST_CITATIONS,
      failure: replayFailure("lost-citations"),
      detail: `the write would drop ${citations.lost} of the ${citations.before} references the row cites`,
      citations,
    },
  };
};

type ReplayWriteCandidate = {
  replayCaseNumber: string | undefined;
  outcome: typeof REPLAY_ROW_OUTCOME.WOULD_APPLY;
  result: IngestionResult;
  raw: Uint8Array;
  sourceRawContentType: string | null;
  sourceRawS3Key: string;
  decisionId: SafeId<"caseLawDecision">;
};

type WriteReplayCandidateOptions = {
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  candidate: ReplayWriteCandidate;
  sourceLease: CaseLawSourceIngestionLease;
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  resolveSourceContract: SourceContractResolver;
  corpus: CaseLawCorpusDependencies;
  corpusBatch: CorpusPackBatch;
  storedRederivation?: StoredRederivation;
};

const writeReplayCandidate = async ({
  signal,
  s3Policy,
  candidate,
  sourceLease,
  scopedDb,
  sourceId,
  resolveSourceContract,
  corpus,
  corpusBatch,
  storedRederivation,
}: WriteReplayCandidateOptions) => {
  // Ordered on the source's own counter, under its lease: the row guards
  // compare observation orders, so a replay numbering itself independently
  // could overwrite a crawl observation newer than the payload it replayed.
  await sourceLease.beforeDatabaseMark();
  const observationOrder = await allocateSourceObservationOrder({
    leaseToken: sourceLease.leaseToken,
    scopedDb,
    sourceId,
  });

  signal?.throwIfAborted();
  return await processStoredDecision(
    {
      ...(signal === undefined ? {} : { signal }),
      ...(s3Policy === undefined ? {} : { s3Policy }),
      // The payload travels with the result, always, whatever the adapter put
      // in it. The pipeline writes the row's raw-payload pointer from the
      // result it is handed, so a result that carried no payload would clear
      // the stored key and leave the row unreplayable — it would destroy the
      // one thing that makes this local. These are the bytes this run read,
      // and the pipeline keys the object on their own hash, so it recognises
      // the key the row already holds and skips the re-upload.
      sourceRawS3Key: candidate.sourceRawS3Key,
      decisionId: candidate.decisionId,
      replayCaseNumber: candidate.replayCaseNumber,
      input: {
        ...candidate.result,
        sourceRawBytes: candidate.raw,
        sourceRawContentType:
          candidate.sourceRawContentType ??
          candidate.result.sourceRawContentType,
      },
      sourceId,
      scopedDb,
      // The replay observed the stored payload now. The pipeline records this
      // as the observation's time, which is what orders it against a crawl.
      observedAt: new Date(),
      observationOrder,
      corpus,
      corpusBatch,
      ...(storedRederivation === undefined ? {} : { storedRederivation }),
    },
    resolveSourceContract,
  );
};

/**
 * Reads one row's stored objects, each checked against the digest its key
 * names before anything parses it. A mismatch is kept beside the failed read:
 * an adapter may answer a part it could not read with a result that omits it.
 */
const checkedPayloadReader = (read: ReplayPayloadResultReader) => {
  const unnamed = new Map<string, UnnamedPayloadKey>();
  const mismatches = new Map<string, string>();
  const readChecked: ReplayPayloadResultReader = async (key, owner) => {
    const result = await read(key, owner);
    if (result.isErr()) {
      // The corpus reader compares a pack member itself and hands out none.
      const { cause } = result.error;
      if (CorpusMemberDigestMismatchError.is(cause)) {
        mismatches.set(key, cause.message);
      }
      return result;
    }
    if (result.value === null) {
      return result;
    }
    const check = checkStoredPayloadDigest({ key, bytes: result.value });
    switch (check.type) {
      case "equal":
        return result;
      case "unnamed":
        unnamed.set(key, check.key);
        return result;
      case "different": {
        const message = `${key} holds bytes of SHA-256 ${check.digest}, not the ones its key names`;
        mismatches.set(key, message);
        return Result.err(
          new StoredRawReadError({
            message,
            key,
            cause: "payload-digest-mismatch",
            permanent: true,
          }),
        );
      }
      default:
        check satisfies never;
        return panic("Unhandled stored payload digest check");
    }
  };
  return {
    read: readChecked,
    /** Every object read that is not the one its key names, or null. */
    mismatch: () =>
      mismatches.size === 0 ? null : [...mismatches.values()].join("; "),
    unnamed: () => {
      const counts = emptyUnnamedPayloadCounts();
      for (const key of unnamed.values()) {
        counts[key] += 1;
      }
      return unnamed.size === 0 ? undefined : counts;
    },
  };
};

const mismatchedPayloadRow = (
  row: ReplayDecisionRow,
  detail: string,
): ReplayRowReport => ({
  id: row.id,
  caseNumber: row.caseNumber,
  language: row.language,
  replayedSourceRawS3Key: row.sourceRawS3Key,
  outcome: REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH,
  // Whole: it names each object to repair.
  detail,
});

type ReplayAdapterFailureListener = (
  origin: ReplayAdapterFailureOrigin,
) => void;

type ReplayOneRowOptions = {
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  corpus: CaseLawCorpusDependencies;
  corpusBatch: CorpusPackBatch;
  previewAdoptedIds?: Map<string, SafeId<"caseLawDecision">>;
  resolveSourceContract: SourceContractResolver;
  metadataUrlSchema?: unknown;
  capability: Extract<ReplayCapability, { type: "supported" }>;
  readStoredRaw: ReplayPayloadResultReader;
  expectedRawS3Key?: string;
  row: ReplayDecisionRow;
  rejectionPolicy: ReplayRejectionPolicy;
  citationLossPolicy: ReplayCitationLossPolicy;
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  sourceLease: CaseLawSourceIngestionLease | null;
  fieldPreview: boolean;
  withdraw: WithdrawDocument;
  onAdapterFailure?: ReplayAdapterFailureListener;
};

/**
 * The whole per-row sequence: read the stored payload, re-parse it, replay
 * the result.
 *
 * Rejects on any failure; {@link completeReplayRow} records one that is the
 * row's own as a `failed` row. A reader returning `null` is no failure: the
 * store confirmed it holds no such object, which is a durable fact about that
 * decision and is reported as one. So is an object whose bytes are not the
 * ones its key names: the row is left as it is.
 */
const replayOneRow = async ({
  resolveSourceContract,
  metadataUrlSchema,
  capability,
  payloads,
  expectedRawS3Key,
  row,
  rejectionPolicy,
  citationLossPolicy,
  scopedDb,
  sourceId,
  sourceLease,
  fieldPreview,
  withdraw,
  corpus,
  corpusBatch,
  previewAdoptedIds,
  signal,
  s3Policy,
}: Omit<ReplayOneRowOptions, "readStoredRaw"> & {
  payloads: ReturnType<typeof checkedPayloadReader>;
}): Promise<Result<ReplayRowReport, unknown>> => {
  signal?.throwIfAborted();
  if (
    expectedRawS3Key !== undefined &&
    row.sourceRawS3Key !== expectedRawS3Key
  ) {
    return Result.err(
      new ReplayStageError({
        message: "The replay input changed after reservation",
        failure: replayFailure("writer-retryable"),
      }),
    );
  }
  const owner = caseLawPayloadOwnerFromRow({
    decisionId: row.id,
    generation: row.updateToken,
    redactedAt: row.redactedAt,
    textWithdrawnAt: row.textWithdrawnAt,
  });
  const admittedRead = await Result.tryPromise({
    try: async () =>
      await readAdmittedCaseLawPayload(
        owner,
        async () => await payloads.read(row.sourceRawS3Key, owner),
      ),
    catch: (cause) => cause,
  });
  const damagedRaw = payloads.mismatch();
  if (damagedRaw !== null) {
    signal?.throwIfAborted();
    return Result.ok(mismatchedPayloadRow(row, damagedRaw));
  }
  const read = admittedRead.andThen((result) =>
    result.mapError(({ cause }) => cause),
  );
  if (read.isErr()) {
    const cause = read.error;
    const classified = classifyReplayFailure(cause);
    return Result.err(
      new ReplayStageError({
        message: "Stored replay payload could not be read",
        cause,
        failure:
          classified.code === "unexpected"
            ? replayFailure("stored-raw-read")
            : classified,
      }),
    );
  }
  signal?.throwIfAborted();
  const raw = read.value;
  if (raw === null) {
    return Result.ok({
      id: row.id,
      caseNumber: row.caseNumber,
      language: row.language,
      replayedSourceRawS3Key: row.sourceRawS3Key,
      outcome: REPLAY_ROW_OUTCOME.MISSING_PAYLOAD,
      detail: row.sourceRawS3Key,
    });
  }
  const parsed = await Result.tryPromise({
    try: async () =>
      await capability.reparse({
        ...storedInputFor(row, raw),
        readObject: bindAdmittedCaseLawEnvelopeObjects({
          owner,
          envelope: raw,
          read: async (key) => await payloads.read(key, owner),
        }),
      }),
    catch: (cause) =>
      replayAdapterError({
        stage: "reparse",
        message: "Stored replay adapter failed",
        cause,
      }),
  });
  // Whatever the adapter made of it: the result lacks a part that is stored.
  const damagedObject = payloads.mismatch();
  if (damagedObject !== null) {
    signal?.throwIfAborted();
    return Result.ok(mismatchedPayloadRow(row, damagedObject));
  }
  if (parsed.isErr()) {
    const { cause } = parsed.error;
    const refusal =
      cause instanceof PlainTextError ? textRuleRefusal(cause) : null;
    return refusal === null ? parsed : Result.ok(refusedTextRow(row, refusal));
  }
  signal?.throwIfAborted();
  return (
    await Result.tryPromise(
      async () =>
        await replayRow({
          ...(signal === undefined ? {} : { signal }),
          ...(s3Policy === undefined ? {} : { s3Policy }),
          row,
          raw,
          resolveSourceContract,
          metadataUrlSchema,
          reparsed: parsed.value,
          rejectionPolicy,
          citationLossPolicy,
          scopedDb,
          sourceId,
          sourceLease,
          fieldPreview,
          withdraw,
          corpus,
          corpusBatch,
          ...(previewAdoptedIds === undefined ? {} : { previewAdoptedIds }),
        }),
    )
  ).andThen((outcome) => outcome);
};

// Every row outcome completes under the source lease, including paths that
// report without writing and a row's own failure. A lost lease rejects
// before recording or advancing.
const completeReplayRow = async ({
  readStoredRaw,
  ...options
}: ReplayOneRowOptions): Promise<Result<ReplayRowReport, unknown>> => {
  const payloads = checkedPayloadReader(readStoredRaw);
  const replayed = await replayOneRow({ ...options, payloads });
  // A failure of the row's own is its recorded `failed` row, and the walk
  // goes on; a run that was told to stop, or a write that failed, records
  // nothing for it.
  const failed =
    replayed.isErr() &&
    options.signal?.aborted !== true &&
    !(replayed.error instanceof ReplayWriteError)
      ? rowOwnFailure(options.row, replayed.error)
      : null;
  const origin = replayed.isErr()
    ? replayAdapterFailureOrigin(replayed.error)
    : null;
  const report = failed === null ? replayed : Result.ok(failed);
  if (report.isErr()) {
    // The one outage the walk's own error does not name.
    if (origin !== null && isEngineLoadOrigin(origin)) {
      options.onAdapterFailure?.(origin);
    }
    return report;
  }
  // A refusal, or a row held for its references, writes nothing, so one
  // met after the run was told to stop is left to the next run, like the
  // row's failure.
  if (
    report.value.refusedTextRule !== undefined ||
    report.value.outcome === REPLAY_ROW_OUTCOME.HELD_LOST_CITATIONS
  ) {
    options.signal?.throwIfAborted();
  }
  await options.sourceLease?.beforeDatabaseMark();
  if (origin !== null) {
    options.onAdapterFailure?.(origin);
  }
  const unnamedPayloads = payloads.unnamed();
  return unnamedPayloads === undefined
    ? report
    : Result.ok({ ...report.value, unnamedPayloads });
};

type AttemptedReplayRow = { row: ReplayDecisionRow; report: ReplayRowReport };

type ReplayPageAttempt = {
  attempted: AttemptedReplayRow[];
  /** The row whose attempt failed without a fact about it, if any. */
  failed: { row: ReplayDecisionRow; error: unknown } | null;
};

/**
 * Fold the page pack's answer into a row that queued payloads. The row's
 * write reported complete when it queued them; whether they became durable
 * is only known once the pack flushed.
 */
const settleQueuedReplayRow = ({
  row,
  report,
  flushed,
}: {
  row: ReplayDecisionRow;
  report: ReplayRowReport;
  flushed: Result<CorpusPackBatchOutcomes, unknown>;
}): ReplayRowReport => {
  // A row its write already settled otherwise (retryable, or kept nothing)
  // claims no write for the pack to confirm.
  if (
    report.outcome === REPLAY_ROW_OUTCOME.RETRYABLE ||
    report.outcome === REPLAY_ROW_OUTCOME.NOT_WRITTEN
  ) {
    return report;
  }
  return rowAfterSettlement(
    report,
    processResultForCorpusOutcome(
      Result.isError(flushed)
        ? { type: "failed", error: flushed.error }
        : flushed.value.get(row.id),
      { decisionId: row.id, caseNumber: row.caseNumber, country: row.country },
    ),
  );
};

/**
 * One page, one pack: every row the page writes queues its payloads into a
 * single pack, the way an ingestion page does, so a page costs one object
 * write rather than one per row. Rows are recorded and the cursor moves only
 * after the pack settled them; a row whose payloads did not settle reports
 * retryable and holds the cursor, so a resume writes it again.
 */
const openReplayPagePack = ({
  scopedDb,
  corpus,
  s3Policy,
}: {
  scopedDb: ScopedDb;
  corpus: CaseLawCorpusDependencies;
  s3Policy: S3CredentialRefreshOptions | undefined;
}) => {
  const pack = openCorpusPackBatch({
    scopedDb,
    transfer: corpus.transfer,
    ...(s3Policy === undefined ? {} : { s3Policy }),
  });
  const queued = new Set<SafeId<"caseLawDecision">>();
  const corpusBatch: CorpusPackBatch = {
    enqueue: (entry) => {
      const enqueued = pack.enqueue(entry);
      if (Result.isOk(enqueued)) {
        queued.add(entry.decisionId);
      }
      return enqueued;
    },
    flush: pack.flush,
  };
  return {
    corpusBatch,
    /**
     * Send the pack, whatever stopped the page: the rows already written are
     * waiting for their payloads. Like an ingestion page, it is drained
     * independently of the caller's signal.
     */
    settle: async (
      attempted: readonly AttemptedReplayRow[],
    ): Promise<AttemptedReplayRow[]> => {
      const flushed = await corpusBatch.flush();
      return attempted.map(({ row, report }) => ({
        row,
        report: queued.has(row.id)
          ? settleQueuedReplayRow({ row, report, flushed })
          : report,
      }));
    },
  };
};

const failureDetail = (error: unknown): string => {
  let underlying = error;
  // Stage wrappers classify background work; operator diagnostics retain the
  // cause's message. Bound traversal so a malformed cause chain cannot loop.
  for (let depth = 0; depth < 6; depth++) {
    if (
      !(
        underlying instanceof ReplayStageError ||
        underlying instanceof ReplayWriteError
      ) ||
      underlying.cause === undefined
    ) {
      break;
    }
    underlying = underlying.cause;
  }
  return (
    underlying instanceof Error ? underlying.message : String(underlying)
  ).slice(0, FAILURE_DETAIL_LIMIT);
};

/** Pause between lease attempts while a replay waits for the source. */
export const REPLAY_LEASE_RETRY_PAUSE_MS = 5000;

type WithReplayLeaseOptions<T> = {
  /** One complete operation under the source's lease; `null` while it is held. */
  run: () => Promise<T | null>;
  /** Paused time the operation may be retried for; 0 attempts once. */
  waitBudgetMs: number;
  /** Called once, when the first attempt lost and the wait begins. */
  onWaitStart?: () => void;
  /** Test seam; a run sleeps. */
  sleep?: (ms: number) => Promise<void>;
};

/**
 * Wait for a lease owner to run one complete operation, without exporting
 * its lease, waiting out an ingestion that holds the source.
 *
 * An ingestion takes the lease per reconciliation unit and releases it in
 * between, so a single attempt made while the source is being crawled loses
 * far more often than it wins. Retrying on a fixed pause claims one of the
 * gaps instead; the budget bounds the wait so an unattended run still ends.
 *
 * The budget counts paused time alone: an attempt is one indexed update, and
 * counting attempts too would make the number of tries depend on database
 * latency.
 */
export const runWithReplayLease = async <T>({
  run,
  waitBudgetMs,
  onWaitStart,
  sleep = Bun.sleep,
}: WithReplayLeaseOptions<T>): Promise<
  | { type: "completed"; value: T; waitedMs: number }
  | { type: "unavailable"; waitedMs: number }
> => {
  const first = await run();
  if (first !== null) {
    return { type: "completed", value: first, waitedMs: 0 };
  }
  if (waitBudgetMs < REPLAY_LEASE_RETRY_PAUSE_MS) {
    return { type: "unavailable", waitedMs: 0 };
  }
  onWaitStart?.();
  let waitedMs = 0;
  while (waitedMs + REPLAY_LEASE_RETRY_PAUSE_MS <= waitBudgetMs) {
    await sleep(REPLAY_LEASE_RETRY_PAUSE_MS);
    waitedMs += REPLAY_LEASE_RETRY_PAUSE_MS;
    const value = await run();
    if (value !== null) {
      return { type: "completed", value, waitedMs };
    }
  }
  return { type: "unavailable", waitedMs };
};

/**
 * How many decisions one run may visit.
 *
 * A discriminator rather than a sentinel count: "as many as the scope holds"
 * is a different instruction from "at most n", and an unattended run that
 * means the first must not read as a very large second.
 */
export type ReplayVisitBound =
  { type: "all" } | { type: "at-most"; limit: number };

type ReplayPayloadResultReader = (
  key: string,
  owner: CaseLawPayloadOwner,
) => ReturnType<StoredRawResultReader>;

type ReplayRawReader =
  | { readStoredRaw: CaseLawPayloadRawReader; readStoredRawResult?: never }
  | { readStoredRaw?: never; readStoredRawResult: ReplayPayloadResultReader };

const replayPayloadResultReader =
  (readStoredRaw: CaseLawPayloadRawReader): ReplayPayloadResultReader =>
  async (key, owner) =>
    await storedRawResultReader(async () => await readStoredRaw(key, owner))(
      key,
    );

export type ReplayCaseLawSourceOptions = ReplayRawReader & {
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  adapter: SourceAdapter;
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  /** A reserved run refuses a newer input before reading or parsing it. */
  expectedRawS3Key?: string;
  /** Held for a writing run; null for a dry run, which writes nothing. */
  sourceLease: CaseLawSourceIngestionLease | null;
  /**
   * Whether a dry run's `would-apply` rows say what the write would change.
   * Stated by every caller; a run that writes never pays for it.
   */
  fieldPreview: boolean;
  bound: ReplayVisitBound;
  pageSize: number;
  after?: SafeId<"caseLawDecision"> | null;
  scope: CaseLawReplayScope;
  selection?: ReplaySelection;
  /** Awaited before advancing the in-memory cursor; receives every outcome. */
  onRow?: (options: {
    row: ReplayDecisionRow;
    report: ReplayRowReport;
  }) => void | Promise<void>;
  /**
   * Told where a row's `adapter-exception` arose, before that row's report,
   * and of a PDF engine that did not load, before the walk stops.
   * Kept out of the report, which receipts, results files and halt reasons
   * are written from.
   */
  onAdapterFailure?: ReplayAdapterFailureListener;
  /** Defaults to reporting; withdrawing is opted into per run. */
  rejectionPolicy?: ReplayRejectionPolicy;
  /**
   * Defaults to holding a row whose write would drop a stored reference;
   * accepting the loss is opted into per operator run.
   */
  citationLossPolicy?: ReplayCitationLossPolicy;
  /** Test seam; production withdraws through the canonical stores. */
  withdraw?: WithdrawDocument;
  /** Test seam; production writes each page's pack to the corpus store. */
  corpus?: CaseLawCorpusDependencies;
  /**
   * Receives every visited row's report, in walk order. The report's
   * problem listing is a sample; this sees every row. A failure stops the
   * run after that row: an applying run has already written it, so its
   * report goes into the halt reason instead of being lost to a resume that
   * would see the row as already done.
   */
  recordRow?: ((row: ReplayRowReport) => Promise<void>) | undefined;
};

export type ReplayRun =
  | { type: "unsupported"; adapterKey: string }
  | { type: "unknown-boundary"; after: SafeId<"caseLawDecision"> }
  | { type: "ran"; report: ReplayRunReport };

/**
 * A resume boundary must be a row of the exact scope being replayed.
 *
 * The keyset looks the boundary up by id alone, so an id belonging to
 * another source would position the walk by an unrelated timestamp and skip
 * whatever sorts before it, and an id that does not exist would make the
 * tuple comparison null and return nothing at all. Both read as "no work to
 * do", which is the one thing a resume must never say quietly.
 */
const boundaryBelongsToScope = async ({
  after,
  scopedDb,
  sourceId,
  scope,
}: {
  after: SafeId<"caseLawDecision">;
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  scope: CaseLawReplayScope;
}): Promise<boolean> => {
  const found = await scopedDb((tx) =>
    tx
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.id, after),
          eq(caseLawDecisions.sourceId, sourceId),
          replayScopePredicate(scope),
        ),
      )
      .limit(1),
  );
  return found.length > 0;
};

/** What a run counts over every row it visits, whatever it lists. */
type ReplayRowCounts = Pick<
  ReplayRunReport,
  | "writeOutcomes"
  | "outcomes"
  | "keptObservation"
  | "unnamedPayloads"
  | "rejections"
  | "unwritten"
  | "citations"
  | "lawLinks"
>;

const emptyRowCounts = (): ReplayRowCounts => ({
  writeOutcomes: emptyWriteOutcomeCounts(),
  outcomes: emptyOutcomeCounts(),
  keptObservation: 0,
  unnamedPayloads: emptyUnnamedPayloadCounts(),
  rejections: emptyRejectionCounts(),
  unwritten: emptyUnwrittenCounts(),
  citations: emptyCitationTotals(),
  lawLinks: emptyLawLinkTotals(),
});

/** Add one visited row to its run's counts. */
const countRow = (counts: ReplayRowCounts, row: ReplayRowReport): void => {
  counts.outcomes[row.outcome] += 1;
  counts.writeOutcomes[writeOutcomeOf(row.outcome)] += 1;
  if (row.keptObservation === true) {
    counts.keptObservation += 1;
  }
  if (row.unnamedPayloads !== undefined) {
    for (const key of Object.values(UNNAMED_PAYLOAD_KEY)) {
      counts.unnamedPayloads[key] += row.unnamedPayloads[key];
    }
  }
  if (row.rejection !== undefined) {
    counts.rejections[row.rejection] += 1;
  }
  if (row.unwritten !== undefined) {
    counts.unwritten[row.unwritten] += 1;
  }
  addCitationComparison(
    counts.citations,
    row.citations,
    row.citationLossAccepted === true,
  );
  addLawLinks(
    counts.lawLinks,
    row.fieldPreview?.type === "previewed"
      ? row.fieldPreview.lawLinks
      : undefined,
  );
};

/**
 * List a problem row while its outcome has listing room. False only for a
 * problem left unlisted, which the report counts instead.
 */
const listProblem = ({
  listedProblems,
  problems,
  report,
}: {
  listedProblems: ReturnType<typeof emptyOutcomeCounts>;
  problems: ReplayRowReport[];
  report: ReplayRowReport;
}): boolean => {
  if (REPLAY_OUTCOME_DISPOSITION[report.outcome] !== "problem") {
    return true;
  }
  if (
    report.outcome !== REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH &&
    listedProblems[report.outcome] >= REPLAY_LISTED_PROBLEMS_PER_OUTCOME
  ) {
    return false;
  }
  listedProblems[report.outcome] += 1;
  problems.push(report);
  return true;
};

type AttemptReplayPageOptions = Omit<
  Parameters<typeof attemptReplayRow>[0],
  "row"
> & {
  readonly page: readonly ReplayDecisionRow[];
};

const attemptReplayPage = async ({
  page,
  ...rowContext
}: AttemptReplayPageOptions): Promise<ReplayPageAttempt> => {
  const attempted: AttemptedReplayRow[] = [];
  for (const row of page) {
    const attempt = await attemptReplayRow({ ...rowContext, row });
    if (Result.isError(attempt)) {
      return { attempted, failed: { row, error: attempt.error } };
    }
    attempted.push({ row, report: attempt.value });
    if (attempt.value.outcome === REPLAY_ROW_OUTCOME.RETRYABLE) {
      return { attempted, failed: null };
    }
  }
  return { attempted, failed: null };
};

const createCzNsSbirkaMainReadingTracker = <
  TCapability extends {
    reparse: NonNullable<SourceAdapter["reparseStoredRaw"]>;
  },
>(
  adapterKey: AdapterKey,
  capability: TCapability,
  sourceLease: CaseLawSourceIngestionLease | null,
) => {
  if (adapterKey !== ADAPTER_KEYS.CZ_NS_SBIRKA) {
    return { capability, report: (_visited: number) => undefined };
  }
  const counts = { section: 0, complete: 0 };
  return {
    capability: {
      ...capability,
      reparse: async (input: StoredRawReparseInput) => {
        const reparsed = await capability.reparse(input);
        if (reparsed.type === "parsed") {
          const extent = readStoredCzNsCollectionEntry(reparsed.result.metadata)
            ?.reportEdition?.extent;
          if (extent === "section") {
            counts.section += 1;
          } else if (extent === "complete") {
            counts.complete += 1;
          }
        }
        return reparsed;
      },
    },
    report: (visited: number) => {
      getIngestionDiagnosticsSink().info(
        CZ_NS_SBIRKA_MAIN_READING_RUN_COUNT_EVENT,
        {
          source: adapterKey,
          runKind: sourceLease === null ? "replay-dry-run" : "replay-apply",
          count: counts.section + counts.complete,
          sectionCount: counts.section,
          completeCount: counts.complete,
          visited,
        },
      );
    },
  };
};

/**
 * Walk a source's replayable decisions, oldest first, one at a time.
 *
 * An adapter that cannot re-parse a stored payload returns `unsupported`
 * before anything is read, and a resume boundary that is not a row of this
 * source returns `unknown-boundary`: the walk is not entered, so neither can
 * be mistaken for a run that found nothing to do.
 *
 * Sequential by construction: each row's write must be ordered against the
 * source's observation counter, and a bounded operator run has no reason to
 * hold several corpus writes open at once.
 *
 * The run stops on the first retryable outcome and reports the last row it
 * finished. Skipping past a row the pipeline said to retry would leave the
 * walk with no way back to it, since the traversal only moves forward.
 */
export const replayCaseLawSource = async ({
  adapter,
  scopedDb,
  sourceId,
  readStoredRaw,
  readStoredRawResult,
  expectedRawS3Key,
  sourceLease,
  fieldPreview,
  bound,
  pageSize,
  after = null,
  scope,
  selection = OPERATOR_REPLAY_SELECTION,
  onRow,
  onAdapterFailure,
  rejectionPolicy = REPLAY_REJECTION_POLICY.REPORT,
  citationLossPolicy = REPLAY_CITATION_LOSS_POLICY.HOLD,
  withdraw = withdrawCaseLawDecisionDocument,
  corpus = caseLawCorpusDependencies(),
  recordRow,
  signal,
  s3Policy,
}: ReplayCaseLawSourceOptions): Promise<ReplayRun> => {
  signal?.throwIfAborted();
  const readRaw = readStoredRaw
    ? replayPayloadResultReader(readStoredRaw)
    : readStoredRawResult;
  const capability = replayCapability(adapter);
  if (capability.type === "unsupported") {
    return capability;
  }

  if (
    after !== null &&
    !(await boundaryBelongsToScope({
      after,
      scopedDb,
      sourceId,
      scope,
    }))
  ) {
    return { type: "unknown-boundary", after };
  }

  const resolveSourceContract = createSourceContractResolver(scopedDb);
  const counts = emptyRowCounts();
  const problems: ReplayRowReport[] = [];
  const listedProblems = emptyOutcomeCounts();
  let omittedProblems = 0;
  let cursor = after;
  let resumeAfter: SafeId<"caseLawDecision"> | null = null;
  let visited = 0;
  let haltReason: string | null = null;
  let failure: ReplayFailure | undefined;
  let rowFailure: ReplayFailure | undefined;
  const visitedIds = new Set<string>();

  const mainReadingTracker = createCzNsSbirkaMainReadingTracker(
    adapter.key,
    capability,
    sourceLease,
  );

  const ran = async (): Promise<ReplayRun> => {
    mainReadingTracker.report(visited);
    return {
      type: "ran",
      report: {
        visited,
        ...counts,
        problems,
        omittedProblems,
        resumeAfter,
        haltReason,
        ...(failure === undefined ? {} : { failure }),
        ...(rowFailure === undefined ? {} : { rowFailure }),
        ...(await unvisitedNamedPart({
          scopedDb,
          sourceId,
          scope,
          visitedIds,
        })),
      },
    };
  };

  const previewAdoptedIds = new Map<string, SafeId<"caseLawDecision">>();
  const rowContext = {
    ...(signal === undefined ? {} : { signal }),
    ...(s3Policy === undefined ? {} : { s3Policy }),
    resolveSourceContract,
    metadataUrlSchema: metadataUrlSchemaForAdapter(adapter.key),
    capability: mainReadingTracker.capability,
    readStoredRaw: readRaw,
    ...(expectedRawS3Key === undefined ? {} : { expectedRawS3Key }),
    rejectionPolicy,
    citationLossPolicy,
    scopedDb,
    sourceId,
    sourceLease,
    fieldPreview,
    withdraw,
    corpus,
    previewAdoptedIds,
    ...(onAdapterFailure === undefined ? {} : { onAdapterFailure }),
  };

  const replayPage = async (
    page: readonly ReplayDecisionRow[],
  ): Promise<{ type: "complete" } | { type: "halted" }> => {
    const pack = openReplayPagePack({ scopedDb, corpus, s3Policy });
    const attempt = await attemptReplayPage({
      ...rowContext,
      page,
      corpusBatch: pack.corpusBatch,
    });
    const recorded = await recordRows(await pack.settle(attempt.attempted));
    if (recorded.type === "halted") {
      return recorded;
    }
    // A failure that says nothing about the row (a payload read that did
    // not confirm absence, a database error) is not a fact to record
    // against it. The run stops with the cursor still behind the row, so
    // resuming re-attempts it instead of stepping over it forever.
    if (attempt.failed === null) {
      return { type: "complete" };
    }
    const { row, error } = attempt.failed;
    failure = classifyReplayFailure(error);
    haltReason = `${row.caseNumber} (${row.language}) could not be replayed: ${failureDetail(error)}`;
    return { type: "halted" };
  };

  const recordRows = async (
    rows: readonly AttemptedReplayRow[],
    index = 0,
  ): Promise<{ type: "complete" } | { type: "halted" }> => {
    const attempted = rows.at(index);
    if (attempted === undefined) {
      return { type: "complete" };
    }
    const { row } = attempted;
    // A dry run states, on every row, what its outcome does not cover.
    const rowReport =
      sourceLease === null
        ? { ...attempted.report, notCompared: REPLAY_NOT_COMPARED }
        : attempted.report;
    await onRow?.({ row, report: rowReport });

    visited += 1;
    rowFailure ??= rowReport.failure;
    countRow(counts, rowReport);
    if (!listProblem({ listedProblems, problems, report: rowReport })) {
      omittedProblems += 1;
    }
    cursor = row.id;

    const recorded =
      recordRow === undefined
        ? Result.ok()
        : await Result.tryPromise({
            try: async () => {
              await recordRow(rowReport);
            },
            catch: (cause) => cause,
          });

    if (rowReport.outcome === REPLAY_ROW_OUTCOME.RETRYABLE) {
      failure = replayFailure("writer-retryable");
      haltReason = `retryable outcome on ${row.caseNumber} (${row.language}): ${rowReport.detail ?? ""}`;
      return { type: "halted" };
    }
    resumeAfter = row.id;
    // Only a named run lists what it did not visit; a whole source holds
    // no set of its rows. A row counts once the walk moves past it, so a
    // retryable halt leaves its row to the resume.
    if (scope.type === "decisions") {
      visitedIds.add(row.id);
    }
    if (Result.isError(recorded)) {
      failure = replayFailure("receipt-write");
      haltReason = `result of ${row.caseNumber} (${row.language}) could not be recorded (${failureDetail(recorded.error)}): ${JSON.stringify(rowReport)}`;
      return { type: "halted" };
    }
    return await recordRows(rows, index + 1);
  };

  // Read before the first page: the walk visits the rows the scope held when
  // it was asked to, not the ones an ingestion adds while it runs.
  const until = await selectScopeEnd({ scopedDb, sourceId, scope, selection });
  if (until === null) {
    return await ran();
  }

  const walk = async (): Promise<void> => {
    const remaining =
      bound.type === "all"
        ? pageSize
        : Math.min(pageSize, bound.limit - visited);
    if (remaining <= 0) {
      return;
    }
    const page = await selectReplayPage({
      scopedDb,
      sourceId,
      scope,
      after: cursor,
      until,
      limit: remaining,
      selection,
    });
    if (page.length === 0) {
      return;
    }
    if ((await replayPage(page)).type === "complete") {
      await walk();
    }
  };

  await walk();

  return await ran();
};
