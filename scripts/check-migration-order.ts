#!/usr/bin/env bun

import { panic } from "better-result";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { createSha256 } from "@stll/sha256/bun";

import aliasInventory from "../apps/api/src/lib/db/migration-alias-inventory.json" with { type: "json" };
import {
  findMalformedRequiresLines,
  findSortUnstableNames,
  validateRequires,
} from "../apps/api/src/lib/db/migration-ledger";
import { gitRunner, resolveMigrationOrderRefs } from "./migration-order-refs";
import {
  findFutureMigrationStamps,
  hasValidNewMigrationStamp,
  MIGRATION_FILE,
  MIGRATION_RESTAMP_COMMAND,
  MIGRATION_STAMP_FUTURE_TOLERANCE_MS,
  MIGRATION_TIMESTAMP,
  type MigrationIdentityChanges,
  readMigrationBaseSnapshot,
  runGit,
} from "./migration-stamps";

export {
  findFutureMigrationStamps,
  findMigrationTimestampViolations,
  readMigrationBaseSnapshot,
  readMigrationChanges,
} from "./migration-stamps";

type MigrationIdentityViolation =
  | { type: "invalid-name"; directory: string }
  | { type: "non-migration-file"; file: string }
  | { type: "removed-base-migration"; directory: string }
  | { type: "removed-non-migration-file"; file: string }
  | { type: "stale-timestamp"; directory: string; newestBaseDirectory: string };

const ONLINE_MIGRATION_ENTRIES = "apps/api/src/db/online-migration-entries";
const HASH = /^[0-9a-f]{64}$/u;
const REPO_ROOT = path.resolve(import.meta.dir, "..");
const SNAPSHOT_FILE = /^apps\/api\/drizzle\/[0-9]{14}_[^/]+\/snapshot\.json$/u;

type ListedRemoval = { file: string; reason: string };

/**
 * Files other than a `migration.sql` that a change removes from
 * apps/api/drizzle on purpose. A merged `migration.sql` is never removed,
 * listed or not. Drop an entry once its removal has merged.
 */
const LISTED_REMOVALS: readonly ListedRemoval[] = [];

export const findMigrationIdentityViolation = (
  {
    addedDirectories,
    removedDirectories,
    addedNonMigrationFiles,
    removedNonMigrationFiles,
  }: MigrationIdentityChanges,
  listedRemovals: readonly ListedRemoval[] = LISTED_REMOVALS,
): MigrationIdentityViolation | null => {
  const directory = removedDirectories.at(0);
  if (directory !== undefined) {
    return { type: "removed-base-migration", directory };
  }
  // `drizzle-kit generate` reads the snapshots on the base as its history.
  const removedFile = removedNonMigrationFiles.find(
    (removed) => !listedRemovals.some(({ file }) => file === removed),
  );
  if (removedFile !== undefined) {
    return { type: "removed-non-migration-file", file: removedFile };
  }
  // A new migration is SQL only: no check compares a new snapshot file with
  // the schema. Snapshots already on the base keep their format check below.
  const file = addedNonMigrationFiles.at(0);
  if (file !== undefined) {
    return { type: "non-migration-file", file };
  }
  for (const addedDirectory of addedDirectories) {
    if (!hasValidNewMigrationStamp(addedDirectory)) {
      return { type: "invalid-name", directory: addedDirectory };
    }
  }
  return null;
};

type AliasEntry = {
  fileName: string;
  priorHash: string;
  newHash: string;
  reason: string;
  repair: "none" | { indexes: readonly AliasIndex[] };
};

type AliasIndex = {
  definitionBody: string;
  isUnique: boolean;
  name: string;
  tableName: string;
};

type MigrationImmutabilityViolation =
  | { type: "inventory-mutated"; index: number }
  | { type: "alias-invalid"; detail: string }
  | { type: "edited-non-sql-in-base-folder"; file: string }
  | {
      type: "edited-base-migration";
      file: string;
      baseHash: string;
      headHash: string;
    };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const snapshotVersion = (snapshot: unknown): number | undefined => {
  if (
    !isRecord(snapshot) ||
    snapshot["dialect"] !== "postgres" ||
    typeof snapshot["version"] !== "string" ||
    !/^[1-9][0-9]*$/u.test(snapshot["version"])
  ) {
    return undefined;
  }
  const version = Number(snapshot["version"]);
  return Number.isSafeInteger(version) ? version : undefined;
};

