/**
 * A review's fixes and the document's suggestion list are one thing, exercised
 * end to end against the real schema because the link that makes them one is a
 * foreign key and a unique index:
 *
 *  - completing a run stages exactly the findings that carry a fix,
 *  - re-completing it stages nothing (the partial unique key converges),
 *  - resolving the suggestion resolves the finding, and reverting reopens it.
 */

import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";

import { DOCX_SUGGESTIONS_PENDING_MAX } from "@stll/api-contract";
import { readReviewReplacements } from "@stll/api-contract/review-replacements";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { createDocx, createEmptyDocument } from "@stll/folio-core";
import {
  FOLIO_DOCUMENT_OPERATION_CONTRACT_VERSION,
  FolioDocxReviewer,
  parseBlockGuardedFolioDocumentOperationBatch,
} from "@stll/folio-core/server";

import {
  documentReviewFindingDecisions,
  documentReviewFindings,
  documentReviewRuns,
  docxSuggestions,
  entities,
  entityVersions,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import resolveDocxSuggestion from "@/api/handlers/docx-suggestions/resolve";
import revertDocxSuggestion from "@/api/handlers/docx-suggestions/revert";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { GroundedReviewFix } from "@/api/lib/document-review/contract";
import type { ReviewDelta } from "@/api/lib/document-review/review-delta";
import { REVIEW_FIX_STAGING } from "@/api/lib/document-review/review-suggestion-staging";
import type {
  DocumentReviewFindingPayload,
  DocumentReviewRunBasis,
} from "@/api/lib/document-review/run-contract";
import { DOCUMENT_REVIEW_RUN_EXECUTOR } from "@/api/lib/document-review/run-contract";
import {
  finalizeReviewRun,
  finalizeWorkerRun,
} from "@/api/lib/document-review/run-finalize";
import { buildGroundedReviewFix } from "@/api/lib/grounded-review-fix";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import {
  createRootMembershipScopedDb,
  createRootRunActor,
} from "@/api/lib/root-scoped-db";
import { brandPersistedDocumentReviewRunId } from "@/api/lib/safe-id-boundaries";
import { memberScopedDb } from "@/api/tests/helpers/application-role-db";
import { docxSuggestionStateFields } from "@/api/tests/helpers/docx-suggestion-state-fields";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type {
  TestDatabase,
  TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

setDefaultTimeout(120_000);

let testDb: TestDatabase;
let ids: TestIds;

const seededRunIds: SafeId<"documentReviewRun">[] = [];

const FIXED_POSITION_ID = "22222222-2222-4222-8222-222222222222";
const OPEN_POSITION_ID = "33333333-3333-4333-8333-333333333333";
const CONTENT_SHA256 = "c".repeat(64);
const FIXED_ISSUE = "Leakage time bar";

const basis: DocumentReviewRunBasis = {
  playbook: {
    definitionId: null,
    versionId: null,
    provenance: "ephemeral",
    definitionSnapshot: {
      name: "Positions confirmed for this review",
      positions: { version: 3, items: [] },
      scope: null,
    },
  },
  perspective: { type: "party", role: "Purchaser", name: null },
  references: [],
};

/** A finding whose delta produced a grounded, substring-anchored redline. */
const payloadWithFix: DocumentReviewFindingPayload = {
  finding: {
    positionId: FIXED_POSITION_ID,
    issue: FIXED_ISSUE,
    severity: "blocker",
    standardSource: "reference",
    verdict: "deviation",
    delta: {
      kind: "parameter",
      target: {
        text: "12 months",
        value: 12,
        unit: "months",
        citation: { blockId: "para-4", text: "within 12 months of Completion" },
      },
      standard: {
        text: "6 months",
        value: 6,
        unit: "months",
        citation: { blockId: "para-9", text: "within 6 months of Completion" },
      },
    },
    extracted: null,
    rationale: null,
    citations: [{ blockId: "para-4", text: "within 12 months of Completion" }],
    fix: {
      kind: "replaceInBlock",
      blockId: "para-4",
      find: "12 months",
      replace: "6 months",
    },
  },
};

/** A finding the engine could not ground a fix for; it must stage nothing. */
const payloadWithoutFix: DocumentReviewFindingPayload = {
  finding: {
    positionId: OPEN_POSITION_ID,
    issue: "Governing law",
    severity: "medium",
    standardSource: "tiers",
    verdict: "compliant",
    delta: { kind: "language" },
    extracted: null,
    rationale: null,
    citations: [],
    fix: null,
  },
};

type ReviewTarget = {
  entityId: SafeId<"entity">;
  fileFieldId: SafeId<"field">;
  entityVersionId: SafeId<"entityVersion">;
};

/**
 * Every case reviews the seeded entity — `docx_suggestions` is bound to
 * `(entity_id, workspace_id)` by a composite foreign key — but claims its own
 * file field, so the one-active-run-per-document index cannot make two cases
 * collide.
 */
const reviewTarget = (): ReviewTarget => ({
  entityId: ids.entityA1,
  fileFieldId: toSafeId<"field">(Bun.randomUUIDv7()),
  entityVersionId: ids.entityVersionA1,
});

const seedRunningRun = async (
  target: ReviewTarget,
  total: number,
  runBasis: DocumentReviewRunBasis = basis,
): Promise<SafeId<"documentReviewRun">> => {
  const runId = toSafeId<"documentReviewRun">(Bun.randomUUIDv7());
  seededRunIds.push(runId);
  await testDb.insert(documentReviewRuns).values({
    id: runId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    entityId: target.entityId,
    fileFieldId: target.fileFieldId,
    entityVersionId: target.entityVersionId,
    contentSha256: CONTENT_SHA256,
    basis: runBasis,
    status: "running",
    startedAt: new Date("2026-04-30T09:00:00.000Z"),
    total,
    requestedBy: ids.userA1,
    executor: DOCUMENT_REVIEW_RUN_EXECUTOR.WORKER,
  });
  return runId;
};

const seedFinding = async (
  runId: SafeId<"documentReviewRun">,
  target: ReviewTarget,
  payload: DocumentReviewFindingPayload,
): Promise<SafeId<"documentReviewFinding">> => {
  const findingId = toSafeId<"documentReviewFinding">(Bun.randomUUIDv7());
  await testDb.insert(documentReviewFindings).values({
    id: findingId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    runId,
    entityId: target.entityId,
    fileFieldId: target.fileFieldId,
    entityVersionId: target.entityVersionId,
    positionId: payload.finding.positionId,
    positionTitle: payload.finding.issue,
    outcome: payload.finding.verdict,
    payload,
  });
  return findingId;
};

const finalize = async (
  runId: SafeId<"documentReviewRun">,
  target: ReviewTarget,
  expectedFindingCount: number,
) =>
  await memberScopedDb(testDb, {
    organizationId: ids.orgA,
    workspaceIds: [ids.wsA1],
    userId: ids.userA1,
  })(
    async (tx) =>
      await finalizeReviewRun({
        tx,
        workspaceId: ids.wsA1,
        runId,
        entityId: target.entityId,
        fileFieldId: target.fileFieldId,
        executor: DOCUMENT_REVIEW_RUN_EXECUTOR.WORKER,
        fixStaging: {
          type: REVIEW_FIX_STAGING.stage,
          sourceDataWorkspaceIds: [],
        },
        expectedFindingCount,
      }),
  );

const suggestionsFor = async (findingId: SafeId<"documentReviewFinding">) =>
  await testDb
    .select({
      id: docxSuggestions.id,
      opPayload: docxSuggestions.opPayload,
      comment: docxSuggestions.comment,
      severity: docxSuggestions.severity,
      area: docxSuggestions.area,
      status: docxSuggestions.status,
      originThreadId: docxSuggestions.originThreadId,
    })
    .from(docxSuggestions)
    .where(eq(docxSuggestions.originReviewFindingId, findingId));

const findingState = async (findingId: SafeId<"documentReviewFinding">) => {
  const rows = await testDb
    .select({
      decision: documentReviewFindings.decision,
      decidedBy: documentReviewFindings.decidedBy,
      applicationStatus: documentReviewFindings.applicationStatus,
      appliedBy: documentReviewFindings.appliedBy,
    })
    .from(documentReviewFindings)
    .where(eq(documentReviewFindings.id, findingId));
  return rows.at(0);
};

/** One finding's decision history, oldest first. */
const decisionHistory = async (findingId: SafeId<"documentReviewFinding">) =>
  await testDb
    .select({
      decision: documentReviewFindingDecisions.decision,
      actorId: documentReviewFindingDecisions.actorId,
    })
    .from(documentReviewFindingDecisions)
    .where(eq(documentReviewFindingDecisions.findingId, findingId))
    .orderBy(
      asc(documentReviewFindingDecisions.createdAt),
      asc(documentReviewFindingDecisions.id),
    );

const auditEvents: AuditEvent[] = [];
const recordAuditEvent: AuditRecorder = async (_tx, event) => {
  auditEvents.push(...(Array.isArray(event) ? event : [event]));
};

type WorkspaceTestContext = {
  memberRole: AuthorizedMemberRole;
  recordAuditEvent: AuditRecorder;
  request: Request;
  route: string;
  safeDb: ReturnType<typeof createSafeDb<TestDatabaseTransaction>>;
  scopedDb: ReturnType<typeof createScopedDb<TestDatabaseTransaction>>;
  session: { activeOrganizationId: SafeId<"organization"> };
  user: { id: SafeId<"user"> };
  workspaceId: SafeId<"workspace">;
};

const workspaceContext = (): WorkspaceTestContext => ({
  memberRole: sessionMemberRole("owner"),
  recordAuditEvent,
  request: new Request("https://example.test/docx-suggestions"),
  route: "/document-review/suggestion-staging",
  safeDb: createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  scopedDb: createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  session: { activeOrganizationId: ids.orgA },
  user: { id: ids.userA1 },
  workspaceId: ids.wsA1,
});

const runHandler = async (
  endpoint: { handler: (context: never) => Promise<unknown> },
  requestShape: Record<string, unknown>,
): Promise<unknown> => {
  try {
    return await endpoint.handler(
      asTestRaw<never>({ ...workspaceContext(), ...requestShape }),
    );
  } catch (error) {
    return error;
  }
};

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  try {
    if (seededRunIds.length > 0) {
      await testDb
        .delete(documentReviewRuns)
        .where(inArray(documentReviewRuns.id, seededRunIds));
    }
  } finally {
    await releaseRlsFixture();
  }
});

