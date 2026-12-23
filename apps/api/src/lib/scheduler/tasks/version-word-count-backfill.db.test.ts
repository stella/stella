import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import { organization } from "@/api/db/auth-schema";
import {
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import {
  databaseBackfillStates,
  documentProcessingRuns,
  entities,
  entityVersions,
  fields,
  properties,
  schedulerJobs,
  systemAuditRuns,
  workspaces,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  BACKFILL_VERSION_WORD_COUNTS_TASK,
  createVersionWordCountBackfill,
} from "@/api/lib/scheduler/tasks/version-word-count-backfill";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { heldSchedulerLease } from "@/api/tests/helpers/scheduler-lease";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const JOB_ID = SCHEDULER_BACKFILL_IDS.versionWordCounts;
const NOW = new Date("2026-12-23T12:00:00Z");
const REQUESTS_PER_RUN = 2;
/** Enough runs for both passes over every fixture here. */
const MAX_RUNS = 40;

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: SchedulerDb;

beforeAll(async () => {
  client = await createTestPglite();
  db = asTestRaw<SchedulerDb>(drizzle({ client }));
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await client.exec(
    "DELETE FROM document_processing_runs; DELETE FROM entity_versions; DELETE FROM database_backfill_states; DELETE FROM system_audit_runs; DELETE FROM scheduler_jobs",
  );
  await db.insert(schedulerJobs).values({
    id: JOB_ID,
    task: BACKFILL_VERSION_WORD_COUNTS_TASK,
    description: "Version word count backfill fixture",
    ...heldSchedulerLease("test-lease"),
    nextRunAt: NOW,
    schedule: { type: "interval", everyMs: 120_000 },
  });
});

const seedMatter = async (
  status: (typeof workspaces.$inferInsert)["status"] = WORKSPACE_STATUS.active,
) => {
  const organizationId = mintAuthProviderId<"organization">();
  const workspaceId = createSafeId<"workspace">();
  const propertyId = createSafeId<"property">();
  const entityId = createSafeId<"entity">();
  await db.insert(organization).values({
    id: organizationId,
    name: "Word count fixture",
    slug: organizationId,
    createdAt: NOW,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Word count matter",
    reference: "COUNT",
  });
  await db.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
    status: "fresh",
    system: true,
    kinds: ["document"],
  });
  await db.insert(entities).values({
    id: entityId,
    workspaceId,
    name: "Counted document",
    kind: "document",
  });
  let versionNumber = 0;
  /** The next version, whose id sorts after every id before it. */
  const addVersion = async ({
    mimeType = DOCX_MIME_TYPE,
    ...version
  }: Partial<
    Pick<
      typeof entityVersions.$inferInsert,
      "deletedAt" | "diffWordsAdded" | "diffWordsRemoved"
    >
  > & { mimeType?: string } = {}) => {
    versionNumber += 1;
    const entityVersionId = createSafeId<"entityVersion">();
    await db.insert(entityVersions).values({
      id: entityVersionId,
      entityId,
      workspaceId,
      versionNumber,
      ...version,
    });
    await db.insert(fields).values({
      id: createSafeId<"field">(),
      workspaceId,
      entityVersionId,
      propertyId,
      content: {
        type: "file",
        version: 1,
        id: Bun.randomUUIDv7(),
        sha256Hex: "a".repeat(64),
        fileName: "counted",
        mimeType,
        sizeBytes: 10,
        encrypted: false,
        pdfFileId: null,
      },
    });
    return entityVersionId;
  };
  const addVersions = async (count: number) => {
    const ids: SafeId<"entityVersion">[] = [];
    for (let index = 0; index < count; index += 1) {
      // db-await-in-loop: versions are added in order
      ids.push(await addVersion());
    }
    return ids;
  };
  /** Set once its documents exist: a closed matter refuses new ones. */
  const close = async () => {
    await db
      .update(workspaces)
      .set({ status })
      .where(eq(workspaces.id, workspaceId));
  };
  return { addVersion, addVersions, close };
};

/** One run of the job; answers what it asked to be counted. */
const run = async (pageRows = 3) => {
  const before = new Set((await requests()).map(({ id }) => id));
  const continuations: Date[] = [];
  const task = createVersionWordCountBackfill({
    pageRows,
    requestsPerRun: REQUESTS_PER_RUN,
    readVerdict: async () =>
      await Promise.resolve({ kind: "normal", signals: [] }),
    observeStatus: () => {},
    clock: () => NOW.getTime(),
    // PGlite has one session and cannot exercise PostgreSQL advisory locks.
    createRuntime: (runtimeOptions) =>
      createScriptBackfillRuntime({
        ...onSuppliedSlot(runtimeOptions, {
          tryAcquire: async () => await Promise.resolve(true),
          release: () => {},
        }),
      }),
  });
  const job = await readJob();
  const runId = createSafeId<"schedulerJobRun">();
  const outcome = await task({
    db,
    job,
    payload: job.payload,
    dueAt: DueSlot.of(job),
    runId,
    signal: new AbortController().signal,
    logger,
    scheduleContinuation: (at) => {
      continuations.push(at);
    },
  });
  expect(outcome?.isErr()).not.toBe(true);
  const requested = (await requests())
    .filter(({ id }) => !before.has(id))
    .map(({ versionId }) => versionId)
    .toSorted();
  return { continuations: continuations.length, requested, runId };
};

