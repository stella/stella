import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { OBJECT_SIGN } from "@stll/legal-ast/inline";
import type { InlineTextGap } from "@stll/legal-ast/inline";
import { textGapInline } from "@stll/legal-ast/text-gap";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { ScopedDb } from "@/api/db/safe-db";
import { legislationDocuments, legislationSources } from "@/api/db/schema";
import type { LegislationCorpusDependencies } from "@/api/handlers/legislation/ingestion";
import { readProvisionHistoryHandler } from "@/api/handlers/legislation/provision-history";
import { createSafeId } from "@/api/lib/branded-types";
import { planCorpusDocumentWrite } from "@/api/lib/legal-search/corpus-storage";
import type { LegislationDocumentInput } from "@/api/lib/legal-search/legislation-ingestion-types";
import type { LegislationReadTransaction } from "@/api/lib/legislation-public-read-db";
import { processSingleLegislationDocument } from "@/api/tests/helpers/legislation-observation";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
/** Every write to object storage, the publisher's payload included. */
let stored: string[] = [];

const sourceId = createSafeId<"legislationSource">();
const PICTURE = textGapInline({
  kind: "picture",
  file: "https://example.test/2012/evidence.png",
});

const write: LegislationCorpusDependencies["write"] = async (input) => {
  stored.push("corpus");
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

const astWith = (gap: InlineTextGap | null): DocumentAst => ({
  version: 1,
  source: {
    system: "test",
    documentId: "evidence",
    webUrl: "https://example.test/2012",
    printUrl: "https://example.test/2012/print",
  },
  metadata: {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [
    {
      type: "paragraph",
      id: "p1",
      anchorId: "par_1",
      plainText: `Obec vede evidenci ${gap === null ? "" : OBJECT_SIGN}podle vzoru.`,
      inlines: [
        { type: "text", text: "Obec vede evidenci " },
        ...(gap === null ? [] : [gap]),
        { type: "text", text: "podle vzoru." },
      ],
    },
  ],
});

const act = (gap: InlineTextGap | null): LegislationDocumentInput => {
  const id = createSafeId<"legislationDocument">();
  const ast = astWith(gap);
  const fulltext = ast.blocks
    .map((block) => ("plainText" in block ? block.plainText : ""))
    .join("\n");
  return {
    sourceId,
    eli: `eli/cz/sb/2012/${id}`,
    title: "Zákon o evidenci",
    country: "CZE",
    language: "cs",
    documentType: "act",
    status: "current",
    effectiveDate: "2014-01-01",
    version: { type: "unversioned" },
    origin: "live",
    fulltext,
    sections: [{ index: 0, type: "unknown", title: null, text: fulltext }],
    ast,
    sourceUrl: "https://example.test/2012",
    documentUrl: "https://example.test/2012/text",
    metadata: {},
    sourceRaw: "<p>Obec vede evidenci podle vzoru.</p>",
    sourceRawContentType: "text/html",
    rawHash: `raw-${id}`,
  };
};

const store = async (
  input: LegislationDocumentInput,
  options: { textGaps?: "served" } = {},
) =>
  await processSingleLegislationDocument(input, scopedDb, {
    corpus: { mode: "dual-write", write },
    writeSourceRaw: async () => {
      stored.push("source");
      return await Promise.resolve("legislation/raw/test/evidence");
    },
    ...options,
  });

const rowsOf = async ({ eli }: LegislationDocumentInput) =>
  await db
    .select()
    .from(legislationDocuments)
    .where(eq(legislationDocuments.eli, eli));

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  scopedDb = transactionScopedDb(db);
  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "text-gaps",
    name: "Text gaps",
    expressionNamespace: "text-gaps",
  });
});

afterAll(async () => {
  await client.close();
});

test("a text that marks missing words is refused before any write until its caller states that readers show it", async () => {
  stored = [];
  const input = act(PICTURE);

  const refusal = await rejectionOf(store(input));

  expect(String(refusal)).toContain("marks missing text");
  expect(stored).toEqual([]);
  expect(await rowsOf(input)).toEqual([]);
});

test("a text without a mark is stored with no such statement", async () => {
  const input = act(null);
  expect((await store(input)).type).toBe("stored");
  expect(await rowsOf(input)).toHaveLength(1);
});

test("a stated caller's mark whose fulltext sign count disagrees with its blocks is refused before any write", async () => {
  for (const fulltext of [
    "Obec vede evidenci podle vzoru.",
    `Obec vede evidenci ${OBJECT_SIGN} a ${OBJECT_SIGN} podle vzoru.`,
  ]) {
    stored = [];
    const input = { ...act(PICTURE), fulltext };

    const refusal = await rejectionOf(store(input, { textGaps: "served" }));

    expect(String(refusal)).toContain("sign count");
    expect(stored).toEqual([]);
    expect(await rowsOf(input)).toEqual([]);
  }
});

test("a stated caller's mark is stored at its place, in the text and in the document", async () => {
  const input = act(PICTURE);
  expect((await store(input, { textGaps: "served" })).type).toBe("stored");

  const row = (await rowsOf(input)).at(0) ?? panic("Missing statute");
  expect(row.fulltext).toBe(`Obec vede evidenci ${OBJECT_SIGN}podle vzoru.`);
  expect(row.documentAst).toMatchObject({
    blocks: [
      {
        inlines: [
          { type: "text", text: "Obec vede evidenci " },
          PICTURE,
          { type: "text", text: "podle vzoru." },
        ],
      },
    ],
  });
});

test("a version of which only the title page is held is unavailable in the history, not without the provision", async () => {
  const titlePage = "Zákon o evidenci";
  const versions = [
    {
      id: createSafeId<"legislationDocument">(),
      documentAst: {
        ...astWith(null),
        blocks: [
          {
            type: "heading" as const,
            id: "h1",
            anchorId: "par_1",
            level: 3 as const,
            plainText: "§ 1",
            inlines: [{ type: "text" as const, text: "§ 1" }],
          },
        ],
      },
      versionValidFrom: "2014-01-01",
      versionValidTo: null,
    },
    {
      id: createSafeId<"legislationDocument">(),
      documentAst: {
        ...astWith(null),
        blocks: [
          {
            type: "paragraph" as const,
            id: "title",
            anchorId: "title",
            plainText: `${titlePage}${OBJECT_SIGN}`,
            inlines: [
              { type: "text" as const, text: titlePage },
              textGapInline({ kind: "title-page-only" }),
            ],
          },
        ],
      },
      versionValidFrom: "2012-01-01",
      versionValidTo: "2014-01-01",
    },
  ];
  await db.insert(legislationDocuments).values(
    versions.map((version) => ({
      ...version,
      sourceId,
      eli: "eli/cz/sb/2012/history",
      title: titlePage,
      country: "CZE",
      language: "cs",
      documentType: "act",
      status: "current" as const,
      expressionKind: "consolidation" as const,
      windowDisposition: "effective" as const,
    })),
  );

  const history = await readProvisionHistoryHandler({
    documentId: versions.at(0)?.id ?? panic("Missing version"),
    anchor: "par_1",
    query: {},
    legislationDb: async (read) =>
      await withPublicLawReaderRole(
        db,
        async (tx) => await read(asTestRaw<LegislationReadTransaction>(tx)),
      ),
    surface: "pages",
  });

  expect(history).toMatchObject({
    items: versions.map(({ id }, index) => ({
      documentId: id,
      status: index === 0 ? "found" : "unavailable",
    })),
  });
});
