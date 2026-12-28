import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { caseLawDecisions } from "@/api/db/schema";
import { actBeforeStatement } from "@/api/tests/helpers/act-before-statement";
import {
  readDecisions,
  resolveDocument,
  seedLegacyDecision,
} from "@/api/tests/helpers/legacy-docket-adoption";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
} from "@/api/tests/security/test-utils";

let database: TestDatabase;

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(
  async () => {
    database = await getTestDb();
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  await releaseTestDb();
});

/** The read of one whole decision row by its id. */
const readsRowById = (statement: string) =>
  /"case_law_decisions" as "d0" where "d0"\."id" = \$\d+ limit/u.test(
    statement,
  );

test("a document adopts the decision stored under its earlier address", async () => {
  const scopedDb = transactionScopedDb(database);
  const { decisionId, sourceId } = await seedLegacyDecision(scopedDb);

  const resolved = await scopedDb(
    async (tx) => await resolveDocument(tx, sourceId, "first"),
  );

  expect(resolved).toEqual({ decisionId, existing: decisionId });
  expect(await readDecisions(scopedDb, sourceId)).toEqual([
    { id: decisionId, sourceDocumentId: "first" },
  ]);
});

test("a decision another document takes after it was matched stays that document's", async () => {
  const scopedDb = transactionScopedDb(database);
  const { decisionId, sourceId } = await seedLegacyDecision(scopedDb);
  const raced = actBeforeStatement(database, {
    matches: readsRowById,
    act: async (connection) => {
      await connection
        .update(caseLawDecisions)
        .set({ sourceDocumentId: "first" })
        .where(eq(caseLawDecisions.id, decisionId));
    },
  });

  const resolved = await transactionScopedDb(raced.database)(
    async (tx) => await resolveDocument(tx, sourceId, "second"),
  );

  expect(raced.acted()).toBe(true);
  expect(resolved.existing).toBeUndefined();
  expect(resolved.decisionId).not.toBe(decisionId);
  expect(await readDecisions(scopedDb, sourceId)).toEqual([
    { id: decisionId, sourceDocumentId: "first" },
  ]);
});
