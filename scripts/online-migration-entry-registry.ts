/**
 * The committed registry of online migration entries: what every entry module
 * evaluates to, with the name and definition of each index it builds.
 * `generate-online-migration-entries.ts` imports the entries and writes it,
 * and its `--check` fails when the file and the entries disagree, so a check
 * can compare two commits without reading an entry's source.
 */
import { panic } from "better-result";
import * as v from "valibot";

import {
  ONLINE_LIFECYCLE,
  type OnlineMigrationEntry,
} from "../apps/api/src/db/online-migration-entry";
import type { RequiredMigrationIndex } from "../apps/api/src/lib/db/required-migration-index";

export const ENTRY_REGISTRY_FILE =
  "apps/api/src/db/online-migration-entries.gen.json";

// `definitionBody` is the definition as Postgres prints it: the migration
// runner compares it with the built index, so every entry already uses that
// spelling.
const indexSchema = v.object({
  name: v.pipe(v.string(), v.minLength(1)),
  tableName: v.pipe(v.string(), v.minLength(1)),
  isUnique: v.boolean(),
  definitionBody: v.pipe(v.string(), v.minLength(1)),
}) satisfies v.GenericSchema<unknown, RequiredMigrationIndex>;

const cutoverSchema = v.object({
  staged: indexSchema,
  final: indexSchema,
  legacy: indexSchema,
});

const entryFields = {
  id: v.pipe(v.string(), v.minLength(1)),
  lifecycle: v.enum(ONLINE_LIFECYCLE),
};

/** The entry types that build no index. */
const NO_INDEX_TYPES = [
  "constraints",
  "maintenance",
  "repairs",
  "replacements",
] as const satisfies readonly OnlineMigrationEntry["type"][];
const otherEntrySchema = v.object({
  ...entryFields,
  type: v.picklist(NO_INDEX_TYPES),
});

const registeredEntrySchema = v.variant("type", [
  v.object({
    ...entryFields,
    type: v.literal("indexes"),
    indexes: v.array(indexSchema),
  }),
  v.object({
    ...entryFields,
    type: v.literal("cutovers"),
    cutovers: v.array(cutoverSchema),
  }),
  otherEntrySchema,
]);

export type RegisteredIndex = v.InferOutput<typeof indexSchema>;
export type RegisteredEntry = v.InferOutput<typeof registeredEntrySchema>;

/** An entry module's default export, read for what the registry records. */
const evaluatedEntrySchema = v.variant("type", [
  v.object({
    ...entryFields,
    type: v.literal("indexes"),
    values: v.array(indexSchema),
  }),
  v.object({
    ...entryFields,
    type: v.literal("cutovers"),
    values: v.array(cutoverSchema),
  }),
  otherEntrySchema,
]);

type EvaluatedEntryResult =
  | { success: true; entry: RegisteredEntry }
  | { success: false; problem: string };

/** What the registry records of an evaluated entry, however it was written. */
export const registeredEntryOf = (evaluated: unknown): EvaluatedEntryResult => {
  const parsed = v.safeParse(evaluatedEntrySchema, evaluated);
  if (!parsed.success) {
    return {
      success: false,
      problem: `the entry cannot be registered: ${parsed.issues
        .map((issue) => `${v.getDotPath(issue) ?? "entry"}: ${issue.message}`)
        .join("; ")}`,
    };
  }
  const { output } = parsed;
  switch (output.type) {
    case "indexes": {
      const { id, lifecycle, type, values } = output;
      return {
        success: true,
        entry: { id, lifecycle, type, indexes: values },
      };
    }
    case "cutovers": {
      const { id, lifecycle, type, values } = output;
      return {
        success: true,
        entry: { id, lifecycle, type, cutovers: values },
      };
    }
    case "constraints":
    case "maintenance":
    case "repairs":
    case "replacements":
      return { success: true, entry: output };
    default:
      output satisfies never;
      return panic("Unhandled online migration entry type");
  }
};

export const serializeEntryRegistry = (
  entries: readonly RegisteredEntry[],
): string => `${JSON.stringify(entries, null, 2)}\n`;

export const parseEntryRegistry = (
  text: string,
  label: string,
): readonly RegisteredEntry[] => {
  const parsed = v.safeParse(v.array(registeredEntrySchema), JSON.parse(text));
  return parsed.success
    ? parsed.output
    : panic(
        `${label} is not a registry of online migration entries; run bun scripts/generate-online-migration-entries.ts`,
      );
};

/** The indexes an entry builds: a cutover's staged index, then its final one. */
export const indexesBuiltBy = (
  entry: RegisteredEntry,
): readonly RegisteredIndex[] => {
  switch (entry.type) {
    case "indexes":
      return entry.indexes;
    case "cutovers":
      return entry.cutovers.flatMap(({ staged, final }) => [staged, final]);
    case "constraints":
    case "maintenance":
    case "repairs":
    case "replacements":
      return [];
    default:
      entry satisfies never;
      return panic("Unhandled online migration entry type");
  }
};
