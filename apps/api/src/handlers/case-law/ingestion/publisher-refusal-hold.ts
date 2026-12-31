/**
 * The one owner of a source's publisher hold.
 *
 * A refusal or a bot challenge stops every request to the source until the
 * deadline stored on its row, so a restarted worker waits out the same hold.
 * Every standing loop reads that deadline before it asks, and starts the hold
 * here when it is refused. The database's clock sets the deadline and decides
 * whether it has passed. Each hold logs its start and its end once.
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
  MAX_REFUSED_DOCUMENTS,
  nextPublisherRefusalHold,
  PUBLISHER_REFUSAL_RUN,
  PUBLISHER_REFUSAL_UNTIL,
  PUBLISHER_REFUSED_ITEM,
  publisherRefusalHoldUntil,
  REFUSED_DOCUMENTS,
  refusedDocuments,
  storedPublisherRefusalDeadline,
} from "@stll/case-law-ingestion-core/publisher-refusal-hold";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { DAY_IN_MS, Temporal } from "@stll/time";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawSources } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import {
  lockCaseLawRemovalSource,
  lockCaseLawSourceIngestionLease,
} from "@/api/lib/db/aggregate-lock";
import type { CaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { databaseNowMs } from "@/api/lib/legal-search/publisher-refusal-hold-read";
import { logger } from "@/api/lib/observability/logger";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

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

/**
 * The latest deadline that the publisher's own gate put on the failure, by
 * the clock of the worker or the gate's store that set it.
 */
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
  scopedDb: ScopedDb;
};

type PublisherHoldSource = Pick<
  CaseLawSourceIngestionLease["source"],
  "adapterKey" | "id"
>;

/**
 * The source a refusal holds. A loop that owns the ingestion lease writes
 * under it; one that asks without a lease locks the source's row alone.
 */
type PublisherHoldTarget =
  | { lease: PublisherHoldLease; source?: never }
  | { lease?: never; source: PublisherHoldSource };

type PublisherRefusalHoldOptions = PublisherHoldTarget & {
  scopedDb: ScopedDb;
  error: unknown;
  /** The listed item whose request was refused; absent for a listing. */
  item?: string | undefined;
  documents?: Record<string, number> | undefined;
  /** The source's own fixed hold; undefined takes the doubling one. */
  minimumHoldMs: number | undefined;
};

const leasedSource = (lease: PublisherHoldLease) =>
  and(
    eq(caseLawSources.id, lease.source.id),
    eq(caseLawSources.ingestionLeaseToken, lease.leaseToken),
  );

/** A source's config and the time, both as the database states them. */
const CONFIG_NOW = { config: caseLawSources.config, nowMs: databaseNowMs };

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
          .select(CONFIG_NOW)
          .from(caseLawSources)
          .where(leasedSource(lease))
          .limit(1)
      ).at(0)
    : undefined;
};

const targetRow = ({ lease, source }: PublisherHoldTarget) =>
  lease === undefined ? eq(caseLawSources.id, source.id) : leasedSource(lease);

/** The config under the source lock; undefined when the source is not ours. */
const lockTargetConfig = async (
  tx: Transaction,
  target: PublisherHoldTarget,
) => {
  if (target.lease !== undefined) {
    return await lockLeasedConfig(tx, target.lease);
  }
  await lockCaseLawRemovalSource({ tx, sourceId: target.source.id });
  return (
    await tx
      .select(CONFIG_NOW)
      .from(caseLawSources)
      .where(targetRow(target))
      .limit(1)
  ).at(0);
};

type HoldEnd = "served" | "refused-again";

const logHoldEnded = (
  source: PublisherHoldSource,
  { run, untilMs }: EndedPublisherRefusalHold,
  ending: HoldEnd,
) => {
  logger.info("case_law.publisher_hold.ended", {
    adapterKey: source.adapterKey,
    sourceId: source.id,
    until: new Date(untilMs).toISOString(),
    ending,
    consecutiveRefusals: run?.refusals ?? 1,
  });
};

/** The hold as stored, with the source config it was written into. */
type StoredPublisherHold = {
  untilMs: number;
  config: CaseLawSourceIngestionLease["source"]["config"];
};

const LAST_STORABLE_INSTANT_MS = Temporal.Instant.from(
  "9999-12-31T23:59:59.999Z",
).epochMilliseconds;

type RunRefusals = {
  config: CaseLawSourceIngestionLease["source"]["config"];
  held: Record<string, number> | undefined;
  replayed: Record<string, number> | undefined;
  stoppedByReplay: boolean;
  stored: boolean;
  walkStands: boolean;
};

/**
 * The refused documents a source still remembers after a run. While the walk
 * stands on one page they are the ones that page still names; a run stopped by
 * a remembered refusal alone forgets them, so the next one asks again.
 */
export const remainingRefusalsOf = ({
  config,
  held,
  replayed,
  stoppedByReplay,
  stored,
  walkStands,
}: RunRefusals): { remainingRefusals?: Record<string, number> | null } => {
  if (
    !(stored || stoppedByReplay) ||
    Object.keys(refusedDocuments(config)).length === 0
  ) {
    return {};
  }
  return {
    remainingRefusals:
      walkStands && replayed && !stoppedByReplay
        ? { ...replayed, ...held }
        : (held ?? null),
  };
};

export const isUnaskedPublisherHold = (error: unknown): boolean => {
  const refusal = publisherRefusalOf(error);
  // A session hold with no failure behind it was read, not answered.
  return (
    refusal instanceof PublisherPageError &&
    refusal.cooldownUntil !== undefined &&
    refusal.cause === undefined
  );
};

/**
 * Hold the source after a refusal, or lengthen the hold it already has.
 * Answers with the stored hold, or undefined when the caller lost its lease
 * or the source is gone.
 */
