import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, inArray, lt, not, sql } from "drizzle-orm";

import {
  CHAT_SUBAGENT_RUN_RETENTION_MS,
  chatSubagentRuns,
  legalHolds,
} from "@/api/db/schema";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { sweepChatSubagentRuns } from "@/api/lib/scheduler/tasks/chat-subagent-run-retention";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { chatSubagentRunHeld } from "@/api/lib/workspaces/legal-holds/holds";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  explainRoot,
  scanOccurrences,
} from "@/api/tests/query-plans/plan-walker";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

afterAll(async () => {
  await releaseRlsFixture();
});

const DUE_AT = new Date("2026-12-18T00:00:00Z");
const EXPIRED_AT = new Date(
  DUE_AT.getTime() - CHAT_SUBAGENT_RUN_RETENTION_MS - 60 * 1000,
);

type SeededRun = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  threadId: SafeId<"chatThread">;
  workspaceId: SafeId<"workspace">;
  reads:
    | { type: "attributed"; workspaceIds: SafeId<"workspace">[] }
    | { type: "unattributable" };
  updatedAt?: Date;
};

const seedRun = async ({
  organizationId,
  userId,
  threadId,
  workspaceId,
  reads,
  updatedAt = EXPIRED_AT,
}: SeededRun) => {
  const id = createSafeId<"chatSubagentRun">();
  await testDb.insert(chatSubagentRuns).values({
    documentScope: "all",
    effort: "standard",
    id,
    leaseToken: createSafeId<"chatSubagentRunLease">(),
    organizationId,
    readAttribution: reads.type,
    readWorkspaceIds: reads.type === "attributed" ? reads.workspaceIds : [],
    status: "completed",
    threadId,
    transcript: [],
    updatedAt,
    userId,
    workspaceId,
  });
  return id;
};

const sweep = async () =>
  await sweepChatSubagentRuns(
    asTestRaw<SchedulerTaskContext>({
      db: testDb,
      dueAt: DueSlot.of({ nextRunAt: DUE_AT }),
      logger,
      runId: createSafeId<"schedulerJobRun">(),
      scheduleContinuation: () => undefined,
      signal: new AbortController().signal,
    }),
  );

