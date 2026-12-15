import { panic, Result } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { DECISION_READ_RESOLUTION } from "@stll/api-contract/case-law-decision-resolution";
import { DECISION_SUPPLEMENT_KIND } from "@stll/case-law-ingestion-core/decision-supplement-kind";
import { compareCodeUnit } from "@stll/collation";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { createTestClock } from "@stll/test-kit";

import {
  caseLawCitations,
  caseLawDecisions,
  caseLawMatterLinks,
  caseLawSources,
  chatThreads,
  legalReaderAnnotations,
  legalReaderAnswers,
} from "@/api/db/schema";
import { CITATION_KIND } from "@/api/handlers/case-law/citation-kind";
import {
  listDecisionCitationsHandler,
  summarizeDecisionCitationsHandler,
} from "@/api/handlers/case-law/decisions/citation-graph";
import { listMatterLinksHandler } from "@/api/handlers/case-law/matter-links/list";
import { buildActiveDecisionSection } from "@/api/handlers/chat/chat-prompt";
import type { IncomingActiveDecision } from "@/api/handlers/chat/chat-schema";
import { findDecisionChatThread } from "@/api/handlers/chat/decision-threads/get";
import { resolveAnnotationTarget } from "@/api/handlers/legal-reader/annotations/document-blocks";
import { createListReaderAnnotations } from "@/api/handlers/legal-reader/annotations/list";
import { listReaderAnswersHandler } from "@/api/handlers/legal-reader/answers/list";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { recomputeDecisionCitationAuthority } from "@/api/lib/case-law/citation-authority";
import { loadDecisionBlocks } from "@/api/lib/case-law/court-paragraph-numbers";
import {
  metadataWithDecisionAbsorption,
  supplementAnchorPrefix,
} from "@/api/lib/case-law/decision-absorption";
import { readPublicDecisionBadges } from "@/api/lib/case-law/decision-badges";
import {
  listIncomingDecisionCitations,
  listOutgoingDecisionCitationRoutes,
  listOutgoingDecisionCitations,
} from "@/api/lib/case-law/decision-citations";
import { decisionWorkOf } from "@/api/lib/case-law/decision-work";
import {
  decisionIdOf,
  readAbsorbedDecisionTargets,
  readDecisionsAbsorbedInto,
  requestedIdOf,
  resolvedDecisionIdForTesting,
  savedAddressesOpenedBy,
  withRedistributableDecisions,
  withRedistributableSubject,
} from "@/api/lib/case-law/public-subject";
import type { RedistributableDecisionSubject } from "@/api/lib/case-law/public-subject";
import { metadataMarkedListingOnly } from "@/api/lib/legal-search/partial-observation-sql";
import { createRootMembershipSafeDb } from "@/api/lib/root-scoped-db";
import { MCP_ALL_RESOURCE_SCOPES } from "@/api/mcp/constants";
import { TOOL_CONFIRMATION } from "@/api/mcp/tool-confirmation";
import { handleMcpToolCall } from "@/api/mcp/tools";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import {
  memberSafeDb,
  memberScopedDb,
  membershipScopedDb,
} from "@/api/tests/helpers/application-role-db";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  createTestCaseLawReader,
  createTestSavedAddressesReader,
  createTestWithdrawalCopyReader,
} from "@/api/tests/helpers/withdrawn-copy-reader";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * A row absorbed into another decision keeps its id, and what users saved on
 * that id stays theirs: every read here follows the row to the decision it
 * went into, and the decision shows what was saved on the row. Two
 * supplements went into one decision, each with blocks under its own prefix
 * inside it.
 */

// The shared fixture's setup and the chat prompt's build run many statements.
// timeout: PGlite runs the shared RLS fixture setup in this file's first hook
setDefaultTimeout(120_000);

const clock = createTestClock();
let testDb: TestDatabase;
let ids: TestIds;
const caseLawDb = createTestCaseLawReader(() => testDb);
const readCopies = createTestWithdrawalCopyReader(() => testDb);
const readSavedAddresses = createTestSavedAddressesReader(() => testDb);

const sourceId = createSafeId<"caseLawSource">();
/** The decision both absorbed rows went into. */
const judgmentId = createSafeId<"caseLawDecision">();
/** Written reasons absorbed into the judgment, under their prefix. */
const reasonsId = createSafeId<"caseLawDecision">();
/** Further reasons absorbed into the same judgment, under a prefix of their own. */
const furtherReasonsId = createSafeId<"caseLawDecision">();
/** A row absorbed into a decision that no longer exists. */
const orphanId = createSafeId<"caseLawDecision">();
/** A decision whose text was taken back, and a row absorbed into it. */
const withdrawnJudgmentId = createSafeId<"caseLawDecision">();
const intoWithdrawnId = createSafeId<"caseLawDecision">();

