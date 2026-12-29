import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createSha256 } from "@stll/sha256/node";

import { workingTreePaths } from "../packages/scripts/src/git-tracked-paths";
import { findMigrationIdentityViolation } from "./check-migration-order";
import {
  checkMigrationLocks,
  parseMigrationLockAllowances,
} from "./migration-lock-census";
import {
  checkMigrationStamps,
  findMigrationTimestampViolations,
  MigrationOperationInProgressError,
  MigrationRestampBinaryReferenceError,
  MigrationRestampScopeError,
  MigrationRestampUsageError,
  parseRestampArguments,
  readMigrationBaseSnapshot,
  restampMigrations,
  StaleMigrationStampError,
  verifyRestampedMigrations,
} from "./migration-restamp";
import { assertGeneratedTree } from "./pr-regeneration";

const git = (cwd: string, ...arguments_: string[]) => {
  const result = Bun.spawnSync(["git", ...arguments_], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }
  return result.stdout.toString().trim();
};

const migration = (root: string, name: string, sql = "select 1;\n") => {
  const directory = path.join(root, "apps/api/drizzle", name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, "migration.sql"), sql);
};

const fixture = () => {
  const root = mkdtempSync(path.join(tmpdir(), "migration-restamp-"));
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Test");
  mkdirSync(path.join(root, "apps/api/src/lib/db"), { recursive: true });
  writeFileSync(
    path.join(root, "apps/api/src/lib/db/migration-alias-inventory.json"),
    "[]\n",
  );
  migration(root, "20260101000000_initial");
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  git(root, "branch", "base");
  git(root, "checkout", "-qb", "feature");
  return root;
};

