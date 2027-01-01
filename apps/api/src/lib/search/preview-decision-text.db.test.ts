/**
 * A decision's search preview is cut from the text its page shows, and shows
 * none where the page shows none. Every decision is read from real rows and
 * the in-process object store; the separate full text differs from the tree
 * in each, so a preview that reads the wrong one fails.
 */
import { panic, Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/source-raw-envelope";
import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestState } from "@stll/test-state";

import { envBase } from "@/api/env-base";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";

// The shared preload disables corpus reads; this file reads through the store.
const testState = createTestState({ file: import.meta.path, config: envBase });
testState.setConfig("CORPUS_STORAGE_MODE", "dual-write");
const { databaseRelations } = await import("@/api/db/database-relations");
const { caseLawDecisions, caseLawHeldDecisionAttachments, caseLawSources } =
  await import("@/api/db/schema");
const { decisionPreviewReader, searchPreviewHandler } =
  await import("@/api/handlers/search/preview");
const { createSafeId, toSafeId } = await import("@/api/lib/branded-types");
const { caseLawPublicReadDb } =
  await import("@/api/lib/case-law-public-read-db");
const { writeCorpusDocument } =
  await import("@/api/lib/legal-search/corpus-storage");
const { HELD_DECISION_MATCH_BASIS } =
  await import("@/api/lib/legal-search/held-decision-attachment-values");
const { RAW_SOURCE_FAMILY, rawDocumentPayloadKey } =
  await import("@/api/lib/legal-search/raw-source-storage");
const { readSearchPreview } = await import("@/api/lib/search/preview");
const { STORED_TEXT_PASSAGE_CHARACTERS, STORED_TEXT_PASSAGE_LIMIT } =
  await import("@/api/lib/search/preview-passages");
const { caseLawSourceRow } =
  await import("@/api/tests/helpers/case-law-source-row");
const { startFakeS3 } = await import("@/api/tests/helpers/fake-s3");
const { executeRowsScopedDb } =
  await import("@/api/tests/helpers/pglite-rows-scoped-db");
const { asTestRaw } = await import("@/api/tests/helpers/test-tool-set");
const { transactionScopedDb } =
  await import("@/api/tests/helpers/test-transaction");
const { createTestPglite, withPublicLawReaderRole } =
  await import("@/api/tests/pglite-test-db");

const CASE_NUMBER = "1 Cdo 1/2026";
const COURT = "Synthetic Court";
const TITLE = `${CASE_NUMBER} — ${COURT}`;
const MISSING_OBJECT = "case-law/missing.zst";

