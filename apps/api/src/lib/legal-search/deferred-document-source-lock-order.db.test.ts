import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import { rejectionOf } from "@stll/property-testing/rejection";

import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { lockCaseLawDecisionRows } from "@/api/lib/db/aggregate-lock";
import { withDeferredDocumentSourceOwnership } from "@/api/lib/legal-search/deferred-document-source-ownership";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/*
 * A graph writer holding the gate takes a share lock on the source through
 * the projection sync, so a fenced transaction must take the gate before it
 * holds the source. The fence's graph runner does; a graph transaction
 * opened on its plain runner would hold the source first, and the lock order
 * refuses it before it waits.
 */

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  await client.close();
});

const fencedDecision = async () => {
  const source =
    (
      await db
        .insert(caseLawSources)
        .values({
          adapterKey: `ownership-order-${Bun.randomUUIDv7()}`,
          name: "Document ownership order",
          enabled: false,
        })
        .returning({ id: caseLawSources.id })
    ).at(0) ?? panic("source fixture missing");
  const decision =
    (
      await db
        .insert(caseLawDecisions)
        .values({
          sourceId: source.id,
          caseNumber: "1/2026",
          court: "Court",
          country: "SVK",
          language: "sk",
          fulltext: null,
          documentUrl:
            "https://obcan.justice.sk/content/public/item/document.pdf",
        })
        .returning({ id: caseLawDecisions.id })
    ).at(0) ?? panic("decision fixture missing");
  return decision.id;
};

const withFence = async <T>(
  operation: Parameters<
    typeof withDeferredDocumentSourceOwnership<T>
  >[0]["operation"],
  decisionId?: SafeId<"caseLawDecision">,
) =>
  await withDeferredDocumentSourceOwnership({
    decisionId: decisionId ?? (await fencedDecision()),
    scopedDb: transactionScopedDb(db),
    timeoutMs: 60_000,
    operation,
  });

test("a fenced graph transaction takes the gate before the source", async () => {
  const outcome = await withFence(
    async (fence) =>
      await fence.graphDb(async (tx) => {
        const rows = await tx
          .select({ id: caseLawSources.id })
          .from(caseLawSources);
        return rows.length;
      }),
  );
  expect(outcome).toMatchObject({ status: "completed" });
});

test("a graph transaction opened on the fence's plain runner is refused before it waits", async () => {
  const outcome = await withFence(
    async (fence) =>
      await rejectionOf(
        runCitationGraphTransaction(fence.scopedDb, async () => null),
      ),
  );
  expect(outcome).toMatchObject({
    status: "completed",
    value: {
      message: "Take the citationGraph lock before the sourceOwnership lock",
    },
  });
});

test("the fence's source check after decision rows is no wait", async () => {
  const decisionId = await fencedDecision();
  const outcome = await withFence(
    async (fence) =>
      await fence.graphDb(async (tx) => {
        await lockCaseLawDecisionRows({ tx, decisionIds: [decisionId] });
        return "checked";
      }),
    decisionId,
  );
  expect(outcome).toEqual({ status: "completed", value: "checked" });
});
