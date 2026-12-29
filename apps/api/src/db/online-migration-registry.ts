import { panic } from "better-result";

import type { OnlineRepair } from "./online-migration-connection";
import * as entryModules from "./online-migration-entries.gen";
import type {
  OnlineMigrationEntry,
  OnlineRepairEntryName,
} from "./online-migration-entry";

/** A drizzle migration folder name: its 14-digit stamp, then its name. */
const MIGRATION_FOLDER = /^[0-9]{14}_[a-z0-9_-]+$/u;

type OrderKey =
  | { kind: "legacy"; revision: number }
  | { kind: "stamped"; introducedBy: string };

const orderKeyOf = (entry: OnlineMigrationEntry): OrderKey => {
  if (!entry.id) {
    return panic("Online migration entries require an id");
  }
  if (entry.revision !== undefined) {
    if (!Number.isSafeInteger(entry.revision) || entry.revision <= 0) {
      return panic(
        `Online migration entry ${entry.id} requires a positive integer revision`,
      );
    }
    return { kind: "legacy", revision: entry.revision };
  }
  if (!MIGRATION_FOLDER.test(entry.introducedBy)) {
    return panic(
      `Online migration entry ${entry.id} must name the migration folder that introduced it`,
    );
  }
  return { kind: "stamped", introducedBy: entry.introducedBy };
};

/**
 * Legacy entries first, by their frozen revisions; then every stamped entry,
 * by the migration that introduced it and then by id, so a new entry always
 * runs after every legacy one and two entries of one migration order the
 * same way everywhere.
 */
const compareOrder = (
  left: { id: string; key: OrderKey },
  right: { id: string; key: OrderKey },
): number => {
  if (left.key.kind === "legacy" && right.key.kind === "legacy") {
    return left.key.revision - right.key.revision;
  }
  if (left.key.kind === "legacy") {
    return -1;
  }
  if (right.key.kind === "legacy") {
    return 1;
  }
  if (left.key.introducedBy !== right.key.introducedBy) {
    return left.key.introducedBy < right.key.introducedBy ? -1 : 1;
  }
  if (left.id === right.id) {
    return 0;
  }
  return left.id < right.id ? -1 : 1;
};

export const orderOnlineMigrationEntries = (
  entries: readonly OnlineMigrationEntry[],
): readonly OnlineMigrationEntry[] => {
  const keyed = entries.map((entry) => ({
    entry,
    id: entry.id,
    key: orderKeyOf(entry),
  }));
  const ids = new Set<string>();
  const revisions = new Set<number>();
  for (const { id, key } of keyed) {
    if (ids.has(id)) {
      panic(`Online migration entry id ${id} is not unique`);
    }
    ids.add(id);
    if (key.kind === "legacy") {
      if (revisions.has(key.revision)) {
        panic(`Online migration entry revision ${key.revision} is not unique`);
      }
      revisions.add(key.revision);
    }
  }
  return keyed.toSorted(compareOrder).map(({ entry }) => entry);
};

// Typed per entry first: `Object.values` over the generated namespace itself
// would build a union of every entry's literal type, too large to represent.
const generatedEntries: Readonly<Record<string, OnlineMigrationEntry>> =
  entryModules;

export const ONLINE_MIGRATION_ENTRIES = orderOnlineMigrationEntries(
  Object.values(generatedEntries),
);

/** The single repair a repair entry declares. */
const requiredRepairOf = (name: OnlineRepairEntryName): OnlineRepair => {
  const entry = generatedEntries[name];
  const [repair, ...others] = entry?.type === "repairs" ? entry.values : [];
  return repair !== undefined && others.length === 0
    ? repair
    : panic(`Online migration entry ${name} must declare exactly one repair`);
};

/** The repair each index waits for, by index name. */
export const REQUIRED_REPAIRS: ReadonlyMap<string, OnlineRepair> = new Map(
  ONLINE_MIGRATION_ENTRIES.flatMap((entry) => {
    if (entry.type !== "indexes" || entry.requiredRepair === undefined) {
      return [];
    }
    const repair = requiredRepairOf(entry.requiredRepair);
    return entry.values.map(({ name }) => [name, repair] as const);
  }),
);
