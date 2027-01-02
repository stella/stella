import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";

import { US_REPORTER_JURISDICTION } from "@stll/api-contract/us-reporter-citation";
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
  citingDecisionIdentityForSource,
  decisionIdentifiersFromStoredMetadata,
  extractContextualCitationIdentities,
  normalizeDecisionIdentifierIn,
  parseDatabaseCitationSourceKey,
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
import { sameStoredCaseNumberKeySql } from "@/api/lib/case-law/case-number-match-key";
import {
  type ExclusiveCitationGraphTransaction,
  runExclusiveCitationGraphTransaction,
} from "@/api/lib/case-law/citation-graph-transaction";
import {
  CITATION_MODE,
  citationModeOf,
} from "@/api/lib/case-law/citation-mode";
import type { CitationMode } from "@/api/lib/case-law/citation-mode";
import { CITATION_RESOLUTION_STATUS } from "@/api/lib/case-law/citation-resolution-status";
import { assertCitationStorageField } from "@/api/lib/case-law/citation-storage-bounds";
import { DECISION_IDENTIFIER_BACKFILL_VERSION } from "@/api/lib/case-law/decision-identifier-backfill-version";
import { DECISION_IDENTIFIER_CLAIM } from "@/api/lib/case-law/decision-identifier-claims";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import type { DecisionResolutionWriteTransaction } from "@/api/lib/case-law/decision-resolution-write";
import type { CaseLawRootHandle } from "@/api/lib/case-law/maintenance-lane";
import {
  lockCaseLawDecisionRows,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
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
import { logger } from "@/api/lib/observability/logger";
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
  /** Identifiers the pass added or removed whose citations wait for the arrivals drain. */
  queuedCitationArrivals: number;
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
  sourceKey: string;
  caseNumber: string;
  sourceDocumentId: string | null;
  language: string;
  sectionIndex: number | null;
  sections: ReturnType<typeof readCitationContext>;
  citedCourtCountry: string | null;
  storedCitationKey: string | null;
  identifierType: string | null;
  normalizedIdentifierValue: string | null;
};

const citationRowRejectionReason = (row: unknown): string | null => {
  if (!isRecord(row)) {
    return "not-record";
  }
  if (typeof row["id"] !== "string") {
    return "invalid-id";
  }
  if (typeof row["citationText"] !== "string") {
    return "invalid-citation-text";
  }
  if (typeof row["citingDecisionId"] !== "string") {
    return "invalid-citing-decision-id";
  }
  if (typeof row["citingJurisdiction"] !== "string") {
    return "invalid-citing-jurisdiction";
  }
  if (typeof row["sourceKey"] !== "string") {
    return "invalid-source-key";
  }
  if (typeof row["caseNumber"] !== "string") {
    return "invalid-case-number";
  }
  if (
    row["sourceDocumentId"] !== null &&
    typeof row["sourceDocumentId"] !== "string"
  ) {
    return "invalid-source-document-id";
  }
  if (typeof row["language"] !== "string") {
    return "invalid-language";
  }
  if (row["sectionIndex"] !== null && typeof row["sectionIndex"] !== "number") {
    return "invalid-section-index";
  }
  if (
    (row["citedCourtCountry"] !== null &&
      typeof row["citedCourtCountry"] !== "string") ||
    (row["citationKey"] !== null && typeof row["citationKey"] !== "string") ||
    (row["identifierType"] !== null &&
      typeof row["identifierType"] !== "string") ||
    (row["normalizedIdentifierValue"] !== null &&
      typeof row["normalizedIdentifierValue"] !== "string")
  ) {
    return "invalid-nullable-field";
  }
  return null;
};