/** The reviewed clauses, in document order, under ids that outlive an edit. */
const CLAUSES = [
  { blockId: "00000001", text: "4.1 Send invoices by email." },
  { blockId: "00000002", text: "4.2 Payment is due in 60 days." },
] as const;
const REWORDED = [
  "4.1 The supplier bills quarterly.",
  "4.2 The parties settle accounts at year end.",
];

const openContract = async (texts: readonly string[]) => {
  const document = createEmptyDocument();
  document.package.document.content = CLAUSES.map(({ blockId }, index) => ({
    type: "paragraph",
    paraId: blockId,
    formatting: { styleId: "Normal" },
    content: [
      {
        type: "run",
        formatting: {},
        content: [{ type: "text", text: texts[index] ?? panic("No clause") }],
      },
    ],
  }));
  return await FolioDocxReviewer.fromBuffer(await createDocx(document));
};

const contractText = (reviewer: FolioDocxReviewer) =>
  reviewer.getContent().map(({ text }) => text);

/** Accepts a stored proposal with nothing but what its row says. */
const applyStored = (reviewer: FolioDocxReviewer, opPayload: unknown) =>
  reviewer.applyDocumentOperations(
    parseBlockGuardedFolioDocumentOperationBatch({
      version: FOLIO_DOCUMENT_OPERATION_CONTRACT_VERSION,
      mode: "direct",
      operations: readReviewReplacements(opPayload) ?? [opPayload],
    }),
    { undefinedReferences: "refuse" },
  );

