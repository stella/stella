import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";

import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { resolveCzechLaw } from "@/api/handlers/legal-resolve/law";
import { resolveStatuteExpression } from "@/api/handlers/legislation/by-eli";
import { readProvisionPreviewHandler } from "@/api/handlers/legislation/provision-preview";
import { readLegislationProvisionVersions } from "@/api/handlers/legislation/provision-versions";
import { createSafeId } from "@/api/lib/branded-types";
import { readVersionBlocks } from "@/api/lib/legal-search/legislation-version-blocks";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { DECISION_READER_TOOL_SET } from "@/api/mcp/decision-reader-tools";
import { LEGISLATION_TOOL_SET } from "@/api/mcp/legislation-tools";
import { isMcpEgressPlan } from "@/api/mcp/tool-types";
import { serializeToolResult } from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * One consolidation prints § 65 as it reads until a change and as it reads
 * from it. Whoever reads it by number, the text and the link name one wording.
 */

const CHANGE = "2027-04-01";
const VALID_FROM = "2021-01-01";

const paragraph = (anchorId: string, text: string): Block => ({
  type: "paragraph",
  id: `block-${anchorId}`,
  anchorId,
  inlines: [{ type: "text", text }],
  plainText: text,
});

const wording = (
  anchorId: string,
  type: "until" | "from",
  text: string,
  number = "65",
): Block[] => [
  {
    type: "heading",
    id: `block-${anchorId}`,
    anchorId,
    level: 2,
    inlines: [{ type: "text", text: `§ ${number}` }],
    plainText: `§ ${number}`,
    wording: { type, date: CHANGE },
  },
  paragraph(`${anchorId}-odst_1`, text),
];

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

const ACTS = [
  {
    order: "the ending wording first",
    number: "93",
    old: "par_65",
    coming: "par_65~2",
  },
  {
    order: "the coming wording first",
    number: "94",
    old: "par_65~2",
    coming: "par_65",
  },
].map((act) => ({
  ...act,
  id: createSafeId<"legislationDocument">(),
  eli: `https://www.e-sbirka.cz/eli/cz/sb/2012/${act.number}`,
}));

const CASES = ACTS.flatMap((act) => [
  { ...act, day: "2027-03-31", anchor: act.old, text: "(1) Old wording." },
  { ...act, day: CHANGE, anchor: act.coming, text: "(1) New wording." },
  { ...act, day: "2027-04-02", anchor: act.coming, text: "(1) New wording." },
]);

let client: Awaited<ReturnType<typeof createTestPglite>> | undefined;
let legislationDb: LegislationReadDb;

// timeout: PGlite schema bootstrap loads the migrated test snapshot.
beforeAll(async () => {
  client = await createTestPglite();
  const db = drizzle({ client });
  legislationDb = async (read) =>
    await withPublicLawReaderRole(
      db,
      async (tx) => await read(asTestRaw<LegislationReadTransaction>(tx)),
    );
  const sourceId = createSafeId<"legislationSource">();
  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "wording-on-day",
    name: "Wording on a day fixture",
  });
  await db.insert(legislationDocuments).values(
    ACTS.map(({ id, eli, number, old, coming }) => {
      const wordings = [
        { anchorId: old, blocks: wording(old, "until", "(1) Old wording.") },
        {
          anchorId: coming,
          blocks: wording(coming, "from", "(1) New wording."),
        },
      ].toSorted((left, right) => left.anchorId.length - right.anchorId.length);
      return {
        id,
        sourceId,
        eli,
        title: `${number}/2012 Sb.`,
        slug: `${number}-2012-sb`,
        country: "CZE",
        language: "cs",
        versionValidFrom: VALID_FROM,
        documentAst: astOf([
          ...wordings.flatMap(({ blocks }) => blocks),
          // Only the ending wording of § 66 has a second subsection.
          ...wording("par_66", "until", "(1) Old rule.", "66"),
          paragraph("par_66-odst_2", "(2) Old exception."),
          ...wording("par_66~2", "from", "(1) New rule.", "66"),
          // § 67 states only when it begins.
          ...wording("par_67", "from", "(1) Coming rule.", "67"),
        ]),
      };
    }),
  );
}, 120_000);

afterAll(async () => {
  await client?.close();
});

const readProvisions = mcpToolHandler(
  LEGISLATION_TOOL_SET,
  "read_statute_provisions",
);

const toolRead = async (item: {
  eli: string;
  anchor: string;
  as_of: string;
}): Promise<unknown> => {
  const testDependencies = {
    resolveStatuteExpression: async (query, _db, surface) =>
      await resolveStatuteExpression(query, legislationDb, surface),
    readLegislationProvisionVersions: async (options) =>
      await readLegislationProvisionVersions({ ...options, legislationDb }),
    readVersionBlocks: async (options) =>
      await readVersionBlocks({ ...options, legislationDb }),
  } satisfies NonNullable<AuthorizedMcpRequestContext["testDependencies"]>;
  const result = await readProvisions({
    context: asTestRaw<AuthorizedMcpRequestContext>({ testDependencies }),
    args: { items: [item] },
  });
  if (isMcpEgressPlan(result)) {
    return panic("Expected a finished provision read");
  }
  const content = serializeToolResult(result).content.at(0);
  return content?.type === "text"
    ? JSON.parse(content.text)
    : panic("Missing provision answer");
};

