import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, type SQL, sql } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  documentCitations,
  entities,
  entityVersions,
  extractedContent,
  fields,
  organizationSettings,
  searchDocuments,
  searchProjectionRepairQueue,
} from "@/api/db/schema";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { encryptContent } from "@/api/lib/content-encryption";
import { executedRows } from "@/api/lib/db/executed-rows";
import { prepareDocumentCitations } from "@/api/lib/document-citations/project";
import { UNREAD_CITATIONS } from "@/api/lib/document-content-provenance";
import { OCR_PAGE_SEPARATOR } from "@/api/lib/document-processing-ocr-result";
import { LIMITS } from "@/api/lib/limits";
import {
  type CitationLookup,
  type IndexEntityDependencies,
  upsertSearchDocument,
} from "@/api/lib/search/index-entity";
import { persistNativeExtractionProjection } from "@/api/lib/search/process-extraction";
import type { SearchProjectionRepairFence } from "@/api/lib/search/projection-repair-fence";
import {
  drainSearchProjectionRepairQueue,
  flushSearchRepairs,
  indexEntityProjection,
  repairEntityProjection,
  SEARCH_PROJECTION_KIND,
  type SearchProjectionRepairDeps,
} from "@/api/lib/search/projection-repair-queue";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { withPublicLawReaderRole } from "@/api/tests/pglite-test-db";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import {
  getTestDb,
  releaseTestDb,
  type TestDatabase,
} from "@/api/tests/security/test-utils";

import { backfillDocumentCitations } from "../../../scripts/backfill-document-citations";

const ids = createTestIds();
let db: TestDatabase;
type ProjectionDatabase = NonNullable<IndexEntityDependencies["database"]>;

// The production driver returns rows directly. Keep the real transaction,
// relational queries and insert builder, adapting only PGlite's result shape.
const projectionDatabase = (): ProjectionDatabase =>
  asTestRaw<ProjectionDatabase>({
    query: db.query,
    select: db.select.bind(db),
    transaction: async (run: (tx: unknown) => Promise<unknown>) =>
      await db.transaction(
        async (tx) =>
          await run({
            execute: async (query: SQL) => (await tx.execute(query)).rows,
            insert: tx.insert.bind(tx),
            select: tx.select.bind(tx),
          }),
      ),
  });

// timeout: A cold PGlite boot applies the full migration chain before seeding the test tenants.
beforeAll(async () => {
  db = await getTestDb();
  await setupRlsTestData(db, ids);
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
});

// The tests share one document, and some end with its repair still queued.
beforeEach(async () => {
  await db
    .delete(searchProjectionRepairQueue)
    .where(eq(searchProjectionRepairQueue.sourceId, ids.entityA1));
});

const replaceText = async (text: string, instant: string) => {
  const { ciphertext, iv } = await encryptContent(ids.orgA, text);
  await db
    .update(extractedContent)
    .set({
      ciphertext,
      iv,
      charCount: text.length,
      extractedAt: sql`${instant}::timestamptz`,
    })
    .where(eq(extractedContent.entityId, ids.entityA1));
};

const index = async (options: IndexEntityDependencies = {}) =>
  await upsertSearchDocument(ids.entityA1, {
    database: projectionDatabase(),
    syncActivity: async () => undefined,
    notifyEntityIndexed: () => undefined,
    ...options,
  });

const readCitationsStatus = async () =>
  (
    await db
      .select({ status: extractedContent.citationsOutcome })
      .from(extractedContent)
      .where(eq(extractedContent.entityId, ids.entityA1))
  ).at(0)?.status;

const readQueuedRepairs = async () =>
  await db
    .select({
      attempts: searchProjectionRepairQueue.attempts,
      isDue: sql<boolean>`${searchProjectionRepairQueue.nextAttemptAt} <= now()`,
    })
    .from(searchProjectionRepairQueue)
    .where(eq(searchProjectionRepairQueue.sourceId, ids.entityA1));

const readMentions = async () =>
  await db
    .select()
    .from(documentCitations)
    .where(eq(documentCitations.entityId, ids.entityA1))
    .orderBy(documentCitations.ordinal);

// Exercise the same composite join as read_document, including the
// microseconds which are lost when a database timestamp becomes a JS Date.
const visibleOrdinals = async () => {
  const extraction = await db.query.extractedContent.findFirst({
    columns: { entityId: true },
    where: { entityId: { eq: ids.entityA1 } },
    with: {
      citations: {
        columns: { ordinal: true },
        orderBy: { ordinal: "asc" },
      },
    },
  });
  return extraction?.citations.map(({ ordinal }) => ordinal);
};