type FixCase = {
  delta: ReviewDelta;
  cited: readonly (typeof CLAUSES)[number][];
  proposedText: string;
  accepted: readonly string[];
  /** The contract after accepting the proposal over reworded clauses. */
  acceptedAfterRewording: readonly string[];
};

const FIX_CASES = {
  replaceInBlock: {
    delta: {
      kind: "parameter",
      target: {
        text: "60 days",
        value: 60,
        unit: "days",
        citation: CLAUSES[1],
      },
      standard: {
        text: "30 days",
        value: 30,
        unit: "days",
        citation: { blockId: "standard", text: "Payment is due in 30 days." },
      },
    },
    cited: [CLAUSES[1]],
    proposedText: "30 days",
    accepted: [CLAUSES[0].text, "4.2 Payment is due in 30 days."],
    acceptedAfterRewording: REWORDED,
  },
  replaceParagraphs: {
    delta: { kind: "language" },
    cited: CLAUSES,
    proposedText: "4.1 Send invoices by post.\n4.2 Payment is due in 30 days.",
    accepted: ["4.1 Send invoices by post.", "4.2 Payment is due in 30 days."],
    acceptedAfterRewording: REWORDED,
  },
  replaceBlock: {
    delta: { kind: "language" },
    cited: [CLAUSES[1]],
    proposedText: "4.2 Pay every invoice within 30 days.",
    accepted: [CLAUSES[0].text, "4.2 Pay every invoice within 30 days."],
    acceptedAfterRewording: REWORDED,
  },
  // An addition replaces no wording, so newer wording around it stands.
  insertAfterBlock: {
    delta: {
      kind: "presence",
      term: "Interest",
      inTarget: false,
      inStandard: true,
    },
    cited: [CLAUSES[1]],
    proposedText: "Interest accrues on late payment.",
    accepted: [
      ...CLAUSES.map(({ text }) => text),
      "Interest accrues on late payment.",
    ],
    acceptedAfterRewording: [...REWORDED, "Interest accrues on late payment."],
  },
} as const satisfies Record<GroundedReviewFix["kind"], FixCase>;

describe("every kind of fix, from the reading to the accepted edit", () => {
  test.each(Object.entries(FIX_CASES))(
    "%s applies to the text it was read from and never over newer text",
    async (kind, { delta, cited, proposedText, accepted, ...stale }) => {
      const reviewed = await openContract(CLAUSES.map(({ text }) => text));
      const { anchors } = reviewed.snapshot();
      const fix = buildGroundedReviewFix({
        delta,
        targetAnchors: cited.map((clause) => ({
          ...clause,
          blockContentHash:
            anchors[clause.blockId]?.contentHash ?? panic("Unread clause"),
        })),
        proposedText,
        supportingEvidenceVerified: true,
        deviatingBlockId: null,
        targetLanguage: "EN-GB",
      });
      expect(fix).toMatchObject({ kind });

      const target = reviewTarget();
      const runId = await seedRunningRun(target, 1);
      const findingId = await seedFinding(runId, target, {
        finding: {
          ...payloadWithoutFix.finding,
          issue: "Payment terms",
          verdict: "deviation",
          citations: [...cited],
          delta,
          fix,
        },
      });
      expect(await finalize(runId, target, 1)).toMatchObject({
        type: "completed",
        staged: 1,
      });
      const [staged] = await suggestionsFor(findingId);

      expect(applyStored(reviewed, staged?.opPayload).skipped).toEqual([]);
      expect(contractText(reviewed)).toEqual([...accepted]);

      const reworded = await openContract(REWORDED);
      applyStored(reworded, staged?.opPayload);
      expect(contractText(reworded)).toEqual([...stale.acceptedAfterRewording]);
    },
  );
});

