import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { assertProperty } from "@stll/property-testing";
import { createSha256 } from "@stll/sha256/node";

import { withoutCiEventContext } from "../packages/scripts/src/without-ci-event-context";
import {
  canonicalSnapshotUpgrades,
  findFutureMigrationStamps,
  findMigrationIdentityViolation,
  findMigrationImmutabilityViolation,
  findMigrationTimestampViolations,
  formatAliasSummary,
  readMigrationBaseSnapshot,
  readMigrationChanges,
} from "./check-migration-order";
import { HOSTED_SCAN_FACTOR } from "./script-test-timeout";

const migrationDirectory = (name: string) => `apps/api/drizzle/${name}`;
const FILE_NAME = "20260801120000_existing";
const FILE = `${migrationDirectory(FILE_NAME)}/migration.sql`;
const BASE_HASH = "a".repeat(64);
const HEAD_HASH = "b".repeat(64);
const NEXT_HASH = "c".repeat(64);
const alias = {
  fileName: FILE_NAME,
  priorHash: BASE_HASH,
  newHash: HEAD_HASH,
  reason: "Move repair to bounded online work.",
  repair: "none",
};

const immutabilityViolation = ({
  modifiedFiles = [FILE],
  baseInventory = [],
  headInventory = [],
  baseHashes = { [FILE]: BASE_HASH },
  headHashes = { [FILE]: HEAD_HASH },
}: {
  modifiedFiles?: readonly string[];
  baseInventory?: unknown;
  headInventory?: unknown;
  baseHashes?: Readonly<Record<string, string>>;
  headHashes?: Readonly<Record<string, string>>;
} = {}) =>
  findMigrationImmutabilityViolation({
    modifiedFiles,
    baseInventory,
    headInventory,
    baseHashes,
    headHashes,
  });

