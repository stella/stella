import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import path from "node:path";

import { PUBLIC_COUNTRIES } from "@stll/api-contract/public-country-capability";
import { PUBLISHER_REQUEST } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextOf } from "@stll/legal-ast/document-ast";
import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import { OBJECT_SIGN, TEXT_GAP_KINDS } from "@stll/legal-ast/inline";
import type { InlineTextGap, TextGapKind } from "@stll/legal-ast/inline";
import { officialTextLacks, textGapInline } from "@stll/legal-ast/text-gap";

import type { ScopedDb } from "@/api/db/safe-db";
import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { runLegislationIngestion } from "@/api/handlers/legislation/ingestion";
import type { LegislationCorpusDependencies } from "@/api/handlers/legislation/ingestion";
import { readProvisionHistoryHandler } from "@/api/handlers/legislation/provision-history";
import { COUNTRIES_WITHOUT_TEXT_GAPS } from "@/api/handlers/legislation/text-gap-refusal";
import type { TextGapRefusal } from "@/api/handlers/legislation/text-gap-refusal";
import { createSafeId } from "@/api/lib/branded-types";
import { planCorpusDocumentWrite } from "@/api/lib/legal-search/corpus-storage";
import type {
  LegislationDocumentInput,
  LegislationSourceAdapter,
} from "@/api/lib/legal-search/legislation-ingestion-types";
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
    country: "AUT",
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

const refusedAs = (
  { country, eli, language }: LegislationDocumentInput,
  reason: TextGapRefusal,
) => ({ type: "text-gaps-refused", country, eli, language, reason }) as const;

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

  expect(await store(input)).toEqual(refusedAs(input, "readers-not-stated"));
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

    expect(await store(input, { textGaps: "served" })).toEqual(
      refusedAs(input, "signs-disagree"),
    );
    expect(stored).toEqual([]);
    expect(await rowsOf(input)).toEqual([]);
  }
});

describe.each([
  "missing-in-source",
  "missing-in-source-part",
  "most-of-act",
] as const)("a mark of the kind %s", (kind) => {
  test.each(PUBLIC_COUNTRIES.filter((country) => country !== "EU"))(
    "is refused before any write in an act of %s",
    async (country) => {
      stored = [];
      const input = { ...act(textGapInline({ kind })), country };

      expect(await store(input, { textGaps: "served" })).toEqual(
        refusedAs(input, "one-language-country"),
      );
      expect(stored).toEqual([]);
      expect(await rowsOf(input)).toEqual([]);
    },
  );

  test("is stored in an act the EU publishes", async () => {
    const input = { ...act(textGapInline({ kind })), country: "EU" };
    expect((await store(input, { textGaps: "served" })).type).toBe("stored");
  });
});

test.each([...COUNTRIES_WITHOUT_TEXT_GAPS])(
  "a mark of any kind is refused before any write in an act of %s",
  async (country) => {
    for (const kind of TEXT_GAP_KINDS) {
      stored = [];
      const gap = textGapInline({ kind });
      const input = { ...act(gap), country };

      expect(await store(input, { textGaps: "served" })).toEqual(
        refusedAs(
          input,
          officialTextLacks(gap)
            ? "one-language-country"
            : "country-without-marks",
        ),
      );
      expect(stored).toEqual([]);
      expect(await rowsOf(input)).toEqual([]);
    }
  },
);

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

/**
 * The runner keeps no lasting record of an act it refuses. One refused act
 * holds its page, so a feed started on it would stop behind that act for good.
 */