const readText = async () =>
  (
    await db
      .select({ text: searchDocuments.searchableText })
      .from(searchDocuments)
      .where(eq(searchDocuments.entityId, ids.entityA1))
  ).at(0)?.text;

// Both Czech and Slovak docket grammars accept this number. The fixture has
// no practice jurisdiction, so resolution must abstain without a corpus read.
const docket = "sp. zn. 21 Cdo 1234/2020";
const first = "2026-03-01T10:00:00.000001Z";
const next = "2026-03-01T10:00:00.000002Z";

test("indexing publishes repeated page locations once and rolls back search and citations together", async () => {
  const text = `📄 ${docket}${OCR_PAGE_SEPARATOR}${docket}`;
  await replaceText(text, first);
  await index();
  const before = await readMentions();
  expect(before).toHaveLength(2);
  expect(await visibleOrdinals()).toEqual([0, 1]);
  for (const [ordinal, row] of before.entries()) {
    expect(row).toMatchObject({
      entityVersionId: ids.entityVersionA1,
      workspaceId: ids.wsA1,
      organizationId: ids.orgA,
      ordinal,
      page: ordinal + 1,
      kind: "decision",
      resolution: "ambiguous",
      identifier: { type: "case-number", value: "21 Cdo 1234/2020" },
      rawText: docket,
      start: ordinal === 0 ? text.indexOf(docket) : text.lastIndexOf(docket),
    });
    expect(text.slice(row.start, row.end)).toBe(docket);
  }
  await index();
  expect(await readMentions()).toEqual(before);
  const searchable = await readText();
  expect(searchable).toContain(docket);

  const replacement = `Replacement: ${docket}`;
  await replaceText(replacement, next);
  expect(await visibleOrdinals()).toEqual([]);
  const failure = new Error("activity publication failed");
  expect(
    await rejectionOf(
      index({
        syncActivity: async () => {
          throw failure;
        },
      }),
    ),
  ).toBe(failure);
  expect(await readText()).toBe(searchable);
  expect(await readMentions()).toEqual(before);

  await index();
  expect(await readText()).toContain(replacement);
  expect(await readMentions()).toMatchObject([
    { ordinal: 0, start: replacement.indexOf(docket), page: null },
  ]);
});

test("a text that fills its extraction may cite more than is listed", async () => {
  const sentence = "Smlouva byla uzavřena platně. ";
  const stored = (length: number, start: string) =>
    start.padEnd(length, sentence);
  const max = LIMITS.extractedContentMaxChars;

  await replaceText(stored(max, `${docket}. `), "2026-03-01T10:00:00.000016Z");
  await index();
  expect(await readCitationsStatus()).toBe("maximum_reached");
  expect(await readMentions()).toMatchObject([{ rawText: docket }]);

  await replaceText(stored(max, sentence), "2026-03-01T10:00:00.000017Z");
  await index();
  expect(await readCitationsStatus()).toBe("maximum_reached");
  expect(await readMentions()).toEqual([]);

  await replaceText(stored(max - 1, sentence), "2026-03-01T10:00:00.000018Z");
  await index();
  expect(await readCitationsStatus()).toBe("none_found");
});

test("a PDF's text names pages only where it separates them", async () => {
  const [field] = await db
    .select({ content: fields.content })
    .from(fields)
    .where(eq(fields.id, ids.fileFieldA1));
  if (field?.content.type !== "file") {
    throw new Error("Expected the document's file field");
  }
  await db
    .update(fields)
    .set({
      content: {
        ...field.content,
        fileName: "judgment.pdf",
        mimeType: "application/pdf",
      },
    })
    .where(eq(fields.id, ids.fileFieldA1));
  // Pages joined by a blank line, as texts read earlier are: the second
  // mention may stand on any page.
  await replaceText(`${docket}\n\n${docket}`, "2026-03-01T10:00:00.000013Z");
  await index();
  expect((await readMentions()).map(({ page }) => page)).toEqual([null, null]);

  await replaceText(
    `${docket}${OCR_PAGE_SEPARATOR}${docket}`,
    "2026-03-01T10:00:00.000014Z",
  );
  await index();
  expect((await readMentions()).map(({ page }) => page)).toEqual([1, 2]);
  await db
    .update(fields)
    .set({ content: field.content })
    .where(eq(fields.id, ids.fileFieldA1));
});

