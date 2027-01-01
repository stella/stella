import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_TOTAL_TYPE,
} from "@stll/api-contract/search";
import type { Block, DocumentAst, Inline } from "@stll/legal-ast/document-ast";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import { legislationDocuments, legislationSources } from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
} from "@/api/db/scoped";
import { buildActiveStatuteSection } from "@/api/handlers/chat/chat-prompt";
import { resolveAnnotationTarget } from "@/api/handlers/legal-reader/annotations/document-blocks";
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
import type { SafeId } from "@/api/lib/branded-types";
import { WithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-projection";
import { INLINE_SCRIPT_VERSION } from "@/api/lib/legal-search/legislation-ingestion-types";
import { inlineScriptWarning } from "@/api/lib/legal-search/legislation-inline-script";
import { readVersionBlocks } from "@/api/lib/legal-search/legislation-version-blocks";
import { createReaderAnnotationHandler } from "@/api/lib/legal-search/reader-annotations/create";
import { PUBLIC_LAW_ANNOTATION_PLACEMENT } from "@/api/lib/legal-search/reader-annotations/target";
import type {
  LegislationPublicReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { MCP_ALL_RESOURCE_SCOPES } from "@/api/mcp/constants";
import { LEGAL_RESOLVE_TOOL_SET } from "@/api/mcp/legal-resolve-tools";
import { LEGISLATION_TOOL_SET } from "@/api/mcp/legislation-tools";
import type { MCP_PUBLIC_CORPUS_CLASS } from "@/api/mcp/static-tool-definitions";
import { TOOL_CONFIRMATION } from "@/api/mcp/tool-confirmation";
import { isMcpEgressPlan } from "@/api/mcp/tool-types";
import type { McpToolResponse } from "@/api/mcp/tool-types";
import {
  isUnwordedValidationResult,
  serializeToolResult,
} from "@/api/mcp/tool-utils";
import { handleMcpToolCall } from "@/api/mcp/tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { wholeSections } from "@/api/tests/helpers/whole-prompt";
import { withPublicLawReaderRole } from "@/api/tests/pglite-test-db";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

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
type Act = { name: string; number: string; plainText: string };

const eliOf = ({ number }: Pick<Act, "number">) =>
  `https://www.e-sbirka.cz/eli/cz/sb/2012/${number}`;

const heading = (anchorId: string, title: string, level: 2 | 3 = 3): Block => ({
  type: "heading",
  id: anchorId,
  anchorId,
  level,
  plainText: title,
  inlines: [text(title)],
});

const paragraph = (
  anchorId: string,
  plainText: string,
  inlines: readonly Inline[] = [text(plainText)],
): Block => ({
  type: "paragraph",
  id: anchorId,
  anchorId,
  plainText,
  inlines: [...inlines],
});

const POWER = "Nejvýše 3 × 106 Bq.";
/** More than one window of a text read holds, without a figure. */
const LONG = "Správce vede evidenci. ".repeat(500).trim();

/** Acts whose only power stands where a read could pass it by; the last has none. */
const PLACED = [
  {
    name: "its provision's own heading",
    number: "201",
    plainText: POWER,
    blocks: [
      heading("par_2", `§ 2 ${POWER}`),
      paragraph("par_2-odst_1", "Hodnotu stanoví úřad."),
    ],
    fulltext: null,
  },
  {
    name: "the heading of its part",
    number: "202",
    plainText: POWER,
    blocks: [
      heading("cast_1", `Část první: ${POWER}`, 2),
      heading("par_2", "§ 2"),
      paragraph("par_2-odst_1", "Hodnotu stanoví úřad."),
    ],
    fulltext: null,
  },
  {
    name: "a heading past the first window",
    number: "203",
    plainText: POWER,
    blocks: [
      heading("par_1", "§ 1"),
      paragraph("par_1-odst_1", LONG),
      heading("par_2", `§ 2 ${POWER}`),
      paragraph("par_2-odst_1", "Hodnotu stanoví úřad."),
    ],
    fulltext: null,
  },
  {
    name: "a paragraph past the first window",
    number: "204",
    plainText: POWER,
    blocks: [
      heading("par_1", "§ 1"),
      paragraph("par_1-odst_1", LONG),
      heading("par_2", "§ 2"),
      paragraph("par_2-odst_1", POWER),
    ],
    fulltext: null,
  },
  {
    name: "a text without structure",
    number: "205",
    plainText: POWER,
    blocks: null,
    fulltext: POWER,
  },
  {
    name: "the clipped end of a text without structure",
    number: "206",
    plainText: POWER,
    blocks: null,
    fulltext: `${LONG} ${LONG} ${LONG} ${POWER}`,
  },
  {
    name: "a heading of an act whose text is withheld",
    number: "207",
    plainText: POWER,
    blocks: [
      heading("par_2", `§ 2 ${POWER}`),
      paragraph("par_2-odst_1", "Hodnotu stanoví úřad."),
    ],
    fulltext: null,
  },
  {
    name: "a table of its provision",
    number: "209",
    plainText: POWER,
    blocks: [
      heading("par_2", "§ 2"),
      {
        type: "table",
        id: "tab_1",
        anchorId: "tab_1",
        plainText: `Cesium 137\t${POWER}`,
        rows: [
          ["Cesium 137", POWER].map((words) => ({
            inlines: [text(words)],
            plainText: words,
          })),
        ],
      },
    ],
    fulltext: null,
  },
  {
    name: "no provision at all",
    number: "208",
    plainText: "Hodnotu stanoví úřad.",
    blocks: [
      heading("par_2", "§ 2"),
      paragraph("par_2-odst_1", "Hodnotu stanoví úřad."),
    ],
    fulltext: null,
  },
] as const satisfies readonly (Act & {
  blocks: readonly Block[] | null;
  fulltext: string | null;
})[];
const placedIn = (name: (typeof PLACED)[number]["name"]) =>
  PLACED.find((act) => act.name === name) ?? panic(`No act named ${name}`);

const IDS = new Map<string, SafeId<"legislationDocument">>(
  [...ACTS, ...PLACED].map(({ name }) => [
    name,
    createSafeId<"legislationDocument">(),
  ]),
);
const idOf = ({ name }: Pick<Act, "name">) =>
  IDS.get(name) ?? panic(`No id for ${name}`);

const astOf = (blocks: readonly Block[]): DocumentAst => ({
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
  blocks: [...blocks],
});

const blocksOf = ({ inlines, plainText }: (typeof ACTS)[number]) => [
  heading("par_1", "§ 1"),
  paragraph("par_1-odst_1", "Předmět úpravy."),
  heading("par_2", "§ 2"),
  paragraph("par_2-odst_1", "Hodnotu stanoví úřad."),
  paragraph("par_2-odst_2", plainText, inlines),
];

let db: TestDatabase;
let legislationDb: LegislationPublicReadDb;
const reader = {
  organizationId: mintAuthProviderId<"organization">(),
  userId: mintAuthProviderId<"user">(),
};

const documentOf = (act: Act, sourceId: SafeId<"legislationSource">) => ({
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
});

// timeout: PGlite schema bootstrap loads the migrated test snapshot.
beforeAll(async () => {
  db = await getTestDb();
  legislationDb = asTestRaw<LegislationPublicReadDb>(
    async <T>(read: (tx: LegislationReadTransaction) => Promise<T>) =>
      await withPublicLawReaderRole(
        db,
        async (tx) => await read(asTestRaw<LegislationReadTransaction>(tx)),
      ),
  );
  const sourceId = createSafeId<"legislationSource">();
  const withheldSourceId = createSafeId<"legislationSource">();
  await db.insert(legislationSources).values([
    {
      id: sourceId,
      adapterKey: "figure-note-fixture",
      name: "Figure note fixture",
    },
    {
      id: withheldSourceId,
      adapterKey: "figure-note-withheld-fixture",
      name: "Figure note fixture without AI use",
      descriptor: {
        license: "restricted",
        attribution: null,
        allowsRedistribution: true,
        allowsDerivedAi: false,
      },
    },
  ]);
  const withheld = placedIn("a heading of an act whose text is withheld");
  await db.insert(legislationDocuments).values([
    ...ACTS.map((act) => ({
      ...documentOf(act, sourceId),
      documentAst: astOf(blocksOf(act)),
    })),
    ...PLACED.map((act) => ({
      ...documentOf(act, act === withheld ? withheldSourceId : sourceId),
      documentAst: act.blocks === null ? null : astOf(act.blocks),
      fulltext: act.fulltext,
    })),
  ]);
  const { organizationId, userId } = reader;
  await db
    .insert(user)
    .values({ id: userId, name: "Reader", email: `${userId}@example.test` });
  await db.insert(organization).values({
    id: organizationId,
    name: "Firm",
    slug: `firm-${organizationId}`,
    createdAt: new Date(TODAY),
  });
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "owner",
    createdAt: new Date(TODAY),
  });
}, 120_000);

