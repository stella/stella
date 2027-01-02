import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { plainTextOf } from "@stll/legal-ast/document-ast";
import type {
  Block,
  DocumentAst,
  HeadingBlock,
} from "@stll/legal-ast/document-ast";
import type { Inline, TextGapKind } from "@stll/legal-ast/inline";
import { textGapInline } from "@stll/legal-ast/text-gap";

import {
  legislationDocuments,
  legislationSearchDocuments,
  legislationSources,
} from "@/api/db/schema";
import { buildActiveStatuteSection } from "@/api/handlers/chat/chat-prompt";
import { resolveCzechLaw } from "@/api/handlers/legal-resolve/law";
import {
  resolveStatuteExpression,
  resolveStatuteWorkVersion,
} from "@/api/handlers/legislation/by-eli";
import { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import type { LegislationCorpusDependencies } from "@/api/handlers/legislation/ingestion";
import { readProvisionHistoryHandler } from "@/api/handlers/legislation/provision-history";
import {
  readDocumentRootPreviewHandler,
  readProvisionPreviewHandler,
} from "@/api/handlers/legislation/provision-preview";
import { readLegislationProvisionVersions } from "@/api/handlers/legislation/provision-versions";
import { readReviewWordings } from "@/api/lib/agent-skills/law-history";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { fitPromptParts } from "@/api/lib/chat/prompt-parts";
import { chunkLegislationDocument } from "@/api/lib/corpus-index/chunking";
import { planCorpusDocumentWrite } from "@/api/lib/legal-search/corpus-storage";
import { readVersionBlocks } from "@/api/lib/legal-search/legislation-version-blocks";
import { gapMarker } from "@/api/lib/legal-search/statute-text-gaps";
import type {
  LegislationPublicReadDb,
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { LEGISLATION_TOOL_SET } from "@/api/mcp/legislation-tools";
import { isMcpEgressPlan } from "@/api/mcp/tool-types";
import type { WordedMcpToolResponse } from "@/api/mcp/tool-types";
import { serializeToolResult } from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { processSingleLegislationDocument } from "@/api/tests/helpers/legislation-observation";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * A mark at the head of a part, or of the act, speaks for paragraphs a reader
 * asks for alone. Every road that hands out one paragraph says so.
 */

const DAY = "2027-01-05";
const words = (text: string): Inline => ({ type: "text", text });
const gap = (kind: TextGapKind): Inline => textGapInline({ kind });

const paragraph = (anchorId: string, ...inlines: Inline[]): Block => ({
  type: "paragraph",
  id: `block-${anchorId}`,
  anchorId,
  inlines,
  plainText: plainTextOf(inlines),
});

const heading = (
  anchorId: string,
  level: HeadingBlock["level"],
  ...inlines: Inline[]
): Block => ({
  type: "heading",
  id: `block-${anchorId}`,
  anchorId,
  inlines,
  level,
  plainText: plainTextOf(inlines),
});

const ACT_MARK = paragraph("act-gap", gap("most-of-act"));
const act = (...headMark: Inline[]): Block[] => [
  heading("title", 1, words("Act on tests")),
  heading("par_1", 2, words("§ 1"), ...headMark),
  paragraph("par_1-odst_1", words("(1) First rule.")),
  paragraph("par_1-odst_2", words("(2) Second rule.")),
];

const ACTS = [
  {
    kind: "missing-in-source-part",
    gap: "missing-in-source-part" as const,
    anchorId: "par_1",
    marker: "[stella: text missing somewhere in this part",
    number: "81",
    blocks: act(gap("missing-in-source-part")),
  },
  {
    kind: "most-of-act",
    gap: "most-of-act" as const,
    anchorId: "act-gap",
    marker: "[stella: text missing from most of this act",
    number: "82",
    blocks: [ACT_MARK, ...act()],
  },
].map((entry) => ({
  ...entry,
  id: createSafeId<"legislationDocument">(),
  eli: `https://www.e-sbirka.cz/eli/cz/sb/2012/${entry.number}`,
}));

const astOf = (blocks: Block[]): DocumentAst => ({
  version: 1,
  source: { system: "test", documentId: "", webUrl: "", printUrl: "" },
  metadata: {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks,
});

const textOf = (blocks: readonly Block[]): string =>
  blocks.map(({ plainText }) => plainText).join("\n");

let client: Awaited<ReturnType<typeof createTestPglite>> | undefined;
let db: ReturnType<typeof drizzle>;
let legislationDb: LegislationReadDb;
const sourceId = createSafeId<"legislationSource">();

// timeout: PGlite schema bootstrap loads the migrated test snapshot.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  legislationDb = async (read) =>
    await withPublicLawReaderRole(
      db,
      async (tx) => await read(asTestRaw<LegislationReadTransaction>(tx)),
    );
  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "gaps-around",
    name: "Gaps around a provision fixture",
    descriptor: {
      license: "public-domain",
      attribution: "Test fixture",
      allowsRedistribution: true,
      allowsDerivedAi: true,
    },
  });
  await db.insert(legislationDocuments).values(
    ACTS.map(({ blocks, eli, id, number }) => ({
      id,
      sourceId,
      eli,
      title: `${number}/2012 Sb.`,
      slug: `${number}-2012-sb`,
      country: "CZE",
      language: "cs",
      versionValidFrom: "2021-01-01",
      fulltext: textOf(blocks),
      documentAst: astOf(blocks),
    })),
  );
}, 120_000);

