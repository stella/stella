// The STELLA_RUN_POSTGRES_TESTS runner also executes this verification suite.
/**
 * The verdict and review invariants the verification tables state
 * themselves, so no writer (engine, handler, or a future import) can store a
 * claim whose verdict and score disagree, or rewrite a reviewer's action.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { organization } from "@/api/db/auth-schema";
import {
  entities,
  legalListClaimReviewEvents,
  legalListClaims,
  legalListVerificationBlocks,
  legalListVerificationRuns,
  workspaces,
} from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  CLAIM_REVIEW_EVENT_KINDS,
  CLAIM_REVIEW_REASON_RULE,
  VERIFICATION_LIMITS,
  VERIFICATION_RUN_ERROR_CODES,
} from "@/api/lib/lists/verification/contract";
import type {
  ClaimReviewAction,
  ClaimReviewEventKind,
} from "@/api/lib/lists/verification/contract";
import {
  createScopedQuery,
  getTestDb,
  releaseTestDb,
} from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
const organizationId = toSafeId<"organization">(`org_${Bun.randomUUIDv7()}`);
const workspaceId = createSafeId<"workspace">();
const runId = createSafeId<"legalListVerificationRun">();
const FACT = toSafeId<"entity">(Bun.randomUUIDv7());
const OTHER_FACT = toSafeId<"entity">(Bun.randomUUIDv7());

beforeAll(async () => {
  testDb = await getTestDb();
  await testDb.insert(organization).values({
    id: organizationId,
    name: "Verification test firm",
    slug: `verification-${Bun.randomUUIDv7()}`,
    createdAt: new Date(),
  });
  await testDb.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Verification matter",
    reference: Bun.randomUUIDv7().slice(0, 8),
  });
  const documentId1 = toSafeId<"entity">(Bun.randomUUIDv7());
  await testDb
    .insert(entities)
    .values({ id: documentId1, workspaceId, name: "Verification document" });
  await testDb.insert(legalListVerificationRuns).values({
    id: runId,
    organizationId,
    workspaceId,
    entityId: documentId1,
    fileFieldId: toSafeId<"field">(Bun.randomUUIDv7()),
    entityVersionId: toSafeId<"entityVersion">(Bun.randomUUIDv7()),
    contentSha256: "a".repeat(64),
    evidence: {
      listId: toSafeId<"legalList">(Bun.randomUUIDv7()),
      facts: [],
    },
    status: "completed",
  });
});

afterAll(async () => {
  await releaseTestDb();
});

let nextPosition = 0;

const claim = (
  overrides: Partial<typeof legalListClaims.$inferInsert>,
): typeof legalListClaims.$inferInsert => {
  nextPosition += 1;
  return {
    id: createSafeId<"legalListClaim">(),
    workspaceId,
    runId,
    position: nextPosition,
    type: "fact",
    state: "supported",
    score: 90,
    text: "I first met him on 9 March 2021.",
    anchor: { type: "docx-block", blockId: "p2", start: 0, end: 32 },
    refs: [{ factEntityId: FACT, rel: "supports" }],
    ...overrides,
  };
};

const rejects = async (values: typeof legalListClaims.$inferInsert) => {
  const outcome = await Promise.allSettled([
    testDb.insert(legalListClaims).values(values),
  ]).then(([settlement]) =>
    settlement.status === "fulfilled" ? "stored" : "rejected",
  );
  expect(outcome).toBe("rejected");
};

describe("verification claims", () => {
  test("a scored state always carries a 0-100 score", async () => {
    await rejects(claim({ state: "supported", score: null }));
    await rejects(claim({ state: "tension", score: 101 }));
    await rejects(claim({ state: "nocover", score: 40, refs: [] }));
  });

  test("only a fact is checkable, and a fact is never set aside", async () => {
    await rejects(claim({ type: "opinion" }));
    await rejects(claim({ state: "notverifiable", score: null }));
  });

  test("only a record conflict carries the two records", async () => {
    const conflict = {
      subject: "Date of the first meeting",
      factEntityIds: [FACT, OTHER_FACT],
      values: ["9 March 2021", "3 May 2021"],
      governingStates: ["supported", "contradicted"],
    } as const;
    await rejects(claim({ state: "recordconflict", score: null }));
    await rejects(claim({ recordConflict: conflict }));
    await testDb.insert(legalListClaims).values(
      claim({
        state: "recordconflict",
        score: null,
        recordConflict: conflict,
      }),
    );
  });
});

describe("verification claim qualifiers", () => {
  const silent = [
    { kind: "record-silent", explanation: "Background." },
  ] as const;

  test("only missing coverage is explained by a silent record", async () => {
    for (const state of ["supported", "tension", "contradicted"] as const) {
      await rejects(claim({ state, qualifiers: [...silent] }));
    }
    await testDb.insert(legalListClaims).values(
      claim({
        state: "nocover",
        score: null,
        refs: [],
        qualifiers: [...silent],
      }),
    );
  });

  test("a scope mismatch may sit beside a scored verdict", async () => {
    await testDb.insert(legalListClaims).values(
      claim({
        state: "tension",
        score: 40,
        qualifiers: [
          { kind: "scope-mismatch", explanation: "The fact covers 2020." },
        ],
      }),
    );
  });

  test("qualifiers are stored as a list", async () => {
    const outcome = await Promise.allSettled([
      testDb.execute(
        sql`UPDATE ${legalListClaims} SET qualifiers = '{}'::jsonb WHERE run_id = ${runId}`,
      ),
    ]).then(([settlement]) =>
      settlement.status === "fulfilled" ? "stored" : "rejected",
    );
    expect(outcome).toBe("rejected");
  });
});

describe("verification source text", () => {
  test("one ordinal belongs to one block in a run", async () => {
    const scopedQuery = createScopedQuery(testDb);
    const block = {
      runId,
      workspaceId,
      ordinal: 0,
      blockId: "p1",
      kind: "docx-block",
      pageNumber: null,
      text: "The full statement text.",
    } satisfies typeof legalListVerificationBlocks.$inferInsert;
    await scopedQuery([workspaceId], organizationId, async (tx) => {
      await tx.insert(legalListVerificationBlocks).values(block);
    });
    const duplicate = await Promise.allSettled([
      scopedQuery(
        [workspaceId],
        organizationId,
        async (tx) =>
          await tx
            .insert(legalListVerificationBlocks)
            .values({ ...block, blockId: "p2" }),
      ),
    ]).then(([settlement]) =>
      settlement.status === "fulfilled" ? "stored" : "rejected",
    );
    expect(duplicate).toBe("rejected");
  });

  test("deleting a run removes its pinned blocks", async () => {
    const cascadeRunId = createSafeId<"legalListVerificationRun">();
    const documentId2 = toSafeId<"entity">(Bun.randomUUIDv7());
    await testDb
      .insert(entities)
      .values({ id: documentId2, workspaceId, name: "Verification document" });
    await testDb.insert(legalListVerificationRuns).values({
      id: cascadeRunId,
      organizationId,
      workspaceId,
      entityId: documentId2,
      fileFieldId: toSafeId<"field">(Bun.randomUUIDv7()),
      entityVersionId: toSafeId<"entityVersion">(Bun.randomUUIDv7()),
      contentSha256: "b".repeat(64),
      evidence: {
        listId: toSafeId<"legalList">(Bun.randomUUIDv7()),
        facts: [],
      },
      status: "completed",
    });
    const scopedQuery = createScopedQuery(testDb);
    const remaining = await scopedQuery(
      [workspaceId],
      organizationId,
      async (tx) => {
        await tx.insert(legalListVerificationBlocks).values({
          runId: cascadeRunId,
          workspaceId,
          ordinal: 0,
          blockId: "P1",
          kind: "pdf-page",
          pageNumber: 1,
          text: "Page text.",
        });
        await tx
          .delete(legalListVerificationRuns)
          .where(eq(legalListVerificationRuns.id, cascadeRunId));
        return await tx
          .select()
          .from(legalListVerificationBlocks)
          .where(eq(legalListVerificationBlocks.runId, cascadeRunId));
      },
    );
    expect(remaining).toEqual([]);
  });
});

describe("claim review events", () => {
  const seedClaim = async (): Promise<SafeId<"legalListClaim">> => {
    const id = createSafeId<"legalListClaim">();
    await testDb.insert(legalListClaims).values(claim({ id }));
    return id;
  };

  test("the payload names the same event as its kind", async () => {
    const claimId = await seedClaim();
    const outcome = await Promise.allSettled([
      testDb.insert(legalListClaimReviewEvents).values({
        id: createSafeId<"legalListClaimReviewEvent">(),
        workspaceId,
        runId,
        claimId,
        kind: "override",
        payload: { kind: "reopen", reason: "The date can be checked." },
      }),
    ]).then(([settlement]) =>
      settlement.status === "fulfilled" ? "stored" : "rejected",
    );
    expect(outcome).toBe("rejected");
  });

  // The rule map is the one the request schema reads, so the database and
  // the API cannot disagree about which actions need a reason.
  test("a stored reason follows each kind's rule and is never blank", async () => {
    const claimId = await seedClaim();
    const actions = {
      status: { kind: "status", status: "needs-evidence", origin: "single" },
      override: { kind: "override", state: "tension" },
      note: { kind: "note", note: "Check the diary." },
      reopen: { kind: "reopen" },
      "record-conflict": {
        kind: "record-conflict",
        resolution: { kind: "escalated" },
      },
      "fact-link": { kind: "fact-link", factEntityId: FACT, change: "link" },
      recheck: {
        kind: "recheck",
        requestKey: "recheck-1",
        grade: {
          state: "nocover",
          score: null,
          recordConflict: null,
          refs: [],
          qualifiers: [],
        },
        facts: { changed: [], removed: [] },
        modelRef: null,
      },
    } satisfies {
      [Kind in ClaimReviewEventKind]: Extract<
        ClaimReviewAction,
        { kind: Kind }
      >;
    };
    // Raw JSON, so the payloads no writer's type would allow reach the check.
    const store = async (kind: ClaimReviewEventKind, payload: object) =>
      await Promise.allSettled([
        testDb.execute(
          sql`INSERT INTO legal_list_claim_review_events
            (id, workspace_id, run_id, claim_id, kind, payload)
            VALUES (${createSafeId<"legalListClaimReviewEvent">()},
              ${workspaceId}, ${runId}, ${claimId}, ${kind},
              ${JSON.stringify(payload)}::text::jsonb)`,
        ),
      ]).then(([settlement]) =>
        settlement.status === "fulfilled" ? "stored" : "rejected",
      );
    for (const kind of CLAIM_REVIEW_EVENT_KINDS) {
      const rule = CLAIM_REVIEW_REASON_RULE[kind];
      const action = actions[kind];
      expect(await store(kind, action)).toBe(
        rule === "required" ? "rejected" : "stored",
      );
      expect(
        await store(kind, { ...action, reason: "The minutes say so." }),
      ).toBe(rule === "none" ? "rejected" : "stored");
      for (const reason of [
        "",
        "   ",
        42,
        null,
        "x".repeat(VERIFICATION_LIMITS.NOTE_MAX + 1),
      ]) {
        expect(await store(kind, { ...action, reason })).toBe("rejected");
      }
    }
  });

  test("a recorded action cannot be rewritten or removed", async () => {
    const claimId = await seedClaim();
    const eventId = createSafeId<"legalListClaimReviewEvent">();
    await testDb.insert(legalListClaimReviewEvents).values({
      id: eventId,
      workspaceId,
      runId,
      claimId,
      kind: "note",
      payload: { kind: "note", note: "Check the diary." },
    });

    const scopedQuery = createScopedQuery(testDb);
    const touched = await scopedQuery(
      [workspaceId],
      organizationId,
      async (tx) => {
        const byEvent = and(
          eq(legalListClaimReviewEvents.id, eventId),
          eq(legalListClaimReviewEvents.workspaceId, workspaceId),
        );
        const updated = await tx
          .update(legalListClaimReviewEvents)
          .set({ payload: { kind: "note", note: "rewritten" } })
          .where(byEvent)
          .returning({ id: legalListClaimReviewEvents.id });
        const deleted = await tx
          .delete(legalListClaimReviewEvents)
          .where(byEvent)
          .returning({ id: legalListClaimReviewEvents.id });
        const visible = await tx
          .select({ id: legalListClaimReviewEvents.id })
          .from(legalListClaimReviewEvents)
          .where(byEvent);
        return {
          updated: updated.length,
          deleted: deleted.length,
          visible: visible.length,
        };
      },
    );
    expect(touched).toEqual({ updated: 0, deleted: 0, visible: 1 });
  });
});

test("persisted run failures accept every declared code and preserve the status invariant", async () => {
  for (const errorCode of VERIFICATION_RUN_ERROR_CODES) {
    const rows = await testDb
      .update(legalListVerificationRuns)
      .set({ status: "failed", errorCode })
      .where(eq(legalListVerificationRuns.id, runId))
      .returning({ errorCode: legalListVerificationRuns.errorCode });
    expect(rows).toEqual([{ errorCode }]);
  }
  for (const status of ["queued", "running", "completed"] as const) {
    const outcome = await Promise.allSettled([
      testDb
        .update(legalListVerificationRuns)
        .set({ status, errorCode: "access_revoked" })
        .where(eq(legalListVerificationRuns.id, runId)),
    ]).then(([settlement]) =>
      settlement.status === "fulfilled" ? "stored" : "rejected",
    );
    expect(outcome).toBe("rejected");
  }
  const missingReason = await Promise.allSettled([
    testDb
      .update(legalListVerificationRuns)
      .set({ status: "failed", errorCode: null })
      .where(eq(legalListVerificationRuns.id, runId)),
  ]).then(([settlement]) =>
    settlement.status === "fulfilled" ? "stored" : "rejected",
  );
  expect(missingReason).toBe("rejected");
  const unknownReason = await Promise.allSettled([
    testDb.execute(
      sql`
    UPDATE ${legalListVerificationRuns} SET status = 'failed', error_code = 'unknown_failure'
    WHERE id = ${runId}
  `,
    ),
  ]).then(([settlement]) =>
    settlement.status === "fulfilled" ? "stored" : "rejected",
  );
  expect(unknownReason).toBe("rejected");
  await testDb
    .update(legalListVerificationRuns)
    .set({ status: "completed", errorCode: null })
    .where(eq(legalListVerificationRuns.id, runId));
});