const REASONS_DOCUMENT = "syn-reasons-1";
const REASONS_PREFIX = supplementAnchorPrefix({
  kind: DECISION_SUPPLEMENT_KIND.REASONS,
  sourceDocumentId: REASONS_DOCUMENT,
});
const FURTHER_REASONS_DOCUMENT = "syn-reasons-3";
const FURTHER_REASONS_PREFIX = supplementAnchorPrefix({
  kind: DECISION_SUPPLEMENT_KIND.REASONS,
  sourceDocumentId: FURTHER_REASONS_DOCUMENT,
});
const JUDGMENT_TEXT = "Soud rozhodl takto.";
const REASONS_TEXT = "Odůvodnění rozhodnutí zní takto.";
const FURTHER_REASONS_TEXT = "Další odůvodnění zní jinak.";

const paragraph = (anchorId: string, text: string) => ({
  id: anchorId,
  anchorId,
  type: "paragraph" as const,
  inlines: [{ type: "text" as const, text }],
  plainText: text,
});

/** The judgment as composed: its own paragraph, then each supplement's. */
const judgmentAst: DocumentAst = {
  version: 1,
  source: {
    system: "test",
    documentId: judgmentId,
    webUrl: "",
    printUrl: "",
  },
  metadata: {
    caseNumber: "Absorbed 1",
    court: "Test Court",
    ecli: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [
    paragraph("p-1", JUDGMENT_TEXT),
    paragraph(`${REASONS_PREFIX}p-1`, REASONS_TEXT),
    paragraph(`${FURTHER_REASONS_PREFIX}p-1`, FURTHER_REASONS_TEXT),
  ],
};

const decisionRow = (id: SafeId<"caseLawDecision">, caseNumber: string) => ({
  id,
  sourceId,
  caseNumber,
  court: "Test Court",
  country: "CZE",
  language: "cs",
});

/** Absorbs `id` into `into` as its reasons, as the absorption writer does. */
const absorb = async (
  id: SafeId<"caseLawDecision">,
  into: SafeId<"caseLawDecision">,
  sourceDocumentId: string,
) => {
  await testDb
    .update(caseLawDecisions)
    .set({
      textWithdrawnAt: new Date(clock.now()),
      metadata: metadataWithDecisionAbsorption(
        metadataMarkedListingOnly(caseLawDecisions.metadata),
        {
          decisionId: into,
          kind: DECISION_SUPPLEMENT_KIND.REASONS,
          sourceDocumentId,
        },
      ),
    })
    .where(eq(caseLawDecisions.id, id));
};

/** Decisions that cite the absorbed rows by their own ids. */
const citesReasonsId = createSafeId<"caseLawDecision">();
const citesFurtherReasonsId = createSafeId<"caseLawDecision">();

const decisionIds = [
  judgmentId,
  reasonsId,
  furtherReasonsId,
  orphanId,
  withdrawnJudgmentId,
  intoWithdrawnId,
  citesReasonsId,
  citesFurtherReasonsId,
];

beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  await testDb.insert(caseLawSources).values(
    caseLawSourceRow({
      adapterKey: `absorbed-reads-${sourceId}`,
      descriptor: {
        allowsDerivedAi: true,
        allowsRedistribution: true,
        attribution: null,
        license: "public-domain",
      },
      id: sourceId,
      name: "Absorbed reads fixture",
    }),
  );
  await testDb.insert(caseLawDecisions).values([
    {
      ...decisionRow(judgmentId, "Absorbed 1"),
      slug: `absorbed-judgment-${judgmentId}`,
      fulltext: `${JUDGMENT_TEXT}\n\n${REASONS_TEXT}\n\n${FURTHER_REASONS_TEXT}`,
      documentAst: judgmentAst,
    },
    decisionRow(reasonsId, "Absorbed 1 reasons"),
    decisionRow(furtherReasonsId, "Absorbed 1 further reasons"),
    decisionRow(orphanId, "Absorbed orphan"),
    {
      ...decisionRow(withdrawnJudgmentId, "Withdrawn 1"),
      textWithdrawnAt: new Date(clock.now()),
    },
    decisionRow(intoWithdrawnId, "Withdrawn 1 reasons"),
    decisionRow(citesReasonsId, "Citing 1"),
    decisionRow(citesFurtherReasonsId, "Citing 2"),
  ]);
  await absorb(reasonsId, judgmentId, REASONS_DOCUMENT);
  await absorb(furtherReasonsId, judgmentId, FURTHER_REASONS_DOCUMENT);
  await absorb(orphanId, createSafeId<"caseLawDecision">(), "syn-reasons-4");
  await absorb(intoWithdrawnId, withdrawnJudgmentId, "syn-reasons-2");
});

