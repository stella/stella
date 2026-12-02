import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  agentSkills,
  BUILT_IN_STYLE_USAGE_ITEM_ID,
  libraryUsageEvents,
  libraryUsageItems,
  playbookDefinitions,
  styleSets,
  templates,
} from "@/api/db/schema";
import type { LibraryUsageItemKind } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateSavepoint } from "@/api/lib/db/aggregate-lock";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

/** The library item a use names. The built-in stella style has no row. */
export type LibraryUsageItem =
  | { kind: "skill"; id: SafeId<"agentSkill"> }
  | { kind: "template"; id: SafeId<"template"> }
  | { kind: "playbook"; id: SafeId<"playbookDefinition"> }
  | { kind: "style_set"; id: SafeId<"styleSet"> }
  | { kind: "built_in_style" };

/** A style a document or template starts from. */
export type LibraryStyleItem = Extract<
  LibraryUsageItem,
  { kind: "style_set" | "built_in_style" }
>;

/**
 * What a use's operation key is derived from. A key that names a durable
 * result (the document, version, export or run the use produced) makes a
 * retry or replay of the same operation one use; `download` and `mcp-call`
 * name operations that leave nothing durable, so each gets a fresh key.
 */
const LIBRARY_USE_OPERATION_SOURCES = [
  "chat-message",
  "download",
  "entity",
  "entity-version",
  "mcp-call",
  "playbook-run",
  "report-export",
  "template",
] as const;

type LibraryUseOperationSource = (typeof LIBRARY_USE_OPERATION_SOURCES)[number];

declare const libraryUseOperationKeyBrand: unique symbol;

/** `source:id`, unique per item for one operation. */
export type LibraryUseOperationKey = string & {
  readonly [libraryUseOperationKeyBrand]: true;
};

/** Ids longer than this would not fit the 200-character key column. */
const OPERATION_ID_MAX_LENGTH = 180;

/** The key for `id`, or null when `id` cannot name an operation (empty,
 *  with whitespace, or too long), for ids the server did not mint. */
export const tryLibraryUseOperationKey = (
  source: LibraryUseOperationSource,
  id: string,
): LibraryUseOperationKey | null =>
  id.length === 0 || id.length > OPERATION_ID_MAX_LENGTH || /\s/u.test(id)
    ? null
    : // The brand is the point: only this module writes the column's shape.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      (`${source}:${id}` as LibraryUseOperationKey);

/** The key for an id the server minted, which always fits. */
export const libraryUseOperationKey = (
  source: LibraryUseOperationSource,
  id: string,
): LibraryUseOperationKey =>
  tryLibraryUseOperationKey(source, id) ??
  panic(`A ${source} use needs a short id without whitespace`);

/** A key for an operation that leaves no durable id to name it by. */
export const freshLibraryUseOperationKey = (
  source: "download" | "mcp-call",
): LibraryUseOperationKey => libraryUseOperationKey(source, Bun.randomUUIDv7());

export type LibraryUse = {
  item: LibraryUsageItem;
  operationKey: LibraryUseOperationKey;
};

export type RecordLibraryUsesOptions = {
  /** The transaction of the operation that used the items, under the acting
   *  person's request role: the uses commit exactly when it does. */
  tx: Transaction;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  uses: readonly LibraryUse[];
};

const RECORD_LIBRARY_USE_SINK = failureSink({
  event: "library_usage.record_failed",
  expected: [],
});

class LibraryUseItemNotFoundError extends Error {
  override readonly name = "LibraryUseItemNotFoundError";
}

const uuidArray = (ids: readonly string[]): SQL =>
  sql`ARRAY[${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`;

type ResolvedItem = { itemKind: LibraryUsageItemKind; itemId: string };

const idsOf = <
  Kind extends Exclude<LibraryUsageItem["kind"], "built_in_style">,
>(
  uses: readonly LibraryUse[],
  kind: Kind,
): string[] => [
  ...new Set(
    uses.flatMap(({ item }) =>
      item.kind === kind && "id" in item ? [item.id] : [],
    ),
  ),
];

/**
 * The rows a set of uses counts against, each read from its own table in the
 * acting organization under the request role, so a use can only name an item
 * the person can see there. The built-in style needs no read.
 */
const resolvedItemsQuery = (
  organizationId: SafeId<"organization">,
  uses: readonly LibraryUse[],
): SQL | null => {
  const parts: SQL[] = [];
  const parent = (
    kind: LibraryUsageItemKind,
    table: SQL,
    ids: readonly string[],
    column: "skill_id" | "template_id" | "playbook_id" | "style_set_id",
  ) => {
    if (ids.length === 0) {
      return;
    }
    const pick = (name: typeof column) =>
      name === column ? sql`parent.id` : sql`NULL::uuid`;
    parts.push(sql`SELECT ${kind}::text AS item_kind, parent.id AS item_id,
      ${pick("skill_id")} AS skill_id, ${pick("template_id")} AS template_id,
      ${pick("playbook_id")} AS playbook_id, ${pick("style_set_id")} AS style_set_id
      FROM ${table} parent
      WHERE parent.id = ANY(${uuidArray(ids)}) AND parent.organization_id = ${organizationId}`);
  };
  parent("skill", sql`${agentSkills}`, idsOf(uses, "skill"), "skill_id");
  parent("template", sql`${templates}`, idsOf(uses, "template"), "template_id");
  parent(
    "playbook",
    sql`${playbookDefinitions}`,
    idsOf(uses, "playbook"),
    "playbook_id",
  );
  // A style set being deleted is no longer one a person can start from.
  parent(
    "style_set",
    sql`${styleSets}`,
    idsOf(uses, "style_set"),
    "style_set_id",
  );
  if (uses.some(({ item }) => item.kind === "built_in_style")) {
    parts.push(sql`SELECT 'style_set'::text AS item_kind,
      ${BUILT_IN_STYLE_USAGE_ITEM_ID}::uuid AS item_id, NULL::uuid AS skill_id,
      NULL::uuid AS template_id, NULL::uuid AS playbook_id, NULL::uuid AS style_set_id`);
  }
  return parts.length === 0 ? null : sql.join(parts, sql` UNION ALL `);
};

