import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import {
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_TOTAL_TYPE,
} from "@stll/api-contract/search";
import type { Block, DocumentAst, Inline } from "@stll/legal-ast/document-ast";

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
import { readLegislationProvisionVersions } from "@/api/handlers/legislation/provision-versions";
import type { searchLegislationHandler } from "@/api/handlers/legislation/search";
import { listStatuteVersionsHandler } from "@/api/handlers/legislation/versions";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { INLINE_SCRIPT_VERSION } from "@/api/lib/legal-search/legislation-ingestion-types";
import { inlineScriptWarning } from "@/api/lib/legal-search/legislation-inline-script";
import { readVersionBlocks } from "@/api/lib/legal-search/legislation-version-blocks";
import type {
  LegislationPublicReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { LEGAL_RESOLVE_TOOL_SET } from "@/api/mcp/legal-resolve-tools";
import { LEGISLATION_TOOL_SET } from "@/api/mcp/legislation-tools";
import type { MCP_PUBLIC_CORPUS_CLASS } from "@/api/mcp/static-tool-definitions";
import { isMcpEgressPlan } from "@/api/mcp/tool-types";
import type { McpToolResponse } from "@/api/mcp/tool-types";
import {
  isUnwordedValidationResult,
  serializeToolResult,
} from "@/api/mcp/tool-utils";
import { handleMcpToolCall } from "@/api/mcp/tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { wholeSections } from "@/api/tests/helpers/whole-prompt";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

/**
 * Every road on which a model gets a statute's words, each driven to the
 * subdivision beside the figure: the note is decided on the whole provision.
 */

const TODAY = "2026-10-30";
const SOURCE_URL = "https://example.test/sb/2012";

const text = (value: string): Inline => ({ type: "text", text: value });
const raised = (value: string): Inline => ({
  type: "superscript",
  children: [text(value)],
});

const ACTS = [
  {
    name: "power",
    number: "101",
    power: true,
    inlines: [text("Nejvýše 3 × 106 Bq a 25 m2.")],
    plainText: "Nejvýše 3 × 106 Bq a 25 m2.",
  },
  {
    name: "unit",
    number: "102",
    power: false,
    inlines: [text("Nejvýše 25 m2.")],
    plainText: "Nejvýše 25 m2.",
  },
  {
    name: "ordinary figures",
    number: "103",
    power: false,
    inlines: [text("Nejvýše 1023 Kč do 10 dnů.")],
    plainText: "Nejvýše 1023 Kč do 10 dnů.",
  },
  {
    name: "marked figures",
    number: "104",
    power: false,
    inlines: [text("Nejvýše 3 × 10"), raised("6"), text(" Bq.")],
    plainText: "Nejvýše 3 × 10^6 Bq.",
  },
] as const satisfies readonly {
  name: string;
  number: string;
  power: boolean;
  inlines: readonly Inline[];
  plainText: string;
}[];
type Act = (typeof ACTS)[number];

const eliOf = ({ number }: Act) =>
  `https://www.e-sbirka.cz/eli/cz/sb/2012/${number}`;
const IDS = new Map(
  ACTS.map(({ name }) => [name, createSafeId<"legislationDocument">()]),
);
const idOf = ({ name }: Act) => IDS.get(name) ?? panic(`No id for ${name}`);

const heading = (anchorId: string, title: string): Block => ({
  type: "heading",
  id: anchorId,
  anchorId,
  level: 3,
  plainText: title,
  inlines: [text(title)],
});

const astOf = ({ inlines, plainText }: Act): DocumentAst => ({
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
  blocks: [
    heading("par_1", "§ 1"),
    {
      type: "paragraph",
      id: "par_1-odst_1",
      anchorId: "par_1-odst_1",
      plainText: "Předmět úpravy.",
      inlines: [text("Předmět úpravy.")],
    },
    heading("par_2", "§ 2"),
    {
      type: "paragraph",
      id: "par_2-odst_1",
      anchorId: "par_2-odst_1",
      plainText: "Hodnotu stanoví úřad.",
      inlines: [text("Hodnotu stanoví úřad.")],
    },
    {
      type: "paragraph",
      id: "par_2-odst_2",
      anchorId: "par_2-odst_2",
      plainText,
      inlines: [...inlines],
    },
  ],
});

let client: Awaited<ReturnType<typeof createTestPglite>> | undefined;
let legislationDb: LegislationPublicReadDb;

// timeout: PGlite schema bootstrap loads the migrated test snapshot.
beforeAll(async () => {
  client = await createTestPglite();
  const db = drizzle({ client });
  legislationDb = asTestRaw<LegislationPublicReadDb>(
    async <T>(read: (tx: LegislationReadTransaction) => Promise<T>) =>
      await withPublicLawReaderRole(
        db,
        async (tx) => await read(asTestRaw<LegislationReadTransaction>(tx)),
      ),
  );
  const sourceId = createSafeId<"legislationSource">();
  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "figure-note-fixture",
    name: "Figure note fixture",
  });
  await db.insert(legislationDocuments).values(
    ACTS.map((act) => ({
      id: idOf(act),
      sourceId,
      eli: eliOf(act),
      title: `${act.number}/2012 Sb.`,
      country: "CZE",
      language: "cs",
      slug: `${act.number}-2012-sb`,
      status: "current" as const,
      versionValidFrom: "2014-01-01",
      sourceUrl: SOURCE_URL,
      documentAst: astOf(act),
    })),
  );
}, 120_000);

