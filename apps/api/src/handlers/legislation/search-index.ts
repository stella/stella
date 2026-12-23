import { Result, TaggedError, UnhandledException } from "better-result";
import {
  and,
  asc,
  eq,
  gt,
  isNotNull,
  isNull,
  lte,
  notExists,
  or,
  sql,
} from "drizzle-orm";

import { mapWithConcurrency } from "@stll/concurrency";
import type { DecisionSection } from "@stll/legal-ast/document-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  legislationDocuments,
  legislationSearchDocuments,
  legislationSources,
} from "@/api/db/schema";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { resolveLocalFtsConfig } from "@/api/lib/case-law/local-case-law-config";
import { errorSystemFields } from "@/api/lib/errors/utils";
import {
  setCorpusBackfillStatementTimeout,
  withDedicatedCorpusBackfillDb,
} from "@/api/lib/legal-search/backfill-statement-timeout";
import { readCorpusText } from "@/api/lib/legal-search/corpus-reads";
import { redistributableLegislationSource } from "@/api/lib/legal-search/legislation-redistribution";
import { maintainsPgFtsProjection } from "@/api/lib/legal-search/pg-fts-projection";
import { writeProjectionWithinTsvectorCeiling } from "@/api/lib/legal-search/tsvector-bounds";
import type { LegalSearchEngine } from "@/api/lib/legal-search/types";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { logger } from "@/api/lib/observability/logger";
import { pgErrorFields } from "@/api/lib/pg-error";

/**
 * Postgres FTS projection for legislation, mirroring
 * case-law/search-index.ts: maintains `legislation_search_documents`
 * (tsvector) as a background backfill for the pg-fts provider, its only
 * reader. Under any other provider nothing here reads or writes the table.
 */

const SEARCH_INDEX_CONCURRENCY = 4;
const CORPUS_READ_RETRY_DELAY_MS = 5 * 60_000;

type ProjectionWriteScope =
  | { type: "shared"; scopedDb: ScopedDb }
  | {
      type: "dedicated";
      withProjectionDb: typeof withDedicatedCorpusBackfillDb;
    };

class LegislationCorpusReadError extends TaggedError(
  "LegislationCorpusReadError",
)<{
  message: string;
  cause: unknown;
}> {}

const sectionsToPlainText = (
  sections: readonly DecisionSection[] | null,
): string => sections?.map((s) => s.text).join(" ") ?? "";

type LegislationSearchIndexDependencies = {
  readText: typeof readCorpusText;
  resolveConfig: typeof resolveLocalFtsConfig;
  /** The search provider, `LEGAL_SEARCH_PROVIDER` when absent. */
  provider?: LegalSearchEngine;
};

const DEFAULT_DEPENDENCIES: LegislationSearchIndexDependencies = {
  readText: readCorpusText,
  resolveConfig: resolveLocalFtsConfig,
};