export const readCitationRows = (result: unknown): CitationRow[] => {
  const valid: CitationRow[] = [];
  const rejectedByReason = new Map<string, number>();
  let rejectedCount = 0;
  for (const row of executedRows(result)) {
    const reason = citationRowRejectionReason(row);
    if (reason !== null) {
      rejectedCount += 1;
      rejectedByReason.set(reason, (rejectedByReason.get(reason) ?? 0) + 1);
      continue;
    }
    if (
      isRecord(row) &&
      typeof row["id"] === "string" &&
      typeof row["citationText"] === "string" &&
      typeof row["citingDecisionId"] === "string" &&
      typeof row["citingJurisdiction"] === "string" &&
      typeof row["sourceKey"] === "string" &&
      typeof row["caseNumber"] === "string" &&
      (row["sourceDocumentId"] === null ||
        typeof row["sourceDocumentId"] === "string") &&
      typeof row["language"] === "string" &&
      (row["sectionIndex"] === null ||
        typeof row["sectionIndex"] === "number") &&
      (row["citedCourtCountry"] === null ||
        typeof row["citedCourtCountry"] === "string") &&
      (row["citationKey"] === null || typeof row["citationKey"] === "string") &&
      (row["identifierType"] === null ||
        typeof row["identifierType"] === "string") &&
      (row["normalizedIdentifierValue"] === null ||
        typeof row["normalizedIdentifierValue"] === "string")
    ) {
      valid.push({
        id: row["id"],
        citationText: row["citationText"],
        citingDecisionId: row["citingDecisionId"],
        citingJurisdiction: row["citingJurisdiction"],
        sourceKey: row["sourceKey"],
        caseNumber: row["caseNumber"],
        sourceDocumentId: row["sourceDocumentId"],
        language: row["language"],
        sectionIndex: row["sectionIndex"],
        sections: readCitationContext(row["sections"], row["fulltext"]),
        citedCourtCountry: row["citedCourtCountry"],
        storedCitationKey: row["citationKey"],
        identifierType: row["identifierType"],
        normalizedIdentifierValue: row["normalizedIdentifierValue"],
      });
    }
  }
  if (rejectedCount > 0) {
    logger.warn(
      "Skipped unexpected citation rows in decision identifier backfill",
      {
        rejectedCount,
        rejectedByReason: JSON.stringify(Object.fromEntries(rejectedByReason)),
      },
    );
  }
  return valid;
};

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
  /** Read only these decisions of the page. */
  among?: readonly SafeId<"caseLawDecision">[];
  version: BackfillVersion;
};

const courtListenerUsDecisionSql = sql`decision.source_id = (
  SELECT id FROM case_law_sources WHERE adapter_key = ${IMPORT_SOURCE_KEYS.COURTLISTENER}
) AND decision.country = ${US_REPORTER_JURISDICTION}`;

