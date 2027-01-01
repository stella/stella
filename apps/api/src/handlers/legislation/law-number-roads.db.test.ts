import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { plainTextOf, projectPlainText } from "@stll/legal-ast/document-ast";
import type { Block, Inline } from "@stll/legal-ast/document-ast";
import { drawPropertySamples } from "@stll/property-testing";

import type { SafeDb } from "@/api/db/safe-db";
import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { buildActiveStatuteSection } from "@/api/handlers/chat/chat-prompt";
import { resolveCzechLaw } from "@/api/handlers/legal-resolve/law";
import {
  resolveStatuteExpression,
  resolveStatuteWorkVersion,
} from "@/api/handlers/legislation/by-eli";
import { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import { readProvisionHistoryHandler } from "@/api/handlers/legislation/provision-history";
import { readProvisionPreviewHandler } from "@/api/handlers/legislation/provision-preview";
import { readLegislationProvisionVersions } from "@/api/handlers/legislation/provision-versions";
import { PREVIEW_BLOCK_MAX } from "@/api/handlers/legislation/reader-response";
import { listStatuteVersionsHandler } from "@/api/handlers/legislation/versions";
import { createSafeId } from "@/api/lib/branded-types";
import { readVersionBlocks } from "@/api/lib/legal-search/legislation-version-blocks";
import { statuteTermFields } from "@/api/lib/legal-search/statute-defined-terms";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import type {
  LegislationPublicReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { readCompatStatute } from "@/api/mcp/compat-corpus";
import { LEGISLATION_TOOL_SET } from "@/api/mcp/legislation-tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { wholeSections } from "@/api/tests/helpers/whole-prompt";
import { scriptAct } from "@/api/tests/inline-script-act";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * Two numbers the publisher sets apart (one raised, lowered, or a footnote
 * mark) never reach a reader or a model as one number, whichever road the
 * law's text takes.
 */

const ELI = "https://www.e-sbirka.cz/eli/cz/sb/2016/422";
const ANCHOR = "par_5a";
const SECTION_TITLE = "nadpis";
/** One pair stands in the heading, the others in blocks a card has room for. */
const PAIRS_SERVED_WHOLE = PREVIEW_BLOCK_MAX;

const text = (value: string): Inline => ({ type: "text", text: value });
const ATTACHED = {
  raised: (value: string): Inline => ({
    type: "superscript",
    children: [text(value)],
  }),
  lowered: (value: string): Inline => ({
    type: "subscript",
    children: [text(value)],
  }),
  note: (value: string): Inline => ({
    type: "superscript",
    role: "note-mark",
    children: [text(value)],
  }),
  linkedNote: (value: string): Inline => ({
    type: "link",
    href: `#note-${value}`,
    children: [{ type: "superscript", children: [text(value)] }],
  }),
} as const;
const STORED = {
  projected: (inlines: readonly Inline[]) => projectPlainText(inlines),
  // Rows stored before the loader recorded powers and indices.
  touching: plainTextOf,
} as const;

const numberPair = fc.record({
  base: fc.integer({ min: 1, max: 9999 }).map(String),
  attached: fc.oneof(
    fc.integer({ min: 1, max: 999 }).map(String),
    fc.integer({ min: 1, max: 99 }).map((decimals) => `0,${String(decimals)}`),
  ),
  place: fc.constantFrom("raised", "lowered", "note", "linkedNote"),
  stored: fc.constantFrom("projected", "touching"),
});
type NumberPair = typeof numberPair extends fc.Arbitrary<infer T> ? T : never;
type PlacedPair = { label: string; marker: string; pair: NumberPair };

/** A word of letters alone, so no digit of it can be read as the number's. */
const markerOf = (index: number): string =>
  `hodnota${String(index).replaceAll(/\d/gu, (digit) =>
    String.fromCodePoint(97 + Number(digit)),
  )}x`;
const runWith = (
  before: string,
  { marker, pair: { attached, base, place, stored } }: PlacedPair,
  after: string,
) => {
  const inlines = [
    text(`${before}${marker} ${base}`),
    ATTACHED[place](attached),
    ...(after === "" ? [] : [text(after)]),
  ];
  return { inlines, plainText: STORED[stored](inlines) };
};
const expectApart = (
  served: string,
  { label, marker, pair: { attached, base } }: PlacedPair,
) => {
  expect(served, label).toMatch(
    new RegExp(`${marker} ${base}[^\\d.,]{1,2}${attached}(?!\\d)`, "u"),
  );
};

const documentId = createSafeId<"legislationDocument">();
let client: Awaited<ReturnType<typeof createTestPglite>> | undefined;
let legislationDb: LegislationPublicReadDb;
let title: PlacedPair;
let wordings: PlacedPair[];
let blocks: Block[];

const context = asTestRaw<AuthorizedMcpRequestContext>({
  testDependencies: {
    resolveStatuteExpression: async (query, _db, surface) =>
      await resolveStatuteExpression(query, legislationDb, surface),
    resolveStatuteWorkVersion: async (query, _db, surface) =>
      await resolveStatuteWorkVersion(query, legislationDb, surface),
    readPublicLegislationHandler: async (id, _db, surface, options) =>
      await readPublicLegislationHandler(id, legislationDb, surface, options),
    listStatuteVersionsHandler: async (options) =>
      await listStatuteVersionsHandler({ ...options, legislationDb }),
    readProvisionHistoryHandler: async (options) =>
      await readProvisionHistoryHandler({ ...options, legislationDb }),
    readLegislationProvisionVersions: async (options) =>
      await readLegislationProvisionVersions({ ...options, legislationDb }),
    readVersionBlocks: async (options) =>
      await readVersionBlocks({ ...options, legislationDb }),
  } satisfies NonNullable<AuthorizedMcpRequestContext["testDependencies"]>,
});

// timeout: PGlite schema bootstrap loads the migrated test snapshot.
beforeAll(async () => {
  const samples = await drawPropertySamples(numberPair, {
    numRuns: PAIRS_SERVED_WHOLE,
  });
  // A longer nightly draw still has to fit one provision card.
  const [first, ...rest] = samples
    .slice(0, PAIRS_SERVED_WHOLE)
    .map(({ label, value }, index) => ({
      label,
      marker: index === 0 ? SECTION_TITLE : markerOf(index),
      pair: value,
    }));
  title = first ?? panic("A title was drawn");
  wordings = rest;
  blocks = [
    {
      type: "heading",
      id: ANCHOR,
      anchorId: ANCHOR,
      level: 1,
      ...runWith("§ 5a\n", title, ""),
    },
    ...wordings.map((wording, index): Block => ({
      type: "paragraph",
      id: `p${String(index)}`,
      anchorId: `${ANCHOR}-odst_${String(index + 1)}`,
      ...runWith("Platí ", wording, " jednotek."),
    })),
  ];

  client = await createTestPglite();
  const ownerDb = drizzle({ client });
  legislationDb = Object.assign(
    async <T>(read: (tx: LegislationReadTransaction) => Promise<T>) =>
      await withPublicLawReaderRole(
        ownerDb,
        async (tx) => await read(asTestRaw<LegislationReadTransaction>(tx)),
      ),
    legislationPublicReadDb,
  );
  const sourceId = createSafeId<"legislationSource">();
  await ownerDb.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "law-number-roads",
    name: "Law number roads",
  });
  await ownerDb.insert(legislationDocuments).values({
    id: documentId,
    sourceId,
    eli: ELI,
    slug: "422-2016-sb",
    title: "422/2016 Sb., vyhláška o radiační ochraně",
    documentType: "decree",
    country: "CZE",
    language: "cs",
    versionValidFrom: "2017-01-01",
    documentAst: { ...scriptAct, blocks },
  });
}, 120_000);

