import { panic, Result } from "better-result";
import { and, asc, eq, gt, notExists, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { union } from "drizzle-orm/pg-core";

import { mapWithConcurrency } from "@stll/concurrency";

import { CorpusSchemaLaneUnavailableError } from "@/api/db/corpus-schema-lane";
import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUS,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSearchBackfillFailures,
  caseLawSearchDocumentPreviewPassages,
  caseLawSearchDocuments,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { resolveLocalFtsConfig } from "@/api/lib/case-law/local-case-law-config";
import { publishedCaseLawDecisionFor } from "@/api/lib/case-law/published-decisions-sql";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { lockCaseLawDecisionRows } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { errorSystemFields, errorTag } from "@/api/lib/errors/utils";
import {
  setCorpusBackfillStatementTimeout,
  withDedicatedCorpusBackfillDb,
} from "@/api/lib/legal-search/backfill-statement-timeout";
import {
  caseLawSearchableText,
  caseLawSearchTitle,
  sectionsToPlainText,
} from "@/api/lib/legal-search/case-law-searchable-text";
import { maintainsPgFtsProjection } from "@/api/lib/legal-search/pg-fts-projection";
import { writeProjectionWithinTsvectorCeiling } from "@/api/lib/legal-search/tsvector-bounds";
import type { LegalSearchEngine } from "@/api/lib/legal-search/types";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { logger } from "@/api/lib/observability/logger";
import {
  isPgError,
  isTransientPgConnectionError,
  PG_ERROR,
  pgErrorFields,
} from "@/api/lib/pg-error";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import {
  buildSearchPreviewPassages,
  buildSearchPreviewPassageSelect,
} from "@/api/lib/search/preview-passages";

const SEARCH_INDEX_CONCURRENCY = 4;
const SEARCH_BACKFILL_RETRY_DELAYS_MS = [60_000, 5 * 60_000] as const;
const SEARCH_BACKFILL_MAX_ATTEMPTS = SEARCH_BACKFILL_RETRY_DELAYS_MS.length + 1;
const SEARCH_BACKFILL_PARKED_TTL_MS = 24 * 60 * 60_000;
const SEARCH_BACKFILL_DEDUPE_WINDOW_MS = 30_000;
const ERROR_CLASS_MAX_LENGTH = 80;

// Column to column in Postgres, at full timestamptz precision.
const matchingSearchBackfillSourceVersion = sql`${caseLawSearchBackfillFailures.sourceUpdatedAt}::timestamptz = ${publishedCaseLawDecisions.updatedAt}::timestamptz`;

// A marker is only authoritative for the source version that failed. The
// decision PK probe excludes cooling and parked work without walking the
// failure table ahead of the created-at candidate index.
const eligibleSearchBackfillDecision = sql`${publishedCaseLawDecisions.textWithdrawnAt} IS NULL AND NOT EXISTS (
  SELECT 1 FROM ${caseLawSearchBackfillFailures}
  WHERE ${caseLawSearchBackfillFailures.decisionId} = ${publishedCaseLawDecisions.id}
    AND ${matchingSearchBackfillSourceVersion}
    AND (
      (${caseLawSearchBackfillFailures.status} = ${CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUS.PARKED}
        AND ${caseLawSearchBackfillFailures.lastFailedAt} >
          now() - (${SEARCH_BACKFILL_PARKED_TTL_MS}::bigint * interval '1 millisecond'))
      OR ${caseLawSearchBackfillFailures.nextEligibleAt} > now()
    )
)`;

type SearchBackfillFailure = {
  decisionId: SafeId<"caseLawDecision">;
  sourceUpdatedAt: string;
  error: unknown;
};

type SearchBackfillDisposition =
  | { type: "cooldown"; attempts: number }
  | { type: "parked"; attempts: number }
  | { type: "transient"; attempts: number }
  | { type: "superseded" };

const transientSearchBackfillError = (error: unknown): boolean =>
  error instanceof CorpusSchemaLaneUnavailableError ||
  isTransientPgConnectionError(error) ||
  [
    PG_ERROR.LOCK_NOT_AVAILABLE,
    PG_ERROR.QUERY_CANCELED,
    PG_ERROR.DEADLOCK_DETECTED,
    PG_ERROR.SERIALIZATION_FAILURE,
  ].some((code) => isPgError(error, code));

const settleBackfillError = async (
  scopedDb: ScopedDb,
  { decisionId, sourceUpdatedAt, error }: SearchBackfillFailure,
) => {
  if (isPgError(error, PG_ERROR.CASE_LAW_MARKED_DECISION)) {
    return;
  }
  const retry = await recordSearchBackfillFailure(scopedDb, {
    decisionId,
    sourceUpdatedAt,
    error,
  });
  captureError(
    error,
    handlerErrorContext("legalsearch.indexRow.indexed_error", {
      decisionId,
      step: "backfillSearchIndex",
    }),
  );
  logger.error("case_law.search_index.backfill_failed", {
    decisionId,
    retry: retry.type,
    ...("attempts" in retry ? { attempts: retry.attempts } : {}),
    ...errorSystemFields(error),
    ...pgErrorFields(error),
  });
};

export const recordSearchBackfillFailure = async (
  scopedDb: ScopedDb,
  { decisionId, sourceUpdatedAt, error }: SearchBackfillFailure,
): Promise<SearchBackfillDisposition> => {
  const transient = transientSearchBackfillError(error);
  const sameSource = sql`failure.source_updated_at = EXCLUDED.source_updated_at`;
  const sameEpisode = sql`(${sameSource} AND failure.last_failed_at >
    now() - (${SEARCH_BACKFILL_PARKED_TTL_MS}::bigint * interval '1 millisecond'))`;
  const duplicate = sql`(${sameEpisode} AND failure.last_failed_at >
    now() - (${SEARCH_BACKFILL_DEDUPE_WINDOW_MS}::bigint * interval '1 millisecond'))`;
  const nextAttempts = transient
    ? sql`CASE WHEN ${sameEpisode} THEN failure.attempt_count ELSE 0 END`
    : sql`CASE
        WHEN ${duplicate} THEN failure.attempt_count
        WHEN ${sameEpisode}
          THEN LEAST(failure.attempt_count + 1, ${SEARCH_BACKFILL_MAX_ATTEMPTS})
        ELSE 1 END`;
  const nextEligibleAt = sql`CASE
    WHEN ${duplicate} AND NOT ${transient} THEN failure.next_eligible_at
    WHEN ${nextAttempts} >= ${SEARCH_BACKFILL_MAX_ATTEMPTS} THEN NULL
    WHEN ${transient}
      THEN now() + (${SEARCH_BACKFILL_RETRY_DELAYS_MS[0]}::bigint * interval '1 millisecond')
    WHEN ${nextAttempts} = 1
      THEN now() + (${SEARCH_BACKFILL_RETRY_DELAYS_MS[0]}::bigint * interval '1 millisecond')
    ELSE now() + (${SEARCH_BACKFILL_RETRY_DELAYS_MS[1]}::bigint * interval '1 millisecond')
  END`;
  const errorClass = errorTag(error).slice(0, ERROR_CLASS_MAX_LENGTH);
  const row = await scopedDb(async (tx) => {
    // The success writer holds FOR SHARE through the projection and marker
    // delete. This lock serializes that commit with overlapping failures.
    await lockCaseLawDecisionRows({ tx, decisionIds: [decisionId] });
    const current = (
      await tx
        .select({
          id: caseLawDecisions.id,
        })
        .from(caseLawDecisions)
        .innerJoin(
          caseLawSources,
          eq(caseLawSources.id, caseLawDecisions.sourceId),
        )
        .where(
          and(
            eq(caseLawDecisions.id, decisionId),
            sql`${caseLawDecisions.updatedAt} = ${sourceUpdatedAt}::timestamptz`,
            redistributableCaseLawSource,
            publishedCaseLawDecisionFor(caseLawDecisions),
            sql`${caseLawDecisions.textWithdrawnAt} IS NULL`,
          ),
        )
        .limit(1)
    ).at(0);
    if (!current) {
      return undefined;
    }
    const currentProjection = await tx
      .select({ id: caseLawSearchDocuments.decisionId })
      .from(caseLawSearchDocuments)
      .innerJoin(
        caseLawSearchDocumentPreviewPassages,
        and(
          eq(
            caseLawSearchDocumentPreviewPassages.decisionId,
            caseLawSearchDocuments.decisionId,
          ),
          eq(
            caseLawSearchDocumentPreviewPassages.generation,
            caseLawSearchDocuments.previewGeneration,
          ),
        ),
      )
      .where(
        and(
          eq(caseLawSearchDocuments.decisionId, decisionId),
          sql`${caseLawSearchDocuments.updatedAt} >= ${sourceUpdatedAt}::timestamptz`,
        ),
      )
      .limit(1);
    if (currentProjection.length > 0) {
      return undefined;
    }
    // audit: skip — durable retry state for a derived public search projection
    return executedRows(
      await tx.execute(sql`INSERT INTO case_law_search_backfill_failures AS failure (
        decision_id, source_updated_at, attempt_count, last_error_class,
        status, next_eligible_at, last_failed_at
      )
      SELECT
        decision.id, decision.updated_at, ${transient ? 0 : 1}, ${errorClass},
        ${CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUS.COOLDOWN},
        now() + (${SEARCH_BACKFILL_RETRY_DELAYS_MS[0]}::bigint * interval '1 millisecond'),
        now()
      FROM case_law_published_decisions AS decision
      WHERE decision.id = ${decisionId}
        AND decision.updated_at = ${sourceUpdatedAt}::timestamptz
      ON CONFLICT (decision_id) DO UPDATE SET
        source_updated_at = EXCLUDED.source_updated_at,
        attempt_count = ${nextAttempts},
        last_error_class = CASE
          WHEN ${duplicate} AND NOT ${transient}
            THEN failure.last_error_class
          ELSE EXCLUDED.last_error_class END,
        status = CASE
          -- First, so the status always agrees with next_eligible_at, which
          -- is NULL exactly here: a transient failure keeps a parked row parked.
          WHEN ${nextAttempts} >= ${SEARCH_BACKFILL_MAX_ATTEMPTS}
            THEN ${CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUS.PARKED}
          WHEN ${transient}
            THEN ${CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUS.COOLDOWN}
          WHEN ${duplicate} THEN failure.status
          ELSE ${CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUS.COOLDOWN}
        END,
        next_eligible_at = ${nextEligibleAt},
        last_failed_at = CASE
          WHEN ${duplicate} AND NOT ${transient}
            THEN failure.last_failed_at
          ELSE now() END
      RETURNING attempt_count, status`),
    ).at(0);
  });
  if (row === undefined) {
    return { type: "superseded" };
  }
  if (
    typeof row !== "object" ||
    row === null ||
    !("attempt_count" in row) ||
    typeof row.attempt_count !== "number" ||
    !("status" in row)
  ) {
    return panic("Search backfill failure record is malformed");
  }
  switch (row.status) {
    case CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUS.COOLDOWN:
      return {
        type: transient ? "transient" : "cooldown",
        attempts: row.attempt_count,
      };
    case CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUS.PARKED:
      return { type: "parked", attempts: row.attempt_count };
    default:
      return panic("Search backfill failure status is unknown");
  }
};

type ProjectionWriteScope =
  | { type: "shared"; scopedDb: ScopedDb }
  | { type: "dedicated"; scopedDb: ScopedDb };

type CaseLawSearchIndexDependencies = {
  resolveConfig: typeof resolveLocalFtsConfig;
  /** The search provider, `LEGAL_SEARCH_PROVIDER` when absent. */
  provider?: LegalSearchEngine;
};

const DEFAULT_DEPENDENCIES: CaseLawSearchIndexDependencies = {
  resolveConfig: resolveLocalFtsConfig,
};

/**
 * Upsert a decision into the `case_law_search_documents` table,
 * computing the tsvector with the language-appropriate regconfig
 * from the `case_law_fts_configs` table.
 *
 * Mirrors the pattern from `lib/search/index-entity.ts` but
 * operates on the global (no tenant column) search table.
 *
 * Under a provider that does not search the table this writes nothing; the
 * removals below stay unconditional, so a copy can always be erased.
 */
export const indexDecision = async (
  decisionId: SafeId<"caseLawDecision">,
  scopedDb: ScopedDb,
  {
    provider,
    resolveConfig,
  }: CaseLawSearchIndexDependencies = DEFAULT_DEPENDENCIES,
  writeScope?: ProjectionWriteScope,
): Promise<Result<void, unknown>> => {
  if (!maintainsPgFtsProjection(provider)) {
    return Result.ok(undefined);
  }
  const projectionWriteScope =
    writeScope ??
    ({ type: "shared", scopedDb } as const satisfies ProjectionWriteScope);
  const [decision] = await scopedDb((tx) =>
    tx
      .select({
        id: publishedCaseLawDecisions.id,
        caseNumber: publishedCaseLawDecisions.caseNumber,
        ecli: publishedCaseLawDecisions.ecli,
        identifiers: sql<string[]>`ARRAY(
          SELECT identifier.value
          FROM ${caseLawDecisionIdentifiers} identifier
          WHERE identifier.decision_id = ${publishedCaseLawDecisions.id}
          ORDER BY identifier.type, identifier.value
        )`,
        court: publishedCaseLawDecisions.court,
        language: publishedCaseLawDecisions.language,
        fulltext: publishedCaseLawDecisions.fulltext,
        sections: publishedCaseLawDecisions.sections,
      })
      .from(publishedCaseLawDecisions)
      .innerJoin(
        caseLawSources,
        eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
      )
      .where(
        and(
          eq(publishedCaseLawDecisions.id, decisionId),
          sql`${publishedCaseLawDecisions.textWithdrawnAt} IS NULL`,
          redistributableCaseLawSource,
        ),
      )
      .limit(1),
  );

  if (!decision) {
    // Deleted, gated by source policy, or listing-only: drop any stale
    // projection row. The three probes below carry the same gate, so a row
    // this one refuses is not handed back on the next backfill pass.
    await removeDecisionFromIndex(decisionId, scopedDb);
    return Result.ok(undefined);
  }

  const title = caseLawSearchTitle(decision);
  const bodyText =
    decision.fulltext ??
    // SAFETY: sections is typed as unknown in Drizzle's JSONB
    // column but is always DecisionSection[] | null when set
    // by the ingestion pipeline (segmenter.ts).
    sectionsToPlainText(decision.sections);

  const searchableText = caseLawSearchableText({ ...decision, text: bodyText });

  const fts = await resolveConfig(decision.language);

  const previewGeneration = Bun.randomUUIDv7();
  const previewPassages = buildSearchPreviewPassages(title, searchableText);

  const writeProjection = async (indexedText: string): Promise<void> => {
    const textExpr = fts.useUnaccent
      ? sql`unaccent(arabic_normalize(coalesce(${title}, '') || ' ' || coalesce(${indexedText}, '')))`
      : sql`arabic_normalize(coalesce(${title}, '') || ' ' || coalesce(${indexedText}, ''))`;
    const tsvExpr = sql`to_tsvector(${fts.regconfig}, ${textExpr})`;

    await projectionWriteScope.scopedDb(async (tx) => {
      if (projectionWriteScope.type === "shared") {
        await setCorpusBackfillStatementTimeout(tx);
      }
      await lockCaseLawDecisionRows({
        tx,
        decisionIds: [decision.id],
        strength: "share",
      });
      const writableDecision = await tx
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(
          and(
            eq(caseLawDecisions.id, decision.id),
            publishedCaseLawDecisionFor(caseLawDecisions),
            sql`${caseLawDecisions.textWithdrawnAt} IS NULL`,
          ),
        )
        .limit(1);
      if (!writableDecision.at(0)) {
        // audit: skip — search index maintenance; rebuilds derived state
        await tx
          .delete(caseLawSearchDocuments)
          .where(eq(caseLawSearchDocuments.decisionId, decision.id));
        await tx
          .delete(caseLawSearchBackfillFailures)
          .where(eq(caseLawSearchBackfillFailures.decisionId, decision.id));
        return;
      }
      await tx.execute(sql`
    INSERT INTO case_law_search_documents (
      decision_id, title, searchable_text,
      language, regconfig, updated_at, tsv
    ) VALUES (
      ${decision.id},
      ${title},
      ${indexedText},
      ${decision.language},
      ${fts.regconfig},
      now(),
      ${tsvExpr}
    )
    ON CONFLICT (decision_id) DO UPDATE SET
      title = EXCLUDED.title,
      searchable_text = EXCLUDED.searchable_text,
      language = EXCLUDED.language,
      regconfig = EXCLUDED.regconfig,
      updated_at = EXCLUDED.updated_at,
      tsv = EXCLUDED.tsv
  `);
      await tx.execute(sql`
      DELETE FROM case_law_search_document_preview_passages
      WHERE decision_id = ${decision.id}
    `);
      await tx.execute(sql`
      INSERT INTO case_law_search_document_preview_passages (
        decision_id, generation, ordinal, content, tsv
      ) ${buildSearchPreviewPassageSelect({
        generation: previewGeneration,
        leadingValues: [sql`${decision.id}`],
        passages: previewPassages,
        regconfig: sql`${fts.regconfig}`,
        useUnaccent: fts.useUnaccent,
      })}
    `);
      await tx.execute(sql`
      UPDATE case_law_search_documents
      SET preview_generation = ${previewGeneration}::uuid
      WHERE decision_id = ${decision.id}
    `);
      // audit: skip — a successful derived projection clears its retry state
      await tx
        .delete(caseLawSearchBackfillFailures)
        .where(eq(caseLawSearchBackfillFailures.decisionId, decision.id));
    });
  };

  // Preview passages are cut from the whole text before the bound applies: each
  // passage projects into its own small vector, so they never reach the ceiling.
  const projection = await writeProjectionWithinTsvectorCeiling(
    searchableText,
    writeProjection,
  );
  if (Result.isError(projection)) {
    if (
      projectionWriteScope.type === "shared" &&
      isPgError(projection.error, PG_ERROR.CASE_LAW_MARKED_DECISION)
    ) {
      return Result.ok(undefined);
    }
    return Result.err(projection.error);
  }
  if (projection.value.bounded) {
    logger.warn("case_law.search_index.tsvector_bounded", {
      decisionId: decision.id,
      "case_law.searchable_text_bytes": Buffer.byteLength(searchableText),
      "case_law.indexed_text_bytes": Buffer.byteLength(
        projection.value.indexedText,
      ),
      ...pgErrorFields(projection.value.cause),
    });
  }
  return Result.ok(undefined);
};

/**
 * Index decisions that are missing from or stale in the search
 * table. Runs as a background loop in the ingestion daemon so
 * the tsvector computation doesn't block the insert path.
 *
 * Returns how many decisions the probe found and how many of them
 * indexed successfully; the caller schedules its next poll off `found`
 * (an all-failing batch is pending work, not an idle projection).
 */
type SearchIndexBackfillResult = {
  found: number;
  indexed: number;
  parked: { type: "parked"; count: number };
};

export const backfillSearchIndex = async (
  scopedDb: ScopedDb,
  batchSize: number,
  dependencies: CaseLawSearchIndexDependencies = DEFAULT_DEPENDENCIES,
  withProjectionDb: typeof withDedicatedCorpusBackfillDb = withDedicatedCorpusBackfillDb,
): Promise<SearchIndexBackfillResult> => {
  if (!maintainsPgFtsProjection(dependencies.provider)) {
    return { found: 0, indexed: 0, parked: { type: "parked", count: 0 } };
  }
  // Find decisions that need (re)indexing. ASC order clears the backlog in
  // insertion order; the failure marker lets later rows pass a cooling or
  // parked decision.
  //
  // Split into two queries because Postgres' planner can't use
  // any index for `LEFT JOIN ... WHERE x IS NULL OR y > z` — the
  // OR forces a sequential scan, which timed out hourly once most
  // decisions were already indexed. Each branch below uses its
  // own efficient plan:
  //   - missing: NOT EXISTS scans created_at_idx and probes the
  //     search_documents PK per row, stopping at LIMIT.
  //   - stale: timestamp drift and missing previews have separate
  //     candidate reads; UNION removes IDs selected by both.
  //
  // Reserve a quarter of the batch for stale so re-indexing of
  // updated decisions can't be starved by a sustained backlog of
  // missing-doc inserts.
  const staleReserved = Math.max(1, Math.floor(batchSize / 4));
  const missingLimit = Math.max(1, batchSize - staleReserved);

  const missing = await scopedDb((tx) =>
    tx
      .select({
        id: publishedCaseLawDecisions.id,
        sourceUpdatedAt:
          sql<string>`${publishedCaseLawDecisions.updatedAt}::text`.as(
            "source_updated_at",
          ),
      })
      .from(publishedCaseLawDecisions)
      .innerJoin(
        caseLawSources,
        eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
      )
      .where(
        and(
          redistributableCaseLawSource,
          notExists(
            tx
              .select({ one: sql`1` })
              .from(caseLawSearchDocuments)
              .where(
                eq(
                  caseLawSearchDocuments.decisionId,
                  publishedCaseLawDecisions.id,
                ),
              ),
          ),
          eligibleSearchBackfillDecision,
        ),
      )
      .orderBy(asc(publishedCaseLawDecisions.createdAt))
      .limit(missingLimit),
  );

  const staleLimit = batchSize - missing.length;
  const stale = await scopedDb((tx) => {
    const staleCandidates = (predicate: SQL) =>
      tx
        .select({
          id: publishedCaseLawDecisions.id,
          createdAt: publishedCaseLawDecisions.createdAt,
          sourceUpdatedAt:
            sql<string>`${publishedCaseLawDecisions.updatedAt}::text`.as(
              "source_updated_at",
            ),
        })
        .from(publishedCaseLawDecisions)
        .innerJoin(
          caseLawSearchDocuments,
          eq(caseLawSearchDocuments.decisionId, publishedCaseLawDecisions.id),
        )
        .innerJoin(
          caseLawSources,
          eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
        )
        .where(
          and(
            redistributableCaseLawSource,
            predicate,
            eligibleSearchBackfillDecision,
          ),
        )
        .orderBy(asc(publishedCaseLawDecisions.createdAt))
        .limit(staleLimit);

    const updated = staleCandidates(
      // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- column-to-column comparison evaluated in Postgres; no JS Date is bound
      gt(publishedCaseLawDecisions.updatedAt, caseLawSearchDocuments.updatedAt),
    );
    const missingPreview = staleCandidates(
      notExists(
        tx
          .select({ one: sql`1` })
          .from(caseLawSearchDocumentPreviewPassages)
          .where(
            and(
              eq(
                caseLawSearchDocumentPreviewPassages.decisionId,
                publishedCaseLawDecisions.id,
              ),
              eq(
                caseLawSearchDocumentPreviewPassages.generation,
                caseLawSearchDocuments.previewGeneration,
              ),
            ),
          ),
      ),
    );
    // A later row in either branch cannot enter the merged first page.
    const candidates = union(updated, missingPreview).as("stale_candidates");
    return tx
      .select({
        id: candidates.id,
        sourceUpdatedAt: candidates.sourceUpdatedAt,
      })
      .from(candidates)
      .orderBy(asc(candidates.createdAt))
      .limit(staleLimit);
  });

  const rows = [...missing, ...stale];

  const indexRow = async (row: {
    id: string;
    sourceUpdatedAt: string;
  }): Promise<number> => {
    const decisionId = brandPersistedCaseLawDecisionId(row.id);
    const indexed = (
      await Result.tryPromise({
        try: async () =>
          await withProjectionDb(
            async (dedicatedDb) =>
              await indexDecision(decisionId, scopedDb, dependencies, {
                type: "dedicated",
                scopedDb: dedicatedDb,
              }),
          ),
        catch: (cause) => cause,
      })
    ).andThen((result) => result);
    if (Result.isOk(indexed)) {
      return 1;
    }
    await settleBackfillError(scopedDb, {
      decisionId,
      sourceUpdatedAt: row.sourceUpdatedAt,
      error: indexed.error,
    });
    return 0;
  };

  // At most SEARCH_INDEX_CONCURRENCY tsvector upserts in flight, so the
  // backfill never crowds out foreground queries on Postgres.
  const results = await mapWithConcurrency({
    items: rows,
    limit: SEARCH_INDEX_CONCURRENCY,
    operation: indexRow,
  });
  let indexed = 0;
  for (const result of results) {
    indexed += result;
  }

  const parked = await scopedDb(async (tx) => {
    const row = (
      await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(caseLawSearchBackfillFailures)
        .innerJoin(
          publishedCaseLawDecisions,
          and(
            eq(
              caseLawSearchBackfillFailures.decisionId,
              publishedCaseLawDecisions.id,
            ),
            matchingSearchBackfillSourceVersion,
          ),
        )
        .innerJoin(
          caseLawSources,
          eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
        )
        .where(
          and(
            eq(
              caseLawSearchBackfillFailures.status,
              CASE_LAW_SEARCH_BACKFILL_FAILURE_STATUS.PARKED,
            ),
            sql`${caseLawSearchBackfillFailures.lastFailedAt} >
              now() - (${SEARCH_BACKFILL_PARKED_TTL_MS}::bigint * interval '1 millisecond')`,
            redistributableCaseLawSource,
          ),
        )
    ).at(0);
    return row?.count ?? panic("Search backfill parked count is missing");
  });
  return {
    found: rows.length,
    indexed,
    parked: { type: "parked", count: parked },
  };
};

/**
 * Remove a decision from the search index.
 * Normally handled by CASCADE FK, but useful for
 * explicit cleanup.
 */
export const removeDecisionFromIndex = async (
  decisionId: SafeId<"caseLawDecision">,
  scopedDb: ScopedDb,
): Promise<void> => {
  await scopedDb(async (tx) => {
    // audit: skip — search index maintenance; rebuilds derived state
    await tx
      .delete(caseLawSearchDocuments)
      .where(eq(caseLawSearchDocuments.decisionId, decisionId));
    await tx
      .delete(caseLawSearchBackfillFailures)
      .where(eq(caseLawSearchBackfillFailures.decisionId, decisionId));
  });
};
