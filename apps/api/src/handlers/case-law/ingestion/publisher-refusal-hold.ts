import { and, eq, sql } from "drizzle-orm";

import {
  parsePublisherRetryAfter,
  PublisherRateLimitRefusalError,
} from "@stll/case-law-adapters/retry";
import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawSources } from "@/api/db/schema";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";

const REFUSAL_UNTIL = "reconciliationPublisherRefusedUntil";
const MAX_DATE_EPOCH_MS = 8_640_000_000_000_000;

export const publisherRefusalHoldUntil = (
  config: Record<string, unknown> | null | undefined,
  nowMs: number,
): number | undefined => {
  const until = config?.[REFUSAL_UNTIL];
  return typeof until === "number" && until > nowMs ? until : undefined;
};

export const isPublisherRefusalHeld = (
  config: Record<string, unknown> | null | undefined,
  nowMs: number,
  minimumHoldMs: number | undefined,
): boolean =>
  minimumHoldMs !== undefined &&
  publisherRefusalHoldUntil(config, nowMs) !== undefined;

const publisherRefusalOf = (error: unknown): AdapterFetchError | undefined => {
  const visited = new Set<Error>();
  let current = error;
  while (current instanceof Error && !visited.has(current)) {
    if (
      current instanceof AdapterFetchError &&
      current.stopKind === INGESTION_STOP_KIND.PUBLISHER_REFUSAL &&
      (current.retryAfter !== undefined ||
        current instanceof PublisherRateLimitRefusalError ||
        !(current.cause instanceof Error))
    ) {
      return current;
    }
    visited.add(current);
    current = current.cause;
  }
  return undefined;
};

type PublisherRefusalHoldOptions = {
  error: unknown;
  lease: CaseLawSourceIngestionLease;
  minimumHoldMs: number;
  nowMs: number;
  scopedDb: ScopedDb;
};

export const extendPublisherRefusalHold = async ({
  error,
  lease,
  minimumHoldMs,
  nowMs,
  scopedDb,
}: PublisherRefusalHoldOptions): Promise<void> => {
  const refusal = publisherRefusalOf(error);
  const retryMs = parsePublisherRetryAfter(refusal?.retryAfter ?? null, nowMs);
  const deadline = Math.min(
    MAX_DATE_EPOCH_MS,
    Math.max(
      nowMs + minimumHoldMs,
      nowMs + (retryMs ?? 0),
      refusal instanceof PublisherRateLimitRefusalError
        ? refusal.cooldownUntilEpochMs
        : 0,
    ),
  );
  await lease.beforeDatabaseMark();
  await scopedDb(async (tx) => {
    const stored = sql`${caseLawSources.config} -> ${REFUSAL_UNTIL}::text`;
    const write = replayWrite(caseLawSources, {
      config: sql`coalesce(${caseLawSources.config}, '{}'::jsonb) || jsonb_build_object(
          ${REFUSAL_UNTIL}::text,
          greatest(${deadline}::bigint, case when jsonb_typeof(${stored}) = 'number' then (${stored})::numeric end)
        )`,
    });
    // audit: skip — publisher retry bookkeeping for public ingestion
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
