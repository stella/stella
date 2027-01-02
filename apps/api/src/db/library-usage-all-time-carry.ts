/**
 * Online repairs behind migration 20261209093214_library_usage_all_time,
 * which gives each library usage row its uses whatever their age
 * (`all_time_uses`, `last_used_at`). The recount adds every recorded use to
 * that count once. These carry what no recorded use holds, and make sure the
 * recount reaches every recorded use soon:
 *
 * - Each template's former lifetime counter (`templates.use_count`,
 *   `templates.last_used_at`), which stopped counting when uses started being
 *   recorded, is moved into the template's usage row (started if it has
 *   none). It holds no recorded use, so nothing is counted twice. The
 *   statement that adds it also zeroes it, so a rerun finds nothing left to
 *   add, and the migration that drops those columns can check they hold
 *   nothing.
 * - A row holding a use no recount has counted all time, with no recount
 *   due now, is marked due, so its uses are counted at the next recount
 *   rather than when its window next moves.
 *
 * Live code leaves neither pending: no release writes the former counters,
 * and a recorded use marks its row due now, which the recount moves on only
 * after counting every use of the row.
 */
import { panic } from "better-result";

import { isRecord } from "@/api/lib/type-guards";

import {
  createPendingRowBackfill,
  type PendingRowBackfillOptions,
} from "./pending-row-backfill";

const LIBRARY_USAGE_ALL_TIME_MIGRATION =
  "20261209093214_library_usage_all_time";

const BATCH = 500;

const decodeId = (row: unknown): string =>
  isRecord(row) && typeof row["id"] === "string"
    ? row["id"]
    : panic("Invalid template row");

const createTemplateCounterCarry = ({
  batchSize = BATCH,
  ...options
}: PendingRowBackfillOptions = {}) =>
  createPendingRowBackfill(
    {
      name: "library-usage-all-time-template-counters",
      introducedBy: LIBRARY_USAGE_ALL_TIME_MIGRATION,
      tableName: "templates",
      pending:
        "(templates.use_count <> 0 OR templates.last_used_at IS NOT NULL)",
      reason:
        "templates' former lifetime use counters await their move into the all-time counts",
      batchSize,
      walk: { workspaceSized: true, needsIndexes: [] },
      batch: async ({ tx, size, cursor, owed }) => {
        const after = cursor === null ? "" : "AND templates.id > $2::uuid";
        const ids = (
          await tx.query(
            `SELECT templates.id::text AS id
               FROM public.templates
              WHERE ${owed} ${after}
              ORDER BY templates.id
              LIMIT $1`,
            cursor === null ? [size] : [size, cursor],
          )
        ).map(decodeId);
        const last = ids.at(-1);
        if (last === undefined) {
          return { cursor: null, done: true, value: 0 };
        }
        // One statement: the counters it adds are those it zeroes. No
        // release writes them, and the backfill's checkpoint lock keeps its
        // batches apart. One joined parameter: the migrate connection binds
        // no arrays.
        // last-editor: none - moves a usage counter; a repair, not an edit
        await tx.query(
          `WITH moved AS (
             SELECT templates.id, templates.organization_id,
                    templates.use_count, templates.last_used_at
               FROM public.templates
              WHERE templates.id = ANY(string_to_array($1, ',')::uuid[])
                AND (templates.use_count <> 0 OR templates.last_used_at IS NOT NULL)
           ),
           zeroed AS (
             UPDATE public.templates
                SET use_count = 0, last_used_at = NULL
               FROM moved
              WHERE templates.id = moved.id
           )
           INSERT INTO public.library_usage_items AS item
             (organization_id, item_kind, item_id, template_id, all_time_uses, last_used_at)
           SELECT moved.organization_id, 'template', moved.id, moved.id,
                  moved.use_count, moved.last_used_at
             FROM moved
           ON CONFLICT (organization_id, item_kind, item_id) DO UPDATE
              SET all_time_uses = item.all_time_uses + excluded.all_time_uses,
                  last_used_at = GREATEST(item.last_used_at, excluded.last_used_at)`,
          [ids.join(",")],
        );
        return { cursor: last, done: false, value: ids.length };
      },
    },
    options,
  );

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
      walk: {
        workspaceSized: true,
        // Each usage row looks up its uncounted uses through this index.
        needsIndexes: ["library_usage_events_uncounted_idx"],
      },
      needsRepairs: {
        none: "The carry adds to the counts, this marks a recount due; a recount adds to what the carry left, whichever comes first.",
      },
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
) => [createTemplateCounterCarry(options), createUncountedRecount(options)];

export const LIBRARY_USAGE_ALL_TIME_CARRY = createLibraryUsageAllTimeCarry();
