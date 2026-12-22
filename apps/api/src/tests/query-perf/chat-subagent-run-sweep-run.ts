import { eq, sql } from "drizzle-orm";

import { organization, user } from "@/api/db/auth-schema";
import {
  CHAT_SUBAGENT_RUN_RETENTION_MS,
  chatSubagentRuns,
  chatThreads,
} from "@/api/db/schema";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { sweepChatSubagentRuns } from "@/api/lib/scheduler/tasks/chat-subagent-run-retention";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";

import { measureScheduledTaskReplay } from "./scheduled-task-replay";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const ORGANIZATION_ID = toSafeId<"organization">(
  "01990000-00d2-7000-8000-000000000001",
);
const USER_ID = toSafeId<"user">("01990000-00d2-7000-8000-000000000002");
const THREAD_ID = toSafeId<"chatThread">(
  "01990000-00d2-7000-8000-000000000003",
);
const NOW = new Date("2026-12-18T00:00:00Z");
/** Runs past their retention: the run's fixed batch. */
const EXPIRED_RUNS = 25;
const INSERT_CHUNK = 1000;

/** `count` settled runs of the measured chat, all last touched at `updatedAt`. */
const insertRuns = async (db: GatedTestDb, count: number, updatedAt: Date) => {
  for (let start = 0; start < count; start += INSERT_CHUNK) {
    const size = Math.min(INSERT_CHUNK, count - start);
    // db-await-in-loop: seeds the runs in bounded chunks before the measured run.
    await db.insert(chatSubagentRuns).values(
      Array.from({ length: size }, () => ({
        id: createSafeId<"chatSubagentRun">(),
        organizationId: ORGANIZATION_ID,
        userId: USER_ID,
        threadId: THREAD_ID,
        workspaceId: null,
        effort: "standard" as const,
        modelId: null,
        status: "completed" as const,
        leaseToken: createSafeId<"chatSubagentRunLease">(),
        documentScope: "all" as const,
        documentIds: [],
        transcript: [
          {
            id: toSafeId<"chatMessage">(Bun.randomUUIDv7()),
            role: "user" as const,
            content: toPersistedChatMessageContentV3({
              data: [
                { content: "Summarize the measured document.", type: "text" },
              ],
            }),
          },
        ],
        createdAt: updatedAt,
        updatedAt,
      })),
    );
  }
};

/**
 * The expired batch beside `history` runs still inside their retention,
 * which the sweep must not walk.
 */
const seedRuns = async (db: GatedTestDb, history: number) => {
  await db
    .delete(chatThreads)
    .where(eq(chatThreads.organizationId, ORGANIZATION_ID));
  await db.insert(chatThreads).values({
    id: THREAD_ID,
    organizationId: ORGANIZATION_ID,
    title: "Subagent run measurement",
    userId: USER_ID,
    workspaceId: null,
  });
  await insertRuns(
    db,
    EXPIRED_RUNS,
    new Date(NOW.getTime() - CHAT_SUBAGENT_RUN_RETENTION_MS - 60 * 1000),
  );
  await insertRuns(db, history, new Date(NOW.getTime() - 60 * 1000));
  await db.execute(sql`ANALYZE chat_subagent_runs`);
};

/**
 * The subagent run sweep's fixed expired batch (25 runs), measured with
 * 1,000 and 10,000 runs still inside their retention.
 */
export const measureChatSubagentRunSweepHistory = async (
  openClient: GatedTestClientScope["openClient"],
) => {
  const { db } = openClient({ connection: QUERY_PERF_CONNECTION_SETTINGS });
  await db
    .insert(user)
    .values({
      email: "subagent-run-measurement@example.test",
      emailVerified: true,
      id: USER_ID,
      name: "Subagent run measurement",
    })
    .onConflictDoNothing();
  await db
    .insert(organization)
    .values({
      createdAt: NOW,
      id: ORGANIZATION_ID,
      name: "Subagent run measurement",
      slug: "subagent-run-measurement",
    })
    .onConflictDoNothing();
  const measurements = [];
  for (const history of [1000, 10_000]) {
    // db-await-in-loop: each history size is seeded on its own before its run is measured.
    await seedRuns(db, history);
    // db-await-in-loop: one measured sweep per independently seeded history size.
    measurements.push({
      history,
      ...(await measureScheduledTaskReplay({
        openClient,
        label: "chat subagent run sweep",
        task: sweepChatSubagentRuns,
        now: NOW,
      })),
    });
  }
  return measurements;
};
