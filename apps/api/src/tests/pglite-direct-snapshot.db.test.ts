import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createTestPglite } from "@/api/tests/pglite-test-db";

const API_ROOT = path.resolve(import.meta.dir, "../..");
const root = mkdtempSync(path.join(tmpdir(), "stella-direct-snapshot-db-"));
const prepared = path.join(root, "prepared.tar");

// timeout: without a usable snapshot this builds the whole schema.
beforeAll(
  async () => {
    const client = await createTestPglite();
    await Bun.write(prepared, await client.dumpDataDir("none"));
    await client.close();
  },
  { timeout: 120_000 },
);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// timeout: starts two processes that each boot a database.
test(
  "two first users share one build and both get a working database",
  async () => {
    const cacheDir = path.join(root, "cache");
    const buildLog = path.join(root, "builds.log");
    const openDatabase = async () => {
      const child = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "helpers/open-direct-snapshot.ts"),
          cacheDir,
          prepared,
          buildLog,
        ],
        { cwd: API_ROOT, stdout: "pipe", stderr: "pipe" },
      );
      const [exitCode, output, error] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exitCode, output: output.trim(), error };
    };
    const opened = await Promise.all([openDatabase(), openDatabase()]);
    for (const { exitCode, output, error } of opened) {
      expect({ exitCode, output, error }).toEqual({
        exitCode: 0,
        output: "case_law_decisions",
        error: "",
      });
    }
    expect(readFileSync(buildLog, "utf-8")).toBe("build\n");
    // No lock or half-written file outlives the two, and neither does a lease.
    const left = readdirSync(cacheDir);
    expect(left.filter((name) => /\.(?:lock|tmp-)/u.test(name))).toEqual([]);
    expect(
      readdirSync(path.join(cacheDir, `${"a".repeat(64)}.leases`)),
    ).toEqual([]);
  },
  { timeout: 120_000 },
);
