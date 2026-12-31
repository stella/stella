/**
 * Reading a source's publisher hold.
 *
 * The database's clock decides whether a hold is open, so every worker agrees
 * on it whatever its own clock says. `publisher-refusal-hold.ts` in the
 * ingestion slice owns the writes.
 */
import { eq, inArray, sql } from "drizzle-orm";

import { ADAPTER_PUBLISHER_GATES } from "@stll/case-law-ingestion-core/publisher-policy";
import { PUBLISHER_REFUSAL_UNTIL } from "@stll/case-law-ingestion-core/publisher-refusal-hold";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawSources } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";

/** Epoch milliseconds by the database's clock. */
export const databaseNowMs = sql<number>`floor(extract(epoch from now()) * 1000)::float8`;

const storedDeadline = sql`${caseLawSources.config} -> ${PUBLISHER_REFUSAL_UNTIL}::text`;

const rowHoldUntilMs = sql<
  number | null
>`case when jsonb_typeof(${storedDeadline}) = 'number' then case when (${storedDeadline})::float8 > ${databaseNowMs} then (${storedDeadline})::float8 end end`;

// Keep one durable deadline per refusing source. A sibling sees the longest
// open hold even after the gate store restarts, without inheriting its streak.
const publisherHoldExpression = () => {
  const adaptersByGate = Object.groupBy(
    Object.entries(ADAPTER_PUBLISHER_GATES),
    ([, gate]) => gate,
  );
  let deadline = rowHoldUntilMs;
  for (const group of Object.values(adaptersByGate)) {
    if (group.length < 2) {
      continue;
    }
    const members = inArray(
      caseLawSources.adapterKey,
      group.map(([key]) => key),
    );
    deadline = sql<number | null>`case when ${members} then
      (select max(${rowHoldUntilMs}) from ${caseLawSources} where ${members})
      else ${deadline} end`;
  }
  return deadline;
};

export const openPublisherHoldUntilMs = publisherHoldExpression();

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
