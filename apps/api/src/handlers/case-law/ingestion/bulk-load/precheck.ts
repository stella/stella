import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import {
  CASE_LAW_BULK_LOAD_SOURCE_DOCUMENT_ID_LENGTH,
  type CaseLawBulkLoadExceptionKind,
  caseLawDecisionAliases,
  caseLawDecisionAliasMovedIdentities,
  caseLawDecisionRetiredSlugs,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS,
  caseLawDecisionSlugLadder,
} from "@/api/handlers/case-law/decisions/slug";
import type { ChunkGrant } from "@/api/handlers/case-law/ingestion/bulk-load/chunk-governor";
import {
  type BulkRecordOverflow,
  bulkRecordOverflows,
} from "@/api/handlers/case-law/ingestion/bulk-load/record-fit";
import { BulkLoadRefusedError } from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import type { BulkDecisionRecord } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { SETTLED_DECISION_CHUNK_MAX } from "@/api/handlers/case-law/ingestion/pipeline/settled-decision-writer";
import type { SafeId } from "@/api/lib/branded-types";
import { characterCount } from "@/api/lib/db/column-width";
import { executedRows } from "@/api/lib/db/executed-rows";

/** One decision line of a shard, by its line number in the decisions file. */
export type BulkChunkRecord = { line: number; record: BulkDecisionRecord };

/** What already holds a key the record would write. */
type BulkHeldKeyKind = Extract<
  CaseLawBulkLoadExceptionKind,
  | "stored"
  | "redacted"
  | "identity-reserved"
  | "identity-retired"
  | "identity-legacy"
  | "slugs-exhausted"
>;

type BulkPrecheckException = { line: number; sourceDocumentId: string } & (
  | { kind: BulkHeldKeyKind }
  | {
      /** The record's text does not fit the rows it would write. */
      kind: "field-overlong";
      overflows: readonly BulkRecordOverflow[];
    }
);

/** The pre-check's kinds. */
export type BulkPrecheckExceptionKind = BulkPrecheckException["kind"];

export type BulkPrecheck = {
  /** In line order: the records no stored key holds off and whose text fits. */
  loadable: BulkChunkRecord[];
  /** In line order: the records left to the online path, and why. */
  exceptions: BulkPrecheckException[];
};

const PRECHECK_ROW = v.strictObject({
  sourceDocumentId: v.string(),
  stored: v.boolean(),
  redacted: v.boolean(),
  reserved: v.boolean(),
  reservedRetired: v.boolean(),
  reservedStored: v.boolean(),
  reservedRedacted: v.boolean(),
  legacy: v.boolean(),
  slugsTaken: v.pipe(v.number(), v.integer(), v.minValue(0)),
});
type PrecheckRow = v.InferOutput<typeof PRECHECK_ROW>;

/**
 * What holds each record off, decided in this order: a row of the source
 * already stores its publisher document (redacted or not); the document's
 * identity is reserved for a decision that is retired (an alias names it, or
 * a link moved the identity off its retired decision),
 * stored under another of its publisher ids (redacted or not), or not stored
 * at all (a reservation the online path completes or a decision it removed);
 * a row of the source stored before its publisher ids were known holds the
 * record's docket, which the online path may prove is this document and adopt;
 * or every slug of its ladder is taken. None of these is the loader's to
 * settle.
 */
const heldKeyKindOf = (row: PrecheckRow): BulkHeldKeyKind | null => {
  if (row.stored) {
    return row.redacted ? "redacted" : "stored";
  }
  if (row.reserved) {
    if (row.reservedRetired) {
      return "identity-retired";
    }
    if (row.reservedStored) {
      return row.reservedRedacted ? "redacted" : "stored";
    }
    return "identity-reserved";
  }
  if (row.legacy) {
    return "identity-legacy";
  }
  return row.slugsTaken === CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.length
    ? "slugs-exhausted"
    : null;
};

const refused = (message: string) =>
  Result.err(
    new BulkLoadRefusedError({ message, refusal: { type: "chunk-invalid" } }),
  );

/**
 * Check a chunk of new decisions against every key already stored, in one
 * statement: the publisher document's row (`source_id, source_document_id`),
 * its reserved identity and whether that identity's decision is retired or
 * stored, and the decision's slug ladder. Read-only; the loader runs it
 * before a chunk outside any lock and again inside the chunk's gate
 * transaction, where its answer holds until commit.
 *
 * A record has no fallback identity (the contract admits only
 * publisher-identified rows) and the table has no unique host key, so these
 * are every unique key a new row takes but its id and its slug's position on
 * the ladder, which the settled writer decides. Slugs two records of one
 * chunk share are the writer's ladder too. The identities the online path
 * resolves beyond these (stated ECLIs, publisher id aliases, attachment to
 * another source's decision) are refused per adapter by admission. A legacy
 * row is matched by the record's stored docket only, the one a publisher-id
 * adapter's rows keep.
 *
 * A record nothing holds off is an exception too when its text does not fit
 * the rows it would write (`bulkRecordOverflows`): the insert would fail the
 * chunk for it.
 *
 * Refuses the chunk, never a record, when the records break what the writer
 * takes: another source's adapter or jurisdiction, one publisher document
 * twice, a publisher id no row stores, or more records than one statement
 * binds.
 */
