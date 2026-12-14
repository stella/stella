import { sql } from "drizzle-orm";

import type { rootDb } from "@/api/db/root";
import { statuteSitemapShards } from "@/api/db/schema";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import {
  STATUTE_SITEMAP_BODY_FORMAT,
  statuteSitemapSnapshotSql,
} from "@/api/lib/legal-search/statute-sitemap-shard-sql";
import { LIMITS } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";

type RefreshDb = Pick<typeof rootDb, "select" | "transaction">;

type RefreshOptions = {
  signal?: AbortSignal;
};

/**
 * Replace the public index and every shard's stored body atomically, from the
 * same Work grouping as the live shard read. A body is dated from the start of
 * this transaction, before the snapshot it is read from.
 */
export const refreshStatuteSitemapShards = async (
  db: RefreshDb,
  { signal }: RefreshOptions = {},
) =>
  await withAggregateTransaction(db, async (tx) => {
    signal?.throwIfAborted();
    await tx.delete(statuteSitemapShards).where(sql`true`);
    await tx.execute(sql`
      INSERT INTO ${statuteSitemapShards}
        (country, bucket, total, lastmod, body, body_format, rendered_at)
      SELECT country, bucket, total, lastmod, body,
        ${STATUTE_SITEMAP_BODY_FORMAT}, now()
      FROM (${statuteSitemapSnapshotSql}) AS snapshot
    `);
    signal?.throwIfAborted();

    const [summary] = await tx
      .select({
        shards: sql<number>`count(*)::int`,
        largestShard: sql<number>`coalesce(max(${statuteSitemapShards.total}), 0)::int`,
      })
      .from(statuteSitemapShards);
    const outcome = {
      largestShard: summary?.largestShard ?? 0,
      shards: summary?.shards ?? 0,
    };
    if (
      outcome.largestShard > LIMITS.statuteSitemapShardUrlLimit ||
      outcome.shards > LIMITS.statuteSitemapIndexEntryLimit
    ) {
      logger.error("legislation.sitemap.shard_refresh_over_capacity", outcome);
    }
    signal?.throwIfAborted();
    return outcome;
  });