test("a delayed worker cannot restore citations after a newer extraction clears them", async () => {
  await replaceText(docket, first);
  await index();
  expect(await readMentions()).toHaveLength(1);
  const database = projectionDatabase();
  const replacement = "No authorities cited";
  await index({
    database: {
      ...database,
      transaction: async (run) => {
        // Same file and version, only the extraction microsecond changed while
        // the old worker was preparing references outside the write transaction.
        await replaceText(replacement, next);
        await index();
        expect(await readMentions()).toEqual([]);
        return await database.transaction(run);
      },
    },
  });
  expect(await readText()).toContain(replacement);
  expect(await readMentions()).toEqual([]);
  expect(await readCitationsStatus()).toBe("none_found");
});

test("a document keeps the citations of one version only, even when two are read at the same instant", async () => {
  await replaceText(`${docket}, ${docket}`, first);
  await index();
  expect(await readMentions()).toHaveLength(2);

  const versionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const sourceFileId = Bun.randomUUIDv7();
  const sourceSha256Hex = "b".repeat(64);
  const [stored] = await db
    .select({ content: fields.content })
    .from(fields)
    .where(eq(fields.id, ids.fileFieldA1));
  if (stored?.content.type !== "file") {
    panic("The document has no file");
  }
  await db.insert(entityVersions).values({
    id: versionId,
    workspaceId: ids.wsA1,
    entityId: ids.entityA1,
    versionNumber: 2,
  });
  try {
    await db.insert(fields).values({
      id: fieldId,
      workspaceId: ids.wsA1,
      propertyId: ids.filePropertyA1,
      entityVersionId: versionId,
      content: {
        ...stored.content,
        id: sourceFileId,
        sha256Hex: sourceSha256Hex,
      },
    });
    await db
      .update(entities)
      .set({ currentVersionId: versionId })
      .where(eq(entities.id, ids.entityA1));
    const text = `${docket}, ${docket}, ${docket}`;
    const { ciphertext, iv } = await encryptContent(ids.orgA, text);
    expect(
      await persistNativeExtractionProjection(
        {
          charCount: text.length,
          unreadPages: null,
          ciphertext,
          iv,
          entityId: ids.entityA1,
          entityVersionId: versionId,
          fieldId,
          organizationId: ids.orgA,
          sourceFileId,
          sourceSha256Hex,
          workspaceId: ids.wsA1,
        },
        projectionDatabase(),
      ),
    ).toBe("persisted");
    // The writer takes the time of its transaction; only that is set by hand.
    await db
      .update(extractedContent)
      .set({ extractedAt: sql`${first}::timestamptz` })
      .where(eq(extractedContent.entityId, ids.entityA1));
    await index();

    expect(
      (await readMentions()).map(({ entityVersionId, ordinal }) => ({
        entityVersionId,
        ordinal,
      })),
    ).toEqual([
      { entityVersionId: versionId, ordinal: 0 },
      { entityVersionId: versionId, ordinal: 1 },
      { entityVersionId: versionId, ordinal: 2 },
    ]);
  } finally {
    // The other tests share this document and expect its first version.
    await db
      .update(entities)
      .set({ currentVersionId: ids.entityVersionA1 })
      .where(eq(entities.id, ids.entityA1));
    await db
      .update(extractedContent)
      .set({
        sourceEntityVersionId: ids.entityVersionA1,
        sourceFieldId: ids.fileFieldA1,
        sourceFileId: ids.fileObjectA1,
        sourceSha256Hex: "a".repeat(64),
        ...UNREAD_CITATIONS,
      })
      .where(eq(extractedContent.entityId, ids.entityA1));
    await db.delete(entityVersions).where(eq(entityVersions.id, versionId));
  }
});

test("failed corpus lookup marks citations not_checked, short-circuits further lookups, sets failed status, and preserves search indexing", async () => {
  // Build >200 self-identifying EU citations so resolution spans 2 chunks.
  const manyEu = Array.from(
    { length: 210 },
    (_, i) => `ECLI:EU:C:2022:${String(i + 1)}`,
  ).join("; ");
  await replaceText(manyEu, "2026-03-01T10:00:00.000003Z");

  let caseLawCalls = 0;
  const notified: string[] = [];
  await index({
    prepareCitations: async (jurisdictions, source, token) =>
      await prepareDocumentCitations(jurisdictions, source, token, {
        caseLawDb: asTestRaw(async () => {
          caseLawCalls += 1;
          throw new Error("corpus offline");
        }),
      }),
    notifyEntityIndexed: (_workspaceId, entityId) => {
      notified.push(entityId);
    },
  });

  // Short-circuited after the first chunk failed (never queried chunk 2).
  expect(caseLawCalls).toBe(1);
  // Search indexing still succeeded and published realtime invalidation.
  expect(await readText()).toContain("ECLI:EU:C:2022:1");
  expect(notified).toEqual([ids.entityA1]);
  expect(await readCitationsStatus()).toBe("failed");

  const stored = await readMentions();
  expect(stored).toHaveLength(210);
  expect(stored.every((row) => row.resolution === "not_checked")).toBe(true);
});

