import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import policyCensus from "@/api/lib/db/role-policy-census.json" with { type: "json" };
import { declaredPolicies } from "@/api/tests/helpers/declared-policies";
import {
  type CatalogPolicy,
  policiesMissingFrom,
  readCatalogPolicies,
  replacePolicies,
} from "@/api/tests/pglite-policies";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: PGlite;

beforeAll(async () => {
  client = await createTestPglite();
});

afterAll(async () => {
  await client.close();
});

const dialect = new PgDialect();
const render = (clause: SQL | undefined): string | null => {
  if (clause === undefined) {
    return null;
  }
  const query = dialect.sqlToQuery(clause);
  return query.params.length === 0
    ? query.sql
    : panic("A schema policy carries bound parameters");
};

test("the test database holds exactly the policies the schema declares", async () => {
  const held = await readCatalogPolicies(client);
  const declared = declaredPolicies().map((policy) => ({
    ...policy,
    using: render(policy.using),
    withCheck: render(policy.withCheck),
  }));
  // Postgres prints both sides, so only a difference in meaning is one here.
  const printed = await client.transaction(async (tx) => {
    await replacePolicies(tx, { from: held, to: declared });
    const policies = await readCatalogPolicies(tx);
    await tx.rollback();
    return policies;
  });

  expect(printed).toHaveLength(declared.length);
  expect({
    heldOnly: policiesMissingFrom(held, printed),
    declaredOnly: policiesMissingFrom(printed, held),
  }).toEqual({ heldOnly: [], declaredOnly: [] });
});

const POLICY_PROPERTIES = [
  "command",
  "roles",
  "permissive",
  "using",
  "withCheck",
] as const satisfies readonly (keyof CatalogPolicy)[];

const CHANGE = {
  schemaDiffers:
    "in src/db/schema, give the policy what the migrations hold; for a new rule, write its migration first",
  schemaLacks: "declare the policy in src/db/schema, as the migrations hold it",
  migrationsLack:
    "generate the migration that creates the policy, or remove it from src/db/schema",
} as const;

type PolicyDifference = {
  change: (typeof CHANGE)[keyof typeof CHANGE];
  differs?: Partial<Record<string, { schema: unknown; migrations: unknown }>>;
};

const policyName = ({ schema, table, policy }: CatalogPolicy) =>
  `${schema}.${table}: ${policy}`;

const byName = (policies: readonly CatalogPolicy[]) =>
  new Map(policies.map((policy) => [policyName(policy), policy]));

const policyDifference = (
  schema: CatalogPolicy | undefined,
  migrations: CatalogPolicy | undefined,
): PolicyDifference | undefined => {
  if (schema === undefined) {
    return { change: CHANGE.schemaLacks };
  }
  if (migrations === undefined) {
    return { change: CHANGE.migrationsLack };
  }
  const differing = POLICY_PROPERTIES.filter(
    (property) => !Bun.deepEquals(schema[property], migrations[property]),
  );
  return differing.length === 0
    ? undefined
    : {
        change: CHANGE.schemaDiffers,
        differs: Object.fromEntries(
          differing.map((property) => [
            property,
            { schema: schema[property], migrations: migrations[property] },
          ]),
        ),
      };
};

const policyDifferences = (
  schemaPolicies: readonly CatalogPolicy[],
  migratedPolicies: readonly CatalogPolicy[],
): Record<string, PolicyDifference> => {
  const inSchema = byName(schemaPolicies);
  const inMigrations = byName(migratedPolicies);
  const names = new Set([...inSchema.keys(), ...inMigrations.keys()]);
  return Object.fromEntries(
    [...names].toSorted().flatMap((name) => {
      const difference = policyDifference(
        inSchema.get(name),
        inMigrations.get(name),
      );
      return difference === undefined ? [] : [[name, difference]];
    }),
  );
};

/**
 * The census is what a migrated Postgres prints, which
 * role-privilege-census.db.test.ts proves; this database is built from the
 * schema. Whether row security is on is compared in
 * role-policy-schema.test.ts.
 *
 * Not covered here, because the schema has no words for them: who owns a table
 * and whether row security is forced on its owner. The migrated FORCED state is
 * pinned by the census and by security/table-policy-settings.test.ts.
 */
test("every policy is the same in the schema and the migrations", async () => {
  const held = await readCatalogPolicies(client);

  // Two policies under one name would hide one of them.
  expect(byName(held).size).toBe(held.length);
  expect(byName(policyCensus).size).toBe(policyCensus.length);
  expect(policyDifferences(held, policyCensus)).toEqual({});
});

const samplePolicy = (): CatalogPolicy =>
  policyCensus.find(
    ({ using, withCheck, permissive }) =>
      using !== null && withCheck !== null && permissive === "RESTRICTIVE",
  ) ?? panic("No restrictive policy in the census has both expressions");

test.each([
  { property: "command", value: "SELECT" },
  { property: "roles", value: ["public"] },
  { property: "permissive", value: "PERMISSIVE" },
  { property: "using", value: "true" },
  { property: "withCheck", value: null },
] as const)(
  "a policy with another $property is reported by table and name",
  ({ property, value }) => {
    const sample = samplePolicy();
    expect(sample[property]).not.toEqual(value);
    const migrated = policyCensus.map((row) =>
      row === sample ? { ...row, [property]: value } : row,
    );

    expect(policyDifferences(policyCensus, migrated)).toEqual({
      [policyName(sample)]: {
        change: CHANGE.schemaDiffers,
        differs: {
          [property]: { schema: sample[property], migrations: value },
        },
      },
    });
  },
);

test("a policy missing on either side is reported by table and name", () => {
  const sample = samplePolicy();
  const without = policyCensus.filter((row) => row !== sample);

  expect(policyDifferences(policyCensus, without)).toEqual({
    [policyName(sample)]: { change: CHANGE.migrationsLack },
  });
  expect(policyDifferences(without, policyCensus)).toEqual({
    [policyName(sample)]: { change: CHANGE.schemaLacks },
  });
});
