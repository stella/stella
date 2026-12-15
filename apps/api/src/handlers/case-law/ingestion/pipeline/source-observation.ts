import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { ConcurrentModificationError } from "@/api/lib/errors/tagged-errors";

type SourceObservation = { order: bigint };

/** The row as read still predates this observation, so it may write it. */
export const observationStillOwns = (
  row: { sourceObservationOrder: bigint | null } | undefined,
  order: bigint,
): boolean =>
  row !== undefined &&
  (row.sourceObservationOrder === null || row.sourceObservationOrder < order);

/** `order` is one observation's, or the expression that names each row's. */
export const storedObservationPrecedes = ({
  order,
}: {
  order: SourceObservation["order"] | SQL;
}) =>
  or(
    isNull(caseLawDecisions.sourceObservationOrder),
    lt(caseLawDecisions.sourceObservationOrder, order),
  );

/**
 * What a bulk load chunk takes its order under instead of a lease: it holds
 * none, and a crawl of the same source may run beside it. The increment
 * alone keeps the two apart, every order taken once; a decision the crawl
 * observes after the chunk took its order is the newer observation and
 * replaces what the chunk wrote, as between two crawl batches.
 */
export const BULK_LOAD_OBSERVATION = "bulk-load";

type AllocateSourceObservationOrderOptions = {
  leaseToken:
    SafeId<"caseLawSourceIngestionLease"> | typeof BULK_LOAD_OBSERVATION;
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
};

/**
 * Take the next observation order for a source, under the lease that owns
 * its ingestion, or for a bulk load chunk (`BULK_LOAD_OBSERVATION`).
 * Exported so an operator replay orders its writes on the same counter a
 * crawl does: the row-level guards compare orders, so a replay that minted
 * its own numbering could overwrite a newer observation.
 */
export const allocateSourceObservationOrder = async ({
  leaseToken,
  scopedDb,
  sourceId,
}: AllocateSourceObservationOrderOptions): Promise<bigint> =>
  await scopedDb(async (tx) => {
    // audit: skip — background ingestion ordering state for public source data
    const allocated = (
      await tx
        .update(caseLawSources)
        .set({
          observationOrder: sql`${caseLawSources.observationOrder} + 1`,
          updatedAt: sql`${caseLawSources.updatedAt}`,
        })
        .where(
          leaseToken === BULK_LOAD_OBSERVATION
            ? eq(caseLawSources.id, sourceId)
            : and(
                eq(caseLawSources.id, sourceId),
                eq(caseLawSources.ingestionLeaseToken, leaseToken),
                sql`${caseLawSources.ingestionLeaseExpiresAt} > now()`,
              ),
        )
        .returning({ order: caseLawSources.observationOrder })
    ).at(0);
    if (!allocated) {
      throw new ConcurrentModificationError({
        message:
          leaseToken === BULK_LOAD_OBSERVATION
            ? "Case-law source was removed before a bulk load chunk"
            : "Case-law source ingestion lease was lost before ordering",
      });
    }
    return allocated.order;
  });
