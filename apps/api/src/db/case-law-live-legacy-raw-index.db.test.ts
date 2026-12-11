import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { createTestPglite } from "@/api/tests/pglite-test-db";

import liveLegacyRawIndexEntry from "./online-migration-entries/indexes-case-law-decisions-live-legacy-raw-unpacked-idx";

let client: Awaited<ReturnType<typeof createTestPglite>>;

beforeAll(async () => {
  client = await createTestPglite();
});

afterAll(async () => {
  await client.close();
});

const definitionOf = async (name: string): Promise<string> =>
  (
    await client.query<{ definition: string }>(
      "SELECT pg_get_indexdef($1::regclass) AS definition",
      [name],
    )
  ).rows.at(0)?.definition ?? panic(`No index named ${name}`);

test("the online declaration builds the index the schema declares", async () => {
  const declared =
    liveLegacyRawIndexEntry.values.at(0) ??
    panic("The online entry declares no index");
  // The schema's index is the one the runner will hold to this definition.
  expect(await definitionOf(declared.name)).toBe(
    `CREATE INDEX ${declared.name} ${declared.definitionBody}`,
  );

  // The entry's own statement, built beside it, lands on the same definition.
  const copyName = `${declared.name}_online`;
  await client.query(
    declared.createSql
      .replace("CREATE INDEX CONCURRENTLY", "CREATE INDEX")
      .replace(`"${declared.name}"`, () => `"${copyName}"`),
  );
  expect(await definitionOf(copyName)).toBe(
    `CREATE INDEX ${copyName} ${declared.definitionBody}`,
  );
});