afterAll(async () => {
  await client?.close();
});

/**
 * Every road that hands over the whole provision, its heading included. A
 * search hit is an excerpt of the stored words and is not one of them.
 */
const ROADS: Readonly<Record<string, () => Promise<unknown>>> = {
  "provision card": async () =>
    await readProvisionPreviewHandler({
      documentId,
      anchor: ANCHOR,
      citedAnchor: undefined,
      asOf: null,
      legislationDb,
    }),
  "provision history": async () =>
    await readProvisionHistoryHandler({
      documentId,
      anchor: ANCHOR,
      query: {},
      legislationDb,
      surface: "pages",
    }),
  read_provision_history: async () =>
    await mcpToolHandler(
      LEGISLATION_TOOL_SET,
      "read_provision_history",
    )({
      context,
      args: { eli: ELI, anchor: ANCHOR },
    }),
  read_statute: async () =>
    await mcpToolHandler(
      LEGISLATION_TOOL_SET,
      "read_statute",
    )({ context, args: { eli: ELI } }),
  read_statute_provisions: async () =>
    await mcpToolHandler(
      LEGISLATION_TOOL_SET,
      "read_statute_provisions",
    )({
      context,
      args: { items: [{ eli: ELI, anchor: ANCHOR }] },
    }),
  fetch: async () => await readCompatStatute({ context, eli: ELI }),
  resolve_law_citation: async () =>
    await resolveCzechLaw(
      { collection: "sb", year: "2016", number: "422", section: "5a" },
      { legislationDb, today: () => "2026-01-01" },
    ),
  "the open law in the chat prompt": async () => {
    const section = await buildActiveStatuteSection({
      activeStatute: { documentId },
      legislationDb,
      organizationId: undefined,
      safeDb: asTestRaw<SafeDb>(() => panic("No tenant data is read")),
      userId: undefined,
    });
    return wholeSections(section.unwrap());
  },
};

