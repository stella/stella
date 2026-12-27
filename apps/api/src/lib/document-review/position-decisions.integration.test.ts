/**
 * The decision overlay: what an organization has actually done with a position,
 * counted from the findings themselves.
 *
 * Exercised against the real schema because the whole point is one grouped
 * statement — the counts, the run denominator, and the pick of the latest
 * accepted fix text all come out of SQL, so nothing here is provable in memory.
 */

import { panic } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { inArray } from "drizzle-orm";

import { documentReviewFindings, documentReviewRuns } from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { StoredReviewFix } from "@/api/lib/document-review/contract";
import { readPositionDecisionOverlay } from "@/api/lib/document-review/position-decisions";
import type {
  DocumentReviewDecision,
  DocumentReviewFindingPayload,
  DocumentReviewRunBasis,
} from "@/api/lib/document-review/run-contract";
import { membershipScopedDb } from "@/api/tests/helpers/application-role-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

setDefaultTimeout(120_000);

let testDb: TestDatabase;
let ids: TestIds;

const seededRunIds: SafeId<"documentReviewRun">[] = [];

const DECIDED_POSITION_ID = "66666666-6666-4666-8666-666666666666";
const UNTOUCHED_POSITION_ID = "77777777-7777-4777-8777-777777777777";
const CONTENT_SHA256 = "e".repeat(64);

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
  perspective: { type: "neutral" },
  references: [],
};

const payloadWith = (
  fix: StoredReviewFix | null,
  standardSource: "tiers" | "reference",
  positionId: string,
): DocumentReviewFindingPayload => ({
  finding: {
    positionId,
    issue: "Leakage time bar",
    severity: "high",
    standardSource,
    verdict: "deviation",
    delta: { kind: "language" },
    extracted: null,
    rationale: null,
    citations: [],
    fix,
  },
});

const seedRun = async (
  organizationId: SafeId<"organization">,
  workspaceId: SafeId<"workspace">,
  runBasis: DocumentReviewRunBasis = basis,
): Promise<SafeId<"documentReviewRun">> => {
  const runId = toSafeId<"documentReviewRun">(Bun.randomUUIDv7());
  seededRunIds.push(runId);
  // Runs belong to a document of their own matter.
  const entityByWorkspace = new Map([
    [ids.wsA1, ids.entityA1],
    [ids.wsA2, ids.entityA2],
    [ids.wsB1, ids.entityB1],
  ]);
  await testDb.insert(documentReviewRuns).values({
    id: runId,
    organizationId,
    workspaceId,
    entityId:
      entityByWorkspace.get(workspaceId) ??
      panic("Seeded run matter has no fixture document"),
    fileFieldId: toSafeId<"field">(Bun.randomUUIDv7()),
    entityVersionId: toSafeId<"entityVersion">(Bun.randomUUIDv7()),
    contentSha256: CONTENT_SHA256,
    basis: runBasis,
    status: "completed",
    startedAt: new Date("2026-04-30T09:00:00.000Z"),
    finishedAt: new Date("2026-04-30T09:01:00.000Z"),
  });
  return runId;
};

type SeedFindingArgs = {
  runId: SafeId<"documentReviewRun">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  decision: DocumentReviewDecision;
  decidedAt: Date | null;
  fix: StoredReviewFix | null;
  standardSource?: "tiers" | "reference";
  positionId?: string;
};

const seedFinding = async ({
  runId,
  organizationId,
  workspaceId,
  decision,
  decidedAt,
  fix,
  standardSource = "tiers",
  positionId = DECIDED_POSITION_ID,
}: SeedFindingArgs): Promise<void> => {
  await testDb.insert(documentReviewFindings).values({
    id: toSafeId<"documentReviewFinding">(Bun.randomUUIDv7()),
    organizationId,
    workspaceId,
    runId,
    entityId: toSafeId<"entity">(Bun.randomUUIDv7()),
    fileFieldId: toSafeId<"field">(Bun.randomUUIDv7()),
    entityVersionId: toSafeId<"entityVersion">(Bun.randomUUIDv7()),
    positionId,
    positionTitle: "Leakage time bar",
    outcome: "deviation",
    payload: payloadWith(fix, standardSource, positionId),
    decision,
    ...(decidedAt === null ? {} : { decidedBy: null, decidedAt }),
  });
};

