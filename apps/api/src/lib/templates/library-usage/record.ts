import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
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
import {
  lockMemberAccessRow,
  withAggregateSavepoint,
} from "@/api/lib/db/aggregate-lock";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

/** The library item a use names. The built-in stella style has no row. */
type LibraryUsageItem =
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
 * result (the document, version, export, run or staged delivery the use
 * produced) makes a retry or replay of the same operation one use. A
 * `download` streamed straight back, an `email-answer` and an `mcp-call` leave
 * nothing durable, so each gets a fresh key.
 */
const LIBRARY_USE_OPERATION_SOURCES = [
  "chat-message",
  "download",
  "email-answer",
  "entity",
  "entity-version",
  "mcp-call",
  "playbook-run",
  "report-export",
  "template",
] as const;

type LibraryUseOperationSource = (typeof LIBRARY_USE_OPERATION_SOURCES)[number];

/** `source:id`, unique per item for one operation. */
export type LibraryUseOperationKey = `${LibraryUseOperationSource}:${string}`;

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
    : `${source}:${id}`;

/** The key for an id the server minted, which always fits. */
export const libraryUseOperationKey = (
  source: LibraryUseOperationSource,
  id: string,
): LibraryUseOperationKey =>
  tryLibraryUseOperationKey(source, id) ??
  panic(`A ${source} use needs a short id without whitespace`);

/** A key for an operation that leaves no durable id to name it by. */
export const freshLibraryUseOperationKey = (
  source: "download" | "email-answer" | "mcp-call",
): LibraryUseOperationKey => libraryUseOperationKey(source, Bun.randomUUIDv7());

export type LibraryUse = {
  item: LibraryUsageItem;
  operationKey: LibraryUseOperationKey;
};

/** One use of a template, named by the operation that delivered it. */
export const templateUse = (
  id: SafeId<"template">,
  operationKey: LibraryUseOperationKey,
): LibraryUse => ({ item: { kind: "template", id }, operationKey });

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

const textArray = (values: readonly string[]): SQL =>
  sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;

const uuidArray = (ids: readonly string[]): SQL =>
  sql`ARRAY[${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )}]::uuid[]`;

const idsOf = (
  uses: readonly LibraryUse[],
  kind: Exclude<LibraryUsageItem["kind"], "built_in_style">,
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
  // audit: skip - bookkeeping inside template fill, skill read and playbook run, which write their own audit events
  const resolved = resolvedItemsQuery(organizationId, uses);
  if (resolved === null) {
    return;
  }
  const keys = uses.map((use) => ({
    ...usageItemKey(use.item),
    operationKey: use.operationKey,
  }));
  // A use counts only against an item this statement just resolved and
  // marked due, so every counted use leaves its item due for a recount. One
  // the person cannot read here (deleted, or out of their reach since the
  // operation) resolves to no row and is not counted: an expected skip,
  // even when the item's row exists from someone else's use.
  await tx.execute(sql`
    WITH marked AS (
      INSERT INTO ${libraryUsageItems} (organization_id, item_kind, item_id, skill_id, template_id, playbook_id, style_set_id, refresh_due_at)
      SELECT ${organizationId}, resolved.item_kind, resolved.item_id, resolved.skill_id,
        resolved.template_id, resolved.playbook_id, resolved.style_set_id, now()
      FROM (${resolved}) AS resolved
      ON CONFLICT (organization_id, item_kind, item_id) DO UPDATE
        SET refresh_due_at = LEAST(COALESCE(${libraryUsageItems.refreshDueAt}, excluded.refresh_due_at), excluded.refresh_due_at)
      RETURNING organization_id, item_kind, item_id
    )
    INSERT INTO ${libraryUsageEvents} (organization_id, item_kind, item_id, operation_key, user_id)
    SELECT marked.organization_id, marked.item_kind, marked.item_id, used.operation_key, ${userId}
    FROM unnest(
      ${textArray(keys.map((key) => key.itemKind))},
      ${uuidArray(keys.map((key) => key.itemId))},
      ${textArray(keys.map((key) => key.operationKey))}
    ) AS used(item_kind, item_id, operation_key)
    JOIN marked
      ON marked.item_kind = used.item_kind
      AND marked.item_id = used.item_id
    ON CONFLICT DO NOTHING`);
};

/**
 * Records uses of library items inside the transaction of the operation that
 * used them, so a use is counted exactly when that operation commits. The
 * write runs in a savepoint: a failure to count (a lock timeout) is reported
 * and leaves the operation itself to commit, so counting never fails the work
 * it counts.
 */
export const recordLibraryUses = async (
  options: RecordLibraryUsesOptions,
): Promise<void> => {
  if (options.uses.length === 0) {
    return;
  }
  const recorded = await Result.tryPromise({
    try: async () =>
      await withAggregateSavepoint(options.tx, async (savepoint) => {
        await writeLibraryUses({ ...options, tx: savepoint });
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(recorded)) {
    observeFailure(recorded.error, { sink: RECORD_LIBRARY_USE_SINK });
  }
};

/**
 * Records uses in a transaction of their own, for an operation that was
 * accepted only after its own transaction committed (a review dispatched to
 * its queue). Never throws: the operation has already succeeded, so a failure
 * to count it is reported and nothing else.
 *
 * The person's membership is held first, as other member writes hold it:
 * account erasure and member removal lock it before they delete the
 * person's uses, so a use either lands before them and is deleted with the
 * rest, or finds the membership gone and is not recorded.
 */
export const recordLibraryUsesAfterCommit = async ({
  safeDb,
  ...options
}: Omit<RecordLibraryUsesOptions, "tx"> & {
  safeDb: SafeDb;
}): Promise<void> => {
  if (options.uses.length === 0) {
    return;
  }
  const recorded = await safeDb(async (tx) => {
    const membership = await lockMemberAccessRow({
      tx,
      organizationId: options.organizationId,
      userId: options.userId,
      mode: "share",
    });
    if (membership !== undefined) {
      await recordLibraryUses({ ...options, tx });
    }
  });
  if (Result.isError(recorded)) {
    observeFailure(recorded.error, { sink: RECORD_LIBRARY_USE_SINK });
  }
};
