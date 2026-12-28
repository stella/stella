import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  corpusIndexGenerations,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import {
  allocateLegislationObservation,
  processLegislationDocument,
} from "@/api/handlers/legislation/ingestion";
import type { LegislationCorpusDependencies } from "@/api/handlers/legislation/ingestion";
import { readEmptyVisit } from "@/api/handlers/legislation/kept-document";
import { withdrawLegislationDocuments } from "@/api/handlers/legislation/withdrawal";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { planCorpusDocumentWrite } from "@/api/lib/legal-search/corpus-storage";
import type { LegislationDocumentInput } from "@/api/lib/legal-search/legislation-ingestion-types";
import type { WriteRawSourcePayload } from "@/api/lib/legal-search/raw-source-storage";
import { processSingleLegislationDocument } from "@/api/tests/helpers/legislation-observation";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;

const sourceId = createSafeId<"legislationSource">();

const write: LegislationCorpusDependencies["write"] = async (input) => {
  const plan = planCorpusDocumentWrite(input);
  switch (plan.type) {
    case "put":
      return Result.ok({ type: "written", written: plan.written });
    case "skipped-empty":
    case "skipped-unchanged":
      return Result.ok(plan);
    default:
      return plan satisfies never;
  }
};

const writeSourceRaw: WriteRawSourcePayload = async ({ data }) =>
  await Promise.resolve(`legislation/raw/test/${sha256Hex(data)}`);

const corpus = {
  mode: "dual-write",
  write,
} satisfies LegislationCorpusDependencies;

const newEli = () => `eli/cz/sb/2012/${createSafeId<"legislationDocument">()}`;

/** A visit that reads wording `wording` of the act. */
const complete = (eli: string, wording: number): LegislationDocumentInput => ({
  sourceId,
  eli,
  title: `Zákon o obcích (znění ${wording})`,
  country: "CZE",
  language: "cs",
  documentType: "act",
  status: "current",
  effectiveDate: "2014-01-01",
  version: { type: "unversioned" },
  origin: "live",
  fulltext: `§ 1 Obec vede evidenci podle § ${wording + 2}.`,
  sections: [
    { index: 0, type: "unknown", title: null, text: `§ 1 Obec ${wording}` },
  ],
  sourceUrl: `https://example.test/${wording}`,
  documentUrl: `https://example.test/${wording}/text`,
  metadata: { wording },
  sourceRaw: `<p>wording ${wording}</p>`,
  sourceRawContentType: "text/html",
  rawHash: `raw-${eli}-${wording}`,
});

/** A visit of the same act whose page holds no text. */
const empty = (
  eli: string,
  stated: Partial<LegislationDocumentInput> = {},
): LegislationDocumentInput => ({
  sourceId,
  eli,
  title: eli,
  country: "CZE",
  language: "cs",
  status: "current",
  version: { type: "unversioned" },
  origin: "live",
  sourceRaw: "<p>temporarily unavailable</p>",
  sourceRawContentType: "text/plain",
  rawHash: `raw-${eli}-empty`,
  ...stated,
});

const visit = async (
  input: LegislationDocumentInput,
  mode: LegislationCorpusDependencies["mode"] = "dual-write",
) => {
  const result = await processSingleLegislationDocument(input, scopedDb, {
    corpus: { mode, write },
    writeSourceRaw,
  });
  return result.type === "stored"
    ? result
    : panic(`expected a stored version, got ${result.type}`);
};

const rowOf = async (id: SafeId<"legislationDocument">) => {
  const [row] = await db
    .select()
    .from(legislationDocuments)
    .where(eq(legislationDocuments.id, id));
  return row ?? panic("Missing statute");
};

/** Everything read together with a document, which stays together. */
const documentOf = async (id: SafeId<"legislationDocument">) => {
  const row = await rowOf(id);
  return {
    title: row.title,
    documentType: row.documentType,
    fulltext: row.fulltext,
    sections: row.sections,
    documentAst: row.documentAst,
    contentHash: row.contentHash,
    textS3Key: row.textS3Key,
    normalizedS3Key: row.normalizedS3Key,
    astS3Key: row.astS3Key,
    sourceRawS3Key: row.sourceRawS3Key,
    sourceRawContentType: row.sourceRawContentType,
    sourceUrl: row.sourceUrl,
    documentUrl: row.documentUrl,
    bindingStatus: row.bindingStatus,
    wording: row.metadata?.["wording"],
  };
};