describe("review fixes staged as folio suggestions", () => {
  // The review no longer holds the text it read, and today's text is not it.
  test("does not stage a whole-paragraph fix recorded without its content hash", async () => {
    const target = reviewTarget();
    const runId = await seedRunningRun(target, 1);
    const findingId = await seedFinding(runId, target, {
      finding: {
        ...payloadWithoutFix.finding,
        verdict: "deviation",
        citations: [CLAUSES[1]],
        fix: {
          kind: "replaceBlock",
          blockId: CLAUSES[1].blockId,
          text: "4.2 Pay every invoice within 30 days.",
        },
      },
    });
    expect(await finalize(runId, target, 1)).toMatchObject({
      type: "completed",
      committed: 1,
      staged: 0,
      refused: [{ _tag: "RefusedReviewFixError" }],
    });
    expect(await suggestionsFor(findingId)).toHaveLength(0);
  });

  test("queues only the changed paragraph of a numbered clause", async () => {
    const target = reviewTarget();
    const runId = await seedRunningRun(target, 1);
    const invoices = "4.1 Send invoices by email.";
    const payment = "4.2 Payment is due in 60 days.";
    const proposed = "4.2 Payment is due in 30 days.";
    const blockContentHash = "a".repeat(32);
    const citations = [
      { blockId: "para-1", text: invoices, blockContentHash },
      { blockId: "para-2", text: payment, blockContentHash },
    ];
    const delta = { kind: "language" } as const;
    const findingId = await seedFinding(runId, target, {
      finding: {
        ...payloadWithoutFix.finding,
        issue: "Payment terms",
        verdict: "deviation",
        citations,
        delta,
        fix: buildGroundedReviewFix({
          delta,
          targetAnchors: citations,
          proposedText: `${invoices}\n${proposed}`,
          supportingEvidenceVerified: true,
          deviatingBlockId: null,
          targetLanguage: "EN-GB",
        }),
      },
    });
    await finalize(runId, target, 1);
    const staged = await suggestionsFor(findingId);
    expect(staged).toHaveLength(1);
    expect(staged.at(0)?.opPayload).toEqual({
      id: findingId,
      type: "replaceInBlock",
      blockId: "para-2",
      find: payment,
      replace: proposed,
    });
  });

  test("a multi-paragraph change persists as one replayable decision", async () => {
    const target = reviewTarget();
    const runId = await seedRunningRun(target, 1);
    const invoices = "4.1 Send invoices by email.";
    const payment = "4.2 Payment is due in 60 days.";
    const updatedInvoices = "4.1 Send invoices by post.";
    const updatedPayment = "4.2 Payment is due in 30 days.";
    const blockContentHash = "a".repeat(32);
    const citations = [
      { blockId: "para-2", text: payment, blockContentHash },
      { blockId: "para-1", text: invoices, blockContentHash },
    ];
    const delta = { kind: "language" } as const;
    const findingId = await seedFinding(runId, target, {
      finding: {
        ...payloadWithoutFix.finding,
        verdict: "deviation",
        citations,
        delta,
        fix: buildGroundedReviewFix({
          delta,
          targetAnchors: citations,
          proposedText: `${updatedInvoices}\n${updatedPayment}`,
          supportingEvidenceVerified: true,
          deviatingBlockId: null,
          targetLanguage: "EN-GB",
        }),
      },
    });
    expect(await finalize(runId, target, 1)).toMatchObject({ staged: 1 });
    expect(await finalize(runId, target, 1)).toMatchObject({ staged: 0 });
    const staged = await suggestionsFor(findingId);
    expect(staged).toHaveLength(1);
    expect(staged.at(0)?.opPayload).toEqual({
      type: "reviewReplacements",
      operations: [
        {
          id: `${findingId}:0`,
          type: "replaceInBlock",
          blockId: "para-1",
          find: invoices,
          replace: updatedInvoices,
        },
        {
          id: `${findingId}:1`,
          type: "replaceInBlock",
          blockId: "para-2",
          find: payment,
          replace: updatedPayment,
        },
      ],
    });
  });

  test("does not stage an older whole clause fix over the first of several cited blocks", async () => {
    const target = reviewTarget();
    const runId = await seedRunningRun(target, 1);
    const findingId = await seedFinding(runId, target, {
      finding: {
        ...payloadWithoutFix.finding,
        verdict: "deviation",
        citations: [
          { blockId: "para-1", text: "Send invoices by email." },
          { blockId: "para-2", text: "Payment is due in 60 days." },
        ],
        fix: {
          kind: "replaceBlock",
          blockId: "para-1",
          text: "Pay all invoices within 30 days.",
          blockContentHash: "a".repeat(32),
        },
      },
    });
    expect(await finalize(runId, target, 1)).toMatchObject({
      type: "completed",
      committed: 1,
      staged: 0,
      refused: [{ _tag: "RefusedReviewFixError" }],
    });
    expect(await suggestionsFor(findingId)).toHaveLength(0);
  });

  // The findings are the review's answer. One proposal folio does not accept
  // costs that proposal, not the review or the proposals beside it.
  test("completes the run and stages the other fixes when folio refuses one", async () => {
    const target = reviewTarget();
    const runId = await seedRunningRun(target, 2);
    const refusedFindingId = await seedFinding(runId, target, {
      finding: {
        ...payloadWithoutFix.finding,
        verdict: "deviation",
        // A paragraph batch holds at least two replacements.
        fix: {
          kind: "replaceParagraphs",
          replacements: [
            { blockId: "para-1", find: "by email", replace: "by post" },
          ],
        },
      },
    });
    const stagedFindingId = await seedFinding(runId, target, payloadWithFix);

    const finalized = await finalize(runId, target, 2);
    expect(finalized).toMatchObject({
      type: "completed",
      committed: 2,
      staged: 1,
      refused: [{ _tag: "RefusedReviewFixError" }],
    });
    expect(await suggestionsFor(refusedFindingId)).toHaveLength(0);
    expect(await findingState(refusedFindingId)).toMatchObject({
      decision: "open",
    });
    expect(await suggestionsFor(stagedFindingId)).toHaveLength(1);
    expect(await finalize(runId, target, 2)).toMatchObject({
      type: "completed",
      staged: 0,
      refused: [],
    });
    const [run] = await testDb
      .select({
        status: documentReviewRuns.status,
        errorCode: documentReviewRuns.errorCode,
      })
      .from(documentReviewRuns)
      .where(eq(documentReviewRuns.id, runId));
    expect(run).toEqual({ status: "completed", errorCode: null });
  });

  test("completing a run stages one suggestion per grounded fix, and only once", async () => {
    const target = reviewTarget();
    const runId = await seedRunningRun(target, 2);
    const fixedFindingId = await seedFinding(runId, target, payloadWithFix);
    const openFindingId = await seedFinding(runId, target, payloadWithoutFix);

    const finalized = await finalize(runId, target, 2);
    expect(finalized).toEqual({
      type: "completed",
      committed: 2,
      carried: 0,
      staged: 1,
      skippedForPendingLimit: 0,
      skippedForUnreadableReference: 0,
      refused: [],
    });

    const staged = await suggestionsFor(fixedFindingId);
    expect(staged).toHaveLength(1);
    const suggestion = staged.at(0);
    expect(suggestion?.opPayload).toEqual({
      id: fixedFindingId,
      type: "replaceInBlock",
      blockId: "para-4",
      find: "12 months",
      replace: "6 months",
    });
    // `blocker` maps onto the editor's top severity; the area is the position's
    // own issue; and the comment is never the rationale or a reference quote.
    expect(suggestion?.severity).toBe("high");
    expect(suggestion?.area).toBe(FIXED_ISSUE);
    expect(suggestion?.comment).toBeNull();
    expect(suggestion?.status).toBe("pending");
    expect(suggestion?.originThreadId).toBeNull();

    // A finding the engine could not ground stages nothing at all.
    expect(await suggestionsFor(openFindingId)).toHaveLength(0);

    // A redelivered completion converges on the row it already wrote.
    const refinalized = await finalize(runId, target, 2);
    expect(refinalized).toEqual({
      type: "completed",
      committed: 2,
      carried: 0,
      staged: 0,
      skippedForPendingLimit: 0,
      skippedForUnreadableReference: 0,
      refused: [],
    });
    expect(await suggestionsFor(fixedFindingId)).toHaveLength(1);
  });

  test("resolving the staged suggestion resolves the finding it came from", async () => {
    const target = reviewTarget();
    const runId = await seedRunningRun(target, 1);
    const findingId = await seedFinding(runId, target, payloadWithFix);
    await finalize(runId, target, 1);
    const suggestionId = (await suggestionsFor(findingId)).at(0)?.id;
    expect(suggestionId).toBeDefined();
    if (suggestionId === undefined) {
      return;
    }

    auditEvents.length = 0;
    const accepted = await runHandler(resolveDocxSuggestion, {
      params: {
        workspaceId: ids.wsA1,
        entityId: target.entityId,
        suggestionId,
      },
      body: { status: "accepted", appliedMode: "suggested" },
    });
    expect(accepted).toEqual({ updated: true });

    // Accepting is both halves at once: the reviewer's decision and the durable
    // application of the edit.
    expect(await findingState(findingId)).toEqual({
      decision: "accepted",
      decidedBy: ids.userA1,
      applicationStatus: "applied",
      appliedBy: ids.userA1,
    });
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents.at(0)?.resourceId).toBe(runId);
    // The decision taken on the suggestion surface enters the same history
    // the review list writes.
    expect(await decisionHistory(findingId)).toEqual([
      { decision: "accepted", actorId: ids.userA1 },
    ]);

    // Reverting withdraws both, leaving the finding as the engine produced it.
    const reverted = await runHandler(revertDocxSuggestion, {
      params: {
        workspaceId: ids.wsA1,
        entityId: target.entityId,
        suggestionId,
      },
    });
    expect(reverted).toEqual({ updated: true });
    expect(await findingState(findingId)).toEqual({
      decision: "open",
      decidedBy: null,
      applicationStatus: "pending",
      appliedBy: null,
    });
    // Reopening is a transition too: it appends, it never erases.
    expect(await decisionHistory(findingId)).toEqual([
      { decision: "accepted", actorId: ids.userA1 },
      { decision: null, actorId: ids.userA1 },
    ]);
  });

  test("rejecting the staged suggestion dismisses the finding without applying it", async () => {
    const target = reviewTarget();
    const runId = await seedRunningRun(target, 1);
    const findingId = await seedFinding(runId, target, payloadWithFix);
    await finalize(runId, target, 1);
    const suggestionId = (await suggestionsFor(findingId)).at(0)?.id;
    expect(suggestionId).toBeDefined();
    if (suggestionId === undefined) {
      return;
    }

    const rejected = await runHandler(resolveDocxSuggestion, {
      params: {
        workspaceId: ids.wsA1,
        entityId: target.entityId,
        suggestionId,
      },
      body: { status: "rejected" },
    });
    expect(rejected).toEqual({ updated: true, ownDraftText: "none" });

    expect(await findingState(findingId)).toEqual({
      decision: "dismissed",
      decidedBy: ids.userA1,
      applicationStatus: "pending",
      appliedBy: null,
    });
    expect(await decisionHistory(findingId)).toEqual([
      { decision: "rejected", actorId: ids.userA1 },
    ]);
  });
});