afterAll(async () => {
  // Only what this file saved on its own decisions: the shared fixture's
  // rows stay for the other files on this database.
  await testDb
    .delete(legalReaderAnnotations)
    .where(inArray(legalReaderAnnotations.targetId, decisionIds));
  await testDb
    .delete(legalReaderAnswers)
    .where(inArray(legalReaderAnswers.decisionId, decisionIds));
  await testDb
    .delete(chatThreads)
    .where(inArray(chatThreads.subjectDecisionId, decisionIds));
  await testDb
    .delete(caseLawMatterLinks)
    .where(inArray(caseLawMatterLinks.decisionId, decisionIds));
  await testDb
    .delete(caseLawCitations)
    .where(inArray(caseLawCitations.citingDecisionId, decisionIds));
  await testDb
    .delete(caseLawDecisions)
    .where(inArray(caseLawDecisions.id, decisionIds));
  await releaseTestDb();
});

/** The reader in matter A1, through the handles production builds. */
const memberA1 = () => ({
  organizationId: ids.orgA,
  workspaceIds: [ids.wsA1],
  userId: ids.userA1,
});

const inTransaction = async <T>(
  read: (tx: CaseLawPublicReadTransaction) => Promise<T>,
): Promise<T> => await caseLawDb(read);

describe("the hop's owner", () => {
  test("forward: an absorbed id reaches its published decision, one hop", async () => {
    const targets = await inTransaction(
      async (tx) =>
        await readAbsorbedDecisionTargets(tx, [
          reasonsId,
          furtherReasonsId,
          orphanId,
          judgmentId,
        ]),
    );
    expect(targets).toEqual(
      new Map([
        [reasonsId, resolvedDecisionIdForTesting(judgmentId)],
        [furtherReasonsId, resolvedDecisionIdForTesting(judgmentId)],
      ]),
    );
  });

  test("reverse: a decision names every row absorbed into it", async () => {
    const absorbed = await inTransaction(
      async (tx) => await readDecisionsAbsorbedInto(tx, [judgmentId]),
    );
    const byAbsorbedId = (
      a: { absorbedId: string },
      b: { absorbedId: string },
    ) => compareCodeUnit(a.absorbedId, b.absorbedId);
    expect(absorbed.toSorted(byAbsorbedId)).toEqual(
      [
        {
          absorbedId: reasonsId,
          decisionId: judgmentId,
          anchorPrefix: REASONS_PREFIX,
        },
        {
          absorbedId: furtherReasonsId,
          decisionId: judgmentId,
          anchorPrefix: FURTHER_REASONS_PREFIX,
        },
      ].toSorted(byAbsorbedId),
    );
  });

  test("both addresses open the same saved set, the decision's own first", async () => {
    const viaReasons = await inTransaction(
      async (tx) => await savedAddressesOpenedBy(tx, reasonsId),
    );
    const viaJudgment = await inTransaction(
      async (tx) => await savedAddressesOpenedBy(tx, judgmentId),
    );
    expect(viaReasons).toEqual(viaJudgment);
    expect(decisionIdOf(viaJudgment.decisionId)).toBe(judgmentId);
    expect(viaJudgment.addresses[0]).toEqual({
      id: judgmentId,
      anchorPrefix: "",
    });
    // An absorbed row whose decision is gone opens only itself.
    expect(
      await inTransaction(
        async (tx) => await savedAddressesOpenedBy(tx, orphanId),
      ),
    ).toEqual({
      decisionId: resolvedDecisionIdForTesting(orphanId),
      addresses: [{ id: orphanId, anchorPrefix: "" }],
    });
  });
});

describe("withdrawn copies", () => {
  test("an absorbed row is withdrawn only with the decision it went into", async () => {
    const projection = await readCopies({
      values: null,
      decisionIds,
    });
    const withdrawn = decisionIds.filter(
      (id) => projection.marker(null, id) !== null,
    );
    expect(new Set(withdrawn)).toEqual(
      new Set([orphanId, withdrawnJudgmentId, intoWithdrawnId]),
    );
    // A chat about the reasons keeps its recap: the text lives on.
    const thread = {
      title: "About the reasons",
      titleSource: "user" as const,
      subjectDecisionId: reasonsId,
      recapText: "The recap quotes the reasons.",
      generationProvenance: null,
    };
    expect(projection.thread(thread)).toEqual(thread);
    expect(
      projection.thread({ ...thread, subjectDecisionId: orphanId }),
    ).toEqual({
      ...thread,
      subjectDecisionId: orphanId,
      recapText: projection.uncheckedMarker(),
    });
  });
});