afterAll(async () => {
  await client?.close();
});

const LATER = "par_1-odst_2";

const toolContext = () =>
  asTestRaw<AuthorizedMcpRequestContext>({
    testDependencies: {
      resolveStatuteExpression: async (query, _db, surface) =>
        await resolveStatuteExpression(query, legislationDb, surface),
      resolveStatuteWorkVersion: async (query, _db, surface) =>
        await resolveStatuteWorkVersion(query, legislationDb, surface),
      readLegislationProvisionVersions: async (options) =>
        await readLegislationProvisionVersions({ ...options, legislationDb }),
      readVersionBlocks: async (options) =>
        await readVersionBlocks({ ...options, legislationDb }),
      readProvisionHistoryHandler: async (options) =>
        await readProvisionHistoryHandler({ ...options, legislationDb }),
    } satisfies NonNullable<AuthorizedMcpRequestContext["testDependencies"]>,
  });

const servedText = (result: WordedMcpToolResponse): string => {
  if (isMcpEgressPlan(result)) {
    return panic("Expected a finished read");
  }
  const content = serializeToolResult(result).content.at(0);
  return content?.type === "text" ? content.text : panic("Missing answer");
};

const provisionsByTool = async (eli: string) =>
  servedText(
    await mcpToolHandler(
      LEGISLATION_TOOL_SET,
      "read_statute_provisions",
    )({
      context: toolContext(),
      args: { items: [{ eli, anchor: LATER, as_of: DAY }] },
    }),
  );

const historyByTool = async (eli: string) =>
  servedText(
    await mcpToolHandler(
      LEGISLATION_TOOL_SET,
      "read_provision_history",
    )({ context: toolContext(), args: { eli, anchor: LATER } }),
  );

const activeActParts = async (documentId: SafeId<"legislationDocument">) =>
  (
    await buildActiveStatuteSection({
      activeStatute: { documentId },
      legislationDb: asTestRaw<LegislationPublicReadDb>(legislationDb),
      organizationId: undefined,
      userId: undefined,
      safeDb: asTestRaw(() => panic("No tenant read expected")),
    })
  ).unwrap();

const writeCorpus: LegislationCorpusDependencies["write"] = async (input) => {
  const plan = planCorpusDocumentWrite(input);
  return await Promise.resolve(
    plan.type === "put"
      ? Result.ok({ type: "written", written: plan.written })
      : Result.ok(plan),
  );
};

describe.each(ACTS)("$kind, a later paragraph asked for alone", (entry) => {
  const { anchorId, blocks, eli, id, kind, marker, number } = entry;
  const stated = { kind, anchorId };

  test("the provision tool", async () => {
    const answer: unknown = JSON.parse(await provisionsByTool(eli));
    expect(answer).toMatchObject({
      items: [
        {
          status: "found",
          text: "(2) Second rule.",
          textComplete: false,
          textGaps: { places: [{ kind, where: "elsewhere" }] },
        },
      ],
    });
  });

  test("the history tool and the page's history", async () => {
    const answer = await historyByTool(eli);
    expect(answer).toContain(kind);
    expect(
      await readProvisionHistoryHandler({
        documentId: id,
        anchor: LATER,
        query: {},
        legislationDb,
        surface: "pages",
        today: () => DAY,
      }),
    ).toMatchObject({
      items: [{ otherGaps: [expect.objectContaining(stated)] }],
    });
  });

  test("the provision card", async () => {
    expect(
      await readProvisionPreviewHandler({
        documentId: id,
        anchor: "par_1",
        citedAnchor: LATER,
        asOf: DAY,
        legislationDb,
        today: () => DAY,
      }),
    ).toMatchObject({
      blocks: [{ anchorId: LATER }],
      otherGaps: [stated],
    });
  });

  test("the answer to a citation", async () => {
    const answer = await resolveCzechLaw(
      { collection: "sb", year: "2012", number, section: "§ 1 odst. 2" },
      { legislationDb, today: () => DAY },
    );
    expect(answer).toMatchObject({
      document: {
        blocks: [
          {
            text: expect.stringMatching(/\] ?\(2\) Second rule\.$/u),
            textComplete: false,
          },
        ],
      },
    });
    expect(JSON.stringify(answer)).toContain(marker);
  });

  test("the wording a skill keeps and watches", async () => {
    const wordings = await readReviewWordings(
      [{ documentId: id, anchor: LATER }],
      legislationDb,
    );
    const wording = wordings.get(id)?.get(LATER);
    expect(wording?.type === "found" ? wording.text : null).toBe(
      `${gapMarker({ kind: entry.gap })}\n(2) Second rule.`,
    );
  });

  test("the chat about the act", async () => {
    const whole = fitPromptParts({
      maxChars: 50_000,
      parts: await activeActParts(id),
      separator: "\n",
    });
    expect(whole).toContain(marker);
  });

  test("the act as a whole keeps its title and its passages", async () => {
    const bare = blocks.filter((block) => block !== ACT_MARK);
    const passagesOf = (from: Block[]) =>
      chunkLegislationDocument({
        ast: astOf(from),
        fallbackText: textOf(from),
      }).map((passage) => ({
        ...passage,
        text: passage.text.replace(/^\uFFFC\n/u, ""),
      }));
    expect(passagesOf(blocks)).toEqual(passagesOf(bare));
    expect(
      await readDocumentRootPreviewHandler({
        documentId: id,
        asOf: DAY,
        legislationDb,
        today: () => DAY,
      }),
    ).toMatchObject({ anchorId: "title" });
  });
});