/** The document's repairs and indexing, over a corpus that can be offline. */
const citationWorker = () => {
  const corpus = { isAvailable: true };
  let lookups = 0;
  const database = projectionDatabase();
  const dependencies = {
    syncActivity: async () => undefined,
    notifyEntityIndexed: () => undefined,
    prepareCitations: async (
      ...[jurisdictions, source, token]: Parameters<
        typeof prepareDocumentCitations
      >
    ) => {
      lookups += 1;
      return await prepareDocumentCitations(jurisdictions, source, token, {
        caseLawDb: asTestRaw<CaseLawPublicReadDb>(
          async <T>(read: (tx: CaseLawPublicReadTransaction) => Promise<T>) => {
            if (!corpus.isAvailable) {
              throw new Error("corpus offline");
            }
            return await withPublicLawReaderRole(
              db,
              async (tx) => await read(asTestRaw(tx)),
            );
          },
        ),
      });
    },
  };
  const deps = asTestRaw<SearchProjectionRepairDeps>({
    db,
    repair: {
      entity: async (
        claim: SearchProjectionRepairFence<"entity">,
        lookup: CitationLookup,
      ) =>
        await repairEntityProjection(claim, lookup, {
          ...dependencies,
          database,
        }),
    },
  });
  return {
    corpus,
    countLookups: () => lookups,
    indexDirectly: async () => await index(dependencies),
    indexDocument: async (lookup: CitationLookup) =>
      await indexEntityProjection(
        database,
        { entityId: ids.entityA1, lookup },
        dependencies,
      ),
    flush: async () =>
      await flushSearchRepairs({
        deps,
        kind: SEARCH_PROJECTION_KIND.entity,
        sourceIds: [ids.entityA1],
      }),
    drain: async () => await drainSearchProjectionRepairQueue({ deps }),
  };
};

test("a failed lookup is repeated from the repair queue until it is stored", async () => {
  await replaceText("ECLI:EU:C:2022:97", "2026-03-01T10:00:00.000005Z");
  const { corpus, drain, indexDocument } = citationWorker();
  corpus.isAvailable = false;

  await indexDocument("now");
  // The text is found meanwhile, and the document still waits for its lookup.
  expect(await readText()).toContain("ECLI:EU:C:2022:97");
  expect(await readCitationsStatus()).toBe("failed");
  expect(await readQueuedRepairs()).toEqual([{ attempts: 0, isDue: true }]);
  expect(await drain()).toEqual({ failed: 1, repaired: 0 });
  expect(await readQueuedRepairs()).toEqual([{ attempts: 1, isDue: false }]);

  corpus.isAvailable = true;
  await db
    .update(searchProjectionRepairQueue)
    .set({ nextAttemptAt: sql`now()` })
    .where(eq(searchProjectionRepairQueue.sourceId, ids.entityA1));
  expect(await drain()).toEqual({ failed: 0, repaired: 1 });
  expect(await readCitationsStatus()).toBe("indexed");
  expect(await readQueuedRepairs()).toEqual([]);
});

