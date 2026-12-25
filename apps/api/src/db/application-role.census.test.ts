import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { stella } from "./rls";

const sourceRoot = path.resolve(import.meta.dir, "..");

// `transactionRole` records the switch it makes; it alone may name the
// application role, or take a role whose name only the run knows.
const RECORDED_SWITCHES = [
  `lib/db/aggregate-lock.ts: '\${sql.raw(stella.name)}'`,
  `lib/db/aggregate-lock.ts: \${role}`,
];

/** Switches no lock history follows, each with the reason it needs none. */
const UNRECORDED_SWITCHES = [
  {
    at: `db/legal-graph-edge-backfill.ts: \${APPLICATION_RLS_ROLE_NAME}`,
    reason:
      "The migration entrypoint runs statements on a raw connection and takes no aggregate lock.",
  },
  {
    at: `db/shared-pool-timeouts.ts: \${role}`,
    reason:
      "Opens a read-only transaction, in which PostgreSQL refuses every row lock.",
  },
  {
    at: `lib/lists/sanctions/monitoring-fanout.ts: \${owner.role}`,
    reason:
      "Returns from the ingestion role to the role the transaction opened with.",
  },
];

// A value is an interpolation, a statement parameter, a variable joined to the
// statement, a quoted name or a bare one.
const ROLE_SWITCHES = [
  /\bset_config\s*\(\s*'(?:role|session_authorization)'\s*,\s*([^,]+?)\s*,/giu,
  /\bSET\s+(?:(?:LOCAL|SESSION)\s+)?(?:"?ROLE"?|SESSION\s+AUTHORIZATION|"?session_authorization"?)(?:\s*=\s*|\s+TO\s+|\s+)'?(\$\{[^`]*?\}|\$\d+|["'`]\s*\+\s*[\w.]+|"[^"]+"|'[^']+'|\w+)/giu,
];

/** An expression that can only be the name of another role. */
const OTHER_ROLE_NAME =
  /^'?\$\{\s*(?:sql\.(?:raw|identifier)\(\s*)?stella[A-Z]\w*\.name\s*\)?\s*\}'?$/u;

const LITERAL_ROLE = /^(?:'\w[\w-]*'|"\w[\w-]*"|\w[\w-]*)$/u;

/** A role that is spelled out and is not the application's. */
const namesAnotherRole = (role: string) =>
  LITERAL_ROLE.test(role)
    ? role.replaceAll(/["']/gu, "").toLowerCase() !== stella.name
    : OTHER_ROLE_NAME.test(role);

/** The roles a source switches to that are, or may be, the application's. */
const applicationRoleSwitches = (sourceText: string): string[] =>
  ROLE_SWITCHES.flatMap((pattern) =>
    [...sourceText.matchAll(pattern)].flatMap(([, role]) =>
      role === undefined || namesAnotherRole(role) ? [] : [role],
    ),
  );

describe("application role census", () => {
  test.each([
    `SELECT set_config('role', 'stella', true)`,
    `SELECT set_config('role', '\${sql.raw(stella.name)}', true)`,
    `select\n  set_config('role', \${stella.name}, true)`,
    `SELECT set_config('role', \${APPLICATION_RLS_ROLE_NAME}, true)`,
    `SELECT set_config('role', \${role}, true)`,
    `SELECT set_config('role', \${owner.role}, true)`,
    `SET LOCAL ROLE stella`,
    `SET LOCAL ROLE = stella`,
    `SET LOCAL ROLE TO 'stella'`,
    `SET SESSION ROLE "stella"`,
    `set role \${sql.identifier(stella.name)}`,
    `SET LOCAL ROLE \${sql.identifier(role)}`,
    `SELECT set_config('role', $1, true)`,
    `SELECT set_config ('role', $1, true)`,
    `SELECT set_config('role', \${reads ? stellaIngestion.name : stella.name}, true)`,
    `SELECT set_config('session_authorization', 'stella', true)`,
    `SET LOCAL ROLE $1`,
    `SET LOCAL ROLE '\${role}'`,
    `SET LOCAL "role" = 'stella'`,
    `SET LOCAL ROLE \${reads ? stellaIngestion.name : stella.name}`,
    `sql.raw("SET LOCAL ROLE " + role)`,
    `SET SESSION AUTHORIZATION stella`,
    `SET LOCAL SESSION AUTHORIZATION 'stella'`,
    `SET SESSION SESSION AUTHORIZATION \${role}`,
  ])("%s is a switch", (sourceText) => {
    expect(applicationRoleSwitches(sourceText)).toHaveLength(1);
  });

  test.each([
    `SELECT \${transactionRole(tx, stella.name)}`,
    `SELECT set_config('role', \${stellaIngestion.name}, true)`,
    `SELECT set_config('role', 'stella_ingestion', true)`,
    `SET LOCAL ROLE stella_ingestion`,
    `SET LOCAL ROLE = stella_ingestion`,
    `SET LOCAL ROLE \${sql.identifier(stellaIngestion.name)}`,
    `SELECT set_config('role', '\${sql.raw(stellaIngestion.name)}', true)`,
    `SET SESSION AUTHORIZATION stella_ingestion`,
    `RESET SESSION AUTHORIZATION; RESET ROLE`,
  ])("%s is not", (sourceText) => {
    expect(applicationRoleSwitches(sourceText)).toEqual([]);
  });

  test("only transactionRole moves a transaction to the application role", () => {
    const switches = [...new Bun.Glob("**/*.{ts,tsx}").scanSync(sourceRoot)]
      .filter(
        (file) =>
          !file.endsWith(".test.ts") &&
          !file.startsWith("tests/") &&
          !file.includes("/tests/"),
      )
      .flatMap((file) =>
        applicationRoleSwitches(
          readFileSync(path.join(sourceRoot, file), "utf-8"),
        ).map((role) => `${file}: ${role}`),
      );
    expect([...new Set(switches)].toSorted()).toEqual(
      [
        ...RECORDED_SWITCHES,
        ...UNRECORDED_SWITCHES.map(({ at }) => at),
      ].toSorted(),
    );
  });
});
