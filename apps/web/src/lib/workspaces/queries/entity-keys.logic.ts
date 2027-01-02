/**
 * The query keys of a matter's entities, apart from the entity queries: a
 * loading view reads an entity the cache already holds by its key without
 * loading the query module.
 */

/** Every entity query of a matter starts with this. */
export const entitiesRootKey = (workspaceId: string) => [
  "entities",
  workspaceId,
];

/** A matter's entities without their fields, and what is counted from them. */
export const entitySummariesKey = (workspaceId: string) => [
  ...entitiesRootKey(workspaceId),
  "summaries",
];

/** How many entities a matter holds. */
export const entitySummariesCountKey = (workspaceId: string) => [
  ...entitySummariesKey(workspaceId),
  "count",
];

/** One entity of a matter, as the entity page reads it. */
export const entityDetailKey = (workspaceId: string, entityId: string) => [
  ...entitiesRootKey(workspaceId),
  entityId,
];

/**
 * Every read filed under one entity, by what it shows: only that entity's own
 * data, or data of other entities too (their names, say), which a change to
 * any of those entities makes stale.
 */
const ENTITY_READ_SPAN = {
  versions: "own",
  "docx-suggestions": "own",
  "sharepoint-link": "own",
  "sharepoint-conflicts": "own",
  "hidden-text": "own",
  similar: "many",
} as const satisfies Record<string, "own" | "many">;

const OWN_ENTITY_READS: ReadonlySet<unknown> = new Set(
  Object.entries(ENTITY_READ_SPAN)
    .filter(([, span]) => span === "own")
    .map(([read]) => read),
);

/** A read filed under one entity, so a change to that entity refreshes it. */
export const entityReadKey = (
  workspaceId: string,
  entityId: string,
  read: keyof typeof ENTITY_READ_SPAN,
) => [...entityDetailKey(workspaceId, entityId), read];

/** Whether the segment after the entity id names a read of its own data. */
export const isOwnEntityRead = (read: unknown): boolean =>
  OWN_ENTITY_READS.has(read);

/** Every version-history read of one entity starts with this. */
export const entityVersionsRootKey = (workspaceId: string, entityId: string) =>
  entityReadKey(workspaceId, entityId, "versions");
