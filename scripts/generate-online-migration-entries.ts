import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ENTRY_REGISTRY_FILE,
  type RegisteredEntry,
  registeredEntryOf,
  serializeEntryRegistry,
} from "./online-migration-entry-registry";
import {
  LEGACY_REVISIONS_LEDGER,
  parseLegacyRevisions,
} from "./online-migration-legacy-revisions";

const directory = fileURLToPath(
  new URL("../apps/api/src/db/online-migration-entries/", import.meta.url),
);
const drizzle = fileURLToPath(new URL("../apps/api/drizzle/", import.meta.url));
const output = fileURLToPath(
  new URL(
    "../apps/api/src/db/online-migration-entries.gen.ts",
    import.meta.url,
  ),
);
const maintenanceOutput = fileURLToPath(
  new URL(
    "../apps/api/src/db/online-maintenance-entries.gen.ts",
    import.meta.url,
  ),
);
const registryOutput = fileURLToPath(
  new URL(`../${ENTRY_REGISTRY_FILE}`, import.meta.url),
);
const legacyRevisions = parseLegacyRevisions(
  readFileSync(
    fileURLToPath(new URL(`../${LEGACY_REVISIONS_LEDGER}`, import.meta.url)),
    "utf-8",
  ),
  LEGACY_REVISIONS_LEDGER,
);

/** A drizzle migration folder name: its 14-digit stamp, then its name. */
const MIGRATION_FOLDER = /^[0-9]{14}_[a-z0-9_-]+$/u;

const stems = readdirSync(directory)
  .filter((name) => name.endsWith(".ts"))
  .toSorted()
  .map((name) => name.slice(0, -3));

const fieldOf = (value: unknown, field: string): unknown => {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const read: unknown = Reflect.get(value, field);
  return read;
};

// Checks the evaluated entries, not their source text, so no spelling of a
// field (a constant, a spread, a wrapped line) passes unchecked.
const problemsOf = (stem: string, entry: unknown): string[] => {
  const revision = fieldOf(entry, "revision");
  const introducedBy = fieldOf(entry, "introducedBy");
  const problems: string[] = [];
  if (fieldOf(entry, "id") !== stem) {
    problems.push("the entry's id must equal its file name");
  }
  const frozen = legacyRevisions.get(stem);
  if (frozen !== undefined) {
    if (revision !== frozen || introducedBy !== undefined) {
      problems.push(
        `a legacy entry keeps its frozen revision ${frozen} and sets no introducedBy`,
      );
    }
    return problems;
  }
  if (revision !== undefined) {
    problems.push(
      "new entries take no revision; set introducedBy to the migration folder that introduces the entry",
    );
  } else if (
    typeof introducedBy !== "string" ||
    !MIGRATION_FOLDER.test(introducedBy)
  ) {
    problems.push(
      "set introducedBy to the migration folder that introduces the entry",
    );
  } else if (!existsSync(`${drizzle}${introducedBy}/migration.sql`)) {
    problems.push(
      `introducedBy names ${introducedBy}, which is not a migration in apps/api/drizzle; re-stamp with bun scripts/migration-restamp.ts --write --base origin/main`,
    );
  }
  return problems;
};

const evaluated = await Promise.all(
  stems.map(async (stem) => {
    const loaded: unknown = await import(
      pathToFileURL(`${directory}${stem}.ts`).href
    );
    return { stem, entry: fieldOf(loaded, "default") };
  }),
);
const problems: string[] = [];
const registry: RegisteredEntry[] = [];
for (const { stem, entry } of evaluated) {
  for (const item of problemsOf(stem, entry).map(
    (problem) => `${stem}: ${problem}`,
  )) {
    problems.push(item);
  }
  const registered = registeredEntryOf(entry);
  if (registered.success) {
    registry.push(registered.entry);
  } else {
    problems.push(`${stem}: ${registered.problem}`);
  }
}
if (problems.length > 0) {
  process.stderr.write(
    `Online migration entries are invalid:\n${problems.map((problem) => `- ${problem}`).join("\n")}\n`,
  );
  process.exit(1);
}

const exportLine = (stem: string) =>
  `export { default as ${stem.replaceAll("-", "_")} } from "./online-migration-entries/${stem}";`;
// A reader of the maintenance units imports these alone: the full index
// reaches every feature's entries.
const maintenanceStems = evaluated.flatMap(({ stem, entry }) =>
  fieldOf(entry, "type") === "maintenance" ? [stem] : [],
);
const outputs = [
  {
    file: output,
    expected: `${stems.map(exportLine).join("\n")}\n`,
    stale: "Online migration entry index is stale",
  },
  {
    file: maintenanceOutput,
    expected: `${maintenanceStems.map(exportLine).join("\n")}\n`,
    stale: "Online maintenance entry index is stale",
  },
  {
    file: registryOutput,
    expected: serializeEntryRegistry(registry),
    stale: "Online migration entry registry is stale",
  },
];
for (const { file, expected, stale } of outputs) {
  if (!process.argv.includes("--check")) {
    writeFileSync(file, expected);
  } else if (!existsSync(file) || readFileSync(file, "utf-8") !== expected) {
    process.stderr.write(
      `${stale}; run bun scripts/generate-online-migration-entries.ts\n`,
    );
    process.exitCode = 1;
  }
}