describe("matter links", () => {
  test("a link saved on an absorbed row returns the decision it opens", async () => {
    const reasonsLink = createSafeId<"caseLawMatterLink">();
    const furtherReasonsLink = createSafeId<"caseLawMatterLink">();
    const orphanLink = createSafeId<"caseLawMatterLink">();
    await testDb.insert(caseLawMatterLinks).values([
      {
        id: reasonsLink,
        decisionId: reasonsId,
        workspaceId: ids.wsA1,
        linkedBy: ids.userA1,
        note: "Saved on the reasons",
        createdAt: new Date("2026-01-03"),
      },
      {
        id: furtherReasonsLink,
        decisionId: furtherReasonsId,
        workspaceId: ids.wsA1,
        linkedBy: ids.userA1,
        note: "Saved on the further reasons",
        createdAt: new Date("2026-01-02"),
      },
      {
        id: orphanLink,
        decisionId: orphanId,
        workspaceId: ids.wsA1,
        linkedBy: ids.userA1,
        note: "Saved on the orphan",
        createdAt: new Date("2026-01-01"),
      },
    ]);

    const { links } = await listMatterLinksHandler({
      caseLawDb,
      scopedDb: memberScopedDb(testDb, memberA1()),
      workspaceId: ids.wsA1,
    });
    const byId = new Map(links.map((link) => [link.id, link]));
    for (const [linkId, note] of [
      [reasonsLink, "Saved on the reasons"],
      [furtherReasonsLink, "Saved on the further reasons"],
    ] as const) {
      expect(byId.get(linkId)).toMatchObject({
        id: linkId,
        note,
        decisionId: judgmentId,
        decision: {
          status: "available",
          id: judgmentId,
          caseNumber: "Absorbed 1",
        },
      });
    }
    // Nothing left to open: the saved note survives beside the marker.
    expect(byId.get(orphanLink)).toMatchObject({
      id: orphanLink,
      note: "Saved on the orphan",
      decision: { status: "withdrawn" },
    });
  });
});

const annotationRow = (
  id: SafeId<"legalReaderAnnotation">,
  targetId: SafeId<"caseLawDecision">,
  blockAnchorId: string,
  quote: string,
  createdAt: string,
) => ({
  id,
  organizationId: ids.orgA,
  userId: ids.userA1,
  targetType: "decision" as const,
  targetId,
  kind: "highlight" as const,
  visibility: "private" as const,
  color: "yellow" as const,
  style: "highlight" as const,
  blockAnchorId,
  startOffset: 0,
  endOffset: quote.length,
  quote,
  createdAt: new Date(createdAt),
});

const listAnnotations = createListReaderAnnotations({
  readCopies,
  readDecisionAddresses: readSavedAddresses,
});

/** The reader route's handler, as the HTTP app invokes it. */
const httpAnnotationList = async (targetId: SafeId<"caseLawDecision">) =>
  asTestRaw<{
    items: { id: string; blockAnchorId: string; quote: string }[];
  }>(
    await listAnnotations.handler(
      createTestHandlerContext<Parameters<typeof listAnnotations.handler>[0]>({
        audit: NO_AUDIT,
        query: { targetType: "decision", targetId, limit: 50 },
        workspaceId: ids.wsA1,
        getActiveWorkspaceIds: async () => await Promise.resolve([ids.wsA1]),
        getAccessibleWorkspaces: async () =>
          await Promise.resolve([{ id: ids.wsA1, status: "active" }]),
        safeDb: memberSafeDb(testDb, memberA1()),
        scopedDb: NO_DB,
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
      }),
    ),
  );