const projectionOf = async (id: SafeId<"legislationDocument">) => {
  const [state] = await db
    .select({ action: corpusIndexProjectionStates.desiredAction })
    .from(corpusIndexProjectionStates)
    .where(eq(corpusIndexProjectionStates.entityId, id));
  return state?.action;
};

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  scopedDb = transactionScopedDb(db);
  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "kept-document-test",
    name: "Kept document test",
    expressionNamespace: "kept",
  });
  await db.insert(corpusIndexGenerations).values({
    family: "legislation",
    generation: "legislation_v2",
    cluster: "q09",
    manifestDigest: corpusIndexManifestDigest(
      CORPUS_INDEX_MANIFESTS.legislation_v2,
    ),
    status: "building",
  });
});

afterAll(async () => {
  await client.close();
});

test.each([
  { held: "in the row", mode: "off" },
  { held: "in the row and in storage", mode: "dual-write" },
  { held: "in storage alone", mode: "canonical" },
] as const)(
  "a text held $held stays when a later visit carries none",
  async ({ held, mode }) => {
    const eli = newEli();
    const { id } = await visit(complete(eli, 1), mode);
    if (held === "in storage alone") {
      await db
        .update(legislationDocuments)
        .set({ fulltext: null, sections: null, documentAst: null })
        .where(eq(legislationDocuments.id, id));
    }
    const document = await documentOf(id);
    const before = await rowOf(id);
    const projected = await projectionOf(id);

    const answered = await visit(
      empty(eli, {
        status: "repealed",
        documentAbsence: { reason: "too-large", storedDocument: "keep" },
      }),
      mode,
    );

    expect(answered).toMatchObject({ id, inserted: false, skipped: false });
    expect(await documentOf(id)).toEqual(document);
    const after = await rowOf(id);
    // What the visit lists about the version is taken over, and it is noted.
    expect(after.status).toBe("repealed");
    expect(after.sourceObservationOrder).toBeGreaterThan(
      before.sourceObservationOrder,
    );
    expect(after.sourceHash).not.toBe(before.sourceHash);
    const note = readEmptyVisit(after.metadata);
    expect(note).toMatchObject({
      reason: "too-large",
      sourceRawS3Key: `legislation/raw/test/${sha256Hex("<p>temporarily unavailable</p>")}`,
      sourceRawContentType: "text/plain",
    });
    expect(
      Temporal.Instant.from(note?.observedAt ?? "").epochMilliseconds,
    ).toBeGreaterThan(0);
    expect(await projectionOf(id)).toBe(projected);
  },
);

test("the same empty answer again changes nothing but the order", async () => {
  const eli = newEli();
  const { id } = await visit(complete(eli, 1));
  await visit(empty(eli));
  const before = await rowOf(id);

  expect(await visit(empty(eli))).toMatchObject({ id, skipped: true });

  const after = await rowOf(id);
  expect(after).toEqual({
    ...before,
    sourceObservationOrder: after.sourceObservationOrder,
  });
  expect(after.sourceObservationOrder).toBeGreaterThan(
    before.sourceObservationOrder,
  );
  expect(readEmptyVisit(after.metadata)?.reason).toBeNull();
});

test("a visit that brings no original of its own notes none", async () => {
  const eli = newEli();
  const { id } = await visit(complete(eli, 1));
  const document = await documentOf(id);

  await visit(
    empty(eli, { sourceRaw: undefined, sourceRawContentType: undefined }),
  );

  expect(await documentOf(id)).toEqual(document);
  expect(readEmptyVisit((await rowOf(id)).metadata)).toMatchObject({
    sourceRawS3Key: null,
    sourceRawContentType: null,
  });
});

test.each([
  { answer: "the very same text", wording: 1 },
  { answer: "another text", wording: 2 },
])("a complete answer after an empty one brings $answer", async (row) => {
  const eli = newEli();
  const { id } = await visit(complete(eli, 1));
  const first = await rowOf(id);
  await visit(empty(eli, { status: "repealed" }));

  expect(await visit(complete(eli, row.wording))).toMatchObject({
    id,
    skipped: false,
  });

  const after = await rowOf(id);
  expect(after).toMatchObject({
    title: `Zákon o obcích (znění ${row.wording})`,
    status: "current",
    metadata: { wording: row.wording },
    sourceRawS3Key: `legislation/raw/test/${sha256Hex(`<p>wording ${row.wording}</p>`)}`,
  });
  expect(readEmptyVisit(after.metadata)).toBeNull();
  expect(after.sourceHash === first.sourceHash).toBe(row.wording === 1);
});