test.each(Object.entries(ROADS))(
  "%s keeps two numbers of a law apart",
  async (road, read) => {
    const served = JSON.stringify(await read());
    for (const wording of wordings) {
      expectApart(served, wording);
    }
    if (road === "resolve_law_citation") {
      // It answers with the wording under the heading, never the heading.
      expect(served).not.toContain(SECTION_TITLE);
    } else {
      expectApart(served, title);
    }
  },
);

test("read_statute with a query keeps two numbers of a law apart", async () => {
  for (const wording of wordings) {
    const served = JSON.stringify(
      await mcpToolHandler(
        LEGISLATION_TOOL_SET,
        "read_statute",
      )({
        context,
        args: { eli: ELI, query: wording.marker },
      }),
    );
    expectApart(served, wording);
    expectApart(served, title);
  }
});

test("the headings that group a defined term's uses keep two numbers apart", () => {
  const definition = "Aktivita (dále jen „mez aktivity“).";
  const paragraph = (anchorId: string, value: string): Block => ({
    type: "paragraph",
    id: anchorId,
    anchorId,
    inlines: [text(value)],
    plainText: value,
  });
  const served = JSON.stringify(
    statuteTermFields({
      blocks: [
        {
          type: "heading",
          id: "part",
          anchorId: "cast_1",
          level: 1,
          ...runWith("ČÁST PRVNÍ\n", title, ""),
        },
        {
          type: "heading",
          id: "par_1",
          anchorId: "par_1",
          level: 2,
          inlines: [text("§ 1")],
          plainText: "§ 1",
        },
        paragraph("par_1-odst_1", definition),
        {
          type: "heading",
          id: "par_2",
          anchorId: "par_2",
          level: 2,
          inlines: [text("§ 2")],
          plainText: "§ 2",
        },
        paragraph("par_2-odst_1", "Mez aktivity se měří ročně."),
      ],
      language: "cs",
      provisionAnchor: "par_1",
      text: definition,
    }),
  );
  expectApart(served, title);
});