const sourceIds = {
  open: createSafeId<"caseLawSource">(),
  closed: createSafeId<"caseLawSource">(),
  withheld: createSafeId<"caseLawSource">(),
  collection: createSafeId<"caseLawSource">(),
};
let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof makeDb>;
let store: ReturnType<typeof startFakeS3>;
const makeDb = (connection: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({ client: connection, relations: databaseRelations });

const descriptor = {
  license: "permitted-redistribution",
  attribution: null,
  allowsRedistribution: true,
  allowsDerivedAi: true,
} as const;

// timeout: constructing the embedded database and its role policies is bounded setup, not a request wait.
testState.beforeAll(async () => {
  client = await createTestPglite();
  db = makeDb(client);
  store = startFakeS3();
  await db.insert(caseLawSources).values([
    caseLawSourceRow({ id: sourceIds.open, adapterKey: ADAPTER_KEYS.CZ_NS }),
    caseLawSourceRow({
      id: sourceIds.closed,
      adapterKey: ADAPTER_KEYS.CZ_NSS,
      descriptor: { ...descriptor, allowsRedistribution: false },
    }),
    caseLawSourceRow({
      id: sourceIds.withheld,
      adapterKey: ADAPTER_KEYS.CZ_US,
      descriptor: { ...descriptor, allowsDerivedAi: false },
    }),
    caseLawSourceRow({
      id: sourceIds.collection,
      adapterKey: ADAPTER_KEYS.CZ_NS_SBIRKA,
    }),
  ]);
}, 120_000);
afterAll(async () => {
  store.stop();
  await client.close();
});

/** Public-corpus transactions open right now: each holds a connection. */
let openReads = 0;
const readPublic = async <T>(
  read: (tx: CaseLawPublicReadTransaction) => Promise<T>,
) =>
  await withPublicLawReaderRole(db, async (tx) => {
    openReads += 1;
    try {
      return await read(asTestRaw<CaseLawPublicReadTransaction>(tx));
    } finally {
      openReads -= 1;
    }
  });

const caseLawDb = Object.assign(readPublic, caseLawPublicReadDb);

type PreviewOfOptions = {
  query?: string;
  excerpt?: string;
  storeTimeoutMs?: number;
  signal?: AbortSignal;
};

/** The route's own preview, its public reads on the embedded database. */
const previewOf = async (
  id: SafeId<"caseLawDecision">,
  { query = "", excerpt, storeTimeoutMs, signal }: PreviewOfOptions = {},
) => {
  const answer = await searchPreviewHandler({
    query: {
      query,
      excerpt,
      resultId: id,
      type: "case-law",
      organizationId: toSafeId<"organization">("org_preview"),
      userId: toSafeId<"user">("user_preview"),
      accessibleWorkspaceIds: [],
    },
    scopedDb: executeRowsScopedDb(transactionScopedDb(db)),
    caseLawDb,
    ...(signal === undefined ? {} : { signal }),
    readPreview: async (input, scopedDb, dependencies) =>
      await readSearchPreview(input, scopedDb, {
        ...dependencies,
        ...(storeTimeoutMs === undefined
          ? {}
          : {
              readDecisionText: decisionPreviewReader(
                caseLawDb,
                storeTimeoutMs,
              ),
            }),
        provider: "corpus-index",
        runStoredTextStatement: async (statement) =>
          await withPublicLawReaderRole(
            db,
            async (tx) =>
              (await tx.execute<Record<string, unknown>>(statement)).rows,
          ),
      }),
  });
  if (answer.isErr()) {
    return answer.error.status === 404 ? null : panic(answer.error.message);
  }
  return answer.value.type === "chat-messages"
    ? panic("A decision previews as text")
    : answer.value;
};

type Inlines = Extract<Block, { type: "paragraph" }>["inlines"];

let anchors = 0;
type ParagraphOptions = {
  inlines?: Inlines;
  role?: "headnotes";
  number?: number;
};
const paragraph = (
  plainText: string,
  {
    inlines = [{ type: "text", text: plainText }],
    ...rest
  }: ParagraphOptions = {},
): Block => {
  anchors += 1;
  const id = `p-${String(anchors)}`;
  return { type: "paragraph", id, anchorId: id, plainText, inlines, ...rest };
};
/** Text with one raised sign, as a parser stores it. */
const raised = (before: string, sign: string, after: string): Block =>
  paragraph(`${before}^${sign}${after}`, {
    inlines: [
      { type: "text", text: before },
      { type: "superscript", children: [{ type: "text", text: sign }] },
      { type: "text", text: after },
    ],
  });

const treeOf = (
  blocks: Block[],
  furtherEditions?: DocumentAst["furtherEditions"],
): DocumentAst => ({
  version: 1,
  source: { system: "fixture", documentId: "d", webUrl: "", printUrl: "" },
  metadata: {
    caseNumber: CASE_NUMBER,
    court: COURT,
    ecli: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks,
  ...(furtherEditions === undefined ? {} : { furtherEditions }),
});

type DecisionRow = Partial<typeof caseLawDecisions.$inferInsert>;
type SeedOptions = {
  tree: DocumentAst | Record<string, never>;
  fulltext: string;
  row?: DecisionRow;
};

/** A decision stored as object and pointers, then changed as `row` says. */
const seed = async ({ tree, fulltext, row = {} }: SeedOptions) => {
  const id = createSafeId<"caseLawDecision">();
  const stored = await writeCorpusDocument({
    documentId: id,
    jurisdiction: "CZE",
    text: fulltext,
    sections: [],
    ast: tree,
    stored: null,
  });
  if (Result.isError(stored) || stored.value.type !== "written") {
    return panic("Expected a stored fixture document");
  }
  const { written } = stored.value;
  await db.insert(caseLawDecisions).values({
    id,
    sourceId: sourceIds.open,
    caseNumber: CASE_NUMBER,
    court: COURT,
    country: "CZE",
    language: "cs",
    textS3Key: written.textKey,
    normalizedS3Key: written.sectionsKey,
    astS3Key: written.astKey,
    contentHash: written.contentHash,
  });
  if (Object.keys(row).length > 0) {
    await db
      .update(caseLawDecisions)
      .set(row)
      .where(eq(caseLawDecisions.id, id));
  }
  return id;
};

const marksOf = (content: string | undefined) =>
  Array.from((content ?? "").matchAll(/<mark>(.*?)<\/mark>/gu), (match) =>
    match.at(1),
  );

const RAISED = [
  {
    form: "art. 327^1 § 2 k.p.",
    block: raised("Zgodnie z art. 327", "1", " § 2 k.p. sąd orzekł."),
    fulltext: "Zgodnie z art. 3271 § 2 k.p. sąd orzekł.",
  },
  {
    form: "art. 98 § 1^1 k.p.c.",
    block: raised("Na mocy art. 98 § 1", "1", " k.p.c. zasądzono odsetki."),
    fulltext: "Na mocy art. 98 § 11 k.p.c. zasądzono odsetki.",
  },
  {
    form: "na rok 2026^3",
    block: raised("Hodnota byla určena na rok 2026", "3", " vyhláškou."),
    fulltext: "Hodnota byla určena na rok 20263 vyhláškou.",
  },
] as const;

describe("the words around a raised sign", () => {
  test.each(RAISED)("$form stays as the court printed it", async (sample) => {
    const id = await seed({
      tree: treeOf([sample.block]),
      fulltext: sample.fulltext,
    });
    const preview = await previewOf(id);
    expect(preview?.type).toBe("plain-text");
    expect(preview?.content).toContain(sample.form);
  });

  const article = async () =>
    await seed({
      tree: treeOf([raised("Podle článku 327", "1", " zákoníku rozhodl.")]),
      fulltext: "Podle článku 3271 zákoníku rozhodl.",
    });

  test.each([
    { query: "článku", shown: "<mark>článku</mark> 327^1 zákoníku" },
    { query: "zákoníku", shown: "článku 327^1 <mark>zákoníku</mark>" },
  ])("a hit beside it is marked: $query", async ({ query, shown }) => {
    expect((await previewOf(await article(), { query }))?.content).toContain(
      shown,
    );
  });

  test.each(["327^1", "327 1"])(
    "%s marks the article and every single 1",
    async (query) => {
      const preview = await previewOf(await article(), { query });
      expect(preview?.type).toBe("highlighted-html");
      expect(preview?.content).toContain("<mark>327</mark>^<mark>1</mark>");
      expect(preview?.content).toContain("<mark>1</mark> Cdo");
    },
  );

  test("3271 marks nothing: the court printed no such number", async () => {
    const preview = await previewOf(await article(), { query: "3271" });
    expect(preview?.type).toBe("plain-text");
    expect(marksOf(preview?.content)).toEqual([]);
  });
});

test("a word printed with spaced letters is found and shown as one word", async () => {
  const id = await seed({
    tree: treeOf([
      paragraph("ODŮVODNĚNÍ", {
        inlines: [{ type: "text", text: "O D Ů V O D N Ě N Í" }],
      }),
      paragraph("Žaloba byla zamítnuta."),
    ]),
    fulltext: "O D Ů V O D N Ě N Í\n\nŽaloba byla zamítnuta.",
  });
  const preview = await previewOf(id, { query: "odůvodnění" });
  expect(preview?.content).toContain("<mark>ODŮVODNĚNÍ</mark>");
});

// timeout: the text is longer than the ten passages a preview parses on embedded Postgres.
test("an excerpt over two numbered paragraphs is found far behind the first passage", async () => {
  const filler = "Soud posoudil věc podle spisu a vyslechl účastníky. ".repeat(
    12,
  );
  const fillers = Array.from(
    {
      length:
        Math.ceil(
          (STORED_TEXT_PASSAGE_CHARACTERS * STORED_TEXT_PASSAGE_LIMIT) /
            filler.length,
        ) + 20,
    },
    (_, index) => ({ number: index + 1, text: filler.trim() }),
  );
  const numbered = [
    ...fillers,
    { number: 9001, text: "Věc se týkala předkupního práva." },
    { number: 9002, text: "Nabídka nebyla přijata včas." },
  ];
  const id = await seed({
    tree: treeOf(
      numbered.map(({ number, text }) => paragraph(text, { number })),
    ),
    fulltext: numbered
      .map(({ number, text }) => `${String(number)}. ${text}`)
      .join("\n\n"),
  });
  const preview = await previewOf(id, {
    query: "předkupního",
    excerpt: "týkala předkupního práva.\n\nNabídka nebyla přijata",
  });
  expect(marksOf(preview?.content)).toEqual(["předkupního"]);
  expect(preview?.content).toContain("práva.\n\nNabídka");
  expect(preview?.content).not.toContain("¶");
  expect(preview?.content).not.toContain("9002");
}, 120_000);

describe("a preview shows what the decision page shows", () => {
  const TREE = "Words of the tree.";
  const SEPARATE = "Words of the separate text.";
  const ROW_COPY = "Words of the row.";
  const tree = () => treeOf([paragraph(TREE)]);
  const body = (text: string) => `${TITLE} ${CASE_NUMBER} ${COURT} ${text}`;

  test.each([
    { name: "a readable tree", row: {}, shown: body(TREE) },
    { name: "no tree", row: { astS3Key: null }, shown: body(SEPARATE) },
    {
      name: "a tree out of reach",
      row: { astS3Key: MISSING_OBJECT },
      shown: body(SEPARATE),
    },
    {
      name: "a separate text out of reach beside a readable tree",
      row: { textS3Key: MISSING_OBJECT },
      shown: body(TREE),
    },
    {
      name: "both out of reach, a copy in the row",
      row: {
        astS3Key: MISSING_OBJECT,
        textS3Key: MISSING_OBJECT,
        fulltext: ROW_COPY,
      },
      shown: body(ROW_COPY),
    },
    {
      name: "both out of reach, no copy in the row",
      row: { astS3Key: MISSING_OBJECT, textS3Key: MISSING_OBJECT },
      shown: TITLE,
    },
    {
      name: "a withdrawn text",
      row: { textWithdrawnAt: new Date("2026-03-02T12:00:00Z") },
      shown: TITLE,
    },
    {
      name: "a source whose licence the page keeps the text back under",
      row: { sourceId: sourceIds.withheld },
      shown: TITLE,
    },
    {
      name: "a redacted decision",
      row: {
        redactedAt: new Date("2026-03-02T12:00:00Z"),
        contentHash: null,
        textS3Key: null,
        astS3Key: null,
        normalizedS3Key: null,
      },
      shown: null,
    },
    {
      name: "a country the page does not publish",
      row: { country: "ITA" },
      shown: null,
    },
    {
      name: "a source that may not be redistributed",
      row: { sourceId: sourceIds.closed },
      shown: null,
    },
  ])("$name", async ({ row, shown }) => {
    const id = await seed({ tree: tree(), fulltext: SEPARATE, row });
    expect((await previewOf(id))?.content ?? null).toBe(shown);
  });

  test("a stored tree without structure", async () => {
    const id = await seed({ tree: {}, fulltext: SEPARATE });
    expect((await previewOf(id))?.content).toBe(body(SEPARATE));
  });

  test("a tree with top matter only, above the separate text", async () => {
    const id = await seed({
      tree: treeOf([paragraph("Publisher headnote.", { role: "headnotes" })]),
      fulltext: SEPARATE,
    });
    expect((await previewOf(id))?.content).toBe(
      body(`Publisher headnote.\n\n${SEPARATE}`),
    );
  });

  test("storage off while the row holds a tree and a text", async () => {
    const id = await seed({
      tree: tree(),
      fulltext: SEPARATE,
      row: {
        documentAst: treeOf([paragraph("Words of the row's tree.")]),
        fulltext: ROW_COPY,
      },
    });
    testState.setConfig("CORPUS_STORAGE_MODE", "off");
    try {
      expect((await previewOf(id))?.content).toBe(
        body("Words of the row's tree."),
      );
    } finally {
      testState.setConfig("CORPUS_STORAGE_MODE", "dual-write");
    }
  });

  test("further editions in the same tree", async () => {
    const id = await seed({
      tree: treeOf(
        [paragraph(TREE)],
        [{ sourceRowId: "2", blocks: [paragraph("Second edition words.")] }],
      ),
      fulltext: SEPARATE,
    });
    const preview = await previewOf(id, { query: "edition" });
    expect(preview?.content).toContain("Second <mark>edition</mark> words");
  });

  test("a body that comes from a collection", async () => {
    const id = await seedInCollection("Words of the collection.");
    expect((await previewOf(id))?.content).toContain(
      "Words of the collection.",
    );
  });
});

/** A decision whose own row holds no text and a collection publishes one. */
const seedInCollection = async (text: string) => {
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId: sourceIds.open,
    caseNumber: CASE_NUMBER,
    court: COURT,
    country: "CZE",
    language: "cs",
    fulltext: "",
  });
  await attachCollection(id, text);
  return id;
};

