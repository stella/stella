import { panic, Result, TaggedError } from "better-result";
import { and, asc, gt, isNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { legislationDocuments } from "@/api/db/schema";
import { resolveLegislationAddressesTx } from "@/api/handlers/legislation/address-owner";
import { captureError } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateSavepoint } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";

class StatuteSlugPageError extends TaggedError("StatuteSlugPageError")<{
  message: string;
  cause: unknown;
}> {}

type BackfillRow = {
  id: SafeId<"legislationDocument">;
  sourceId: SafeId<"legislationSource">;
  country: string;
  language: string;
  eli: string;
  title: string;
};

type SlugAssignment = {
  id: SafeId<"legislationDocument">;
  slug: string;
};

type StatuteSlugBackfillPageOptions = {
  db: ScopedDb;
  after: SafeId<"legislationDocument"> | null;
  size: number;
  capture?: typeof captureError;
};

const readPage = async ({
  db,
  after,
  size,
}: StatuteSlugBackfillPageOptions): Promise<BackfillRow[]> => {
  const where: SQL | undefined =
    after === null
      ? isNull(legislationDocuments.slug)
      : and(
          isNull(legislationDocuments.slug),
          gt(legislationDocuments.id, after),
        );

  return await db((tx) =>
    tx
      .select({
        id: legislationDocuments.id,
        sourceId: legislationDocuments.sourceId,
        country: legislationDocuments.country,
        language: legislationDocuments.language,
        eli: legislationDocuments.eli,
        title: legislationDocuments.title,
      })
      .from(legislationDocuments)
      .where(where)
      .orderBy(asc(legislationDocuments.id))
      .limit(size),
  );
};

/**
 * One UPDATE for the whole page, joined against the derived values. The
 * still-null predicate keeps it a compare-and-set, so a concurrent writer's
 * slug is left alone rather than overwritten.
 */
const writePage = async (
  db: ScopedDb,
  rows: readonly BackfillRow[],
): Promise<{ written: number; skipped: number }> =>
  await db(async (tx) => {
    const addresses = await resolveLegislationAddressesTx(
      tx,
      rows.map((row) => ({
        ...row,
        existingAddress: null,
      })),
    );
    const assignments: SlugAssignment[] = [];
    for (const [index, row] of rows.entries()) {
      const address = addresses[index];
      if (address === undefined) {
        panic("Legislation address assignment is missing");
      }
      if (address.slug !== null) {
        assignments.push({ id: row.id, slug: address.slug });
      }
    }
    if (assignments.length === 0) {
      return { written: 0, skipped: rows.length };
    }
    const valuesPayload = JSON.stringify(assignments);
    // audit: skip — backfills a derived public slug, not user-facing state
    const result = await tx.execute(sql`
    UPDATE ${legislationDocuments} AS d
    SET slug = v.slug
    FROM jsonb_to_recordset(${valuesPayload}::text::jsonb) AS v(id uuid, slug varchar)
    WHERE d.id = v.id AND d.slug IS NULL
    RETURNING d.id
  `);
    return {
      written: executedRows(result).length,
      skipped: rows.length - assignments.length,
    };
  });

/**
 * One bounded page; a tx-bound db callback keeps writes and the caller's
 * checkpoint atomic. A savepoint isolates a poison page so later pages remain
 * reachable; failed rows stay null and are retried by the next complete pass.
 */
export const backfillStatuteSlugsPage = async (
  options: StatuteSlugBackfillPageOptions,
) => {
  const rows = await readPage(options);
  let skipped = 0;
  let failed = 0;
  let written = 0;
  if (rows.length > 0) {
    const write = await Result.tryPromise({
      try: async () =>
        await options.db(
          async (tx) =>
            await withAggregateSavepoint(
              tx,
              async (savepoint) =>
                await writePage(async (work) => await work(savepoint), rows),
            ),
        ),
      catch: (cause: unknown) => cause,
    });
    if (Result.isError(write)) {
      // Statement cancellation shrinks and retries the page through the gate.
      if (isPgError(write.error, PG_ERROR.QUERY_CANCELED)) {
        return Result.err(
          new StatuteSlugPageError({
            message: "Statute slug page was canceled",
            cause: write.error,
          }),
        );
      }
      (options.capture ?? captureError)(
        write.error,
        handlerErrorContext("legislation.backfillSlugs.write", {
          after: options.after ?? "start",
          step: "backfillStatuteSlugs",
          failed: String(rows.length),
        }),
      );
      failed = rows.length;
    } else {
      written = write.value.written;
      skipped = write.value.skipped;
    }
  }
  return Result.ok({
    cursor: rows.at(-1)?.id ?? options.after,
    done: rows.length === 0,
    written,
    skipped,
    failed,
  });
};
