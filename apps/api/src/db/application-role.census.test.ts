import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const sourceRoot = path.resolve(import.meta.dir, "..");

/** Holds `transactionRole`, which records the switch it makes. */
const ROLE_SWITCH_OWNER = "lib/db/aggregate-lock.ts";

// Files that switch a connection no lock history follows, keyed by file.
const SWITCHES_OUTSIDE_LOCK_HISTORY: Readonly<Record<string, string>> = {
  "db/legal-graph-edge-backfill.ts":
    "The migration entrypoint runs statements on a raw connection and takes no aggregate lock.",
};

const APPLICATION_ROLE = String.raw`\b(?:stella|APPLICATION_RLS_ROLE_NAME)\b`;
const APPLICATION_ROLE_SWITCH = new RegExp(
  String.raw`\bset_config\(\s*'role'\s*,[^,]*?${APPLICATION_ROLE}|\bSET\s+(?:LOCAL\s+|SESSION\s+)?ROLE\s+[^\s;]*?${APPLICATION_ROLE}`,
  "iu",
);

const switchesToApplicationRole = (sourceText: string) =>
  APPLICATION_ROLE_SWITCH.test(sourceText);

describe("application role census", () => {
  test.each([
    `SELECT set_config('role', 'stella', true)`,
    `SELECT set_config('role', '\${sql.raw(stella.name)}', true)`,
    `select\n  set_config('role', \${stella.name}, true)`,
    `SELECT set_config('role', \${APPLICATION_RLS_ROLE_NAME}, true)`,
    `SET LOCAL ROLE stella`,
    `set role \${sql.identifier(stella.name)}`,
  ])("%s is a switch", (sourceText) => {
    expect(switchesToApplicationRole(sourceText)).toBe(true);
  });

  test.each([
    `SELECT \${transactionRole(tx, stella.name)}`,
    `SELECT set_config('role', \${stellaIngestion.name}, true)`,
    `SET LOCAL ROLE stella_ingestion`,
    `SELECT set_config('role', \${owner.role}, true)`,
  ])("%s is not", (sourceText) => {
    expect(switchesToApplicationRole(sourceText)).toBe(false);
  });

  test("only transactionRole moves a transaction to the application role", () => {
    const files = [...new Bun.Glob("**/*.{ts,tsx}").scanSync(sourceRoot)]
      .filter(
        (file) =>
          !file.endsWith(".test.ts") &&
          !file.startsWith("tests/") &&
          !file.includes("/tests/"),
      )
      .filter((file) =>
        switchesToApplicationRole(
          readFileSync(path.join(sourceRoot, file), "utf-8"),
        ),
      )
      .toSorted();
    expect(files).toEqual(
      [
        ROLE_SWITCH_OWNER,
        ...Object.keys(SWITCHES_OUTSIDE_LOCK_HISTORY),
      ].toSorted(),
    );
  });
});
