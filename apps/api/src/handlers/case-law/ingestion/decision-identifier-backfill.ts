import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";

import { IMPORT_SOURCE_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  DECISION_IDENTIFIER_STORED_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
} from "@stll/legal-ast/decision-identifier";
import type {
  DecisionIdentifiers,
  DecisionPrimaryReferenceType,
} from "@stll/legal-ast/decision-identifier";
import { Temporal } from "@stll/time";

import { abortTransaction } from "@/api/db/safe-db";
import {
  CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE,
  CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASES,
} from "@/api/db/schema";
import type { CaseLawDecisionIdentifierBackfillPhase } from "@/api/db/schema";
import { setSharedTransactionTimeouts } from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import {
  type CitationKey,
  citationReferenceIdentity,
} from "@/api/handlers/case-law/citations/decision-references";
import { reconcileHostIdentifierClaimsTx } from "@/api/handlers/case-law/decision-identifier-claims-persistence";
import {
  decisionIdentifiersFromStoredMetadata,
  extractContextualCitationIdentities,
  normalizeDecisionIdentifierIn,
  retainedCitationIdentity,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  CITATION_CONTEXT_HEAP_COST,
  citationContextHeapBytesSql,
  readCitationContext,
} from "@/api/handlers/case-law/ingestion/decision-identifier-citation-context";
import { decisionDocketColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import type { SafeId } from "@/api/lib/branded-types";
import { activeAttachmentIdentifierClaimSql } from "@/api/lib/case-law/attachment-identifier-claims";
import {
  caseNumberKeysMatchSql,
  sameStoredCaseNumberKeySql,
} from "@/api/lib/case-law/case-number-match-key";
import {
  type CitationGraphTransaction,
  runCitationGraphTransaction,
} from "@/api/lib/case-law/citation-graph-transaction";
import {
  CITATION_RESOLUTION_STATUS,
  effectiveCitationIdentifierTypeSql,
  effectiveCitationIdentifierValueSql,
  settledCitationSql,
} from "@/api/lib/case-law/citation-resolution-status";
import { assertCitationStorageField } from "@/api/lib/case-law/citation-storage-bounds";
import { DECISION_IDENTIFIER_BACKFILL_VERSION } from "@/api/lib/case-law/decision-identifier-backfill-version";
import { DECISION_IDENTIFIER_CLAIM } from "@/api/lib/case-law/decision-identifier-claims";
import { retypeLinkedTypesSql } from "@/api/lib/case-law/identifier-retypes";
import type { CaseLawRootHandle } from "@/api/lib/case-law/maintenance-lane";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { asIngestionRole } from "@/api/lib/db/ingestion-role";
import {
  lockActiveCorpusProjectionSourceTx,
  synchronizeLockedCorpusProjectionDesiredStateTx,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import {
  primaryDecisionIdentifier,
  primaryReferenceTypeFromStored,
} from "@/api/lib/legal-search/decision-primary-reference";
import { LIMITS } from "@/api/lib/limits";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";

export const DECISION_IDENTIFIER_RECONCILIATION_VERSION =
  "typed-identifiers-v1";
export { DECISION_IDENTIFIER_BACKFILL_VERSION } from "@/api/lib/case-law/decision-identifier-backfill-version";

type BackfillVersion =
  | typeof DECISION_IDENTIFIER_RECONCILIATION_VERSION
  | typeof DECISION_IDENTIFIER_BACKFILL_VERSION;
// Identifier projections bind JSON recordsets. Verification binds at most
// one decision ID per page row, independent of how many identifiers it holds.
const MAX_DECISION_IDENTIFIER_BACKFILL_BATCH_SIZE = 500;
const DEFAULT_DECISION_IDENTIFIER_BACKFILL_BATCH_SIZE =
  MAX_DECISION_IDENTIFIER_BACKFILL_BATCH_SIZE;
const MAX_DECISION_IDENTIFIER_BACKFILL_RESTARTS = 3;
export const DECISION_IDENTIFIER_RECONCILIATION_COOLDOWN_MS = 6 * 60 * 60_000;
export const DECISION_IDENTIFIER_RECONCILIATION_GRACE_MS = 60 * 60_000;
const REPAIR_DIAGNOSTIC_COURT_LIMIT = 8;
const REPAIR_DIAGNOSTIC_COURT_BYTES = 96;

type RunningBackfillPhase = Exclude<
  CaseLawDecisionIdentifierBackfillPhase,
  typeof CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE
>;

type BackfillCheckpointBase = {
  version: BackfillVersion;
  cursorId: string | null;
  citationCursorDecisionId: string | null;
  decisionsScanned: number;
  citationsScanned: number;
  /** US decisions the windowed citation walk has finished this pass. */
  citationDecisionsScanned: number;
  /** False for a pass already under way when decisions began to be counted. */
  citationDecisionsWholePass: boolean;
  repairedCount: number;
  firstTypedCitationCount: number;
  lastCompletedFirstTypedCitationCount: number;
  verificationRetryCount: number;
  verificationRetryAfter: string | null;
};

type RunningBackfillCheckpoint = BackfillCheckpointBase & {
  phase: RunningBackfillPhase;
  completedAt: null;
};

type CompleteBackfillCheckpoint = BackfillCheckpointBase & {
  phase: typeof CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE;
  cursorId: null;
  completedAt: string;
};

type BackfillCheckpoint =
  RunningBackfillCheckpoint | CompleteBackfillCheckpoint;

type DecisionIdentifierBackfillGaps = {
  decisionIdentifierMismatches: number;
  citationIdentifierMismatches: number;
  pendingTypedCitations: number;
};

type VerifiedCheckpoint = {
  checkpoint: CompleteBackfillCheckpoint;
  gaps: DecisionIdentifierBackfillGaps;
};

type UsSourceCompletion = {
  source: typeof IMPORT_SOURCE_KEYS.COURTLISTENER;
  status: "pending" | "done";
  decisionsScanned: number;
  citationsScanned: number;
  /** Null when the pass began before decisions were counted. */
  citationDecisionsScanned: number | null;
};

export type DecisionIdentifierBackfillVerification = (
  | ({ status: "ready-for-cutover" } & VerifiedCheckpoint)
  | ({ status: "awaiting-resolution-drain" } & VerifiedCheckpoint)
  | {
      status: "backfill-running";
      checkpoint: RunningBackfillCheckpoint;
      gaps: DecisionIdentifierBackfillGaps;
    }
  | {
      status: "backfill-required";
      checkpoint: CompleteBackfillCheckpoint | null;
      gaps: DecisionIdentifierBackfillGaps;
    }
) & { usSourceCompletion?: UsSourceCompletion };

type DecisionIdentifierBackfillPageProgress = {
  phase: RunningBackfillPhase;
  decisionsScanned: number;
  citationsScanned: number;
  citationDecisionsScanned: number;
  repairs?: DecisionIdentifierRepairDiagnostic;
};

type DecisionIdentifierRepairDiagnostic = {
  count: number;
  courts: readonly { court: string; count: number }[];
  omittedCourts: number;
};

export type DecisionIdentifierBackfillProgress =
  | { type: "page"; progress: DecisionIdentifierBackfillPageProgress }
  | {
      type: "retry";
      attempt: number;
      verification: Exclude<
        DecisionIdentifierBackfillVerification,
        { status: "ready-for-cutover" | "awaiting-resolution-drain" }
      >;
    };

export type DecisionIdentifierBackfillResult = {
  status: "complete";
  verification: Extract<
    DecisionIdentifierBackfillVerification,
    { status: "ready-for-cutover" | "awaiting-resolution-drain" }
  >;
};

type DecisionIdentifierBackfillOptions = {
  version?: BackfillVersion;
  batchSize?: number;
  onProgress?: (progress: DecisionIdentifierBackfillProgress) => void;
};

const numberOf = (value: unknown): number => {
  const number = Number(value ?? 0);
  return Number.isSafeInteger(number) && number >= 0
    ? number
    : panic("Decision identifier backfill count is outside the safe range");
};

const isBackfillPhase = (
  value: unknown,
): value is CaseLawDecisionIdentifierBackfillPhase =>
  typeof value === "string" &&
  CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASES.some((phase) => phase === value);

const readCheckpoint = (result: unknown): BackfillCheckpoint | null => {
  const row = executedRows(result).at(0);
  if (row === undefined) {
    return null;
  }
  if (
    !isRecord(row) ||
    (row["version"] !== DECISION_IDENTIFIER_RECONCILIATION_VERSION &&
      row["version"] !== DECISION_IDENTIFIER_BACKFILL_VERSION) ||
    !isBackfillPhase(row["phase"]) ||
    (row["cursorId"] !== null && typeof row["cursorId"] !== "string") ||
    (row["citationCursorDecisionId"] !== null &&
      typeof row["citationCursorDecisionId"] !== "string") ||
    typeof row["citationDecisionsWholePass"] !== "boolean" ||
    row["verificationRetryCount"] === undefined ||
    row["verificationRetryCount"] === null ||
    (row["verificationRetryAfter"] !== null &&
      typeof row["verificationRetryAfter"] !== "string" &&
      !(row["verificationRetryAfter"] instanceof Date)) ||
    (row["completedAt"] !== null &&
      typeof row["completedAt"] !== "string" &&
      !(row["completedAt"] instanceof Date))
  ) {
    return panic("Decision identifier backfill checkpoint is malformed");
  }
  const checkpointBase = {
    version: row["version"],
    cursorId: row["cursorId"],
    citationCursorDecisionId: row["citationCursorDecisionId"],
    decisionsScanned: numberOf(row["decisionsScanned"]),
    citationsScanned: numberOf(row["citationsScanned"]),
    citationDecisionsScanned: numberOf(row["citationDecisionsScanned"]),
    citationDecisionsWholePass: row["citationDecisionsWholePass"],
    repairedCount: numberOf(row["repairedCount"]),
    firstTypedCitationCount: numberOf(row["firstTypedCitationCount"]),
    lastCompletedFirstTypedCitationCount: numberOf(
      row["lastCompletedFirstTypedCitationCount"],
    ),
    verificationRetryCount: numberOf(row["verificationRetryCount"]),
    verificationRetryAfter:
      row["verificationRetryAfter"] instanceof Date
        ? row["verificationRetryAfter"].toISOString()
        : row["verificationRetryAfter"],
  } satisfies BackfillCheckpointBase;
  const retryAfter = checkpointBase.verificationRetryAfter;
  const invalidRetryAfter =
    retryAfter !== null &&
    Result.try({
      try: () => Temporal.Instant.from(retryAfter),
      catch: () => null,
    }).isErr();
  if (
    checkpointBase.verificationRetryCount >
      MAX_DECISION_IDENTIFIER_BACKFILL_RESTARTS ||
    invalidRetryAfter ||
    (checkpointBase.verificationRetryCount ===
      MAX_DECISION_IDENTIFIER_BACKFILL_RESTARTS) !==
      (checkpointBase.verificationRetryAfter !== null)
  ) {
    return panic("Decision identifier retry checkpoint is malformed");
  }
  if (row["phase"] === CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE) {
    if (
      row["cursorId"] !== null ||
      row["completedAt"] === null ||
      checkpointBase.verificationRetryCount !== 0
    ) {
      return panic("Completed decision identifier checkpoint is malformed");
    }
    return {
      ...checkpointBase,
      phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE,
      cursorId: null,
      completedAt:
        row["completedAt"] instanceof Date
          ? row["completedAt"].toISOString()
          : row["completedAt"],
    };
  }
  if (row["completedAt"] !== null) {
    return panic("Running decision identifier checkpoint is malformed");
  }
  return { ...checkpointBase, phase: row["phase"], completedAt: null };
};

const loadCheckpoint = async (
  tx: Transaction,
  lock: "for-update" | "none",
  version: BackfillVersion,
): Promise<BackfillCheckpoint | null> =>
  readCheckpoint(
    await tx.execute(sql`
      SELECT version, phase, cursor_id AS "cursorId",
             citation_cursor_decision_id AS "citationCursorDecisionId",
             decisions_scanned AS "decisionsScanned",
             citations_scanned AS "citationsScanned",
             citation_decisions_scanned AS "citationDecisionsScanned",
             citation_decisions_whole_pass AS "citationDecisionsWholePass",
             repaired_count AS "repairedCount",
             first_typed_citation_count AS "firstTypedCitationCount",
             last_completed_first_typed_citation_count AS "lastCompletedFirstTypedCitationCount",
             verification_retry_count AS "verificationRetryCount",
             verification_retry_after AS "verificationRetryAfter",
             completed_at AS "completedAt"
      FROM case_law_decision_identifier_backfills
      WHERE version = ${version}
      ${lock === "for-update" ? sql`FOR UPDATE` : sql``}
    `),
  );

const ensureCheckpoint = async (
  rootDb: CaseLawRootHandle,
  version: BackfillVersion,
): Promise<void> => {
  // audit: skip — public case-law corpus backfill checkpoint; no workspace data
  await rootDb.execute(sql`
    INSERT INTO case_law_decision_identifier_backfills (version)
    VALUES (${version})
    ON CONFLICT (version) DO NOTHING
  `);
};

type DecisionRow = {
  id: SafeId<"caseLawDecision">;
  caseNumber: string;
  country: string;
  caseNumberType: DecisionPrimaryReferenceType;
  storedCitationKey: string | null;
  storedDocketFamilyKey: string | null;
  ecli: string | null;
  metadata: Record<string, unknown>;
  court: string;
  createdAt: Date;
};

/**
 * Reconcile each rewritten decision's desired state in turn. Recursive rather
 * than a loop with an awaited body: the desired state is reconciled per
 * decision, on one transaction, so the sequencing is structural.
 */
const reconcileRewrittenAt = async (
  tx: Transaction,
  ids: readonly SafeId<"caseLawDecision">[],
  offset = 0,
): Promise<void> => {
  const entityId = ids.at(offset);
  if (entityId === undefined) {
    return;
  }
  const subject = { family: "case_law", entityId } as const;
  const lock = await lockActiveCorpusProjectionSourceTx(tx, subject);
  if (lock !== null) {
    await synchronizeLockedCorpusProjectionDesiredStateTx(tx, {
      lock,
      subject,
    });
  }
  await reconcileRewrittenAt(tx, ids, offset + 1);
};

/** Ids the identifier rewrite actually changed, branded for the projection. */
const rewrittenDecisionIds = (result: unknown): SafeId<"caseLawDecision">[] =>
  executedRows(result).flatMap((row) =>
    isRecord(row) && typeof row["id"] === "string"
      ? [brandPersistedCaseLawDecisionId(row["id"])]
      : [],
  );

const readDecisionRows = (result: unknown): DecisionRow[] =>
  executedRows(result).flatMap((row) =>
    isRecord(row) &&
    typeof row["id"] === "string" &&
    typeof row["caseNumber"] === "string" &&
    typeof row["country"] === "string" &&
    typeof row["court"] === "string" &&
    (typeof row["createdAt"] === "string" || row["createdAt"] instanceof Date)
      ? [
          {
            id: brandPersistedCaseLawDecisionId(row["id"]),
            caseNumber: row["caseNumber"],
            country: row["country"],
            caseNumberType: primaryReferenceTypeFromStored(
              row["caseNumberType"],
            ),
            storedCitationKey:
              typeof row["storedCitationKey"] === "string"
                ? row["storedCitationKey"]
                : null,
            storedDocketFamilyKey:
              typeof row["storedDocketFamilyKey"] === "string"
                ? row["storedDocketFamilyKey"]
                : null,
            ecli: typeof row["ecli"] === "string" ? row["ecli"] : null,
            metadata: isRecord(row["metadata"]) ? row["metadata"] : {},
            court: row["court"],
            createdAt:
              row["createdAt"] instanceof Date
                ? row["createdAt"]
                : new Date(row["createdAt"]),
          },
        ]
      : [],
  );

type CitationRow = {
  id: string;
  citationText: string;
  citingDecisionId: string;
  citingJurisdiction: string;
  language: string;
  sectionIndex: number | null;
  sections: ReturnType<typeof readCitationContext>;
  citedCourtCountry: string | null;
  citationKey: string | null;
  identifierType: string | null;
  normalizedIdentifierValue: string | null;
};

const readCitationRows = (result: unknown): CitationRow[] =>
  executedRows(result).flatMap((row) =>
    isRecord(row) &&
    typeof row["id"] === "string" &&
    typeof row["citationText"] === "string" &&
    typeof row["citingDecisionId"] === "string" &&
    typeof row["citingJurisdiction"] === "string" &&
    typeof row["language"] === "string" &&
    (row["sectionIndex"] === null || typeof row["sectionIndex"] === "number") &&
    (row["citedCourtCountry"] === null ||
      typeof row["citedCourtCountry"] === "string") &&
    (row["citationKey"] === null || typeof row["citationKey"] === "string") &&
    (row["identifierType"] === null ||
      typeof row["identifierType"] === "string") &&
    (row["normalizedIdentifierValue"] === null ||
      typeof row["normalizedIdentifierValue"] === "string")
      ? [
          {
            id: row["id"],
            citationText: row["citationText"],
            citingDecisionId: row["citingDecisionId"],
            citingJurisdiction: row["citingJurisdiction"],
            language: row["language"],
            sectionIndex: row["sectionIndex"],
            sections: readCitationContext(row["sections"], row["fulltext"]),
            citedCourtCountry: row["citedCourtCountry"],
            citationKey: row["citationKey"],
            identifierType: row["identifierType"],
            normalizedIdentifierValue: row["normalizedIdentifierValue"],
          },
        ]
      : [],
  );

type StoredIdentifierRow = {
  decisionId: string;
  type: string;
  value: string;
  normalizedValue: string;
  /** A declared alias: kept, and not something the derivation must match. */
  declared?: boolean;
};

const readStoredIdentifierRows = (result: unknown): StoredIdentifierRow[] =>
  executedRows(result).flatMap((row) =>
    isRecord(row) &&
    typeof row["decisionId"] === "string" &&
    typeof row["type"] === "string" &&
    typeof row["value"] === "string" &&
    typeof row["normalizedValue"] === "string"
      ? [
          {
            decisionId: row["decisionId"],
            type: row["type"],
            value: row["value"],
            normalizedValue: row["normalizedValue"],
            declared: row["declared"] === true,
          },
        ]
      : [],
  );

type DecisionRowsSqlOptions = {
  cursorId: string | null;
  batchSize: number;
  lock: boolean;
  version: BackfillVersion;
};

const courtListenerUsDecisionSql = sql`decision.source_id = (
  SELECT id FROM case_law_sources WHERE adapter_key = ${IMPORT_SOURCE_KEYS.COURTLISTENER}
) AND decision.country = 'USA'`;

const decisionRowsSql = ({
  cursorId,
  batchSize,
  lock,
  version,
}: DecisionRowsSqlOptions) => sql`
  SELECT decision.id::text AS id, decision.case_number AS "caseNumber",
         decision.case_number_type AS "caseNumberType",
         decision.citation_key AS "storedCitationKey",
         decision.docket_family_key AS "storedDocketFamilyKey",
         decision.country, decision.ecli, decision.metadata, decision.court,
         decision.created_at AS "createdAt"
  FROM case_law_decisions decision
  WHERE ${
    version === DECISION_IDENTIFIER_BACKFILL_VERSION
      ? courtListenerUsDecisionSql
      : sql`TRUE`
  }
  ${cursorId === null ? sql`` : sql`AND decision.id > ${cursorId}::uuid`}
  ORDER BY decision.id
  LIMIT ${batchSize}
  ${lock ? sql`FOR NO KEY UPDATE OF decision` : sql``}
`;

type CitationCursor = Pick<
  BackfillCheckpointBase,
  "cursorId" | "citationCursorDecisionId"
>;

/**
 * US decisions one citation step reads at most, past its cursor. The US pass
 * walks decisions in id order, and long runs of them cite nothing: without a
 * bound, one step reads decisions until it has found a full page of
 * citations. At this size a step reads on the order of two thousand pages
 * cold, and its cursor moves past the window whether or not it found any.
 */
const DECISION_IDENTIFIER_CITATION_DECISION_WINDOW = 2000;

/**
 * Where the US pass's citation walk resumes: after a citation (`cursorId`
 * within `citationCursorDecisionId`), after a whole decision (`cursorId`
 * null), or from the start (both null).
 */
const usCitationLowerBoundSql = ({
  cursorId,
  citationCursorDecisionId,
}: CitationCursor) => {
  if (citationCursorDecisionId === null) {
    return cursorId === null
      ? sql``
      : panic("A US citation cursor names its citing decision");
  }
  return cursorId === null
    ? sql`AND decision.id > ${citationCursorDecisionId}::uuid`
    : sql`AND decision.id >= ${citationCursorDecisionId}::uuid`;
};

/**
 * The US decisions one citation step finished: past where the old cursor
 * left off, and finished by the new one. A decision is finished once the
 * cursor is past it, or at it with no citation left (`cursorId` null). The
 * count is bounded by one window.
 */
const countUsDecisionsFinished = async (
  tx: Transaction,
  from: CitationCursor,
  to: CitationCursor,
): Promise<number> => {
  const end =
    to.citationCursorDecisionId ??
    panic("A US citation cursor names its citing decision");
  const finished =
    to.cursorId === null
      ? sql`decision.id <= ${end}::uuid`
      : sql`decision.id < ${end}::uuid`;
  const row = executedRows(
    await tx.execute(sql`
      SELECT count(*)::int AS "finished"
      FROM case_law_decisions decision
      WHERE ${courtListenerUsDecisionSql} AND ${finished}
        ${usCitationLowerBoundSql(from)}
    `),
  ).at(0);
  return isRecord(row) && typeof row["finished"] === "number"
    ? row["finished"]
    : panic("Finished US decision count returned no row");
};

/** The last decision of the next window, or no row when none is left. */
const usCitationDecisionWindowSql = (
  cursor: CitationCursor,
  decisionWindow: number,
) => sql`
  SELECT page.id::text AS "lastDecisionId"
  FROM (
    SELECT decision.id
    FROM case_law_decisions decision
    WHERE ${courtListenerUsDecisionSql} ${usCitationLowerBoundSql(cursor)}
    ORDER BY decision.id
    LIMIT ${decisionWindow}
  ) page
  ORDER BY page.id DESC
  LIMIT 1
`;

type CitationRowsSqlOptions = CitationCursor & {
  batchSize: number;
  lock: boolean;
  version: BackfillVersion;
  /** The US pass reads no decision past this one; the perpetual pass has none. */
  windowEndDecisionId: string | null;
};

export const citationRowsSql = ({
  cursorId,
  citationCursorDecisionId,
  batchSize,
  lock,
  version,
  windowEndDecisionId,
}: CitationRowsSqlOptions) => {
  const usRekey = version === DECISION_IDENTIFIER_BACKFILL_VERSION;
  if (usRekey !== (windowEndDecisionId !== null)) {
    return panic("Only the US citation pass reads within a decision window");
  }
  const sourceScope = usRekey
    ? sql`${courtListenerUsDecisionSql}
          AND decision.id <= ${windowEndDecisionId}::uuid`
    : sql`TRUE`;
  let cursorPredicate = sql``;
  if (usRekey) {
    cursorPredicate =
      cursorId === null
        ? usCitationLowerBoundSql({ cursorId, citationCursorDecisionId })
        : sql`${usCitationLowerBoundSql({ cursorId, citationCursorDecisionId })}
            AND (decision.id, citation.id) > (${citationCursorDecisionId}::uuid, ${cursorId}::uuid)`;
  } else if (cursorId !== null) {
    cursorPredicate = sql`AND citation.id > ${cursorId}::uuid`;
  }
  const candidateOrder = usRekey
    ? sql`decision.id, citation.id`
    : sql`citation.id`;
  const pageOrder = usRekey ? sql`citing_decision_id, id` : sql`id`;
  const capacity = LIMITS.caseLawDecisionSectionCacheMaxHeapBytes;
  const contextCost = citationContextHeapBytesSql({
    sections: sql`decision.sections`,
    fulltext: sql`decision.fulltext`,
  });
  // Rank only the bounded keys up front. The recursive step prices the next
  // body only while the prior prefix fits; the first overflow stops the walk.
  return sql`
    WITH RECURSIVE candidate_ids AS MATERIALIZED (
      SELECT citation.id, decision.id AS citing_decision_id
      FROM case_law_citations citation
      JOIN case_law_decisions decision ON decision.id = citation.citing_decision_id
      WHERE ${sourceScope} ${cursorPredicate}
      ORDER BY ${candidateOrder}
      LIMIT ${batchSize}
    ), candidates AS MATERIALIZED (
      SELECT id, citing_decision_id,
             row_number() OVER (ORDER BY ${pageOrder}) AS page_position,
             row_number() OVER (PARTITION BY citing_decision_id ORDER BY id) = 1 AS first_citation
      FROM candidate_ids
    ), packed AS (
      SELECT NULL::uuid AS id, NULL::uuid AS citing_decision_id,
             0::bigint AS page_position, false AS first_citation, 0::bigint AS used_bytes
      UNION ALL
      SELECT candidates.id, candidates.citing_decision_id, candidates.page_position,
             candidates.first_citation,
             packed.used_bytes + ${CITATION_CONTEXT_HEAP_COST.citationRow}::bigint
             + CASE WHEN candidates.first_citation THEN (
                 SELECT ${contextCost}
                 FROM case_law_decisions decision
                 WHERE decision.id = candidates.citing_decision_id
               ) ELSE 0 END
      FROM packed
      JOIN candidates ON candidates.page_position = packed.page_position + 1
      WHERE packed.used_bytes <= ${capacity}
    )
    SELECT citation.id::text AS id, citation.citation_text AS "citationText",
           decision.id::text AS "citingDecisionId", decision.country AS "citingJurisdiction",
           decision.language, citation.section_index AS "sectionIndex",
           CASE WHEN packed.first_citation THEN decision.sections END AS sections,
           CASE WHEN packed.first_citation AND decision.sections IS NULL
                THEN decision.fulltext END AS fulltext,
           citation.cited_court_country AS "citedCourtCountry",
           citation.citation_key AS "citationKey",
           citation.identifier_type AS "identifierType",
           citation.normalized_identifier_value AS "normalizedIdentifierValue",
           (SELECT count(*) FROM candidate_ids)::int AS "candidateCount"
    FROM packed
    JOIN case_law_citations citation ON citation.id = packed.id
    JOIN case_law_decisions decision ON decision.id = packed.citing_decision_id
    WHERE packed.page_position = 1 OR packed.used_bytes <= ${capacity}
    ORDER BY packed.page_position
    ${lock ? sql`FOR UPDATE OF citation` : sql``}
  `;
};

type CitationPageOptions = {
  batchSize: number;
  lock: boolean;
  /** US decisions one step reads at most; see the window constant. */
  decisionWindow: number;
};

type CitationPage = {
  rows: CitationRow[];
  /** Where the next page starts, or `done` when no citation is left. */
  next: CitationCursor | "done";
};

const candidateCountOf = (result: unknown): number => {
  const count = executedRows(result).at(0);
  return isRecord(count) && typeof count["candidateCount"] === "number"
    ? count["candidateCount"]
    : panic("Citation page row carries no candidate count");
};

/**
 * One citation page and the cursor after it. The US pass reads within a
 * bounded window of decisions: when the window held fewer candidates than a
 * page and every one of them shipped, the cursor moves to the window's last
 * decision, so a step over decisions that cite nothing still advances.
 */
const readCitationPage = async (
  tx: Transaction,
  cursor: CitationCursor & { version: BackfillVersion },
  { batchSize, lock, decisionWindow }: CitationPageOptions,
): Promise<CitationPage> => {
  const { version, cursorId, citationCursorDecisionId } = cursor;
  if (!Number.isInteger(decisionWindow) || decisionWindow < 1) {
    // An empty window would read as the end of the walk.
    return panic("Citation decision window must be a positive integer");
  }
  if (version !== DECISION_IDENTIFIER_BACKFILL_VERSION) {
    const rows = readCitationRows(
      await tx.execute(
        citationRowsSql({
          cursorId,
          citationCursorDecisionId,
          batchSize,
          lock,
          version,
          windowEndDecisionId: null,
        }),
      ),
    );
    const last = rows.at(-1);
    return {
      rows,
      next:
        last === undefined
          ? "done"
          : {
              cursorId: last.id,
              citationCursorDecisionId: last.citingDecisionId,
            },
    };
  }
  const window = executedRows(
    await tx.execute(
      usCitationDecisionWindowSql(
        { cursorId, citationCursorDecisionId },
        decisionWindow,
      ),
    ),
  ).at(0);
  if (window === undefined) {
    return { rows: [], next: "done" };
  }
  const windowEndDecisionId =
    isRecord(window) && typeof window["lastDecisionId"] === "string"
      ? window["lastDecisionId"]
      : panic("Citation decision window has no last decision");
  const result = await tx.execute(
    citationRowsSql({
      cursorId,
      citationCursorDecisionId,
      batchSize,
      lock,
      version,
      windowEndDecisionId,
    }),
  );
  const rows = readCitationRows(result);
  const last = rows.at(-1);
  // The window is done when it cited nothing, or when every citation it
  // holds shipped in a page that was not full.
  if (
    last === undefined ||
    (rows.length === candidateCountOf(result) && rows.length < batchSize)
  ) {
    return {
      rows,
      next: { cursorId: null, citationCursorDecisionId: windowEndDecisionId },
    };
  }
  return {
    rows,
    next: {
      cursorId: last.id,
      citationCursorDecisionId: last.citingDecisionId,
    },
  };
};

type ResetCheckpointOptions = {
  version: BackfillVersion;
  phase:
    | typeof CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS
    | typeof CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.CITATIONS;
  kind: "new-pass" | "verification-retry" | "verification-resume";
};

const resetCheckpoint = async (
  tx: Transaction,
  { version, phase, kind }: ResetCheckpointOptions,
) => {
  // audit: skip — public case-law corpus backfill checkpoint; no workspace data
  if (version === DECISION_IDENTIFIER_BACKFILL_VERSION) {
    await tx.execute(sql`
      UPDATE case_law_sources
      SET decision_identifier_backfill_version = NULL
      WHERE adapter_key = ${IMPORT_SOURCE_KEYS.COURTLISTENER}
        AND decision_identifier_backfill_version = ${version}
    `);
  }
  const row = executedRows(
    await tx.execute(sql`
    UPDATE case_law_decision_identifier_backfills
    SET phase = ${phase}, cursor_id = NULL, citation_cursor_decision_id = NULL,
        decisions_scanned = CASE
          WHEN ${phase} = ${CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS}
            THEN 0 ELSE decisions_scanned END,
        citations_scanned = 0, citation_decisions_scanned = 0,
        citation_decisions_whole_pass = true, completed_at = NULL,
        repaired_count = CASE WHEN ${kind} = 'new-pass' THEN 0 ELSE repaired_count END,
        first_typed_citation_count = CASE WHEN ${kind} = 'new-pass' THEN 0 ELSE first_typed_citation_count END,
        verification_retry_count = CASE WHEN ${kind} <> 'verification-retry' THEN 0
          ELSE LEAST(verification_retry_count + 1, ${MAX_DECISION_IDENTIFIER_BACKFILL_RESTARTS}) END,
        verification_retry_after = CASE
          WHEN ${kind} = 'verification-retry'
            AND verification_retry_count + 1 >= ${MAX_DECISION_IDENTIFIER_BACKFILL_RESTARTS}
          THEN clock_timestamp() + ${DECISION_IDENTIFIER_RECONCILIATION_COOLDOWN_MS} * interval '1 millisecond'
          ELSE NULL END,
        updated_at = clock_timestamp()
    WHERE version = ${version}
    RETURNING verification_retry_count AS "attempt",
      verification_retry_after AS "retryAfter"
  `),
  ).at(0);
  if (
    !isRecord(row) ||
    row["attempt"] === undefined ||
    row["attempt"] === null ||
    (row["retryAfter"] !== null &&
      typeof row["retryAfter"] !== "string" &&
      !(row["retryAfter"] instanceof Date))
  ) {
    return panic("Decision identifier retry reset result is malformed");
  }
  return {
    attempt: numberOf(row["attempt"]),
    retryAfter:
      row["retryAfter"] instanceof Date
        ? row["retryAfter"].toISOString()
        : row["retryAfter"],
  };
};

type BackfillPageOptions = {
  batchSize: number;
  /** When the page runs; the repair grace window is measured from it. */
  now: Date;
};

type RunBackfillPageOptions = BackfillPageOptions & {
  version: BackfillVersion;
  mode: "scheduled" | "operator";
  /** US decisions one citation step reads at most. */
  citationDecisionWindow: number;
};

const boundedCourtLabel = (court: string): string => {
  let label = "";
  let bytes = 0;
  for (const character of court) {
    const width = Buffer.byteLength(character, "utf-8");
    if (bytes + width > REPAIR_DIAGNOSTIC_COURT_BYTES) {
      break;
    }
    label += character;
    bytes += width;
  }
  return label;
};

type DecisionIdentifierProjection = {
  row: DecisionRow;
  identifiers: DecisionIdentifiers;
};

/**
 * The `attached`, `restorable` and `restored` steps of the page write, over
 * its `page` and `expected` steps. An active attachment's declared
 * identifiers are stored on its host with the attachment's claim, as the
 * attachment write stores them: the first-observed spelling, its observation
 * as the declaration, and nothing past the stored limit (a host that could
 * reach it keeps what it holds). `restored` returns what it stored.
 */
const attachmentIdentifierRestoreCtes = sql`attached AS (
    SELECT DISTINCT ON (attachment.host_decision_id, declared.type, declared."normalizedValue")
      attachment.host_decision_id AS decision_id, declared.type,
      declared.value, declared."normalizedValue" AS normalized_value,
      attachment.observed_at AS declared_at
    FROM page
    JOIN case_law_held_decision_attachments attachment
      ON attachment.host_decision_id = page.decision_id
    CROSS JOIN LATERAL jsonb_to_recordset(attachment.declared_identifiers)
      AS declared(type varchar, value varchar, "normalizedValue" varchar)
    WHERE attachment.host_withdrawn_at IS NULL
      AND declared.type IS NOT NULL
      AND declared.value <> ''
      AND declared."normalizedValue" <> ''
      AND NOT EXISTS (
        SELECT 1 FROM expected
        WHERE expected.decision_id = attachment.host_decision_id
          AND expected.type = declared.type
          AND ${sameStoredCaseNumberKeySql(
            sql.raw("expected.normalized_value"),
            sql.raw('declared."normalizedValue"'),
          )}
      )
    ORDER BY attachment.host_decision_id, declared.type,
      declared."normalizedValue", attachment.observed_at,
      attachment.source_id, attachment.source_document_id
  ), restorable AS (
    SELECT attached.* FROM attached
    WHERE (
      SELECT count(*) FROM (
        SELECT held.type, held.normalized_value
          FROM case_law_decision_identifiers held
         WHERE held.decision_id = attached.decision_id
        UNION
        SELECT expected.type, expected.normalized_value FROM expected
         WHERE expected.decision_id = attached.decision_id
        UNION
        SELECT sibling.type, sibling.normalized_value FROM attached sibling
         WHERE sibling.decision_id = attached.decision_id
      ) AS would_hold
    ) <= ${DECISION_IDENTIFIER_STORED_MAX_COUNT}
  ), restored AS (
    INSERT INTO case_law_decision_identifiers (
      decision_id, type, value, normalized_value, declared_at,
      independent_claims
    ) SELECT decision_id, type, value, normalized_value, declared_at,
      ARRAY[]::varchar[]
    FROM restorable
    ON CONFLICT ON CONSTRAINT case_law_decision_identifiers_pk DO NOTHING
    RETURNING decision_id, type, normalized_value
  )`;

const writeDecisionIdentifierPage = async (
  tx: CitationGraphTransaction<Transaction>,
  projections: readonly DecisionIdentifierProjection[],
  version: BackfillVersion,
): Promise<SafeId<"caseLawDecision">[]> => {
  const usRekey = version === DECISION_IDENTIFIER_BACKFILL_VERSION;
  // One jsonb parameter each rather than VALUES lists. The pool keeps every
  // prepared statement for the life of its connection, and a page's identifier
  // count varies, so VALUES would leave a large plan on the connection for each
  // count it ever saw. These statements keep one text whatever the page holds.
  const expectedRows = projections.flatMap(({ row, identifiers }) =>
    identifiers.map((identifier) => ({
      decision_id: row.id,
      type: identifier.type,
      value: identifier.value,
      normalized_value: normalizeDecisionIdentifierIn(row.country, identifier),
    })),
  );
  const expected = JSON.stringify(expectedRows);
  await reconcileHostIdentifierClaimsTx(tx, {
    decisionIds: projections.map(({ row }) => row.id),
    identifiers: expectedRows.map(
      ({ decision_id, normalized_value, type, value }) => ({
        decisionId: decision_id,
        normalizedValue: normalized_value,
        type,
        value,
      }),
    ),
  });
  const attachedClaim = activeAttachmentIdentifierClaimSql({
    decisionId: sql`stored.decision_id`,
    type: sql`stored.type`,
    normalizedValue: sql`stored.normalized_value`,
  });
  const page = JSON.stringify(
    projections.map(({ row }) => {
      if (!usRekey) {
        return { decision_id: row.id };
      }
      const { citationKey, docketFamilyKey } = decisionDocketColumns(row);
      return {
        decision_id: row.id,
        next_citation_key: citationKey,
        next_docket_family_key: docketFamilyKey,
      };
    }),
  );
  const changedPrimaryKeys = usRekey
    ? sql`holder.citation_key IS DISTINCT FROM page.next_citation_key
      OR holder.docket_family_key IS DISTINCT FROM page.next_docket_family_key`
    : sql`FALSE`;

  const updateDecisionKeys = usRekey
    ? sql`SET updated_at = clock_timestamp(),
        citation_key = page.next_citation_key,
        docket_family_key = page.next_docket_family_key`
    : sql`SET updated_at = clock_timestamp()`;
  // Graph acquisition precedes the decision page at the transaction owner.
  // NO KEY UPDATE remains compatible with resolver KEY SHARE checks.
  // audit: skip — rewrites derived public case-law identifiers; no workspace data
  const rewritten = await tx.execute(sql`
  WITH expected AS (
    SELECT * FROM jsonb_to_recordset(${expected}::text::jsonb) AS row(
      decision_id uuid, type varchar, value varchar, normalized_value varchar
    )
  ), page AS (
    SELECT * FROM jsonb_to_recordset(${page}::text::jsonb) AS row(
      decision_id uuid, next_citation_key varchar, next_docket_family_key varchar
    )
  ), changed_primary AS (
    SELECT page.decision_id, holder.citation_key AS old_key, page.next_citation_key AS new_key
    FROM page JOIN case_law_decisions holder ON holder.id = page.decision_id
    WHERE ${changedPrimaryKeys}
  ), deleted AS (
    DELETE FROM case_law_decision_identifiers stored USING page
    WHERE stored.decision_id = page.decision_id
      AND cardinality(stored.independent_claims) = 0
      AND NOT ${attachedClaim}
      AND NOT EXISTS (
        SELECT 1 FROM expected
        WHERE expected.decision_id = stored.decision_id
          AND expected.type = stored.type
          AND ${sameStoredCaseNumberKeySql(
            sql.raw("expected.normalized_value"),
            sql.raw("stored.normalized_value"),
          )}
      )
    RETURNING stored.decision_id, stored.type, stored.normalized_value
  ), inserted AS (
    INSERT INTO case_law_decision_identifiers (
      decision_id, type, value, normalized_value, independent_claims
    ) SELECT decision_id, type, value, normalized_value,
        ARRAY[${DECISION_IDENTIFIER_CLAIM.HOST}]::varchar[] FROM expected
    ON CONFLICT ON CONSTRAINT case_law_decision_identifiers_pk DO UPDATE
    SET value = EXCLUDED.value
    WHERE case_law_decision_identifiers.value IS DISTINCT FROM EXCLUDED.value
    RETURNING decision_id, type, normalized_value, (xmax = 0) AS added
  ), ${attachmentIdentifierRestoreCtes}, changed_identifiers AS (
    SELECT decision_id, type, normalized_value FROM deleted
    UNION
    SELECT decision_id, type, normalized_value FROM inserted
    UNION
    SELECT decision_id, type, normalized_value FROM restored
  ), moved_identities AS (
    -- Who answers a citation changes only with an identity. A new spelling
    -- of a stored identity changes nobody's answer, and neither does
    -- recording the docket the decision already answers under through its
    -- citation key, in either year form. Reopening for those would discard
    -- links that still hold.
    SELECT moved.type, moved.normalized_value
    FROM (
      SELECT decision_id, type, normalized_value FROM deleted
      UNION
      SELECT decision_id, type, normalized_value FROM inserted WHERE added
      UNION
      SELECT decision_id, type, normalized_value FROM restored
    ) moved
    JOIN case_law_decisions holder ON holder.id = moved.decision_id
    WHERE NOT (
      moved.type = ${DECISION_IDENTIFIER_TYPES.CASE_NUMBER}
      AND holder.citation_key IS NOT NULL
      AND ${caseNumberKeysMatchSql(
        sql.raw("holder.citation_key"),
        sql.raw("moved.normalized_value"),
      )}
    )
    UNION
    SELECT ${DECISION_IDENTIFIER_TYPES.CASE_NUMBER}::varchar, keys.key
    FROM changed_primary, LATERAL unnest(ARRAY[old_key, new_key]) AS keys(key)
    WHERE keys.key IS NOT NULL
  ), reopened AS (
    UPDATE case_law_citations citation
    -- The link stays until the resolver answers again: this pass reaches many
    -- citations at once, and most of them resolve to the same decision.
    SET resolution_status = ${CITATION_RESOLUTION_STATUS.PENDING},
        resolution_rule_id = NULL,
        resolution_attempted_at = NULL
    WHERE ${settledCitationSql(sql.raw("citation.resolution_status"))}
      AND EXISTS (
        SELECT 1 FROM moved_identities changed
        WHERE ${effectiveCitationIdentifierTypeSql(
          sql.raw("citation.identifier_type"),
        )} = ANY (${retypeLinkedTypesSql(sql.raw("changed.type"))})
          AND ${caseNumberKeysMatchSql(
            sql.raw("changed.normalized_value"),
            effectiveCitationIdentifierValueSql(
              sql.raw("citation.normalized_identifier_value"),
              sql.raw("citation.citation_key"),
            ),
          )}
      )
    RETURNING citation.id
  ), changed_decisions AS (
    SELECT decision_id FROM changed_identifiers
    UNION
    SELECT decision_id FROM changed_primary
  )
  UPDATE case_law_decisions decision
  ${updateDecisionKeys}
  FROM page
  WHERE decision.id = page.decision_id
    AND decision.id IN (SELECT decision_id FROM changed_decisions)
  RETURNING decision.id
`);
  return rewrittenDecisionIds(rewritten);
};

type AdvanceDecisionIdentifierCheckpointOptions = {
  version: BackfillVersion;
  cursorId: string | null;
  phase?: RunningBackfillPhase;
  citationCursorDecisionId?: string | null;
  decisionsScanned?: number;
  repairs?: number;
};

const advanceDecisionIdentifierCheckpoint = async (
  tx: Transaction,
  {
    version,
    cursorId,
    phase,
    citationCursorDecisionId,
    decisionsScanned,
    repairs,
  }: AdvanceDecisionIdentifierCheckpointOptions,
): Promise<void> => {
  // The citation walk starts here, so its decision count covers it whole.
  const startsCitationWalk =
    phase === CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.CITATIONS;
  // audit: skip — public case-law corpus backfill checkpoint; no workspace data
  await tx.execute(sql`
    UPDATE case_law_decision_identifier_backfills
    SET cursor_id = ${cursorId}::uuid,
        citation_cursor_decision_id = ${citationCursorDecisionId ?? null}::uuid,
        phase = COALESCE(${phase ?? null}::text, phase),
        citation_decisions_scanned = CASE WHEN ${startsCitationWalk}
          THEN 0 ELSE citation_decisions_scanned END,
        citation_decisions_whole_pass = citation_decisions_whole_pass OR ${startsCitationWalk},
        decisions_scanned = COALESCE(${decisionsScanned ?? null}::bigint, decisions_scanned),
        repaired_count = repaired_count + ${repairs ?? 0},
        updated_at = clock_timestamp()
    WHERE version = ${version}
  `);
};

const projectDecisionPage = async (
  tx: CitationGraphTransaction<Transaction>,
  checkpoint: RunningBackfillCheckpoint,
  { batchSize, now }: BackfillPageOptions,
): Promise<DecisionIdentifierBackfillPageProgress> => {
  const { version } = checkpoint;
  const rows = readDecisionRows(
    await tx.execute(
      decisionRowsSql({
        cursorId: checkpoint.cursorId,
        batchSize,
        lock: true,
        version,
      }),
    ),
  );
  const last = rows.at(-1);
  if (last === undefined) {
    const nextPhase = CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.CITATIONS;
    await advanceDecisionIdentifierCheckpoint(tx, {
      version,
      cursorId: null,
      phase: nextPhase,
    });
    return {
      phase: nextPhase,
      decisionsScanned: checkpoint.decisionsScanned,
      citationsScanned: checkpoint.citationsScanned,
      citationDecisionsScanned: 0,
    };
  }
  const projections = rows.flatMap((row) => {
    const identifiers = identifiersForStoredDecision(row);
    return identifiers === null ? [] : [{ row, identifiers }];
  });
  let repairs: DecisionIdentifierRepairDiagnostic | undefined;
  if (projections.length > 0) {
    // Attachment claims are readable as the ingestion role only (the held
    // attachments force row security), so the page runs as that role.
    const rewrittenIds = new Set(
      await asIngestionRole(
        tx,
        async () => await writeDecisionIdentifierPage(tx, projections, version),
      ),
    );
    const graceBoundary =
      now.getTime() - DECISION_IDENTIFIER_RECONCILIATION_GRACE_MS;
    const repairedRows = rows.filter(
      (row) =>
        rewrittenIds.has(brandPersistedCaseLawDecisionId(row.id)) &&
        row.createdAt.getTime() < graceBoundary,
    );
    if (repairedRows.length > 0) {
      const byCourt = Map.groupBy(repairedRows, (row) => row.court);
      repairs = {
        count: repairedRows.length,
        courts: Array.from(byCourt, ([court, courtRows]) => ({
          court: boundedCourtLabel(court),
          count: courtRows.length,
        }))
          .toSorted((a, b) => b.count - a.count)
          .slice(0, REPAIR_DIAGNOSTIC_COURT_LIMIT),
        omittedCourts: Math.max(
          0,
          byCourt.size - REPAIR_DIAGNOSTIC_COURT_LIMIT,
        ),
      };
    }
    // Identifiers are projection fingerprint data, and `content_hash` covers
    // only the text payload, so an identifier-only rewrite is invisible to
    // anything keyed on that. Each rewritten decision's desired state is
    // reconciled here, under its source lock, in this transaction.
    await reconcileRewrittenAt(tx, [...rewrittenIds]);
  }
  const decisionsScanned = checkpoint.decisionsScanned + rows.length;
  await advanceDecisionIdentifierCheckpoint(tx, {
    version,
    cursorId: last.id,
    decisionsScanned,
    repairs: repairs?.count ?? 0,
  });
  return {
    phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS,
    decisionsScanned,
    citationsScanned: checkpoint.citationsScanned,
    citationDecisionsScanned: checkpoint.citationDecisionsScanned,
    ...(repairs === undefined ? {} : { repairs }),
  };
};

const citationProjectionOfPage = () => {
  const contextualCitations = new Map<
    string,
    ReturnType<typeof extractContextualCitationIdentities>
  >();
  return (row: CitationRow) => {
    const { citationText, citedCourtCountry, citingJurisdiction } = row;
    const jurisdiction = citedCourtCountry ?? citingJurisdiction;
    const storedType = Object.values(DECISION_IDENTIFIER_TYPES).find(
      (type) => type === row.identifierType,
    );
    let citations = contextualCitations.get(row.citingDecisionId);
    if (citations === undefined) {
      citations = extractContextualCitationIdentities(row.sections, {
        country: citingJurisdiction,
        language: row.language,
      });
      contextualCitations.set(row.citingDecisionId, citations);
    }
    const actual = retainedCitationIdentity({
      contextual: citations,
      citationText,
      sectionIndex: row.sectionIndex,
      jurisdiction,
      storedType,
    });
    if (actual === undefined) {
      return {
        type: row.identifierType,
        normalizedValue: row.normalizedIdentifierValue,
        citationKey: undefined,
      };
    }
    return {
      type: actual.identifierType,
      ...citationReferenceIdentity({
        ...actual,
        citationText,
        citedCourtCountry,
        citingJurisdiction,
      }),
    };
  };
};

type CitationPageWriteRow = {
  id: string;
  type: string | null;
  normalized_value: string | null;
  citation_key: CitationKey | null;
  write_citation_key: boolean;
  first_typing: boolean;
};

const projectCitationPage = async (
  tx: Transaction,
  checkpoint: RunningBackfillCheckpoint,
  { batchSize, decisionWindow }: Omit<CitationPageOptions, "lock">,
): Promise<DecisionIdentifierBackfillPageProgress> => {
  const { version } = checkpoint;
  // audit: skip — rewrites derived public case-law identifiers; no workspace data
  // The page transaction owns the graph before any row locks.
  const { rows, next } = await readCitationPage(tx, checkpoint, {
    batchSize,
    lock: true,
    decisionWindow,
  });
  if (next === "done") {
    await tx.execute(sql`
      UPDATE case_law_decision_identifier_backfills
      SET phase = ${CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_DECISIONS},
          cursor_id = NULL, citation_cursor_decision_id = NULL, updated_at = clock_timestamp()
      WHERE version = ${version}
    `);
    return {
      phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_DECISIONS,
      decisionsScanned: checkpoint.decisionsScanned,
      citationsScanned: checkpoint.citationsScanned,
      citationDecisionsScanned: checkpoint.citationDecisionsScanned,
    };
  }
  const citationProjection = citationProjectionOfPage();
  const projected = JSON.stringify(
    rows.map((row) => {
      const { type, normalizedValue, citationKey } = citationProjection(row);
      const checked = assertCitationStorageField(
        "normalizedIdentifier",
        normalizedValue,
      );
      if (checked.isErr()) {
        abortTransaction(checked.error);
      }
      return {
        id: row.id,
        type,
        normalized_value: checked.value,
        citation_key: citationKey ?? null,
        write_citation_key: citationKey !== undefined,
        first_typing: row.identifierType === null && type !== null,
      } satisfies CitationPageWriteRow;
    }),
  );
  // The citation's own stored value against its projection: a rewrite of the
  // row, which keeps its outcome only where the stored bytes stay.
  const storedIdentityUnchanged = sameStoredCaseNumberKeySql(
    sql.raw("citation.normalized_identifier_value"),
    sql.raw("projected.normalized_value"),
  );
  const storedCitationKeyUnchanged = sql`(NOT projected.write_citation_key OR COALESCE(
    ${sameStoredCaseNumberKeySql(
      sql.raw("citation.citation_key"),
      sql.raw("projected.citation_key"),
    )},
    citation.citation_key IS NULL AND projected.citation_key IS NULL
  ))`;
  const writtenCitationKey = sql`CASE WHEN projected.write_citation_key
    THEN projected.citation_key ELSE citation.citation_key END`;
  // A window that cites nothing only moves the cursor.
  const changes =
    rows.length === 0
      ? []
      : executedRows(
          await tx.execute(sql`
    WITH projected AS (
      SELECT * FROM jsonb_to_recordset(${projected}::text::jsonb) AS row(
        id uuid, type varchar, normalized_value varchar, citation_key varchar,
          write_citation_key boolean, first_typing boolean
      )
    )
    UPDATE case_law_citations citation
    SET identifier_type = projected.type,
        citation_key = ${writtenCitationKey},
        normalized_identifier_value = projected.normalized_value,
        resolution_status = CASE
          WHEN citation.identifier_type IS NULL
            AND projected.type = ${DECISION_IDENTIFIER_TYPES.CASE_NUMBER}
            AND ${storedCitationKeyUnchanged}
            THEN citation.resolution_status
          WHEN citation.identifier_type = projected.type
            AND ${storedIdentityUnchanged}
            AND ${storedCitationKeyUnchanged}
            THEN citation.resolution_status
          ELSE ${CITATION_RESOLUTION_STATUS.PENDING} END,
        resolution_rule_id = CASE
          WHEN citation.identifier_type IS NULL
            AND projected.type = ${DECISION_IDENTIFIER_TYPES.CASE_NUMBER}
            AND ${storedCitationKeyUnchanged}
            THEN citation.resolution_rule_id
          WHEN citation.identifier_type = projected.type
            AND ${storedIdentityUnchanged}
            AND ${storedCitationKeyUnchanged}
            THEN citation.resolution_rule_id
          ELSE NULL END,
        resolution_attempted_at = CASE
          WHEN citation.identifier_type IS NULL
            AND projected.type = ${DECISION_IDENTIFIER_TYPES.CASE_NUMBER}
            AND ${storedCitationKeyUnchanged}
            THEN citation.resolution_attempted_at
          WHEN citation.identifier_type = projected.type
            AND ${storedIdentityUnchanged}
            AND ${storedCitationKeyUnchanged}
            THEN citation.resolution_attempted_at
          ELSE NULL END
    FROM projected
    WHERE citation.id = projected.id
      AND (citation.identifier_type IS DISTINCT FROM projected.type
        OR citation.normalized_identifier_value IS DISTINCT FROM projected.normalized_value
        OR NOT ${storedCitationKeyUnchanged})
    RETURNING projected.first_typing AS "firstTyping"
  `),
        );
  let firstTyped = 0;
  for (const change of changes) {
    if (!isRecord(change) || typeof change["firstTyping"] !== "boolean") {
      return panic("Citation typing update returned no classification");
    }
    firstTyped += change["firstTyping"] ? 1 : 0;
  }
  const repaired = changes.length - firstTyped;
  const citationsScanned = checkpoint.citationsScanned + rows.length;
  // The US walk moves by decision windows, most of which cite nothing, so
  // its progress is also counted in the decisions it finished.
  const citationDecisionsScanned =
    checkpoint.citationDecisionsScanned +
    (version === DECISION_IDENTIFIER_BACKFILL_VERSION
      ? await countUsDecisionsFinished(tx, checkpoint, next)
      : 0);
  // Saved on every step, an empty one too: progress never waits on a full page.
  await tx.execute(sql`
    UPDATE case_law_decision_identifier_backfills
    SET cursor_id = ${next.cursorId}::uuid,
        citation_cursor_decision_id = ${next.citationCursorDecisionId}::uuid,
        citations_scanned = ${citationsScanned},
        citation_decisions_scanned = ${citationDecisionsScanned},
        repaired_count = repaired_count + ${repaired},
        first_typed_citation_count = first_typed_citation_count + ${firstTyped},
        updated_at = clock_timestamp()
    WHERE version = ${version}
  `);
  return {
    phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.CITATIONS,
    decisionsScanned: checkpoint.decisionsScanned,
    citationsScanned,
    citationDecisionsScanned,
  };
};

const identifierKey = ({
  type,
  value,
  normalizedValue,
}: Omit<StoredIdentifierRow, "decisionId">): string =>
  `${type}\u0000${normalizedValue}\u0000${value}`;

const identifiersForStoredDecision = (
  row: DecisionRow,
): DecisionIdentifiers | null =>
  normalizeDecisionIdentifierIn(row.country, primaryDecisionIdentifier(row))
    ? decisionIdentifiersFromStoredMetadata({
        ...row,
        jurisdiction: row.country,
      })
    : null;

const decisionMismatchCount = async (
  tx: Transaction,
  rows: readonly DecisionRow[],
  version: BackfillVersion,
): Promise<number> => {
  if (rows.length === 0) {
    return 0;
  }
  const ids = sql.join(
    rows.map(({ id }) => sql`${id}`),
    sql`, `,
  );
  const stored = readStoredIdentifierRows(
    await tx.execute(sql`
    SELECT decision_id::text AS "decisionId", type, value,
           normalized_value AS "normalizedValue",
           NOT (independent_claims @> ARRAY[${DECISION_IDENTIFIER_CLAIM.HOST}]::varchar[]
             OR (declared_at IS NULL AND independent_claims @> ARRAY[${DECISION_IDENTIFIER_CLAIM.UNVERIFIED}]::varchar[])) AS "declared"
    FROM case_law_decision_identifiers
    WHERE decision_id = ANY (ARRAY[${ids}]::uuid[])
  `),
  );
  const storedByDecision = Map.groupBy(stored, ({ decisionId }) => decisionId);
  return rows.filter((row) => {
    if (version === DECISION_IDENTIFIER_BACKFILL_VERSION) {
      const { citationKey, docketFamilyKey } = decisionDocketColumns(row);
      if (
        row.storedCitationKey !== citationKey ||
        row.storedDocketFamilyKey !== docketFamilyKey
      ) {
        return true;
      }
    }
    const identifiers = identifiersForStoredDecision(row);
    if (identifiers === null) {
      return true;
    }
    const expected = new Set(
      identifiers.map((identifier) =>
        identifierKey({
          type: identifier.type,
          value: identifier.value,
          normalizedValue: normalizeDecisionIdentifierIn(
            row.country,
            identifier,
          ),
        }),
      ),
    );
    const derivedKeys = new Set(
      identifiers.map(
        (identifier) =>
          `${identifier.type}\u0000${normalizeDecisionIdentifierIn(row.country, identifier)}`,
      ),
    );
    const actual = new Set(
      storedByDecision
        .get(row.id)
        ?.filter(
          ({ declared, type, normalizedValue }) =>
            declared !== true ||
            derivedKeys.has(`${type}\u0000${normalizedValue}`),
        )
        .map(identifierKey),
    );
    return (
      expected.size !== actual.size ||
      [...expected].some((identifier) => !actual.has(identifier))
    );
  }).length;
};

const citationMismatchCount = (rows: readonly CitationRow[]): number => {
  const citationProjection = citationProjectionOfPage();
  return rows.filter((row) => {
    const expected = citationProjection(row);
    return (
      row.identifierType !== expected.type ||
      row.normalizedIdentifierValue !== expected.normalizedValue ||
      (expected.citationKey !== undefined &&
        row.citationKey !== expected.citationKey)
    );
  }).length;
};

type RetryPageResult = {
  status: "retry";
  attempt: number;
  retryAfter: string | null;
};

type VerificationPageResult =
  | { status: "progress"; progress: DecisionIdentifierBackfillPageProgress }
  | RetryPageResult;

const completeBackfill = async (tx: Transaction, version: BackfillVersion) => {
  // audit: skip — public case-law corpus backfill checkpoint; no workspace data
  await tx.execute(sql`
    UPDATE case_law_decision_identifier_backfills
    SET phase = ${CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE},
        cursor_id = NULL, citation_cursor_decision_id = NULL, completed_at = clock_timestamp(),
        last_completed_repaired_count = repaired_count,
        last_completed_first_typed_citation_count = first_typed_citation_count,
        last_completed_at = clock_timestamp(),
        verification_retry_count = 0,
        verification_retry_after = NULL,
        updated_at = clock_timestamp()
    WHERE version = ${version}
  `);
  if (version === DECISION_IDENTIFIER_BACKFILL_VERSION) {
    await tx.execute(sql`
      UPDATE case_law_sources
      SET decision_identifier_backfill_version = ${version}
      WHERE adapter_key = ${IMPORT_SOURCE_KEYS.COURTLISTENER}
        AND decision_identifier_backfill_version IS DISTINCT FROM ${version}
    `);
  }
  return { status: "completed" } as const;
};

const verifyDecisionPage = async (
  tx: Transaction,
  checkpoint: RunningBackfillCheckpoint,
  batchSize: number,
): Promise<VerificationPageResult | { status: "completed" }> => {
  const { version } = checkpoint;
  const rows = readDecisionRows(
    await tx.execute(
      decisionRowsSql({
        cursorId: checkpoint.cursorId,
        batchSize,
        lock: false,
        version,
      }),
    ),
  );
  const last = rows.at(-1);
  if (last === undefined) {
    await advanceDecisionIdentifierCheckpoint(tx, {
      version,
      cursorId: null,
      phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_CITATIONS,
    });
    return {
      status: "progress",
      progress: {
        phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_CITATIONS,
        decisionsScanned: checkpoint.decisionsScanned,
        citationsScanned: checkpoint.citationsScanned,
        citationDecisionsScanned: checkpoint.citationDecisionsScanned,
      },
    };
  }
  if ((await decisionMismatchCount(tx, rows, version)) > 0) {
    const retry = await resetCheckpoint(tx, {
      version,
      phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS,
      kind: "verification-retry",
    });
    return { status: "retry", ...retry };
  }
  await advanceDecisionIdentifierCheckpoint(tx, { version, cursorId: last.id });
  return {
    status: "progress",
    progress: {
      phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_DECISIONS,
      decisionsScanned: checkpoint.decisionsScanned,
      citationsScanned: checkpoint.citationsScanned,
      citationDecisionsScanned: checkpoint.citationDecisionsScanned,
    },
  };
};

const verifyCitationPage = async (
  tx: Transaction,
  checkpoint: RunningBackfillCheckpoint,
  { batchSize, decisionWindow }: Omit<CitationPageOptions, "lock">,
): Promise<VerificationPageResult | { status: "completed" }> => {
  const { version } = checkpoint;
  const { rows, next } = await readCitationPage(tx, checkpoint, {
    batchSize,
    lock: false,
    decisionWindow,
  });
  if (next === "done") {
    return await completeBackfill(tx, version);
  }
  if (citationMismatchCount(rows) > 0) {
    const retry = await resetCheckpoint(tx, {
      version,
      phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.CITATIONS,
      kind: "verification-retry",
    });
    return { status: "retry", ...retry };
  }
  await advanceDecisionIdentifierCheckpoint(tx, {
    version,
    ...next,
  });
  return {
    status: "progress",
    progress: {
      phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_CITATIONS,
      decisionsScanned: checkpoint.decisionsScanned,
      citationsScanned: checkpoint.citationsScanned,
      citationDecisionsScanned: checkpoint.citationDecisionsScanned,
    },
  };
};

type BackfillPageResult =
  | { status: "progress"; progress: DecisionIdentifierBackfillPageProgress }
  | RetryPageResult
  | { status: "phase-changed" }
  | { status: "paused"; retryAfter: string }
  | { status: "completed" };

const runBackfillPage = async (
  rootDb: CaseLawRootHandle,
  {
    batchSize,
    now,
    mode,
    version,
    citationDecisionWindow,
  }: RunBackfillPageOptions,
): Promise<BackfillPageResult> => {
  const selected = await withAggregateTransaction(
    rootDb,
    async (tx) => await loadCheckpoint(tx, "none", version),
  );
  if (selected === null) {
    return panic("Decision identifier backfill checkpoint is missing");
  }
  // Never acquire the graph while holding the checkpoint: another projector
  // may already own the graph and be waiting for that checkpoint. A phase
  // change between selection and FOR UPDATE instead starts a fresh turn.
  const loadSelectedCheckpoint = async (
    tx: Transaction,
  ): Promise<
    | { status: "selected"; checkpoint: BackfillCheckpoint }
    | { status: "phase-changed" }
    | { status: "paused"; retryAfter: string }
  > => {
    const checkpoint = await loadCheckpoint(tx, "for-update", version);
    if (checkpoint === null) {
      return panic("Decision identifier backfill checkpoint is missing");
    }
    if (checkpoint.phase !== selected.phase) {
      return { status: "phase-changed" };
    }
    if (mode === "scheduled" && checkpoint.verificationRetryAfter !== null) {
      return {
        status: "paused",
        retryAfter: checkpoint.verificationRetryAfter,
      };
    }
    return { status: "selected", checkpoint };
  };
  switch (selected.phase) {
    case CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS:
    case CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.CITATIONS:
      return await runCitationGraphTransaction(
        rootDb.transaction.bind(rootDb),
        async (tx): Promise<BackfillPageResult> => {
          const selectedCheckpoint = await loadSelectedCheckpoint(tx);
          if (selectedCheckpoint.status !== "selected") {
            return selectedCheckpoint;
          }
          const { checkpoint } = selectedCheckpoint;
          switch (checkpoint.phase) {
            case CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS:
              return {
                status: "progress",
                progress: await projectDecisionPage(tx, checkpoint, {
                  batchSize,
                  now,
                }),
              };
            case CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.CITATIONS:
              return {
                status: "progress",
                progress: await projectCitationPage(tx, checkpoint, {
                  batchSize,
                  decisionWindow: citationDecisionWindow,
                }),
              };
            case CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE:
            case CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_CITATIONS:
            case CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_DECISIONS:
              return { status: "phase-changed" };
            default:
              checkpoint satisfies never;
              return panic(`Unhandled checkpoint: ${String(checkpoint)}`);
          }
        },
      );
    case CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_DECISIONS:
    case CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_CITATIONS:
    case CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE:
      return await rootDb.transaction(
        async (tx): Promise<BackfillPageResult> => {
          const selectedCheckpoint = await loadSelectedCheckpoint(tx);
          if (selectedCheckpoint.status !== "selected") {
            return selectedCheckpoint;
          }
          const { checkpoint } = selectedCheckpoint;
          switch (checkpoint.phase) {
            case CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_DECISIONS:
              return await verifyDecisionPage(tx, checkpoint, batchSize);
            case CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_CITATIONS:
              return await verifyCitationPage(tx, checkpoint, {
                batchSize,
                decisionWindow: citationDecisionWindow,
              });
            case CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE:
              return { status: "completed" };
            case CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.CITATIONS:
            case CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS:
              return { status: "phase-changed" };
            default:
              checkpoint satisfies never;
              return panic(`Unhandled checkpoint: ${String(checkpoint)}`);
          }
        },
      );
    default:
      selected satisfies never;
      return panic(`Unhandled checkpoint: ${String(selected)}`);
  }
};

export type DecisionIdentifierReconciliationStep =
  | { status: "cooldown"; completedAt: string }
  | { status: "advanced"; repairs?: DecisionIdentifierRepairDiagnostic }
  | { status: "retry"; attempt: number }
  | { status: "retry-paused"; attempt: number; retryAfter: string }
  | { status: "paused"; retryAfter: string }
  | { status: "completed" };

/** Advance one bounded checkpoint page, or begin the next perpetual pass. */
type ReconcileDecisionIdentifiersStepOptions = {
  version?: BackfillVersion;
  now?: Date;
  batchSize?: number;
  citationDecisionWindow?: number;
};

export const reconcileDecisionIdentifiersStep = async (
  rootDb: CaseLawRootHandle,
  {
    version = DECISION_IDENTIFIER_RECONCILIATION_VERSION,
    now = new Date(),
    batchSize = DEFAULT_DECISION_IDENTIFIER_BACKFILL_BATCH_SIZE,
    citationDecisionWindow = DECISION_IDENTIFIER_CITATION_DECISION_WINDOW,
  }: ReconcileDecisionIdentifiersStepOptions = {},
): Promise<DecisionIdentifierReconciliationStep> => {
  await ensureCheckpoint(rootDb, version);
  const checkpoint = await withAggregateTransaction(
    rootDb,
    async (tx) => await loadCheckpoint(tx, "none", version),
  );
  if (checkpoint === null) {
    return panic(
      "Decision identifier reconciliation checkpoint was not created",
    );
  }
  if (
    checkpoint.phase === CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE
  ) {
    if (version === DECISION_IDENTIFIER_BACKFILL_VERSION) {
      return { status: "completed" };
    }
    if (
      now.getTime() - new Date(checkpoint.completedAt).getTime() <
      DECISION_IDENTIFIER_RECONCILIATION_COOLDOWN_MS
    ) {
      return { status: "cooldown", completedAt: checkpoint.completedAt };
    }
    await withAggregateTransaction(rootDb, async (tx) => {
      const locked = await loadCheckpoint(tx, "for-update", version);
      if (
        locked?.phase ===
          CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE &&
        locked.completedAt === checkpoint.completedAt
      ) {
        await resetCheckpoint(tx, {
          version,
          phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS,
          kind: "new-pass",
        });
      }
    });
  } else if (checkpoint.verificationRetryAfter !== null) {
    if (now.getTime() < new Date(checkpoint.verificationRetryAfter).getTime()) {
      return {
        status: "paused",
        retryAfter: checkpoint.verificationRetryAfter,
      };
    }
    await withAggregateTransaction(rootDb, async (tx) => {
      const locked = await loadCheckpoint(tx, "for-update", version);
      if (locked === null) {
        return;
      }
      const retryAfter = locked.verificationRetryAfter;
      if (retryAfter === null) {
        return;
      }
      if (now.getTime() < new Date(retryAfter).getTime()) {
        return;
      }
      if (
        locked.phase !==
          CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS &&
        locked.phase !== CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.CITATIONS
      ) {
        panic("Paused identifier checkpoint has an invalid phase");
      }
      await resetCheckpoint(tx, {
        version,
        phase: locked.phase,
        kind: "verification-resume",
      });
    });
  }
  const result = await runBackfillPage(rootDb, {
    batchSize: normalizeBatchSize(batchSize),
    now,
    mode: "scheduled",
    version,
    citationDecisionWindow,
  });
  switch (result.status) {
    case "completed":
      return { status: "completed" };
    case "retry":
      return result.retryAfter === null
        ? { status: "retry", attempt: result.attempt }
        : {
            status: "retry-paused",
            attempt: result.attempt,
            retryAfter: result.retryAfter,
          };
    case "progress":
      return {
        status: "advanced",
        ...(result.progress.repairs === undefined
          ? {}
          : { repairs: result.progress.repairs }),
      };
    case "phase-changed":
      return { status: "advanced" };
    case "paused":
      return result;
    default:
      result satisfies never;
      return panic("Unhandled decision identifier page result");
  }
};

/**
 * The pass the next scheduled step advances: the one-shot US rekey until it
 * completes, except while its verification retry pauses it; the perpetual
 * reconciliation otherwise.
 */
const dueDecisionIdentifierVersion = (
  rekey: BackfillCheckpoint | null,
  now: Date,
): BackfillVersion => {
  const retryAfter = rekey?.verificationRetryAfter ?? null;
  const usRekeyDue =
    rekey?.phase !== CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE &&
    (retryAfter === null ||
      now.getTime() >= Temporal.Instant.from(retryAfter).epochMilliseconds);
  return usRekeyDue
    ? DECISION_IDENTIFIER_BACKFILL_VERSION
    : DECISION_IDENTIFIER_RECONCILIATION_VERSION;
};

/** Spend the existing page budget on the one-shot US rekey before resuming the perpetual pass. */
export const reconcileNextDecisionIdentifiersStep = async (
  rootDb: CaseLawRootHandle,
  {
    now = new Date(),
    batchSize,
  }: Omit<ReconcileDecisionIdentifiersStepOptions, "version"> = {},
): Promise<DecisionIdentifierReconciliationStep> => {
  const rekey = await withAggregateTransaction(
    rootDb,
    async (tx) =>
      await loadCheckpoint(tx, "none", DECISION_IDENTIFIER_BACKFILL_VERSION),
  );
  return await reconcileDecisionIdentifiersStep(rootDb, {
    ...(batchSize === undefined ? {} : { batchSize }),
    now,
    version: dueDecisionIdentifierVersion(rekey, now),
  });
};

const DUE_CHECKPOINT_READ_TIMEOUTS = {
  statementTimeoutMs: 5000,
  lockTimeoutMs: 1000,
} as const;

/** The counters of the pass the next scheduled step advances. */
export type DueDecisionIdentifierCheckpoint = {
  version: BackfillVersion;
  phase: CaseLawDecisionIdentifierBackfillPhase;
  decisionsScanned: number;
  citationsScanned: number;
  repairedCount: number;
};

/**
 * The checkpoint the next scheduled step advances, as the scheduler's
 * backfill heartbeat reports it. Until the perpetual pass writes its first
 * page, the rekey's checkpoint stands in; null before any page of either.
 * This backfill keeps its checkpoint here rather than in the shared backfill
 * state, so the heartbeat reads it through this owner.
 */
export const readDueDecisionIdentifierCheckpoint = async (
  rootDb: CaseLawRootHandle,
  now: Date,
): Promise<DueDecisionIdentifierCheckpoint | null> =>
  await withAggregateTransaction(rootDb, async (tx) => {
    // The heartbeat waits for this read each minute: a stalled read ends
    // here, and the heartbeat reports this backfill as unreadable.
    await setSharedTransactionTimeouts(tx, DUE_CHECKPOINT_READ_TIMEOUTS);
    const rekey = await loadCheckpoint(
      tx,
      "none",
      DECISION_IDENTIFIER_BACKFILL_VERSION,
    );
    const version = dueDecisionIdentifierVersion(rekey, now);
    const due =
      version === DECISION_IDENTIFIER_BACKFILL_VERSION
        ? rekey
        : ((await loadCheckpoint(tx, "none", version)) ?? rekey);
    return due === null
      ? null
      : {
          version: due.version,
          phase: due.phase,
          decisionsScanned: due.decisionsScanned,
          citationsScanned: due.citationsScanned,
          repairedCount: due.repairedCount,
        };
  });

const normalizeBatchSize = (batchSize: number | undefined): number => {
  const normalized =
    batchSize ?? DEFAULT_DECISION_IDENTIFIER_BACKFILL_BATCH_SIZE;
  if (
    !Number.isInteger(normalized) ||
    normalized < 1 ||
    normalized > MAX_DECISION_IDENTIFIER_BACKFILL_BATCH_SIZE
  ) {
    return panic(
      `Decision identifier backfill batch size must be an integer from 1 to ${MAX_DECISION_IDENTIFIER_BACKFILL_BATCH_SIZE}`,
    );
  }
  return normalized;
};

const countPendingTypedCitations = async (
  rootDb: CaseLawRootHandle,
  version: BackfillVersion,
): Promise<number> =>
  await withAggregateTransaction(rootDb, async (tx) => {
    const row = executedRows(
      await tx.execute(sql`
      SELECT count(*) AS count FROM case_law_citations citation
      ${
        version === DECISION_IDENTIFIER_BACKFILL_VERSION
          ? sql`JOIN case_law_decisions decision ON decision.id = citation.citing_decision_id`
          : sql``
      }
      WHERE citation.identifier_type IS NOT NULL
        AND citation.resolution_status = ${CITATION_RESOLUTION_STATUS.PENDING}
      ${
        version === DECISION_IDENTIFIER_BACKFILL_VERSION
          ? sql`AND ${courtListenerUsDecisionSql}`
          : sql``
      }
    `),
    ).at(0);
    return isRecord(row)
      ? numberOf(row["count"])
      : panic("Citation drain verification returned no count");
  });

type ExactMismatchCounts = Pick<
  DecisionIdentifierBackfillGaps,
  "decisionIdentifierMismatches" | "citationIdentifierMismatches"
>;

type CursorPage<T, Cursor> = { cursor: Cursor | null; value: T };

const cursorPages = <T, Cursor>(
  readPage: (cursor: Cursor | null) => Promise<CursorPage<T, Cursor>>,
): AsyncIterable<T> => ({
  [Symbol.asyncIterator]: () => {
    let cursor: Cursor | null = null;
    let exhausted = false;
    return {
      next: async () => {
        if (exhausted) {
          return { done: true, value: undefined };
        }
        const page = await readPage(cursor);
        if (page.cursor === null) {
          exhausted = true;
        } else {
          cursor = page.cursor;
        }
        return { done: false, value: page.value };
      },
    };
  },
});

const countExactMismatches = async (
  rootDb: CaseLawRootHandle,
  batchSize: number,
  version: BackfillVersion,
): Promise<ExactMismatchCounts> => {
  let decisionIdentifierMismatches = 0;
  const decisionPages = cursorPages(
    async (cursor: string | null) =>
      await withAggregateTransaction(rootDb, async (tx) => {
        const rows = readDecisionRows(
          await tx.execute(
            decisionRowsSql({
              cursorId: cursor,
              batchSize,
              lock: false,
              version,
            }),
          ),
        );
        return {
          cursor: rows.at(-1)?.id ?? null,
          value: await decisionMismatchCount(tx, rows, version),
        };
      }),
  );
  for await (const mismatches of decisionPages) {
    decisionIdentifierMismatches += mismatches;
  }

  let citationIdentifierMismatches = 0;
  const citationPages = cursorPages(
    async (cursor: CitationCursor | null) =>
      await withAggregateTransaction(rootDb, async (tx) => {
        const { rows, next } = await readCitationPage(
          tx,
          {
            version,
            cursorId: cursor?.cursorId ?? null,
            citationCursorDecisionId: cursor?.citationCursorDecisionId ?? null,
          },
          {
            batchSize,
            lock: false,
            decisionWindow: DECISION_IDENTIFIER_CITATION_DECISION_WINDOW,
          },
        );
        return {
          cursor: next === "done" ? null : next,
          value: citationMismatchCount(rows),
        };
      }),
  );
  for await (const mismatches of citationPages) {
    citationIdentifierMismatches += mismatches;
  }
  return { decisionIdentifierMismatches, citationIdentifierMismatches };
};

/** The pass's finished US decisions, or null when its count began late. */
const passDecisionTotal = (
  checkpoint: BackfillCheckpoint | null,
): number | null => {
  if (checkpoint === null) {
    return 0;
  }
  return checkpoint.citationDecisionsWholePass
    ? checkpoint.citationDecisionsScanned
    : null;
};

export const verifyDecisionIdentifierBackfill = async (
  rootDb: CaseLawRootHandle,
  batchSize = DEFAULT_DECISION_IDENTIFIER_BACKFILL_BATCH_SIZE,
  version: BackfillVersion = DECISION_IDENTIFIER_RECONCILIATION_VERSION,
): Promise<DecisionIdentifierBackfillVerification> => {
  const normalizedBatchSize = normalizeBatchSize(batchSize);
  const { checkpoint, usSourceCompletion } = await withAggregateTransaction(
    rootDb,
    async (tx) => {
      const current = await loadCheckpoint(tx, "none", version);
      if (version !== DECISION_IDENTIFIER_BACKFILL_VERSION) {
        return { checkpoint: current, usSourceCompletion: undefined };
      }
      const completed =
        executedRows(
          await tx.execute(sql`
        SELECT 1 FROM case_law_sources
        WHERE adapter_key = ${IMPORT_SOURCE_KEYS.COURTLISTENER}
          AND decision_identifier_backfill_version = ${version}
      `),
        ).length > 0;
      return {
        checkpoint: current,
        usSourceCompletion: {
          source: IMPORT_SOURCE_KEYS.COURTLISTENER,
          status: completed ? "done" : "pending",
          decisionsScanned: current?.decisionsScanned ?? 0,
          citationsScanned: current?.citationsScanned ?? 0,
          citationDecisionsScanned: passDecisionTotal(current),
        } satisfies UsSourceCompletion,
      };
    },
  );
  const census = usSourceCompletion === undefined ? {} : { usSourceCompletion };
  const exact = await countExactMismatches(
    rootDb,
    normalizedBatchSize,
    version,
  );
  const gaps = {
    ...exact,
    pendingTypedCitations: await countPendingTypedCitations(rootDb, version),
  };
  if (checkpoint === null) {
    return { status: "backfill-required", checkpoint: null, gaps, ...census };
  }
  if (
    checkpoint.phase !== CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE
  ) {
    return { status: "backfill-running", checkpoint, gaps, ...census };
  }
  if (
    gaps.decisionIdentifierMismatches > 0 ||
    gaps.citationIdentifierMismatches > 0
  ) {
    return { status: "backfill-required", checkpoint, gaps, ...census };
  }
  return gaps.pendingTypedCitations === 0
    ? { status: "ready-for-cutover", checkpoint, gaps, ...census }
    : { status: "awaiting-resolution-drain", checkpoint, gaps, ...census };
};

const restartCompletedBackfill = async (
  rootDb: CaseLawRootHandle,
  verification: Extract<
    DecisionIdentifierBackfillVerification,
    { status: "backfill-required" }
  >,
): Promise<void> => {
  const expected = verification.checkpoint;
  if (expected === null) {
    return;
  }
  const { version } = expected;
  await rootDb.transaction(async (tx) => {
    const checkpoint = await loadCheckpoint(tx, "for-update", version);
    if (
      checkpoint?.phase !==
        CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.COMPLETE ||
      checkpoint.completedAt !== expected.completedAt
    ) {
      return;
    }
    await resetCheckpoint(tx, {
      version,
      phase:
        verification.gaps.decisionIdentifierMismatches > 0
          ? CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS
          : CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.CITATIONS,
      kind: "new-pass",
    });
  });
};

type BackfillIteration =
  | { status: "phase-changed" }
  | { status: "progress"; progress: DecisionIdentifierBackfillPageProgress }
  | {
      status: "retry";
      verification: Exclude<
        DecisionIdentifierBackfillVerification,
        { status: "ready-for-cutover" | "awaiting-resolution-drain" }
      >;
    }
  | {
      status: "complete";
      verification: DecisionIdentifierBackfillResult["verification"];
    };

const advanceBackfill = async (
  rootDb: CaseLawRootHandle,
  batchSize: number,
  version: BackfillVersion,
): Promise<BackfillIteration> => {
  const result = await runBackfillPage(rootDb, {
    batchSize,
    now: new Date(),
    mode: "operator",
    version,
    citationDecisionWindow: DECISION_IDENTIFIER_CITATION_DECISION_WINDOW,
  });
  if (result.status === "progress" || result.status === "phase-changed") {
    return result;
  }
  if (result.status === "paused") {
    return panic(
      "Operator backfill unexpectedly entered scheduler retry pause",
    );
  }
  const verification = await verifyDecisionIdentifierBackfill(
    rootDb,
    batchSize,
    version,
  );
  if (
    verification.status === "ready-for-cutover" ||
    verification.status === "awaiting-resolution-drain"
  ) {
    return { status: "complete", verification };
  }
  return { status: "retry", verification };
};

const backfillIterations = (
  rootDb: CaseLawRootHandle,
  batchSize: number,
  version: BackfillVersion,
): AsyncIterable<BackfillIteration> => ({
  [Symbol.asyncIterator]: () => ({
    next: async () => ({
      done: false,
      value: await advanceBackfill(rootDb, batchSize, version),
    }),
  }),
});

export const runDecisionIdentifierBackfill = async (
  rootDb: CaseLawRootHandle,
  {
    version = DECISION_IDENTIFIER_RECONCILIATION_VERSION,
    batchSize: requestedBatchSize,
    onProgress,
  }: DecisionIdentifierBackfillOptions = {},
): Promise<DecisionIdentifierBackfillResult> => {
  const batchSize = normalizeBatchSize(requestedBatchSize);
  await ensureCheckpoint(rootDb, version);
  const checkpoint = await rootDb.transaction(
    async (tx) => await loadCheckpoint(tx, "none", version),
  );
  if (checkpoint === null) {
    return panic("Decision identifier backfill checkpoint was not created");
  }
  let retryCount = 0;
  let phaseChangeCount = 0;
  for await (const result of backfillIterations(rootDb, batchSize, version)) {
    switch (result.status) {
      case "progress":
        phaseChangeCount = 0;
        onProgress?.({ type: "page", progress: result.progress });
        break;
      case "phase-changed":
        phaseChangeCount += 1;
        if (phaseChangeCount > MAX_DECISION_IDENTIFIER_BACKFILL_RESTARTS) {
          return panic(
            `Decision identifier backfill phase changed without progress after ${MAX_DECISION_IDENTIFIER_BACKFILL_RESTARTS} retries`,
          );
        }
        break;
      case "retry": {
        retryCount += 1;
        if (retryCount > MAX_DECISION_IDENTIFIER_BACKFILL_RESTARTS) {
          return panic(
            `Decision identifier backfill did not converge after ${MAX_DECISION_IDENTIFIER_BACKFILL_RESTARTS} retries: ${JSON.stringify({ status: result.verification.status, gaps: result.verification.gaps })}`,
          );
        }
        onProgress?.({
          type: "retry",
          attempt: retryCount,
          verification: result.verification,
        });
        if (result.verification.status === "backfill-required") {
          // db-await-in-loop: bounded restart: one checkpoint reset per retry, capped at three
          await restartCompletedBackfill(rootDb, result.verification);
        }
        break;
      }
      case "complete":
        return { status: "complete", verification: result.verification };
      default: {
        result satisfies never;
        return panic(`Unhandled result: ${String(result)}`);
      }
    }
  }
  return panic("Decision identifier backfill iterator ended before completion");
};