const readJob = async () =>
  (
    await db.select().from(schedulerJobs).where(eq(schedulerJobs.id, JOB_ID))
  ).at(0) ?? panic("Missing fixture job");

const requests = async () =>
  await db
    .select({
      id: documentProcessingRuns.id,
      kind: documentProcessingRuns.kind,
      status: documentProcessingRuns.status,
      versionId: documentProcessingRuns.entityVersionId,
    })
    .from(documentProcessingRuns);

/** What the job that counts does with every request it finds. */
const settle = async (status: "succeeded" | "cancelled" = "succeeded") => {
  await db
    .update(documentProcessingRuns)
    .set({ status, finishedAt: NOW })
    .where(eq(documentProcessingRuns.status, "queued"));
};

/** Run and count in turn until the job has retired itself. */
const runToTheEnd = async () => {
  const batches: SafeId<"entityVersion">[][] = [];
  for (let round = 0; round < MAX_RUNS; round += 1) {
    // db-await-in-loop: each run follows the counts of the one before it
    const { requested } = await run();
    if (requested.length > 0) {
      batches.push(requested);
    }
    await settle();
    if (!(await readJob()).enabled) {
      return batches;
    }
  }
  return panic("The backfill did not come to its end");
};

test("earlier versions are asked for newest first, a few per run, until none is left", async () => {
  const { addVersions } = await seedMatter();
  const [, second, third, fourth, fifth, sixth] = await addVersions(6);

  expect(await runToTheEnd()).toEqual([
    [fifth, sixth],
    [third, fourth],
    [second],
  ]);

  expect(await readJob()).toMatchObject({
    enabled: false,
    payload: { completed: true },
  });
  expect(new Set((await requests()).map(({ kind }) => kind))).toEqual(
    new Set(["version-word-count"]),
  );
});

test("nothing is asked for while a count is unfinished", async () => {
  const { addVersions } = await seedMatter();
  const newest = (await addVersions(4)).slice(-REQUESTS_PER_RUN);

  const first = await run();
  expect(first.requested).toEqual(newest);
  // The rest waits for the job's schedule, not for a poll of its own.
  expect(first.continuations).toBe(0);
  expect(
    await db
      .select({ counts: systemAuditRuns.counts })
      .from(systemAuditRuns)
      .where(eq(systemAuditRuns.subject, first.runId)),
  ).toEqual([{ counts: { requestedCounts: REQUESTS_PER_RUN } }]);

  const [before] = await db.select().from(databaseBackfillStates);
  expect(await run()).toMatchObject({ continuations: 0, requested: [] });
  const [after] = await db.select().from(databaseBackfillStates);
  expect(after?.cursor).toBe(before?.cursor ?? panic("Missing cursor"));

  await settle();
  expect((await run()).requested).toHaveLength(1);
});

test("a version that cannot be counted is passed over, and the walk goes on at once", async () => {
  const { addVersion } = await seedMatter();
  const oldest = await addVersion();
  const countable = await addVersion();
  await addVersion({ mimeType: PDF_MIME_TYPE });
  await addVersion();
  await addVersion({ deletedAt: NOW });
  await addVersion({ diffWordsAdded: 1, diffWordsRemoved: 0 });

  const newest = await run();
  expect(newest).toMatchObject({ continuations: 1, requested: [] });
  const [state] = await db.select().from(databaseBackfillStates);
  // Every version of the page is behind the cursor, asked for or not.
  expect((await run()).requested).toEqual([countable]);
  const [next] = await db.select().from(databaseBackfillStates);
  expect(state?.cursor).not.toBe(next?.cursor);
  expect(next?.cursor).toBe(oldest);
});

test("a version asked for before is left alone, whatever became of it", async () => {
  const { addVersions } = await seedMatter();
  await addVersions(3);
  await run();
  await settle("cancelled");
  await db
    .delete(databaseBackfillStates)
    .where(eq(databaseBackfillStates.name, JOB_ID));

  expect(await runToTheEnd()).toEqual([]);
});

test("versions of an archived matter are not asked for", async () => {
  const { addVersions, close } = await seedMatter(WORKSPACE_STATUS.archived);
  await addVersions(3);
  await close();

  expect(await runToTheEnd()).toEqual([]);
});

test("a version written above the cursor without a request is found by the second pass", async () => {
  const { addVersions } = await seedMatter();
  await addVersions(4);
  await run();
  await settle();
  const [late] = await addVersions(1);

  const batches = await runToTheEnd();
  expect(batches.at(-1)).toEqual([late]);
  expect(batches.flat()).toHaveLength(2);
});
