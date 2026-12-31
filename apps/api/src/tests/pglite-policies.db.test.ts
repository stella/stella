import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { declaredPolicies } from "@/api/tests/helpers/declared-policies";
import {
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