/** Historical metadata can change format, never meaning. Reproduce the installed
 * official upgrader over the complete BASE chain, then compare every JSON field,
 * including identity, parent links and commutativity footprints. No SQL or database
 * connection enters this operation. Ordinary checks never load Drizzle Kit. */
export const canonicalSnapshotUpgrades = async ({
  baseSnapshots,
  headSnapshots,
}: {
  baseSnapshots: ReadonlyMap<string, unknown>;
  headSnapshots: ReadonlyMap<string, unknown>;
}): Promise<ReadonlySet<string>> => {
  const changed = new Set<string>();
  for (const [file, base] of baseSnapshots) {
    const head = headSnapshots.get(file);
    if (isDeepStrictEqual(base, head)) {
      continue;
    }
    const before = snapshotVersion(base);
    const after = snapshotVersion(head);
    if (
      !SNAPSHOT_FILE.test(file) ||
      before === undefined ||
      after === undefined ||
      after <= before
    ) {
      return new Set();
    }
    changed.add(file);
  }
  if (changed.size === 0) {
    return changed;
  }
  const directory = mkdtempSync(path.join(tmpdir(), "migration-snapshot-up-"));
  try {
    for (const [file, snapshot] of baseSnapshots) {
      if (!SNAPSHOT_FILE.test(file)) {
        return new Set();
      }
      const target = path.join(directory, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, JSON.stringify(snapshot));
    }
    // This public operation is filesystem-only. An unavailable installed Kit
    // fails the check; the guard never installs dependencies or uses credentials.
    const { up } = await import("drizzle-kit/cli");
    const result = await up({
      dialect: "postgresql",
      out: path.join(directory, "apps/api/drizzle"),
    });
    if (result.status !== "ok") {
      panic(`Canonical snapshot upgrade failed: ${JSON.stringify(result)}`);
    }
    for (const file of baseSnapshots.keys()) {
      const expected: unknown = JSON.parse(
        readFileSync(path.join(directory, file), "utf-8"),
      );
      if (!isDeepStrictEqual(expected, headSnapshots.get(file))) {
        return new Set();
      }
    }
    return changed;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const parseAliasEntry = (value: unknown): AliasEntry | null => {
  if (!isRecord(value)) {
    return null;
  }
  const { fileName, priorHash, newHash, reason, repair } = value;
  if (
    typeof fileName !== "string" ||
    !MIGRATION_TIMESTAMP.test(fileName) ||
    typeof priorHash !== "string" ||
    !HASH.test(priorHash) ||
    typeof newHash !== "string" ||
    !HASH.test(newHash) ||
    priorHash === newHash ||
    typeof reason !== "string" ||
    reason.trim() === ""
  ) {
    return null;
  }
  if (repair === "none") {
    return { fileName, priorHash, newHash, reason, repair };
  }
  if (!isRecord(repair) || !Array.isArray(repair["indexes"])) {
    return null;
  }
  const indexes: AliasIndex[] = [];
  for (const rawIndex of repair["indexes"]) {
    if (
      !isRecord(rawIndex) ||
      typeof rawIndex["definitionBody"] !== "string" ||
      typeof rawIndex["isUnique"] !== "boolean" ||
      typeof rawIndex["name"] !== "string" ||
      typeof rawIndex["tableName"] !== "string"
    ) {
      return null;
    }
    indexes.push({
      definitionBody: rawIndex["definitionBody"],
      isUnique: rawIndex["isUnique"],
      name: rawIndex["name"],
      tableName: rawIndex["tableName"],
    });
  }
  return { fileName, priorHash, newHash, reason, repair: { indexes } };
};

export const findMigrationImmutabilityViolation = ({
  modifiedFiles,
  baseInventory,
  headInventory,
  baseHashes,
  headHashes,
  snapshotUpgrades = new Set(),
}: {
  modifiedFiles: readonly string[];
  baseInventory: unknown;
  headInventory: unknown;
  baseHashes: Readonly<Record<string, string>>;
  headHashes: Readonly<Record<string, string>>;
  snapshotUpgrades?: ReadonlySet<string>;
}): MigrationImmutabilityViolation | null => {
  if (!Array.isArray(baseInventory) || !Array.isArray(headInventory)) {
    return { type: "alias-invalid", detail: "inventory must be an array" };
  }
  for (const [index, entry] of baseInventory.entries()) {
    if (!isDeepStrictEqual(entry, headInventory[index])) {
      return { type: "inventory-mutated", index };
    }
  }

  const entries: AliasEntry[] = [];
  const nextHashByFile = new Map<string, Map<string, string>>();
  const indexByFileAndName = new Map<string, AliasIndex>();
  for (const [index, rawEntry] of headInventory.entries()) {
    const entry = parseAliasEntry(rawEntry);
    if (entry === null) {
      return {
        type: "alias-invalid",
        detail: `invalid entry at index ${index}`,
      };
    }
    if (entry.repair !== "none") {
      for (const repairIndex of entry.repair.indexes) {
        const key = `${entry.fileName}:${repairIndex.name}`;
        const previous = indexByFileAndName.get(key);
        if (
          previous !== undefined &&
          !isDeepStrictEqual(previous, repairIndex)
        ) {
          return {
            type: "alias-invalid",
            detail: `conflicting index repair ${key}`,
          };
        }
        indexByFileAndName.set(key, repairIndex);
      }
    }
    const nextByPrior = nextHashByFile.get(entry.fileName) ?? new Map();
    nextByPrior.set(entry.priorHash, entry.newHash);
    nextHashByFile.set(entry.fileName, nextByPrior);
    entries.push(entry);
  }
  for (const entry of entries) {
    const file = `apps/api/drizzle/${entry.fileName}/migration.sql`;
    const currentHash = headHashes[file];
    if (currentHash === undefined) {
      return {
        type: "alias-invalid",
        detail: `${entry.fileName} has no valid bundled hash chain`,
      };
    }
    const nextByPrior = nextHashByFile.get(entry.fileName);
    let hash = entry.priorHash;
    const seen = new Set<string>();
    while (hash !== currentHash) {
      if (seen.has(hash)) {
        return {
          type: "alias-invalid",
          detail: `${entry.fileName} has a cycle`,
        };
      }
      seen.add(hash);
      const next = nextByPrior?.get(hash);
      if (next === undefined) {
        return {
          type: "alias-invalid",
          detail: `${entry.fileName}:${entry.priorHash} does not reach the bundled hash`,
        };
      }
      hash = next;
    }
  }

  const appended = entries.slice(baseInventory.length);
  for (const file of modifiedFiles) {
    if (!MIGRATION_FILE.test(file)) {
      if (SNAPSHOT_FILE.test(file) && snapshotUpgrades.has(file)) {
        continue;
      }
      return { type: "edited-non-sql-in-base-folder", file };
    }
    const baseHash = baseHashes[file];
    const headHash = headHashes[file];
    if (baseHash === undefined || headHash === undefined) {
      panic(`Missing committed migration hash for ${file}`);
    }
    const fileName = path.posix.basename(path.posix.dirname(file));
    if (
      !appended.some(
        (entry) =>
          entry.fileName === fileName &&
          entry.priorHash === baseHash &&
          entry.newHash === headHash,
      )
    ) {
      return { type: "edited-base-migration", file, baseHash, headHash };
    }
  }
  return null;
};

const readGitFile = ({
  ref,
  file,
  cwd,
}: {
  ref: string;
  file: string;
  cwd: string;
}): Uint8Array => runGit({ arguments_: ["show", `${ref}:${file}`], cwd });

export const hashBytes = (bytes: Uint8Array): string =>
  createSha256().update(bytes).digest("hex");

export const formatAliasSummary = (
  entries: readonly {
    fileName: string;
    priorHash: string;
    newHash: string;
    reason: string;
    repair: string | { indexes: readonly { name: string }[] };
  }[],
): string => {
  const cell = (value: string): string =>
    value.replaceAll("|", "\\|").replaceAll("\n", "<br>");
  const rows = entries.map(
    ({ fileName, priorHash, newHash, reason, repair }) => {
      const repairText =
        typeof repair === "string"
          ? repair
          : repair.indexes.map(({ name }) => name).join(", ");
      return `| ${cell(fileName)} | ${priorHash} | ${newHash} | ${cell(reason)} | ${cell(repairText)} |`;
    },
  );
  return [
    "\n### Migration aliases\n",
    "| File | Prior hash | New hash | Reason | Repair |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
};

/**
 * Order violations of added migrations that sort before a base migration.
 * The SQL reader loads only here: most branches stamp after every base one.
 */
const readOrderViolations = async ({
  addedDirectories,
  mergeBaseDirectories,
  baseDirectories,
  baseRef,
}: {
  addedDirectories: readonly string[];
  mergeBaseDirectories: readonly string[];
  baseDirectories: readonly string[];
  baseRef: string;
}) => {
  const { findMigrationOrderViolations } = await import("./migration-commute");
  // Entries this branch adds sit in the working tree; entries merged since it
  // started sit only at the base. A tree without the folder has none.
  const baseEntryFiles = new TextDecoder()
    .decode(
      runGit({
        arguments_: [
          "ls-tree",
          "--name-only",
          baseRef,
          "--",
          `${ONLINE_MIGRATION_ENTRIES}/`,
        ],
        cwd: REPO_ROOT,
      }),
    )
    .split("\n")
    .filter(Boolean);
  const entriesDirectory = path.join(REPO_ROOT, ONLINE_MIGRATION_ENTRIES);
  const workingEntryFiles = existsSync(entriesDirectory)
    ? readdirSync(entriesDirectory)
    : [];
  const onlineEntries = [
    ...workingEntryFiles.map((file) =>
      readFileSync(path.join(entriesDirectory, file), "utf-8"),
    ),
    ...baseEntryFiles.map((file) =>
      new TextDecoder().decode(
        readGitFile({ ref: baseRef, file, cwd: REPO_ROOT }),
      ),
    ),
  ];
  // Added migrations come from the working tree, as the change list does.
  return findMigrationOrderViolations({
    addedDirectories,
    mergeBaseDirectories,
    baseDirectories,
    readAddedSql: (directory) =>
      readFileSync(path.join(REPO_ROOT, directory, "migration.sql"), "utf-8"),
    readBaseSql: (directory) =>
      new TextDecoder().decode(
        readGitFile({
          ref: baseRef,
          file: `${directory}/migration.sql`,
          cwd: REPO_ROOT,
        }),
      ),
    introducesOnlineStep: (folder) =>
      onlineEntries.some(
        (entry) =>
          entry.includes(`"${folder}"`) || entry.includes(`'${folder}'`),
      ),
  });
};

if (import.meta.main) {
  const requestedBaseRef = Bun.argv.at(2);
  if (requestedBaseRef === undefined) {
    panic("Usage: bun scripts/check-migration-order.ts <base-ref>");
  }
  const refs = resolveMigrationOrderRefs({
    baseRef: requestedBaseRef,
    env: Bun.env,
    git: gitRunner(REPO_ROOT),
  });
  if (!refs.ok) {
    panic(
      `Cannot check migration order: ${refs.reason}. A merge group run needs its entry base in the checkout.`,
    );
  }
  const { baseRef, startRef } = refs;
  console.log(
    `Migration order: base ${baseRef}, branch start ${startRef} (${refs.source}${refs.reason === undefined ? "" : `: ${refs.reason}`}).`,
  );

  const {
    mergeBase,
    changes,
    baseInventory,
    baseHashes,
    baseDirectories,
    mergeBaseDirectories,
  } = readMigrationBaseSnapshot({
    baseRef,
    cwd: REPO_ROOT,
    startRef,
  });
  const violation = findMigrationIdentityViolation(changes);
  if (violation?.type === "invalid-name") {
    panic(
      `New migration directory must start with a valid 14-digit UTC timestamp: ${violation.directory}`,
    );
  }
  if (violation?.type === "non-migration-file") {
    panic(
      `${violation.file} is not a migration.sql. A migration folder holds only ` +
        `its migration.sql; new drizzle-kit snapshots are not kept. Delete the file.`,
    );
  }
  if (violation?.type === "removed-non-migration-file") {
    panic(
      `${violation.file} was removed or renamed. Restore it, or list it with a ` +
        `reason in LISTED_REMOVALS in scripts/check-migration-order.ts.`,
    );
  }
  if (violation?.type === "removed-base-migration") {
    panic(
      `Migration directory ${violation.directory} was removed. The folder name is ` +
        `the migration's identity in the deployed ledger. Renaming a merged ` +
        `migration makes deployed databases re-run it under the new name; deleting ` +
        `it removes it from fresh databases. Add a new migration instead.`,
    );
  }

  // A migration stamped after every base one is in order; only one that sorts
  // before a base migration needs the SQL reader, which loads on demand.
  const stampOf = (directory: string) =>
    MIGRATION_TIMESTAMP.exec(directory)?.[1] ?? "";
  const newestBaseStamp = baseDirectories.map(stampOf).toSorted().at(-1) ?? "";
  const sortsEarly = changes.addedDirectories.some(
    (directory) => stampOf(directory) <= newestBaseStamp,
  );
  const orderViolations = sortsEarly
    ? await readOrderViolations({
        addedDirectories: changes.addedDirectories,
        mergeBaseDirectories,
        baseDirectories,
        baseRef,
      })
    : [];
  if (orderViolations.length > 0) {
    panic(
      orderViolations
        .map((found) =>
          found.type === "stale-timestamp"
            ? `New migration ${found.directory} must be stamped later than ${found.newestBaseDirectory}, which this branch already had. Re-stamp the unmerged migration; never re-stamp a merged migration.`
            : `New migration ${found.directory} sorts before ${found.newerBaseDirectory}, merged since this branch started, and the two may not commute: ${found.reason}. Fresh databases would apply them in the other order. Re-stamp the unmerged migration; never re-stamp a merged migration.`,
        )
        .concat(`Fix on the branch: ${MIGRATION_RESTAMP_COMMAND}`)
        .join("\n"),
    );
  }

  // Only the branch's own new migrations, against this run's clock and the
  // base: the bound never falls, so a branch that passes keeps passing.
  const now = new Date();
  const futureStamps = findFutureMigrationStamps({
    addedDirectories: changes.addedDirectories,
    baseDirectories,
    now,
  });
  if (futureStamps.length > 0) {
    panic(
      futureStamps
        .map(
          ({ directory }) =>
            `New migration ${directory} is stamped more than ${String(MIGRATION_STAMP_FUTURE_TOLERANCE_MS / 60_000)} minutes after this check ran (${now.toISOString()}) and after the newest base migration. Every branch that adds a migration before then would sort before it and have to re-stamp once it lands.`,
        )
        .concat(`Fix on the branch: ${MIGRATION_RESTAMP_COMMAND}`)
        .join("\n"),
    );
  }

  const inventorySqlFiles = aliasInventory.map(
    ({ fileName }) => `apps/api/drizzle/${fileName}/migration.sql`,
  );
  const localVerify = Bun.env["STELLA_VERIFY_LOCAL"] === "true";
  // Local verification judges the tree as it stands. Any other run judges the
  // commit, which is what gets pushed, whatever the tree around it holds.
  const readJudged = (file: string): Uint8Array =>
    localVerify
      ? readFileSync(path.join(REPO_ROOT, file))
      : readGitFile({ ref: "HEAD", file, cwd: REPO_ROOT });
  const headHashes = Object.fromEntries(
    Array.from(
      new Set([...Object.keys(baseHashes), ...inventorySqlFiles]),
      (file) => [file, hashBytes(readJudged(file))] as const,
    ),
  );
  let snapshotUpgrades: ReadonlySet<string> = new Set();
  if (changes.modifiedFiles.some((file) => SNAPSHOT_FILE.test(file))) {
    const snapshotFiles = new TextDecoder()
      .decode(
        runGit({
          arguments_: [
            "ls-tree",
            "-r",
            "--name-only",
            mergeBase,
            "--",
            "apps/api/drizzle",
          ],
          cwd: REPO_ROOT,
        }),
      )
      .split("\n")
      .filter((file) => SNAPSHOT_FILE.test(file));
    const baseSnapshots = new Map<string, unknown>();
    const headSnapshots = new Map<string, unknown>();
    for (const file of snapshotFiles) {
      baseSnapshots.set(
        file,
        JSON.parse(
          new TextDecoder().decode(
            readGitFile({ ref: mergeBase, file, cwd: REPO_ROOT }),
          ),
        ),
      );
      headSnapshots.set(
        file,
        JSON.parse(new TextDecoder().decode(readJudged(file))),
      );
    }
    snapshotUpgrades = await canonicalSnapshotUpgrades({
      baseSnapshots,
      headSnapshots,
    });
  }
  const immutabilityViolation = findMigrationImmutabilityViolation({
    modifiedFiles: changes.modifiedFiles,
    baseInventory,
    headInventory: aliasInventory,
    baseHashes,
    headHashes,
    snapshotUpgrades,
  });
  if (immutabilityViolation !== null) {
    panic(
      `Migration immutability violation: ${JSON.stringify(immutabilityViolation)}`,
    );
  }

  const migrationsFolder = path.join(REPO_ROOT, "apps/api/drizzle");
  const bundle = readMigrationFiles({ migrationsFolder });
  const changedMigrationSqlFiles = new Set([
    ...changes.addedDirectories.map(
      (directory) => `${directory}/migration.sql`,
    ),
    ...changes.modifiedFiles.filter((file) => MIGRATION_FILE.test(file)),
  ]);
  const committedSqlFiles = new Set(
    new TextDecoder()
      .decode(
        runGit({
          arguments_: [
            "ls-tree",
            "-r",
            "--name-only",
            "HEAD",
            "--",
            "apps/api/drizzle",
          ],
          cwd: REPO_ROOT,
        }),
      )
      .split("\n"),
  );
  for (const file of changedMigrationSqlFiles) {
    // Local verification judges the working tree so fixing a malformed
    // `requires` line passes before committing. CI checks both copies so an
    // uncommitted edit cannot mask a malformed committed migration.
    const copies = [
      readFileSync(path.join(REPO_ROOT, file)),
      ...(!localVerify && committedSqlFiles.has(file)
        ? [readGitFile({ ref: "HEAD", file, cwd: REPO_ROOT })]
        : []),
    ];
    const malformed = copies.flatMap((bytes) =>
      findMalformedRequiresLines(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      ),
    );
    if (malformed.length > 0) {
      panic(
        `Malformed migration dependency in ${file}: ${JSON.stringify(malformed)}`,
      );
    }
  }
  const dependencyViolations = validateRequires({
    bundle,
    appliedNames: new Set(),
  });
  if (dependencyViolations.length > 0) {
    panic(
      `Migration dependency violation: ${JSON.stringify(dependencyViolations)}`,
    );
  }
  const unstableNames = findSortUnstableNames({
    bundle,
    addedNames: new Set(
      changes.addedDirectories.map((directory) =>
        path.posix.basename(directory),
      ),
    ),
  });
  if (unstableNames.length > 0) {
    panic(
      `Migration names have unstable sort positions: ${unstableNames.join(", ")}`,
    );
  }

  const summaryPath = process.env["GITHUB_STEP_SUMMARY"];
  if (summaryPath !== undefined && Array.isArray(baseInventory)) {
    const appended = aliasInventory.slice(baseInventory.length);
    if (appended.length > 0) {
      appendFileSync(summaryPath, formatAliasSummary(appended));
    }
  }
}
