/**
 * A reviewer's decision on a finding of a stored review: who took it, when and
 * why, what a colleague may add without retaking it, and its history.
 */

import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import type * as v from "valibot";

import {
  auditLogs,
  documentReviewFindings,
  documentReviewRuns,
} from "@/api/db/schema";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DOCUMENT_REVIEW_RUN_EXECUTOR } from "@/api/lib/document-review/run-contract";
import type { DocumentReviewFindingPayload } from "@/api/lib/document-review/run-contract";
import { memberSafeDb } from "@/api/tests/helpers/application-role-db";
import { changedRows } from "@/api/tests/helpers/changed-rows";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import decideDocumentReviewFinding from "./decide-finding";
import type { decideReviewFindingBodySchema } from "./schemas";

const POSITION_ID = "44444444-4444-4444-8444-444444444444";
const PROPOSED_EDIT = {
  kind: "replaceBlock",
  blockId: "para-1",
  text: "This agreement is governed by Czech law.",
} as const;

let database: TestDatabase;
let ids: TestIds;
let runId: SafeId<"documentReviewRun">;
let findingId: SafeId<"documentReviewFinding">;

type Fix = DocumentReviewFindingPayload["finding"]["fix"];

/** One undecided finding of a finished review of the matter's document. */
const seedFinding = async (fix: Fix = PROPOSED_EDIT) => {
  runId = createSafeId<"documentReviewRun">();
  findingId = createSafeId<"documentReviewFinding">();
  const reviewed = {
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    entityId: ids.entityA1,
    fileFieldId: ids.fileFieldA1,
    entityVersionId: ids.entityVersionA1,
  };
  await database.insert(documentReviewRuns).values({
    ...reviewed,
    id: runId,
    contentSha256: "a".repeat(64),
    basis: {
      playbook: {
        definitionId: null,
        versionId: null,
        provenance: "ephemeral",
        definitionSnapshot: {
          name: "Supply agreements",
          positions: { version: 3, items: [] },
          scope: null,
        },
      },
      perspective: { type: "neutral" },
      references: [],
    },
    status: "completed",
    executor: DOCUMENT_REVIEW_RUN_EXECUTOR.WORKER,
    total: 1,
    completed: 1,
    requestedBy: ids.userA1,
    startedAt: new Date("2026-03-02T09:00:00Z"),
    finishedAt: new Date("2026-03-02T09:01:00Z"),
  });
  await database.insert(documentReviewFindings).values({
    ...reviewed,
    id: findingId,
    runId,
    positionId: POSITION_ID,
    positionTitle: "Governing law",
    outcome: "deviation",
    payload: {
      finding: {
        positionId: POSITION_ID,
        issue: "Governing law",
        severity: "high",
        standardSource: "reference",
        verdict: "deviation",
        delta: { kind: "language" },
        extracted: null,
        consensus: "single",
        rationale: "Another law is named.",
        explanation: { type: "comparison", text: "Another law is named." },
        citations: [],
        referenceCitations: [],
        fix,
      },
    },
  });
};

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  ids = createTestIds();
  await setupRlsTestData(database, ids);
  await seedFinding();
});

afterAll(async () => {
  await releaseTestDb();
});

type Body = v.InferOutput<typeof decideReviewFindingBodySchema>;

/** Both reviewers may open both matters; the request names one of them. */
const decide = async (
  userId: SafeId<"user">,
  body: Body,
  workspaceId = ids.wsA1,
) => {
  const answer: unknown = await decideDocumentReviewFinding.handler(
    createTestHandlerContext<
      Parameters<typeof decideDocumentReviewFinding.handler>[0]
    >({
      audit: createAuditRecorder({
        organizationId: ids.orgA,
        workspaceId,
        userId,
        request: new Request("https://api.example.test/v1/document-reviews"),
        server: null,
      }),
      body,
      params: { workspaceId, findingId },
      safeDb: memberSafeDb(database, {
        organizationId: ids.orgA,
        workspaceIds: [ids.wsA1, ids.wsA2],
        userId,
      }),
      scopedDb: NO_DB,
      session: { activeOrganizationId: ids.orgA },
      user: { id: userId },
      workspaceId,
    }),
  );
  return answer;
};

const storedFinding = async () => {
  const rows = await database
    .select({
      decision: documentReviewFindings.decision,
      decidedBy: documentReviewFindings.decidedBy,
      decidedAt: documentReviewFindings.decidedAt,
      flags: documentReviewFindings.flags,
      applicationStatus: documentReviewFindings.applicationStatus,
      appliedBy: documentReviewFindings.appliedBy,
      appliedAt: documentReviewFindings.appliedAt,
    })
    .from(documentReviewFindings)
    .where(eq(documentReviewFindings.id, findingId));
  return rows.at(0) ?? panic("The finding is stored");
};

/** Who changed what on this review, oldest first. */
const recorded = async () =>
  await database
    .select({
      userId: auditLogs.userId,
      changes: auditLogs.changes,
      metadata: auditLogs.metadata,
    })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.organizationId, ids.orgA),
        eq(auditLogs.action, AUDIT_ACTION.REVIEW),
        eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.DOCUMENT_REVIEW_RUN),
        eq(auditLogs.resourceId, runId),
      ),
    )
    .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id));

const decisionRecorded = (userId: string, old: string, decision: string) => ({
  userId,
  changes: { decision: { old, new: decision } },
  metadata: { findingId, positionId: POSITION_ID },
});