afterAll(async () => {
  await client?.close();
});

type Hit = {
  excerpt?: string;
  inlineScriptVersion?: typeof INLINE_SCRIPT_VERSION;
};

const contextFor = (
  act: Act,
  { excerpt = act.plainText, ...script }: Hit = {},
): AuthorizedMcpRequestContext => {
  const { safeDb, scopedDb } = createScopedDbMock(
    {},
    { visibleResources: { entity: [] } },
  );
  return authorizedMcpContextForTest({
    accessibleWorkspaceIds: [],
    accessibleWorkspaceIdSet: new Set(),
    accessibleWorkspaceStatusById: new Map(),
    accessibleWorkspaces: [],
    grantedScopes: [],
    memberRole: "owner",
    organizationId: toSafeId<"organization">("org_1"),
    recordAuditEvent: asTestRaw(async () => undefined),
    safeDb,
    scopedDb,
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
      resolveLawCitation: async ({ input }) =>
        await resolveCzechLaw(input, { legislationDb, today: () => TODAY }),
      // The index is another engine's; its answer is a snippet of the act.
      searchLegislationHandler: asTestRaw<typeof searchLegislationHandler>(
        async () => ({
          paginationOutcome: SEARCH_PAGINATION_COMPLETE,
          pageReach: SEARCH_PAGE_REACH.REACHED,
          items: [
            {
              documentId: idOf(act),
              effectiveDate: "2014-01-01",
              wordingCheck: "dated_wording",
              versionValidFrom: "2014-01-01",
              versionValidTo: null,
              eli: eliOf(act),
              country: "CZE",
              documentType: "act",
              headline: excerpt.replace("Nejvýše", "<mark>Nejvýše</mark>"),
              ...script,
              language: "cs",
              match: { type: "strict" },
              score: 1,
              slug: `${act.number}-2012-sb`,
              sourceUrl: SOURCE_URL,
              status: "current",
              title: `${act.number}/2012 Sb.`,
            },
          ],
          nextCursor: null,
          total: { type: SEARCH_TOTAL_TYPE.NOT_COUNTED },
        }),
      ),
    },
    userEmail: "standard@example.test",
    userId: toSafeId<"user">("user_1"),
  });
};

type Calls = (
  act: Act,
  context: AuthorizedMcpRequestContext,
) => Record<string, () => Promise<unknown>>;
type Road = { calls: Calls } | { withoutNote: string };

const DECISIONS = "a decision's words, or facts about decisions";

const answerIn = ({
  content,
  isError,
}: ReturnType<typeof serializeToolResult>): unknown => {
  const [first] = content;
  return first?.type === "text" && isError !== true
    ? JSON.parse(first.text)
    : panic("Expected a law answer", first);
};

const finished = (result: McpToolResponse): unknown =>
  isMcpEgressPlan(result) || isUnwordedValidationResult(result)
    ? panic("Expected a finished law read")
    : answerIn(serializeToolResult(result));

