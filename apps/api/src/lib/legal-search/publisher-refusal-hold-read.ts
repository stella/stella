/**
 * Reading a source's publisher hold.
 *
 * The database's clock decides whether a hold is open, so every worker agrees
 * on it whatever its own clock says. `publisher-refusal-hold.ts` in the
 * ingestion slice owns the writes.
 */
import { eq, sql } from "drizzle-orm";

import { PUBLISHER_REFUSAL_UNTIL } from "@stll/case-law-ingestion-core/publisher-refusal-hold";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawSources } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";

/** Epoch milliseconds by the database's clock. */
export const databaseNowMs = sql<number>`floor(extract(epoch from now()) * 1000)::float8`;

const storedDeadline = sql`${caseLawSources.config} -> ${PUBLISHER_REFUSAL_UNTIL}::text`;

/** The deadline of a source row's hold while it is open, otherwise null. */
export const openPublisherHoldUntilMs = sql<
  number | null
>`case when jsonb_typeof(${storedDeadline}) = 'number' then case when (${storedDeadline})::float8 > ${databaseNowMs} then (${storedDeadline})::float8 end end`;

/** When a held source's publisher may be asked again; undefined when open. */
export const readSourceRefusalHold = async (
  scopedDb: ScopedDb,
  sourceId: SafeId<"caseLawSource">,
): Promise<number | undefined> => {
  const source = await scopedDb(async (tx) =>
    (
      await tx
        .select({ untilMs: openPublisherHoldUntilMs })
        .from(caseLawSources)
        .where(eq(caseLawSources.id, sourceId))
        .limit(1)
    ).at(0),
  );
  return source?.untilMs ?? undefined;
};
