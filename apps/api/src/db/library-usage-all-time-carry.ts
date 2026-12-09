/**
 * Online repair behind migration 20261209093214_library_usage_all_time,
 * which gives each library usage row its uses whatever their age
 * (`all_time_uses`, `last_used_at`). The recount adds every recorded use to
 * that count once. A row holding a use no recount has counted all time, with
 * no recount due now, is marked due, so its uses are counted at the next
 * recount rather than when its window next moves.
 *
 * Live code leaves no row pending: a recorded use marks its row due now,
 * which the recount moves on only after counting every use of the row. The
 * templates' former lifetime counters, which a companion repair moved into
 * the same counts, are dropped by migration
 * 20261209074349_drop_template_use_columns once it finds them empty.
 */
import {
  createPendingRowBackfill,
  type PendingRowBackfillOptions,
} from "./pending-row-backfill";

const LIBRARY_USAGE_ALL_TIME_MIGRATION =
  "20261209093214_library_usage_all_time";

const BATCH = 500;

/** A row holding a use not counted all time whose recount is not due now. */
const UNCOUNTED_NOT_DUE = `(
  (library_usage_items.refresh_due_at IS NULL OR library_usage_items.refresh_due_at > now())
  AND EXISTS (
    SELECT 1 FROM public.library_usage_events AS event
     WHERE event.organization_id = library_usage_items.organization_id
       AND event.item_kind = library_usage_items.item_kind
       AND event.item_id = library_usage_items.item_id
       AND NOT event.all_time_counted))`;

const createUncountedRecount = ({
  batchSize = BATCH,
  ...options
}: PendingRowBackfillOptions = {}) =>
  createPendingRowBackfill(
    {
      name: "library-usage-all-time-uncounted",
      introducedBy: LIBRARY_USAGE_ALL_TIME_MIGRATION,
      tableName: "library_usage_items",
      pending: UNCOUNTED_NOT_DUE,
      reason:
        "library usage rows recorded before uses counted all time await a recount",
      batchSize,
      // A marked row is due now and leaves the pending rows, so each batch
      // takes the next ones without a cursor.
      batch: async ({ tx, size, owed }) => {
        const marked = await tx.query(
          `UPDATE public.library_usage_items AS target
              SET refresh_due_at = now()
             FROM (
               SELECT library_usage_items.organization_id,
                      library_usage_items.item_kind,
                      library_usage_items.item_id
                 FROM public.library_usage_items
                WHERE ${owed}
                LIMIT $1
             ) AS owed_row
            WHERE target.organization_id = owed_row.organization_id
              AND target.item_kind = owed_row.item_kind
              AND target.item_id = owed_row.item_id
            RETURNING 1`,
          [size],
        );
        return marked.length === 0
          ? { cursor: null, done: true, value: 0 }
          : { cursor: null, done: false, value: marked.length };
      },
    },
    options,
  );

export const createLibraryUsageAllTimeCarry = (
  options: PendingRowBackfillOptions = {},
) => [createUncountedRecount(options)];

export const LIBRARY_USAGE_ALL_TIME_CARRY = createLibraryUsageAllTimeCarry();