export const precheckBulkChunkTx = async (
  tx: Pick<Transaction, "execute">,
  {
    sourceId,
    adapterKey,
    jurisdiction,
    records,
    grant,
  }: {
    sourceId: SafeId<"caseLawSource">;
    adapterKey: string;
    jurisdiction: string;
    records: readonly BulkChunkRecord[];
    grant: ChunkGrant;
  },
): Promise<Result<BulkPrecheck, BulkLoadRefusedError>> => {
  grant.assertCovers(records.length);
  if (records.length > SETTLED_DECISION_CHUNK_MAX) {
    return refused(
      `A chunk of ${records.length} decisions exceeds ${SETTLED_DECISION_CHUNK_MAX}`,
    );
  }
  const foreign = records.find(
    ({ record }) =>
      record.sourceKey !== adapterKey || record.row.country !== jurisdiction,
  );
  if (foreign !== undefined) {
    return refused(
      `Line ${foreign.line} is a ${foreign.record.sourceKey} decision of ${foreign.record.row.country}, not ${adapterKey} of ${jurisdiction}`,
    );
  }
  const documents = records.map(({ record }) => record.sourceDocumentId);
  if (new Set(documents).size !== documents.length) {
    return refused("A chunk names one publisher document twice");
  }
  const overlong = records.find(
    ({ record }) =>
      characterCount(record.sourceDocumentId) >
      CASE_LAW_BULK_LOAD_SOURCE_DOCUMENT_ID_LENGTH,
  );
  if (overlong !== undefined) {
    return refused(
      `Line ${overlong.line} names a publisher id longer than the ${CASE_LAW_BULK_LOAD_SOURCE_DOCUMENT_ID_LENGTH} characters a decision row stores`,
    );
  }
  if (records.length === 0) {
    return Result.ok({ loadable: [], exceptions: [] });
  }
  const input = JSON.stringify(
    records.map(({ record }) => {
      const ladder = caseLawDecisionSlugLadder({
        sourceId,
        caseNumber: record.row.caseNumber,
        identity: {
          type: "document",
          sourceDocumentId: record.sourceDocumentId,
        },
      });
      return {
        document: record.sourceDocumentId,
        language: record.row.language,
        case_number: record.row.caseNumber,
        slugs: CASE_LAW_DECISION_SLUG_ALLOCATION_ATTEMPTS.map(ladder),
      };
    }),
  );
  const decisions = caseLawDecisions;
  const identities = caseLawDecisionSourceIdentities;
  const aliases = caseLawDecisionAliases;
  const retiredSlugs = caseLawDecisionRetiredSlugs;
  const moved = caseLawDecisionAliasMovedIdentities;
  const result = await tx.execute(
    // sql-perf-allow: index case_law_decisions_slug_uidx, case_law_decision_retired_slugs_pkey and case_law_decisions_source_docket_cohort_idx, bounded by five slugs and one docket per record
    sql`
    WITH input AS (
      SELECT i.document, i.language, i.case_number, i.slugs
        FROM jsonb_to_recordset(${input}::text::jsonb)
          AS i(document text, language text, case_number text, slugs text[])
    )
    SELECT input.document AS "sourceDocumentId",
           stored.id IS NOT NULL AS "stored",
           stored.redacted_at IS NOT NULL AS "redacted",
           reserved.decision_id IS NOT NULL AS "reserved",
           (
             EXISTS (
               SELECT 1 FROM ${aliases}
                WHERE ${aliases.retiredDecisionId} = reserved.decision_id
             )
             -- A link moves the retired decision's identities to the one that
             -- stays; the document's own decision is the retired one.
             OR EXISTS (
               SELECT 1 FROM ${aliases} AS linked
                 JOIN ${moved}
                   ON ${moved.retiredDecisionId} = linked.retired_decision_id
                WHERE linked.canonical_decision_id = reserved.decision_id
                  AND ${moved.sourceId} = ${sourceId}
                  AND ${moved.sourceDocumentId} = input.document
             )
           ) AS "reservedRetired",
           held.id IS NOT NULL AS "reservedStored",
           held.redacted_at IS NOT NULL AS "reservedRedacted",
           EXISTS (
             SELECT 1 FROM ${decisions} AS legacy
              WHERE legacy.source_id = ${sourceId}
                AND legacy.language = input.language
                AND legacy.case_number = input.case_number
                AND legacy.source_document_id IS NULL
           ) AS "legacy",
           (
             (SELECT count(*) FROM ${decisions} AS slugged
               WHERE slugged.slug = ANY(input.slugs))
             -- A slug another decision gave up is taken too; no slug is both.
             + (SELECT count(*) FROM ${retiredSlugs} AS given_up
               WHERE given_up.slug = ANY(input.slugs))
           )::int AS "slugsTaken"
      FROM input
      LEFT JOIN ${decisions} AS stored
        ON stored.source_id = ${sourceId}
       AND stored.source_document_id = input.document
      LEFT JOIN ${identities} AS reserved
        ON reserved.source_id = ${sourceId}
       AND reserved.source_document_id = input.document
      LEFT JOIN ${decisions} AS held
        ON held.id = reserved.decision_id
  `,
  );
  const kinds = new Map(
    executedRows(result).map((raw) => {
      const row = v.parse(PRECHECK_ROW, raw);
      return [row.sourceDocumentId, heldKeyKindOf(row)] as const;
    }),
  );
  const loadable: BulkChunkRecord[] = [];
  const exceptions: BulkPrecheckException[] = [];
  for (const entry of records) {
    const kind = kinds.get(entry.record.sourceDocumentId);
    if (kind === undefined) {
      return panic(`The pre-check returned no answer for line ${entry.line}`);
    }
    const { line, record } = entry;
    const { sourceDocumentId } = record;
    if (kind !== null) {
      exceptions.push({ line, sourceDocumentId, kind });
      continue;
    }
    const overflows = bulkRecordOverflows(record);
    if (overflows.length > 0) {
      exceptions.push({
        line,
        sourceDocumentId,
        kind: "field-overlong",
        overflows,
      });
      continue;
    }
    loadable.push(entry);
  }
  return Result.ok({ loadable, exceptions });
};