/** A publication of the decision in the official collection. */
const attachCollection = async (
  id: SafeId<"caseLawDecision">,
  text: string,
) => {
  const postId = id;
  const envelope = encodeSourceRawEnvelope({
    listing: JSON.stringify({ postId }),
    detail: `<table class="content-table"><tr><td></td><td><h2 class="detail-section__table-heading">Sbírkový text rozhodnutí</h2><p>${text}</p></td></tr></table>`,
  });
  const key = rawDocumentPayloadKey(
    {
      family: RAW_SOURCE_FAMILY.CASE_LAW,
      sourceId: sourceIds.open,
      documentId: id,
    },
    sha256Hex(envelope),
  );
  store.put(envBase.S3_BUCKET, key, envelope, SOURCE_RAW_ENVELOPE_CONTENT_TYPE);
  await db.insert(caseLawHeldDecisionAttachments).values({
    sourceId: sourceIds.collection,
    sourceDocumentId: postId,
    hostDecisionId: id,
    matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
    sourceUrl: `https://example.test/collection/${postId}/`,
    sourceHash: sha256Hex(envelope),
    sourceRawS3Key: key,
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    observedAt: new Date("2026-10-09T12:00:00.000Z"),
    observationOrder: 1n,
  });
};

describe("while the store answers", () => {
  const TREE = "Words of the tree.";
  const EXCERPT = "the <b>hit's</b> own words";
  const held = () => store.holdNext({ method: "GET", keyIncludes: "" });
  const stored = async () =>
    await seed({ tree: treeOf([paragraph(TREE)]), fulltext: "Separate." });
  const update = async (id: SafeId<"caseLawDecision">, row: DecisionRow) => {
    await db
      .update(caseLawDecisions)
      .set(row)
      .where(eq(caseLawDecisions.id, id));
  };

  /** Below the 10 s after which the fake store itself drops a held request. */
  const OWN_LIMIT_TEST_MS = 5000;
  /** The same slow store behind each place a body can come from. */
  const BODIES = [
    { place: "a tree", seedBody: stored },
    {
      place: "a collection",
      seedBody: async () => await seedInCollection("Words of the collection."),
    },
  ];
  const replaceCollection = async (id: SafeId<"caseLawDecision">) => {
    await db
      .update(caseLawHeldDecisionAttachments)
      .set({
        sourceHash: sha256Hex("another observation"),
        sourceRawS3Key: rawDocumentPayloadKey(
          {
            family: RAW_SOURCE_FAMILY.CASE_LAW,
            sourceId: sourceIds.open,
            documentId: id,
          },
          sha256Hex("another observation"),
        ),
      })
      .where(eq(caseLawHeldDecisionAttachments.hostDecisionId, id));
  };

  test("the preview holds no database connection", async () => {
    const id = await stored();
    const hold = held();
    const preview = previewOf(id);
    await hold.reached;
    expect(openReads).toBe(0);
    hold.release();
    expect((await preview)?.content).toContain(TREE);
  });

  test.each(BODIES)(
    "a store slower than its limit leaves the title and the hit's own words: $place",
    async ({ seedBody }) => {
      const id = await seedBody();
      const hold = held();
      const preview = await previewOf(id, {
        query: "words",
        excerpt: EXCERPT,
        storeTimeoutMs: 50,
      });
      await hold.aborted;
      hold.release();
      expect(preview).toEqual({
        type: "plain-text",
        content: `${TITLE}\n\n${EXCERPT}`,
      });
    },
    OWN_LIMIT_TEST_MS,
  );

  test("the hit's own words go too when the text was withdrawn meanwhile", async () => {
    const id = await stored();
    const hold = held();
    const preview = previewOf(id, { excerpt: EXCERPT, storeTimeoutMs: 1000 });
    await hold.reached;
    await update(id, { textWithdrawnAt: new Date("2026-03-02T12:00:00Z") });
    expect((await preview)?.content).toBe(TITLE);
    hold.release();
  });

  test.each([
    {
      name: "withdrawn",
      row: { textWithdrawnAt: new Date("2026-03-02T12:00:00Z") },
    },
    { name: "replaced", row: { contentHash: "f".repeat(64) } },
  ])("a text $name meanwhile is not shown", async ({ row }) => {
    const id = await stored();
    const hold = held();
    const preview = previewOf(id);
    await hold.reached;
    await update(id, row);
    hold.release();
    expect((await preview)?.content).toBe(TITLE);
  });

  test("a collection text replaced meanwhile is not shown", async () => {
    const id = await seedInCollection("Words of the collection.");
    const hold = held();
    const preview = previewOf(id);
    await hold.reached;
    await replaceCollection(id);
    hold.release();
    expect((await preview)?.content).toBe(TITLE);
  });

  test("the hit's own words go too when a collection text was replaced meanwhile", async () => {
    const id = await seedInCollection("Words of the collection.");
    const hold = held();
    const preview = previewOf(id, { excerpt: EXCERPT, storeTimeoutMs: 1000 });
    await hold.reached;
    await replaceCollection(id);
    expect((await preview)?.content).toBe(TITLE);
    hold.release();
  });

  test.each(BODIES)(
    "a preview nobody waits for any more stops its store read: $place",
    async ({ seedBody }) => {
      const id = await seedBody();
      const hold = held();
      const request = new AbortController();
      const preview = Result.tryPromise({
        try: async () => await previewOf(id, { signal: request.signal }),
        catch: (cause) => cause,
      });
      await hold.reached;
      const reason = new DOMException("No longer wanted", "AbortError");
      request.abort(reason);
      await hold.aborted;
      const outcome = await preview;
      hold.release();
      expect(outcome.isErr() && outcome.error).toBe(reason);
      expect(openReads).toBe(0);
    },
    OWN_LIMIT_TEST_MS,
  );
});