/** Total over the corpus tools: a new one needs its decision here. */
const ROADS: Record<keyof typeof MCP_PUBLIC_CORPUS_CLASS, Road> = {
  read_statute: {
    calls: (act, context) => ({
      text: async () =>
        finished(
          await mcpToolHandler(
            LEGISLATION_TOOL_SET,
            "read_statute",
          )({ context, args: { eli: eliOf(act) } }),
        ),
      "query matches": async () =>
        finished(
          await mcpToolHandler(
            LEGISLATION_TOOL_SET,
            "read_statute",
          )({ context, args: { eli: eliOf(act), query: "stanoví úřad" } }),
        ),
    }),
  },
  read_statute_provisions: {
    calls: (act, context) => ({
      provision: async () =>
        finished(
          await mcpToolHandler(
            LEGISLATION_TOOL_SET,
            "read_statute_provisions",
          )({
            context,
            args: { items: [{ eli: eliOf(act), anchor: "par_2" }] },
          }),
        ),
      subdivision: async () =>
        finished(
          await mcpToolHandler(
            LEGISLATION_TOOL_SET,
            "read_statute_provisions",
          )({
            context,
            args: { items: [{ eli: eliOf(act), anchor: "par_2-odst_1" }] },
          }),
        ),
    }),
  },
  read_provision_history: {
    calls: (act, context) => ({
      subdivision: async () =>
        finished(
          await mcpToolHandler(
            LEGISLATION_TOOL_SET,
            "read_provision_history",
          )({ context, args: { eli: eliOf(act), anchor: "par_2-odst_1" } }),
        ),
    }),
  },
  resolve_law_citation: {
    calls: ({ number }, context) => ({
      section: async () =>
        finished(
          await mcpToolHandler(
            LEGAL_RESOLVE_TOOL_SET,
            "resolve_law_citation",
          )({
            context,
            args: {
              country: "CZE",
              section: "2",
              source: { type: "citation", citation: `${number}/2012 Sb.` },
            },
          }),
        ),
    }),
  },
  search_legislation: {
    calls: (_act, context) => ({
      snippet: async () =>
        finished(
          await mcpToolHandler(
            LEGISLATION_TOOL_SET,
            "search_legislation",
          )({ context, args: { country: "CZE", query: "nejvýše" } }),
        ),
    }),
  },
  fetch: {
    // Its text is written on the way out, so it is asked as a client asks.
    calls: (act, context) => ({
      text: async () =>
        answerIn(
          await handleMcpToolCall({
            args: { id: `statute:${eliOf(act)}` },
            context,
            toolName: "fetch",
          }),
        ),
    }),
  },
  search: { withoutNote: "a statute hit is its title and links" },
  preview_cited_provision: {
    withoutNote: "a card for the person, not a model",
  },
  create_reader_annotation: { withoutNote: "the caller's own mark" },
  list_reader_annotations: { withoutNote: "the members' own marks" },
  search_guidance: { withoutNote: "guidance, not statutes" },
  read_guidance: { withoutNote: "guidance, not statutes" },
  search_case_law: { withoutNote: DECISIONS },
  preview_case_law_results: { withoutNote: DECISIONS },
  resolve_case_law_decision: { withoutNote: DECISIONS },
  case_law_coverage: { withoutNote: DECISIONS },
  read_case_law_decision: { withoutNote: DECISIONS },
  verify_quote: { withoutNote: DECISIONS },
  open_case_law_decision: { withoutNote: DECISIONS },
  read_case_law_decision_blocks: { withoutNote: DECISIONS },
  list_case_law_courts: { withoutNote: DECISIONS },
  read_case_law_citations: { withoutNote: DECISIONS },
};

const noteFor = (
  { power }: Pick<Act, "power">,
  sourceUrl: string | null,
): string =>
  inlineScriptWarning({ powerOnLine: power, sourceUrl }).inlineScriptWarning ??
  panic("A wording without a script reading carries a note");

const notesIn = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.flatMap(notesIn);
  }
  return typeof value === "object" && value !== null
    ? Object.entries(value).flatMap(([key, held]) =>
        key === "inlineScriptWarning" ? [String(held)] : notesIn(held),
      )
    : [];
};

describe.each(ACTS)("an act with $name", (act) => {
  const calls = Object.entries(ROADS).flatMap(([toolName, road]) =>
    "calls" in road
      ? Object.entries(road.calls(act, contextFor(act))).map(([part, ask]) => ({
          ask,
          part,
          toolName,
        }))
      : [],
  );

  test.each(calls)("$toolName, $part", async ({ ask }) => {
    const answer = await ask();
    expect(JSON.stringify(answer)).toContain(`2012/${act.number}`);
    expect(notesIn(answer)).toEqual([noteFor(act, SOURCE_URL)]);
  });

  test("the open act in the chat prompt", async () => {
    const section = await buildActiveStatuteSection({
      activeStatute: { documentId: idOf(act) },
      legislationDb,
      organizationId: undefined,
      userId: undefined,
      safeDb: asTestRaw<SafeDb>(() => panic("No marks are read")),
    });
    const prompt = wholeSections(section.unwrap());
    expect(prompt).toContain("Hodnotu stanoví úřad.");
    expect(prompt).toContain(
      `${noteFor(act, null)}\nOfficial text: ${SOURCE_URL}\n`,
    );
  });
});

describe("a search excerpt, cut from a copy that marks no figure", () => {
  const [act] = ACTS;

  test.each([
    { excerpt: "Nejvýše 3 × 106 Bq.", figure: "a raised 6", power: true },
    { excerpt: "Nejvýše 103 kusů.", figure: "a lowered 3", power: false },
  ])(
    "$figure: the hit says so, also of a wording that marks it",
    async ({ excerpt, power }) => {
      const answer = finished(
        await mcpToolHandler(
          LEGISLATION_TOOL_SET,
          "search_legislation",
        )({
          context: contextFor(act, {
            excerpt,
            inlineScriptVersion: INLINE_SCRIPT_VERSION,
          }),
          args: { country: "CZE", query: "nejvýše" },
        }),
      );
      expect(JSON.stringify(answer)).toContain(excerpt);
      expect(notesIn(answer)).toEqual([noteFor({ power }, SOURCE_URL)]);
    },
  );
});
