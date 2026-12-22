import { and, asc, inArray, lt, not, sql } from "drizzle-orm";

import { skillBlindTests } from "@/api/db/schema";
import {
  withAggregateTransaction,
  withSkipLockedBatch,
} from "@/api/lib/db/aggregate-lock";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import type { SchedulerDb, SchedulerTask } from "@/api/lib/scheduler/types";
import {
  shareLegalHoldFences,
  skillBlindTestHeld,
} from "@/api/lib/workspaces/legal-holds/holds";

export const SWEEP_SKILL_BLIND_TESTS_TASK =
  "skillBlindTests.sweepExpired" as const;

const SWEEP_BATCH_SIZE = 50;
const SWEEP_BATCHES = 20;

/** Tests past their expiry that no legal hold retains. */
const expiredTests = (cutoff: string) =>
  and(
    lt(skillBlindTests.expiresAt, sql`${cutoff}::timestamptz`),
    not(skillBlindTestHeld),
  );

/**
 * Delete one batch of expired tests, read through the `expires_at` index. The
 * batch is claimed and deleted under its organizations' hold fences, so a hold
 * placed after the read still keeps its tests.
 */
const deleteExpiredTests = async (db: SchedulerDb, cutoff: string) => {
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
          .where(expiredTests(cutoff))
          .orderBy(asc(skillBlindTests.expiresAt), asc(skillBlindTests.id)),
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
        .where(and(inBatch, expiredTests(cutoff)))
        .$dynamic(),
    run: async (tx, expired) => {
      if (expired.length === 0) {
        return 0;
      }
      // audit: skip - Scheduled expiry under the aggregated scheduler audit.
      const rows = await tx
        .delete(skillBlindTests)
        .where(
          and(
            inArray(
              skillBlindTests.id,
              expired.map(({ id }) => id),
            ),
            not(skillBlindTestHeld),
          ),
        )
        .returning({ id: skillBlindTests.id });
      return rows.length;
    },
  });
};

export const sweepSkillBlindTests: SchedulerTask = async ({
  db,
  dueAt,
  logger,
  signal,
}) => {
  signal.throwIfAborted();
  const cutoff = dueAt.toDate().toISOString();
  let deleted = 0;
  for (let batch = 0; batch < SWEEP_BATCHES && !signal.aborted; batch += 1) {
    // db-await-in-loop: each bounded batch commits before the next; SWEEP_BATCHES caps the rounds.
    const count = await deleteExpiredTests(db, cutoff);
    deleted += count;
    if (count < SWEEP_BATCH_SIZE) {
      break;
    }
  }
  logger.info("scheduler.skill_blind_tests_swept", {
    "skillBlindTests.deleted": deleted,
  });
};