test("nothing but tests starts the legislation runner while a refused act has no lasting record", async () => {
  const api = path.resolve(import.meta.dir, "../../..");
  const isTest = /(?:\.test\.tsx?$|^src\/tests\/)/u;
  const starts: string[] = [];
  for await (const file of new Bun.Glob("{src,scripts}/**/*.{ts,tsx}").scan(
    api,
  )) {
    if (isTest.test(file) || file === "src/handlers/legislation/ingestion.ts") {
      continue;
    }
    const code = (await Bun.file(path.join(api, file)).text()).replaceAll(
      /\/\*[\s\S]*?\*\/|\/\/.*$/gmu,
      "",
    );
    if (/\brunLegislationIngestion\b/u.test(code)) {
      starts.push(file);
    }
  }
  expect(
    starts,
    "These files start the legislation runner. It has no lasting record of refused acts: one refused act holds its page, and every act behind it is never read. Add that record first (source, act, language, reason; cleared when the act is stored), then let the cursor pass a refused act.",
  ).toEqual([]);
});

describe("the runner", () => {
  const ORIGIN = "https://example.test";
  const AFTER_THE_PAGE = "after-the-page";
  /** One page of documents, which only the source's first cursor still names. */
  const page = (
    documents: LegislationDocumentInput[],
    opensAt: string | null,
  ): LegislationSourceAdapter => ({
    key: "text-gap-runner",
    name: "Text gap runner",
    outboundHostPolicy: { type: "exact-origin", origins: [ORIGIN] },
    fetchPage: async (cursor) =>
      await Promise.resolve(
        Result.ok({
          documents: cursor === opensAt ? documents : [],
          nextCursor: AFTER_THE_PAGE,
          publisherRequest: PUBLISHER_REQUEST.ANSWERED,
        }),
      ),
    minRequestIntervalMs: 0,
    getTotalCount: async () =>
      await Promise.resolve({
        type: "count",
        total: documents.length,
        basis: "publisher-stated",
      } as const),
    reconciliation: {
      type: "unsupported",
      reason: "the fake publishes no addressable slices",
    },
  });
  const readSource = async () => {
    const [source] = await db
      .select({
        id: legislationSources.id,
        syncCursor: legislationSources.syncCursor,
      })
      .from(legislationSources)
      .where(eq(legislationSources.id, sourceId));
    return source ?? panic("Missing source");
  };
  const restart = async () => {
    await db
      .update(legislationSources)
      .set({ syncCursor: null })
      .where(eq(legislationSources.id, sourceId));
  };
  const run = async (
    documents: LegislationDocumentInput[],
    options: { textGaps?: "served" } = {},
  ) =>
    await runLegislationIngestion({
      adapter: page(documents, null),
      source: await readSource(),
      scopedDb,
      signal: new AbortController().signal,
      maxPages: 1,
      corpus: { mode: "dual-write", write },
      writeSourceRaw: async () =>
        await Promise.resolve("legislation/raw/test/runner"),
      ...options,
    });

  const refusal = (
    { country, eli, language }: LegislationDocumentInput,
    reason: string,
  ) => ({ country, eli, language, reason });
  const expectRefused = async (
    documents: LegislationDocumentInput[],
    options: { textGaps?: "served" },
    acts: ReturnType<typeof refusal>[],
  ) => {
    await restart();
    const [ended] = await Promise.allSettled([run(documents, options)]);
    expect(ended).toMatchObject({
      status: "rejected",
      reason: {
        message: expect.stringContaining(
          acts
            .map(
              ({ country, eli, language, reason }) =>
                `${country} ${eli} (${language}): ${reason}`,
            )
            .join("; "),
        ),
        cause: { _tag: "TextGapsRefusedError", acts },
      },
    });
    expect((await readSource()).syncCursor).toBeNull();
  };

  test("holds the page of an act refused for its own marks, names it and stores the rest", async () => {
    const before = act(null);
    const refused = {
      ...act(textGapInline({ kind: "most-of-act" })),
      country: "SVK",
      language: "sk",
    };
    const after = act(null);
    await expectRefused([before, refused, after], { textGaps: "served" }, [
      refusal(refused, "one-language-country"),
    ]);
    expect(await rowsOf(before)).toHaveLength(1);
    expect(await rowsOf(refused)).toEqual([]);
    expect(await rowsOf(after)).toHaveLength(1);
  });

  test("holds the page of a caller that does not state that readers show the marks", async () => {
    const marked = [act(PICTURE), act(PICTURE)];
    await expectRefused(
      marked,
      {},
      marked.map((refused) => refusal(refused, "readers-not-stated")),
    );
    // The same page is there for the caller that states it.
    expect(await run(marked, { textGaps: "served" })).toMatchObject({
      inserted: 2,
      nextCursor: AFTER_THE_PAGE,
    });
    expect((await readSource()).syncCursor).toBe(AFTER_THE_PAGE);
  });

  test("keeps the pages before the one it holds", async () => {
    await restart();
    const first = act(null);
    const marked = act(PICTURE);
    const pages = new Map([
      [null, { documents: [first], nextCursor: "second" }],
      ["second", { documents: [marked], nextCursor: "third" }],
    ]);
    const [ended] = await Promise.allSettled([
      runLegislationIngestion({
        adapter: {
          ...page([], null),
          fetchPage: async (cursor) =>
            await Promise.resolve(
              Result.ok({
                ...(pages.get(cursor) ?? panic("Unexpected page")),
                publisherRequest: PUBLISHER_REQUEST.ANSWERED,
              }),
            ),
        },
        source: await readSource(),
        scopedDb,
        signal: new AbortController().signal,
        corpus: { mode: "dual-write", write },
        writeSourceRaw: async () =>
          await Promise.resolve("legislation/raw/test/runner"),
      }),
    ]);
    expect(ended.status).toBe("rejected");
    expect((await readSource()).syncCursor).toBe("second");
  });
});

