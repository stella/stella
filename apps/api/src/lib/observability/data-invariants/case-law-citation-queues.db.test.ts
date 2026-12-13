import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { caseLawCitationKeyReopens } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { asIngestionRole } from "@/api/lib/db/ingestion-role";
import { caseLawCitationQueuesInvariant } from "@/api/lib/observability/data-invariants/case-law-citation-queues";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
beforeAll(async () => {
  client = await createTestPglite();
});
afterAll(async () => {
  await client.close();
});

test("oldest key and failing successor are visible independently until recovery", async () => {
  const db = drizzle({ client });
  const invariant = caseLawCitationQueuesInvariant({
    db: async (read) =>
      await db.transaction(async (tx) =>
        asIngestionRole(tx, async () => read(testTransaction(tx))),
      ),
  });
  const check = async () =>
    await invariant.check({
      now: new Date("2026-01-01T12:00:00Z"),
      signal: new AbortController().signal,
    });
  expect(await check()).toEqual({ status: "held", checked: 0 });
  const key = { matchKey: "31cdo/7/20", jurisdiction: "CZE" };
  await db.insert(caseLawCitationKeyReopens).values([
    {
      ...key,
      phase: "revive",
      activatedAt: new Date("2026-01-01T11:00:00Z"),
      cursorCitationId: createSafeId<"caseLawCitation">(),
      createdAt: new Date("2026-01-01T10:59:00Z"),
    },
    {
      ...key,
      lastFailure: "statement-timeout",
      createdAt: new Date("2026-01-01T11:00:00Z"),
    },
  ]);
  expect(await check()).toMatchObject({
    status: "violated",
    findings: [
      { target: "key-reopens", reason: "queue-stalled", observed: 61 },
      { target: "key-reopens", reason: "key-failing", observed: 1 },
    ],
  });
  await db
    .delete(caseLawCitationKeyReopens)
    .where(eq(caseLawCitationKeyReopens.phase, "revive"));
  expect(await check()).toMatchObject({
    status: "violated",
    findings: [{ target: "key-reopens", reason: "key-failing" }],
  });
  await db
    .update(caseLawCitationKeyReopens)
    .set({ lastFailure: null })
    .where(eq(caseLawCitationKeyReopens.phase, "queued"));
  expect(await check()).toEqual({ status: "held", checked: 1 });
});
