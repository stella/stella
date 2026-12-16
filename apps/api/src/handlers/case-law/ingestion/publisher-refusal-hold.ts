/**
 * The one owner of a source's publisher hold.
 *
 * A refusal or a bot challenge stops every request to the source until the
 * deadline stored on its row, so a restarted worker waits out the same hold.
 * The crawl, the standing reconciliation and the source-total poll read that
 * deadline before they ask. Each hold logs its start and its end once.
 */
import { and, eq, sql } from "drizzle-orm";

import {
  parsePublisherRetryAfter,
  PublisherRateLimitRefusalError,
} from "@stll/case-law-adapters/retry";
import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { cooldownOf } from "@stll/case-law-ingestion-core/ordered-document-hold";
import { PublisherPageError } from "@stll/case-law-ingestion-core/publisher-page";
import {
  type EndedPublisherRefusalHold,
  endedPublisherRefusalHold,
  nextPublisherRefusalHold,
  PUBLISHER_REFUSAL_RUN,
  PUBLISHER_REFUSAL_UNTIL,
  PUBLISHER_REFUSED_ITEM,
  publisherRefusalHoldUntil,
} from "@stll/case-law-ingestion-core/publisher-refusal-hold";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { DAY_IN_MS } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawSources } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { lockCaseLawSourceIngestionLease } from "@/api/lib/db/aggregate-lock";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { logger } from "@/api/lib/observability/logger";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

export { publisherRefusalHoldUntil };

/** A publisher that has refused for this long is reported as an error. */
const PUBLISHER_REFUSAL_ERROR_AFTER_MS = DAY_IN_MS;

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

/** The latest deadline that the publisher's own gate put on the failure. */
const gateDeadlineOf = (error: unknown): number | undefined => {
  const visited = new Set<Error>();
  let deadline: number | undefined;
  let current = error;
  while (current instanceof Error && !visited.has(current)) {
    const cooldown =
      current instanceof AdapterFetchError ? cooldownOf(current) : undefined;
    if (cooldown !== undefined) {
      deadline = Math.max(deadline ?? 0, new Date(cooldown).getTime());
    }
    visited.add(current);
    current = current.cause;
  }
  return deadline;
};

type PublisherHoldLease = Pick<
  CaseLawSourceIngestionLease,
  "beforeDatabaseMark" | "leaseToken" | "source"
>;

type PublisherHoldWriteOptions = {
  lease: PublisherHoldLease;
  nowMs: number;
  scopedDb: ScopedDb;
};

type PublisherRefusalHoldOptions = PublisherHoldWriteOptions & {
  error: unknown;
  /** The listed item whose request was refused; absent for a listing. */
  item?: string | undefined;
  /** The source's own fixed hold; undefined takes the doubling one. */
  minimumHoldMs: number | undefined;
};

const leasedSource = (lease: PublisherHoldLease) =>
  and(
    eq(caseLawSources.id, lease.source.id),
    eq(caseLawSources.ingestionLeaseToken, lease.leaseToken),
  );

/** The config under the source lock; undefined once the lease is lost. */
const lockLeasedConfig = async (tx: Transaction, lease: PublisherHoldLease) => {
  const owned = await lockCaseLawSourceIngestionLease({
    tx,
    sourceId: lease.source.id,
    leaseToken: lease.leaseToken,
  });
  return owned
    ? (
        await tx
          .select({ config: caseLawSources.config })
          .from(caseLawSources)
          .where(leasedSource(lease))
          .limit(1)
      ).at(0)
    : undefined;
};

type HoldEnd = "served" | "refused-again";

const logHoldEnded = (
  lease: PublisherHoldLease,
  { run, untilMs }: EndedPublisherRefusalHold,
  ending: HoldEnd,
) => {
  logger.info("case_law.publisher_hold.ended", {
    adapterKey: lease.source.adapterKey,
    sourceId: lease.source.id,
    until: new Date(untilMs).toISOString(),
    ending,
    consecutiveRefusals: run?.refusals ?? 1,
  });
};