describe("migration identity", () => {
  test("accepts two new migrations with the same timestamp", () => {
    expect(
      findMigrationIdentityViolation({
        addedDirectories: [
          migrationDirectory("20260801140000_first"),
          migrationDirectory("20260801140000_second"),
        ],
        removedDirectories: [],
        addedNonMigrationFiles: [],
        removedNonMigrationFiles: [],
      }),
    ).toBeNull();
  });

  test.each([
    "00991231235959", // Date.UTC treats years 0–99 as 1900–1999.
    "20260001000000",
    "20261301000000",
    "20260100000000",
    "20260229000000",
    "20240230000000",
    "20260431000000",
    "20260101240000",
    "20260101006000",
    "20260101000060",
  ])("rejects a new UTC stamp that rolls over: %s", (stamp) => {
    const directory = migrationDirectory(`${stamp}_feature`);
    expect(
      findMigrationIdentityViolation({
        addedDirectories: [
          migrationDirectory("20240229235959_valid"),
          directory,
        ],
        removedDirectories: [],
        addedNonMigrationFiles: [],
        removedNonMigrationFiles: [],
      }),
    ).toEqual({ type: "invalid-name", directory });
  });

  test("rejects a directory without the timestamp prefix", () => {
    const directory = migrationDirectory("report_export_result_field");
    expect(
      findMigrationIdentityViolation({
        addedDirectories: [directory],
        removedDirectories: [],
        addedNonMigrationFiles: [],
        removedNonMigrationFiles: [],
      }),
    ).toEqual({ type: "invalid-name", directory });
  });

  test("rejects deleting a base migration", () => {
    const directory = migrationDirectory("20260801120000_existing");
    expect(
      findMigrationIdentityViolation({
        addedDirectories: [],
        removedDirectories: [directory],
        addedNonMigrationFiles: [],
        removedNonMigrationFiles: [],
      }),
    ).toEqual({ type: "removed-base-migration", directory });
  });

  test("rejects renaming a base migration", () => {
    const directory = migrationDirectory("20260801120000_existing");
    expect(
      findMigrationIdentityViolation({
        addedDirectories: [migrationDirectory("20260801130000_renamed")],
        removedDirectories: [directory],
        addedNonMigrationFiles: [],
        removedNonMigrationFiles: [],
      }),
    ).toEqual({ type: "removed-base-migration", directory });
  });

  test("rejects a snapshot file added beside a new migration", () => {
    const directory = migrationDirectory("20260801130000_new");
    const file = `${directory}/snapshot.json`;
    expect(
      findMigrationIdentityViolation({
        addedDirectories: [directory],
        removedDirectories: [],
        addedNonMigrationFiles: [file],
        removedNonMigrationFiles: [],
      }),
    ).toEqual({ type: "non-migration-file", file });
  });

  test("a listed removal covers that file only, and never a migration", () => {
    const directory = migrationDirectory("20260801120000_existing");
    const listed = `${directory}/snapshot.json`;
    const unlisted = `${migrationDirectory("20260801130000_other")}/snapshot.json`;
    const removals = [
      { file: listed, reason: "No longer read" },
      { file: `${directory}/migration.sql`, reason: "Not allowed" },
    ];
    const removing = (files: readonly string[], directories: string[] = []) =>
      findMigrationIdentityViolation(
        {
          addedDirectories: [],
          removedDirectories: directories,
          addedNonMigrationFiles: [],
          removedNonMigrationFiles: files,
        },
        removals,
      );
    expect(removing([listed])).toBeNull();
    expect(removing([listed, unlisted])).toEqual({
      type: "removed-non-migration-file",
      file: unlisted,
    });
    expect(removing([], [directory])).toEqual({
      type: "removed-base-migration",
      directory,
    });
  });

  test.each([
    { change: "deleted", renamedTo: undefined },
    { change: "renamed", renamedTo: "old-snapshot.json" },
  ])(
    "rejects a base snapshot that is $change while another stays",
    ({ renamedTo }) => {
      const cwd = mkdtempSync(path.join(tmpdir(), "migration-snapshot-"));
      const runGit = (...arguments_: string[]) => {
        const result = Bun.spawnSync(["git", ...arguments_], {
          cwd,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(result.exitCode).toBe(0);
      };
      const removed = migrationDirectory(
        "20260429152450_entity-version-ai-summaries",
      );
      const kept = migrationDirectory("20260429205610_global-search-indexes");
      try {
        runGit("init", "-b", "main");
        runGit("config", "user.name", "Test User");
        runGit("config", "user.email", "test@example.com");
        runGit("config", "commit.gpgsign", "false");
        for (const directory of [removed, kept]) {
          mkdirSync(path.join(cwd, directory), { recursive: true });
          writeFileSync(
            path.join(cwd, directory, "migration.sql"),
            "SELECT 1;\n",
          );
          writeFileSync(path.join(cwd, directory, "snapshot.json"), "{}\n");
        }
        runGit("add", ".");
        runGit("commit", "-m", "Base migrations");
        runGit("switch", "-c", "feature");
        const file = `${removed}/snapshot.json`;
        if (renamedTo === undefined) {
          rmSync(path.join(cwd, file));
        } else {
          renameSync(path.join(cwd, file), path.join(cwd, removed, renamedTo));
        }
        runGit("add", "-A");
        runGit("commit", "-m", "Change a snapshot");

        const changes = readMigrationChanges({ baseRef: "main", cwd });
        expect(changes.removedNonMigrationFiles).toEqual([file]);
        expect(findMigrationIdentityViolation(changes)).toEqual({
          type: "removed-non-migration-file",
          file,
        });
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );

  test("parses tracked and untracked non-ASCII migration paths without git quoting", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "migration-non-ascii-"));
    const runGit = (...arguments_: string[]) => {
      const result = Bun.spawnSync(["git", ...arguments_], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
    };
    const tracked = migrationDirectory("20261215120000_café");
    const untracked = migrationDirectory("20261215120100_naïve");
    try {
      runGit("init", "-b", "main");
      runGit("config", "user.name", "Test User");
      runGit("config", "user.email", "test@example.com");
      runGit("config", "commit.gpgsign", "false");
      runGit("config", "core.quotepath", "true");
      runGit("commit", "--allow-empty", "-m", "Base");
      runGit("switch", "-c", "feature");
      mkdirSync(path.join(cwd, tracked), { recursive: true });
      writeFileSync(path.join(cwd, tracked, "migration.sql"), "SELECT 1;\n");
      runGit("add", ".");
      runGit("commit", "-m", "Add tracked non-ASCII migration");
      mkdirSync(path.join(cwd, untracked), { recursive: true });
      writeFileSync(path.join(cwd, untracked, "migration.sql"), "SELECT 1;\n");

      const changes = readMigrationChanges({ baseRef: "main", cwd });
      expect(changes.addedDirectories).toEqual([tracked, untracked]);
      expect(changes.addedNonMigrationFiles).toEqual([]);
      expect(findMigrationIdentityViolation(changes)).toBeNull();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("accepts a pull request without migration changes", () => {
    expect(
      findMigrationIdentityViolation({
        addedDirectories: [],
        removedDirectories: [],
        addedNonMigrationFiles: [],
        removedNonMigrationFiles: [],
      }),
    ).toBeNull();
  });

  test("a folder rename appears as a deletion and an addition in git", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "migration-identity-"));
    const runGit = (...arguments_: string[]) => {
      const result = Bun.spawnSync(["git", ...arguments_], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      return result.stdout.toString();
    };
    try {
      runGit("init", "-b", "main");
      runGit("config", "user.name", "Test User");
      runGit("config", "user.email", "test@example.com");
      runGit("config", "commit.gpgsign", "false");
      const original = migrationDirectory("20260801120000_original");
      const renamed = migrationDirectory("20260801130000_renamed");
      mkdirSync(path.join(cwd, original), { recursive: true });
      writeFileSync(path.join(cwd, original, "migration.sql"), "SELECT 1;\n");
      runGit("add", ".");
      runGit("commit", "-m", "Initial migration");
      runGit("switch", "-c", "feature");
      renameSync(path.join(cwd, original), path.join(cwd, renamed));
      runGit("add", "-A");
      runGit("commit", "-m", "Rename migration");

      expect(
        runGit(
          "-c",
          "diff.renames=true",
          "diff",
          "--name-status",
          "main...HEAD",
        ),
      ).toContain("R100");
      expect(readMigrationChanges({ baseRef: "main", cwd })).toEqual({
        addedDirectories: [renamed],
        removedDirectories: [original],
        addedNonMigrationFiles: [],
        removedNonMigrationFiles: [],
        modifiedFiles: [],
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("rejects an unsupported git status under the migration tree", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "migration-type-change-"));
    const runGit = (...arguments_: string[]) => {
      const result = Bun.spawnSync(["git", ...arguments_], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      return result.stdout.toString();
    };
    try {
      runGit("init", "-b", "main");
      runGit("config", "user.name", "Test User");
      runGit("config", "user.email", "test@example.com");
      runGit("config", "commit.gpgsign", "false");
      mkdirSync(path.join(cwd, migrationDirectory(FILE_NAME)), {
        recursive: true,
      });
      writeFileSync(path.join(cwd, FILE), "SELECT 1;\n");
      runGit("add", ".");
      runGit("commit", "-m", "Initial migration");
      runGit("switch", "-c", "feature");
      unlinkSync(path.join(cwd, FILE));
      symlinkSync("missing.sql", path.join(cwd, FILE));
      runGit("add", ".");
      runGit("commit", "-m", "Change migration file type");
      expect(
        runGit("diff", "--name-status", "main...HEAD", "--", FILE),
      ).toContain(`T\t${FILE}`);
      expect(() => readMigrationChanges({ baseRef: "main", cwd })).toThrow(
        `Unsupported migration change status T for ${FILE}`,
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("new migration stamped ahead of the clock", () => {
  const now = new Date("2026-08-01T12:00:00Z");
  const pastBase = [migrationDirectory("20260801110000_base")];
  const stampAt = (offsetSeconds: number) =>
    new Date(now.getTime() + offsetSeconds * 1000)
      .toISOString()
      .replace(/[-:T]/gu, "")
      .slice(0, 14);

  test("accepts a stamp up to the tolerance ahead, and any past stamp", () => {
    expect(
      findFutureMigrationStamps({
        addedDirectories: [
          migrationDirectory("20260801121500_at_tolerance"),
          migrationDirectory("20260801120000_now"),
          migrationDirectory("20250101000000_long_ago"),
        ],
        baseDirectories: pastBase,
        now,
      }),
    ).toEqual([]);
  });

  test("rejects a stamp past the tolerance, naming each one", () => {
    const directory = migrationDirectory("20260801121501_one_second_late");
    expect(
      findFutureMigrationStamps({
        addedDirectories: [
          directory,
          migrationDirectory("20260801120500_in_time"),
        ],
        baseDirectories: pastBase,
        now,
      }),
    ).toEqual([{ directory, stamp: "20260801121501" }]);
  });

  // A base already ahead of the clock forces every added migration after it,
  // so the tolerance runs from the base: the branch is never failed for it.
  test("measures the tolerance from a base that is ahead of the clock", () => {
    const baseDirectories = [migrationDirectory("20260801121000_base_ahead")];
    const late = migrationDirectory("20260801122501_late");
    expect(
      findFutureMigrationStamps({
        addedDirectories: [migrationDirectory("20260801121001_next"), late],
        baseDirectories,
        now,
      }),
    ).toEqual([{ directory: late, stamp: "20260801122501" }]);
  });

  // Only the branch's own stamps are judged, and the bound grows with the
  // clock and the base, so a branch that passes once passes at every later
  // run, whatever lands on the base meanwhile.
  test("a stamp that passes keeps passing as the clock and the base move on", async () => {
    await assertProperty(
      "a stamp that passes keeps passing as the clock and the base move on",
      fc.property(
        fc.integer({ min: -48 * 3600, max: 48 * 3600 }),
        fc.integer({ min: -48 * 3600, max: 15 * 60 }),
        fc.integer({ min: 0, max: 30 * 24 * 3600 }),
        fc.integer({ min: 0, max: 30 * 24 * 3600 }),
        (addedOffset, baseOffset, laterSeconds, newerBaseSeconds) => {
          const addedDirectories = [
            migrationDirectory(`${stampAt(addedOffset)}_generated`),
          ];
          const baseDirectories = [
            migrationDirectory(`${stampAt(baseOffset)}_base`),
          ];
          const passes = (at: Date, base: readonly string[]) =>
            findFutureMigrationStamps({
              addedDirectories,
              baseDirectories: base,
              now: at,
            }).length === 0;
          expect(passes(now, baseDirectories)).toBe(
            addedOffset <= Math.max(0, baseOffset) + 15 * 60,
          );
          if (passes(now, baseDirectories)) {
            expect(
              passes(new Date(now.getTime() + laterSeconds * 1000), [
                ...baseDirectories,
                migrationDirectory(
                  `${stampAt(baseOffset + newerBaseSeconds)}_newer_base`,
                ),
              ]),
            ).toBe(true);
          }
        },
      ),
    );
  });
});

describe("new migration timestamp ordering", () => {
  const newestBaseDirectory = migrationDirectory(FILE_NAME);
  const baseDirectories = [
    newestBaseDirectory,
    migrationDirectory("20260701120000_older"),
  ];

  test.each([
    ["equal to", "20260801120000_equal"],
    ["older than", "20260801110000_older"],
  ])("rejects a timestamp %s the newest base migration", (_relation, name) => {
    const directory = migrationDirectory(name);
    expect(
      findMigrationTimestampViolations({
        addedDirectories: [directory],
        baseDirectories,
      }),
    ).toEqual([{ type: "stale-timestamp", directory, newestBaseDirectory }]);
  });

  test("accepts a timestamp newer than the newest base migration", () => {
    expect(
      findMigrationTimestampViolations({
        addedDirectories: [migrationDirectory("20260801130000_newer")],
        baseDirectories,
      }),
    ).toEqual([]);
  });

  test("rejects the second branch when two branches add the same stamp", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "migration-branch-order-"));
    const runGit = (...arguments_: string[]) => {
      const result = Bun.spawnSync(["git", ...arguments_], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
    };
    const stamp = "20260801130000";
    try {
      runGit("init", "-b", "main");
      runGit("config", "user.name", "Test User");
      runGit("config", "user.email", "test@example.com");
      runGit("config", "commit.gpgsign", "false");
      writeFileSync(path.join(cwd, "README.md"), "fixture\n");
      runGit("add", ".");
      runGit("commit", "-m", "Initial fixture");

      runGit("switch", "-c", "first");
      const first = migrationDirectory(`${stamp}_first`);
      mkdirSync(path.join(cwd, first), { recursive: true });
      writeFileSync(path.join(cwd, first, "migration.sql"), "SELECT 1;\n");
      runGit("add", ".");
      runGit("commit", "-m", "Add first migration");

      runGit("switch", "main");
      runGit("switch", "-c", "second");
      const second = migrationDirectory(`${stamp}_second`);
      mkdirSync(path.join(cwd, second), { recursive: true });
      writeFileSync(path.join(cwd, second, "migration.sql"), "SELECT 2;\n");
      runGit("add", ".");
      runGit("commit", "-m", "Add second migration");

      runGit("switch", "main");
      runGit("merge", "--ff-only", "first");
      runGit("switch", "second");
      const { changes, baseDirectories: refreshedBaseDirectories } =
        readMigrationBaseSnapshot({
          baseRef: "main",
          cwd,
        });
      expect(
        findMigrationTimestampViolations({
          addedDirectories: changes.addedDirectories,
          baseDirectories: refreshedBaseDirectories,
        }),
      ).toEqual([
        {
          type: "stale-timestamp",
          directory: second,
          newestBaseDirectory: first,
        },
      ]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("names the stale migration among several additions", () => {
    const directory = migrationDirectory("20260801110000_stale");
    expect(
      findMigrationTimestampViolations({
        addedDirectories: [
          migrationDirectory("20260801130000_newer"),
          directory,
          migrationDirectory("20260801140000_latest"),
        ],
        baseDirectories,
      }),
    ).toEqual([{ type: "stale-timestamp", directory, newestBaseDirectory }]);
  });

  test("accepts additions when the base has no migrations", () => {
    expect(
      findMigrationTimestampViolations({
        addedDirectories: [migrationDirectory("20260801110000_first")],
        baseDirectories: [],
      }),
    ).toEqual([]);
  });

  test("reports every stale addition", () => {
    const addedDirectories = [
      migrationDirectory("20260801110000_older"),
      migrationDirectory("20260801120000_equal"),
    ];
    expect(
      findMigrationTimestampViolations({ addedDirectories, baseDirectories }),
    ).toEqual(
      addedDirectories.map((directory) => ({
        type: "stale-timestamp",
        directory,
        newestBaseDirectory,
      })),
    );
  });
});

describe("migration immutability", () => {
  test("accepts only a complete canonical snapshot format upgrade, preserving the SQL guard", async () => {
    const first = `${migrationDirectory(FILE_NAME)}/snapshot.json`;
    const second = `${migrationDirectory("20260801130000_next")}/snapshot.json`;
    const firstId = "11111111-1111-4111-8111-111111111111";
    const base = {
      version: "8",
      dialect: "postgres",
      id: firstId,
      prevIds: ["00000000-0000-0000-0000-000000000000"],
      ddl: [
        {
          entityType: "tables",
          schema: "public",
          name: "fixture",
          isRlsEnabled: false,
        },
      ],
      renames: [],
    };
    const baseSnapshots = new Map<string, unknown>([
      [first, base],
      [
        second,
        {
          ...base,
          id: "22222222-2222-4222-8222-222222222222",
          prevIds: [firstId],
          ddl: base.ddl.map((row) => ({ ...row, isRlsEnabled: true })),
        },
      ],
    ]);
    const directory = mkdtempSync(
      path.join(tmpdir(), "snapshot-upgrade-test-"),
    );
    try {
      for (const [file, snapshot] of baseSnapshots) {
        const target = path.join(directory, file);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, JSON.stringify(snapshot));
      }
      const { up } = await import("drizzle-kit/cli");
      expect(
        (
          await up({
            dialect: "postgresql",
            out: path.join(directory, "apps/api/drizzle"),
          })
        ).status,
      ).toBe("ok");
      const headSnapshots = new Map<string, unknown>();
      for (const file of baseSnapshots.keys()) {
        const snapshot: unknown = JSON.parse(
          readFileSync(path.join(directory, file), "utf-8"),
        );
        headSnapshots.set(file, snapshot);
      }
      const accepted = await canonicalSnapshotUpgrades({
        baseSnapshots,
        headSnapshots,
      });
      expect([...accepted]).toEqual([first, second]);
      expect(
        findMigrationImmutabilityViolation({
          modifiedFiles: [first, second],
          baseInventory: [],
          headInventory: [],
          baseHashes: {},
          headHashes: {},
          snapshotUpgrades: accepted,
        }),
      ).toBeNull();
      expect(
        findMigrationImmutabilityViolation({
          modifiedFiles: [FILE],
          baseInventory: [],
          headInventory: [],
          baseHashes: { [FILE]: BASE_HASH },
          headHashes: { [FILE]: HEAD_HASH },
          snapshotUpgrades: new Set([FILE]),
        }),
      ).toEqual({
        type: "edited-base-migration",
        file: FILE,
        baseHash: BASE_HASH,
        headHash: HEAD_HASH,
      });

      const firstUpgraded = headSnapshots.get(first);
      if (typeof firstUpgraded !== "object" || firstUpgraded === null) {
        throw new TypeError("Expected the canonical base snapshot");
      }
      // The installed Kit decides the current format, so the probe for a
      // version past it is derived rather than written down.
      const upgradedVersion =
        "version" in firstUpgraded && typeof firstUpgraded.version === "string"
          ? Number(firstUpgraded.version)
          : Number.NaN;
      if (!Number.isSafeInteger(upgradedVersion)) {
        throw new TypeError("Expected the upgraded snapshot to name a version");
      }
      // A version bump alone cannot bless schema, identity or footprint edits.
      for (const changed of [
        { ...firstUpgraded, ddl: [] },
        { ...firstUpgraded, footprints: [] },
        { ...firstUpgraded, id: "33333333-3333-4333-8333-333333333333" },
        { ...firstUpgraded, prevIds: ["33333333-3333-4333-8333-333333333333"] },
        { ...firstUpgraded, version: "8" },
        { ...firstUpgraded, version: String(upgradedVersion + 1) },
        { ...firstUpgraded, addedMetadata: true },
      ]) {
        const edited = new Map(headSnapshots);
        edited.set(first, changed);
        expect(
          await canonicalSnapshotUpgrades({
            baseSnapshots,
            headSnapshots: edited,
          }),
        ).toEqual(new Set());
      }
      const partial = new Map(headSnapshots);
      partial.set(second, baseSnapshots.get(second));
      expect(
        await canonicalSnapshotUpgrades({
          baseSnapshots,
          headSnapshots: partial,
        }),
      ).toEqual(new Set());
      // Once upgraded, later edits at the same version remain immutable.
      const edited = new Map(headSnapshots);
      edited.set(first, { ...firstUpgraded, footprints: [] });
      expect(
        await canonicalSnapshotUpgrades({
          baseSnapshots: headSnapshots,
          headSnapshots: edited,
        }),
      ).toEqual(new Set());
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("rejects an edit to a base migration without a new matching alias", () => {
    expect(immutabilityViolation()).toEqual({
      type: "edited-base-migration",
      file: FILE,
      baseHash: BASE_HASH,
      headHash: HEAD_HASH,
    });
    expect(
      immutabilityViolation({ baseInventory: [alias], headInventory: [alias] }),
    ).toMatchObject({ type: "edited-base-migration" });
  });

  test("accepts a matching appended alias and summarizes it", () => {
    expect(immutabilityViolation({ headInventory: [alias] })).toBeNull();
    expect(formatAliasSummary([alias])).toContain(
      `| ${FILE_NAME} | ${BASE_HASH} | ${HEAD_HASH} | ${alias.reason} | none |`,
    );
  });

  test("rejects an alias whose predecessor does not match the base bytes", () => {
    const wrongAlias = { ...alias, priorHash: "c".repeat(64) };
    expect(
      immutabilityViolation({ headInventory: [wrongAlias] }),
    ).toMatchObject({ type: "edited-base-migration" });
  });

  test("rejects mutation or removal of a base inventory entry", () => {
    expect(
      immutabilityViolation({
        modifiedFiles: [],
        baseInventory: [alias],
        headInventory: [{ ...alias, reason: "changed" }],
      }),
    ).toEqual({ type: "inventory-mutated", index: 0 });
    expect(
      immutabilityViolation({
        modifiedFiles: [],
        baseInventory: [alias],
        headInventory: [],
      }),
    ).toEqual({ type: "inventory-mutated", index: 0 });
  });

  test("rejects malformed and orphan aliases", () => {
    for (const invalid of [
      { ...alias, reason: " " },
      { ...alias, repair: undefined },
      { ...alias, newHash: "c".repeat(64) },
    ]) {
      expect(
        immutabilityViolation({ modifiedFiles: [], headInventory: [invalid] }),
      ).toMatchObject({ type: "alias-invalid" });
    }
  });

  test("accepts an alias revert and a later edit after the revert", () => {
    const revert = {
      ...alias,
      priorHash: HEAD_HASH,
      newHash: BASE_HASH,
    };
    const laterEdit = { ...alias, newHash: NEXT_HASH };
    expect(
      immutabilityViolation({
        modifiedFiles: [],
        headInventory: [alias, revert],
        headHashes: { [FILE]: BASE_HASH },
      }),
    ).toBeNull();
    expect(
      immutabilityViolation({
        modifiedFiles: [],
        headInventory: [alias, revert, laterEdit],
        headHashes: { [FILE]: NEXT_HASH },
      }),
    ).toBeNull();
  });

  test("accepts a multi-hop alias chain and rejects an unreachable cycle", () => {
    const next = { ...alias, priorHash: HEAD_HASH, newHash: NEXT_HASH };
    expect(
      immutabilityViolation({
        modifiedFiles: [],
        headInventory: [alias, next],
        headHashes: { [FILE]: NEXT_HASH },
      }),
    ).toBeNull();
    expect(
      immutabilityViolation({
        modifiedFiles: [],
        headInventory: [
          alias,
          { ...alias, priorHash: HEAD_HASH, newHash: BASE_HASH },
        ],
        headHashes: { [FILE]: NEXT_HASH },
      }),
    ).toMatchObject({ type: "alias-invalid" });
  });

  test("rejects conflicting index definitions for the same file and name", () => {
    const repairIndex = {
      definitionBody: "ON public.docs USING btree (id)",
      isUnique: false,
      name: "docs_id_idx",
      tableName: "docs",
    };
    const first = { ...alias, repair: { indexes: [repairIndex] } };
    const second = {
      ...alias,
      priorHash: HEAD_HASH,
      newHash: NEXT_HASH,
      repair: {
        indexes: [
          {
            ...repairIndex,
            definitionBody: "ON public.docs USING btree (name)",
          },
        ],
      },
    };
    expect(
      immutabilityViolation({
        modifiedFiles: [],
        headInventory: [first, second],
        headHashes: { [FILE]: NEXT_HASH },
      }),
    ).toMatchObject({
      type: "alias-invalid",
      detail: `conflicting index repair ${FILE_NAME}:docs_id_idx`,
    });
    expect(
      immutabilityViolation({
        modifiedFiles: [],
        headInventory: [first, { ...second, repair: first.repair }],
        headHashes: { [FILE]: NEXT_HASH },
      }),
    ).toBeNull();
  });

  test("rejects edits to a non-SQL file in a base migration folder", () => {
    const snapshot = `${migrationDirectory(FILE_NAME)}/snapshot.json`;
    expect(immutabilityViolation({ modifiedFiles: [snapshot] })).toEqual({
      type: "edited-non-sql-in-base-folder",
      file: snapshot,
    });
  });

  test("git distinguishes edits to base migrations from edits to new migrations", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "migration-edit-"));
    const runGit = (...arguments_: string[]) => {
      const result = Bun.spawnSync(["git", ...arguments_], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
    };
    try {
      runGit("init", "-b", "main");
      runGit("config", "user.name", "Test User");
      runGit("config", "user.email", "test@example.com");
      runGit("config", "commit.gpgsign", "false");
      mkdirSync(path.join(cwd, migrationDirectory(FILE_NAME)), {
        recursive: true,
      });
      writeFileSync(path.join(cwd, FILE), "SELECT 1;\n");
      runGit("add", ".");
      runGit("commit", "-m", "Initial migration");
      runGit("switch", "-c", "feature");
      writeFileSync(path.join(cwd, FILE), "SELECT 2;\n");
      runGit("add", ".");
      runGit("commit", "-m", "Edit migration");

      const addedDirectory = migrationDirectory("20260801130000_new");
      const addedFile = `${addedDirectory}/migration.sql`;
      mkdirSync(path.join(cwd, addedDirectory), { recursive: true });
      writeFileSync(path.join(cwd, addedFile), "SELECT 3;\n");
      const addedSnapshot = `${addedDirectory}/snapshot.json`;
      writeFileSync(path.join(cwd, addedSnapshot), "{}\n");
      runGit("add", ".");
      runGit("commit", "-m", "Add migration");
      writeFileSync(path.join(cwd, addedFile), "SELECT 4;\n");
      runGit("add", ".");
      runGit("commit", "-m", "Edit new migration");

      expect(readMigrationChanges({ baseRef: "main", cwd })).toEqual({
        addedDirectories: [addedDirectory],
        removedDirectories: [],
        addedNonMigrationFiles: [addedSnapshot],
        removedNonMigrationFiles: [],
        modifiedFiles: [FILE],
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("compares a branch behind main against its merge base", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "migration-merge-base-"));
    const inventoryPath = "apps/api/src/lib/db/migration-alias-inventory.json";
    const originalSql = "SELECT 1;\n";
    const editedSql = "SELECT 2;\n";
    const hash = (text: string) => createSha256().update(text).digest("hex");
    const runGit = (...arguments_: string[]) => {
      const result = Bun.spawnSync(["git", ...arguments_], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(result.exitCode).toBe(0);
      return result.stdout.toString().trim();
    };
    try {
      runGit("init", "-b", "main");
      runGit("config", "user.name", "Test User");
      runGit("config", "user.email", "test@example.com");
      runGit("config", "commit.gpgsign", "false");
      mkdirSync(path.join(cwd, migrationDirectory(FILE_NAME)), {
        recursive: true,
      });
      mkdirSync(path.join(cwd, path.dirname(inventoryPath)), {
        recursive: true,
      });
      writeFileSync(path.join(cwd, FILE), originalSql);
      writeFileSync(path.join(cwd, inventoryPath), "[]\n");
      runGit("add", ".");
      runGit("commit", "-m", "Initial migration");
      const branchPoint = runGit("rev-parse", "HEAD");

      runGit("switch", "-c", "feature");
      writeFileSync(path.join(cwd, "note.txt"), "Unrelated branch change\n");
      runGit("add", ".");
      runGit("commit", "-m", "Change note");

      runGit("switch", "main");
      const mainAlias = {
        ...alias,
        fileName: "20260801130000_unrelated",
      };
      writeFileSync(
        path.join(cwd, inventoryPath),
        `${JSON.stringify([mainAlias])}\n`,
      );
      runGit("add", ".");
      const newestMain = migrationDirectory("20260801150000_main_tip");
      mkdirSync(path.join(cwd, newestMain), { recursive: true });
      writeFileSync(path.join(cwd, newestMain, "migration.sql"), "SELECT 5;\n");
      runGit("add", ".");
      runGit("commit", "-m", "Append unrelated alias");
      expect(runGit("show", `main:${inventoryPath}`)).toContain(
        mainAlias.fileName,
      );
      runGit("switch", "feature");

      const unchanged = readMigrationBaseSnapshot({ baseRef: "main", cwd });
      expect(unchanged.mergeBase).toBe(branchPoint);
      expect(unchanged.baseDirectories).toContain(newestMain);
      expect(unchanged.changes.modifiedFiles).toEqual([]);
      expect(unchanged.baseInventory).toEqual([]);
      expect(
        findMigrationImmutabilityViolation({
          modifiedFiles: unchanged.changes.modifiedFiles,
          baseInventory: unchanged.baseInventory,
          headInventory: [],
          baseHashes: unchanged.baseHashes,
          headHashes: {},
        }),
      ).toBeNull();

      writeFileSync(path.join(cwd, FILE), editedSql);
      runGit("add", ".");
      runGit("commit", "-m", "Edit migration");
      const edited = readMigrationBaseSnapshot({ baseRef: "main", cwd });
      expect(edited.mergeBase).toBe(branchPoint);
      expect(edited.changes.modifiedFiles).toEqual([FILE]);
      expect(edited.baseInventory).toEqual([]);
      expect(edited.baseHashes).toEqual({ [FILE]: hash(originalSql) });
      const headHashes = {
        [FILE]: hash(readFileSync(path.join(cwd, FILE), "utf-8")),
      };
      expect(
        findMigrationImmutabilityViolation({
          modifiedFiles: edited.changes.modifiedFiles,
          baseInventory: edited.baseInventory,
          headInventory: [],
          baseHashes: edited.baseHashes,
          headHashes,
        }),
      ).toEqual({
        type: "edited-base-migration",
        file: FILE,
        baseHash: hash(originalSql),
        headHash: hash(editedSql),
      });

      const branchAlias = {
        ...alias,
        priorHash: hash(originalSql),
        newHash: hash(editedSql),
      };
      writeFileSync(
        path.join(cwd, inventoryPath),
        `${JSON.stringify([branchAlias])}\n`,
      );
      runGit("add", ".");
      runGit("commit", "-m", "Record migration alias");
      const aliased = readMigrationBaseSnapshot({ baseRef: "main", cwd });
      expect(
        findMigrationImmutabilityViolation({
          modifiedFiles: aliased.changes.modifiedFiles,
          baseInventory: aliased.baseInventory,
          headInventory: [branchAlias],
          baseHashes: aliased.baseHashes,
          headHashes,
        }),
      ).toBeNull();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

const exerciseMigrationCli = async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "migration-cli-"));
  const scriptPath = path.join(cwd, "scripts/check-migration-order.ts");
  const stampsPath = path.join(cwd, "scripts/migration-stamps.ts");
  const ledgerPath = path.join(cwd, "apps/api/src/lib/db/migration-ledger.ts");
  const inventoryPath = path.join(
    cwd,
    "apps/api/src/lib/db/migration-alias-inventory.json",
  );
  const runGit = (...arguments_: string[]) => {
    const result = Bun.spawnSync(["git", ...arguments_], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode).toBe(0);
  };
  // The fixture is a local repository: the CI event of the run that hosts
  // this test names commits the fixture does not have, and the fixture's
  // rows do not belong in the host job's summary.
  const { GITHUB_STEP_SUMMARY: _hostSummary, ...localEnv } =
    withoutCiEventContext();
  const runGate = (judged: "commit" | "tree" = "commit") =>
    Bun.spawnSync([process.execPath, scriptPath, "main"], {
      cwd,
      env: {
        ...localEnv,
        STELLA_VERIFY_LOCAL: judged === "tree" ? "true" : undefined,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
  try {
    mkdirSync(path.dirname(scriptPath), { recursive: true });
    mkdirSync(path.dirname(ledgerPath), { recursive: true });
    mkdirSync(path.join(cwd, migrationDirectory(FILE_NAME)), {
      recursive: true,
    });
    copyFileSync(
      path.join(import.meta.dir, "check-migration-order.ts"),
      scriptPath,
    );
    copyFileSync(path.join(import.meta.dir, "migration-stamps.ts"), stampsPath);
    const inventory = "packages/scripts/src/git-tracked-paths.ts";
    mkdirSync(path.dirname(path.join(cwd, inventory)), { recursive: true });
    copyFileSync(
      path.resolve(import.meta.dir, "..", inventory),
      path.join(cwd, inventory),
    );
    copyFileSync(
      path.join(import.meta.dir, "migration-stamp-order.ts"),
      path.join(cwd, "scripts/migration-stamp-order.ts"),
    );
    copyFileSync(
      path.join(import.meta.dir, "migration-order-refs.ts"),
      path.join(cwd, "scripts/migration-order-refs.ts"),
    );
    copyFileSync(
      path.resolve(
        import.meta.dir,
        "../apps/api/src/lib/db/migration-ledger.ts",
      ),
      ledgerPath,
    );
    writeFileSync(inventoryPath, "[]\n");
    const originalSql = "SELECT 1;\n";
    writeFileSync(path.join(cwd, FILE), originalSql);
    const snapshotPath = path.join(
      cwd,
      migrationDirectory(FILE_NAME),
      "snapshot.json",
    );
    writeFileSync(
      snapshotPath,
      JSON.stringify({
        version: "8",
        dialect: "postgres",
        id: "11111111-1111-4111-8111-111111111111",
        prevIds: ["00000000-0000-0000-0000-000000000000"],
        ddl: [],
        renames: [],
      }),
    );
    runGit("init", "-b", "main");
    runGit("config", "user.name", "Test User");
    runGit("config", "user.email", "test@example.com");
    runGit("config", "commit.gpgsign", "false");
    runGit("add", "apps", "scripts");
    runGit("commit", "-m", "Initial migration");
    symlinkSync(
      path.resolve(import.meta.dir, "../node_modules"),
      path.join(cwd, "node_modules"),
      "dir",
    );
    // The order rule loads when a migration sorts before a base one; its
    // imports resolve from the linked file's own place in this repository.
    symlinkSync(
      path.join(import.meta.dir, "migration-commute.ts"),
      path.join(cwd, "scripts/migration-commute.ts"),
    );

    const staleDirectory = migrationDirectory("20260801110000_stale");
    runGit("switch", "-c", "stale");
    mkdirSync(path.join(cwd, staleDirectory), { recursive: true });
    writeFileSync(
      path.join(cwd, staleDirectory, "migration.sql"),
      "SELECT 2;\n",
    );
    runGit("add", "apps/api/drizzle");
    runGit("commit", "-m", "Add stale migration");
    const stale = runGate();
    expect(stale.exitCode).not.toBe(0);
    expect(stale.stderr.toString()).toContain(staleDirectory);
    expect(stale.stderr.toString()).toContain(migrationDirectory(FILE_NAME));
    expect(stale.stderr.toString()).toContain(
      "Re-stamp the unmerged migration",
    );
    expect(stale.stderr.toString()).toContain(
      "Fix on the branch: git fetch origin main && bun scripts/migration-restamp.ts --write --base origin/main",
    );
    runGit("switch", "main");

    const added = migrationDirectory("20260801130000_added");
    runGit("switch", "-c", "malformed");
    mkdirSync(path.join(cwd, added), { recursive: true });
    writeFileSync(
      path.join(cwd, added, "migration.sql"),
      "  -- requires: 2026080112000_missing\nSELECT 2;\n",
    );
    runGit("add", "apps/api/drizzle");
    runGit("commit", "-m", "Add malformed dependency");
    const malformed = runGate();
    expect(malformed.exitCode).not.toBe(0);
    expect(malformed.stderr.toString()).toContain(
      "Malformed migration dependency",
    );

    // A fix that is not committed leaves the committed copy malformed.
    writeFileSync(path.join(cwd, added, "migration.sql"), "SELECT 2;\n");
    const uncommittedFix = runGate();
    expect(uncommittedFix.exitCode).not.toBe(0);
    expect(uncommittedFix.stderr.toString()).toContain(
      "Malformed migration dependency",
    );
    runGit("checkout", "--", "apps/api/drizzle");

    // A migration that is not committed yet is held to the same rule.
    runGit("switch", "main");
    mkdirSync(path.join(cwd, added), { recursive: true });
    writeFileSync(path.join(cwd, added, "migration.sql"), "SELECT 2;\n");
    const uncommitted = runGate();
    expect(uncommitted.stderr.toString()).toBe("");
    expect(uncommitted.exitCode).toBe(0);
    writeFileSync(
      path.join(cwd, added, "migration.sql"),
      "  -- requires: 2026080112000_missing\nSELECT 2;\n",
    );
    const uncommittedMalformed = runGate();
    expect(uncommittedMalformed.exitCode).not.toBe(0);
    expect(uncommittedMalformed.stderr.toString()).toContain(
      "Malformed migration dependency",
    );
    rmSync(path.join(cwd, added), { recursive: true });

    runGit("switch", "-c", "missing");
    mkdirSync(path.join(cwd, added), { recursive: true });
    writeFileSync(
      path.join(cwd, added, "migration.sql"),
      "-- requires: 20260801110000_missing\nSELECT 2;\n",
    );
    runGit("add", "apps/api/drizzle");
    runGit("commit", "-m", "Add missing dependency");
    const missing = runGate();
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr.toString()).toContain(
      "Migration dependency violation",
    );

    runGit("switch", "main");
    runGit("switch", "-c", "aliased");
    const editedSql = "SELECT 3;\n";
    writeFileSync(path.join(cwd, FILE), editedSql);
    const hash = (text: string) => createSha256().update(text).digest("hex");
    writeFileSync(
      inventoryPath,
      `${JSON.stringify([{ ...alias, priorHash: hash(originalSql), newHash: hash(editedSql) }])}\n`,
    );
    runGit("add", "apps");
    runGit("commit", "-m", "Alias edited migration");
    const aliased = runGate();
    expect(aliased.stderr.toString()).toBe("");
    expect(aliased.exitCode).toBe(0);

    // A later edit that is not committed: local verification judges the tree,
    // any other run the commit.
    const uncommittedSql = "SELECT 5;\n";
    writeFileSync(path.join(cwd, FILE), uncommittedSql);
    expect(runGate().exitCode).toBe(0);
    const uncommittedEdit = runGate("tree");
    expect(uncommittedEdit.exitCode).not.toBe(0);
    expect(uncommittedEdit.stderr.toString()).toContain(
      "Migration immutability violation",
    );
    writeFileSync(
      inventoryPath,
      `${JSON.stringify([{ ...alias, priorHash: hash(originalSql), newHash: hash(uncommittedSql) }])}\n`,
    );
    const uncommittedAlias = runGate("tree");
    expect(uncommittedAlias.stderr.toString()).toBe("");
    expect(uncommittedAlias.exitCode).toBe(0);

    const malformedAliasedSql =
      "  -- requires: 2026080111000_missing\nSELECT 4;\n";
    writeFileSync(path.join(cwd, FILE), malformedAliasedSql);
    writeFileSync(
      inventoryPath,
      `${JSON.stringify([{ ...alias, priorHash: hash(originalSql), newHash: hash(malformedAliasedSql) }])}\n`,
    );
    runGit("add", "apps");
    runGit("commit", "-m", "Add malformed header to aliased migration");
    const malformedAliased = runGate();
    expect(malformedAliased.exitCode).not.toBe(0);
    expect(malformedAliased.stderr.toString()).toContain(
      "Malformed migration dependency",
    );

    runGit("switch", "main");
    runGit("switch", "-c", "snapshot-format");
    const { up } = await import("drizzle-kit/cli");
    expect(
      (
        await up({
          dialect: "postgresql",
          out: path.join(cwd, "apps/api/drizzle"),
        })
      ).status,
    ).toBe("ok");
    const canonical = readFileSync(snapshotPath, "utf-8");
    const canonicalJson: unknown = JSON.parse(canonical);
    if (typeof canonicalJson !== "object" || canonicalJson === null) {
      throw new TypeError("Expected a canonical snapshot");
    }
    const noncanonical = JSON.stringify({
      ...canonicalJson,
      addedMetadata: true,
    });
    writeFileSync(snapshotPath, noncanonical);
    runGit("add", "apps/api/drizzle");
    runGit("commit", "-m", "Change snapshot metadata");
    // Dirty canonical bytes cannot authorize a noncanonical committed snapshot.
    writeFileSync(snapshotPath, canonical);
    const dirtyCanonical = runGate();
    expect(dirtyCanonical.exitCode).not.toBe(0);
    expect(dirtyCanonical.stderr.toString()).toContain(
      "edited-non-sql-in-base-folder",
    );
    runGit("add", "apps/api/drizzle");
    runGit("commit", "-m", "Use canonical snapshot format");
    // Conversely the committed canonical conversion is the pre-push artifact.
    writeFileSync(snapshotPath, noncanonical);
    const committedCanonical = runGate();
    expect(committedCanonical.stderr.toString()).toBe("");
    expect(committedCanonical.exitCode).toBe(0);
    // Local verification judges the tree, so the uncommitted edit fails it.
    const uncommittedSnapshot = runGate("tree");
    expect(uncommittedSnapshot.exitCode).not.toBe(0);
    expect(uncommittedSnapshot.stderr.toString()).toContain(
      "edited-non-sql-in-base-folder",
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};

// timeout: exercises the migration CLI in fresh processes.
test(
  "the migration CLI rejects bad new dependencies and accepts an aliased base edit",
  exerciseMigrationCli,
  1400 * HOSTED_SCAN_FACTOR,
);
