import { beforeAll, describe, expect, test } from "bun:test";
/**
 * A metadata-first source refreshes a decision long before it has the
 * document, and keeps refreshing it afterwards: the list endpoint's
 * fields move, the source hash changes, and the adapter returns the same
 * empty AST it returned at first sight. What must not happen is that
 * this puts the decision back to where it started — the stored document,
 * its object-storage pointers and its content hash have to survive a
 * refresh that carries nothing.
 *
 * The pointers are asserted under the default storage mode, where a
 * refresh that does not preserve would actively null them; the mirrored
 * objects are not written at all here, because the plan the preserving
 * refresh produces is not the one the mirror runs under.
 *
 * The other half is what a refresh with no document means. From a source
 * that defers its documents it means nothing, and the row stays public. From
 * one that fetches them inline it means the decision has none, and the row is
 * stored unpublished under the listing-only marker, by the same write that
 * proves it holds no document.
 *
 * Runs in the nightly Postgres job; skipped elsewhere.
 */
import { eq, inArray } from "drizzle-orm";

import {
  ADAPTER_KEYS,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/case-law-consts";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import {
  DOCUMENT_DELIVERY,
  EMPTY_AST,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import type { DocumentAst } from "@stll/legal-ast/document-ast";

import type { ScopedDb } from "@/api/db/safe-db";
import { caseLawDecisions, caseLawSources } from "@/api/db/schema";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import {
  CASE_LAW_CORPUS_DEPENDENCIES,
  type CaseLawCorpusDependencies,
} from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import type { SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { zstdCompress } from "@/api/lib/compression";
import { partialObservationFromMetadata } from "@/api/lib/legal-search/ingestion-normalization";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import { TEST_PUBLISHER_READ } from "@/api/tests/helpers/publisher-read-evidence";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const storedAst: DocumentAst = {
  version: 1,
  source: {
    system: "obcan.justice.sk",
    documentId: "refresh",
    webUrl: "https://example.test/web",
    printUrl: "",
  },
  metadata: {
    caseNumber: "1T/7/2026",
    ecli: null,
    court: "Okresný súd Bratislava I",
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

const STORED_TEXT = "Rozsudok\n\nOdôvodnenie:\n\nText.";
const STORED_KEYS = {
  textKey: "legal-corpus/stored/text.zst",
  sectionsKey: "legal-corpus/stored/sections.json.zst",
  astKey: "legal-corpus/stored/ast.json.zst",
} as const;
const STORED_CONTENT_HASH = "stored-content-hash";

// A refresh that replaces the document reads the one it replaces, to record
// where its anchors went; the stored AST object is served from here.
const storedAstCorpus = {
  ...CASE_LAW_CORPUS_DEPENDENCIES,
  readBytes: {
    readObject: async ({ key }) => {
      if (key !== STORED_KEYS.astKey) {
        throw new TypeError(`Unexpected stored object read: ${key}`);
      }
      return await Promise.resolve(zstdCompress(JSON.stringify(storedAst)));
    },
  },
} satisfies CaseLawCorpusDependencies;

if (!databaseUrl || !runPostgresTests) {
  describe.skip("ingestion refresh — stored document", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  const { db, cleanUp } = openGatedTestDatabase(databaseUrl);
  const scopedDb: ScopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(tx));

  describe("ingestion refresh — stored document", () => {
    let sourceId: SafeId<"caseLawSource">;
    const created: SafeId<"caseLawDecision">[] = [];
    const suffix = Bun.randomUUIDv7().slice(0, 8);

    /** The row a hydration or a corpus backfill leaves behind. */
    /**
     * The publisher's own id: a refresh is found by it. Without one, changed
     * metadata reads as a sibling decision on the same docket.
     */
    const publisherIdOf = (caseNumber: string) => `sk-${caseNumber}`;

    const insertHydratedDecision = async (caseNumber: string) => {
      const [row] = await db
        .insert(caseLawDecisions)
        .values({
          sourceId,
          caseNumber,
          sourceDocumentId: publisherIdOf(caseNumber),
          court: "Okresný súd Bratislava I",
          country: "SVK",
          language: "sk",
          fulltext: STORED_TEXT,
          documentAst: storedAst,
          sections: [
            { index: 0, type: "header", title: null, text: "Rozsudok" },
          ],
          parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.SK_COURTS],
          documentUrl: "https://example.test/refresh.pdf",
          metadata: { judge: "Old Judge" },
          sourceHash: "hash-before",
          textS3Key: STORED_KEYS.textKey,
          normalizedS3Key: STORED_KEYS.sectionsKey,
          astS3Key: STORED_KEYS.astKey,
          contentHash: STORED_CONTENT_HASH,
        })
        .returning({ id: caseLawDecisions.id });
      if (!row) {
        throw new Error("expected decision row");
      }
      created.push(row.id);
      return row.id;
    };

    /** A decision the queue has not reached: metadata, and no document. */
    const insertEmptyDecision = async (caseNumber: string) => {
      const [row] = await db
        .insert(caseLawDecisions)
        .values({
          sourceId,
          caseNumber,
          sourceDocumentId: publisherIdOf(caseNumber),
          court: "Okresný súd Bratislava I",
          country: "SVK",
          language: "sk",
          documentUrl: "https://example.test/refresh.pdf",
          metadata: { judge: "Old Judge" },
          sourceHash: "hash-before",
        })
        .returning({ id: caseLawDecisions.id });
      if (!row) {
        throw new Error("expected decision row");
      }
      created.push(row.id);
      return row.id;
    };

    /** What the adapter returns for a decision it has no document for. */
    const metadataOnlyResult = (caseNumber: string): IngestionResult =>
      plainTextIngestionResult({
        caseNumber,
        sourceDocumentId: publisherIdOf(caseNumber),
        court: "Okresný súd Bratislava I",
        country: "SVK",
        language: "sk",
        decisionType: "rozsudok",
        documentUrl: "https://example.test/refresh.pdf",
        metadata: { judge: "New Judge" },
        textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
        rawHash: "hash-after",
        parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.SK_COURTS],
        documentAst: EMPTY_AST,
        documentDelivery: DOCUMENT_DELIVERY.DEFERRED,
      });

    /** The same, from a source that fetches the document with the decision. */
    const inlineResultWithoutDocument = (caseNumber: string): IngestionResult =>
      plainTextIngestionResult({
        ...metadataOnlyResult(caseNumber),
        documentDelivery: DOCUMENT_DELIVERY.INLINE,
      });

    const isUnpublished = async (id: SafeId<"caseLawDecision">) =>
      partialObservationFromMetadata((await readDecision(id))?.metadata)
        .detail === "listing-only";

    const readDecision = async (id: SafeId<"caseLawDecision">) =>
      await db.query.caseLawDecisions.findFirst({
        where: { id: { eq: id } },
        columns: {
          fulltext: true,
          documentAst: true,
          sections: true,
          metadata: true,
          sourceHash: true,
          decisionType: true,
          textS3Key: true,
          normalizedS3Key: true,
          astS3Key: true,
          contentHash: true,
        },
      });

    beforeAll(async () => {
      const existing = await db.query.caseLawSources.findFirst({
        where: { adapterKey: { eq: ADAPTER_KEYS.SK_COURTS } },
        columns: { id: true },
      });
      if (existing) {
        sourceId = existing.id;
        return;
      }
      const [source] = await db
        .insert(caseLawSources)
        .values({
          adapterKey: ADAPTER_KEYS.SK_COURTS,
          name: "SK courts refresh test",
          enabled: false,
        })
        .returning({ id: caseLawSources.id });
      if (!source) {
        throw new Error("expected source row");
      }
      sourceId = source.id;
    });

    cleanUp(async () => {
      if (created.length > 0) {
        await db
          .delete(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, created));
      }
    });

    test("a metadata-only refresh leaves the stored document alone", async () => {
      const caseNumber = `refresh-${suffix}`;
      const id = await insertHydratedDecision(caseNumber);

      const outcome = (
        await processDecision({
          publisherRead: TEST_PUBLISHER_READ,
          input: metadataOnlyResult(caseNumber),
          observationOrder: 1n,
          sourceId,
          scopedDb,
          observedAt: new Date("2026-07-31T12:00:00.000Z"),
        })
      ).unwrap();

      expect(outcome.inserted).toBe(true);

      const row = await readDecision(id);
      // The document, exactly as it was stored.
      expect(row?.fulltext).toBe(STORED_TEXT);
      expect(
        row?.documentAst && "blocks" in row.documentAst
          ? row.documentAst.blocks.length
          : 0,
      ).toBe(1);
      expect(row?.sections).toHaveLength(1);
      // And the pointers to it. A refresh that does not preserve nulls
      // these, so their survival is the assertion.
      expect(row?.textS3Key).toBe(STORED_KEYS.textKey);
      expect(row?.normalizedS3Key).toBe(STORED_KEYS.sectionsKey);
      expect(row?.astS3Key).toBe(STORED_KEYS.astKey);
      expect(row?.contentHash).toBe(STORED_CONTENT_HASH);

      // The metadata this refresh actually carried did land.
      expect(row?.metadata).toMatchObject({ judge: "New Judge" });
      expect(row?.decisionType).toBe("rozsudok");
      expect(row?.sourceHash).toBe("hash-after");
    });

    test.each([DOCUMENT_DELIVERY.DEFERRED, DOCUMENT_DELIVERY.INLINE])(
      "a document landing mid-refresh is not overwritten by a %s refresh",
      async (documentDelivery) => {
        // The window the guard closes: the refresh reads a decision with
        // no document, a backfill commits one while it is deciding, and
        // the write that follows would put the empty payload over it. The
        // condition rides in the payload write's WHERE, so the row that
        // acquired a document simply falls out of scope.
        const caseNumber = `refresh-race-${documentDelivery}-${suffix}`;
        const id = await insertEmptyDecision(caseNumber);

        let transactions = 0;
        const racingDb: ScopedDb = async (callback) => {
          transactions += 1;
          // One schema lookup starts this standalone run; then come the identity
          // lookup, document check, and row write. Inject before the fourth
          // transaction so the document check has answered and the write is next.
          if (transactions === 4) {
            await db
              .update(caseLawDecisions)
              .set({
                fulltext: STORED_TEXT,
                documentAst: storedAst,
                sections: [
                  { index: 0, type: "header", title: null, text: "Rozsudok" },
                ],
              })
              .where(eq(caseLawDecisions.id, id));
          }
          return await scopedDb(callback);
        };

        (
          await processDecision({
            publisherRead: TEST_PUBLISHER_READ,
            input: plainTextIngestionResult({
              ...metadataOnlyResult(caseNumber),
              documentDelivery,
            }),
            observationOrder: 1n,
            sourceId,
            scopedDb: racingDb,
            observedAt: new Date("2026-07-31T12:00:00.000Z"),
          })
        ).unwrap();

        // If the sequence ever changes, the injection no longer lands in
        // the window and this test would pass without exercising it. The
        // fifth is the citation-arrival drain's read of an empty queue,
        // after the write.
        expect(transactions).toBe(5);

        const row = await readDecision(id);
        expect(row?.fulltext).toBe(STORED_TEXT);
        expect(
          row?.documentAst && "blocks" in row.documentAst
            ? row.documentAst.blocks.length
            : 0,
        ).toBe(1);
        // The metadata this refresh carried is unconditional and lands.
        expect(row?.metadata).toMatchObject({ judge: "New Judge" });
        expect(row?.sourceHash).toBe("hash-after");
        // The marker rides in the guarded write, so a row that acquired a
        // document is not hidden by the refresh that lost the race.
        expect(await isUnpublished(id)).toBe(false);
      },
    );

    test("a deferred refresh with no document leaves the row public", async () => {
      const caseNumber = `refresh-deferred-${suffix}`;
      const id = await insertEmptyDecision(caseNumber);

      (
        await processDecision({
          publisherRead: TEST_PUBLISHER_READ,
          input: metadataOnlyResult(caseNumber),
          observationOrder: 1n,
          sourceId,
          scopedDb,
          observedAt: new Date("2026-07-31T12:00:00.000Z"),
        })
      ).unwrap();

      expect(await isUnpublished(id)).toBe(false);
    });

    test("an inline decision with no document is stored unpublished until one arrives", async () => {
      const caseNumber = `refresh-inline-new-${suffix}`;
      (
        await processDecision({
          publisherRead: TEST_PUBLISHER_READ,
          input: inlineResultWithoutDocument(caseNumber),
          observationOrder: 1n,
          sourceId,
          scopedDb,
          observedAt: new Date("2026-07-31T12:00:00.000Z"),
        })
      ).unwrap();
      const stored = await db.query.caseLawDecisions.findFirst({
        where: { sourceId: { eq: sourceId }, caseNumber },
        columns: { id: true },
      });
      if (!stored) {
        throw new Error("expected decision row");
      }
      created.push(stored.id);
      expect(await isUnpublished(stored.id)).toBe(true);

      (
        await processDecision({
          publisherRead: TEST_PUBLISHER_READ,
          input: plainTextIngestionResult({
            ...inlineResultWithoutDocument(caseNumber),
            fulltext: STORED_TEXT,
            rawHash: "hash-with-document",
          }),
          observationOrder: 2n,
          sourceId,
          scopedDb,
          observedAt: new Date("2026-08-01T12:00:00.000Z"),
        })
      ).unwrap();
      expect(await isUnpublished(stored.id)).toBe(false);
      expect((await readDecision(stored.id))?.fulltext).toBe(STORED_TEXT);
    });

    test("an unchanged inline observation still marks a row stored before the marker", async () => {
      // Same source hash, so the refresh policy would skip it; the row would
      // then stay public with nothing to read for as long as the publisher
      // serves the same empty page.
      const caseNumber = `refresh-inline-unmarked-${suffix}`;
      const id = await insertEmptyDecision(caseNumber);

      const observe = async (observationOrder: bigint) =>
        (
          await processDecision({
            publisherRead: TEST_PUBLISHER_READ,
            input: plainTextIngestionResult({
              ...inlineResultWithoutDocument(caseNumber),
              rawHash: "hash-before",
            }),
            observationOrder,
            sourceId,
            scopedDb,
            observedAt: new Date("2026-07-31T12:00:00.000Z"),
          })
        ).unwrap();

      await observe(1n);
      expect(await isUnpublished(id)).toBe(true);

      // Marked, the same observation is a fixed point again.
      const before = await readDecision(id);
      await observe(2n);
      expect((await readDecision(id))?.metadata).toEqual(before?.metadata);
    });

    test("an inline refresh with no document does not hide a stored one", async () => {
      const caseNumber = `refresh-inline-hydrated-${suffix}`;
      const id = await insertHydratedDecision(caseNumber);

      (
        await processDecision({
          publisherRead: TEST_PUBLISHER_READ,
          input: inlineResultWithoutDocument(caseNumber),
          observationOrder: 1n,
          sourceId,
          scopedDb,
          observedAt: new Date("2026-07-31T12:00:00.000Z"),
        })
      ).unwrap();

      expect(await isUnpublished(id)).toBe(false);
      expect((await readDecision(id))?.fulltext).toBe(STORED_TEXT);
    });

    test("a refresh that carries a document still replaces the stored one", async () => {
      // The guard against preserving too much: a source that does send
      // the document must still be able to correct what is stored.
      const caseNumber = `refresh-doc-${suffix}`;
      const id = await insertHydratedDecision(caseNumber);

      (
        await processDecision({
          publisherRead: TEST_PUBLISHER_READ,
          input: plainTextIngestionResult({
            ...metadataOnlyResult(caseNumber),
            fulltext: "Rozsudok\n\nOdôvodnenie:\n\nRevidovaný text.",
          }),
          observationOrder: 1n,
          sourceId,
          scopedDb,
          corpus: storedAstCorpus,
          observedAt: new Date("2026-07-31T12:00:00.000Z"),
        })
      ).unwrap();

      const row = await readDecision(id);
      expect(row?.fulltext).toContain("Revidovaný");
      // This refresh supersedes what the corpus holds, so the row may
      // not keep pointing at objects that no longer match its columns.
      expect(row?.textS3Key).toBeNull();
      expect(row?.contentHash).toBeNull();
    });
  });
}