export const extendPublisherRefusalHold = async ({
  error,
  item,
  documents,
  minimumHoldMs,
  scopedDb,
  ...target
}: PublisherRefusalHoldOptions): Promise<StoredPublisherHold | undefined> => {
  const source =
    target.lease === undefined ? target.source : target.lease.source;
  const unasked = isUnaskedPublisherHold(error);
  // Read against the clock that set it, so only its length reaches the
  // database, whose clock sets the stored deadline.
  const gateDeadlineMs = gateDeadlineOf(error);
  const gateRemainingMs =
    gateDeadlineMs === undefined
      ? undefined
      : gateDeadlineMs - Temporal.Now.instant().epochMilliseconds;
  await target.lease?.beforeDatabaseMark();
  const held = await scopedDb(async (tx) => {
    const row = await lockTargetConfig(tx, target);
    if (row === undefined) {
      return undefined;
    }
    const { nowMs } = row;
    const next = nextPublisherRefusalHold({
      config: row.config,
      nowMs,
      retryAfterMs: parsePublisherRetryAfter(
        publisherRefusalOf(error)?.retryAfter ?? null,
        nowMs,
      ),
      gateRemainingMs,
      minimumHoldMs,
      unasked,
    });
    const merged = documents
      ? { ...refusedDocuments(row.config), ...documents }
      : undefined;
    if (merged && Object.keys(merged).length >= MAX_REFUSED_DOCUMENTS) {
      logger.error("case_law.publisher_hold.document_limit", {
        sourceId: source.id,
      });
      next.untilMs = LAST_STORABLE_INSTANT_MS;
    }
    const hold = JSON.stringify({
      ...(merged ? { [REFUSED_DOCUMENTS]: merged } : {}),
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
      .where(and(targetRow(target), write.setWhere))
      .returning({ config: caseLawSources.config });
    await recordSystemAudit(tx, "system:case-law-publisher-refusal", {
      subject: createSafeId<"systemScriptRun">(),
      counts: { updatedSources: updated.length },
    });
    return {
      next,
      nowMs,
      ended: endedPublisherRefusalHold(row.config, nowMs),
      // Another loop may have opened this hold already, or the publisher's
      // gate may have let go in the meantime: neither starts a hold here.
      opened:
        updated.length > 0 &&
        next.untilMs > nowMs &&
        publisherRefusalHoldUntil(row.config, nowMs) === undefined,
      // A hold that changed nothing updates no row.
      config: updated.at(0)?.config ?? row.config,
    };
  });
  if (held === undefined) {
    return undefined;
  }
  const { config, ended, next, nowMs, opened } = held;
  if (!opened) {
    return { untilMs: next.untilMs, config };
  }
  if (ended !== undefined) {
    logHoldEnded(source, ended, "refused-again");
  }
  const refusedForMs = nowMs - next.run.sinceMs;
  const log =
    refusedForMs >= PUBLISHER_REFUSAL_ERROR_AFTER_MS
      ? logger.error
      : logger.warn;
  log("case_law.publisher_hold.started", {
    adapterKey: source.adapterKey,
    sourceId: source.id,
    until: new Date(next.untilMs).toISOString(),
    consecutiveRefusals: next.run.refusals,
    refusedSince: new Date(next.run.sinceMs).toISOString(),
  });
  return { untilMs: next.untilMs, config };
};

type PublisherHoldSettleOptions = PublisherHoldTarget & {
  scopedDb: ScopedDb;
  /** Known config snapshot for an unleased source; skips locking when unheld. */
  config?: CaseLawSourceIngestionLease["source"]["config"];
};

/**
 * Close the hold of a publisher that served an answer again, so its next
 * refusal starts from the shortest hold. Costs nothing for a source whose
 * known config carries no hold.
 */
export const settlePublisherRefusalHold = async ({
  config,
  scopedDb,
  ...target
}: PublisherHoldSettleOptions): Promise<void> => {
  const source =
    target.lease === undefined ? target.source : target.lease.source;
  const knownConfig =
    target.lease === undefined ? config : target.lease.source.config;
  if (
    (target.lease !== undefined || config !== undefined) &&
    storedPublisherRefusalDeadline(knownConfig) === undefined
  ) {
    return;
  }
  await target.lease?.beforeDatabaseMark();
  const ended = await scopedDb(async (tx) => {
    const row = await lockTargetConfig(tx, target);
    const stored =
      row === undefined
        ? undefined
        : endedPublisherRefusalHold(row.config, row.nowMs);
    if (stored === undefined) {
      return undefined;
    }
    const write = replayWrite(caseLawSources, {
      config: sql`${caseLawSources.config} - ${PUBLISHER_REFUSAL_UNTIL}::text - ${PUBLISHER_REFUSAL_RUN}::text`,
    });
    const updated = await tx
      .update(caseLawSources)
      .set(write.set)
      .where(and(targetRow(target), write.setWhere))
      .returning({ id: caseLawSources.id });
    await recordSystemAudit(tx, "system:case-law-publisher-refusal", {
      subject: createSafeId<"systemScriptRun">(),
      counts: { updatedSources: updated.length },
    });
    return stored;
  });
  if (ended !== undefined) {
    logHoldEnded(source, ended, "served");
  }
};

/**
 * Report the publisher's first served answer under a lease; later ones add
 * nothing, so they touch no row.
 */
export const createPublisherServedReporter = ({
  lease,
  scopedDb,
}: PublisherHoldWriteOptions): (() => Promise<void>) => {
  let reported = false;
  return async () => {
    if (reported) {
      return;
    }
    reported = true;
    await settlePublisherRefusalHold({ lease, scopedDb });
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
