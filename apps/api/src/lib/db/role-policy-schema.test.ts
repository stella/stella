import { describe, expect, test } from "bun:test";
import { is } from "drizzle-orm";
import { getTableConfig, PgPolicy, PgRole, PgTable } from "drizzle-orm/pg-core";
import type { PgPolicyToOption } from "drizzle-orm/pg-core";

import * as agentAuthSchema from "@/api/db/agent-auth-schema";
import * as authSchema from "@/api/db/auth-schema";
import * as rlsSchema from "@/api/db/rls";
import * as schema from "@/api/db/schema";

import policyCensus from "./role-policy-census.json" with { type: "json" };

/**
 * The census is the migrated catalog (role-privilege-census.db.test.ts proves
 * it), while the test databases are built from the drizzle schema. A policy
 * held by only one side passes tests against a catalog production lacks, or
 * the reverse, so both sides must declare the same policy set.
 */

const roleNames = (to: PgPolicyToOption | undefined): string[] => {
  if (to === undefined) {
    return ["public"];
  }
  if (Array.isArray(to)) {
    return to.flatMap(roleNames);
  }
  if (is(to, PgRole)) {
    return [to.name];
  }
  return [to];
};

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

const SCHEMA_MODULES = [schema, authSchema, agentAuthSchema, rlsSchema];

const declaredTables = (): Map<string, PgTable> => {
  const tables = new Map<string, PgTable>();
  for (const module of SCHEMA_MODULES) {
    for (const value of Object.values(module)) {
      if (is(value, PgTable)) {
        const config = getTableConfig(value);
        tables.set(`${config.schema ?? "public"}.${config.name}`, value);
      }
    }
  }
  return tables;
};

/** Exported policies no table declares, such as one attached with `.link`. */
const unreadPolicies = (): string[] => {
  const read = new Set<PgPolicy>(
    [...declaredTables().values()].flatMap(
      (table) => getTableConfig(table).policies,
    ),
  );
  return SCHEMA_MODULES.flatMap((module) =>
    Object.values(module).flatMap((value): string[] =>
      is(value, PgPolicy) && !read.has(value) ? [value.name] : [],
    ),
  );
};

const declaredPolicyKeys = (): Set<string> => {
  const keys = new Set<string>();
  for (const table of declaredTables().values()) {
    const config = getTableConfig(table);
    for (const policy of config.policies) {
      keys.add(
        policyKey({
          schema: config.schema ?? "public",
          table: config.name,
          policy: policy.name,
          command: (policy.for ?? "all").toUpperCase(),
          roles: roleNames(policy.to),
          permissive: (policy.as ?? "permissive").toUpperCase(),
        }),
      );
    }
  }
  return keys;
};

const migratedPolicyKeys = (): Set<string> =>
  new Set(policyCensus.map(policyKey));

const policyDrift = (
  declared: ReadonlySet<string>,
  migrated: ReadonlySet<string>,
) => ({
  schemaOnly: [...declared].filter((key) => !migrated.has(key)),
  migrationOnly: [...migrated].filter((key) => !declared.has(key)),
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

  test("the comparison reads every policy row once", () => {
    // A key collision would hide a policy on both sides at once.
    expect(migratedPolicyKeys().size).toBe(policyCensus.length);
    expect(declaredPolicyKeys().size).toBe(policyCensus.length);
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
