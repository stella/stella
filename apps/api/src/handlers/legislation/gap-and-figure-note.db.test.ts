import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import { plainTextOf } from "@stll/legal-ast/document-ast";
import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import type { Inline } from "@stll/legal-ast/inline";
import { textGapInline } from "@stll/legal-ast/text-gap";

import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { buildActiveStatuteSection } from "@/api/handlers/chat/chat-prompt";
import { resolveCzechLaw } from "@/api/handlers/legal-resolve/law";
import {
  resolveStatuteExpression,
  resolveStatuteWorkVersion,
} from "@/api/handlers/legislation/by-eli";
import { readLegislationProvisionVersions } from "@/api/handlers/legislation/provision-versions";
import { createSafeId } from "@/api/lib/branded-types";
import { inlineScriptWarning } from "@/api/lib/legal-search/legislation-inline-script";
import { readVersionBlocks } from "@/api/lib/legal-search/legislation-version-blocks";
import {
  describeTextGaps,
  gapMarker,
} from "@/api/lib/legal-search/statute-text-gaps";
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
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { wholeSections } from "@/api/tests/helpers/whole-prompt";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * One paragraph that lacks a formula and prints a power on the line: each road
 * says both, and the open act says them before its text, the gap first.
 */

const DAY = "2027-01-05";
const LATER = "par_1-odst_2";
const words = (text: string): Inline => ({ type: "text", text });

const block = (
  type: "heading" | "paragraph",
  anchorId: string,
  ...inlines: Inline[]
): Block => {
  const shared = {
    id: anchorId,
    anchorId,
    inlines,
    plainText: plainTextOf(inlines),
  };
  return type === "heading"
    ? { type, level: 2, ...shared }
    : { type, ...shared };
};

const ACT = {
  id: createSafeId<"legislationDocument">(),
  eli: "https://www.e-sbirka.cz/eli/cz/sb/2012/83",
  blocks: [
    block("heading", "par_1", words("§ 1")),
    block("paragraph", "par_1-odst_1", words("(1) První pravidlo.")),
    block(
      "paragraph",
      LATER,
      words("(2) Nejvýše 3 × 106 Bq podle vzorce "),
      textGapInline({ kind: "formula" }),
      words("."),
    ),
  ],
};
const FORMULA = gapMarker({ kind: "formula" });
const SERVED = `(2) Nejvýše 3 × 106 Bq podle vzorce ${FORMULA}.`;
const FIGURES = inlineScriptWarning({
  powerOnLine: true,
  sourceUrl: ACT.eli,
});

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
    adapterKey: "gap-and-figure",
    name: "Gap and figure fixture",
    descriptor: {
      license: "public-domain",
      attribution: "Test fixture",
      allowsRedistribution: true,
      allowsDerivedAi: true,
    },
  });
  await db.insert(legislationDocuments).values({
    id: ACT.id,
    sourceId,
    eli: ACT.eli,
    title: "83/2012 Sb.",
    slug: "83-2012-sb",
    country: "CZE",
    language: "cs",
    sourceUrl: ACT.eli,
    versionValidFrom: "2021-01-01",
    fulltext: ACT.blocks.map(({ plainText }) => plainText).join("\n"),
    documentAst: astOf(ACT.blocks),
  });
}, 120_000);

afterAll(async () => {
  await client?.close();
});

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

test("the provision tool states the gap and the figure beside the text", async () => {
  const answer: unknown = JSON.parse(await provisionsByTool(ACT.eli));
  expect(answer).toMatchObject({
    items: [
      {
        status: "found",
        text: SERVED,
        textComplete: false,
        textGaps: { places: [{ kind: "formula" }] },
      },
    ],
  });
  expect(JSON.stringify(answer)).toContain("a power may stand on the line");
});

test("the answer to a citation states both", async () => {
  const answer = await resolveCzechLaw(
    { collection: "sb", year: "2012", number: "83", section: "§ 1 odst. 2" },
    { legislationDb, today: () => DAY },
  );
  expect(answer).toMatchObject({
    document: {
      ...FIGURES,
      blocks: [{ text: SERVED, textComplete: false }],
    },
  });
});

test("the open act says what is missing, then the figure, then its text", async () => {
  const parts = (
    await buildActiveStatuteSection({
      activeStatute: { documentId: ACT.id },
      legislationDb: asTestRaw<LegislationPublicReadDb>(legislationDb),
      organizationId: undefined,
      userId: undefined,
      safeDb: asTestRaw(() => panic("No tenant read expected")),
    })
  ).unwrap();
  const prompt = wholeSections(parts);
  const places = [
    describeTextGaps({ here: 1, elsewhere: 0 }),
    inlineScriptWarning({ powerOnLine: true }).inlineScriptWarning ??
      panic("Missing note"),
    SERVED,
  ].map((part) => prompt.indexOf(part));
  expect(places).not.toContain(-1);
  expect(places).toEqual(places.toSorted((a, b) => a - b));
});
