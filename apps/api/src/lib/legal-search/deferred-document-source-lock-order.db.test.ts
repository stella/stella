import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawCorpusPackRefs,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { lockCaseLawDecisionRows } from "@/api/lib/db/aggregate-lock";
import { recordCorpusPackRefsTx } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import type { CorpusTransfer } from "@/api/lib/legal-search/corpus-pack-batch";
import { withDeferredDocumentSourceOwnership } from "@/api/lib/legal-search/deferred-document-source-ownership";
import type { DeferredDocumentSourceFence } from "@/api/lib/legal-search/deferred-document-source-ownership";
import {
  claimDocumentFetch,
  markDocumentUnavailable,
  storeBackfilledDocument,
} from "@/api/lib/legal-search/sk-document-backfill";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/*
 * A graph writer holding the gate takes a share lock on the source through
 * the projection sync, so a fenced transaction must take the gate before it
 * holds the source. The fence's graph runner does; a graph transaction
 * opened on its plain runner would hold the source first, and the lock order
 * refuses it before it waits. A corpus upload's reservations lock their
 * addresses, which rank before the source too, so they run unfenced.
 */

/** A one-heading document, as the SK parser produces it. */
const storedAst: DocumentAst = {
  version: 1,
  source: {
    system: "obcan.justice.sk",
    documentId: "ownership-order",
    webUrl: "https://example.test/web",
    printUrl: "",
  },
  metadata: {
    caseNumber: "1/2026",
    ecli: null,
    court: "Court",
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [
    {
      id: "b1",
      anchorId: "h-1",
      type: "heading",
      level: 1,
      plainText: "Rozsudok",
      inlines: [{ type: "text", text: "Rozsudok" }],
    },
  ],
};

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

// The fence's only transaction runners are its two checked ones; the
// unchecked runner its corpus batch needs stays inside the fence.
true satisfies {
  [
    K in keyof DeferredDocumentSourceFence
  ]: DeferredDocumentSourceFence[K] extends ScopedDb ? K : never;
}[keyof DeferredDocumentSourceFence] extends "scopedDb" | "graphDb"
  ? true
  : never;

test("the fence opens its corpus batch on its own runner, which no caller can replace", async () => {
  const outcome = await withFence(async (fence) => {
    const batch = fence.openCorpusPackBatch({
      // @ts-expect-error The fence opens its batch on its own runner; a caller hands it none.
      scopedDb: transactionScopedDb(db),
    });
    return typeof batch.enqueue;
  });
  expect(outcome).toEqual({ status: "completed", value: "function" });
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

test("a fenced canonical store reserves its corpus addresses and reaches stored", async () => {
  const id = await fencedDecision();
  const scopedDb = transactionScopedDb(db);
  const claim = await claimDocumentFetch(id, scopedDb);
  if (claim.status !== "claimed") {
    expect.unreachable(`expected a claim, got ${claim.status}`);
  }
  const transfer = {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: async () => await Promise.resolve(Result.ok(undefined)),
  } as const satisfies CorpusTransfer;

  const outcome = await storeBackfilledDocument({
    decision: claim.decision,
    document: {
      fulltext: "Rozsudok\n\nText.",
      documentAst: storedAst,
      sections: [{ index: 0, type: "header", title: null, text: "Rozsudok" }],
    },
    mode: "canonical",
    scopedDb,
    transfer,
  });

  expect(outcome.unwrap()).toBe("stored");
  expect(
    await db
      .select({
        status: caseLawDecisions.corpusMirrorStatus,
        fulltext: caseLawDecisions.fulltext,
        textS3Key: caseLawDecisions.textS3Key,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, id)),
  ).toEqual([
    {
      status: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
      fulltext: null,
      textS3Key: expect.stringContaining("pack:legal-corpus/packs/"),
    },
  ]);
});

test.each(["stored", "unavailable"] as const)(
  "a fenced %s document releases the previous empty payload's pack reference",
  async (outcome) => {
    const id = await fencedDecision();
    const scopedDb = transactionScopedDb(db);
    const location = formatCorpusLocation({
      type: "packed",
      packKey: "legal-corpus/packs/jurisdiction=SVK/empty.stlpack",
      offset: 0,
      length: 10,
      sha256: "a".repeat(64),
    });
    await scopedDb(async (tx) => {
      await tx
        .update(caseLawDecisions)
        .set({ textS3Key: location })
        .where(eq(caseLawDecisions.id, id));
      await recordCorpusPackRefsTx(tx, [id]);
    });
    const refs = async () =>
      await db
        .select({ location: caseLawCorpusPackRefs.location })
        .from(caseLawCorpusPackRefs)
        .where(eq(caseLawCorpusPackRefs.decisionId, id));
    expect(await refs()).toEqual([{ location }]);

    const claim = await claimDocumentFetch(id, scopedDb);
    if (claim.status !== "claimed") {
      expect.unreachable(`expected a claim, got ${claim.status}`);
    }
    if (outcome === "stored") {
      const result = await storeBackfilledDocument({
        decision: claim.decision,
        document: {
          fulltext: "Rozsudok",
          documentAst: storedAst,
          sections: [],
        },
        mode: "off",
        scopedDb,
      });
      expect(result.unwrap()).toBe("stored");
    } else {
      await markDocumentUnavailable({ decision: claim.decision, scopedDb });
    }

    expect(
      await db
        .select({ textS3Key: caseLawDecisions.textS3Key })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, id)),
    ).toEqual([{ textS3Key: null }]);
    expect(await refs()).toEqual([]);
  },
);
