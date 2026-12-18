import { eq, sql } from "drizzle-orm";

import { sha256Hex } from "@stll/sha256/node";

import { organization, user } from "@/api/db/auth-schema";
import { aiMemories, matterDeletionRemainders } from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { finishMatterDeletions } from "@/api/lib/scheduler/tasks/matter-deletion-finish";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";

import { measureScheduledTaskReplay } from "./scheduled-task-replay";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const ORGANIZATION_ID = toSafeId<"organization">(
  "01990000-00d3-7000-8000-000000000001",
);
const USER_ID = toSafeId<"user">("01990000-00d3-7000-8000-000000000002");
const NOW = new Date("2026-12-18T00:00:00Z");
/** Matters the run looks at: its whole batch, least recently checked. */
const DUE_MATTERS = 50;
const INSERT_CHUNK = 1000;

/** `count` deleted matters last checked at `checkedAt`, one memory each. */
const insertRemainders = async (
  db: GatedTestDb,
  count: number,
  checkedAt: Date,
) => {
  for (let start = 0; start < count; start += INSERT_CHUNK) {
    const matterIds = Array.from(
      { length: Math.min(INSERT_CHUNK, count - start) },
      (): SafeId<"workspace"> => createSafeId<"workspace">(),
    );
    // db-await-in-loop: seeds the matters in bounded chunks before the measured run.
    await db.insert(matterDeletionRemainders).values(
      matterIds.map((workspaceId) => ({
        workspaceId,
        organizationId: ORGANIZATION_ID,
        deletedAt: checkedAt,
        checkedAt,
      })),
    );
    // db-await-in-loop: the same bounded chunk's memories.
    await db.insert(aiMemories).values(
      matterIds.map((workspaceId) => ({
        organizationId: ORGANIZATION_ID,
        scope: "user" as const,
        userId: USER_ID,
        kind: "instruction" as const,
        content: "Use numbered paragraphs",
        source: "user" as const,
        dedupKey: sha256Hex(workspaceId),
        sourceDataWorkspaceIds: [workspaceId],
        createdBy: USER_ID,
      })),
    );
  }
};

const seedRemainders = async (db: GatedTestDb, history: number) => {
  await db
    .delete(aiMemories)
    .where(eq(aiMemories.organizationId, ORGANIZATION_ID));
  await db
    .delete(matterDeletionRemainders)
    .where(eq(matterDeletionRemainders.organizationId, ORGANIZATION_ID));
  await insertRemainders(
    db,
    DUE_MATTERS,
    new Date(NOW.getTime() - 2 * 60 * 60 * 1000),
  );
  await insertRemainders(db, history, new Date(NOW.getTime() - 60 * 1000));
  await db.execute(sql`ANALYZE matter_deletion_remainders`);
  // The bulk insert leaves its entries in the source index's pending list,
  // which every lookup would walk; vacuum moves them into the index.
  await db.execute(sql`VACUUM ANALYZE ai_memories`);
};

/**
 * The sweep's full batch (50 deleted matters, each with one record no hold
 * retains), measured with 1,000 and 10,000 matters checked more recently.
 */
export const measureMatterDeletionFinishHistory = async (
  openClient: GatedTestClientScope["openClient"],
) => {
  const { db } = openClient({ connection: QUERY_PERF_CONNECTION_SETTINGS });
  await db
    .insert(user)
    .values({
      email: "matter-deletion-measurement@example.test",
      emailVerified: true,
      id: USER_ID,
      name: "Matter deletion measurement",
    })
    .onConflictDoNothing();
  await db
    .insert(organization)
    .values({
      createdAt: NOW,
      id: ORGANIZATION_ID,
      name: "Matter deletion measurement",
      slug: "matter-deletion-measurement",
    })
    .onConflictDoNothing();
  const measurements = [];
  for (const history of [1000, 10_000]) {
    // db-await-in-loop: each history size is seeded on its own before its run is measured.
    await seedRemainders(db, history);
    // db-await-in-loop: one measured sweep per independently seeded history size.
    measurements.push({
      history,
      ...(await measureScheduledTaskReplay({
        openClient,
        label: "matter deletion finish",
        task: finishMatterDeletions,
        now: NOW,
      })),
    });
  }
  return measurements;
};
