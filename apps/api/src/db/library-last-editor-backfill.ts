/**
 * Library items stored before they recorded their last editor get one where
 * history can name it, and stay without one where it cannot.
 *
 * The editor is the person behind the audit event of the change that set the
 * item's `updated_at`: the item's latest create, update or delete event
 * recorded no later than `AUDIT_WINDOW` after `updated_at`, taken only when it
 * is also no earlier than `AUDIT_WINDOW` before it. The window runs both ways
 * because one request writes both times from different clocks: an event
 * carries its transaction's start, before an `updated_at` the handler stamped
 * later, and a request that records its event after the write stores a later
 * time. A latest event earlier than the window means a later change history
 * did not record set `updated_at`, and the item keeps no editor rather than
 * naming the wrong person. Events after the window belong to changes that
 * left `updated_at` alone. Events a service performed name no person and are
 * skipped.
 *
 * Without such an event, an item never changed after it was created (its
 * `updated_at` within `NEVER_EDITED` of `created_at`) takes its creator, where
 * the table records one. Either way the person must still hold an account: an
 * erased one (`user.deleted_at` set, its profile anonymized) names no one.
 * Every other item keeps no editor.
 *
 * Only an item without an editor that history can attribute is pending. Each
 * batch writes only `updated_by`, guarded by `updated_by IS NULL`, so an edit
 * that lands first keeps its editor and a re-run changes nothing. The pass
 * finishes once, and only items stored before the migration added the column
 * owe one: an item stored since without an editor (a starter skill stella
 * seeds, a system write) never reopens it, nor makes a database that never
 * held an older item owe one. A finished repair reads its checkpoint, not the
 * table.
 */

import { panic } from "better-result";

import { isRecord } from "@/api/lib/type-guards";

import {
  createPendingRowBackfill,
  type PendingRowBackfillOptions,
} from "./pending-row-backfill";

export const LIBRARY_LAST_EDITOR_MIGRATION =
  "20261207120000_library_last_editor";

const BATCH = 500;
/** How far apart an edit's `updated_at` and its audit event may lie. */
const AUDIT_WINDOW = "interval '60 seconds'";
/** How far apart `created_at` and `updated_at` lie on a never-edited item. */
const NEVER_EDITED = "interval '1 second'";
/**
 * When the migration that added `updated_by` ran: items stored before it are
 * the ones a pass may owe. A ledger without the time owes every item.
 */
const COLUMN_ADDED = `COALESCE(
  (SELECT ledger.applied_at
     FROM drizzle.__drizzle_migrations AS ledger
    WHERE ledger.name = '${LIBRARY_LAST_EDITOR_MIGRATION}'),
  'infinity'::timestamptz)`;

type LibraryTable = {
  tableName: string;
  /** `AUDIT_RESOURCE_TYPE` of the item's events. */
  resourceType: string;
  /** The item's creator, or `NULL` where the table records none. */
  creator: (table: string) => string;
  /** Events that are not an edit by the person they name. */
  excludeEvent?: (table: string) => string;
};

const LIBRARY_TABLES = [
  {
    tableName: "templates",
    resourceType: "template",
    creator: (table) => `${table}.created_by`,
  },
  {
    tableName: "clauses",
    resourceType: "clause",
    creator: (table) => `${table}.created_by`,
  },
  {
    tableName: "style_sets",
    resourceType: "style_set",
    creator: (table) => `${table}.created_by`,
  },
  {
    // The owner of a starter skill stella seeded did not write it, and its
    // seeding records a create event in the owner's name.
    tableName: "agent_skills",
    resourceType: "agent_skill",
    creator: (table) =>
      `CASE WHEN ${table}.origin NOT IN ('default', 'bundled') THEN ${table}.user_id END`,
    excludeEvent: (table) =>
      `${table}.origin IN ('default', 'bundled') AND event.action = 'create'`,
  },
  {
    // A playbook records no creator, so history alone names its editor.
    tableName: "playbook_definitions",
    resourceType: "playbook",
    creator: () => "NULL",
  },
] as const satisfies readonly LibraryTable[];