describe("the subagent run retention sweep", () => {
  test("keeps the expired runs a legal hold retains until it is released", async () => {
    const holdId = createSafeId<"legalHold">();
    const seeded: SafeId<"chatSubagentRun">[] = [];
    try {
      await testDb.insert(legalHolds).values({
        id: holdId,
        organizationId: ids.orgA,
        scopeType: "matter",
        workspaceId: ids.wsA2,
        placedBy: ids.userAdmin,
        reason: "Preserve matter evidence",
      });
      const inOrgA = {
        organizationId: ids.orgA,
        userId: ids.userA1,
      };
      const unheld = await seedRun({
        ...inOrgA,
        threadId: ids.chatThreadWorkspaceA1UserA2,
        workspaceId: ids.wsA1,
        reads: { type: "attributed", workspaceIds: [ids.wsA1] },
      });
      const readHeld = await seedRun({
        ...inOrgA,
        threadId: ids.chatThreadWorkspaceA1,
        workspaceId: ids.wsA1,
        reads: { type: "attributed", workspaceIds: [ids.wsA1, ids.wsA2] },
      });
      const ranInHeld = await seedRun({
        ...inOrgA,
        threadId: ids.chatThreadWorkspaceA2,
        workspaceId: ids.wsA2,
        reads: { type: "attributed", workspaceIds: [] },
      });
      // Its reads were not recorded: it may have read the held matter.
      const unrecorded = await seedRun({
        ...inOrgA,
        threadId: ids.chatThreadWorkspaceA1,
        workspaceId: ids.wsA1,
        reads: { type: "unattributable" },
      });
      // Held by its thread, which holds held runs.
      const heldByThread = await seedRun({
        ...inOrgA,
        threadId: ids.chatThreadWorkspaceA1,
        workspaceId: ids.wsA1,
        reads: { type: "attributed", workspaceIds: [ids.wsA1] },
      });
      // No hold in its organization: unrecorded reads retain nothing there.
      const unrecordedElsewhere = await seedRun({
        organizationId: ids.orgB,
        userId: ids.userB1,
        threadId: ids.chatThreadWorkspaceB1,
        workspaceId: ids.wsB1,
        reads: { type: "unattributable" },
      });
      const live = await seedRun({
        ...inOrgA,
        threadId: ids.chatThreadWorkspaceA1,
        workspaceId: ids.wsA1,
        reads: { type: "attributed", workspaceIds: [ids.wsA1] },
        updatedAt: DUE_AT,
      });
      seeded.push(
        unheld,
        readHeld,
        ranInHeld,
        unrecorded,
        heldByThread,
        unrecordedElsewhere,
        live,
      );
      const remaining = async () =>
        (
          await testDb
            .select({ id: chatSubagentRuns.id })
            .from(chatSubagentRuns)
            .where(inArray(chatSubagentRuns.id, seeded))
        )
          .map(({ id }) => id)
          .toSorted();

      await sweep();
      expect(await remaining()).toEqual(
        [readHeld, ranInHeld, unrecorded, heldByThread, live].toSorted(),
      );

      await testDb
        .update(legalHolds)
        .set({
          releasedAt: DUE_AT,
          releasedBy: ids.userAdmin,
          releaseReason: "Matter closed",
        })
        .where(eq(legalHolds.id, holdId));
      await sweep();
      expect(await remaining()).toEqual([live]);
    } finally {
      await testDb
        .delete(chatSubagentRuns)
        .where(inArray(chatSubagentRuns.id, seeded));
      await testDb.delete(legalHolds).where(eq(legalHolds.id, holdId));
    }
  });

  test("takes its batch through the update-time index while a hold is active", async () => {
    const holdId = createSafeId<"legalHold">();
    const seeded: SafeId<"chatSubagentRun">[] = [];
    try {
      await testDb.insert(legalHolds).values({
        id: holdId,
        organizationId: ids.orgA,
        scopeType: "matter",
        workspaceId: ids.wsA2,
        placedBy: ids.userAdmin,
        reason: "Preserve matter evidence",
      });
      // Runs inside their retention, which the batch must not walk.
      for (let index = 0; index < 2000; index += 1) {
        // db-await-in-loop: seeds the live runs the plan is measured beside.
        seeded.push(
          await seedRun({
            organizationId: ids.orgA,
            userId: ids.userA1,
            threadId: ids.chatThreadWorkspaceA1UserA2,
            workspaceId: ids.wsA1,
            reads: { type: "attributed", workspaceIds: [ids.wsA1] },
            updatedAt: DUE_AT,
          }),
        );
      }
      await testDb.execute(sql`ANALYZE chat_subagent_runs`);
      const cutoff = new Date(
        DUE_AT.getTime() - CHAT_SUBAGENT_RUN_RETENTION_MS,
      ).toISOString();
      // The sweep's batch select, as `deleteExpiredChatSubagentRuns` takes it.
      const batch = testDb
        .select({ id: chatSubagentRuns.id })
        .from(chatSubagentRuns)
        .where(
          and(
            lt(chatSubagentRuns.updatedAt, sql`${cutoff}::timestamptz`),
            not(chatSubagentRunHeld),
          ),
        )
        .limit(200);
      const { sql: text, params } = batch.toSQL();
      const scans = scanOccurrences(
        explainRoot(
          await testDb.$client.query(`EXPLAIN (FORMAT JSON) ${text}`, [
            ...params,
          ]),
        ),
      );

      // The batch's own read of the runs: not the hold check's subplans.
      const batchScans = scans.filter(
        ({ relation, rerun }) => relation === "chat_subagent_runs" && !rerun,
      );
      expect(batchScans.length).toBeGreaterThan(0);
      expect(batchScans.map(({ nodeType }) => nodeType)).not.toContain(
        "Seq Scan",
      );
    } finally {
      await testDb
        .delete(chatSubagentRuns)
        .where(inArray(chatSubagentRuns.id, seeded));
      await testDb.delete(legalHolds).where(eq(legalHolds.id, holdId));
    }
  });
});