describe("reader annotations", () => {
  const reasonsMarkId = createSafeId<"legalReaderAnnotation">();
  const furtherReasonsMarkId = createSafeId<"legalReaderAnnotation">();
  const judgmentMarkId = createSafeId<"legalReaderAnnotation">();
  const reasonsMark = { id: reasonsMarkId };
  const furtherReasonsMark = { id: furtherReasonsMarkId };
  const judgmentMark = { id: judgmentMarkId };

  beforeAll(async () => {
    await testDb
      .insert(legalReaderAnnotations)
      .values([
        annotationRow(
          reasonsMarkId,
          reasonsId,
          "p-1",
          "Odůvodnění",
          "2026-02-01",
        ),
        annotationRow(
          furtherReasonsMarkId,
          furtherReasonsId,
          "p-1",
          "Další",
          "2026-02-02",
        ),
        annotationRow(
          judgmentMarkId,
          judgmentId,
          "p-1",
          "rozhodl",
          "2026-02-03",
        ),
      ]);
  });

  test("both addresses list every mark at the decision's anchors, unmasked", async () => {
    const expected = [
      {
        id: reasonsMark.id,
        blockAnchorId: `${REASONS_PREFIX}p-1`,
        quote: "Odůvodnění",
      },
      {
        id: furtherReasonsMark.id,
        blockAnchorId: `${FURTHER_REASONS_PREFIX}p-1`,
        quote: "Další",
      },
      { id: judgmentMark.id, blockAnchorId: "p-1", quote: "rozhodl" },
    ];
    for (const address of [judgmentId, reasonsId, furtherReasonsId]) {
      const listed = await httpAnnotationList(address);
      expect(
        listed.items.map(({ id, blockAnchorId, quote }) => ({
          id,
          blockAnchorId,
          quote,
        })),
      ).toEqual(expected);
    }
  });

  test("a chat opened on an absorbed id shows the model every mark, at the decision's anchors", async () => {
    const section = await buildActiveDecisionSection({
      activeDecision: asTestRaw<IncomingActiveDecision>({
        decisionId: reasonsId,
      }),
      caseLawDb,
      organizationId: ids.orgA,
      safeDb: memberSafeDb(testDb, memberA1()),
      userId: ids.userA1,
    });
    const [decisionText, marks] = section
      .unwrap()
      .prompt.split("The user's marks on this decision");
    expect(decisionText).toContain(REASONS_TEXT);
    // Each mark's header names its place and its id.
    const markLines = (marks ?? "").split("\n");
    const headerOf = (markId: string) =>
      markLines.find((line) => line.includes(`(mark id ${markId})`));
    expect(headerOf(reasonsMarkId)).toContain(`at [${REASONS_PREFIX}p-1]`);
    expect(headerOf(furtherReasonsMarkId)).toContain(
      `at [${FURTHER_REASONS_PREFIX}p-1]`,
    );
    expect(headerOf(judgmentMarkId)).toContain("at [p-1]");
  });

  const mcpContext = (): AuthorizedMcpRequestContext => {
    const member = { organizationId: ids.orgA, userId: ids.userA1 };
    return asTestRaw<AuthorizedMcpRequestContext>({
      accessibleWorkspaceIds: [],
      accessibleWorkspaceIdSet: new Set(),
      accessibleWorkspaceStatusById: new Map(),
      accessibleWorkspaces: [],
      grantedScopes: MCP_ALL_RESOURCE_SCOPES,
      memberRole: "owner",
      organizationId: ids.orgA,
      recordAuditEvent: async () => undefined,
      safeDb: createRootMembershipSafeDb(
        member,
        applicationRoleDatabase(testDb),
      ),
      scopedDb: membershipScopedDb(testDb, member),
      toolConfirmation: TOOL_CONFIRMATION.caller,
      userId: ids.userA1,
      userEmail: "reader@example.test",
      testDependencies: {
        readWithdrawnCopies: readCopies,
        // The real gate, on this test's corpus.
        resolveAnnotationTarget: async (
          target: Parameters<typeof resolveAnnotationTarget>[0],
        ) => await resolveAnnotationTarget(target, { caseLawDb }),
      },
    });
  };

  const structuredOf = (
    result: Awaited<ReturnType<typeof handleMcpToolCall>>,
  ) => {
    const item = result.content.at(0);
    expect({
      isError: result.isError === true,
      response: item?.type === "text" ? item.text : null,
    }).toMatchObject({ isError: false });
    return asTestRaw<{
      annotationId?: string;
      annotations?: {
        annotationId: string;
        passages: { placement: string; anchor?: string; quote: string }[];
      }[];
      passages?: { anchor: string; quote: string }[];
    }>(result.structuredContent);
  };

  test("the agent lists the marks saved on an absorbed id where they are now", async () => {
    const listed = structuredOf(
      await handleMcpToolCall({
        mode: "advanced",
        toolName: "list_reader_annotations",
        context: mcpContext(),
        args: { target_type: "decision", target_id: reasonsId },
      }),
    );
    const byId = new Map(
      (listed.annotations ?? []).map((mark) => [mark.annotationId, mark]),
    );
    expect(byId.get(reasonsMark.id)?.passages).toEqual([
      {
        placement: "placed",
        anchor: `${REASONS_PREFIX}p-1`,
        quote: "Odůvodnění",
      },
    ]);
    expect(byId.get(furtherReasonsMark.id)?.passages).toEqual([
      {
        placement: "placed",
        anchor: `${FURTHER_REASONS_PREFIX}p-1`,
        quote: "Další",
      },
    ]);
    expect(byId.get(judgmentMark.id)?.passages).toEqual([
      { placement: "placed", anchor: "p-1", quote: "rozhodl" },
    ]);
  });

  test("the agent's mark on an absorbed id is stored on that id, in its numbering", async () => {
    const created = structuredOf(
      await handleMcpToolCall({
        mode: "advanced",
        toolName: "create_reader_annotation",
        context: mcpContext(),
        args: {
          target_type: "decision",
          target_id: reasonsId,
          mark: { kind: "highlight" },
          // The anchor as the standalone reasons printed it.
          passages: [{ anchor: "p-1", quote: "zní takto" }],
        },
      }),
    );
    expect(created.passages).toEqual([
      { anchor: `${REASONS_PREFIX}p-1`, quote: "zní takto" },
    ]);
    const createdMark = and(
      inArray(legalReaderAnnotations.targetId, decisionIds),
      eq(legalReaderAnnotations.quote, "zní takto"),
    );
    const stored = await testDb
      .select({
        id: legalReaderAnnotations.id,
        targetId: legalReaderAnnotations.targetId,
        blockAnchorId: legalReaderAnnotations.blockAnchorId,
      })
      .from(legalReaderAnnotations)
      .where(createdMark);
    // Kept under the address the agent used, so the mark names the reasons
    // again should they be released; it reads at the decision's anchor
    // while they are absorbed.
    expect(stored).toEqual([
      {
        id: expect.any(String),
        targetId: reasonsId,
        blockAnchorId: "p-1",
      },
    ]);
    expect(String(stored.at(0)?.id)).toBe(String(created.annotationId));
    expect(
      (await httpAnnotationList(judgmentId)).items
        .filter(({ quote }) => quote === "zní takto")
        .map(({ blockAnchorId }) => blockAnchorId),
    ).toEqual([`${REASONS_PREFIX}p-1`]);
    await testDb.delete(legalReaderAnnotations).where(createdMark);
  });

  test("once the row is released, what was saved through it opens the row again", async () => {
    // The release: the row drops the record and the listing-only mark and
    // stands as it did before it was absorbed.
    await testDb
      .update(caseLawDecisions)
      .set({
        textWithdrawnAt: null,
        metadata: sql`${caseLawDecisions.metadata} - '_stellaAbsorbedInto' - '_stellaPartialObservation'`,
      })
      .where(eq(caseLawDecisions.id, reasonsId));
    try {
      expect(
        await inTransaction(
          async (tx) => await savedAddressesOpenedBy(tx, reasonsId),
        ),
      ).toEqual({
        decisionId: resolvedDecisionIdForTesting(reasonsId),
        addresses: [{ id: reasonsId, anchorPrefix: "" }],
      });
      const onRow = (await httpAnnotationList(reasonsId)).items.map(
        ({ id, blockAnchorId }) => ({ id, blockAnchorId }),
      );
      // The row's own mark, at the anchor it was saved under.
      expect(onRow).toEqual([{ id: reasonsMark.id, blockAnchorId: "p-1" }]);
      expect(
        (await httpAnnotationList(judgmentId)).items.map(({ id }) => id),
      ).not.toContain(reasonsMark.id);
    } finally {
      await absorb(reasonsId, judgmentId, REASONS_DOCUMENT);
    }
  });
});