const decisionRowsSql = ({
  cursorId,
  batchSize,
  among,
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
  ${among === undefined ? sql`` : sql`AND decision.id = ANY(string_to_array(${among.join(",")}, ',')::uuid[])`}
  ORDER BY decision.id
  LIMIT ${batchSize}
`;

type CitationCursor = Pick<
  BackfillCheckpointBase,
  "cursorId" | "citationCursorDecisionId"
>;

/**
 * Where a pass's decisions keep their outgoing citations, which decides
 * whether it walks citations at all. The perpetual pass covers every
 * jurisdiction and walks the whole graph; the US pass covers decisions whose
 * citations only their annotations hold, so it has no citation to walk.
 */
const citationModeOfPass = (version: BackfillVersion): CitationMode => {
  switch (version) {
    case DECISION_IDENTIFIER_RECONCILIATION_VERSION:
      return CITATION_MODE.GRAPH;
    case DECISION_IDENTIFIER_BACKFILL_VERSION:
      return citationModeOf(US_REPORTER_JURISDICTION);
    default:
      version satisfies never;
      return panic("Unhandled decision identifier backfill version");
  }
};

/**
 * Where a source-scoped citation walk resumes: after a citation (`cursorId`
 * within `citationCursorDecisionId`), after a whole decision (`cursorId`
 * null), or from the start (both null).
 */
const scopedCitationLowerBoundSql = ({
  cursorId,
  citationCursorDecisionId,
}: CitationCursor) => {
  if (citationCursorDecisionId === null) {
    return cursorId === null
      ? sql``
      : panic("A scoped citation cursor names its citing decision");
  }
  return cursorId === null
    ? sql`AND citation.citing_decision_id > ${citationCursorDecisionId}::uuid`
    : sql`AND (citation.citing_decision_id, citation.id) > (${citationCursorDecisionId}::uuid, ${cursorId}::uuid)`;
};

type CitationRowsSqlOptions = CitationCursor & {
  batchSize: number;
  lock: boolean;
  version: BackfillVersion;
};

export const citationRowsSql = ({
  cursorId,
  citationCursorDecisionId,
  batchSize,
  lock,
  version,
}: CitationRowsSqlOptions) => {
  // A source-scoped pass seeks over `case_law_citations_citing_page_idx`
  // (citing decision, id); the perpetual pass walks every citation by id.
  const scoped = version === DECISION_IDENTIFIER_BACKFILL_VERSION;
  const sourceScope = scoped ? courtListenerUsDecisionSql : sql`TRUE`;
  let cursorPredicate = sql``;
  if (scoped) {
    cursorPredicate = scopedCitationLowerBoundSql({
      cursorId,
      citationCursorDecisionId,
    });
  } else if (cursorId !== null) {
    cursorPredicate = sql`AND citation.id > ${cursorId}::uuid`;
  }
  const candidateOrder = scoped
    ? sql`citation.citing_decision_id, citation.id`
    : sql`citation.id`;
  const pageOrder = scoped ? sql`citing_decision_id, id` : sql`id`;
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
           source.adapter_key AS "sourceKey", decision.case_number AS "caseNumber",
           decision.source_document_id AS "sourceDocumentId",
           decision.language, citation.section_index AS "sectionIndex",
           CASE WHEN packed.first_citation THEN decision.sections END AS sections,
           CASE WHEN packed.first_citation AND decision.sections IS NULL
                THEN decision.fulltext END AS fulltext,
           citation.cited_court_country AS "citedCourtCountry",
           citation.citation_key AS "citationKey",
           citation.identifier_type AS "identifierType",
           citation.normalized_identifier_value AS "normalizedIdentifierValue"
    FROM packed
    JOIN case_law_citations citation ON citation.id = packed.id
    JOIN case_law_decisions decision ON decision.id = packed.citing_decision_id
    JOIN case_law_sources source ON source.id = decision.source_id
    WHERE packed.page_position = 1 OR packed.used_bytes <= ${capacity}
    ORDER BY packed.page_position
    ${lock ? sql`FOR UPDATE OF citation` : sql``}
  `;
};

type CitationPageOptions = {
  batchSize: number;
  lock: boolean;
};

type CitationPage = {
  rows: CitationRow[];
  /** Where the next page starts, or `done` when no citation is left. */
  next: CitationCursor | "done";
};

/**
 * One citation page and the cursor after it. A pass whose decisions keep no
 * citation in the graph reads nothing: its walk is done before it starts.
 */
const readCitationPage = async (
  tx: Transaction,
  cursor: CitationCursor & { version: BackfillVersion },
  { batchSize, lock }: CitationPageOptions,
): Promise<CitationPage> => {
  const { version, cursorId, citationCursorDecisionId } = cursor;
  const mode = citationModeOfPass(version);
  switch (mode) {
    case CITATION_MODE.ANNOTATION_ONLY:
      return { rows: [], next: "done" };
    case CITATION_MODE.GRAPH:
      break;
    default:
      mode satisfies never;
      return panic("Unhandled citation mode");
  }
  const rows = readCitationRows(
    await tx.execute(
      citationRowsSql({
        cursorId,
        citationCursorDecisionId,
        batchSize,
        lock,
        version,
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
};

/** The phase after a pass's decision walk: its citation walk, if it has one. */
const phaseAfterDecisions = (
  version: BackfillVersion,
): RunningBackfillPhase => {
  const mode = citationModeOfPass(version);
  switch (mode) {
    case CITATION_MODE.ANNOTATION_ONLY:
      return CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.VERIFY_DECISIONS;
    case CITATION_MODE.GRAPH:
      return CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.CITATIONS;
    default:
      mode satisfies never;
      return panic("Unhandled citation mode");
  }
};

/** Whether a pass verifies citations after its decisions, or completes. */
const verifiesCitations = (version: BackfillVersion): boolean => {
  const mode = citationModeOfPass(version);
  switch (mode) {
    case CITATION_MODE.ANNOTATION_ONLY:
      return false;
    case CITATION_MODE.GRAPH:
      return true;
    default:
      mode satisfies never;
      return panic("Unhandled citation mode");
  }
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
        citations_scanned = 0, completed_at = NULL,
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
 * The `attached` and `restorable` steps of the page write, over its `page`
 * and `expected` steps: what its `restored` step stores. An active
 * attachment's declared identifiers are stored on its host with the
 * attachment's claim, as the attachment write stores them: the
 * first-observed spelling, its observation as the declaration, and nothing
 * past the stored limit (a host that could reach it keeps what it holds).
 */
const attachmentIdentifierRestorableCtes = sql`attached AS (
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
  )`;

/**
 * Inside the page's resolution write, which reopens what the rewritten
 * identities and keys answer differently, keeping links until the walk
 * answers again.
 */
const writeDecisionIdentifierPage = async (
  tx: DecisionResolutionWriteTransaction<
    ExclusiveCitationGraphTransaction<Transaction>
  >,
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
    SELECT page.decision_id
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
    RETURNING decision_id, type, normalized_value
  ), ${attachmentIdentifierRestorableCtes}, restored AS (
    INSERT INTO case_law_decision_identifiers (
      decision_id, type, value, normalized_value, declared_at,
      independent_claims
    ) SELECT decision_id, type, value, normalized_value, declared_at,
      ARRAY[]::varchar[]
    FROM restorable
    ON CONFLICT ON CONSTRAINT case_law_decision_identifiers_pk DO NOTHING
    RETURNING decision_id, type, normalized_value
  ), changed_identifiers AS (
    SELECT decision_id, type, normalized_value FROM deleted
    UNION
    SELECT decision_id, type, normalized_value FROM inserted
    UNION
    SELECT decision_id, type, normalized_value FROM restored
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
  // audit: skip — public case-law corpus backfill checkpoint; no workspace data
  await tx.execute(sql`
    UPDATE case_law_decision_identifier_backfills
    SET cursor_id = ${cursorId}::uuid,
        citation_cursor_decision_id = ${citationCursorDecisionId ?? null}::uuid,
        phase = COALESCE(${phase ?? null}::text, phase),
        decisions_scanned = COALESCE(${decisionsScanned ?? null}::bigint, decisions_scanned),
        repaired_count = repaired_count + ${repairs ?? 0},
        updated_at = clock_timestamp()
    WHERE version = ${version}
  `);
};

const projectDecisionPage = async (
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  checkpoint: RunningBackfillCheckpoint,
  { batchSize, now }: BackfillPageOptions,
): Promise<DecisionIdentifierBackfillPageProgress> => {
  const { version } = checkpoint;
  const page = { cursorId: checkpoint.cursorId, batchSize, version };
  const pageIds = readDecisionRows(await tx.execute(decisionRowsSql(page))).map(
    ({ id }) => id,
  );
  const lastId = pageIds.at(-1);
  if (lastId === undefined) {
    const nextPhase = phaseAfterDecisions(version);
    await advanceDecisionIdentifierCheckpoint(tx, {
      version,
      cursorId: null,
      phase: nextPhase,
    });
    return {
      phase: nextPhase,
      decisionsScanned: checkpoint.decisionsScanned,
      citationsScanned: checkpoint.citationsScanned,
    };
  }
  await lockCaseLawDecisionRows({
    tx,
    decisionIds: pageIds,
    strength: "no key update",
  });
  // What a writer that held one of them committed meanwhile is read here.
  const rows = readDecisionRows(
    await tx.execute(decisionRowsSql({ ...page, among: pageIds })),
  );
  const projections = rows.flatMap((row) => {
    const identifiers = identifiersForStoredDecision(row);
    return identifiers === null ? [] : [{ row, identifiers }];
  });
  let repairs: DecisionIdentifierRepairDiagnostic | undefined;
  if (projections.length > 0) {
    // Attachment claims are readable as the ingestion role only (the held
    // attachments force row security), so the page runs as that role.
    const projectedIds = projections.map(({ row }) =>
      brandPersistedCaseLawDecisionId(row.id),
    );
    const { value: rewritten } = await writeDecisionResolution(
      tx,
      projectedIds,
      async (pageTx) => {
        const ids = await asIngestionRole(
          pageTx,
          async () =>
            await writeDecisionIdentifierPage(pageTx, projections, version),
        );
        return {
          value: ids,
          written: writtenDecisions(projectedIds.map((id) => ({ id }))),
        };
      },
      { countedInputs: "kept", holderReopen: "keep-links" },
    );
    const rewrittenIds = new Set(rewritten);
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
    cursorId: lastId,
    decisionsScanned,
    repairs: repairs?.count ?? 0,
  });
  return {
    phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS,
    decisionsScanned,
    citationsScanned: checkpoint.citationsScanned,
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
      const sourceKey = parseDatabaseCitationSourceKey(
        row.sourceKey,
        "decision-identifier-backfill",
        row.citingDecisionId,
      );
      const { decisionYear, decisionNumber } = citingDecisionIdentityForSource(
        sourceKey,
        row,
      );
      citations = extractContextualCitationIdentities(row.sections, {
        country: citingJurisdiction,
        language: row.language,
        sourceKey,
        decisionYear,
        decisionNumber,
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
  tx: ExclusiveCitationGraphTransaction<Transaction>,
  checkpoint: RunningBackfillCheckpoint,
  { batchSize }: Omit<CitationPageOptions, "lock">,
): Promise<DecisionIdentifierBackfillPageProgress> => {
  const { version } = checkpoint;
  // audit: skip — rewrites derived public case-law identifiers; no workspace data
  // The page transaction owns the graph before any row locks.
  const { rows, next } = await readCitationPage(tx, checkpoint, {
    batchSize,
    lock: true,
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
  // Saved on every step, an empty one too: progress never waits on a full page.
  await tx.execute(sql`
    UPDATE case_law_decision_identifier_backfills
    SET cursor_id = ${next.cursorId}::uuid,
        citation_cursor_decision_id = ${next.citationCursorDecisionId}::uuid,
        citations_scanned = ${citationsScanned},
        repaired_count = repaired_count + ${repaired},
        first_typed_citation_count = first_typed_citation_count + ${firstTyped},
        updated_at = clock_timestamp()
    WHERE version = ${version}
  `);
  return {
    phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.CITATIONS,
    decisionsScanned: checkpoint.decisionsScanned,
    citationsScanned,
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
        row.storedCitationKey !== expected.citationKey)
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
        version,
      }),
    ),
  );
  const last = rows.at(-1);
  if (last === undefined) {
    if (!verifiesCitations(version)) {
      return await completeBackfill(tx, version);
    }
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
    },
  };
};

const verifyCitationPage = async (
  tx: Transaction,
  checkpoint: RunningBackfillCheckpoint,
  { batchSize }: Omit<CitationPageOptions, "lock">,
): Promise<VerificationPageResult | { status: "completed" }> => {
  const { version } = checkpoint;
  const { rows, next } = await readCitationPage(tx, checkpoint, {
    batchSize,
    lock: false,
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
  { batchSize, now, mode, version }: RunBackfillPageOptions,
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
      return await runExclusiveCitationGraphTransaction(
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
              return await verifyCitationPage(tx, checkpoint, { batchSize });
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
};

export const reconcileDecisionIdentifiersStep = async (
  rootDb: CaseLawRootHandle,
  {
    version = DECISION_IDENTIFIER_RECONCILIATION_VERSION,
    now = new Date(),
    batchSize = DEFAULT_DECISION_IDENTIFIER_BACKFILL_BATCH_SIZE,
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

/**
 * Arrivals the pass queued and the drain has not taken yet: the citations
 * they reopen have not been answered again. The US pass counts only US
 * arrivals, so no other jurisdiction's queue holds its cutover.
 */
/**
 * What the resolver still has to drain: typed citations left pending, and
 * queued arrivals that may reopen more. One statement, so both are read in
 * one snapshot: read apart, a drain between them could take an arrival after
 * the pending count and leave the rows it reopened uncounted.
 */
const countResolutionDrainGaps = async (
  rootDb: CaseLawRootHandle,
  version: BackfillVersion,
): Promise<{ pendingTypedCitations: number; queuedCitationArrivals: number }> =>
  await withAggregateTransaction(rootDb, async (tx) => {
    const usOnly = version === DECISION_IDENTIFIER_BACKFILL_VERSION;
    // The queue forces row security and admits only the ingestion role: read
    // as the owner it would count nothing and pass the verdict. Pending rows
    // are counted for every pass, the annotation-only one included: rows an
    // older writer stored under its decisions still drain through the
    // resolver.
    const row = executedRows(
      await asIngestionRole(
        tx,
        async () =>
          await tx.execute(sql`
      SELECT (
               SELECT count(*) FROM case_law_citation_arrivals arrival
               ${
                 usOnly
                   ? sql`WHERE arrival.jurisdiction = ${US_REPORTER_JURISDICTION}`
                   : sql``
               }
             ) AS queued,
             (
               SELECT count(*) FROM case_law_citations citation
               ${
                 usOnly
                   ? sql`JOIN case_law_decisions decision ON decision.id = citation.citing_decision_id`
                   : sql``
               }
               WHERE citation.identifier_type IS NOT NULL
                 AND citation.resolution_status = ${CITATION_RESOLUTION_STATUS.PENDING}
               ${usOnly ? sql`AND ${courtListenerUsDecisionSql}` : sql``}
             ) AS pending
    `),
      ),
    ).at(0);
    return isRecord(row)
      ? {
          pendingTypedCitations: numberOf(row["pending"]),
          queuedCitationArrivals: numberOf(row["queued"]),
        }
      : panic("Citation drain verification returned no counts");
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
          { batchSize, lock: false },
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
    ...(await countResolutionDrainGaps(rootDb, version)),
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
  return gaps.pendingTypedCitations === 0 && gaps.queuedCitationArrivals === 0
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