test("citations are looked up again only when what they were read from changed", async () => {
  const { countLookups, indexDocument } = citationWorker();
  await replaceText("ECLI:EU:C:2022:97", "2026-03-01T10:00:00.000007Z");
  await indexDocument("now");
  expect(countLookups()).toBe(1);
  const stored = await readMentions();
  expect(stored).toMatchObject([{ rawText: "ECLI:EU:C:2022:97" }]);

  await db
    .update(entities)
    .set({ name: "Renamed agreement", updatedAt: sql`now()` })
    .where(eq(entities.id, ids.entityA1));
  await indexDocument("now");
  await indexDocument("later");
  expect(await readText()).toContain("ECLI:EU:C:2022:97");
  expect(countLookups()).toBe(1);
  expect(await readMentions()).toEqual(stored);
  expect(await readCitationsStatus()).toBe("indexed");
  expect(await readQueuedRepairs()).toEqual([]);

  await db
    .update(organizationSettings)
    .set({ practiceJurisdictions: [{ countryCode: "SK", isPrimary: true }] })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  await indexDocument("now");
  expect(countLookups()).toBe(2);
  await db
    .update(organizationSettings)
    .set({ practiceJurisdictions: [] })
    .where(eq(organizationSettings.organizationId, ids.orgA));

  await indexDocument("now");
  expect(countLookups()).toBe(3);

  // As an earlier version of the grammars stored it.
  await db
    .update(extractedContent)
    .set({
      citationsBasis: sql`regexp_replace(${extractedContent.citationsBasis}, 'grammar [0-9]+', 'grammar 0')`,
    })
    .where(eq(extractedContent.entityId, ids.entityA1));
  await indexDocument("now");
  expect(countLookups()).toBe(4);
  await indexDocument("now");
  expect(countLookups()).toBe(4);

  await replaceText("ECLI:EU:C:2022:98", "2026-03-01T10:00:00.000008Z");
  await indexDocument("now");
  expect(countLookups()).toBe(5);
  expect(await readMentions()).toMatchObject([
    { rawText: "ECLI:EU:C:2022:98" },
  ]);
});

test("a flush publishes the text and leaves the lookup to the job", async () => {
  const { countLookups, drain, flush, indexDocument } = citationWorker();
  await replaceText("No reference here", "2026-03-01T10:00:00.000009Z");
  await indexDocument("now");
  expect(await readCitationsStatus()).toBe("none_found");
  expect(countLookups()).toBe(1);

  await replaceText("ECLI:EU:C:2022:99", "2026-03-01T10:00:00.000010Z");
  await indexDocument("later");
  expect(await readText()).toContain("ECLI:EU:C:2022:99");
  // Not the answer of the text before: this one was not looked at yet.
  expect(await readCitationsStatus()).toBe("not_indexed");
  expect(await readMentions()).toEqual([]);
  expect(await readQueuedRepairs()).toEqual([{ attempts: 0, isDue: true }]);

  expect(await flush()).toEqual({ failed: 0, repaired: 0 });
  expect(countLookups()).toBe(1);
  expect(await readCitationsStatus()).toBe("not_indexed");
  expect(await readQueuedRepairs()).toEqual([{ attempts: 0, isDue: true }]);

  expect(await drain()).toEqual({ failed: 0, repaired: 1 });
  expect(countLookups()).toBe(2);
  expect(await readCitationsStatus()).toBe("indexed");
  expect(await readMentions()).toMatchObject([
    { rawText: "ECLI:EU:C:2022:99" },
  ]);
  expect(await readQueuedRepairs()).toEqual([]);
});

/** One catch-up run over the stored documents; answers which it took up. */
const catchUp = async (indexDirectly: () => Promise<unknown>) => {
  const taken: SafeId<"entity">[] = [];
  const report = await backfillDocumentCitations(["--write"], {
    database: projectionDatabase(),
    readLoadVerdict: async () => ({ kind: "normal", signals: [] }),
    refresh: async (entityId) => {
      taken.push(entityId);
      if (entityId === ids.entityA1) {
        await indexDirectly();
      }
    },
    stop: {
      signal: new AbortController().signal,
      sleep: async () => await Promise.resolve(),
    },
    print: () => undefined,
  });
  if (report.status === "held" || report.status === "stopped") {
    return panic("Nothing holds or stops this walk");
  }
  return { taken, unfinished: report.unfinished };
};

test.each([
  { lockTimeoutMs: 750, setting: "750ms" },
  { lockTimeoutMs: undefined, setting: "0" },
])(
  "a rebuild given $lockTimeoutMs ms for its locks waits $setting",
  async ({ lockTimeoutMs, setting }) => {
    const settings: unknown[] = [];
    await index({
      ...(lockTimeoutMs === undefined ? {} : { lockTimeoutMs }),
      syncActivity: async (_workspaceId, tx) => {
        const [row] = executedRows(
          await tx?.execute(
            sql`SELECT current_setting('lock_timeout') AS setting`,
          ),
        );
        settings.push(row);
      },
    });
    expect(settings).toEqual([{ setting }]);
  },
);

