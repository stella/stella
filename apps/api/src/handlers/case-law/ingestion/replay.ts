import { panic, Result } from "better-result";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  isNotNull,
  isNull,
  lt,
  lte,
  not,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";

import type { AdapterKey } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  STORED_RAW_REPARSE_REJECTION,
  storedRawResultReader,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type {
  IngestionResult,
  SourceAdapter,
  StoredRawReader,
  StoredRawReparseInput,
  StoredRawReparseOutcome,
  StoredRawReparseRejection,
} from "@stll/case-law-ingestion-core/ingestion-types";
import {
  PARSER_REPARSE_FEATURES,
  PARSER_VERSION_SCOPES,
  storedFeaturesForParserReparseScope,
} from "@stll/case-law-ingestion-core/parser-reparse-scopes";
import type { ParserReparseScope } from "@stll/case-law-ingestion-core/parser-reparse-scopes";
import type { DecisionPrimaryReferenceType } from "@stll/legal-ast/decision-identifier";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawDecisions,
  caseLawReplayBatches,
  caseLawReplayBlocked,
  PARSED_INPUT_STATE,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { metadataUrlSchemaForAdapter } from "@/api/handlers/case-law/ingestion/metadata-url-schemas";
import { caseLawCanonicalPayload } from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
import { processStoredDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { CASE_LAW_CORPUS_DEPENDENCIES } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import {
  PROCESS_DECISION_STATUS,
  processResultForCorpusOutcome,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import {
  createSourceContractResolver,
  type SourceContractResolver,
} from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { allocateSourceObservationOrder } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import { shouldSkipRefresh } from "@/api/handlers/case-law/ingestion/refresh-policy";
import {
  REPLAY_ROW_OUTCOME,
  type ReplayRowOutcome,
} from "@/api/handlers/case-law/ingestion/replay-failure";
import { composeWithStoredSupplements } from "@/api/handlers/case-law/ingestion/supplement-composition";
import { withdrawCaseLawDecisionDocument } from "@/api/handlers/case-law/withdraw-document";
import type { WithdrawCaseLawDecisionDocumentOutcome } from "@/api/handlers/case-law/withdraw-document";
import type { SafeId } from "@/api/lib/branded-types";
import {
  corpusCarriesDocument,
  namesEmptyCorpusPayload,
  rowHoldsDocumentFor,
} from "@/api/lib/case-law/stored-payload";
import { lockCaseLawDecisionRows } from "@/api/lib/db/aggregate-lock";
import type { TimestampCasToken } from "@/api/lib/db/timestamp-cas";
import {
  timestampCasToken,
  timestampMatchesCasToken,
} from "@/api/lib/db/timestamp-cas";
import type { DatabaseError } from "@/api/lib/errors/tagged-errors";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { payloadCarriesDocument } from "@/api/lib/legal-search/corpus-content-hash";
import { openCorpusPackBatch } from "@/api/lib/legal-search/corpus-pack-batch";
import type {
  CorpusPackBatch,
  CorpusPackBatchOutcomes,
} from "@/api/lib/legal-search/corpus-pack-batch";
import {
  corpusContentHash,
  readCorpusText,
} from "@/api/lib/legal-search/corpus-storage";
import type { CorpusPayload } from "@/api/lib/legal-search/corpus-storage";
import { corpusTombstoneReaderForTx } from "@/api/lib/legal-search/corpus-tombstones";
import { decisionReplayIdentity } from "@/api/lib/legal-search/decision-language-identity";
import { parsePrimaryReferenceType } from "@/api/lib/legal-search/decision-primary-reference";
import {
  sanitizeResult,
  storedCaseNumberOf,
} from "@/api/lib/legal-search/ingestion-normalization";
import type { S3CredentialRefreshOptions } from "@/api/lib/s3/credential-guard";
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
 * kept, so a parser fix can still replay it into a document later.
 */

import {
  classifyReplayFailure,
  REPLAY_PREVIEW_FAILURE,
  type ReplayFailure,
  replayFailure,
  ReplayStageError,
} from "./replay-failure";

export { REPLAY_ROW_OUTCOME };
export type { ReplayRowOutcome };

/**
 * Columns a replay reads: everything the adapter needs to rebuild its
 * result, plus what decides whether replaying it would change the row.
 */
export type ReplayDecisionRow = {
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
};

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
      mode: "enrolled" | "dry-run";
    };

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
 * replay from, and not redacted.
 *
 * A redacted row is excluded because its payload was erased deliberately and
 * a replay must not put text back on it. A row without a stored key is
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
    isNotNull(caseLawDecisions.sourceRawS3Key),
    isNull(caseLawDecisions.redactedAt),
  );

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
export const parsedReplayInputPredicate = (targetParserVersion: number) =>
  sql<boolean>`coalesce((
    ${caseLawDecisions.parserVersion} >= ${targetParserVersion}
    AND ${parsedInputStateOf()} = ${PARSED_INPUT_STATE.PARSED}
  ), false)`;