/** The editor history attributes to a row of `table`, or NULL. */
const attributedEditorSql = ({
  tableName: table,
  resourceType,
  creator,
  ...rest
}: LibraryTable) => {
  const excluded =
    "excludeEvent" in rest && rest.excludeEvent !== undefined
      ? `AND NOT (${rest.excludeEvent(table)})`
      : "";
  // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- stored columns compared in the database, never a JS Date
  const withinWindowAfter = `event.created_at <= ${table}.updated_at + ${AUDIT_WINDOW}`;
  // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- stored columns compared in the database, never a JS Date
  const withinWindowBefore = `latest.created_at >= ${table}.updated_at - ${AUDIT_WINDOW}`;
  // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- stored columns compared in the database, never a JS Date
  const neverEdited = `${table}.updated_at <= ${table}.created_at + ${NEVER_EDITED}`;
  return `(SELECT editor.id
     FROM public."user" AS editor
    WHERE editor.deleted_at IS NULL
      AND editor.id = COALESCE(
    (SELECT latest.user_id
       FROM (SELECT event.user_id, event.created_at
               FROM public.audit_logs AS event
              WHERE event.organization_id = ${table}.organization_id
                AND event.resource_type = '${resourceType}'
                AND event.resource_id = ${table}.id::text
                AND event.action IN ('create', 'update', 'delete')
                AND event.performer_type <> 'service'
                AND ${withinWindowAfter}
                ${excluded}
              ORDER BY event.created_at DESC, event.id DESC
              LIMIT 1) AS latest
      WHERE ${withinWindowBefore}),
    CASE WHEN ${neverEdited}
         THEN ${creator(table)} END
  ))`;
};

const decodeId = (row: unknown): string =>
  isRecord(row) && typeof row["id"] === "string"
    ? row["id"]
    : panic("Invalid library item row");

const createLibraryLastEditorBackfill = (
  library: LibraryTable,
  { batchSize = BATCH, ...options }: PendingRowBackfillOptions = {},
) => {
  const table = library.tableName;
  const editor = attributedEditorSql(library);
  const pending = `${table}.updated_by IS NULL AND (${editor}) IS NOT NULL`;
  return createPendingRowBackfill(
    {
      name: `library-last-editor-${table.replaceAll("_", "-")}`,
      introducedBy: LIBRARY_LAST_EDITOR_MIGRATION,
      tableName: table,
      pending,
      reason: `${table} stored before last editors await the editor history names`,
      batchSize,
      finishedOnce: {
        // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- stored columns compared in the database, never a JS Date
        owed: `${table}.updated_by IS NULL AND ${table}.created_at < ${COLUMN_ADDED}`,
      },
      batch: async ({ tx, size, cursor }) => {
        const after = cursor === null ? "" : `AND ${table}.id > $2::uuid`;
        const ids = (
          await tx.query(
            `SELECT ${table}.id::text AS id
               FROM public.${table}
              WHERE ${pending} ${after}
              ORDER BY ${table}.id
              LIMIT $1`,
            cursor === null ? [size] : [size, cursor],
          )
        ).map(decodeId);
        const last = ids.at(-1);
        if (last === undefined) {
          return { cursor: null, done: true, value: 0 };
        }
        // One joined parameter: the migrate connection binds no arrays.
        await tx.query(
          `UPDATE public.${table}
              SET updated_by = ${editor}
            WHERE ${table}.id = ANY(string_to_array($1, ',')::uuid[])
              AND ${table}.updated_by IS NULL`,
          [ids.join(",")],
        );
        return { cursor: last, done: false, value: ids.length };
      },
    },
    options,
  );
};

export const createLibraryLastEditorBackfills = (
  options: PendingRowBackfillOptions = {},
) =>
  LIBRARY_TABLES.map((library) =>
    createLibraryLastEditorBackfill(library, options),
  );

export const LIBRARY_LAST_EDITOR_BACKFILLS = createLibraryLastEditorBackfills();
