import { asc, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { Temporal, todayFor } from "@stll/time";
import type { TimeZoneId } from "@stll/time";

import {
  LIBRARY_USAGE_WEEKS,
  LIBRARY_USAGE_WINDOW_DAYS,
  libraryUsageEvents,
  libraryUsageItems,
  organizationSettings,
} from "@/api/db/schema";
import type { LibraryUsageItemKind } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { withSkipLockedBatch } from "@/api/lib/db/aggregate-lock";
import {
  effectiveOrganizationTimeZone,
  organizationTimeZoneColumns,
} from "@/api/lib/organization-time-zone";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

/**
 * The ninety days a recount at `now` covers: whole days in the
 * organization's zone ending on its today, and when those counts go stale,
 * at its next midnight, when the window moves by a day. Instants are ISO
 * strings for the database to read at full precision.
 */
const libraryUsageWindow = (now: Date, zone: TimeZoneId) => {
  const today = todayFor(
    zone,
    Temporal.Instant.fromEpochMilliseconds(now.getTime()),
  );
  const startOf = (day: Temporal.PlainDate) =>
    day.toZonedDateTime({ timeZone: zone }).toInstant().toString();
  return {
    endOn: today.toString(),
    start: startOf(today.subtract({ days: LIBRARY_USAGE_WINDOW_DAYS - 1 })),
    end: startOf(today.add({ days: 1 })),
  };
};

/**
 * Uses before this instant are outside every organization's window: a day
 * earlier than the earliest start any zone's window can have at `now`.
 */
const libraryUsageExpiryCutoff = (now: Date): string =>
  Temporal.Instant.fromEpochMilliseconds(now.getTime())
    .subtract({ hours: (LIBRARY_USAGE_WINDOW_DAYS + 1) * 24 })
    .toString();

export type LibraryUsageItemKey = {
  organizationId: SafeId<"organization">;
  itemKind: LibraryUsageItemKind;
  itemId: string;
};

const textArray = (values: readonly string[], type: SQL): SQL =>
  sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::${type}`;

/** The effective zone of each organization among `keys`, in one read. */
const zonesOf = async (
  tx: Pick<Transaction, "select">,
  keys: readonly LibraryUsageItemKey[],
): Promise<(key: LibraryUsageItemKey) => TimeZoneId> => {
  const organizationIds = [...new Set(keys.map((key) => key.organizationId))];
  const rows = await tx
    .select({
      organizationId: organizationSettings.organizationId,
      ...organizationTimeZoneColumns,
    })
    .from(organizationSettings)
    .where(inArray(organizationSettings.organizationId, organizationIds));
  const zones = new Map(
    rows.map((row) => [row.organizationId, effectiveOrganizationTimeZone(row)]),
  );
  // An organization that never saved settings has the default zone.
  const defaultZone = effectiveOrganizationTimeZone({
    timeZone: null,
    practiceJurisdictions: [],
  });
  return (key) => zones.get(key.organizationId) ?? defaultZone;
};

/** Uses per week, oldest first: week 0 is the seven days ending today. */
const weeklyCounts = sql.join(
  Array.from(
    { length: LIBRARY_USAGE_WEEKS },
    (_, index) =>
      sql`(count(*) FILTER (WHERE counted.week = ${sql.raw(String(LIBRARY_USAGE_WEEKS - 1 - index))}))::integer`,
  ),
  sql`, `,
);

/**
 * Derives the counts of `keys` from their uses inside each organization's
 * window ending on its today at `now`, and schedules the next recount for
 * when that window moves; uses after the window keep the item due, and only
 * an item with no use left in or after it has nothing due. A change of the
 * organization's zone moves its window, so it marks every item due
 * ({@link LIBRARY_USAGE_DUE_NOW}).
 * The window's counts depend on the uses alone, so running it again writes
 * the same row; the all-time count gains each use not yet counted, and
 * marks it, so running it again adds nothing. Callers hold the rows' locks:
 * a use recorded meanwhile waits and then marks the row due.
 */
export const recountLibraryUsageItems = async (
  tx: Pick<Transaction, "execute" | "select">,
  { keys, now }: { keys: readonly LibraryUsageItemKey[]; now: Date },
): Promise<number> => {
  if (keys.length === 0) {
    return 0;
  }
  const zoneOf = await zonesOf(tx, keys);
  const targets = keys.map((key) => {
    const zone = zoneOf(key);
    return { key, zone, window: libraryUsageWindow(now, zone) };
  });
  const column = (
    values: (target: (typeof targets)[number]) => string,
    type: SQL,
  ) => textArray(targets.map(values), type);
  const updated = await tx.execute<{ item_id: string }>(sql`
    WITH target AS (
      SELECT *
      FROM unnest(
        ${column((target) => target.key.organizationId, sql`varchar[]`)},
        ${column((target) => target.key.itemKind, sql`text[]`)},
        ${column((target) => target.key.itemId, sql`uuid[]`)},
        ${column((target) => target.zone, sql`text[]`)},
        ${column((target) => target.window.endOn, sql`date[]`)},
        ${column((target) => target.window.start, sql`timestamptz[]`)},
        ${column((target) => target.window.end, sql`timestamptz[]`)}
      ) AS target(organization_id, item_kind, item_id, zone, end_on, window_start, window_end)
    ),
    -- One index range per item: only its uses inside the window are read,
    -- however many other uses the table holds.
    counted AS (
      SELECT target.organization_id, target.item_kind, target.item_id,
        target.end_on, target.window_end,
        window_uses.uses, window_uses.people, window_uses.weekly,
        (
          SELECT min(later.occurred_at)
          FROM ${libraryUsageEvents} AS later
          WHERE later.organization_id = target.organization_id
            AND later.item_kind = target.item_kind
            AND later.item_id = target.item_id
            AND later.occurred_at >= target.window_end
        ) AS first_later_use
      FROM target
      CROSS JOIN LATERAL (
        SELECT count(*)::integer AS uses,
          count(DISTINCT counted.user_id)::integer AS people,
          ARRAY[${weeklyCounts}]::integer[] AS weekly
        FROM (
          SELECT event.user_id,
            (target.end_on - (event.occurred_at AT TIME ZONE target.zone)::date) / 7 AS week
          FROM ${libraryUsageEvents} AS event
          WHERE event.organization_id = target.organization_id
            AND event.item_kind = target.item_kind
            AND event.item_id = target.item_id
            AND event.occurred_at >= target.window_start
            AND event.occurred_at < target.window_end
        ) AS counted
      ) AS window_uses
    ),
    -- Each use is added to the all-time count once, whatever its age, and
    -- marked so no later recount adds it again.
    newly_counted AS (
      UPDATE ${libraryUsageEvents} AS event
      SET all_time_counted = true
      FROM target
      WHERE event.organization_id = target.organization_id
        AND event.item_kind = target.item_kind
        AND event.item_id = target.item_id
        AND NOT event.all_time_counted
      RETURNING event.organization_id, event.item_kind, event.item_id, event.occurred_at
    ),
    added AS (
      SELECT organization_id, item_kind, item_id,
        count(*)::integer AS uses, max(occurred_at) AS last_used_at
      FROM newly_counted
      GROUP BY organization_id, item_kind, item_id
    )
    UPDATE ${libraryUsageItems} AS item
    SET uses_90d = counted.uses,
      people_90d = counted.people,
      weekly_uses = counted.weekly,
      window_end_on = counted.end_on,
      all_time_uses = item.all_time_uses + COALESCE(added.uses, 0),
      last_used_at = GREATEST(item.last_used_at, added.last_used_at),
      refreshed_at = ${now.toISOString()}::timestamptz,
      -- Due again when the window moves, or at once for a use recorded after
      -- the window this run judged (a run claimed late, a clock behind the
      -- writer's): an item is never left without a recount while a use of
      -- it is uncounted. Nothing is due only when no use is left at all.
      refresh_due_at = CASE
        WHEN counted.uses > 0 OR counted.first_later_use IS NOT NULL
          THEN LEAST(counted.window_end, counted.first_later_use)
      END
    FROM counted
    LEFT JOIN added
      ON added.organization_id = counted.organization_id
      AND added.item_kind = counted.item_kind
      AND added.item_id = counted.item_id
    WHERE item.organization_id = counted.organization_id
      AND item.item_kind = counted.item_kind
      AND item.item_id = counted.item_id
    RETURNING item.item_id`);
  return updated.length;
};

/**
 * A count's due time once it must be derived again now, keeping any earlier
 * one. A settings write that can change the organization's zone sets it on
 * every count of the organization, under that write's own audit event: the
 * zone decides the window, so counts judged in the old one are stale,
 * including those of items with nothing due.
 */
export const LIBRARY_USAGE_DUE_NOW = sql`LEAST(COALESCE(${libraryUsageItems.refreshDueAt}, now()), now())`;

/** The scheduler run a batch belongs to, and the time it judges at. */
export type LibraryUsageRun = {
  now: Date;
  runId: SafeId<"schedulerJobRun">;
};

/**
 * One run takes a batch of each queue, sized so that a run on full batches
 * stays well inside the job's read and write page budgets
 * (scheduled.library.recountUsage), as the query-perf fixture measures.
 */
export const LIBRARY_USAGE_RECOUNT_BATCH_SIZE = 80;
export const LIBRARY_USAGE_PURGE_BATCH_SIZE = 400;

/**
 * Recounts one batch of items whose counts are due, oldest due first. Rows a
 * concurrent recount or a recording use holds are skipped and stay due, so
 * overlapping runs split the queue instead of repeating it. The batch is
 * recorded as part of the scheduler run `runId`.
 */
export const recountDueLibraryUsage = async (
  db: SchedulerDb,
  { now, runId }: LibraryUsageRun,
): Promise<number> =>
  await withSkipLockedBatch({
    database: db,
    limit: LIBRARY_USAGE_RECOUNT_BATCH_SIZE,
    order: asc(libraryUsageItems.refreshDueAt),
    select: (tx) =>
      tx
        .select({
          organizationId: libraryUsageItems.organizationId,
          itemKind: libraryUsageItems.itemKind,
          itemId: libraryUsageItems.itemId,
        })
        .from(libraryUsageItems)
        .where(
          sql`${libraryUsageItems.refreshDueAt} <= ${now.toISOString()}::timestamptz`,
        )
        .$dynamic(),
    run: async (tx, keys) => {
      const recounted = await recountLibraryUsageItems(tx, { keys, now });
      await recordSystemAudit(tx, "system:library-usage-recount", {
        subject: runId,
        counts: { recountedItems: recounted, purgedUses: 0 },
      });
      return recounted;
    },
  });

/**
 * Deletes one batch of uses older than every window, whichever rows a
 * concurrent run has not locked. Counts
 * never read them (the recount filters by the window), so the purge changes
 * no count; it keeps the table to about ninety days of uses. The batch is
 * deleted by the row addresses its claim locked, so the delete reads only
 * those rows. The batch is recorded as part of the scheduler run `runId`.
 */
export const purgeExpiredLibraryUses = async (
  db: SchedulerDb,
  { now, runId }: LibraryUsageRun,
): Promise<number> => {
  // A use the all-time count has not taken yet is kept until a recount does.
  const expired = sql`${libraryUsageEvents.occurredAt} < ${libraryUsageExpiryCutoff(now)}::timestamptz AND ${libraryUsageEvents.allTimeCounted}`;
  return await withSkipLockedBatch({
    database: db,
    limit: LIBRARY_USAGE_PURGE_BATCH_SIZE,
    select: (tx) =>
      tx
        .select({ rowAddress: sql<string>`${libraryUsageEvents}.ctid::text` })
        .from(libraryUsageEvents)
        .where(expired)
        .$dynamic(),
    run: async (tx, rows) => {
      if (rows.length === 0) {
        return 0;
      }
      const deleted = await tx
        .delete(libraryUsageEvents)
        .where(
          sql`ctid = ANY(${textArray(
            rows.map(({ rowAddress }) => rowAddress),
            sql`tid[]`,
          )}) AND ${expired}`,
        )
        .returning({ itemId: libraryUsageEvents.itemId });
      await recordSystemAudit(tx, "system:library-usage-recount", {
        subject: runId,
        counts: { recountedItems: 0, purgedUses: deleted.length },
      });
      return deleted.length;
    },
  });
};
