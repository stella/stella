import { panic } from "better-result";
import { and, asc, inArray, isNull, lt, not, sql } from "drizzle-orm";

import { skillBlindTests } from "@/api/db/schema";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  recordAuditGroups,
} from "@/api/lib/audit-log";
import {
  withAggregateTransaction,
  withSkipLockedBatch,
} from "@/api/lib/db/aggregate-lock";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import type { SchedulerDb, SchedulerTask } from "@/api/lib/scheduler/types";
import {
  shareLegalHoldFences,
  skillBlindTestHeld,
} from "@/api/lib/workspaces/legal-holds/holds";

export const SWEEP_SKILL_BLIND_TESTS_TASK =
  "skillBlindTests.sweepExpired" as const;

const SWEEP_BATCH_SIZE = 50;
const SWEEP_BATCHES = 20;

type RemovalReason = "expired" | "skill_deleted";

/**
 * The tests one reason removes, and the order that reads them through its
 * index. A deleted skill takes its tests with it: its author has no page left
 * to read or delete them on.
 */
const removalOf = (reason: RemovalReason, cutoff: string) => {
  switch (reason) {
    case "expired":
      return {
        due: lt(skillBlindTests.expiresAt, sql`${cutoff}::timestamptz`),
        order: sql`${skillBlindTests.expiresAt}, ${skillBlindTests.id}`,
      };
    case "skill_deleted":
      return {
        due: isNull(skillBlindTests.skillId),
        order: asc(skillBlindTests.id),
      };
    default:
      reason satisfies never;
      return panic("Unhandled blind test removal");
  }
};

/**
 * Delete one batch of the tests due for `reason` that no legal hold retains.
 * The batch is claimed and deleted under its organizations' hold fences, so a
 * hold placed after the read still keeps its tests.
 */
const deleteDueTests = async (
  db: SchedulerDb,
  { cutoff, reason }: { cutoff: string; reason: RemovalReason },
) => {
  const { due, order } = removalOf(reason, cutoff);
  const removable = and(due, not(skillBlindTestHeld));
  const { items: batch } = await withAggregateTransaction(
    db,
    async (tx) =>
      await readCursorPage(
        tx
          .select({
            id: skillBlindTests.id,
            organizationId: skillBlindTests.organizationId,
          })
          .from(skillBlindTests)
          .where(removable)
          .orderBy(order),
        { limit: SWEEP_BATCH_SIZE, cursorForItem: (test) => test.id },
      ),
  );
  if (batch.length === 0) {
    return 0;
  }
  const inBatch = inArray(
    skillBlindTests.id,
    batch.map(({ id }) => id),
  );
  return await withSkipLockedBatch({
    database: db,
    limit: SWEEP_BATCH_SIZE,
    prepare: async (tx) => {
      await shareLegalHoldFences({
        tx,
        organizationIds: batch.map((row) => row.organizationId),
      });
    },
    select: (tx) =>
      tx
        .select({ id: skillBlindTests.id })
        .from(skillBlindTests)
        .where(and(inBatch, removable))
        .$dynamic(),
    run: async (tx, claimed) => {
      if (claimed.length === 0) {
        return 0;
      }
      const rows = await tx
        .delete(skillBlindTests)
        .where(
          and(
            inArray(
              skillBlindTests.id,
              claimed.map(({ id }) => id),
            ),
            not(skillBlindTestHeld),
          ),
        )
        .returning({
          id: skillBlindTests.id,
          organizationId: skillBlindTests.organizationId,
          userId: skillBlindTests.userId,
          workspaceId: skillBlindTests.workspaceId,
        });
      await recordAuditGroups({
        tx,
        groups: rows.map((row) => ({
          bindings: {
            organizationId: row.organizationId,
            workspaceId: row.workspaceId,
            userId: brandPersistedUserId(row.userId),
            execution: SWEEP_EXECUTION,
          },
          events: [
            {
              action: AUDIT_ACTION.DELETE,
              resourceType: AUDIT_RESOURCE_TYPE.SKILL_BLIND_TEST,
              resourceId: row.id,
              metadata: { reason },
            },
          ],
        })),
      });
      return rows.length;
    },
  });
};

const SWEEP_EXECUTION = {
  performer: {
    type: "service",
    id: "skill-blind-test-sweep",
    name: null,
  },
  trigger: { type: "system", source: SWEEP_SKILL_BLIND_TESTS_TASK },
} as const;

const REMOVAL_REASONS = [
  "expired",
  "skill_deleted",
] as const satisfies readonly RemovalReason[];

export const sweepSkillBlindTests: SchedulerTask = async ({
  db,
  dueAt,
  logger,
  signal,
}) => {
  signal.throwIfAborted();
  const cutoff = dueAt.toDate().toISOString();
  let deleted = 0;
  for (const reason of REMOVAL_REASONS) {
    for (let batch = 0; batch < SWEEP_BATCHES && !signal.aborted; batch += 1) {
      // db-await-in-loop: each bounded batch commits before the next; SWEEP_BATCHES caps the rounds.
      const count = await deleteDueTests(db, { cutoff, reason });
      deleted += count;
      if (count < SWEEP_BATCH_SIZE) {
        break;
      }
    }
  }
  logger.info("scheduler.skill_blind_tests_swept", {
    "skillBlindTests.deleted": deleted,
  });
};
