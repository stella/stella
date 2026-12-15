import { and, eq, sql } from "drizzle-orm";

import { caseLawSources } from "@/api/db/schema";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import type { RenewingCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { isRecord } from "@/api/lib/type-guards";

/**
 * When each candidate last started an attempt. Anything unreadable counts as
 * never attempted: the map orders owed work and owes none of it itself.
 */
export const readReconciliationAttempts = (
  value: unknown,
): ReadonlyMap<string, number> =>
  new Map(
    isRecord(value)
      ? Object.entries(value).filter(
          (entry): entry is [string, number] =>
            typeof entry[1] === "number" && Number.isSafeInteger(entry[1]),
        )
      : [],
  );

/**
 * Stamp one candidate's attempt under the lease. The stamp is later than every
 * other in the map even when clocks tie or replicas disagree, so attempts keep
 * their order. Tip keys outside the current window are dropped in the same
 * write, so the map holds the kinds of owed work and the tip window only.
 */
export const recordReconciliationAttempt = async (
  lease: Pick<
    RenewingCaseLawSourceIngestionLease,
    "fencedDb" | "leaseToken" | "source"
  >,
  {
    candidate,
    at,
    tipCandidates,
  }: { candidate: string; at: Date; tipCandidates: readonly string[] },
) => {
  const attempts = sql`CASE WHEN jsonb_typeof(${caseLawSources.reconciliationAttempts}) = 'object' THEN ${caseLawSources.reconciliationAttempts} ELSE '{}'::jsonb END`;
  const kept = sql`coalesce((
    SELECT jsonb_object_agg(entry.key, entry.value)
    FROM jsonb_each(${attempts}) AS entry
    WHERE entry.key NOT LIKE 'tip:%'
      OR entry.key = ANY(ARRAY[${sql.join(
        tipCandidates.map((key) => sql`${key}`),
        sql`, `,
      )}]::text[])
  ), '{}'::jsonb)`;
  const latest = sql`(
    SELECT max((entry.value #>> '{}')::numeric)
    FROM jsonb_each(${attempts}) AS entry
    WHERE jsonb_typeof(entry.value) = 'number'
      AND (entry.value #>> '{}')::numeric BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER - 1}
  )`;
  await lease.fencedDb(async (tx) => {
    const write = replayWrite(caseLawSources, {
      reconciliationAttempts: sql`${kept} || jsonb_build_object(${candidate}::text, greatest(${at.getTime()}::numeric, coalesce(${latest}, 0) + 1)::bigint)`,
    });
    // audit: skip — lease-fenced reconciliation bookkeeping for public source data
    await tx
      .update(caseLawSources)
      .set(write.set)
      .where(
        and(
          eq(caseLawSources.id, lease.source.id),
          eq(caseLawSources.ingestionLeaseToken, lease.leaseToken),
          write.setWhere,
        ),
      );
  });
};