test("the catch-up run finds a published document whose job never ran", async () => {
  const { indexDirectly, indexDocument } = citationWorker();
  await replaceText("No reference here", "2026-03-01T10:00:00.000011Z");
  await indexDocument("now");
  await replaceText("ECLI:EU:C:2022:100", "2026-03-01T10:00:00.000012Z");
  await indexDocument("later");
  await db
    .delete(searchProjectionRepairQueue)
    .where(eq(searchProjectionRepairQueue.sourceId, ids.entityA1));

  const { taken, unfinished } = await catchUp(indexDirectly);
  expect(taken).toContain(ids.entityA1);
  expect(unfinished).not.toContain(ids.entityA1);
  expect(await readCitationsStatus()).toBe("indexed");
  expect(await readMentions()).toMatchObject([
    { rawText: "ECLI:EU:C:2022:100" },
  ]);
  expect((await catchUp(indexDirectly)).taken).not.toContain(ids.entityA1);
});

test("a stored text that is never indexed does not answer for the text before it", async () => {
  const { indexDirectly, indexDocument } = citationWorker();
  await replaceText("ECLI:EU:C:2022:97", "2026-03-01T10:00:00.000015Z");
  await indexDocument("now");
  expect(await readCitationsStatus()).toBe("indexed");

  const [field] = await db
    .select({ content: fields.content })
    .from(fields)
    .where(eq(fields.id, ids.fileFieldA1));
  if (field?.content.type !== "file" || !field.content.sha256Hex) {
    throw new Error("Expected the document's stored file");
  }
  const text = "ECLI:EU:C:2022:101";
  const { ciphertext, iv } = await encryptContent(ids.orgA, text);
  expect(
    await persistNativeExtractionProjection(
      {
        charCount: text.length,
        unreadPages: null,
        ciphertext,
        iv,
        entityId: ids.entityA1,
        entityVersionId: ids.entityVersionA1,
        fieldId: ids.fileFieldA1,
        organizationId: ids.orgA,
        sourceFileId: field.content.id,
        sourceSha256Hex: field.content.sha256Hex,
        workspaceId: ids.wsA1,
      },
      projectionDatabase(),
    ),
  ).toBe("persisted");

  expect(await readCitationsStatus()).toBe("not_indexed");
  const { taken } = await catchUp(indexDirectly);
  expect(taken).toContain(ids.entityA1);
  expect(await readMentions()).toMatchObject([{ rawText: text }]);
});

test("a process that stops right after publishing leaves the failed lookup queued", async () => {
  await replaceText("ECLI:EU:C:2022:98", "2026-03-01T10:00:00.000006Z");
  expect(await readQueuedRepairs()).toEqual([]);
  const database = projectionDatabase();
  let isStopped = false;
  await Result.tryPromise(
    async () =>
      await indexEntityProjection(
        {
          ...database,
          transaction: async (run) => {
            if (isStopped) {
              throw new Error("the process has stopped");
            }
            const published = await database.transaction(run);
            isStopped = true;
            return published;
          },
        },
        { entityId: ids.entityA1, lookup: "now" },
        {
          syncActivity: async () => undefined,
          notifyEntityIndexed: () => undefined,
          prepareCitations: async (jurisdictions, source, token) =>
            await prepareDocumentCitations(jurisdictions, source, token, {
              caseLawDb: asTestRaw(async () => {
                throw new Error("corpus offline");
              }),
            }),
        },
      ),
  );
  expect(await readText()).toContain("ECLI:EU:C:2022:98");
  expect(await readCitationsStatus()).toBe("failed");
  expect(await readQueuedRepairs()).toEqual([{ attempts: 0, isDue: true }]);
});

test("ambiguous provision plus failed lookup keeps ambiguous row valid and leaves document searchable", async () => {
  const mixed = "Podle § 10 OZ a rozsudku ECLI:EU:C:2022:97";
  await replaceText(mixed, "2026-03-01T10:00:00.000004Z");

  await index({
    prepareCitations: async (jurisdictions, source, token) =>
      await prepareDocumentCitations(jurisdictions, source, token, {
        caseLawDb: asTestRaw(async () => {
          throw new Error("corpus offline");
        }),
      }),
  });

  expect(await readText()).toContain("Podle § 10 OZ");
  expect(await readCitationsStatus()).toBe("failed");
  const stored = await readMentions();
  expect(stored).toMatchObject([
    {
      kind: "provision",
      rawText: "§ 10",
      eli: null,
      anchor: null,
      resolution: "ambiguous",
    },
    {
      kind: "decision",
      rawText: "ECLI:EU:C:2022:97",
      resolution: "not_checked",
    },
  ]);
});