const advanceBase = (root: string, name = "20260101020000_base_newer") => {
  git(root, "checkout", "-q", "base");
  migration(root, name, "select 2;\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "base migration");
  git(root, "checkout", "-q", "feature");
};

const commitFeature = (root: string) => {
  git(root, "add", ".");
  git(root, "commit", "-qm", "feature migration");
};

/** A clock before every base migration, so stamps follow the base alone. */
const BEHIND_BASE = new Date("2026-01-01T00:00:00Z");
/** The clock at the newest base stamp `advanceBase` adds. */
const AT_BASE = new Date("2026-01-01T02:00:00Z");
/** A clock after every fixture stamp, so only the order is checked. */
const AFTER_FIXTURES = new Date("2026-02-01T00:00:00Z");

const hash = (file: string) =>
  createSha256().update(readFileSync(file)).digest("hex");

test("reports and re-stamps a stale migration without changing SQL", () => {
  const root = fixture();
  try {
    const oldName = "20260101010000_feature";
    migration(root, oldName, "select 'unchanged';\n");
    writeFileSync(
      path.join(root, "apps/api/src/lib/db/migration-alias-inventory.json"),
      `${JSON.stringify({ introducedBy: oldName })}\n`,
    );
    commitFeature(root);
    advanceBase(root);
    const before = hash(
      path.join(root, "apps/api/drizzle", oldName, "migration.sql"),
    );
    const snapshot = readMigrationBaseSnapshot({ baseRef: "base", cwd: root });
    expect(
      findMigrationTimestampViolations({
        addedDirectories: snapshot.changes.addedDirectories,
        baseDirectories: snapshot.baseDirectories,
      }),
    ).toEqual([
      {
        type: "stale-timestamp",
        directory: `apps/api/drizzle/${oldName}`,
        newestBaseDirectory: "apps/api/drizzle/20260101020000_base_newer",
      },
    ]);
    expect(() =>
      checkMigrationStamps({ baseRef: "base", cwd: root, now: AFTER_FIXTURES }),
    ).toThrow(
      "stale migration stamp: apps/api/drizzle/20260101010000_feature must follow apps/api/drizzle/20260101020000_base_newer",
    );
    expect(
      restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE }),
    ).toEqual([{ oldName, newName: "20260101020001_feature" }]);
    const newSql = path.join(
      root,
      "apps/api/drizzle/20260101020001_feature/migration.sql",
    );
    expect(hash(newSql)).toBe(before);
    expect(
      readFileSync(
        path.join(root, "apps/api/src/lib/db/migration-alias-inventory.json"),
        "utf-8",
      ),
    ).toContain("20260101020001_feature");
    const after = readMigrationBaseSnapshot({ baseRef: "base", cwd: root });
    expect(after.changes.addedDirectories).toEqual([
      "apps/api/drizzle/20260101020001_feature",
    ]);
    expect(
      findMigrationTimestampViolations({
        addedDirectories: after.changes.addedDirectories,
        baseDirectories: after.baseDirectories,
      }),
    ).toEqual([]);
    expect(() =>
      checkMigrationStamps({ baseRef: "base", cwd: root, now: AFTER_FIXTURES }),
    ).not.toThrow();
    expect(findMigrationIdentityViolation(after.changes)).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("keeps two added migrations in relative order", () => {
  const root = fixture();
  try {
    migration(root, "20260101003000_first");
    migration(root, "20260101010000_second");
    commitFeature(root);
    advanceBase(root);
    expect(
      restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE }),
    ).toEqual([
      { oldName: "20260101003000_first", newName: "20260101020001_first" },
      { oldName: "20260101010000_second", newName: "20260101020002_second" },
    ]);
    expect(
      readMigrationBaseSnapshot({ baseRef: "base", cwd: root }).changes
        .addedDirectories,
    ).toEqual([
      "apps/api/drizzle/20260101020001_first",
      "apps/api/drizzle/20260101020002_second",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a new rollover stops the stamp check and the write before a rename", () => {
  const root = fixture();
  try {
    const name = "20260101005960_feature";
    migration(root, name);
    commitFeature(root);
    advanceBase(root);
    const options = { baseRef: "base", cwd: root, now: AT_BASE };
    expect(() => checkMigrationStamps(options)).toThrow(
      MigrationRestampScopeError,
    );
    expect(() => restampMigrations(options)).toThrow(
      MigrationRestampScopeError,
    );
    expect(git(root, "status", "--porcelain")).toBe("");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a historical rollover does not prevent a new leap day stamp", () => {
  const root = fixture();
  try {
    migration(root, "20280229235959_feature");
    commitFeature(root);
    advanceBase(root, "20260101006000_historical");
    const options = {
      baseRef: "base",
      cwd: root,
      now: new Date("2028-03-01T00:00:00Z"),
    };
    checkMigrationStamps(options);
    expect(restampMigrations(options)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("post-write verification rejects a planned stamp that remains stale", () => {
  const root = fixture();
  try {
    migration(root, "20260101010000_feature");
    commitFeature(root);
    advanceBase(root);
    expect(() =>
      verifyRestampedMigrations({
        baseRef: "base",
        cwd: root,
        expectedAddedDirectories: ["apps/api/drizzle/20260101010000_feature"],
      }),
    ).toThrow(StaleMigrationStampError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("does not match a migration name inside a longer name", () => {
  const root = fixture();
  try {
    const oldName = "20260101010000_first";
    migration(root, oldName);
    const inventory = path.join(
      root,
      "apps/api/src/lib/db/migration-alias-inventory.json",
    );
    writeFileSync(inventory, `${oldName}_backfill\n`);
    commitFeature(root);
    advanceBase(root);
    restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE });
    expect(readFileSync(inventory, "utf-8")).toBe(`${oldName}_backfill\n`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("refuses a binary output that carries a migration name", () => {
  const root = fixture();
  try {
    const oldName = "20260101010000_first";
    migration(root, oldName);
    writeFileSync(
      path.join(root, "apps/api/src/lib/db/migration-alias-inventory.json"),
      Buffer.from(`\0${oldName}\0`, "utf-8"),
    );
    commitFeature(root);
    advanceBase(root);
    expect(() =>
      restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE }),
    ).toThrow(MigrationRestampBinaryReferenceError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("moves a later valid migration rather than reordering the branch", () => {
  const root = fixture();
  try {
    migration(root, "20260101010000_first");
    migration(root, "20260101020030_second");
    commitFeature(root);
    advanceBase(root);
    // first must follow the base at 02:00 and the clock at 02:05; second
    // (02:00:30) is valid alone but would then run before first, so it moves
    // after it.
    expect(
      restampMigrations({
        baseRef: "base",
        cwd: root,
        now: new Date("2026-01-01T02:05:00Z"),
      }),
    ).toEqual([
      { oldName: "20260101010000_first", newName: "20260101020500_first" },
      { oldName: "20260101020030_second", newName: "20260101020501_second" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("moves two migrations sharing a suffix when one targets the other's name", () => {
  const root = fixture();
  try {
    migration(root, "20260101010000_feature", "select 10;\n");
    migration(root, "20260101020001_feature", "select 11;\n");
    commitFeature(root);
    advanceBase(root);
    const firstSql = hash(
      path.join(root, "apps/api/drizzle/20260101010000_feature/migration.sql"),
    );
    const secondSql = hash(
      path.join(root, "apps/api/drizzle/20260101020001_feature/migration.sql"),
    );
    expect(
      restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE }),
    ).toEqual([
      { oldName: "20260101010000_feature", newName: "20260101020001_feature" },
      { oldName: "20260101020001_feature", newName: "20260101020002_feature" },
    ]);
    expect(
      hash(
        path.join(
          root,
          "apps/api/drizzle/20260101020001_feature/migration.sql",
        ),
      ),
    ).toBe(firstSql);
    expect(
      hash(
        path.join(
          root,
          "apps/api/drizzle/20260101020002_feature/migration.sql",
        ),
      ),
    ).toBe(secondSql);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const lockAllowance = (root: string, name: string, contents: string) => {
  const directory = path.join(root, "scripts/migration-lock-allowances");
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, `${name}.json`), contents);
};

const readLockAllowance = (root: string, name: string) =>
  readFileSync(
    path.join(root, "scripts/migration-lock-allowances", `${name}.json`),
    "utf-8",
  );

const lockAllowanceExists = (root: string, name: string) =>
  existsSync(
    path.join(root, "scripts/migration-lock-allowances", `${name}.json`),
  );

test("moves a lock allowance named after a re-stamped migration", () => {
  const root = fixture();
  try {
    const allowance = `${JSON.stringify({ "add-foreign-key": "new table" })}\n`;
    migration(root, "20260101010000_feature");
    lockAllowance(root, "20260101010000_feature", allowance);
    commitFeature(root);
    advanceBase(root);
    expect(
      restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE }),
    ).toEqual([
      { oldName: "20260101010000_feature", newName: "20260101020001_feature" },
    ]);
    expect(lockAllowanceExists(root, "20260101010000_feature")).toBe(false);
    expect(readLockAllowance(root, "20260101020001_feature")).toBe(allowance);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("moves lock allowances of two migrations when one targets the other's name", () => {
  const root = fixture();
  try {
    migration(root, "20260101010000_feature", "select 10;\n");
    migration(root, "20260101020001_feature", "select 11;\n");
    lockAllowance(root, "20260101010000_feature", '{"first":"a"}\n');
    lockAllowance(root, "20260101020001_feature", '{"second":"b"}\n');
    commitFeature(root);
    advanceBase(root);
    restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE });
    expect(lockAllowanceExists(root, "20260101010000_feature")).toBe(false);
    expect(readLockAllowance(root, "20260101020001_feature")).toBe(
      '{"first":"a"}\n',
    );
    expect(readLockAllowance(root, "20260101020002_feature")).toBe(
      '{"second":"b"}\n',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("moves a file named after the migration wherever it lies", () => {
  const root = fixture();
  try {
    migration(root, "20260101010000_first");
    mkdirSync(path.join(root, "docs"), { recursive: true });
    writeFileSync(path.join(root, "docs/20260101010000_first.md"), "notes\n");
    commitFeature(root);
    advanceBase(root);
    restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE });
    expect(existsSync(path.join(root, "docs/20260101010000_first.md"))).toBe(
      false,
    );
    expect(readRepoFile(root, "docs/20260101020001_first.md")).toBe("notes\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rewrites a reference between two untracked migrations", () => {
  const root = fixture();
  try {
    advanceBase(root);
    migration(root, "20260101010000_first");
    migration(root, "20260101010100_second");
    writeFileSync(
      path.join(root, "apps/api/drizzle/20260101010100_second/requires.txt"),
      "requires: 20260101010000_first\n",
    );
    expect(
      restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE }),
    ).toEqual([
      { oldName: "20260101010000_first", newName: "20260101020001_first" },
      { oldName: "20260101010100_second", newName: "20260101020002_second" },
    ]);
    expect(
      readFileSync(
        path.join(root, "apps/api/drizzle/20260101020002_second/requires.txt"),
        "utf-8",
      ),
    ).toBe("requires: 20260101020001_first\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rewrites a reference inside a moved migration to another moved one", () => {
  const root = fixture();
  try {
    migration(root, "20260101010000_first");
    migration(root, "20260101010100_second");
    writeFileSync(
      path.join(root, "apps/api/drizzle/20260101010100_second/requires.txt"),
      "requires: 20260101010000_first\n",
    );
    commitFeature(root);
    advanceBase(root);
    expect(
      restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE }),
    ).toEqual([
      { oldName: "20260101010000_first", newName: "20260101020001_first" },
      { oldName: "20260101010100_second", newName: "20260101020002_second" },
    ]);
    expect(
      readFileSync(
        path.join(root, "apps/api/drizzle/20260101020002_second/requires.txt"),
        "utf-8",
      ),
    ).toBe("requires: 20260101020001_first\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rewrites a reference wherever it lies", () => {
  const root = fixture();
  try {
    migration(root, "20260101010000_first");
    mkdirSync(path.join(root, "docs"), { recursive: true });
    writeFileSync(
      path.join(root, "docs/migrations.md"),
      "See 20260101010000_first.\n",
    );
    commitFeature(root);
    advanceBase(root);
    restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE });
    expect(readRepoFile(root, "docs/migrations.md")).toBe(
      "See 20260101020001_first.\n",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("keeps an added migration that already follows the moved ones", () => {
  const root = fixture();
  try {
    migration(root, "20260101010000_first");
    migration(root, "20260101021000_later");
    commitFeature(root);
    advanceBase(root);
    expect(
      restampMigrations({ baseRef: "base", cwd: root, now: AT_BASE }),
    ).toEqual([
      { oldName: "20260101010000_first", newName: "20260101020001_first" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("never touches a base migration and leaves newer branches unchanged", () => {
  const root = fixture();
  try {
    migration(root, "20260101021000_already_newer");
    commitFeature(root);
    advanceBase(root);
    const baseTree = git(root, "rev-parse", "base^{tree}");
    expect(
      restampMigrations({ baseRef: "base", cwd: root, now: AT_BASE }),
    ).toEqual([]);
    expect(git(root, "rev-parse", "base^{tree}")).toBe(baseTree);
    expect(git(root, "status", "--short")).toBe("");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const writeRepoFile = (root: string, file: string, contents: string) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), contents);
};

const readRepoFile = (root: string, file: string) =>
  readFileSync(path.join(root, file), "utf-8");

test("re-stamps a migration with its lock allowance and test references", () => {
  const root = fixture();
  try {
    const oldName = "20260101010000_feature";
    migration(root, oldName);
    lockAllowance(root, oldName, '{"create-trigger":"catalog only"}\n');
    writeRepoFile(
      root,
      "apps/api/src/tests/pglite-schema.ts",
      `export const names = [\n  "${oldName}",\n  "${oldName}_backfill",\n];\n`,
    );
    writeRepoFile(
      root,
      "apps/api/src/db/feature-migration.db.test.ts",
      `const file = "drizzle/${oldName}/migration.sql";\n`,
    );
    commitFeature(root);
    advanceBase(root);
    expect(
      restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE }),
    ).toEqual([{ oldName, newName: "20260101020001_feature" }]);
    expect(lockAllowanceExists(root, oldName)).toBe(false);
    expect(readLockAllowance(root, "20260101020001_feature")).toBe(
      '{"create-trigger":"catalog only"}\n',
    );
    expect(readRepoFile(root, "apps/api/src/tests/pglite-schema.ts")).toBe(
      `export const names = [\n  "20260101020001_feature",\n  "${oldName}_backfill",\n];\n`,
    );
    expect(
      readRepoFile(root, "apps/api/src/db/feature-migration.db.test.ts"),
    ).toBe('const file = "drizzle/20260101020001_feature/migration.sql";\n');
    expect(() =>
      checkMigrationStamps({ baseRef: "base", cwd: root, now: AFTER_FIXTURES }),
    ).not.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const LOCKING_SQL = 'ALTER TABLE "cases" ADD COLUMN "note" text;\n';
const LOCKING_ALLOWANCE = `${JSON.stringify({
  "add-column": "A nullable column without a default rewrites no rows.",
})}\n`;
const ONLINE_ENTRY = "apps/api/src/db/online-migration-entries/feature.ts";

/** The lock check over the fixture's migrations and allowances. */
const fixtureLockErrors = (root: string) =>
  checkMigrationLocks({
    sources: workingTreePaths(root, {
      pathspecs: ["apps/api/drizzle"],
      excludeStandard: false,
    })
      .filter((file) => file.endsWith(".sql"))
      .map((file) => ({ file, source: readRepoFile(root, file) })),
    baseline: [],
    allowances: workingTreePaths(root, {
      pathspecs: ["scripts/migration-lock-allowances"],
      excludeStandard: false,
    }).flatMap(
      (file) =>
        parseMigrationLockAllowances(file, JSON.parse(readRepoFile(root, file)))
          .allowances,
    ),
  }).errors;

/** A migration named by its lock allowance, a source step, a test and a doc. */
const referencedMigration = (root: string, oldName: string) => {
  migration(root, oldName, LOCKING_SQL);
  lockAllowance(root, oldName, LOCKING_ALLOWANCE);
  writeRepoFile(
    root,
    ONLINE_ENTRY,
    `export const entry = { introducedBy: "${oldName}" } as const;\n`,
  );
  writeRepoFile(
    root,
    "apps/api/src/tests/pglite-schema.ts",
    `export const names = ["${oldName}"];\n`,
  );
  writeRepoFile(root, `docs/migrations/${oldName}.md`, "Runbook.\n");
};

test("moves the lock allowance, source, test and named files with the migration", () => {
  const root = fixture();
  try {
    const oldName = "20260101010000_feature";
    const newName = "20260101020001_feature";
    referencedMigration(root, oldName);
    commitFeature(root);
    advanceBase(root);
    expect(fixtureLockErrors(root)).toEqual([]);
    expect(
      restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE }),
    ).toEqual([{ oldName, newName }]);
    expect(
      readRepoFile(root, `apps/api/drizzle/${newName}/migration.sql`),
    ).toBe(LOCKING_SQL);
    expect(lockAllowanceExists(root, oldName)).toBe(false);
    expect(readLockAllowance(root, newName)).toBe(LOCKING_ALLOWANCE);
    expect(readRepoFile(root, ONLINE_ENTRY)).toBe(
      `export const entry = { introducedBy: "${newName}" } as const;\n`,
    );
    expect(readRepoFile(root, "apps/api/src/tests/pglite-schema.ts")).toBe(
      `export const names = ["${newName}"];\n`,
    );
    expect(existsSync(path.join(root, `docs/migrations/${oldName}.md`))).toBe(
      false,
    );
    expect(readRepoFile(root, `docs/migrations/${newName}.md`)).toBe(
      "Runbook.\n",
    );
    git(root, "add", "-A");
    expect(
      Bun.spawnSync(["git", "grep", "-q", "-F", oldName], { cwd: root })
        .exitCode,
    ).toBe(1);
    expect(fixtureLockErrors(root)).toEqual([]);
    expect(() =>
      checkMigrationStamps({ baseRef: "base", cwd: root, now: AFTER_FIXTURES }),
    ).not.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The CI regeneration runs this same re-stamp on a pull request head; its
// trusted check must admit exactly what the re-stamp writes.
test("the CI regeneration check admits the re-stamp it runs", () => {
  const root = fixture();
  try {
    referencedMigration(root, "20260101010000_feature");
    migration(root, "20260101010100_second");
    writeRepoFile(
      root,
      "apps/api/drizzle/20260101010100_second/requires.txt",
      "requires: 20260101010000_feature\n",
    );
    commitFeature(root);
    advanceBase(root);
    const head = git(root, "rev-parse", "HEAD");
    restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE });
    expect(
      assertGeneratedTree({
        root,
        generator: "migration-restamp",
        head,
        base: "base",
      }).toSorted(),
    ).toEqual([
      "apps/api/drizzle/20260101010000_feature/migration.sql",
      "apps/api/drizzle/20260101010100_second/migration.sql",
      "apps/api/drizzle/20260101010100_second/requires.txt",
      "apps/api/drizzle/20260101020001_feature/migration.sql",
      "apps/api/drizzle/20260101020002_second/migration.sql",
      "apps/api/drizzle/20260101020002_second/requires.txt",
      "apps/api/src/db/online-migration-entries/feature.ts",
      "apps/api/src/tests/pglite-schema.ts",
      "docs/migrations/20260101010000_feature.md",
      "docs/migrations/20260101020001_feature.md",
      "scripts/migration-lock-allowances/20260101010000_feature.json",
      "scripts/migration-lock-allowances/20260101020001_feature.json",
    ]);
    // A hand edit beside the re-stamp is refused.
    writeRepoFile(
      root,
      "apps/api/src/tests/pglite-schema.ts",
      'export const names = ["20260101020001_feature", "extra"];\n',
    );
    expect(() =>
      assertGeneratedTree({
        root,
        generator: "migration-restamp",
        head,
        base: "base",
      }),
    ).toThrow(
      "Changes beyond a migration re-stamp: apps/api/src/tests/pglite-schema.ts",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the lock check fails on an allowance left behind by a hand re-stamp", () => {
  const root = fixture();
  try {
    const oldName = "20260101010000_feature";
    referencedMigration(root, oldName);
    commitFeature(root);
    advanceBase(root);
    git(
      root,
      "mv",
      `apps/api/drizzle/${oldName}`,
      "apps/api/drizzle/20260101020001_feature",
    );
    expect(fixtureLockErrors(root)).toContain(
      `scripts/migration-lock-allowances/${oldName}.json: orphan allowance; expected migration folder apps/api/drizzle/${oldName}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pulls a stamp past the tolerance back to the clock, which the check then accepts", () => {
  const root = fixture();
  try {
    migration(root, "20260101090000_feature");
    commitFeature(root);
    advanceBase(root);
    const now = new Date("2026-01-01T03:04:59.900Z");
    expect(() =>
      checkMigrationStamps({ baseRef: "base", cwd: root, now }),
    ).toThrow(
      "future migration stamp: apps/api/drizzle/20260101090000_feature",
    );
    expect(restampMigrations({ baseRef: "base", cwd: root, now })).toEqual([
      { oldName: "20260101090000_feature", newName: "20260101030459_feature" },
    ]);
    expect(() =>
      checkMigrationStamps({ baseRef: "base", cwd: root, now }),
    ).not.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("keeps a stamp within the tolerance ahead of the clock", () => {
  const root = fixture();
  try {
    migration(root, "20260101031500_feature");
    commitFeature(root);
    advanceBase(root);
    expect(
      restampMigrations({
        baseRef: "base",
        cwd: root,
        now: new Date("2026-01-01T03:00:00Z"),
      }),
    ).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pulls the whole set back when one stamp is too far ahead, so a kept stamp near the bound cannot push the next past it", () => {
  const root = fixture();
  try {
    migration(root, "20260101031500_kept_at_bound");
    migration(root, "20260101090000_far");
    commitFeature(root);
    advanceBase(root);
    const now = new Date("2026-01-01T03:00:00Z");
    expect(restampMigrations({ baseRef: "base", cwd: root, now })).toEqual([
      {
        oldName: "20260101031500_kept_at_bound",
        newName: "20260101030000_kept_at_bound",
      },
      { oldName: "20260101090000_far", newName: "20260101030001_far" },
    ]);
    expect(() =>
      checkMigrationStamps({ baseRef: "base", cwd: root, now }),
    ).not.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("moves the whole set together when a stale stamp's move would push a kept one past the bound, before renaming anything", () => {
  const root = fixture();
  try {
    migration(root, "20260101010000_stale");
    migration(root, "20260101031500_kept_b");
    migration(root, "20260101031500_kept_c");
    commitFeature(root);
    advanceBase(root);
    const now = new Date("2026-01-01T03:00:00Z");
    expect(restampMigrations({ baseRef: "base", cwd: root, now })).toEqual([
      { oldName: "20260101010000_stale", newName: "20260101030000_stale" },
      { oldName: "20260101031500_kept_b", newName: "20260101030001_kept_b" },
      { oldName: "20260101031500_kept_c", newName: "20260101030002_kept_c" },
    ]);
    expect(() =>
      checkMigrationStamps({ baseRef: "base", cwd: root, now }),
    ).not.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("refuses before moving anything when a parking path from an interrupted run exists", () => {
  const root = fixture();
  try {
    migration(root, "20260101090000_far");
    commitFeature(root);
    advanceBase(root);
    mkdirSync(
      path.join(root, "apps/api/drizzle/.restamping-20260101090000_far"),
    );
    expect(() =>
      restampMigrations({
        baseRef: "base",
        cwd: root,
        now: new Date("2026-01-01T03:00:00Z"),
      }),
    ).toThrow(MigrationRestampScopeError);
    expect(
      existsSync(path.join(root, "apps/api/drizzle/20260101090000_far")),
    ).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("moves a migration onto the name another one is leaving, keeping each one's SQL", () => {
  const root = fixture();
  try {
    migration(root, "20260101030001_same", "select 'first';\n");
    migration(root, "20260101090000_same", "select 'second';\n");
    commitFeature(root);
    advanceBase(root);
    expect(
      restampMigrations({
        baseRef: "base",
        cwd: root,
        now: new Date("2026-01-01T03:00:00Z"),
      }),
    ).toEqual([
      { oldName: "20260101030001_same", newName: "20260101030000_same" },
      { oldName: "20260101090000_same", newName: "20260101030001_same" },
    ]);
    const sqlOf = (name: string) =>
      readFileSync(
        path.join(root, "apps/api/drizzle", name, "migration.sql"),
        "utf-8",
      );
    expect(sqlOf("20260101030000_same")).toBe("select 'first';\n");
    expect(sqlOf("20260101030001_same")).toBe("select 'second';\n");
    expect(
      existsSync(path.join(root, "apps/api/drizzle/20260101090000_same")),
    ).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a far stamp behind a newer base lands just after the base", () => {
  const root = fixture();
  try {
    migration(root, "20260105000000_far");
    commitFeature(root);
    advanceBase(root, "20260101120000_base_ahead");
    expect(
      restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE }),
    ).toEqual([
      { oldName: "20260105000000_far", newName: "20260101120001_far" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  {
    label: "a clock behind the base",
    now: "2026-01-01T00:00:00Z",
    stamp: "20260101020001",
  },
  {
    label: "a clock at the base",
    now: "2026-01-01T02:00:00Z",
    stamp: "20260101020001",
  },
  {
    label: "a clock after the base, to the second",
    now: "2026-01-01T02:30:00.999Z",
    stamp: "20260101023000",
  },
  {
    label: "a clock one second later",
    now: "2026-01-01T02:30:01Z",
    stamp: "20260101023001",
  },
])("re-stamps after the base and at the clock for $label", ({ now, stamp }) => {
  const root = fixture();
  try {
    migration(root, "20260101010000_feature");
    commitFeature(root);
    advanceBase(root);
    expect(
      restampMigrations({ baseRef: "base", cwd: root, now: new Date(now) }),
    ).toEqual([
      { oldName: "20260101010000_feature", newName: `${stamp}_feature` },
    ]);
    expect(() =>
      checkMigrationStamps({ baseRef: "base", cwd: root, now: AFTER_FIXTURES }),
    ).not.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branches re-stamped against one base at different seconds get distinct stamps after it", () => {
  const clocks = [
    "2026-01-01T02:30:00Z",
    "2026-01-01T02:30:01Z",
    "2026-01-01T02:31:00Z",
    "2026-01-02T00:00:00Z",
  ];
  const stamps = clocks.map((now) => {
    const root = fixture();
    try {
      migration(root, "20260101010000_feature");
      commitFeature(root);
      advanceBase(root);
      const [moved] = restampMigrations({
        baseRef: "base",
        cwd: root,
        now: new Date(now),
      });
      return moved?.newName.slice(0, 14);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  expect(new Set(stamps).size).toBe(clocks.length);
  for (const stamp of stamps) {
    expect(stamp).toMatch(/^[0-9]{14}$/u);
    expect(stamp !== undefined && stamp > "20260101020000").toBe(true);
  }
});

test("refuses while a merge is uncommitted and leaves the base migrations in place", () => {
  const root = fixture();
  try {
    migration(root, "20260101010000_feature");
    commitFeature(root);
    advanceBase(root);
    git(root, "merge", "--no-commit", "--no-ff", "base");
    const baseMigration = path.join(
      root,
      "apps/api/drizzle/20260101020000_base_newer/migration.sql",
    );
    expect(existsSync(baseMigration)).toBe(true);
    expect(() =>
      restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE }),
    ).toThrow(MigrationOperationInProgressError);
    expect(() =>
      checkMigrationStamps({ baseRef: "base", cwd: root, now: AFTER_FIXTURES }),
    ).toThrow(
      "Commit it (git commit) or abort it (git merge --abort), then re-run.",
    );
    expect(existsSync(baseMigration)).toBe(true);
    git(root, "commit", "-qm", "merge base");
    expect(
      restampMigrations({ baseRef: "base", cwd: root, now: BEHIND_BASE }),
    ).toEqual([
      { oldName: "20260101010000_feature", newName: "20260101020001_feature" },
    ]);
    expect(existsSync(baseMigration)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parses re-stamp arguments", () => {
  expect(parseRestampArguments(["--write", "--base", "origin/main"])).toEqual({
    mode: "--write",
    baseRef: "origin/main",
  });
  for (const arguments_ of [
    [],
    ["--write"],
    ["--write", "--base"],
    ["--write", "--base", "--other"],
    // Stamping ahead of the clock is refused by the migration order check.
    ["--write", "--base", "origin/main", "--forward", "1"],
    // References always move with the migration; the old flag is gone.
    ["--write", "--base", "origin/main", "--update-references"],
    ["--write", "--base", "origin/main", "--unknown"],
  ]) {
    expect(() => parseRestampArguments(arguments_)).toThrow(
      MigrationRestampUsageError,
    );
  }
});