/** Two consolidations of one act, newest first. */
const historyOf = async (
  eli: string,
  blocks: readonly [newer: Block[], older: Block[]],
) => {
  const versions = blocks.map((printed, index) => ({
    id: createSafeId<"legislationDocument">(),
    documentAst: { ...astWith(null), blocks: printed },
    versionValidFrom: index === 0 ? "2014-01-01" : "2012-01-01",
    versionValidTo: index === 0 ? null : "2014-01-01",
  }));
  await db.insert(legislationDocuments).values(
    versions.map((version) => ({
      ...version,
      sourceId,
      eli,
      title: "Zákon o evidenci",
      country: "CZE",
      language: "cs",
      documentType: "act",
      status: "current" as const,
      expressionKind: "consolidation" as const,
      windowDisposition: "effective" as const,
    })),
  );
  return await readProvisionHistoryHandler({
    documentId: versions.at(0)?.id ?? panic("Missing version"),
    anchor: "par_7",
    query: {},
    legislationDb: async (read) =>
      await withPublicLawReaderRole(
        db,
        async (tx) => await read(asTestRaw<LegislationReadTransaction>(tx)),
      ),
    surface: "pages",
  });
};

const printedHeading = (
  anchorId: string,
  text: string,
  kind?: TextGapKind,
): Block => {
  const inlines = [
    { type: "text" as const, text },
    ...(kind === undefined ? [] : [textGapInline({ kind })]),
  ];
  return {
    type: "heading",
    id: `block-${anchorId}`,
    anchorId,
    level: anchorId.startsWith("cast") ? 2 : 3,
    inlines,
    plainText: plainTextOf(inlines),
  };
};

test.each([
  ["in a part whose text is not complete", "missing-in-source-part", "unknown"],
  ["in a part without a mark", undefined, "added"],
] as const)(
  "a provision an older version does not print, %s",
  async (name, kind, change) => {
    const history = await historyOf(`eli/cz/sb/2012/part-${name}`, [
      [printedHeading("cast_1", "ČÁST PRVNÍ"), printedHeading("par_7", "§ 7")],
      [printedHeading("cast_1", "ČÁST PRVNÍ", kind)],
    ]);

    expect(history).toMatchObject({
      items: [
        { status: "found", wordingChange: change },
        ...(kind === undefined
          ? []
          : [{ status: "unavailable", otherGaps: [{ kind }] }]),
      ],
    });
  },
);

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
