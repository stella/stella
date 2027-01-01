import { describe, expect, test } from "bun:test";

import {
  declaredPolicies,
  declaredRowSecurity,
  unreadPolicies,
} from "@/api/tests/helpers/declared-policies";

import policyCensus from "./role-policy-census.json" with { type: "json" };
import roleCensus from "./role-privilege-census.json" with { type: "json" };

/**
 * The census is the migrated catalog (role-privilege-census.db.test.ts proves
 * it), while the test databases are built from the drizzle schema. A policy
 * held by only one side passes tests against a catalog production lacks, or
 * the reverse, so both sides must declare the same policy set.
 */

const policyKey = (policy: {
  schema: string;
  table: string;
  policy: string;
  command: string;
  roles: readonly string[];
  permissive: string;
}): string =>
  JSON.stringify([
    policy.schema,
    policy.table,
    policy.policy,
    policy.command,
    [...policy.roles].toSorted(),
    policy.permissive,
  ]);

const declaredPolicyKeys = (): Set<string> =>
  new Set(declaredPolicies().map(policyKey));

const migratedPolicyKeys = (): Set<string> =>
  new Set(policyCensus.map(policyKey));

const policyDrift = (
  declared: ReadonlySet<string>,
  migrated: ReadonlySet<string>,
) => ({
  schemaOnly: [...declared].filter((key) => !migrated.has(key)),
  migrationOnly: [...migrated].filter((key) => !declared.has(key)),
});

const ROW_SECURITY_LINE =
  /^table:(?<table>.+):RLS_ENABLED:(?<enabled>true|false)$/u;

/** A table no role can reach has no line in the census, so it is not listed. */
const migratedRowSecurity = (): Map<string, boolean> =>
  new Map(
    roleCensus.roles
      .flatMap(({ privileges }) => privileges)
      .flatMap((privilege): [string, boolean][] => {
        const { table, enabled } =
          ROW_SECURITY_LINE.exec(privilege)?.groups ?? {};
        return table === undefined ? [] : [[table, enabled === "true"]];
      }),
  );

const rowSecurityDrift = (
  declared: ReadonlyMap<string, boolean>,
  migrated: ReadonlyMap<string, boolean>,
) =>
  [...migrated].flatMap(([table, enabled]) => {
    const inSchema = declared.get(table);
    return inSchema === undefined || inSchema === enabled
      ? []
      : [{ table, schema: inSchema, migrations: enabled }];
  });

describe("schema policies match the migrated policy census", () => {
  test("every policy is declared on both sides", () => {
    expect(policyDrift(declaredPolicyKeys(), migratedPolicyKeys())).toEqual({
      schemaOnly: [],
      migrationOnly: [],
    });
  });

  test("every exported policy sits on a table this test reads", () => {
    expect(unreadPolicies()).toEqual([]);
  });

  test("row security is on for the same tables on both sides", () => {
    expect(
      rowSecurityDrift(declaredRowSecurity(), migratedRowSecurity()),
    ).toEqual([]);
  });

  test("a table whose row security differs is reported by name", () => {
    const declared = declaredRowSecurity();
    const migrated = migratedRowSecurity();
    const [table] =
      [...migrated].find(([name, enabled]) => enabled && declared.has(name)) ??
      [];
    if (table === undefined) {
      throw new Error("The census lists no table with row security");
    }
    expect(rowSecurityDrift(declared, migrated.set(table, false))).toEqual([
      { table, schema: true, migrations: false },
    ]);
  });

  test("the comparison reads every policy row once", () => {
    // A key collision would hide a policy on both sides at once.
    expect(migratedPolicyKeys().size).toBe(policyCensus.length);
    expect(declaredPolicyKeys().size).toBe(policyCensus.length);
  });

  test("a restrictive policy cannot become permissive with the same name", () => {
    const policy = policyCensus.find(
      (row) => row.policy === "agent_skill_private_membership",
    );
    if (!policy) {
      throw new Error("Missing membership policy");
    }
    expect(policy.permissive).toBe("RESTRICTIVE");
    const widened = { ...policy, permissive: "PERMISSIVE" };
    expect(
      policyDrift(new Set([policyKey(policy)]), new Set([policyKey(widened)])),
    ).toEqual({
      schemaOnly: [policyKey(policy)],
      migrationOnly: [policyKey(widened)],
    });
  });

  test("a policy held by one side only is reported", () => {
    const [first, ...rest] = policyCensus;
    if (first === undefined) {
      throw new Error("The policy census is empty");
    }
    const widened = {
      ...first,
      roles: [...first.roles, "stella_public_law_reader"],
    };
    expect(
      policyDrift(
        declaredPolicyKeys(),
        new Set([...rest, widened].map(policyKey)),
      ),
    ).toEqual({
      schemaOnly: [policyKey(first)],
      migrationOnly: [policyKey(widened)],
    });
  });
});