type CappedReviewTarget = ReviewTarget & {
  pendingIds: SafeId<"docxSuggestion">[];
};

// A document of its own, filled to its pending cap, so the cap cannot crowd
// the other cases in this file.
const seedCappedTarget = async (): Promise<CappedReviewTarget> => {
  const entityId = toSafeId<"entity">(Bun.randomUUIDv7());
  const entityVersionId = toSafeId<"entityVersion">(Bun.randomUUIDv7());
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId: ids.wsA1,
    kind: "document",
    name: "capped-review-document",
  });
  await testDb.insert(entityVersions).values({
    id: entityVersionId,
    workspaceId: ids.wsA1,
    entityId,
  });
  const pendingIds = Array.from({ length: DOCX_SUGGESTIONS_PENDING_MAX }, () =>
    toSafeId<"docxSuggestion">(Bun.randomUUIDv7()),
  );
  await testDb.insert(docxSuggestions).values(
    pendingIds.map((id, index) => ({
      id,
      workspaceId: ids.wsA1,
      entityId,
      opPayload: {
        id: `chat-${index}`,
        type: "replaceInBlock",
        blockId: "para-1",
        find: "before",
        replace: "after",
      },
      severity: "medium" as const,
      area: "chat",
      status: "pending" as const,
    })),
  );
  return {
    entityId,
    entityVersionId,
    fileFieldId: toSafeId<"field">(Bun.randomUUIDv7()),
    pendingIds,
  };
};