test("a complete answer fills a version stored without a text", async () => {
  const eli = newEli();
  const { id } = await visit(
    empty(eli, {
      documentAbsence: { reason: "too-large", storedDocument: "keep" },
    }),
  );
  const without = await rowOf(id);
  expect(without).toMatchObject({ fulltext: null, textS3Key: null });
  expect(readEmptyVisit(without.metadata)?.reason).toBe("too-large");

  expect(await visit(complete(eli, 1))).toMatchObject({ id, skipped: false });

  const filled = await rowOf(id);
  expect(filled.fulltext).toBe("§ 1 Obec vede evidenci podle § 3.");
  expect(filled.textS3Key).not.toBeNull();
  expect(readEmptyVisit(filled.metadata)).toBeNull();
});

test.each([
  { older: "text", finishesFirst: "older", stored: 1 },
  { older: "text", finishesFirst: "newer", stored: 0 },
  { older: "nothing", finishesFirst: "older", stored: 1 },
  { older: "nothing", finishesFirst: "newer", stored: 1 },
] as const)(
  "of two writers at once, the older with $older and the $finishesFirst done first, none leaves the row without a text",
  async ({ older, finishesFirst, stored }) => {
    const eli = newEli();
    const { id } = await visit(complete(eli, 0));
    const pending = (input: LegislationDocumentInput) => {
      const started = Promise.withResolvers<undefined>();
      const finish = Promise.withResolvers<undefined>();
      const result = processSingleLegislationDocument(input, scopedDb, {
        corpus: {
          ...corpus,
          write: async (payload) => {
            started.resolve(undefined);
            await finish.promise;
            return await write(payload);
          },
        },
        writeSourceRaw,
      });
      return { started: started.promise, finish: finish.resolve, result };
    };
    const inputs = [complete(eli, 1), empty(eli)] as const;
    const first = pending(older === "text" ? inputs[0] : inputs[1]);
    await first.started;
    const second = pending(older === "text" ? inputs[1] : inputs[0]);
    await second.started;
    const [early, late] =
      finishesFirst === "older" ? [first, second] : [second, first];
    early.finish(undefined);
    expect(await early.result).toMatchObject({ type: "stored", id });
    late.finish(undefined);
    expect(await late.result).toMatchObject({ type: "stored", id });

    const document = await documentOf(id);
    expect(document).toMatchObject({
      wording: stored,
      title: `Zákon o obcích (znění ${stored})`,
      fulltext: `§ 1 Obec vede evidenci podle § ${stored + 2}.`,
      sourceRawS3Key: `legislation/raw/test/${sha256Hex(`<p>wording ${stored}</p>`)}`,
    });
    expect(document.textS3Key).toBe(
      `legal-corpus/documents/jurisdiction=CZE/${id}/${document.contentHash ?? ""}/text.zst`,
    );
  },
);

test("a text stored between a writer's read and its write is kept", async () => {
  const eli = newEli();
  const { id } = await visit(empty(eli));
  let raced = false;

  const written = await processSingleLegislationDocument(
    empty(eli, { rawHash: "another-empty-answer" }),
    scopedDb,
    {
      corpus: {
        ...corpus,
        write: async (payload) => {
          if (!raced) {
            raced = true;
            // The other writer's order is older than the one after it.
            await db
              .update(legislationDocuments)
              .set({ fulltext: "§ 1 Mezitím uložené znění." })
              .where(eq(legislationDocuments.id, id));
          }
          return await write(payload);
        },
      },
      writeSourceRaw,
    },
  );

  expect(written).toMatchObject({ type: "stored", id });
  expect((await rowOf(id)).fulltext).toBe("§ 1 Mezitím uložené znění.");
});

test.each(["live", "bulk-snapshot", "stored-raw-replay", undefined] as const)(
  "an empty document of a page whose origin is %p clears no text",
  async (origin) => {
    const [held, other] = [newEli(), newEli()];
    const { id } = await visit(complete(held, 1));
    const document = await documentOf(id);
    // A bulk file and a page store many documents under one observation.
    const observation = await allocateLegislationObservation(
      sourceId,
      scopedDb,
    );
    for (const input of [complete(other, 1), empty(held), empty(held)]) {
      expect(
        await processLegislationDocument({ ...input, origin }, scopedDb, {
          corpus,
          writeSourceRaw,
          observation,
        }),
      ).toMatchObject({ type: "stored" });
    }

    expect(await documentOf(id)).toEqual(document);
  },
);