/** Hold the source after a refusal, or lengthen the hold it already has. */
export const extendPublisherRefusalHold = async ({
  error,
  item,
  lease,
  minimumHoldMs,
  nowMs,
  scopedDb,
}: PublisherRefusalHoldOptions): Promise<void> => {
  const refusal = publisherRefusalOf(error);
  // A session hold with no failure behind it was read, not answered.
  const unasked =
    refusal instanceof PublisherPageError &&
    refusal.cooldownUntil !== undefined &&
    refusal.cause === undefined;
  await lease.beforeDatabaseMark();
  const held = await scopedDb(async (tx) => {
    const row = await lockLeasedConfig(tx, lease);
    if (row === undefined) {
      return undefined;
    }
    const next = nextPublisherRefusalHold({
      config: row.config,
      nowMs,
      retryAfterMs: parsePublisherRetryAfter(
        refusal?.retryAfter ?? null,
        nowMs,
      ),
      gateUntilMs: gateDeadlineOf(error),
      minimumHoldMs,
      unasked,
    });
    const hold = JSON.stringify({
      [PUBLISHER_REFUSAL_UNTIL]: next.untilMs,
      [PUBLISHER_REFUSAL_RUN]: next.run,
      ...(item === undefined || unasked
        ? {}
        : { [PUBLISHER_REFUSED_ITEM]: item }),
    });
    const write = replayWrite(caseLawSources, {
      config: sql`coalesce(${caseLawSources.config}, '{}'::jsonb) || ${hold}::text::jsonb`,
    });
    const updated = await tx
      .update(caseLawSources)
      .set(write.set)
      .where(and(leasedSource(lease), write.setWhere))
      .returning({ id: caseLawSources.id });
    await recordSystemAudit(tx, "system:case-law-publisher-refusal", {
      subject: createSafeId<"systemScriptRun">(),
      counts: { updatedSources: updated.length },
    });
    return { next, ended: endedPublisherRefusalHold(row.config, nowMs) };
  });
  if (held === undefined) {
    return;
  }
  const { ended, next } = held;
  if (ended !== undefined) {
    logHoldEnded(lease, ended, "refused-again");
  }
  const refusedForMs = nowMs - next.run.sinceMs;
  const log =
    refusedForMs >= PUBLISHER_REFUSAL_ERROR_AFTER_MS
      ? logger.error
      : logger.warn;
  log("case_law.publisher_hold.started", {
    adapterKey: lease.source.adapterKey,
    sourceId: lease.source.id,
    until: new Date(next.untilMs).toISOString(),
    consecutiveRefusals: next.run.refusals,
    refusedSince: new Date(next.run.sinceMs).toISOString(),
  });
};

/**
 * Close the hold of a publisher that served an answer again, so its next
 * refusal starts from the shortest hold. Costs nothing for a source that the
 * lease read without a hold.
 */
const settlePublisherRefusalHold = async ({
  lease,
  nowMs,
  scopedDb,
}: PublisherHoldWriteOptions): Promise<void> => {
  if (endedPublisherRefusalHold(lease.source.config, nowMs) === undefined) {
    return;
  }
  await lease.beforeDatabaseMark();
  const ended = await scopedDb(async (tx) => {
    const row = await lockLeasedConfig(tx, lease);
    const stored = endedPublisherRefusalHold(row?.config, nowMs);
    if (stored === undefined) {
      return undefined;
    }
    const write = replayWrite(caseLawSources, {
      config: sql`${caseLawSources.config} - ${PUBLISHER_REFUSAL_UNTIL}::text - ${PUBLISHER_REFUSAL_RUN}::text`,
    });
    const updated = await tx
      .update(caseLawSources)
      .set(write.set)
      .where(and(leasedSource(lease), write.setWhere))
      .returning({ id: caseLawSources.id });
    await recordSystemAudit(tx, "system:case-law-publisher-refusal", {
      subject: createSafeId<"systemScriptRun">(),
      counts: { updatedSources: updated.length },
    });
    return stored;
  });
  if (ended !== undefined) {
    logHoldEnded(lease, ended, "served");
  }
};

/**
 * Report the publisher's first served answer under a lease; later ones add
 * nothing, so they touch no row.
 */
export const createPublisherServedReporter = ({
  lease,
  now,
  scopedDb,
}: Omit<PublisherHoldWriteOptions, "nowMs"> & {
  now: () => number;
}): (() => Promise<void>) => {
  let reported = false;
  return async () => {
    if (reported) {
      return;
    }
    reported = true;
    await settlePublisherRefusalHold({ lease, nowMs: now(), scopedDb });
  };
};

/**
 * Whether the last item refused before this turn was the same one. Refused
 * twice in a row, an item is parked like any failed one, so a single document
 * that the publisher never serves cannot keep its source held.
 */
export const isRepeatedItemRefusal = (
  lease: Pick<PublisherHoldLease, "source">,
  item: string,
): boolean => lease.source.config?.[PUBLISHER_REFUSED_ITEM] === item;