describe("reader answers", () => {
  test("answers asked on an absorbed row show on the decision, at its anchors", async () => {
    const reasonsAnswer = createSafeId<"legalReaderAnswer">();
    const judgmentAnswer = createSafeId<"legalReaderAnswer">();
    await testDb.insert(legalReaderAnswers).values([
      {
        id: reasonsAnswer,
        organizationId: ids.orgA,
        userId: ids.userA1,
        decisionId: reasonsId,
        kind: "ask",
        paragraphId: "p-1",
        quote: "Odůvodnění",
        startOffset: 0,
        endOffset: 10,
        continuationSpans: [
          { paragraphId: "p-2", quote: "dále", startOffset: 0, endOffset: 4 },
        ],
        createdAt: new Date("2026-03-01"),
      },
      {
        id: judgmentAnswer,
        organizationId: ids.orgA,
        userId: ids.userA1,
        decisionId: judgmentId,
        kind: "explain",
        paragraphId: "p-1",
        quote: "Soud",
        startOffset: 0,
        endOffset: 4,
        createdAt: new Date("2026-03-02"),
      },
    ]);
    const listAnswersOn = async (address: SafeId<"caseLawDecision">) =>
      await Result.gen(() =>
        listReaderAnswersHandler({
          readSavedAddresses,
          organizationId: ids.orgA,
          query: { decisionId: address },
          readCopies,
          safeDb: memberSafeDb(testDb, memberA1()),
          userId: ids.userA1,
        }),
      );
    for (const address of [judgmentId, reasonsId]) {
      const listed = await listAnswersOn(address);
      expect(
        listed.unwrap().items.map(({ id, decisionId, anchor }) => ({
          id,
          decisionId,
          spans: anchor.spans.map(({ paragraphId, quote }) => ({
            paragraphId,
            quote,
          })),
        })),
      ).toEqual([
        {
          id: reasonsAnswer,
          decisionId: judgmentId,
          spans: [
            { paragraphId: `${REASONS_PREFIX}p-1`, quote: "Odůvodnění" },
            { paragraphId: `${REASONS_PREFIX}p-2`, quote: "dále" },
          ],
        },
        {
          id: judgmentAnswer,
          decisionId: judgmentId,
          spans: [{ paragraphId: "p-1", quote: "Soud" }],
        },
      ]);
    }
  });
});