/**
 * A table that could not be read keeps its words in the publisher's file
 * alone: they are stored nowhere else, so no road can hand them out.
 */
test("the words of a table that is not shown reach no reader", async () => {
  const WORD = "Xylophonsatz";
  const TABLE_KEY = "legislation/raw/test/table";
  const eli = "https://www.e-sbirka.cz/eli/cz/sb/2012/83";
  const blocks = [
    heading("title", 1, words("Act on tests")),
    heading("par_1", 2, words("§ 1")),
    paragraph(LATER, words("(2) The rates are: "), gap("table")),
  ];
  const text = textOf(blocks);
  const originals: string[] = [];
  const outcome = await processSingleLegislationDocument(
    {
      sourceId,
      eli,
      title: "83/2012 Sb.",
      country: "AUT",
      language: "de",
      documentType: "act",
      status: "current",
      effectiveDate: "2021-01-01",
      version: { type: "unversioned" },
      origin: "live",
      fulltext: text,
      sections: [{ index: 0, type: "unknown", title: null, text }],
      ast: astOf(blocks),
      sourceUrl: "https://example.test/83",
      documentUrl: "https://example.test/83/text",
      metadata: {},
      sourceRaw: `<table><tr><td>${WORD}</td><td>21 %</td></tr></table>`,
      sourceRawContentType: "text/html",
      rawHash: "table-words",
    },
    transactionScopedDb(db),
    {
      corpus: { mode: "dual-write", write: writeCorpus },
      writeSourceRaw: async ({ data }) => {
        originals.push(String(data));
        return await Promise.resolve(TABLE_KEY);
      },
      textGaps: "served",
    },
  );
  expect(outcome.type).toBe("stored");
  expect(originals.join("")).toContain(WORD);
  // Stored as an act whose country has marks, read as one the resolver knows.
  await db
    .update(legislationDocuments)
    .set({ country: "CZE", language: "cs" })
    .where(eq(legislationDocuments.eli, eli));

  const [row] = await db
    .select()
    .from(legislationDocuments)
    .where(eq(legislationDocuments.eli, eli));
  const stored = row ?? panic("Missing act");
  expect(stored.sourceRawS3Key).toBe(TABLE_KEY);
  const searchRows = await db.select().from(legislationSearchDocuments);

  const roads = {
    "stored rows": [stored, searchRows],
    "search passages": chunkLegislationDocument({
      ast: astOf(blocks),
      fallbackText: stored.fulltext ?? "",
    }),
    page: await readPublicLegislationHandler(stored.id, legislationDb, "pages"),
    card: await readProvisionPreviewHandler({
      documentId: stored.id,
      anchor: "par_1",
      citedAnchor: LATER,
      asOf: DAY,
      legislationDb,
      today: () => DAY,
    }),
    provisions: await provisionsByTool(eli),
    history: await historyByTool(eli),
    "page history": await readProvisionHistoryHandler({
      documentId: stored.id,
      anchor: LATER,
      query: {},
      legislationDb,
      surface: "pages",
      today: () => DAY,
    }),
    citation: await resolveCzechLaw(
      { collection: "sb", year: "2012", number: "83", section: "§ 1 odst. 2" },
      { legislationDb, today: () => DAY },
    ),
    chat: fitPromptParts({
      maxChars: 50_000,
      parts: await activeActParts(stored.id),
      separator: "\n",
    }),
  };
  for (const [road, answer] of Object.entries(roads)) {
    const wire = JSON.stringify(answer, (_key, value: unknown) =>
      typeof value === "bigint" ? String(value) : value,
    );
    expect({ road, shows: wire.includes(WORD) }).toEqual({
      road,
      shows: false,
    });
    // The rest of the sentence proves the road answered for this act.
    expect({ road, answered: wire.includes("The rates are") }).toEqual({
      road,
      answered: true,
    });
    if (road !== "stored rows") {
      expect({ road, key: wire.includes(TABLE_KEY) }).toEqual({
        road,
        key: false,
      });
    }
  }
});
