import { panic } from "better-result";
import { eq, sql } from "drizzle-orm";
import type { PgInsertValue } from "drizzle-orm/pg-core";

import {
  SHAREPOINT_WRITE_RUN_KIND,
  SHAREPOINT_WRITE_RUN_OUTCOME,
  SHAREPOINT_WRITE_RUN_STATUS,
} from "@stll/api-contract/sharepoint";

import { organization, user } from "@/api/db/auth-schema";
import { entities, sharepointWriteRuns, workspaces } from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { reconcileSharepointWriteRuns } from "@/api/lib/scheduler/tasks/sharepoint-write-run-reconcile";
import type {
  GatedTestClientScope,
  GatedTestDb,
} from "@/api/tests/gated-test-database";

import { measureScheduledTaskReplay } from "./scheduled-task-replay";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const ORGANIZATION_ID = toSafeId<"organization">(
  "01990000-00f4-7000-8000-000000000001",
);
const USER_ID = toSafeId<"user">("01990000-00f4-7000-8000-000000000002");
const NOW = new Date("2026-12-25T00:00:00Z");
/** Runs of each kind the sweep ends or deletes: its fixed batch. */
const DUE_RUNS = 25;
/** Matters the runs are spread over, one document each. */
const MATTERS = 25;
const INSERT_CHUNK = 1000;

/** Dated by the database's own clock, which the sweep reads. */
const daysAgo = (days: number) =>
  sql<Date>`now() - make_interval(days => ${days})`;

type RunState = Pick<
  PgInsertValue<typeof sharepointWriteRuns>,
  | "createdAt"
  | "finishedAt"
  | "heartbeatAt"
  | "outcome"
  | "startedAt"
  | "status"
>;

const endedDaysAgo = (days: number): RunState => ({
  status: SHAREPOINT_WRITE_RUN_STATUS.completed,
  outcome: SHAREPOINT_WRITE_RUN_OUTCOME.pushed,
  createdAt: daysAgo(days),
  startedAt: daysAgo(days),
  finishedAt: daysAgo(days),
});

/** What one sweep works through: never started, abandoned, past retention. */
const DUE_STATES: readonly RunState[] = [
  { status: SHAREPOINT_WRITE_RUN_STATUS.queued, createdAt: daysAgo(1) },
  {
    status: SHAREPOINT_WRITE_RUN_STATUS.running,
    createdAt: daysAgo(1),
    startedAt: daysAgo(1),
    heartbeatAt: daysAgo(1),
  },
  endedDaysAgo(60),
];

type MeasuredDocument = {
  entityId: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
};

type SeededRuns = {
  count: number;
  documents: readonly MeasuredDocument[];
  state: RunState;
};

/** `count` runs, spread over the documents in turn. */
const insertRuns = async (
  db: GatedTestDb,
  { count, documents, state }: SeededRuns,
) => {
  const rows = Array.from(
    { length: Math.ceil(count / documents.length) },
    () => documents,
  )
    .flat()
    .slice(0, count);
  for (let start = 0; start < count; start += INSERT_CHUNK) {
    // db-await-in-loop: seeds the runs in bounded chunks before the measured run.
    await db.insert(sharepointWriteRuns).values(
      rows.slice(start, start + INSERT_CHUNK).map((document) => ({
        id: createSafeId<"sharepointWriteRun">(),
        organizationId: ORGANIZATION_ID,
        ...document,
        entityVersionId: createSafeId<"entityVersion">(),
        kind: SHAREPOINT_WRITE_RUN_KIND.update,
        requestedBy: USER_ID,
        ...state,
      })),
    );
  }
};

const seedDocuments = async (db: GatedTestDb): Promise<MeasuredDocument[]> => {
  await db
    .insert(user)
    .values({
      email: "sharepoint-write-run-measurement@example.test",
      emailVerified: true,
      id: USER_ID,
      name: "SharePoint write run measurement",
    })
    .onConflictDoNothing();
  await db
    .insert(organization)
    .values({
      createdAt: NOW,
      id: ORGANIZATION_ID,
      name: "SharePoint write run measurement",
      slug: "sharepoint-write-run-measurement",
    })
    .onConflictDoNothing();
  await db
    .delete(workspaces)
    .where(eq(workspaces.organizationId, ORGANIZATION_ID));
  const documents = Array.from({ length: MATTERS }, () => ({
    entityId: createSafeId<"entity">(),
    workspaceId: createSafeId<"workspace">(),
  }));
  await db.insert(workspaces).values(
    documents.map(({ workspaceId }) => ({
      id: workspaceId,
      organizationId: ORGANIZATION_ID,
      name: "SharePoint write run measurement",
      reference: workspaceId,
    })),
  );
  await db.insert(entities).values(
    documents.map(({ entityId, workspaceId }) => ({
      id: entityId,
      workspaceId,
      kind: "document" as const,
      name: "Measured document",
    })),
  );
  return documents;
};

/**
 * One sweep over 25 runs that never started, 25 that lost their worker and 25
 * past their retention, beside 1,000 and 10,000 ended ones it must not walk.
 */
export const measureSharepointWriteRunReconcileHistory = async (
  openClient: GatedTestClientScope["openClient"],
) => {
  const { db } = openClient({ connection: QUERY_PERF_CONNECTION_SETTINGS });
  const documents = await seedDocuments(db);
  const measurements = [];
  for (const history of [1000, 10_000]) {
    // db-await-in-loop: each history size is seeded on its own before its run is measured.
    await db
      .delete(sharepointWriteRuns)
      .where(eq(sharepointWriteRuns.organizationId, ORGANIZATION_ID));
    // db-await-in-loop: ended runs still inside their retention.
    await insertRuns(db, {
      count: history,
      documents,
      state: endedDaysAgo(1),
    });
    for (const state of DUE_STATES) {
      // db-await-in-loop: the same due runs are present at both history sizes.
      await insertRuns(db, { count: DUE_RUNS, documents, state });
    }
    // db-await-in-loop: each scenario gets current statistics before its run.
    await db.execute(sql`ANALYZE sharepoint_write_runs`);
    // db-await-in-loop: one measured run per independently seeded history size.
    const measured = await measureScheduledTaskReplay({
      openClient,
      label: "SharePoint write run reconcile",
      task: reconcileSharepointWriteRuns,
      now: NOW,
    });
    if (measured.writtenRows < DUE_RUNS * DUE_STATES.length) {
      panic("The SharePoint write run measurement missed its due runs", {
        writtenRows: measured.writtenRows,
      });
    }
    measurements.push({ history, ...measured });
  }
  return measurements;
};