describe("chat subject", () => {
  test("a chat about an absorbed row continues on the decision it opens", async () => {
    const threadId = createSafeId<"chatThread">();
    await testDb.insert(chatThreads).values({
      id: threadId,
      organizationId: ids.orgA,
      subjectDecisionId: furtherReasonsId,
      title: "Decision chat",
      titleSource: "user",
      userId: ids.userA1,
      workspaceId: null,
    });
    for (const address of [judgmentId, furtherReasonsId]) {
      const found = await findDecisionChatThread({
        readSavedAddresses,
        decisionId: address,
        organizationId: ids.orgA,
        safeDb: memberSafeDb(testDb, memberA1()),
        userId: ids.userA1,
      });
      expect(found.unwrap()).toEqual({ threadId });
    }
    // The thread list's badge draws the decision the subject opens.
    const badges = await readPublicDecisionBadges({
      caseLawDb,
      decisionIds: [furtherReasonsId, reasonsId, orphanId],
      readCourtWeights: async () => await Promise.resolve(new Map()),
    });
    const badgeMap = badges.unwrap();
    expect([...badgeMap.keys()].toSorted(compareCodeUnit)).toEqual(
      [furtherReasonsId, reasonsId].toSorted(compareCodeUnit),
    );
    expect(badgeMap.get(furtherReasonsId)).toMatchObject({
      id: judgmentId,
      caseNumber: "Absorbed 1",
    });
  });
});

describe("batch gate", () => {
  test("absorbed ids follow one hop, keyed by the id asked for", async () => {
    const subjects = await withRedistributableDecisions(
      caseLawDb,
      "search",
      [judgmentId, reasonsId, furtherReasonsId, orphanId],
      async (gated) =>
        await Promise.resolve(
          gated.map(
            (
              subject,
            ): {
              requested: SafeId<"caseLawDecision">;
              id: SafeId<"caseLawDecision">;
              resolution: (typeof subject)["resolution"];
            } => ({
              requested: requestedIdOf(subject),
              id: decisionIdOf(subject.id),
              resolution: subject.resolution,
            }),
          ),
        ),
    );
    const byRequested = (a: { requested: string }, b: { requested: string }) =>
      compareCodeUnit(a.requested, b.requested);
    expect(subjects.toSorted(byRequested)).toEqual(
      [
        {
          requested: judgmentId,
          id: judgmentId,
          resolution: { type: DECISION_READ_RESOLUTION.DIRECT },
        },
        {
          requested: reasonsId,
          id: judgmentId,
          resolution: {
            type: DECISION_READ_RESOLUTION.ABSORBED_SUPPLEMENT,
            absorbedDecisionId: reasonsId,
            anchorPrefix: REASONS_PREFIX,
          },
        },
        {
          requested: furtherReasonsId,
          id: judgmentId,
          resolution: {
            type: DECISION_READ_RESOLUTION.ABSORBED_SUPPLEMENT,
            absorbedDecisionId: furtherReasonsId,
            anchorPrefix: FURTHER_REASONS_PREFIX,
          },
        },
      ].toSorted(byRequested),
    );
  });

  test("blocks read through an absorbed id keep the row's own numbering", async () => {
    const blocks = await loadDecisionBlocks({
      caseLawDb,
      decisionIds: [reasonsId, furtherReasonsId, judgmentId],
    });
    const anchorsOf = (id: SafeId<"caseLawDecision">) =>
      blocks.get(id)?.map((block) => ({
        anchorId: block.anchorId,
        plainText: block.type === "paragraph" ? block.plainText : null,
      }));
    expect(anchorsOf(reasonsId)).toEqual([
      { anchorId: "p-1", plainText: REASONS_TEXT },
    ]);
    expect(anchorsOf(furtherReasonsId)).toEqual([
      { anchorId: "p-1", plainText: FURTHER_REASONS_TEXT },
    ]);
    expect(anchorsOf(judgmentId)).toEqual([
      { anchorId: "p-1", plainText: JUDGMENT_TEXT },
      { anchorId: `${REASONS_PREFIX}p-1`, plainText: REASONS_TEXT },
      {
        anchorId: `${FURTHER_REASONS_PREFIX}p-1`,
        plainText: FURTHER_REASONS_TEXT,
      },
    ]);
  });
});