afterAll(async () => {
  await releaseTestDb();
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

const readerDb = () =>
  asTestRaw<SafeDb>(
    createMembershipSafeDb(db, { ...reader, serverValidatedWorkspaceIds: [] }),
  );

/** A member's own request: their marks are theirs, in the real database. */
const readerContext = (act: Act): AuthorizedMcpRequestContext => {
  const context = contextFor(act);
  return {
    ...context,
    ...reader,
    grantedScopes: MCP_ALL_RESOURCE_SCOPES,
    safeDb: readerDb(),
    scopedDb: driverScopedDb(
      createMembershipScopedDb(db, {
        ...reader,
        serverValidatedWorkspaceIds: [],
      }),
    ),
    toolConfirmation: TOOL_CONFIRMATION.caller,
    testDependencies: {
      ...context.testDependencies,
      readWithdrawnCopies: async () =>
        await Promise.resolve(
          new WithdrawnCopyProjection([], "Withdrawn by publisher"),
        ),
      resolveAnnotationTarget: async (target) =>
        await resolveAnnotationTarget(target, { legislationDb }),
    },
  };
};

const markTarget = (act: Act) => ({
  target_type: "statute" as const,
  target_id: idOf(act),
});

const markOn = async (act: Act, passage: { anchor: string; quote: string }) =>
  answerIn(
    await handleMcpToolCall({
      mode: "advanced",
      toolName: "create_reader_annotation",
      context: readerContext(act),
      args: {
        ...markTarget(act),
        mark: { kind: "highlight" },
        passages: [passage],
      },
    }),
  );

const marksOf = async (act: Act) =>
  answerIn(
    await handleMcpToolCall({
      mode: "advanced",
      toolName: "list_reader_annotations",
      context: readerContext(act),
      args: markTarget(act),
    }),
  );

/** A mark saved in the reader on words the act's text no longer places. */
const markedEarlier = async (act: Act, quote: string) => {
  const saved = await Result.gen(() =>
    createReaderAnnotationHandler({
      ...reader,
      body: {
        targetType: "statute",
        targetId: idOf(act),
        kind: "highlight",
        color: "yellow",
        style: "highlight",
        spans: [
          {
            blockAnchorId: "par_9",
            startOffset: 0,
            endOffset: quote.length,
            quote,
            quotePrefix: "",
            quoteSuffix: "",
          },
        ],
      },
      placement: PUBLIC_LAW_ANNOTATION_PLACEMENT,
      recordAuditEvent: async () => await Promise.resolve(),
      replayIdentity: "spans",
      safeDb: readerDb(),
    }),
  );
  saved.unwrap("saved mark");
};

type Calls = (
  act: Act,
  context: AuthorizedMcpRequestContext,
) => Record<string, () => Promise<unknown>>;
type Road = { calls: Calls } | { withoutNote: string };

/** Beside the figure, in the same provision. */
const MARKED = { anchor: "par_2-odst_1", quote: "Hodnotu stanoví" };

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
  create_reader_annotation: {
    calls: (act) => ({ mark: async () => await markOn(act, MARKED) }),
  },
  list_reader_annotations: {
    calls: (act) => ({
      marks: async () => {
        await markOn(act, MARKED);
        return await marksOf(act);
      },
    }),
  },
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
  { power }: { power: boolean },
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

  test.each(calls)("$toolName, $part", async ({ ask, toolName }) => {
    const answer = await ask();
    // An answer on marks quotes them and does not name the act.
    expect(JSON.stringify(answer)).toContain(
      toolName.includes("reader_annotation")
        ? MARKED.quote
        : `2012/${act.number}`,
    );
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

const statuteOf = async (act: Act, args: Record<string, string> = {}) =>
  finished(
    await mcpToolHandler(
      LEGISLATION_TOOL_SET,
      "read_statute",
    )({ context: contextFor(act), args: { eli: eliOf(act), ...args } }),
  );
const fetched = async (act: Act, args: Record<string, string> = {}) =>
  answerIn(
    await handleMcpToolCall({
      args: { id: `statute:${eliOf(act)}`, ...args },
      context: contextFor(act),
      toolName: "fetch",
    }),
  );
const provisionOf = async (act: Act) =>
  finished(
    await mcpToolHandler(
      LEGISLATION_TOOL_SET,
      "read_statute_provisions",
    )({
      context: contextFor(act),
      args: { items: [{ eli: eliOf(act), anchor: "par_2-odst_1" }] },
    }),
  );
const historyOf = async (act: Act) =>
  finished(
    await mcpToolHandler(
      LEGISLATION_TOOL_SET,
      "read_provision_history",
    )({
      context: contextFor(act),
      args: { eli: eliOf(act), anchor: "par_2-odst_1" },
    }),
  );
const resolved = async (act: Act, section: { section?: string } = {}) =>
  finished(
    await mcpToolHandler(
      LEGAL_RESOLVE_TOOL_SET,
      "resolve_law_citation",
    )({
      context: contextFor(act),
      args: {
        country: "CZE",
        ...section,
        source: { type: "citation", citation: `${act.number}/2012 Sb.` },
      },
    }),
  );
const STRONG = noteFor({ power: true }, SOURCE_URL);
const GENERAL = noteFor({ power: false }, SOURCE_URL);

describe("a power that stands only in", () => {
  const own = placedIn("its provision's own heading");
  const part = placedIn("the heading of its part");
  const laterHeading = placedIn("a heading past the first window");
  const flat = placedIn("a text without structure");
  const withheld = placedIn("a heading of an act whose text is withheld");
  const query = { query: "stanoví úřad" };

  test.each([
    { ask: async () => await statuteOf(own, query), road: "query", act: own },
    { ask: async () => await provisionOf(own), road: "provision", act: own },
    { ask: async () => await historyOf(own), road: "history", act: own },
    {
      ask: async () => await resolved(own, { section: "2" }),
      road: "citation",
      act: own,
    },
    { ask: async () => await statuteOf(part, query), road: "query", act: part },
    { ask: async () => await provisionOf(part), road: "provision", act: part },
    // Only the outline shows the heading.
    {
      ask: async () => await statuteOf(laterHeading),
      road: "outline",
      act: laterHeading,
    },
    { ask: async () => await statuteOf(flat), road: "text", act: flat },
    { ask: async () => await fetched(flat), road: "fetch", act: flat },
    {
      ask: async () => await statuteOf(withheld),
      road: "outline",
      act: withheld,
    },
    {
      ask: async () => await statuteOf(withheld, query),
      road: "query",
      act: withheld,
    },
  ])("$act.name: $road", async ({ ask }) => {
    expect(notesIn(await ask())).toEqual([STRONG]);
  });

  test.each([{}, { section: "2" }])(
    "a text without structure: a citation (%j) brings no words of it, so no note",
    async (section) => {
      const answer = await resolved(flat, section);
      expect(JSON.stringify(answer)).not.toContain("106 Bq");
      expect(notesIn(answer)).toEqual([]);
    },
  );

  test.each([
    { read: statuteOf, road: "read_statute" },
    { read: fetched, road: "fetch" },
  ])("a later window: $road says so there, not before", async ({ read }) => {
    const act = placedIn("a paragraph past the first window");
    const first = await read(act);
    expect(notesIn(first)).toEqual([GENERAL]);
    const { nextCursor: cursor } = asTestRaw<{ nextCursor: string }>(first);
    const second = await read(act, { cursor });
    expect(JSON.stringify(second)).toContain(POWER);
    expect(notesIn(second)).toEqual([STRONG]);
  });
});

describe("a mark on an act", () => {
  // Marks stay, so this act is no other test's.
  const plain = placedIn("no provision at all");
  const sections = async (act: Act) =>
    (
      await buildActiveStatuteSection({
        ...reader,
        activeStatute: { documentId: idOf(act) },
        legislationDb,
        safeDb: readerDb(),
      })
    ).unwrap();

  test("without a place in the text, its own words decide", async () => {
    await markedEarlier(plain, "do 30 dnů");
    expect(notesIn(await marksOf(plain))).toEqual([GENERAL]);
    await markedEarlier(plain, "nejvýše 106 Bq");
    expect(notesIn(await marksOf(plain))).toEqual([STRONG]);
  });

  test("in a table cell, its whole provision decides", async () => {
    const act = placedIn("a table of its provision");
    const made = await markOn(act, {
      anchor: "tab_1",
      quote: "Cesium 137",
    });
    expect(JSON.stringify(made)).toContain("table:tab_1:0:0");
    expect(notesIn(made)).toEqual([STRONG]);
    expect(notesIn(await marksOf(act))).toEqual([STRONG]);
    const marks = (await sections(act))
      // No room for the act's own words, only for the marks.
      .map((part, index) => part.fit(index === 0 ? 0 : 5000))
      .join("\n\n");
    expect(marks).toContain("Cesium 137");
    expect(marks.split(noteFor({ power: true }, null))).toHaveLength(2);
  });

  test("an act without marks gets no note beside its empty list", async () => {
    const act = placedIn("the heading of its part");
    expect(notesIn(await marksOf(act))).toEqual([]);
  });

  test.each([
    { act: placedIn("the clipped end of a text without structure") },
    { act: placedIn("a paragraph past the first window") },
  ])("$act.name: the chat prompt notes it once", async ({ act }) => {
    const prompt = wholeSections(await sections(act));
    expect(prompt.includes(STRONG.split(":")[0] ?? "")).toBe(
      prompt.includes(POWER),
    );
    await markedEarlier(act, "3 × 106 Bq");
    const marked = await sections(act);
    for (const shown of [
      wholeSections(marked),
      // No room for the act's own words, only for the marks.
      marked
        .map((part, index) => part.fit(index === 0 ? 0 : 5000))
        .join("\n\n"),
    ]) {
      expect(shown).toContain("3 × 106 Bq");
      expect(shown.split(noteFor({ power: true }, null))).toHaveLength(2);
      expect(shown).not.toContain(noteFor({ power: false }, null));
    }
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