describe("a re-run after the reviewer dismissed a staged fix", () => {
  const basisWithRule = (ruleText: string): DocumentReviewRunBasis => ({
    ...basis,
    playbook: {
      ...basis.playbook,
      definitionSnapshot: {
        name: "Time bars",
        positions: {
          version: 3,
          items: [
            {
              mode: "graded",
              sourceId: FIXED_POSITION_ID,
              issue: FIXED_ISSUE,
              severity: "blocker",
              standard: {
                source: "tiers",
                tiers: {
                  acceptable: {
                    rules: [
                      {
                        id: "44444444-4444-4444-8444-444444444444",
                        text: ruleText,
                      },
                    ],
                  },
                  fallback: { entries: [] },
                  notAcceptable: { rules: [] },
                },
              },
              ask: { mode: "auto" },
              enabled: true,
            },
          ],
        },
        scope: null,
      },
    },
  });

  const rerun = async (priorRule: string, currentRule: string) => {
    const target = reviewTarget();
    const firstRun = await seedRunningRun(target, 1, basisWithRule(priorRule));
    const firstFinding = await seedFinding(firstRun, target, payloadWithFix);
    await finalize(firstRun, target, 1);
    await testDb
      .update(documentReviewFindings)
      .set({
        decision: "dismissed",
        decidedBy: ids.userA1,
        decidedAt: new Date("2026-01-15T10:00:00.000Z"),
      })
      .where(eq(documentReviewFindings.id, firstFinding));

    const secondRun = await seedRunningRun(
      target,
      1,
      basisWithRule(currentRule),
    );
    const secondFinding = await seedFinding(secondRun, target, payloadWithFix);
    const finalized = await finalize(secondRun, target, 1);
    return {
      finalized,
      state: await findingState(secondFinding),
      suggestions: await suggestionsFor(secondFinding),
    };
  };

  test("keeps the decision and stages nothing while the rules are unchanged", async () => {
    const { finalized, state, suggestions } = await rerun(
      "No longer than 6 months",
      "No longer than 6 months",
    );

    expect(finalized).toMatchObject({ carried: 1, staged: 0 });
    expect(state?.decision).toBe("dismissed");
    expect(suggestions).toHaveLength(0);
  });

  test("reopens the finding and stages its fix again when the rules changed", async () => {
    const { finalized, state, suggestions } = await rerun(
      "No longer than 6 months",
      "No longer than 3 months",
    );

    expect(finalized).toMatchObject({ carried: 0, staged: 1 });
    expect(state?.decision).toBe("open");
    expect(suggestions).toHaveLength(1);
  });
});

