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

type PolicyText = Pick<CatalogPolicy, "using" | "withCheck">;
type PolicyDifference = {
  schema: PolicyText | "missing";
  migrations: PolicyText | "missing";
};

const policyTexts = (policies: readonly CatalogPolicy[]) =>
  new Map<string, PolicyText>(
    policies.map(({ schema, table, policy, using, withCheck }) => [
      `${schema}.${table}: ${policy}`,
      { using, withCheck },
    ]),
  );

const textDifferences = (
  schemaPolicies: readonly CatalogPolicy[],
  migratedPolicies: readonly CatalogPolicy[],
): Record<string, PolicyDifference> => {
  const inSchema = policyTexts(schemaPolicies);
  const inMigrations = policyTexts(migratedPolicies);
  const names = new Set([...inSchema.keys(), ...inMigrations.keys()]);
  return Object.fromEntries(
    [...names].toSorted().flatMap((name) => {
      const schema = inSchema.get(name) ?? "missing";
      const migrations = inMigrations.get(name) ?? "missing";
      return Bun.deepEquals(schema, migrations)
        ? []
        : [[name, { schema, migrations }]];
    }),
  );
};

/**
 * The census is what a migrated Postgres prints, which
 * role-privilege-census.db.test.ts proves; this database is built from the
 * schema. Names, commands, roles and whether row security is on are compared
 * in role-policy-schema.test.ts.
 *
 * Not covered here, because the schema has no words for them: who owns a table
 * and whether row security is forced on its owner. The migrated FORCED state is
 * pinned by the census and by security/table-policy-settings.test.ts.
 */
test("every policy has the same USING and WITH CHECK in the schema and the migrations", async () => {
  const held = await readCatalogPolicies(client);

  expect(held).toHaveLength(policyCensus.length);
  expect(textDifferences(held, policyCensus)).toEqual({});
});

test("a changed USING and a missing policy are reported by table and name", () => {
  const changed =
    policyCensus.find(({ using }) => using !== null) ??
    panic("No policy in the census has a USING text");
  const missing =
    policyCensus.findLast((row) => row !== changed) ??
    panic("The policy census has a single row");
  const using = `NOT (${changed.using})`;
  const migrated = policyCensus
    .filter((row) => row !== missing)
    .map((row) => (row === changed ? { ...row, using } : row));

  const nameOf = ({ schema, table, policy }: CatalogPolicy) =>
    `${schema}.${table}: ${policy}`;
  const { withCheck } = changed;
  expect(textDifferences(policyCensus, migrated)).toEqual({
    [nameOf(changed)]: {
      schema: { using: changed.using, withCheck },
      migrations: { using, withCheck },
    },
    [nameOf(missing)]: {
      schema: { using: missing.using, withCheck: missing.withCheck },
      migrations: "missing",
    },
  });
});