const usageItemKey = (
  item: LibraryUsageItem,
): { itemKind: LibraryUsageItemKind; itemId: string } => {
  switch (item.kind) {
    case "skill":
    case "template":
    case "playbook":
    case "style_set":
      return { itemKind: item.kind, itemId: item.id };
    case "built_in_style":
      return { itemKind: "style_set", itemId: BUILT_IN_STYLE_USAGE_ITEM_ID };
    default:
      item satisfies never;
      return panic("Unhandled library usage item");
  }
};

const writeLibraryUses = async ({
  tx,
  organizationId,
  userId,
  uses,
}: RecordLibraryUsesOptions): Promise<void> => {
  const resolved = resolvedItemsQuery(organizationId, uses);
  if (resolved === null) {
    return;
  }
  // audit: skip - usage counting is bookkeeping of an operation its own
  // handler audits; the row marks the item for the scheduled recount.
  const marked = await tx.execute<{
    item_kind: LibraryUsageItemKind;
    item_id: string;
  }>(sql`
    INSERT INTO ${libraryUsageItems} (organization_id, item_kind, item_id, skill_id, template_id, playbook_id, style_set_id, refresh_due_at)
    SELECT ${organizationId}, resolved.item_kind, resolved.item_id, resolved.skill_id,
      resolved.template_id, resolved.playbook_id, resolved.style_set_id, now()
    FROM (${resolved}) AS resolved
    ON CONFLICT (organization_id, item_kind, item_id) DO UPDATE
      SET refresh_due_at = LEAST(COALESCE(${libraryUsageItems.refreshDueAt}, excluded.refresh_due_at), excluded.refresh_due_at)
    RETURNING item_kind, item_id`);
  const found = new Set(
    marked.map(({ item_kind, item_id }) =>
      JSON.stringify([item_kind, item_id] satisfies [string, string]),
    ),
  );
  const rows: ResolvedItem[] = [];
  const events: (typeof libraryUsageEvents.$inferInsert)[] = [];
  for (const use of uses) {
    const key = usageItemKey(use.item);
    if (!found.has(JSON.stringify([key.itemKind, key.itemId]))) {
      rows.push(key);
      continue;
    }
    events.push({
      organizationId,
      itemKind: key.itemKind,
      itemId: key.itemId,
      operationKey: use.operationKey,
      userId,
    });
  }
  if (events.length > 0) {
    // audit: skip - the use's operation is audited by its own handler.
    await tx.insert(libraryUsageEvents).values(events).onConflictDoNothing();
  }
  if (rows.length > 0) {
    // The operation just read these items, so one missing here was deleted
    // or moved in the meantime: the use is not counted, and that is said.
    observeFailure(
      new LibraryUseItemNotFoundError(
        `Library usage named ${String(rows.length)} item(s) the organization no longer has`,
      ),
      { sink: RECORD_LIBRARY_USE_SINK },
    );
  }
};

/**
 * Records uses of library items inside the transaction of the operation that
 * used them, so a use is counted exactly when that operation commits. The
 * write runs in a savepoint: a failure to count (an item deleted in the
 * meantime, a lock timeout) is reported and leaves the operation itself to
 * commit, so counting never fails the work it counts.
 */
export const recordLibraryUses = async (
  options: RecordLibraryUsesOptions,
): Promise<void> => {
  if (options.uses.length === 0) {
    return;
  }
  try {
    await withAggregateSavepoint(options.tx, async (savepoint) => {
      await writeLibraryUses({ ...options, tx: savepoint });
    });
  } catch (error) {
    observeFailure(error, { sink: RECORD_LIBRARY_USE_SINK });
  }
};

/**
 * Records uses in a transaction of their own, for an operation that was
 * accepted only after its own transaction committed (a review dispatched to
 * its queue). Never throws: the operation has already succeeded, so a failure
 * to count it is reported and nothing else.
 */
export const recordLibraryUsesAfterCommit = async ({
  scopedDb,
  ...options
}: Omit<RecordLibraryUsesOptions, "tx"> & {
  scopedDb: ScopedDb;
}): Promise<void> => {
  if (options.uses.length === 0) {
    return;
  }
  try {
    await scopedDb(async (tx) => {
      await recordLibraryUses({ ...options, tx });
    });
  } catch (error) {
    observeFailure(error, { sink: RECORD_LIBRARY_USE_SINK });
  }
};
