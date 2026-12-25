import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  acquireDirectSnapshot,
  openTestDatabase,
  PGLITE_FULL_BUILD,
} from "@/api/tests/pglite-direct-snapshot";

import { snapshotKey } from "../../scripts/test-db-snapshot-cache";

const roots: string[] = [];
const temporaryRoot = () => {
  const root = mkdtempSync(path.join(tmpdir(), "stella-direct-snapshot-"));
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const KEY = "a".repeat(64);

/** Opens a "database" that names where its schema came from. */
const open = async (
  configured: string | undefined,
  acquire: () => Promise<string | undefined>,
) =>
  await openTestDatabase({
    configured,
    cached: configured ? undefined : await acquire(),
    load: async (snapshotPath) =>
      await Promise.resolve(`loaded ${readFileSync(snapshotPath, "utf-8")}`),
    buildFull: async () => await Promise.resolve("full build"),
  });

const cached = (cacheDir: string, options?: { key?: () => string }) => {
  const counter = { builds: 0 };
  const acquire = async () =>
    await acquireDirectSnapshot({
      environment: { STELLA_PGLITE_SNAPSHOT_CACHE_DIR: cacheDir },
      key: options?.key ?? (() => KEY),
      build: async (snapshotPath) => {
        counter.builds += 1;
        await Bun.write(snapshotPath, `schema ${counter.builds}`);
      },
    });
  return { acquire, counter };
};

describe("opening a test database", () => {
  test("builds a missing snapshot once and reuses it", async () => {
    const { acquire, counter } = cached(temporaryRoot());
    expect(await open(undefined, acquire)).toBe("loaded schema 1");
    expect(await open("", acquire)).toBe("loaded schema 1");
    expect(counter.builds).toBe(1);
  });

  test("the opt-out builds in full even with a snapshot at hand", async () => {
    const snapshotPath = path.join(temporaryRoot(), "cached.tar");
    writeFileSync(snapshotPath, "cached");
    expect(
      await openTestDatabase({
        configured: PGLITE_FULL_BUILD,
        cached: snapshotPath,
        load: async () => await Promise.resolve("loaded"),
        buildFull: async () => await Promise.resolve("full build"),
      }),
    ).toBe("full build");
  });

  test("a runner's snapshot is used as given", async () => {
    const snapshotPath = path.join(temporaryRoot(), "runner.tar");
    writeFileSync(snapshotPath, "runner");
    const { acquire, counter } = cached(temporaryRoot());
    expect(await open(snapshotPath, acquire)).toBe("loaded runner");
    expect(counter.builds).toBe(0);
  });

  test("a snapshot corrupted on disk is rebuilt, not read", async () => {
    const cacheDir = temporaryRoot();
    const { acquire, counter } = cached(cacheDir);
    await open(undefined, acquire);
    writeFileSync(path.join(cacheDir, `${KEY}.tar`), "sche");
    expect(await open(undefined, acquire)).toBe("loaded schema 2");
    expect(counter.builds).toBe(2);
  });

  test("a snapshot that no longer loads falls back to the full build", async () => {
    const missing = path.join(temporaryRoot(), "missing.tar");
    expect(
      await open(undefined, async () => await Promise.resolve(missing)),
    ).toBe("full build");
  });

  test("a failed snapshot build falls back and leaves nothing behind", async () => {
    const cacheDir = temporaryRoot();
    const acquire = async () =>
      await acquireDirectSnapshot({
        environment: { STELLA_PGLITE_SNAPSHOT_CACHE_DIR: cacheDir },
        key: () => KEY,
        build: async (snapshotPath) => {
          await Bun.write(snapshotPath, "half");
          throw new Error("builder stopped");
        },
      });
    expect(await open(undefined, acquire)).toBe("full build");
    expect(readdirSync(cacheDir)).toEqual([]);
  });

  test("a cache directory that cannot be written falls back", async () => {
    // A file in the directory's place refuses every user, root included.
    const occupied = path.join(temporaryRoot(), "occupied");
    writeFileSync(occupied, "");
    const { acquire } = cached(path.join(occupied, "cache"));
    expect(await open(undefined, acquire)).toBe("full build");
  });

  test("a builder that outlasts the wait falls back", async () => {
    const cacheDir = temporaryRoot();
    const lockDir = path.join(cacheDir, `${KEY}.lock`);
    mkdirSync(lockDir);
    writeFileSync(
      path.join(lockDir, "owner"),
      JSON.stringify({ pid: process.pid, token: "other" }),
    );
    let builds = 0;
    const acquire = async () =>
      await acquireDirectSnapshot({
        environment: { STELLA_PGLITE_SNAPSHOT_CACHE_DIR: cacheDir },
        key: () => KEY,
        build: async (snapshotPath) => {
          builds += 1;
          await Bun.write(snapshotPath, "unexpected");
        },
        timeoutMs: 1, // timeout under test
      });
    expect(await open(undefined, acquire)).toBe("full build");
    expect(builds).toBe(0);
  });

  test("CI without a named cache directory builds in full", async () => {
    let builds = 0;
    const acquire = async () =>
      await acquireDirectSnapshot({
        environment: { CI: "true", XDG_CACHE_HOME: temporaryRoot() },
        key: () => KEY,
        build: async (snapshotPath) => {
          builds += 1;
          await Bun.write(snapshotPath, "unexpected");
        },
      });
    expect(await open(undefined, acquire)).toBe("full build");
    expect(builds).toBe(0);
  });

  test("a changed migration never reuses the earlier snapshot", async () => {
    const root = temporaryRoot();
    const entry = path.join(root, "entry.ts");
    writeFileSync(entry, "export const entry = 1;");
    writeFileSync(path.join(root, "bun.lock"), "lock");
    const migration = path.join(root, "apps/api/drizzle/next/migration.sql");
    mkdirSync(path.dirname(migration), { recursive: true });
    writeFileSync(migration, "SELECT 1;");
    const { acquire } = cached(path.join(root, "cache"), {
      key: () => snapshotKey(root, entry),
    });
    expect(await open(undefined, acquire)).toBe("loaded schema 1");
    writeFileSync(migration, "SELECT 2;");
    expect(await open(undefined, acquire)).toBe("loaded schema 2");
  });
});