test("a withdrawal takes a kept text away, and only a text read again returns it", async () => {
  const eli = newEli();
  const { id } = await visit(complete(eli, 1));
  await visit(empty(eli));
  const kept = await rowOf(id);

  const outcomes = await withdrawLegislationDocuments(
    [
      {
        id,
        sourceId,
        basis: "publisher-unlisted",
        observedPayloadRevision: kept.payloadRevision,
        observedSourceHash: kept.sourceHash,
      },
    ],
    scopedDb,
    await allocateLegislationObservation(sourceId, scopedDb),
  );

  expect(outcomes).toEqual([expect.objectContaining({ type: "withdrawn" })]);
  expect(await projectionOf(id)).toBe("erase");

  await visit(empty(eli));
  expect(await rowOf(id)).toMatchObject({
    windowDisposition: "withdrawn",
    windowDispositionBasis: "publisher-unlisted",
  });
  expect(await projectionOf(id)).toBe("erase");

  await visit(complete(eli, 1));
  expect((await rowOf(id)).windowDisposition).toBe("effective");
  expect(await projectionOf(id)).toBe("upsert");
});

test("a writer that says so clears the stored text", async () => {
  const eli = newEli();
  const { id } = await visit(complete(eli, 1));
  const refused = empty(eli, {
    documentAbsence: { reason: "incomplete-page", storedDocument: "clear" },
  });

  expect(await visit(refused)).toMatchObject({ id, skipped: false });

  const cleared = await rowOf(id);
  expect(cleared).toMatchObject({
    fulltext: null,
    sections: null,
    documentAst: null,
    textS3Key: null,
    normalizedS3Key: null,
    astS3Key: null,
  });
  expect(readEmptyVisit(cleared.metadata)?.reason).toBe("incomplete-page");
  expect(await visit(refused)).toMatchObject({ id, skipped: true });
});

test("a visit that states an absence and brings a text is refused", async () => {
  const eli = newEli();

  const refusal = await rejectionOf(
    visit({
      ...complete(eli, 1),
      documentAbsence: { reason: "too-large", storedDocument: "clear" },
    }),
  );

  expect(String(refusal)).toContain("carries no document");
  expect(
    await db
      .select({ id: legislationDocuments.id })
      .from(legislationDocuments)
      .where(eq(legislationDocuments.eli, eli)),
  ).toEqual([]);
});

test("a kept version still closes where its successor opens", async () => {
  const eli = newEli();
  const opens = (
    input: LegislationDocumentInput,
    validFrom: string,
  ): LegislationDocumentInput => ({
    ...input,
    version: { type: "consolidation", validFrom, end: { type: "open" } },
  });
  const { id } = await visit(opens(complete(eli, 1), "2020-01-01"));
  const document = await documentOf(id);
  await visit(opens(complete(eli, 2), "2022-01-01"));
  expect((await rowOf(id)).versionValidTo).toBe("2022-01-01");

  await visit(opens(empty(eli), "2020-01-01"));

  expect(await rowOf(id)).toMatchObject({
    versionValidFrom: "2020-01-01",
    versionValidTo: "2022-01-01",
    metadata: { supersededOn: "2022-01-01" },
  });
  expect(await documentOf(id)).toEqual(document);
  expect(await visit(opens(empty(eli), "2020-01-01"))).toMatchObject({
    skipped: true,
  });
});

test(
  "a version holds the last text read, whatever empty visits lie between",
  async () => {
    await assertProperty(
      "a version holds the last text read, whatever empty visits lie between",
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.record({
              type: fc.constant("text" as const),
              wording: fc.integer({ min: 1, max: 3 }),
            }),
            fc.record({ type: fc.constant("nothing" as const) }),
            fc.record({ type: fc.constant("clear" as const) }),
          ),
          { minLength: 2, maxLength: 7 },
        ),
        async (visits) => {
          const eli = newEli();
          let last: number | null = null;
          for (const step of visits) {
            let input = empty(eli);
            if (step.type === "text") {
              input = complete(eli, step.wording);
              last = step.wording;
            } else if (step.type === "clear") {
              input = empty(eli, {
                documentAbsence: { reason: "refused", storedDocument: "clear" },
              });
              last = null;
            }
            const { id } = await visit(input);
            const row = await rowOf(id);
            expect(row.fulltext).toBe(
              last === null
                ? null
                : `§ 1 Obec vede evidenci podle § ${last + 2}.`,
            );
            expect(row.textS3Key === null).toBe(last === null);
            expect(row.sourceRawS3Key).toBe(
              `legislation/raw/test/${sha256Hex(
                last === null
                  ? "<p>temporarily unavailable</p>"
                  : `<p>wording ${last}</p>`,
              )}`,
            );
          }
        },
      ),
      { numRuns: 15 },
    );
  },
  propertyTestTimeout(20_000),
);