const overlay = async () =>
  await membershipScopedDb(testDb, {
    organizationId: ids.orgA,
    userId: ids.userA1,
  })(
    async (tx) =>
      await readPositionDecisionOverlay({
        tx,
        organizationId: ids.orgA,
        positionIds: [DECIDED_POSITION_ID, UNTOUCHED_POSITION_ID],
      }),
  );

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

describe("position decision overlay", () => {
  test("counts decisions per position and keeps the latest accepted fix text", async () => {
    const first = await seedRun(ids.orgA, ids.wsA1);
    const second = await seedRun(ids.orgA, ids.wsA1);
    const third = await seedRun(ids.orgA, ids.wsA1);

    await seedFinding({
      runId: first,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      decision: "accepted",
      decidedAt: new Date("2026-08-01T10:00:00.000Z"),
      fix: {
        kind: "replaceBlock",
        blockId: "para-4",
        text: "Claims must be notified within 6 months of Completion.",
      },
    });
    // Newer, and a parameter fix: its text is the replacement term, not a block.
    await seedFinding({
      runId: second,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      decision: "accepted",
      decidedAt: new Date("2026-08-20T10:00:00.000Z"),
      fix: {
        kind: "replaceInBlock",
        blockId: "para-4",
        find: "12 months",
        replace: "6 months",
      },
    });
    await seedFinding({
      runId: third,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      decision: "dismissed",
      decidedAt: new Date("2026-08-22T10:00:00.000Z"),
      fix: null,
    });

    // Another tenant graded the same position id; the organization predicate is
    // what keeps its decisions out of this answer.
    const foreign = await seedRun(ids.orgB, ids.wsB1);
    await seedFinding({
      runId: foreign,
      organizationId: ids.orgB,
      workspaceId: ids.wsB1,
      decision: "accepted",
      decidedAt: new Date("2026-08-24T10:00:00.000Z"),
      fix: {
        kind: "replaceBlock",
        blockId: "para-4",
        text: "Another tenant's wording",
      },
    });

    expect(await overlay()).toEqual({
      [DECIDED_POSITION_ID]: {
        accepted: 2,
        dismissed: 1,
        runs: 3,
        latestAcceptedFixText: "6 months",
      },
    });
  });

  test("an undecided finding still counts as a run that graded the position", async () => {
    const runId = await seedRun(ids.orgA, ids.wsA1);
    await seedFinding({
      runId,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      decision: "open",
      decidedAt: null,
      fix: null,
    });

    const summary = (await overlay())[DECIDED_POSITION_ID];
    expect(summary?.runs).toBe(4);
    expect(summary?.accepted).toBe(2);
    expect(summary?.dismissed).toBe(1);
  });

  test("a position no run has graded is absent rather than zeroed", async () => {
    expect(UNTOUCHED_POSITION_ID in (await overlay())).toBe(false);
  });

  test("asking about no positions asks the database nothing", async () => {
    expect(
      await readPositionDecisionOverlay({
        tx: transactionDouble({
          select: () => {
            throw new Error("unexpected query");
          },
        }),
        organizationId: ids.orgA,
        positionIds: [],
      }),
    ).toEqual({});
  });

  // A reference-graded fix restates its reference document: the overlay shows
  // its text to a reader who can open the passage's matter, and only counts it
  // for one who cannot.
  test("a reference-graded fix's text follows the reader's matter access", async () => {
    const REFERENCE_POSITION_ID = "99999999-9999-4999-8999-999999999999";
    const referenceBasis: DocumentReviewRunBasis =
      asTestRaw<DocumentReviewRunBasis>({
        ...basis,
        playbook: {
          ...basis.playbook,
          definitionSnapshot: {
            ...basis.playbook.definitionSnapshot,
            positions: {
              version: 3,
              items: [
                {
                  sourceId: REFERENCE_POSITION_ID,
                  mode: "graded",
                  standard: {
                    source: "reference",
                    termKind: "language",
                    passages: [
                      {
                        id: Bun.randomUUIDv7(),
                        workspaceId: ids.wsA1,
                        entityId: Bun.randomUUIDv7(),
                        fileFieldId: Bun.randomUUIDv7(),
                        entityVersionId: Bun.randomUUIDv7(),
                        blockId: "r-1",
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      });
    const runId = await seedRun(ids.orgA, ids.wsA2, referenceBasis);
    await seedFinding({
      runId,
      organizationId: ids.orgA,
      workspaceId: ids.wsA2,
      decision: "accepted",
      decidedAt: new Date("2026-08-30T10:00:00.000Z"),
      fix: {
        kind: "replaceBlock",
        blockId: "para-4",
        text: "Wording drawn from the reference document",
      },
      standardSource: "reference",
      positionId: REFERENCE_POSITION_ID,
    });

    const overlayFor = async (userId: SafeId<"user">) =>
      (
        await membershipScopedDb(testDb, {
          organizationId: ids.orgA,
          userId,
        })(
          async (tx) =>
            await readPositionDecisionOverlay({
              tx,
              organizationId: ids.orgA,
              positionIds: [REFERENCE_POSITION_ID],
            }),
        )
      )[REFERENCE_POSITION_ID];

    // userA1 belongs to wsA1, where the passage came from.
    expect(await overlayFor(ids.userA1)).toMatchObject({
      accepted: 1,
      latestAcceptedFixText: "Wording drawn from the reference document",
    });
    // userA2 belongs to wsA2 only: the decision counts, the text does not.
    expect(await overlayFor(ids.userA2)).toMatchObject({
      accepted: 1,
      latestAcceptedFixText: null,
    });
  });

  // One grading call can cover positions from several matters, so a fix on a
  // tier position can restate a reference graded beside it: its text follows
  // access to every matter the run's references came from.
  test("a tier fix's text follows access to the run's other reference matters", async () => {
    const TIERS_POSITION_ID = "88888888-8888-4888-8888-888888888888";
    const mixedBasis: DocumentReviewRunBasis =
      asTestRaw<DocumentReviewRunBasis>({
        ...basis,
        playbook: {
          ...basis.playbook,
          definitionSnapshot: {
            ...basis.playbook.definitionSnapshot,
            positions: {
              version: 3,
              items: [
                {
                  sourceId: "77777777-7777-4777-8777-777777777777",
                  mode: "graded",
                  standard: {
                    source: "reference",
                    termKind: "language",
                    passages: [
                      {
                        id: Bun.randomUUIDv7(),
                        workspaceId: ids.wsA1,
                        entityId: Bun.randomUUIDv7(),
                        fileFieldId: Bun.randomUUIDv7(),
                        entityVersionId: Bun.randomUUIDv7(),
                        blockId: "r-1",
                      },
                    ],
                  },
                },
                {
                  sourceId: TIERS_POSITION_ID,
                  mode: "graded",
                  standard: {
                    source: "tiers",
                    tiers: {
                      acceptable: { rules: [] },
                      fallback: { entries: [] },
                      notAcceptable: { rules: [] },
                    },
                  },
                },
              ],
            },
          },
        },
      });
    const runId = await seedRun(ids.orgA, ids.wsA2, mixedBasis);
    await seedFinding({
      runId,
      organizationId: ids.orgA,
      workspaceId: ids.wsA2,
      decision: "accepted",
      decidedAt: new Date("2026-08-30T10:00:00.000Z"),
      fix: {
        kind: "replaceBlock",
        blockId: "para-5",
        text: "Wording graded beside the reference",
      },
      standardSource: "tiers",
      positionId: TIERS_POSITION_ID,
    });

    const overlayFor = async (userId: SafeId<"user">) =>
      (
        await membershipScopedDb(testDb, {
          organizationId: ids.orgA,
          userId,
        })(
          async (tx) =>
            await readPositionDecisionOverlay({
              tx,
              organizationId: ids.orgA,
              positionIds: [TIERS_POSITION_ID],
            }),
        )
      )[TIERS_POSITION_ID];

    expect(await overlayFor(ids.userA1)).toMatchObject({
      accepted: 1,
      latestAcceptedFixText: "Wording graded beside the reference",
    });
    expect(await overlayFor(ids.userA2)).toMatchObject({
      accepted: 1,
      latestAcceptedFixText: null,
    });
  });
});