describe("citations", () => {
  // Absorption keeps the edges into an absorbed row: each citing decision
  // still names the row's own id.
  const intoReasons = createSafeId<"caseLawCitation">();
  const intoFurtherReasons = createSafeId<"caseLawCitation">();

  beforeAll(async () => {
    await testDb.insert(caseLawCitations).values([
      {
        id: intoReasons,
        citingDecisionId: citesReasonsId,
        citedDecisionId: reasonsId,
        citationText: "Absorbed 1 reasons",
        kind: CITATION_KIND.PRECEDENT,
        sectionIndex: 0,
      },
      {
        id: intoFurtherReasons,
        citingDecisionId: citesFurtherReasonsId,
        citedDecisionId: furtherReasonsId,
        citationText: "Absorbed 1 further reasons",
        kind: CITATION_KIND.PRECEDENT,
        sectionIndex: 0,
      },
    ]);
  });

  const withSubject = async <T>(
    id: SafeId<"caseLawDecision">,
    read: (subject: RedistributableDecisionSubject) => Promise<T>,
  ): Promise<T> =>
    (await withRedistributableSubject(
      caseLawDb,
      "pages",
      { kind: "id", id },
      read,
    )) ?? panic("expected a redistributable subject");

  test("the decision lists as citing it every edge that names a row absorbed into it", async () => {
    const citers = [
      { id: intoReasons, citing: citesReasonsId },
      { id: intoFurtherReasons, citing: citesFurtherReasonsId },
    ].toSorted((a, b) => compareCodeUnit(a.id, b.id));
    for (const address of [judgmentId, reasonsId, furtherReasonsId]) {
      const { graph, page } = await withSubject(address, async (subject) => ({
        // The citation graph (HTTP and `read_case_law_citations`).
        graph: await listDecisionCitationsHandler({
          subject,
          query: { direction: "incoming" },
        }),
        // The decision page's own "cited by" stream.
        page: await listIncomingDecisionCitations({
          tx: subject.tx,
          cursor: undefined,
          work: await decisionWorkOf(subject),
          countries: subject.countries,
        }),
      }));
      expect(
        "items" in graph
          ? graph.items.map((item) => ({
              id: item.id,
              citing: item.decision?.id ?? null,
            }))
          : graph,
      ).toEqual(citers);
      expect(
        "items" in page
          ? page.items.map((item) => ({
              id: item.id,
              citing: item.citingDecisionId,
            }))
          : page,
      ).toEqual(citers);
    }
  });

  test("the decision's counts take in the edges into the rows absorbed into it", async () => {
    // The stored count and authority the listings and search ranking read.
    await testDb.transaction(
      async (tx) =>
        await recomputeDecisionCitationAuthority(tx, {
          courtWeightEntries: [],
          decisionId: judgmentId,
          now: { type: "pinned", at: new Date("2026-06-01T00:00:00Z") },
        }),
    );
    const [stored] = await testDb
      .select({
        count: caseLawDecisions.citationCount,
        authority: caseLawDecisions.citationAuthority,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, judgmentId));
    expect(stored?.count).toBe(2);
    expect(stored?.authority).toBeGreaterThan(0);
    // The page's summary of who cites it, by treatment.
    for (const address of [judgmentId, reasonsId]) {
      const summary = await withSubject(
        address,
        async (subject) =>
          await summarizeDecisionCitationsHandler({
            subject,
            currentYear: 2026,
          }),
      );
      expect(
        Object.values(summary.incoming).reduce((sum, n) => sum + n, 0),
      ).toBe(2);
    }
  });

  test("a citation naming an absorbed row links the decision it opens", async () => {
    for (const citing of [citesReasonsId, citesFurtherReasonsId]) {
      const { graph, page, routes } = await withSubject(
        citing,
        async (subject) => ({
          graph: await listDecisionCitationsHandler({
            subject,
            query: { direction: "outgoing" },
          }),
          page: await listOutgoingDecisionCitations({
            tx: subject.tx,
            cursor: undefined,
            work: await decisionWorkOf(subject),
            countries: subject.countries,
          }),
          // The links the reader places in the citing decision's text.
          routes: await listOutgoingDecisionCitationRoutes({
            tx: subject.tx,
            cursor: undefined,
            decisionId: citing,
            countries: subject.countries,
          }),
        }),
      );
      expect(
        "items" in graph
          ? graph.items.map((item) => item.decision?.id ?? null)
          : graph,
      ).toEqual([judgmentId]);
      expect(
        "items" in page ? page.items.map((item) => item.citedDecisionId) : page,
      ).toEqual([judgmentId]);
      expect(
        "items" in routes
          ? routes.items.map((item) => ({
              cited: item.citedDecisionId,
              linked: item.url !== null,
            }))
          : routes,
      ).toEqual([{ cited: judgmentId, linked: true }]);
    }
  });
});