describe("review fixes and the document's pending suggestion cap", () => {
  test("a document at its cap leaves new fixes unstaged and reports them without failing the run", async () => {
    const target = await seedCappedTarget();
    const runId = await seedRunningRun(target, 1);
    const findingId = await seedFinding(runId, target, payloadWithFix);

    expect(await finalize(runId, target, 1)).toEqual({
      type: "completed",
      committed: 1,
      carried: 0,
      staged: 0,
      skippedForPendingLimit: 1,
      skippedForUnreadableReference: 0,
      refused: [],
    });
    expect(await suggestionsFor(findingId)).toHaveLength(0);

    // Room frees up, and a redelivered completion stages the fix.
    const freedId =
      target.pendingIds.at(0) ?? panic("The seeded pending row is missing");
    await testDb
      .update(docxSuggestions)
      .set(docxSuggestionStateFields("rejected"))
      .where(eq(docxSuggestions.id, freedId));
    expect(await finalize(runId, target, 1)).toEqual({
      type: "completed",
      committed: 1,
      carried: 0,
      staged: 1,
      skippedForPendingLimit: 0,
      skippedForUnreadableReference: 0,
      refused: [],
    });

    // At the cap again, the fix is already staged: it would insert nothing,
    // so it is not reported as skipped either.
    expect(await finalize(runId, target, 1)).toEqual({
      type: "completed",
      committed: 1,
      carried: 0,
      staged: 0,
      skippedForPendingLimit: 0,
      skippedForUnreadableReference: 0,
      refused: [],
    });
    expect(await suggestionsFor(findingId)).toHaveLength(1);
  });
});