test("a decision names who took it, when and why; reopening withdraws it and keeps its history", async () => {
  const dismissed = await decide(ids.userA1, {
    decision: "dismissed",
    reason: "Covered by clause 9.",
  });
  const taken = await storedFinding();
  const takenAt = taken.decidedAt?.toISOString();
  expect(taken).toMatchObject({
    decision: "dismissed",
    decidedBy: ids.userA1,
    decidedAt: expect.any(Date),
  });
  const firstEvent = {
    decision: "rejected",
    reason: "Covered by clause 9.",
    actorId: ids.userA1,
    at: takenAt,
  };
  expect(dismissed).toMatchObject({
    id: findingId,
    runId,
    decision: "dismissed",
    decidedBy: ids.userA1,
    decidedAt: takenAt,
    decisions: { events: [firstEvent], truncated: false },
  });

  const reopened = await decide(ids.userA2, { decision: "open" });
  expect(await storedFinding()).toMatchObject({
    decision: "open",
    decidedBy: null,
    decidedAt: null,
  });
  expect(reopened).toMatchObject({
    decision: "open",
    decidedBy: null,
    decidedAt: null,
    decisions: {
      events: [firstEvent, { decision: null, reason: null }],
      current: { decision: null, decidedBy: null },
    },
  });
  expect(await recorded()).toMatchObject([
    decisionRecorded(ids.userA1, "open", "dismissed"),
    decisionRecorded(ids.userA2, "dismissed", "open"),
  ]);
});

test("a colleague who flags a decided finding does not take the decision over", async () => {
  await decide(ids.userA1, { decision: "accepted" });
  const { decidedAt } = await storedFinding();

  const flagged = await decide(ids.userA2, {
    decision: "accepted",
    reason: "Mine now",
    flags: ["important", "follow-up", "important"],
  });
  const kept = {
    decision: "accepted",
    decidedBy: ids.userA1,
    decidedAt,
    flags: ["follow-up", "important"],
  };
  expect(await storedFinding()).toEqual(expect.objectContaining(kept));
  expect(flagged).toMatchObject({
    ...kept,
    decidedAt: decidedAt?.toISOString(),
    decisions: { events: [{ actorId: ids.userA1, reason: null }] },
  });

  // The same again, and then without a word about flags.
  await decide(ids.userA2, {
    decision: "accepted",
    flags: ["follow-up", "important"],
  });
  await decide(ids.userA2, { decision: "accepted" });
  expect(await storedFinding()).toEqual(expect.objectContaining(kept));
  expect(await recorded()).toMatchObject([
    decisionRecorded(ids.userA1, "open", "accepted"),
    {
      userId: ids.userA2,
      changes: { flags: { old: [], new: ["follow-up", "important"] } },
      metadata: { findingId, positionId: POSITION_ID },
    },
  ]);
});

test("an edit is applied once, by the one who applied it first", async () => {
  await decide(ids.userA1, { decision: "accepted" });
  const applied = await decide(ids.userA2, {
    decision: "accepted",
    applicationStatus: "applied",
  });
  const stored = await storedFinding();
  expect(stored).toMatchObject({
    decidedBy: ids.userA1,
    applicationStatus: "applied",
    appliedBy: ids.userA2,
    appliedAt: expect.any(Date),
  });
  expect(applied).toMatchObject({
    applicationStatus: "applied",
    appliedBy: ids.userA2,
    appliedAt: stored.appliedAt?.toISOString(),
  });
  expect((await recorded()).at(-1)).toMatchObject({
    userId: ids.userA2,
    changes: { applicationStatus: { old: "pending", new: "applied" } },
  });

  const { changes, result } = await changedRows(database, {
    act: async () =>
      await decide(ids.userA1, {
        decision: "accepted",
        applicationStatus: "applied",
      }),
  });
  expect(changes).toEqual({});
  expect(result).toEqual(applied);

  // A later change of mind leaves the applied edit on record.
  await decide(ids.userA1, {
    decision: "dismissed",
    applicationStatus: "applied",
  });
  expect(await storedFinding()).toEqual(
    expect.objectContaining({
      decision: "dismissed",
      appliedBy: ids.userA2,
      appliedAt: stored.appliedAt,
    }),
  );
});

test("a finding accepted and applied at once is recorded as one change", async () => {
  await decide(ids.userA1, {
    decision: "accepted",
    applicationStatus: "applied",
  });
  const stored = await storedFinding();
  expect(stored).toEqual(
    expect.objectContaining({
      decision: "accepted",
      decidedBy: ids.userA1,
      applicationStatus: "applied",
      appliedBy: ids.userA1,
      appliedAt: stored.decidedAt,
    }),
  );
  expect(await recorded()).toMatchObject([
    {
      userId: ids.userA1,
      changes: {
        decision: { old: "open", new: "accepted" },
        applicationStatus: { old: "pending", new: "applied" },
      },
    },
  ]);
});

test("a finding without a proposed edit cannot be marked as applied", async () => {
  await seedFinding(null);
  const { changes, result } = await changedRows(database, {
    act: async () =>
      await decide(ids.userA1, {
        decision: "accepted",
        applicationStatus: "applied",
      }),
  });
  expect(result).toEqual({
    code: 422,
    response: { message: "This review finding has no proposed edit to apply." },
  });
  expect(changes).toEqual({});
});

test("a finding is decided only in its own matter", async () => {
  const { changes, result } = await changedRows(database, {
    act: async () =>
      await decide(ids.userA2, { decision: "dismissed" }, ids.wsA2),
  });
  expect(result).toEqual({
    code: 404,
    response: { message: "Review finding not found" },
  });
  expect(changes).toEqual({});
});
