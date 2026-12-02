import { asc, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { DAY_IN_MS, Temporal, todayFor } from "@stll/time";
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

/**
 * The ninety days a recount at `now` covers: whole days in the
 * organization's zone ending on its today, and when those counts go stale,
 * at its next midnight, when the window moves by a day. Instants are ISO
 * strings for the database to read at full precision.
 */
export const libraryUsageWindow = (now: Date, zone: TimeZoneId) => {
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
export const libraryUsageExpiryCutoff = (now: Date): string =>
  new Date(
    now.getTime() - (LIBRARY_USAGE_WINDOW_DAYS + 1) * DAY_IN_MS,
  ).toISOString();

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
 * an item with no use left in or after it has nothing due.
 * The result depends on the uses alone, so running it again writes the same
 * row. Callers hold the rows' locks: a use recorded meanwhile waits and then
 * marks the row due.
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
  // audit: skip - derived counts, recomputed from the uses they summarize.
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
    )
    UPDATE ${libraryUsageItems} AS item
    SET uses_90d = counted.uses,
      people_90d = counted.people,
      weekly_uses = counted.weekly,
      window_end_on = counted.end_on,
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
    WHERE item.organization_id = counted.organization_id
      AND item.item_kind = counted.item_kind
      AND item.item_id = counted.item_id
    RETURNING item.item_id`);
  return updated.length;
};

export const LIBRARY_USAGE_RECOUNT_BATCH_SIZE = 200;
export const LIBRARY_USAGE_PURGE_BATCH_SIZE = 1000;

/**
 * Recounts one batch of items whose counts are due, oldest due first. Rows a
 * concurrent recount or a recording use holds are skipped and stay due, so
 * overlapping runs split the queue instead of repeating it.
 */
export const recountDueLibraryUsage = async (
  db: SchedulerDb,
  now: Date,
): Promise<number> =>
  await withSkipLockedBatch({
    database: db,
    limit: LIBRARY_USAGE_RECOUNT_BATCH_SIZE,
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
        .orderBy(asc(libraryUsageItems.refreshDueAt))
        .limit(LIBRARY_USAGE_RECOUNT_BATCH_SIZE)
        .$dynamic(),
    run: async (tx, keys) => await recountLibraryUsageItems(tx, { keys, now }),
  });

/**
 * Deletes one batch of uses older than every window, oldest first. Counts
 * never read them (the recount filters by the window), so the purge changes
 * no count; it keeps the table to about ninety days of uses. The batch is
 * deleted by the row addresses its claim locked, so the delete reads only
 * those rows.
 */
export const purgeExpiredLibraryUses = async (
  db: SchedulerDb,
  now: Date,
): Promise<number> => {
  const expired = sql`${libraryUsageEvents.occurredAt} < ${libraryUsageExpiryCutoff(now)}::timestamptz`;
  return await withSkipLockedBatch({
    database: db,
    limit: LIBRARY_USAGE_PURGE_BATCH_SIZE,
    select: (tx) =>
      tx
        .select({ rowAddress: sql<string>`${libraryUsageEvents}.ctid::text` })
        .from(libraryUsageEvents)
        .where(expired)
        .orderBy(asc(libraryUsageEvents.occurredAt))
        .limit(LIBRARY_USAGE_PURGE_BATCH_SIZE)
        .$dynamic(),
    run: async (tx, rows) => {
      if (rows.length === 0) {
        return 0;
      }
      // audit: skip - retention expiry of usage rows under the aggregated
      // scheduler audit; no count changes.
      const deleted = await tx
        .delete(libraryUsageEvents)
        .where(
          sql`ctid = ANY(${textArray(
            rows.map(({ rowAddress }) => rowAddress),
            sql`tid[]`,
          )}) AND ${expired}`,
        )
        .returning({ itemId: libraryUsageEvents.itemId });
      return deleted.length;
    },
  });
};

/**
 * Erases a person's uses in every organization and marks the items they used
 * for a recount, which drops them from the totals and the people count. Runs
 * in the account deletion transaction (the owning role); the user row itself
 * is kept, so the foreign key's cascade never fires.
 */
export const eraseLibraryUsesOf = async (
  tx: Pick<Transaction, "execute">,
  userId: SafeId<"user">,
): Promise<void> => {
  // audit: skip - the account deletion request records this erasure.
  await tx.execute(sql`
    WITH erased AS (
      DELETE FROM ${libraryUsageEvents}
      WHERE user_id = ${userId}
      RETURNING organization_id, item_kind, item_id
    )
    UPDATE ${libraryUsageItems} AS item
    SET refresh_due_at = LEAST(COALESCE(item.refresh_due_at, now()), now())
    FROM (SELECT DISTINCT organization_id, item_kind, item_id FROM erased) AS erased
    WHERE item.organization_id = erased.organization_id
      AND item.item_kind = erased.item_kind
      AND item.item_id = erased.item_id`);
};