/**
 * The rows the background replay has not read at the current parser, as
 * disjoint arms. Each arm is an equality or range on a prefix of the
 * replay-pending index (source, parser version, parsed-input state, id), so the
 * lag probe reads each from the index alone, whatever the planner estimates.
 */
export const BACKGROUND_REPLAY_ARMS = [
  "unversioned",
  "older-parser",
  "unparsed",
  "underived",
] as const;

export type BackgroundReplayArm = (typeof BACKGROUND_REPLAY_ARMS)[number];

export const backgroundReplayArmPredicate = (
  arm: BackgroundReplayArm,
  currentParserVersion: number,
): SQL | undefined => {
  switch (arm) {
    case "unversioned":
      return isNull(caseLawDecisions.parserVersion);
    case "older-parser":
      return lt(caseLawDecisions.parserVersion, currentParserVersion);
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

/** Old writers may restore an earlier parser, but replay never downgrades one. */
export const replayReadmissionInputPredicate = (targetParserVersion: number) =>
  sql<boolean>`coalesce((${and(
    isNotNull(caseLawDecisions.sourceRawS3Key),
    isNull(caseLawDecisions.redactedAt),
    eq(
      caseLawDecisions.corpusMirrorStatus,
      CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
    ),
    or(
      isNull(caseLawDecisions.parserVersion),
      lte(caseLawDecisions.parserVersion, targetParserVersion),
    ),
    not(parsedReplayInputPredicate(targetParserVersion)),
  )}), false)`;

const REPLAY_READMISSION_DISPOSITIONS = [
  {
    status: "completed",
    outcomes: [REPLAY_ROW_OUTCOME.APPLIED, REPLAY_ROW_OUTCOME.UNCHANGED],
    result: "success",
  },
  { status: "superseded", outcomes: [null], result: "unconsumed" },
] as const;

type ReplayReadmissionRow = Pick<
  typeof caseLawReplayBatches.$inferSelect,
  "status" | "outcome" | "applied" | "blocked"
>;

export const canReadmitReplayBatch = (row: ReplayReadmissionRow) =>
  REPLAY_READMISSION_DISPOSITIONS.some(
    (rule) =>
      row.status === rule.status &&
      rule.outcomes.some((outcome) => row.outcome === outcome) &&
      (rule.result !== "unconsumed" ||
        (row.applied === 0 && row.blocked === 0)),
  );

/** The selector and locked owner consume the same readmission dispositions. */
export const replayBatchReadmissionPredicate = () =>
  sql<boolean>`coalesce((${or(
    ...REPLAY_READMISSION_DISPOSITIONS.map((rule) =>
      and(
        eq(caseLawReplayBatches.status, rule.status),
        or(
          ...rule.outcomes.map((outcome) =>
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
      ),
    ),
  )}), false)`;

type BackgroundReplaySelection = Extract<
  ReplaySelection,
  { type: "background" }
>;

/** What excludes a pending row from the background replay, whatever its arm. */
const backgroundReplayExclusions = (
  selection: BackgroundReplaySelection,
  tx: Pick<Transaction, "select">,
): SQL | undefined =>
  and(
    parserScopePredicate(selection.adapterKey),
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
          not(replayBatchReadmissionPredicate()),
        ),
      )
      .limit(1)})`,
    sql<boolean>`NOT EXISTS (${tx
      .select({ present: sql<boolean>`true` })
      .from(caseLawReplayBlocked)
      .where(
        and(
          eq(caseLawReplayBlocked.sourceId, caseLawDecisions.sourceId),
          eq(caseLawReplayBlocked.decisionId, caseLawDecisions.id),
          // Unknown legacy receipts cannot identify a consumed object.
          eq(
            caseLawReplayBlocked.sourceRawS3Key,
            caseLawDecisions.sourceRawS3Key,
          ),
          eq(
            caseLawReplayBlocked.parserVersionTo,
            selection.currentParserVersion,
          ),
          or(
            eq(caseLawReplayBlocked.outcome, "rejected"),
            parsedReplayInputPredicate(selection.currentParserVersion),
          ),
        ),
      )
      .limit(1)})`,
  );

export const replaySelectionPredicate = (
  selection: ReplaySelection,
  tx: Pick<Transaction, "select">,
): SQL | undefined => {
  switch (selection.type) {
    case "operator":
      return undefined;
    case "background":
      return and(
        or(
          ...BACKGROUND_REPLAY_ARMS.map((arm) =>
            backgroundReplayArmPredicate(arm, selection.currentParserVersion),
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
  return or(
    ...selectors.map((feature) => {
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
    .orderBy(
      ...(selection.type === "background"
        ? [desc(caseLawDecisions.id)]
        : [desc(caseLawDecisions.createdAt), desc(caseLawDecisions.id)]),
    )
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
    return sql`(${caseLawDecisions.createdAt}, ${caseLawDecisions.id}) > (select b.created_at, b.id from case_law_decisions b where b.id = ${after})`;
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
    .orderBy(
      ...(selection.type === "background"
        ? [asc(caseLawDecisions.id)]
        : [asc(caseLawDecisions.createdAt), asc(caseLawDecisions.id)]),
    )
    .limit(limit);
};

/** One page of the run's rows, oldest first, up to its frozen end. */
export const selectReplayPage = async ({
  scopedDb,
  ...options
}: SelectReplayPageOptions): Promise<ReplayDecisionRow[]> => {
  const rows = await scopedDb((tx) => buildReplayPageQuery(tx, options));
  return rows.filter(
    (row): row is ReplayDecisionRow => row.sourceRawS3Key !== null,
  );
};

/**
 * Existence only: no aggregate, full-row projection, or corpus walk. One
 * read per arm, each ordered by the replay-pending index, so each is an index
 * read stopping at its first row: a plan that is stable by construction, not
 * one that depends on the planner's estimate of how many rows are behind.
 */
export const buildBackgroundReplayProbe = (
  tx: Transaction,
  {
    sourceId,
    adapterKey,
    currentParserVersion,
    mode,
  }: {
    sourceId: SafeId<"caseLawSource">;
    adapterKey?: AdapterKey;
    currentParserVersion: number;
    mode: "enrolled" | "dry-run";
  },
) => {
  const selection = {
    type: "background",
    ...(adapterKey === undefined ? {} : { adapterKey }),
    currentParserVersion,
    mode,
  } as const satisfies BackgroundReplaySelection;
  const [first, second, ...rest] = BACKGROUND_REPLAY_ARMS.map((arm) =>
    tx
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(
        and(
          replayableRows(sourceId, CASE_LAW_REPLAY_SCOPE.SOURCE),
          backgroundReplayArmPredicate(arm, currentParserVersion),
          backgroundReplayExclusions(selection, tx),
        ),
      )
      // Ordered by every index column, so an arm whose equalities fix the
      // first three still asks for the index's order: a sequential scan would
      // have to sort what it reads, whatever the planner estimates it finds.
      .orderBy(
        asc(caseLawDecisions.sourceId),
        asc(caseLawDecisions.parserVersion),
        asc(caseLawDecisions.parsedInputState),
        asc(caseLawDecisions.id),
      )
      .limit(1),
  );
  if (first === undefined || second === undefined) {
    return panic("The background replay probe reads at least two arms");
  }
  return unionAll(first, second, ...rest).limit(1);
};

export type ReplayabilitySplit = {
  /** Rows whose stored payload can be re-parsed locally. */
  storedLocally: number;
  /** Rows with no stored payload; only a re-fetch can re-parse them. */
  needsRefetch: number;
};

type CountReplayabilityOptions = {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  scope: CaseLawReplayScope;
};

/**
 * How much of a scope can be replayed without the publisher. Redacted rows
 * are in neither count: they are not re-parsed by any path.
 */
export const countReplayability = async ({
  scopedDb,
  sourceId,
  scope,
}: CountReplayabilityOptions): Promise<ReplayabilitySplit> => {
  const [counts] = await scopedDb(
    async (tx) =>
      // sql-perf-allow: bounded by one explicit operator replay preflight
      await tx
        .select({
          storedLocally: sql<number>`count(*) filter (where ${caseLawDecisions.sourceRawS3Key} is not null)::int`,
          needsRefetch: sql<number>`count(*) filter (where ${caseLawDecisions.sourceRawS3Key} is null)::int`,
        })
        .from(caseLawDecisions)
        .where(
          and(
            eq(caseLawDecisions.sourceId, sourceId),
            replayScopePredicate(scope),
            isNull(caseLawDecisions.redactedAt),
          ),
        ),
  );

  return {
    storedLocally: counts?.storedLocally ?? 0,
    needsRefetch: counts?.needsRefetch ?? 0,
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

export type ReplayRowReport = {
  id: SafeId<"caseLawDecision">;
  caseNumber: string;
  language: string;
  outcome: ReplayRowOutcome;
  /** Raw generation actually read, independent of later decision updates. */
  replayedSourceRawS3Key?: string;
  /** Present on `rejected`, `retryable` and `missing-payload`. */
  detail?: string | undefined;
  rejection?: StoredRawReparseRejection | undefined;
  /** Present on a dry run's `would-apply`: what the write would change. */
  fieldPreview?: ReplayFieldPreview | undefined;
};

/**
 * What a dry run's re-parse would change in the row, field by field.
 *
 * Content-free: flags and lengths only. A length counts UTF-16 code units
 * of the text as held and as re-parsed; a row without text has length 0.
 */
export type ReplayFieldPreview = {
  decisionDateChanged: boolean;
  documentUrlChanged: boolean;
  text:
    | {
        type: "compared";
        changed: boolean;
        /** The re-parsed text is shorter than the text the row holds. */
        shorter: boolean;
        storedLength: number;
        reparsedLength: number;
      }
    /** The held text could not be read back, so it was not compared. */
    | { type: "stored-unreadable"; reparsedLength: number }
    /** The re-parse carries no document, so the write keeps the held one. */
    | { type: "held-document-kept" };
};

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
  switch (report.outcome) {
    case REPLAY_ROW_OUTCOME.APPLIED:
    case REPLAY_ROW_OUTCOME.WOULD_APPLY:
      return { ...base, outcome: "changed" };
    case REPLAY_ROW_OUTCOME.UNCHANGED:
      return { ...base, outcome: "unchanged" };
    case REPLAY_ROW_OUTCOME.MISSING_PAYLOAD:
      return { ...base, outcome: "rejected", reason: "missing-payload" };
    case REPLAY_ROW_OUTCOME.REJECTED:
    case REPLAY_ROW_OUTCOME.WITHDRAWN:
    case REPLAY_ROW_OUTCOME.WOULD_WITHDRAW:
      if (report.rejection === undefined) {
        return panic("Rejected replay row has no classified reason");
      }
      return { ...base, outcome: "rejected", reason: report.rejection };
    case REPLAY_ROW_OUTCOME.RETRYABLE:
    case REPLAY_ROW_OUTCOME.WITHDRAW_INCOMPLETE:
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
  rejections: Record<StoredRawReparseRejection, number>;
  /**
   * Rows that produced no result, so advancing is auditable, at most
   * {@link REPLAY_LISTED_PROBLEMS_PER_OUTCOME} per outcome. The counts above
   * stay exact whatever the run's size.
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
  failure?: ReplayFailure;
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
    case REPLAY_ROW_OUTCOME.WITHDRAWN:
      return "rewritten";
    case REPLAY_ROW_OUTCOME.UNCHANGED:
      return "unchanged";
    case REPLAY_ROW_OUTCOME.WOULD_APPLY:
    case REPLAY_ROW_OUTCOME.WOULD_WITHDRAW:
    case REPLAY_ROW_OUTCOME.REJECTED:
    case REPLAY_ROW_OUTCOME.MISSING_PAYLOAD:
    case REPLAY_ROW_OUTCOME.RETRYABLE:
    case REPLAY_ROW_OUTCOME.WITHDRAW_INCOMPLETE:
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
  [REPLAY_ROW_OUTCOME.REJECTED]: 0,
  [REPLAY_ROW_OUTCOME.MISSING_PAYLOAD]: 0,
  [REPLAY_ROW_OUTCOME.RETRYABLE]: 0,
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
  [STORED_RAW_REPARSE_REJECTION.SUPPLEMENT]: 0,
});

/** A recovered reservation needs no source read to report a verified stamp. */
export const replaySingleRowReport = (
  row: ReplayRowReport,
): ReplayRunReport => ({
  visited: 1,
  writeOutcomes: {
    ...emptyWriteOutcomeCounts(),
    [writeOutcomeOf(row.outcome)]: 1,
  },
  outcomes: { ...emptyOutcomeCounts(), [row.outcome]: 1 },
  rejections: emptyRejectionCounts(),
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
  [REPLAY_ROW_OUTCOME.REJECTED]: "problem",
  [REPLAY_ROW_OUTCOME.MISSING_PAYLOAD]: "problem",
  [REPLAY_ROW_OUTCOME.RETRYABLE]: "problem",
  // A withdrawal is intended, and still a row that lost its text: it is
  // listed so the operator sees which decisions the run emptied.
  [REPLAY_ROW_OUTCOME.WITHDRAWN]: "problem",
  [REPLAY_ROW_OUTCOME.WITHDRAW_INCOMPLETE]: "problem",
  [REPLAY_ROW_OUTCOME.WOULD_WITHDRAW]: "problem",
} as const satisfies Record<ReplayRowOutcome, "ok" | "problem">;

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
  rejectionPolicy: ReplayRejectionPolicy;
  /** Test seam, threaded to the withdrawal's corpus-object delete. */
  withdraw: WithdrawDocument;
  corpus: CaseLawCorpusDependencies;
  /**
   * The page's pack. A written row's payloads join it, and its outcome is
   * settled when the page flushes it, not here.
   */
  corpusBatch: CorpusPackBatch;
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
      // Nothing was written: an object the delete did not confirm still
      // serves the payload, so the row keeps its document and a later run
      // retries the whole withdrawal. Reported rather than held, because
      // the walk only moves forward and one undeletable object must not
      // stop every row behind it from being visited.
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

/**
 * Whether the write would change a described column the row holds.
 *
 * Read as the write stores them: an unstated field leaves the column as it
 * is, and a stated date the sanitizer rejects clears it.
 */
const describedColumnsChanged = ({
  input,
  result,
  row,
}: {
  input: IngestionResult;
  result: IngestionResult;
  row: ReplayDecisionRow;
}): boolean => {
  const decisionDate =
    result.decisionDate === undefined && input.decisionDate !== undefined
      ? null
      : result.decisionDate;
  const described = [
    [row.court, result.court],
    [row.ecli, result.ecli],
    [row.decisionDate, decisionDate],
    [row.decisionType, result.decisionType],
    [row.sourceUrl, result.sourceUrl],
    [row.documentUrl, result.documentUrl],
  ] as const;
  return described.some(
    ([stored, incoming]) => incoming !== undefined && incoming !== stored,
  );
};

/**
 * Whether replaying this result would change what the row holds.
 *
 * The source-side refresh check and sanitized canonical payload are compared
 * independently. A parser-version difference alone does not change output;
 * an identical payload may still need a parsed-input provenance write.
 *
 * - the source-side refresh check the pipeline itself applies, which covers
 *   the publisher's hash and the ingestion metadata (keywords included);
 * - the canonical payload's content hash, which is what a restructure moves
 *   while the flattened text stays identical — the case a source-hash
 *   comparison alone would report as unchanged and never apply;
 */
const replayWouldChangeRow = async ({
  metadataUrlSchema,
  row,
  result: input,
  scopedDb,
}: {
  metadataUrlSchema?: unknown;
  row: ReplayDecisionRow;
  result: IngestionResult;
  scopedDb: ScopedDb;
}): Promise<Result<boolean, unknown>> => {
  const normalized = sanitizeResult(input, metadataUrlSchema);
  if (normalized.isErr()) {
    return normalized;
  }
  const result = normalized.value;
  const canonical = caseLawCanonicalPayload(result);
  if (canonical.isErr()) {
    return canonical;
  }
  const payload = canonical.value;
  if (row.corpusMirrorStatus === CASE_LAW_CORPUS_MIRROR_STATUS.PENDING) {
    return Result.ok(true);
  }
  // Derived from the payload like the text is, so a parser that reads the
  // reference or its kind differently changes the row. Read as the write
  // stores it, so a replay of an unchanged payload reaches a fixed point.
  if (
    row.caseNumber !== storedCaseNumberOf(result) ||
    row.caseNumberType !== parsePrimaryReferenceType(result.caseNumberType)
  ) {
    return Result.ok(true);
  }
  if (describedColumnsChanged({ input, result, row })) {
    return Result.ok(true);
  }
  const sourceChanged = !shouldSkipRefresh({
    existingMetadata: row.metadata,
    existingSourceHash: row.sourceHash,
    incomingMetadata: result.metadata,
    incomingRawHash: result.rawHash,
  });
  if (sourceChanged) {
    return Result.ok(true);
  }
  // The stored hash answers what reading the stored payload back would.
  if (row.contentHash !== null) {
    return Result.ok(
      parsedOutputRequiresWrite(row.contentHash, corpusContentHash(payload)),
    );
  }
  return Result.ok(
    !(await storedPayloadMatches({
      payload,
      row,
      scopedDb,
    })),
  );
};

/** What the row holds, read in one statement so its parts agree. */
type HeldPayload = {
  holdsDocument: boolean;
  /** `undefined` when the stored text could not be read back. */
  text: string | null | undefined;
};

/**
 * The text the row holds, read the way the write would find it: from object
 * storage when the content hash names a stored payload, from the row's own
 * column otherwise. A payload the hash names but whose text cannot be reached
 * is unread, never empty.
 */
const readHeldPayload = async ({
  corpus,
  row,
  scopedDb,
  signal,
  s3Policy,
}: {
  corpus: CaseLawCorpusDependencies;
  row: ReplayDecisionRow;
  scopedDb: ScopedDb;
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
}): Promise<HeldPayload> => {
  const stored = (
    await scopedDb((tx) =>
      tx
        .select({
          contentHash: caseLawDecisions.contentHash,
          fulltext: caseLawDecisions.fulltext,
          textS3Key: caseLawDecisions.textS3Key,
          holdsDocument: rowHoldsDocumentFor(caseLawDecisions),
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, row.id))
        .limit(1),
    )
  ).at(0);
  if (stored === undefined) {
    return { holdsDocument: false, text: undefined };
  }
  const { contentHash, fulltext, holdsDocument, textS3Key } = stored;
  if (contentHash === null || namesEmptyCorpusPayload(contentHash)) {
    return { holdsDocument, text: fulltext };
  }
  if (textS3Key === null) {
    return { holdsDocument, text: fulltext ?? undefined };
  }
  const read = await Result.tryPromise(
    async () =>
      await readCorpusText(textS3Key, {
        ...corpus.readBytes,
        ...(signal === undefined ? {} : { signal }),
        ...(s3Policy === undefined ? {} : { s3Policy }),
        readTombstones: async (locations) =>
          await scopedDb(
            async (tx) => await corpusTombstoneReaderForTx(tx)(locations),
          ),
      }),
  );
  signal?.throwIfAborted();
  return { holdsDocument, text: Result.isOk(read) ? read.value : undefined };
};

/**
 * What writing this re-parse would change, for a dry run's preview.
 *
 * The date and document are read as {@link describedColumnsChanged} reads
 * them: an unstated field leaves the column as it is. A re-parse that carries
 * no document over a row that holds one keeps the held document, as the
 * write does.
 */
const previewReplayFields = async ({
  corpus,
  metadataUrlSchema,
  result: input,
  row,
  scopedDb,
  signal,
  s3Policy,
}: {
  corpus: CaseLawCorpusDependencies;
  metadataUrlSchema?: unknown;
  result: IngestionResult;
  row: ReplayDecisionRow;
  scopedDb: ScopedDb;
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
}): Promise<Result<ReplayFieldPreview, unknown>> => {
  const normalized = sanitizeResult(input, metadataUrlSchema);
  if (normalized.isErr()) {
    return normalized;
  }
  const result = normalized.value;
  const canonical = caseLawCanonicalPayload(result);
  if (canonical.isErr()) {
    return canonical;
  }
  const reparsedText = canonical.value.text ?? "";
  const decisionDate =
    result.decisionDate === undefined && input.decisionDate !== undefined
      ? null
      : result.decisionDate;
  const held = await readHeldPayload({
    corpus,
    row,
    scopedDb,
    ...(signal === undefined ? {} : { signal }),
    ...(s3Policy === undefined ? {} : { s3Policy }),
  });
  return Result.ok({
    decisionDateChanged:
      decisionDate !== undefined && decisionDate !== row.decisionDate,
    documentUrlChanged:
      result.documentUrl !== undefined &&
      result.documentUrl !== row.documentUrl,
    text: textPreviewOf({
      held,
      incomingCarriesDocument: payloadCarriesDocument(canonical.value),
      reparsedText,
    }),
  });
};

const textPreviewOf = ({
  held,
  incomingCarriesDocument,
  reparsedText,
}: {
  held: HeldPayload;
  incomingCarriesDocument: boolean;
  reparsedText: string;
}): ReplayFieldPreview["text"] => {
  if (!incomingCarriesDocument && held.holdsDocument) {
    return { type: "held-document-kept" };
  }
  if (held.text === undefined) {
    return { type: "stored-unreadable", reparsedLength: reparsedText.length };
  }
  const heldText = held.text ?? "";
  return {
    type: "compared",
    changed: heldText !== reparsedText,
    shorter: reparsedText.length < heldText.length,
    storedLength: heldText.length,
    reparsedLength: reparsedText.length,
  };
};

type ProvedReplayInputOptions = Pick<
  ReplayRowOptions,
  "row" | "sourceId" | "scopedDb" | "resolveSourceContract"
> & { result: IngestionResult };

/** Parser changes invalidate the tuple; the final stamp binds its parser again. */
const alreadyProvedReplayInput = async ({
  row,
  sourceId,
  scopedDb,
  resolveSourceContract,
  result,
}: ProvedReplayInputOptions) => {
  const { sourceFingerprintVersion } = await resolveSourceContract(sourceId);
  const parserVersion = result.parserVersion ?? 0;
  return (
    (
      await scopedDb(async (tx) => {
        await lockCaseLawDecisionRows({ tx, decisionIds: [row.id] });
        return await tx
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          .where(
            and(
              eq(caseLawDecisions.id, row.id),
              eq(caseLawDecisions.sourceId, sourceId),
              eq(caseLawDecisions.sourceRawS3Key, row.sourceRawS3Key),
              timestampMatchesCasToken(
                caseLawDecisions.updatedAt,
                row.updateToken,
              ),
              eq(caseLawDecisions.parserVersion, parserVersion),
              eq(caseLawDecisions.sourceHash, result.rawHash),
              eq(caseLawDecisions.sourceHashVersion, sourceFingerprintVersion),
              parsedReplayInputPredicate(parserVersion),
              eq(
                caseLawDecisions.corpusMirrorStatus,
                CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
              ),
              isNull(caseLawDecisions.redactedAt),
            ),
          )
          .limit(1);
      })
    ).length > 0
  );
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
  scopedDb,
  sourceId,
  sourceLease,
  withdraw,
  corpus,
  corpusBatch,
  signal,
  s3Policy,
}: ReplayRowOptions): Promise<Result<ReplayRowReport, unknown>> => {
  signal?.throwIfAborted();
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

  // A legacy spelling the adapter vouched for stands in for the regenerated
  // docket, and only on a row the write locates by publisher document: one
  // keyed by its docket would be inserted again under the new spelling.
  const identityCaseNumber =
    reparsed.legacyCaseNumber !== undefined && reparsed.result.sourceDocumentId
      ? reparsed.legacyCaseNumber
      : reparsed.result.caseNumber;
  const regeneratedIdentity = decisionReplayIdentity(row.country, {
    caseNumber: identityCaseNumber,
    country: reparsed.result.country,
    language: reparsed.result.language,
    sourceDocumentId: reparsed.result.sourceDocumentId ?? null,
  });
  const selectedIdentity = decisionReplayIdentity(row.country, row);
  if (!Bun.deepEquals(regeneratedIdentity, selectedIdentity)) {
    return Result.ok({
      ...base,
      outcome: REPLAY_ROW_OUTCOME.REJECTED,
      rejection: STORED_RAW_REPARSE_REJECTION.IDENTITY_MISMATCH,
      detail: `selected ${JSON.stringify(selectedIdentity)}, regenerated ${JSON.stringify(regeneratedIdentity)}`,
    });
  }

  // The row holds the document its supplements were composed into, which
  // is what the write would store again.
  const composed = await composeWithStoredSupplements({
    metadataUrlSchema,
    scopedDb,
    sourceId,
    decisionId: row.id,
    observation: reparsed.result,
  });
  const planned = await replayWouldChangeRow({
    metadataUrlSchema,
    row,
    result: composed,
    scopedDb,
  });

  if (planned.isErr()) {
    return planned;
  }
  const changed = planned.value;

  if (
    !changed &&
    (sourceLease === null ||
      (await alreadyProvedReplayInput({
        row,
        sourceId,
        scopedDb,
        resolveSourceContract,
        result: reparsed.result,
      })))
  ) {
    return Result.ok({ ...base, outcome: REPLAY_ROW_OUTCOME.UNCHANGED });
  }
  const candidate = {
    outcome: REPLAY_ROW_OUTCOME.WOULD_APPLY,
    result: reparsed.result,
    raw,
    sourceRawContentType: row.sourceRawContentType,
    sourceRawS3Key: row.sourceRawS3Key,
    decisionId: row.id,
  } as const satisfies ReplayWriteCandidate;
  if (sourceLease === null) {
    const fieldPreview = await previewReplayFields({
      corpus,
      metadataUrlSchema,
      result: composed,
      row,
      scopedDb,
      ...(signal === undefined ? {} : { signal }),
      ...(s3Policy === undefined ? {} : { s3Policy }),
    });
    if (fieldPreview.isErr()) {
      return fieldPreview;
    }
    return Result.ok({
      ...base,
      outcome: candidate.outcome,
      fieldPreview: fieldPreview.value,
    });
  }
  const written = await writeReplayCandidate({
    ...(signal === undefined ? {} : { signal }),
    ...(s3Policy === undefined ? {} : { s3Policy }),
    candidate,
    sourceLease,
    scopedDb,
    sourceId,
    resolveSourceContract,
    corpus,
    corpusBatch,
  });
  if (written.isErr()) {
    return written;
  }
  const processed = written.value;
  if (processed.status === PROCESS_DECISION_STATUS.RETRYABLE) {
    return Result.ok({
      ...base,
      outcome: REPLAY_ROW_OUTCOME.RETRYABLE,
      detail: processed.reason,
    });
  }
  return Result.ok({
    ...base,
    outcome: changed
      ? REPLAY_ROW_OUTCOME.APPLIED
      : REPLAY_ROW_OUTCOME.UNCHANGED,
  });
};

type ReplayWriteCandidate = {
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
    },
    resolveSourceContract,
  );
};

type ReplayOneRowOptions = {
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  corpus: CaseLawCorpusDependencies;
  corpusBatch: CorpusPackBatch;
  resolveSourceContract: SourceContractResolver;
  metadataUrlSchema?: unknown;
  capability: Extract<ReplayCapability, { type: "supported" }>;
  readStoredRaw: StoredRawReader;
  expectedRawS3Key?: string;
  row: ReplayDecisionRow;
  rejectionPolicy: ReplayRejectionPolicy;
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  sourceLease: CaseLawSourceIngestionLease | null;
  withdraw: WithdrawDocument;
};

/**
 * The whole per-row sequence: read the stored payload, re-parse it, replay
 * the result.
 *
 * Rejects only on a failure that says nothing about the row. A reader
 * returning `null` is the opposite: it means the store confirmed it holds no
 * such object, which is a durable fact about that decision and is reported
 * as one.
 */
const replayOneRow = async ({
  resolveSourceContract,
  metadataUrlSchema,
  capability,
  readStoredRaw,
  expectedRawS3Key,
  row,
  rejectionPolicy,
  scopedDb,
  sourceId,
  sourceLease,
  withdraw,
  corpus,
  corpusBatch,
  signal,
  s3Policy,
}: ReplayOneRowOptions): Promise<Result<ReplayRowReport, unknown>> => {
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
  const read = await Result.tryPromise({
    try: async () => await readStoredRaw(row.sourceRawS3Key),
    catch: (cause) => {
      const classified = classifyReplayFailure(cause);
      return new ReplayStageError({
        message: "Stored replay payload could not be read",
        cause,
        failure:
          classified.code === "unexpected"
            ? replayFailure("stored-raw-read")
            : classified,
      });
    },
  });
  if (read.isErr()) {
    return read;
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
        readObject: storedRawResultReader(readStoredRaw),
      }),
    catch: (cause) =>
      new ReplayStageError({
        message: "Stored replay adapter failed",
        cause,
        failure: replayFailure("adapter-exception"),
      }),
  });
  if (parsed.isErr()) {
    return parsed;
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
          scopedDb,
          sourceId,
          sourceLease,
          withdraw,
          corpus,
          corpusBatch,
        }),
    )
  ).andThen((outcome) => outcome);
};

// Every row outcome completes under the source lease, including paths that
// report without writing. A lost lease rejects before recording or advancing.
const completeReplayRow = async (
  options: ReplayOneRowOptions,
): Promise<Result<ReplayRowReport, unknown>> => {
  const report = await replayOneRow(options);
  if (report.isErr()) {
    return report;
  }
  await options.sourceLease?.beforeDatabaseMark();
  return report;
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
  if (report.outcome === REPLAY_ROW_OUTCOME.RETRYABLE) {
    return report;
  }
  const settled = processResultForCorpusOutcome(
    Result.isError(flushed)
      ? { type: "failed", error: flushed.error }
      : flushed.value.get(row.id),
    { decisionId: row.id, caseNumber: row.caseNumber, country: row.country },
  );
  return settled.status === PROCESS_DECISION_STATUS.RETRYABLE
    ? {
        ...report,
        outcome: REPLAY_ROW_OUTCOME.RETRYABLE,
        detail: settled.reason,
      }
    : report;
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

/** Bounded, printable context for a failure that halted the run. */
const FAILURE_DETAIL_LIMIT = 300;

const failureDetail = (error: unknown): string => {
  let underlying = error;
  // Stage wrappers classify background work; operator diagnostics retain the
  // cause's message. Bound traversal so a malformed cause chain cannot loop.
  for (let depth = 0; depth < 6; depth++) {
    if (
      !(underlying instanceof ReplayStageError) ||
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

export type ReplayCaseLawSourceOptions = {
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  adapter: SourceAdapter;
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  readStoredRaw: StoredRawReader;
  /** A reserved run refuses a newer input before reading or parsing it. */
  expectedRawS3Key?: string;
  /** Held for a writing run; null for a dry run, which writes nothing. */
  sourceLease: CaseLawSourceIngestionLease | null;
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
  /** Defaults to reporting; withdrawing is opted into per run. */
  rejectionPolicy?: ReplayRejectionPolicy;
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
  expectedRawS3Key,
  sourceLease,
  bound,
  pageSize,
  after = null,
  scope,
  selection = OPERATOR_REPLAY_SELECTION,
  onRow,
  rejectionPolicy = REPLAY_REJECTION_POLICY.REPORT,
  withdraw = withdrawCaseLawDecisionDocument,
  corpus = CASE_LAW_CORPUS_DEPENDENCIES,
  recordRow,
  signal,
  s3Policy,
}: ReplayCaseLawSourceOptions): Promise<ReplayRun> => {
  signal?.throwIfAborted();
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
  const outcomes = emptyOutcomeCounts();
  const writeOutcomes = emptyWriteOutcomeCounts();
  const rejections = emptyRejectionCounts();
  const problems: ReplayRowReport[] = [];
  const listedProblems = emptyOutcomeCounts();
  let omittedProblems = 0;
  let cursor = after;
  let resumeAfter: SafeId<"caseLawDecision"> | null = null;
  let visited = 0;
  let haltReason: string | null = null;
  let failure: ReplayFailure | undefined;

  const ran = (): ReplayRun => ({
    type: "ran",
    report: {
      visited,
      writeOutcomes,
      outcomes,
      rejections,
      problems,
      omittedProblems,
      resumeAfter,
      haltReason,
      ...(failure === undefined ? {} : { failure }),
    },
  });

  /** The page's rows in order, into its pack; stops where the walk would. */
  const attemptRows = async (
    page: readonly ReplayDecisionRow[],
    corpusBatch: CorpusPackBatch,
    attempted: AttemptedReplayRow[] = [],
    index = 0,
  ): Promise<ReplayPageAttempt> => {
    const row = page.at(index);
    if (row === undefined) {
      return { attempted, failed: null };
    }
    const attempt = (
      await Result.tryPromise({
        try: async () =>
          await completeReplayRow({
            ...(signal === undefined ? {} : { signal }),
            ...(s3Policy === undefined ? {} : { s3Policy }),
            resolveSourceContract,
            metadataUrlSchema: metadataUrlSchemaForAdapter(adapter.key),
            capability,
            readStoredRaw,
            ...(expectedRawS3Key === undefined ? {} : { expectedRawS3Key }),
            row,
            rejectionPolicy,
            scopedDb,
            sourceId,
            sourceLease,
            withdraw,
            corpus,
            corpusBatch,
          }),
        catch: (cause) => cause,
      })
    ).andThen((result) => result);
    if (Result.isError(attempt)) {
      return { attempted, failed: { row, error: attempt.error } };
    }
    attempted.push({ row, report: attempt.value });
    return attempt.value.outcome === REPLAY_ROW_OUTCOME.RETRYABLE
      ? { attempted, failed: null }
      : await attemptRows(page, corpusBatch, attempted, index + 1);
  };

  const replayPage = async (
    page: readonly ReplayDecisionRow[],
  ): Promise<{ type: "complete" } | { type: "halted" }> => {
    const pack = openReplayPagePack({ scopedDb, corpus, s3Policy });
    const attempt = await attemptRows(page, pack.corpusBatch);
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
    const { row, report: rowReport } = attempted;
    await onRow?.({ row, report: rowReport });

    visited += 1;
    outcomes[rowReport.outcome] += 1;
    writeOutcomes[writeOutcomeOf(rowReport.outcome)] += 1;
    if (rowReport.rejection !== undefined) {
      rejections[rowReport.rejection] += 1;
    }
    if (REPLAY_OUTCOME_DISPOSITION[rowReport.outcome] === "problem") {
      if (
        listedProblems[rowReport.outcome] < REPLAY_LISTED_PROBLEMS_PER_OUTCOME
      ) {
        listedProblems[rowReport.outcome] += 1;
        problems.push(rowReport);
      } else {
        omittedProblems += 1;
      }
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
    return ran();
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

  return ran();
};