describe("a review whose reference text comes from another matter", () => {
  const database = () => applicationRoleDatabase(testDb);

  const pinnedReference = (workspaceId: SafeId<"workspace">) => ({
    workspaceId,
    fileFieldId: ids.fieldA2,
    entityId: ids.entityA2,
    entityVersionId: ids.entityVersionA2,
    contentSha256: CONTENT_SHA256,
    workspaceName: "Reference matter",
    name: "Reference document",
  });

  const withReferences = (
    ...workspaceIds: SafeId<"workspace">[]
  ): DocumentReviewRunBasis => ({
    ...basis,
    references: workspaceIds.map(pinnedReference),
  });

  /** A playbook saved out of an earlier review: its positions quote another
   *  matter, and the run itself pins no references. */
  const withQuotedPosition = (
    workspaceId: SafeId<"workspace">,
    enabled = true,
  ): DocumentReviewRunBasis => ({
    ...basis,
    playbook: {
      ...basis.playbook,
      definitionSnapshot: {
        name: basis.playbook.definitionSnapshot.name,
        positions: {
          version: 3,
          items: [
            {
              mode: "graded",
              sourceId: FIXED_POSITION_ID,
              issue: FIXED_ISSUE,
              severity: "blocker",
              standard: {
                source: "reference",
                termKind: "parameter",
                passages: [
                  {
                    id: Bun.randomUUIDv7(),
                    workspaceId,
                    entityId: ids.entityA2,
                    fileFieldId: ids.fieldA2,
                    entityVersionId: ids.entityVersionA2,
                    blockId: "para-9",
                  },
                ],
              },
              ask: { mode: "auto" },
              enabled,
            },
          ],
        },
      },
    },
  });

  /** Completes through the worker's own handles, under the application role. */
  const finalizeAsWorker = async (runBasis: DocumentReviewRunBasis) => {
    const target = reviewTarget();
    const runId = await seedRunningRun(target, 1, runBasis);
    const findingId = await seedFinding(runId, target, payloadWithFix);
    const finish = async () =>
      await finalizeWorkerRun({
        actor: createRootRunActor(
          {
            organizationId: ids.orgA,
            userId: ids.userA1,
            workspaceId: ids.wsA1,
            runId,
          },
          brandPersistedDocumentReviewRunId,
          database(),
        ),
        basis: runBasis,
        entityId: target.entityId,
        fileFieldId: target.fileFieldId,
        expectedFindingCount: 1,
      });
    return { runId, findingId, finish };
  };

  const stagedSources = async (
    findingId: SafeId<"documentReviewFinding">,
  ): Promise<string[][]> => {
    const rows = await testDb
      .select({ sources: docxSuggestions.sourceDataWorkspaceIds })
      .from(docxSuggestions)
      .where(eq(docxSuggestions.originReviewFindingId, findingId));
    return rows.map(({ sources }) => sources);
  };

  const runState = async (runId: SafeId<"documentReviewRun">) => {
    const rows = await testDb
      .select({
        status: documentReviewRuns.status,
        fixesWithheld: documentReviewRuns.fixesWithheld,
      })
      .from(documentReviewRuns)
      .where(eq(documentReviewRuns.id, runId));
    return rows.at(0);
  };

  const withoutReferenceMembership = async <T>(
    fn: () => Promise<T>,
  ): Promise<T> => {
    const removed = await testDb
      .delete(workspaceMembers)
      .where(eq(workspaceMembers.id, ids.memberA1wsA2))
      .returning();
    try {
      return await fn();
    } finally {
      await testDb.insert(workspaceMembers).values(removed);
    }
  };

  const STAGED = {
    type: "completed" as const,
    committed: 1,
    carried: 0,
    staged: 1,
    skippedForPendingLimit: 0,
    skippedForUnreadableReference: 0,
    refused: [],
  };
  const WITHHELD = {
    type: "completed" as const,
    committed: 1,
    carried: 0,
    staged: 0,
    skippedForPendingLimit: 0,
    skippedForUnreadableReference: 1,
    refused: [],
  };

  afterEach(async () => {
    await testDb
      .delete(docxSuggestions)
      .where(isNotNull(docxSuggestions.originReviewFindingId));
  });

  test.each([
    ["a pinned reference", () => withReferences(ids.wsA2)],
    [
      "a position quoted by a saved playbook",
      () => withQuotedPosition(ids.wsA2),
    ],
  ])(
    "stages fixes that record %s's matter when the requester can open it",
    async (_label, runBasis) => {
      const { runId, findingId, finish } = await finalizeAsWorker(runBasis());

      expect(await finish()).toEqual(STAGED);
      expect(await runState(runId)).toEqual({
        status: "completed",
        fixesWithheld: 0,
      });
      expect(await stagedSources(findingId)).toEqual([[ids.wsA2]]);

      // A replay converges on the rows the first pass wrote.
      expect(await finish()).toEqual({ ...STAGED, staged: 0 });
      expect(await stagedSources(findingId)).toEqual([[ids.wsA2]]);
    },
  );

  test("a reference in the reviewed matter records no other source", async () => {
    const { findingId, finish } = await finalizeAsWorker(
      withReferences(ids.wsA1),
    );

    expect(await finish()).toEqual(STAGED);
    expect(await stagedSources(findingId)).toEqual([[]]);
  });

  test("withholds fixes and completes when the requester lost the reference matter", async () => {
    await withoutReferenceMembership(async () => {
      const { runId, findingId, finish } = await finalizeAsWorker(
        withReferences(ids.wsA2),
      );

      expect(await finish()).toEqual(WITHHELD);
      expect(await runState(runId)).toEqual({
        status: "completed",
        fixesWithheld: 1,
      });
      expect(await stagedSources(findingId)).toEqual([]);
      expect(await findingState(findingId)).toMatchObject({ decision: "open" });

      expect(await finish()).toEqual(WITHHELD);
      expect(await stagedSources(findingId)).toEqual([]);
    });
  });

  test("a disabled position's matter neither withholds fixes nor is recorded", async () => {
    // The requester cannot open wsB1, but the position quoting it is disabled.
    const { findingId, finish } = await finalizeAsWorker(
      withQuotedPosition(ids.wsB1, false),
    );

    expect(await finish()).toEqual(STAGED);
    expect(await stagedSources(findingId)).toEqual([[]]);
  });

  test("a replay that can stage withheld fixes clears the withheld count", async () => {
    const { runId, findingId, finish } = await finalizeAsWorker(
      withReferences(ids.wsA2),
    );
    await withoutReferenceMembership(async () => {
      expect(await finish()).toEqual(WITHHELD);
    });

    expect(await finish()).toEqual(STAGED);
    expect(await runState(runId)).toEqual({
      status: "completed",
      fixesWithheld: 0,
    });
    expect(await stagedSources(findingId)).toEqual([[ids.wsA2]]);
  });

  test("a replay after losing the reference matter does not count fixes already staged", async () => {
    const { runId, findingId, finish } = await finalizeAsWorker(
      withReferences(ids.wsA2),
    );
    expect(await finish()).toEqual(STAGED);

    await withoutReferenceMembership(async () => {
      expect(await finish()).toEqual({
        ...WITHHELD,
        skippedForUnreadableReference: 0,
        refused: [],
      });
    });
    expect(await runState(runId)).toEqual({
      status: "completed",
      fixesWithheld: 0,
    });
    expect(await stagedSources(findingId)).toEqual([[ids.wsA2]]);
  });

  test("withholds every fix when only one of two reference matters is readable", async () => {
    // The requester is a member of wsB1, but it belongs to another organization.
    const { runId, findingId, finish } = await finalizeAsWorker(
      withReferences(ids.wsA2, ids.wsB1),
    );

    expect(await finish()).toEqual(WITHHELD);
    expect(await runState(runId)).toEqual({
      status: "completed",
      fixesWithheld: 1,
    });
    expect(await stagedSources(findingId)).toEqual([]);
  });

  test("withholds fixes when a reference matter is being deleted", async () => {
    const { runId, findingId, finish } = await finalizeAsWorker(
      withReferences(ids.wsA2),
    );
    await testDb
      .update(workspaces)
      .set({ status: WORKSPACE_STATUS.deleting })
      .where(eq(workspaces.id, ids.wsA2));
    try {
      expect(await finish()).toEqual(WITHHELD);
      expect(await runState(runId)).toEqual({
        status: "completed",
        fixesWithheld: 1,
      });
      expect(await stagedSources(findingId)).toEqual([]);
    } finally {
      await testDb
        .update(workspaces)
        .set({ status: WORKSPACE_STATUS.active })
        .where(eq(workspaces.id, ids.wsA2));
    }
  });

  test("a staged fix is readable only while its reader can open the source matter", async () => {
    const { findingId, finish } = await finalizeAsWorker(
      withReferences(ids.wsA2),
    );
    await finish();
    const readerSees = async () =>
      await createRootMembershipScopedDb(
        { organizationId: ids.orgA, userId: ids.userA1 },
        database(),
      )(
        async (tx) =>
          await tx
            .select({ id: docxSuggestions.id })
            .from(docxSuggestions)
            .where(
              and(
                eq(docxSuggestions.originReviewFindingId, findingId),
                eq(docxSuggestions.workspaceId, ids.wsA1),
              ),
            ),
      );

    expect(await readerSees()).toHaveLength(1);
    await withoutReferenceMembership(async () => {
      expect(await readerSees()).toHaveLength(0);
    });
  });
});