export const indexLegislationDocument = async (
  documentId: SafeId<"legislationDocument">,
  scopedDb: ScopedDb,
  {
    provider,
    readText,
    resolveConfig,
  }: LegislationSearchIndexDependencies = DEFAULT_DEPENDENCIES,
  writeScope?: ProjectionWriteScope,
): Promise<Result<void, unknown>> => {
  if (!maintainsPgFtsProjection(provider)) {
    return Result.ok(undefined);
  }
  const projectionWriteScope =
    writeScope ??
    ({ type: "shared", scopedDb } as const satisfies ProjectionWriteScope);
  const [document] = await scopedDb((tx) =>
    tx
      .select({
        id: legislationDocuments.id,
        eli: legislationDocuments.eli,
        title: legislationDocuments.title,
        language: legislationDocuments.language,
        fulltext: legislationDocuments.fulltext,
        sections: legislationDocuments.sections,
        textS3Key: legislationDocuments.textS3Key,
      })
      .from(legislationDocuments)
      .innerJoin(
        legislationSources,
        eq(legislationSources.id, legislationDocuments.sourceId),
      )
      .where(
        and(
          eq(legislationDocuments.id, documentId),
          redistributableLegislationSource,
        ),
      )
      .limit(1),
  );

  if (!document) {
    await removeLegislationFromIndex(documentId, scopedDb);
    return Result.ok(undefined);
  }

  let bodyText: string;
  let corpusReadFailure: { cause: unknown } | undefined;
  if (document.fulltext !== null) {
    bodyText = document.fulltext;
  } else if (document.sections !== null) {
    bodyText = sectionsToPlainText(document.sections);
  } else if (document.textS3Key !== null) {
    const textS3Key = document.textS3Key;
    const corpusRead = await Result.tryPromise(
      async () => await readText(textS3Key),
    );
    if (Result.isOk(corpusRead)) {
      bodyText = corpusRead.value;
    } else {
      bodyText = "";
      const cause =
        corpusRead.error instanceof UnhandledException
          ? corpusRead.error.cause
          : corpusRead.error;
      corpusReadFailure = { cause };
    }
  } else {
    bodyText = "";
  }

  const searchableText = [document.eli, document.title, bodyText]
    .filter(Boolean)
    .join(" ");

  const fts = await resolveConfig(document.language);

  const retryAfterExpr =
    corpusReadFailure === undefined
      ? sql`NULL`
      : sql`now() + (${CORPUS_READ_RETRY_DELAY_MS} * interval '1 millisecond')`;

  const writeProjection = async (indexedText: string): Promise<void> => {
    const textExpr = fts.useUnaccent
      ? sql`unaccent(arabic_normalize(coalesce(${document.title}, '') || ' ' || coalesce(${indexedText}, '')))`
      : sql`arabic_normalize(coalesce(${document.title}, '') || ' ' || coalesce(${indexedText}, ''))`;
    const tsvExpr = sql`to_tsvector(${fts.regconfig}, ${textExpr})`;

    const persist = async (writeDb: ScopedDb): Promise<void> => {
      await writeDb(async (tx) => {
        // audit: skip — search index maintenance; rebuilds derived state
        if (projectionWriteScope.type === "shared") {
          await setCorpusBackfillStatementTimeout(tx);
        }
        await tx.execute(sql`
    INSERT INTO legislation_search_documents (
      document_id, title, searchable_text,
      language, regconfig, updated_at, retry_after, tsv
    ) VALUES (
      ${document.id},
      ${document.title},
      ${indexedText},
      ${document.language},
      ${fts.regconfig},
      now(),
      ${retryAfterExpr},
      ${tsvExpr}
    )
    ON CONFLICT (document_id) DO UPDATE SET
      title = EXCLUDED.title,
      searchable_text = EXCLUDED.searchable_text,
      language = EXCLUDED.language,
      regconfig = EXCLUDED.regconfig,
      updated_at = EXCLUDED.updated_at,
      retry_after = EXCLUDED.retry_after,
      tsv = EXCLUDED.tsv
  `);
      });
    };
    if (projectionWriteScope.type === "dedicated") {
      await projectionWriteScope.withProjectionDb(persist);
    } else {
      await persist(projectionWriteScope.scopedDb);
    }
  };

  const projection = await writeProjectionWithinTsvectorCeiling(
    searchableText,
    writeProjection,
  );
  if (Result.isError(projection)) {
    return Result.err(projection.error);
  }
  if (projection.value.bounded) {
    logger.warn("legislation.search_index.tsvector_bounded", {
      documentId: document.id,
      "legislation.searchable_text_bytes": Buffer.byteLength(searchableText),
      "legislation.indexed_text_bytes": Buffer.byteLength(
        projection.value.indexedText,
      ),
      ...pgErrorFields(projection.value.cause),
    });
  }

  if (corpusReadFailure !== undefined) {
    return Result.err(
      new LegislationCorpusReadError({
        message: "Canonical legislation corpus payload is unavailable",
        cause: corpusReadFailure.cause,
      }),
    );
  }
  return Result.ok(undefined);
};