const previewProvision = mcpToolHandler(
  DECISION_READER_TOOL_SET,
  "preview_cited_provision",
);

const toolPreview = async (provision: {
  document_id: string;
  anchor: string;
  cited_anchor?: string;
  as_of?: string;
}): Promise<unknown> => {
  const testDependencies = {
    readProvisionPreviewHandler: async (options) =>
      await readProvisionPreviewHandler({
        ...options,
        legislationDb,
        today: () => VALID_FROM,
      }),
  } satisfies NonNullable<AuthorizedMcpRequestContext["testDependencies"]>;
  const result = await previewProvision({
    context: asTestRaw<AuthorizedMcpRequestContext>({ testDependencies }),
    args: { provision },
  });
  return isMcpEgressPlan(result) || result.status !== "success"
    ? panic("Expected a provision preview")
    : result.data;
};

describe("a provision printed in two wordings, read by its number", () => {
  test.each(CASES)(
    "the provision tool on $day, $order",
    async ({ eli, day, anchor, text }) => {
      expect(
        await toolRead({ eli, anchor: "par_65-odst_1", as_of: day }),
      ).toMatchObject({
        items: [
          {
            status: "found",
            text,
            url: expect.stringMatching(new RegExp(`#${anchor}-odst_1$`, "u")),
          },
        ],
      });
    },
  );

  test.each(CASES)(
    "a citation resolved on $day, $order",
    async ({ number, day, anchor, text }) => {
      const answer = await resolveCzechLaw(
        {
          collection: "sb",
          year: "2012",
          number,
          section: "§ 65 odst. 1",
          asOf: day,
        },
        { legislationDb, today: () => VALID_FROM },
      );
      expect(answer).toMatchObject({
        status: "resolved",
        document: {
          readerUrl: expect.stringMatching(
            new RegExp(`#${anchor}-odst_1$`, "u"),
          ),
          blocks: [expect.objectContaining({ text })],
        },
      });
    },
  );
});

describe("a cited provision previewed on a day", () => {
  test.each(CASES)(
    "shows the wording of $day, $order",
    async ({ id, day, anchor, text }) => {
      const cited = `${anchor}-odst_1`;
      expect(
        await toolPreview({
          document_id: id,
          anchor: "par_65",
          cited_anchor: "par_65-odst_1",
          as_of: day,
        }),
      ).toMatchObject({
        anchorId: anchor,
        citedAnchorId: cited,
        wordingOnDay: { status: "dated", date: CHANGE },
        blocks: [{ anchorId: cited, text }],
        url: expect.stringMatching(
          new RegExp(`\\?wordingDay=${day}#${cited}$`, "u"),
        ),
      });
    },
  );

  test("a day left out is read as today", async () => {
    for (const { id, old } of ACTS) {
      expect(
        await toolPreview({ document_id: id, anchor: "par_65" }),
      ).toMatchObject({ anchorId: old });
    }
  });
});

describe("a subdivision only the ending wording has", () => {
  test.each(ACTS)(
    "is absent from the day of the change, $order",
    async (act) => {
      const readOn = async (day: string) =>
        await toolRead({ eli: act.eli, anchor: "par_66-odst_2", as_of: day });
      expect(await readOn("2027-03-31")).toMatchObject({
        items: [{ status: "found", text: "(2) Old exception." }],
      });
      const after = await readOn(CHANGE);
      expect(after).toMatchObject({ items: [{ anchor: "par_66-odst_2" }] });
      expect(after).not.toMatchObject({ items: [{ status: "found" }] });

      // The card shows the provision as it reads then, and names no part of it.
      expect(
        await toolPreview({
          document_id: act.id,
          anchor: "par_66",
          cited_anchor: "par_66-odst_2",
          as_of: CHANGE,
        }),
      ).toMatchObject({
        anchorId: "par_66~2",
        citedAnchorId: null,
        url: expect.stringMatching(/#par_66~2$/u),
      });
    },
  );
});

describe("a provision with no wording determined for the day", () => {
  const BEFORE = "2027-03-31";
  const outcome = { reason: "before_first_wording" };

  test("is listed with its dates by the provision tool", async () => {
    for (const { eli } of ACTS) {
      const answer = await toolRead({ eli, anchor: "par_67", as_of: BEFORE });
      expect(answer).toMatchObject({
        items: [{ ...outcome, message: expect.stringContaining(CHANGE) }],
      });
      expect(answer).not.toMatchObject({ items: [{ status: "found" }] });
    }
  });

  test("is previewed as every wording with its date", async () => {
    for (const { id } of ACTS) {
      expect(
        await toolPreview({
          document_id: id,
          anchor: "par_67",
          as_of: BEFORE,
        }),
      ).toMatchObject({
        wordingOnDay: {
          ...outcome,
          status: "undetermined",
          printed: [{ anchorId: "par_67", type: "from", date: CHANGE }],
        },
        blocks: [{ text: "(1) Coming rule." }],
      });
    }
  });

  test("resolves no citation", async () => {
    for (const { number } of ACTS) {
      expect(
        await resolveCzechLaw(
          {
            collection: "sb",
            year: "2012",
            number,
            section: "§ 67",
            asOf: BEFORE,
          },
          { legislationDb, today: () => VALID_FROM },
        ),
      ).toMatchObject({ status: "not_found", ...outcome });
    }
  });
});
