import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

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
const legacyLedger: unknown = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL("online-migration-legacy-revisions.json", import.meta.url),
    ),
    "utf-8",
  ),
);
const legacyIds = new Set(
  typeof legacyLedger === "object" &&
    legacyLedger !== null &&
    "ids" in legacyLedger &&
    Array.isArray(legacyLedger.ids)
    ? legacyLedger.ids.filter((id): id is string => typeof id === "string")
    : [],
);

// Top-level entry fields sit at two-space indent; nested values declare their
// own `introducedBy` deeper, so these patterns read only the entry's own.
const ENTRY_ID = /^ {2}"?id"?: "([^"]+)",?$/mu;
const ENTRY_REVISION = /^ {2}"?revision"?:/mu;
const ENTRY_INTRODUCED_BY =
  /^ {2}"?introducedBy"?: "([0-9]{14}_[a-z0-9_-]+)",?$/mu;

const stems = readdirSync(directory)
  .filter((name) => name.endsWith(".ts"))
  .toSorted()
  .map((name) => name.slice(0, -3));

const problems: string[] = [];
const ids = new Set<string>();
for (const stem of stems) {
  const source = readFileSync(`${directory}${stem}.ts`, "utf-8");
  const id = ENTRY_ID.exec(source)?.at(1);
  if (id !== stem) {
    problems.push(`${stem}: the entry's id must equal its file name`);
  } else if (ids.has(id)) {
    problems.push(`${stem}: duplicate entry id`);
  }
  ids.add(stem);
  const introducedBy = ENTRY_INTRODUCED_BY.exec(source)?.at(1);
  if (legacyIds.has(stem)) {
    if (!ENTRY_REVISION.test(source) || introducedBy !== undefined) {
      problems.push(
        `${stem}: a legacy entry keeps its frozen integer revision`,
      );
    }
    continue;
  }
  if (ENTRY_REVISION.test(source)) {
    problems.push(
      `${stem}: new entries take no revision; set introducedBy to the migration folder that introduces the entry`,
    );
  } else if (introducedBy === undefined) {
    problems.push(
      `${stem}: set introducedBy to the migration folder that introduces the entry`,
    );
  } else if (!existsSync(`${drizzle}${introducedBy}/migration.sql`)) {
    problems.push(
      `${stem}: introducedBy names ${introducedBy}, which is not a migration in apps/api/drizzle; re-stamp with --update-references`,
    );
  }
}
if (problems.length > 0) {
  process.stderr.write(
    `Online migration entries are invalid:\n${problems.map((problem) => `- ${problem}`).join("\n")}\n`,
  );
  process.exit(1);
}

const lines = stems.map(
  (stem) =>
    `export { default as ${stem.replaceAll("-", "_")} } from "./online-migration-entries/${stem}";`,
);
const expected = `${lines.join("\n")}\n`;
if (process.argv.includes("--check")) {
  const actual = readFileSync(output, "utf-8");
  if (actual !== expected) {
    process.stderr.write(
      "Online migration entry index is stale; run bun scripts/generate-online-migration-entries.ts\n",
    );
    process.exitCode = 1;
  }
} else {
  writeFileSync(output, expected);
}