type LegislationSearchIndexBackfillResult = { found: number; indexed: number };

export const backfillLegislationSearchIndex = async (
  scopedDb: ScopedDb,
  batchSize: number,
  dependencies: LegislationSearchIndexDependencies = DEFAULT_DEPENDENCIES,
  withProjectionDb: typeof withDedicatedCorpusBackfillDb = withDedicatedCorpusBackfillDb,
): Promise<LegislationSearchIndexBackfillResult> => {
  if (!maintainsPgFtsProjection(dependencies.provider)) {
    return { found: 0, indexed: 0 };
  }
  const staleReserved = Math.max(1, Math.floor(batchSize / 4));
  const missingLimit = Math.max(1, batchSize - staleReserved);

  const missing = await scopedDb((tx) =>
    tx
      .select({ id: legislationDocuments.id })
      .from(legislationDocuments)
      .innerJoin(
        legislationSources,
        eq(legislationSources.id, legislationDocuments.sourceId),
      )
      .where(
        and(
          redistributableLegislationSource,
          notExists(
            tx
              .select({ one: sql`1` })
              .from(legislationSearchDocuments)
              .where(
                eq(
                  legislationSearchDocuments.documentId,
                  legislationDocuments.id,
                ),
              ),
          ),
        ),
      )
      .orderBy(
        asc(legislationDocuments.updatedAt),
        asc(legislationDocuments.id),
      )
      .limit(missingLimit),
  );

  const staleLimit = batchSize - missing.length;
  const stale = await scopedDb((tx) =>
    tx
      .select({ id: legislationDocuments.id })
      .from(legislationDocuments)
      .innerJoin(
        legislationSearchDocuments,
        eq(legislationSearchDocuments.documentId, legislationDocuments.id),
      )
      .innerJoin(
        legislationSources,
        eq(legislationSources.id, legislationDocuments.sourceId),
      )
      .where(
        and(
          redistributableLegislationSource,
          or(
            and(
              isNull(legislationSearchDocuments.retryAfter),
              gt(
                legislationDocuments.updatedAt,
                // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- column-to-column comparison evaluated in Postgres; no JS Date is bound
                legislationSearchDocuments.updatedAt,
              ),
            ),
            and(
              isNotNull(legislationSearchDocuments.retryAfter),
              lte(legislationSearchDocuments.retryAfter, sql`now()`),
            ),
          ),
        ),
      )
      .orderBy(
        asc(legislationDocuments.updatedAt),
        asc(legislationDocuments.id),
      )
      .limit(staleLimit),
  );

  const rows = [...missing, ...stale];

  const indexRow = async (row: {
    id: SafeId<"legislationDocument">;
  }): Promise<number> => {
    const indexed = (
      await Result.tryPromise({
        try: async () =>
          await indexLegislationDocument(row.id, scopedDb, dependencies, {
            type: "dedicated",
            withProjectionDb,
          }),
        catch: (cause) => cause,
      })
    ).andThen((result) => result);
    if (Result.isOk(indexed)) {
      return 1;
    }
    captureError(
      indexed.error,
      handlerErrorContext("legislation.indexRow.indexed_error", {
        documentId: row.id,
        step: "backfillLegislationSearchIndex",
      }),
    );
    logger.error("legislation.search_index.backfill_failed", {
      documentId: row.id,
      ...errorSystemFields(indexed.error),
      ...pgErrorFields(indexed.error),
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

  return { found: rows.length, indexed };
};

const removeLegislationFromIndex = async (
  documentId: SafeId<"legislationDocument">,
  scopedDb: ScopedDb,
): Promise<void> => {
  await scopedDb((tx) =>
    // audit: skip — search index maintenance; rebuilds derived state
    tx
      .delete(legislationSearchDocuments)
      .where(eq(legislationSearchDocuments.documentId, documentId)),
  );
};
