/**
 * A start kept behind a run becomes a run of its own: through the end of the
 * first run, and again after the process that was queueing its jobs died.
 *
 * Everything between the end of a run and the next run's jobs is production
 * code over a real (PGlite) database. Stand-ins sit at the outer edges only:
 * the job queue, the run state's Redis, the organization's stored provider
 * keys, and the model.
 */

import { panic, Result, TaggedError } from "better-result";
import { Queue } from "bullmq";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import {
  cellMetadata,
  documentTypes,
  entities,
  entityVersions,
  extractionRuns as extractionRunsTable,
  fields,
  playbookDefinitions,
  playbookDefinitionVersions,
  properties,
  propertyDependencies,
  waitingExtractionStarts,
  workspaceMembers,
} from "@/api/db/schema";
import { markRlsDatabase } from "@/api/db/scoped";
import type { RlsDatabase } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import * as aiConfigLoader from "@/api/lib/ai-config-loader";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DEFAULT_MANAGED_AI_RESIDENCY } from "@/api/lib/chat/ai-data-policy";
import {
  createExtractionRunStore,
  joinActiveRun,
} from "@/api/lib/extraction-runs/store";
import { MAX_WAITING_START_ATTEMPTS } from "@/api/lib/extraction-runs/waiting-starts";
import { LIMITS } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";
import * as rootScopedDb from "@/api/lib/root-scoped-db";
import {
  brandPersistedEntityId,
  brandPersistedExtractionRunId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
import {
  processWorkflowEntityRun,
  reconcileOrphanedWorkflows,
  startWaitingWorkflows,
  startWorkflow,
} from "@/api/lib/workflow-queue";
import * as batchGenerator from "@/api/lib/workflow/generate-batch-provider";
import { PLAYBOOK_VERSION_SOURCE } from "@/api/lib/workflow/playbook-positions";
import type { PlaybookPositions } from "@/api/lib/workflow/playbook-positions";
import * as rootRunStateStore from "@/api/lib/workflow/root-run-state-store";
import { createWorkflowRunStateStore } from "@/api/lib/workflow/run-state-store";
import {
  extractionOrgSettings,
  testExtractionStartAuthority,
} from "@/api/tests/helpers/extraction-start-authority";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import {
  executeRowsDatabase,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { workflowQueueJobs } from "@/api/tests/helpers/workflow-queue-jobs";
import type { QueuedWorkflowJob } from "@/api/tests/helpers/workflow-queue-jobs";
import { createWorkflowRunRedis } from "@/api/tests/helpers/workflow-run-redis";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: one test takes a matter larger than one queue batch to its end.
setDefaultTimeout(180_000);

let testDb: TestDatabase;
let ids: TestIds;
let database: RlsDatabase<Transaction>;
let extractionRuns: ReturnType<typeof createExtractionRunStore>;
let matter: { organizationId: TestIds["orgA"]; workspaceId: TestIds["wsA1"] };

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
  workflowQueueJobs.install();
  database = markRlsDatabase(executeRowsDatabase(testDb));
  extractionRuns = createExtractionRunStore(executeRowsDatabase(testDb));
  matter = { organizationId: ids.orgA, workspaceId: ids.wsA1 };
});

const propertyId = createSafeId<"property">();
const createRootRunActor = rootScopedDb.createRootRunActor;

class TestQueueError extends TaggedError("TestQueueError")<{
  message: string;
}> {}

/** Documents the model was asked about, in order. */
let asked: string[] = [];
let duringModelCall: () => Promise<void> = async () => undefined;

/** Jobs by id, as the queue keeps them: a second job under an id is ignored. */
let queued = new Map<string, QueuedWorkflowJob>();
const enqueue = (jobs: readonly QueuedWorkflowJob[]) => {
  for (const job of jobs) {
    const id = job.opts?.jobId ?? panic("A workflow job needs its id");
    if (!queued.has(id)) {
      queued.set(id, job);
    }
  }
};

const actorOf = (userId: SafeId<"user">, runId: SafeId<"extractionRun">) =>
  createRootRunActor(
    { ...matter, userId, runId },
    brandPersistedExtractionRunId,
    database,
  );

/** What a worker does with one job. */
const work = async ({ data }: QueuedWorkflowJob) => {
  const actor = actorOf(
    brandPersistedUserId(data.userId),
    brandPersistedExtractionRunId(data.requestId),
  );
  await processWorkflowEntityRun({
    actor,
    admission: testModelAdmission(actor.organizationId),
    data,
    signal: new AbortController().signal,
    extractionRuns,
  });
};

const runsOfMatter = async () =>
  await testDb
    .select({
      completed: extractionRunsTable.completed,
      id: extractionRunsTable.id,
      jobsQueuedAt: extractionRunsTable.jobsQueuedAt,
      requestedBy: extractionRunsTable.requestedBy,
      status: extractionRunsTable.status,
      total: extractionRunsTable.total,
    })
    .from(extractionRunsTable)
    .where(eq(extractionRunsTable.workspaceId, ids.wsA1))
    .orderBy(extractionRunsTable.createdAt);

beforeEach(async () => {
  asked = [];
  duringModelCall = async () => undefined;
  queued = new Map();
  const runState = createWorkflowRunStateStore(
    createWorkflowRunRedis({
      strings: new Map(),
      sets: new Map(),
      ttlSec: new Map(),
    }),
  );
  spyOn(rootRunStateStore, "getRootWorkflowRunStateStore").mockReturnValue(
    runState,
  );
  spyOn(aiConfigLoader, "loadOrgSettingsForAuth").mockResolvedValue(
    extractionOrgSettings,
  );
  spyOn(aiConfigLoader, "loadOrgAISettings").mockResolvedValue(
    Result.ok({
      orgAIConfig: extractionOrgSettings.orgAIConfig,
      promptCachingEnabled: false,
      managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
    }),
  );
  // The worker's own actors, on the test's database.
  spyOn(rootScopedDb, "createRootRunActor").mockImplementation(
    asTestRaw<typeof createRootRunActor>(
      (
        identity: Parameters<typeof createRootRunActor>[0],
        brand: Parameters<typeof createRootRunActor>[1],
      ) => createRootRunActor(identity, brand, database),
    ),
  );
  spyOn(batchGenerator, "getBatchGenerator").mockReturnValue(
    async ({ batch, entityVersionId }) => {
      asked.push(entityVersionId);
      await duringModelCall();
      return Result.ok({
        aiResults: batch.properties.map((property) => ({
          fieldId: createSafeId<"field">(),
          propertyId: property.id,
          content:
            property.content.type === "single-select"
              ? { version: 1, type: "single-select", value: "NDA" }
              : { version: 1, type: "text", value: "Czech law" },
        })),
        aiJustifications: [],
        skippedPropertyIds: [],
        unsupportedPropertyIds: [],
        withheld: [],
        settlements: new Map(
          batch.properties.map((property) => [
            property.id,
            "answered" as const,
          ]),
        ),
      });
    },
  );
  await testDb.insert(properties).values({
    id: propertyId,
    workspaceId: ids.wsA1,
    name: "Governing law",
    content: { version: 1, type: "text" },
    tool: { version: 1, type: "ai-model", prompt: "Governing law" },
    status: "stale",
  });
  await testDb.insert(propertyDependencies).values({
    id: createSafeId<"propertyDependency">(),
    workspaceId: ids.wsA1,
    propertyId,
    dependsOnPropertyId: ids.filePropertyA1,
  });
  await testDb
    .insert(workspaceMembers)
    .values({ workspaceId: ids.wsA1, userId: ids.userA2 });
});

afterEach(async () => {
  mock.restore();
  await testDb.delete(fields).where(eq(fields.propertyId, propertyId));
  await testDb
    .delete(propertyDependencies)
    .where(eq(propertyDependencies.propertyId, propertyId));
  await testDb.delete(properties).where(eq(properties.id, propertyId));
  await testDb
    .delete(waitingExtractionStarts)
    .where(eq(waitingExtractionStarts.workspaceId, ids.wsA1));
  await testDb
    .delete(extractionRunsTable)
    .where(eq(extractionRunsTable.workspaceId, ids.wsA1));
  await testDb
    .delete(workspaceMembers)
    .where(
      sql`${workspaceMembers.workspaceId} = ${ids.wsA1} AND ${workspaceMembers.userId} = ${ids.userA2}`,
    );
});

afterAll(async () => {
  workflowQueueJobs.restore();
  await releaseRlsFixture();
});

const MORE_THAN_ONE_BATCH = LIMITS.workflowEntityBatchSize;

/** The matter's own document and `count` more, for one test. */
const withDocuments = async (
  count: number,
  run: (documents: SafeId<"entity">[]) => Promise<void>,
) => {
  const added = Array.from({ length: count }, () => ({
    entityId: createSafeId<"entity">(),
    versionId: createSafeId<"entityVersion">(),
  }));
  const addedIds = added.map(({ entityId }) => entityId);
  await testDb.insert(entities).values(
    addedIds.map((id) => ({
      id,
      workspaceId: ids.wsA1,
      kind: "document" as const,
      name: "Agreement",
    })),
  );
  await testDb.insert(entityVersions).values(
    added.map(({ entityId, versionId }) => ({
      id: versionId,
      workspaceId: ids.wsA1,
      entityId,
    })),
  );
  await testDb.execute(sql`
    UPDATE entities SET current_version_id = v.id
    FROM entity_versions v
    WHERE v.entity_id = entities.id AND entities.workspace_id = ${ids.wsA1}
      AND entities.current_version_id IS NULL
  `);
  try {
    await run([ids.entityA1, ...addedIds]);
  } finally {
    await testDb.delete(entities).where(inArray(entities.id, addedIds));
  }
};

const waitingStarts = async () =>
  await testDb
    .select({
      attempts: waitingExtractionStarts.attempts,
      id: waitingExtractionStarts.id,
    })
    .from(waitingExtractionStarts)
    .orderBy(waitingExtractionStarts.createdAt);

/** Answers the id its run will have. */
const keepStart = async (entityIds: SafeId<"entity">[]) => {
  await extractionRuns.waitingStarts.keep({
    ...matter,
    userId: ids.userA1,
    serviceTier: "standard",
    entityIds,
    propertyIds: null,
    recordAuditEvent: createBackgroundAuditRecorder({
      ...matter,
      userId: ids.userA1,
      execution: {
        performer: { type: "user", id: ids.userA1 },
        trigger: {
          type: "user_dispatch",
          source: "action",
          userId: ids.userA1,
        },
      },
    }),
  });
  return (await waitingStarts()).at(-1)?.id ?? panic("The start was not kept");
};

const startWaiting = async () =>
  await startWaitingWorkflows(matter, extractionRuns);

/** As the reconciler does once the start is due again. */
const startWaitingNow = async () => {
  await testDb
    .update(waitingExtractionStarts)
    .set({ nextAttemptAt: sql`now()` })
    .where(eq(waitingExtractionStarts.workspaceId, ids.wsA1));
  await startWaiting();
};

const useUpTries = async () => {
  await testDb
    .update(waitingExtractionStarts)
    .set({ attempts: MAX_WAITING_START_ATTEMPTS });
};

const holderOfMatter = async () =>
  await rootRunStateStore
    .getRootWorkflowRunStateStore()
    .getRunningValue(matter.workspaceId);

const endedAlive = () => panic("The try ended without dying");

/** The queue, which may fail or never answer at one of its batches. */
const queueJobs = ({
  dieAt,
  failAt,
}: { dieAt?: number; failAt?: number } = {}) => {
  const batches: QueuedWorkflowJob[][] = [];
  const died = Promise.withResolvers<undefined>();
  const { promise: never } = Promise.withResolvers<never>();
  let calls = 0;
  workflowQueueJobs.takeWith(async (batch) => {
    calls += 1;
    if (calls === dieAt) {
      died.resolve(undefined);
      await never;
    }
    if (calls === failAt) {
      throw new TestQueueError({ message: "The queue did not answer" });
    }
    batches.push(batch);
    enqueue(batch);
  });
  spyOn(Queue.prototype, "remove").mockImplementation(async (jobId) => {
    queued.delete(jobId);
    return await Promise.resolve(1);
  });
  return { batches, died: died.promise };
};

/** Work the jobs left; one run then holds every document, each read once. */
const expectOneRunOf = async (
  documents: readonly SafeId<"entity">[],
  runId: SafeId<"extractionRun">,
  jobs: readonly QueuedWorkflowJob[],
) => {
  for (const job of jobs) {
    await work(job);
  }
  expect(asked).toHaveLength(documents.length);
  expect(new Set(asked).size, "every document is read once").toBe(
    documents.length,
  );
  expect(await runsOfMatter()).toEqual([
    expect.objectContaining({
      completed: documents.length,
      id: runId,
      status: "completed",
    }),
  ]);
};

describe("a start kept behind a run", () => {
  test("is queued by the end of that run, for the person who asked", async () => {
    const batches: QueuedWorkflowJob[][] = [];
    const secondBatch = Promise.withResolvers<undefined>();
    workflowQueueJobs.takeWith(async (jobs) => {
      batches.push(jobs);
      if (batches.length === 2) {
        secondBatch.resolve(undefined);
      }
      await Promise.resolve();
    });
    const start = async (userId: SafeId<"user">) => {
      const { inputDb } = actorOf(userId, createSafeId<"extractionRun">());
      return await startWorkflow({
        authority: await testExtractionStartAuthority({ ...matter, userId }),
        scopedDb: inputDb,
        entityIds: [ids.entityA1],
        propertyIds: [propertyId],
        extractionRunStore: extractionRuns,
      });
    };
    expect(await start(ids.userA1)).toEqual({ status: "started" });
    duringModelCall = async () => {
      duringModelCall = async () => undefined;
      expect(await start(ids.userA2)).toEqual({ status: "already-running" });
    };

    await work(batches[0]?.[0] ?? panic("The first run has no job"));
    await secondBatch.promise;

    const [next, ...others] = batches[1] ?? [];
    expect(others).toEqual([]);
    expect(next?.data).toMatchObject({
      ...matter,
      entityId: ids.entityA1,
      forcePropertyIds: [propertyId],
      userId: ids.userA2,
    });
    await work(next ?? panic("The waiting start has no job"));

    expect(asked).toEqual([ids.entityVersionA1, ids.entityVersionA1]);
    expect(await runsOfMatter()).toEqual([
      expect.objectContaining({
        requestedBy: ids.userA1,
        status: "completed",
      }),
      expect.objectContaining({
        id: next?.data.requestId,
        requestedBy: ids.userA2,
        status: "completed",
      }),
    ]);
    expect(batches).toHaveLength(2);
  });

  test("is queued by the reconciler when no run's end reached it", async () => {
    queueJobs();
    await keepStart([ids.entityA1]);

    await reconcileOrphanedWorkflows(
      {},
      {
        database:
          asTestRaw<
            Parameters<typeof reconcileOrphanedWorkflows>[1]["database"]
          >(testDb),
        extractionRuns,
      },
    );

    expect([...queued.values()].map(({ data }) => data.entityId)).toEqual([
      ids.entityA1,
    ]);
    expect(await waitingStarts()).toEqual([]);
  });

  test("whose process died between two batches of jobs gets the missing jobs only", async () => {
    await withDocuments(MORE_THAN_ONE_BATCH, async (documents) => {
      const runId = await keepStart(documents);
      const dying = queueJobs({ dieAt: 2 });
      await Promise.race([dying.died, startWaiting().then(endedAlive)]);
      expect(queued.size).toBe(LIMITS.workflowEntityBatchSize);
      const finished = [...queued.values()].slice(0, 3);
      for (const job of finished) {
        await work(job);
      }
      expect(await runsOfMatter()).toEqual([
        expect.objectContaining({
          completed: 3,
          id: runId,
          jobsQueuedAt: null,
          status: "running",
        }),
      ]);

      const { batches } = queueJobs();
      await startWaitingNow();

      expect(
        batches.flat().map(({ data }) => data.entityId),
      ).not.toContainAnyValues(finished.map(({ data }) => data.entityId));
      expect(queued.size).toBe(documents.length);
      const [continued, ...others] = await runsOfMatter();
      expect(others).toEqual([]);
      expect(continued).toMatchObject({
        completed: 3,
        id: runId,
        status: "running",
        total: documents.length,
      });
      expect(continued?.jobsQueuedAt).not.toBeNull();
      expect(await waitingStarts()).toEqual([]);

      await expectOneRunOf(documents, runId, [...queued.values()].slice(3));
    });
  });

  test("whose jobs cannot all be queued goes on as the same run", async () => {
    await withDocuments(MORE_THAN_ONE_BATCH, async (documents) => {
      const runId = await keepStart(documents);
      queueJobs({ failAt: 2 });
      await startWaiting();
      const finished = [...queued.values()].slice(0, 2);
      for (const job of finished) {
        await work(job);
      }

      // The same again, while the run is continued: nothing is taken back.
      queueJobs({ failAt: 1 });
      await startWaitingNow();
      expect(queued.size).toBe(LIMITS.workflowEntityBatchSize);
      expect(await runsOfMatter()).toEqual([
        expect.objectContaining({ completed: 2, id: runId, status: "running" }),
      ]);
      expect(await waitingStarts()).toEqual([{ attempts: 2, id: runId }]);

      queueJobs();
      await startWaitingNow();

      expect(await waitingStarts()).toEqual([]);
      await expectOneRunOf(documents, runId, [...queued.values()].slice(2));
    });
  });

  test("whose process died before it recorded the last job is not begun again", async () => {
    await withDocuments(1, async (documents) => {
      for (const finishedBefore of [1, 2]) {
        asked = [];
        queued = new Map();
        const runId = await keepStart(documents);
        queueJobs();
        const died = Promise.withResolvers<undefined>();
        const { promise: never } = Promise.withResolvers<never>();
        const recordStart = spyOn(
          extractionRuns,
          "start",
        ).mockImplementationOnce(async () => {
          died.resolve(undefined);
          return await never;
        });
        await Promise.race([died.promise, startWaiting().then(endedAlive)]);
        const jobs = [...queued.values()];
        expect(jobs).toHaveLength(2);
        for (const job of jobs.slice(0, finishedBefore)) {
          await work(job);
        }

        const { batches } = queueJobs();
        await startWaitingNow();
        recordStart.mockRestore();

        expect(await waitingStarts()).toEqual([]);
        expect(
          batches.flat().map(({ data }) => data.entityId),
          `${finishedBefore} of 2 done`,
        ).toEqual(jobs.slice(finishedBefore).map(({ data }) => data.entityId));
        await expectOneRunOf(documents, runId, jobs.slice(finishedBefore));
        await testDb
          .delete(extractionRunsTable)
          .where(eq(extractionRunsTable.id, runId));
      }
    });
  });

  test("whose run lost the matter ends that run and gets a new one", async () => {
    await withDocuments(MORE_THAN_ONE_BATCH, async (documents) => {
      const lostRunId = await keepStart(documents);
      queueJobs({ failAt: 2 });
      await startWaiting();
      const [first] = queued.values();
      await work(first ?? panic("No job was queued"));
      await rootRunStateStore
        .getRootWorkflowRunStateStore()
        .endRun({ requestId: lostRunId, workspaceId: matter.workspaceId });
      queued = new Map();

      queueJobs();
      await startWaitingNow();
      expect(queued.size).toBe(0);
      const [waiting] = await waitingStarts();
      expect(waiting?.id).not.toBe(lostRunId);
      await startWaitingNow();

      expect(await waitingStarts()).toEqual([]);
      for (const job of queued.values()) {
        await work(job);
      }
      expect(
        (await runsOfMatter()).map(({ id, status }) => ({ id, status })),
      ).toEqual([
        { id: lostRunId, status: "failed" },
        {
          id: waiting?.id ?? panic("The start is not kept"),
          status: "completed",
        },
      ]);
    });
  });

  test("whose documents were all deleted ends with what it has done", async () => {
    await withDocuments(MORE_THAN_ONE_BATCH + 1, async (documents) => {
      const added = documents.filter((id) => id !== ids.entityA1);
      const runId = await keepStart(added);
      queueJobs({ failAt: 2 });
      await startWaiting();
      const [first] = queued.values();
      await work(first ?? panic("No job was queued"));
      await testDb.delete(entities).where(inArray(entities.id, added));

      const { batches } = queueJobs();
      await startWaitingNow();

      expect(batches).toEqual([]);
      expect(await waitingStarts()).toEqual([]);
      expect(await runsOfMatter()).toEqual([
        expect.objectContaining({ id: runId, status: "completed", total: 1 }),
      ]);
      expect(await holderOfMatter()).toBeNull();
    });
  });

  test("that has nothing to do leaves the matter to a run that took it meanwhile", async () => {
    const other = createSafeId<"extractionRun">();
    const runId = await keepStart([createSafeId<"entity">()]);
    const runState = rootRunStateStore.getRootWorkflowRunStateStore();
    const { workspaceId } = matter;
    await runState.tryClaim({
      requestId: runId,
      runLockTtlSec: 60,
      workspaceId,
    });
    const skip = extractionRuns.skip;
    spyOn(extractionRuns, "skip").mockImplementationOnce(async (run) => {
      // The hold ran out while the start was planned.
      await runState.endRun({ requestId: runId, workspaceId });
      await runState.tryClaim({
        requestId: other,
        runLockTtlSec: 60,
        workspaceId,
      });
      await skip(run);
    });

    await startWaiting();

    expect(await waitingStarts()).toEqual([]);
    expect(await holderOfMatter()).toBe(other);
  });

  test("that is given up frees the matter its own run holds", async () => {
    await withDocuments(MORE_THAN_ONE_BATCH, async (documents) => {
      const runId = await keepStart(documents);
      queueJobs({ failAt: 2 });
      await startWaiting();
      const [first, second] = queued.values();
      await work(first ?? panic("No job was queued"));
      await useUpTries();

      await startWaitingNow();

      expect(await waitingStarts()).toEqual([]);
      expect(await runsOfMatter()).toEqual([
        expect.objectContaining({ id: runId, status: "failed" }),
      ]);
      expect(await holderOfMatter()).toBeNull();
      await work(second ?? panic("No second job was queued"));
      expect(asked, "the ended run asks no model any more").toHaveLength(1);
    });
  });

  test("that is given up stays until the matter was freed", async () => {
    await withDocuments(MORE_THAN_ONE_BATCH, async (documents) => {
      const runId = await keepStart(documents);
      queueJobs({ failAt: 2 });
      await startWaiting();
      await useUpTries();
      const runState = rootRunStateStore.getRootWorkflowRunStateStore();
      const endRun = spyOn(runState, "endRun").mockRejectedValueOnce(
        new TestQueueError({ message: "The run state did not answer" }),
      );

      await startWaitingNow();

      expect(endRun).toHaveBeenCalledTimes(1);
      expect((await waitingStarts()).map(({ id }) => id)).toEqual([runId]);
      expect(await runsOfMatter()).toEqual([
        expect.objectContaining({ id: runId, status: "planning" }),
      ]);
      expect(await holderOfMatter()).toBe(runId);

      await startWaitingNow();

      expect(await waitingStarts()).toEqual([]);
      expect(await runsOfMatter()).toEqual([
        expect.objectContaining({ id: runId, status: "failed" }),
      ]);
      expect(await holderOfMatter()).toBeNull();
    });
  });

  test("that is given up leaves the matter to the run that holds it", async () => {
    const other = createSafeId<"extractionRun">();
    await rootRunStateStore.getRootWorkflowRunStateStore().tryClaim({
      requestId: other,
      runLockTtlSec: 60,
      workspaceId: matter.workspaceId,
    });
    await keepStart([ids.entityA1]);
    await useUpTries();

    await startWaitingNow();

    expect(await waitingStarts()).toEqual([]);
    expect(await holderOfMatter()).toBe(other);
  });

  test("that is given up while a document is read leaves the next run alone", async () => {
    await withDocuments(MORE_THAN_ONE_BATCH, async (documents) => {
      const givenUp = await keepStart(documents);
      queueJobs({ failAt: 2 });
      await startWaiting();
      const [first] = queued.values();
      queued = new Map();
      const next = await keepStart(documents.slice(0, 1));
      duringModelCall = async () => {
        duringModelCall = async () => undefined;
        await testDb
          .update(waitingExtractionStarts)
          .set({ attempts: MAX_WAITING_START_ATTEMPTS })
          .where(eq(waitingExtractionStarts.id, givenUp));
        queueJobs();
        await startWaitingNow();
        await startWaitingNow();
        expect(await holderOfMatter()).toBe(next);
      };

      await work(first ?? panic("No job was queued"));

      expect(await holderOfMatter(), "the next run goes on").toBe(next);
      const [nextJob] = queued.values();
      await work(nextJob ?? panic("The next run has no job"));
      expect(await holderOfMatter()).toBeNull();
      const runs = await runsOfMatter();
      expect(runs).toHaveLength(2);
      expect(runs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: givenUp, status: "failed" }),
          expect.objectContaining({ id: next, status: "completed" }),
        ]),
      );
    });
  });

  test("whose missing documents were deleted ends with what it has done", async () => {
    await withDocuments(MORE_THAN_ONE_BATCH, async (documents) => {
      const runId = await keepStart(documents);
      queueJobs({ failAt: 2 });
      await startWaiting();
      const [first] = queued.values();
      const { entityId } = (first ?? panic("No job was queued")).data;
      await work(first ?? panic("No job was queued"));
      const missing = documents.filter((id) => id !== entityId);
      await testDb.delete(entities).where(
        inArray(
          entities.id,
          missing.filter((id) => id !== ids.entityA1),
        ),
      );
      await testDb
        .update(waitingExtractionStarts)
        .set({ entityIds: documents.filter((id) => id === entityId) })
        .where(eq(waitingExtractionStarts.id, runId));

      const { batches } = queueJobs();
      await startWaitingNow();

      expect(batches).toEqual([]);
      expect(await runsOfMatter()).toEqual([
        expect.objectContaining({ id: runId, status: "completed", total: 1 }),
      ]);
      expect(
        await rootRunStateStore
          .getRootWorkflowRunStateStore()
          .isRunning(matter.workspaceId),
      ).toBe(false);
    });
  });
});

describe("a column", () => {
  const statusOfColumn = async (column = propertyId) =>
    (
      await testDb
        .select({ status: properties.status })
        .from(properties)
        .where(eq(properties.id, column))
    ).map(({ status }) => status);

  const everyDocument = async () =>
    (
      await testDb
        .select({ id: entities.id })
        .from(entities)
        .where(
          sql`${entities.workspaceId} = ${ids.wsA1} AND ${entities.kind} = 'document'`,
        )
    ).map(({ id }) => id);

  /** Start a run as a person does, and work its jobs. */
  const runOver = async (
    entityIds?: SafeId<"entity">[],
    propertyIds?: SafeId<"property">[],
  ) => {
    queued = new Map();
    queueJobs();
    const actor = actorOf(ids.userA1, createSafeId<"extractionRun">());
    const started = await startWorkflow({
      authority: await testExtractionStartAuthority({
        ...matter,
        userId: ids.userA1,
      }),
      scopedDb: executeRowsScopedDb(actor.inputDb),
      ...(entityIds && { entityIds }),
      ...(propertyIds && { propertyIds }),
      extractionRunStore: extractionRuns,
    });
    const jobs = [...queued.values()];
    for (const job of jobs) {
      await work(job);
    }
    return { status: started.status, documents: jobs.length };
  };

  test("filled for one document is not up to date, so a run over all reaches the rest", async () => {
    await withDocuments(1, async (documents) => {
      expect(await runOver(documents.slice(0, 1))).toEqual({
        status: "started",
        documents: 1,
      });
      expect(await statusOfColumn()).toEqual(["stale"]);

      const rest = await runOver();

      expect(rest.status).toBe("started");
      expect(rest.documents).toBeGreaterThanOrEqual(documents.length);
      expect(await statusOfColumn()).toEqual(["fresh"]);
      expect(
        await testDb.$count(fields, eq(fields.propertyId, propertyId)),
      ).toBe(rest.documents);
      expect((await runOver()).status).toBe("skipped");
    });
  });

  test("filled for every document by name is up to date", async () => {
    await withDocuments(1, async () => {
      const documents = await everyDocument();
      expect((await runOver(documents)).documents).toBe(documents.length);
      expect(await statusOfColumn()).toEqual(["fresh"]);
    });
  });

  /** Once, while the model reads the first document of a run. */
  const duringFirstRead = (change: () => Promise<void>) => {
    duringModelCall = async () => {
      duringModelCall = async () => undefined;
      await change();
    };
  };

  const addDocument = async () => {
    const entityId = createSafeId<"entity">();
    await testDb.insert(entities).values({
      id: entityId,
      workspaceId: ids.wsA1,
      kind: "document",
      name: "Annex",
    });
    await addVersion(entityId);
    return entityId;
  };

  const addVersion = async (entityId: SafeId<"entity">) => {
    const versionId = createSafeId<"entityVersion">();
    await testDb.insert(entityVersions).values({
      id: versionId,
      workspaceId: ids.wsA1,
      entityId,
      versionNumber: 2,
    });
    await testDb
      .update(entities)
      .set({ currentVersionId: versionId })
      .where(eq(entities.id, entityId));
    return versionId;
  };

  const valueOf = async (versionId: SafeId<"entityVersion">) =>
    await testDb.$count(
      fields,
      sql`${fields.propertyId} = ${propertyId} AND ${fields.entityVersionId} = ${versionId}`,
    );

  const expectAddedDocumentReached = async (
    chosen: () => Promise<SafeId<"entity">[] | undefined>,
  ) => {
    await withDocuments(1, async () => {
      const planned = await chosen();
      let added: SafeId<"entity"> | undefined;
      duringFirstRead(async () => {
        added = await addDocument();
      });
      try {
        const first = await runOver(planned);
        expect(first.status).toBe("started");
        expect(added).toBeDefined();
        expect(await statusOfColumn()).toEqual(["stale"]);

        expect((await runOver()).status).toBe("started");
        expect(await statusOfColumn()).toEqual(["fresh"]);
        expect((await runOver()).status).toBe("skipped");
      } finally {
        if (added !== undefined) {
          await testDb.delete(entities).where(eq(entities.id, added));
        }
      }
    });
  };

  test("a run over the matter leaves stale for a document added meanwhile, and the next run reaches it", async () => {
    await expectAddedDocumentReached(
      async () => await Promise.resolve(undefined),
    );
  });

  test("a run over every document by name leaves stale for a document added meanwhile, and the next run reaches it", async () => {
    await expectAddedDocumentReached(everyDocument);
  });

  test("stays stale for a version that became current meanwhile, and the next run reaches it", async () => {
    await withDocuments(2, async (documents) => {
      const revised = documents.at(1) ?? panic("The matter has no document");
      let versionId: SafeId<"entityVersion"> | undefined;
      // The last document, so the revised one was read before or is being read.
      const total = (await everyDocument()).length;
      duringModelCall = async () => {
        if (asked.length === total) {
          duringModelCall = async () => undefined;
          versionId = await addVersion(revised);
        }
      };

      await runOver();
      expect(await statusOfColumn()).toEqual(["stale"]);

      expect((await runOver()).status).toBe("started");
      expect(await statusOfColumn()).toEqual(["fresh"]);
      expect(
        await valueOf(versionId ?? panic("The version was not added")),
      ).toBe(1);
    });
  });

  /** A second column, filled from the first, so a run has two levels. */
  const withSecondLevel = async (
    run: (column: SafeId<"property">) => Promise<void>,
  ) => {
    const column = createSafeId<"property">();
    await testDb.insert(properties).values({
      id: column,
      workspaceId: ids.wsA1,
      name: "Jurisdiction",
      content: { version: 1, type: "text" },
      tool: { version: 1, type: "ai-model", prompt: "Jurisdiction" },
      status: "stale",
    });
    await testDb.insert(propertyDependencies).values({
      id: createSafeId<"propertyDependency">(),
      workspaceId: ids.wsA1,
      propertyId: column,
      dependsOnPropertyId: propertyId,
    });
    try {
      await run(column);
    } finally {
      await testDb.delete(fields).where(eq(fields.propertyId, column));
      await testDb
        .delete(propertyDependencies)
        .where(eq(propertyDependencies.propertyId, column));
      await testDb.delete(properties).where(eq(properties.id, column));
    }
  };

  test("added while a run is continued stays stale, and the next run fills it for every document", async () => {
    await withDocuments(MORE_THAN_ONE_BATCH, async () => {
      const documents = await everyDocument();
      const runId = await keepStart(documents);
      queueJobs({ failAt: 2 });
      await startWaiting();
      const finished = [...queued.values()].slice(0, 2);
      for (const job of finished) {
        await work(job);
      }

      await withSecondLevel(async (column) => {
        queueJobs();
        await startWaitingNow();
        for (const job of [...queued.values()].slice(finished.length)) {
          await work(job);
        }

        expect(await runsOfMatter()).toEqual([
          expect.objectContaining({ id: runId, status: "completed" }),
        ]);
        expect(await statusOfColumn()).toEqual(["fresh"]);
        expect(await statusOfColumn(column)).toEqual(["stale"]);

        expect((await runOver()).documents).toBe(documents.length);
        expect(await statusOfColumn(column)).toEqual(["fresh"]);
        expect(await testDb.$count(fields, eq(fields.propertyId, column))).toBe(
          documents.length,
        );
      });
    });
  });

  test("stays stale for a document whose job fails after its first level, and the next run reaches it", async () => {
    await withDocuments(1, async () => {
      await withSecondLevel(async (column) => {
        const requester = sql`${workspaceMembers.workspaceId} = ${ids.wsA1} AND ${workspaceMembers.userId} = ${ids.userA1}`;
        const memberships = await testDb
          .select()
          .from(workspaceMembers)
          .where(requester);
        const total = (await everyDocument()).length;
        // While the first level of the last document is read, its requester
        // leaves the matter; its second level is refused.
        duringModelCall = async () => {
          if (asked.length === 2 * total - 1) {
            duringModelCall = async () => undefined;
            await testDb.delete(workspaceMembers).where(requester);
          }
        };
        try {
          await runOver();
        } finally {
          await testDb
            .insert(workspaceMembers)
            .values(memberships)
            .onConflictDoNothing();
        }
        expect(asked).toHaveLength(2 * total - 1);
        expect(await statusOfColumn(column)).toEqual(["stale"]);

        expect((await runOver()).status).toBe("started");
        expect(await statusOfColumn(column)).toEqual(["fresh"]);
        expect(await testDb.$count(fields, eq(fields.propertyId, column))).toBe(
          total,
        );
      });
    });
  });

  test("reads one version of a document through every level, and the next run reaches the version that came between them", async () => {
    await withDocuments(1, async (documents) => {
      await withSecondLevel(async (column) => {
        const revised = documents.at(1) ?? panic("The matter has no document");
        const [planned] = await testDb
          .select({ versionId: entities.currentVersionId })
          .from(entities)
          .where(eq(entities.id, revised));
        const plannedVersion = planned?.versionId ?? panic("No version");
        let versionId: SafeId<"entityVersion"> | undefined;
        duringModelCall = async () => {
          if (asked.at(-1) === plannedVersion) {
            duringModelCall = async () => undefined;
            versionId = await addVersion(revised);
          }
        };

        await runOver();

        const added = versionId ?? panic("The version was not added");
        expect(asked.filter((id) => id === plannedVersion)).toHaveLength(2);
        expect(asked).not.toContain(added);
        expect(await statusOfColumn(column)).toEqual(["stale"]);

        await runOver();
        expect(asked.filter((id) => id === added)).toHaveLength(2);
        expect(await statusOfColumn(column)).toEqual(["fresh"]);
      });
    });
  });

  test("is up to date for a version that became current before its document was read", async () => {
    await withDocuments(2, async (documents) => {
      const revised = documents.at(-1) ?? panic("The matter has no document");
      let versionId: SafeId<"entityVersion"> | undefined;
      duringFirstRead(async () => {
        versionId = await addVersion(revised);
      });

      await runOver();

      expect(
        await valueOf(versionId ?? panic("The version was not added")),
      ).toBe(1);
      expect(await statusOfColumn()).toEqual(["fresh"]);
    });
  });

  test("is up to date with a document whose value was locked, and with one added in another kind", async () => {
    await withDocuments(1, async (documents) => {
      const folder = createSafeId<"entity">();
      const [locked] = await testDb
        .select({ versionId: entities.currentVersionId })
        .from(entities)
        .where(eq(entities.id, documents.at(1) ?? panic("No document")));
      await testDb.insert(cellMetadata).values({
        workspaceId: ids.wsA1,
        propertyId,
        entityVersionId: locked?.versionId ?? panic("No version"),
        metadata: {
          version: 1,
          manualFlags: [],
          flagProvenance: {},
          locked: true,
        },
      });
      duringFirstRead(async () => {
        await testDb.insert(entities).values({
          id: folder,
          workspaceId: ids.wsA1,
          kind: "folder",
          name: "Correspondence",
        });
      });
      try {
        await runOver();

        expect(await statusOfColumn()).toEqual(["fresh"]);
        expect((await runOver()).status).toBe("skipped");
      } finally {
        await testDb.delete(entities).where(eq(entities.id, folder));
      }
    });
  });

  test("left out of a run over every document stays stale", async () => {
    const leftOut = createSafeId<"property">();
    await testDb.insert(properties).values({
      id: leftOut,
      workspaceId: ids.wsA1,
      name: "Notice period",
      content: { version: 1, type: "text" },
      tool: { version: 1, type: "ai-model", prompt: "Notice period" },
      status: "stale",
    });
    await testDb.insert(propertyDependencies).values({
      id: createSafeId<"propertyDependency">(),
      workspaceId: ids.wsA1,
      propertyId: leftOut,
      dependsOnPropertyId: ids.filePropertyA1,
    });
    try {
      await runOver(await everyDocument(), [propertyId]);

      expect(await statusOfColumn()).toEqual(["fresh"]);
      expect(await statusOfColumn(leftOut)).toEqual(["stale"]);
    } finally {
      await testDb.delete(properties).where(eq(properties.id, leftOut));
    }
  });

  test("filled for a choice with other kinds in it is not up to date without every document", async () => {
    await withDocuments(1, async () => {
      const [, ...documents] = await everyDocument();
      const others = (["folder", "task"] as const).map((kind) => ({
        id: createSafeId<"entity">(),
        workspaceId: ids.wsA1,
        kind,
        name: "Correspondence",
      }));
      const otherIds = others.map(({ id }) => id);
      await testDb.insert(entities).values(others);
      try {
        // As many as the matter has documents, and one more.
        await runOver([...documents, ...otherIds]);

        expect(await statusOfColumn()).toEqual(["stale"]);
      } finally {
        await testDb.delete(entities).where(inArray(entities.id, otherIds));
      }
    });
  });
});

describe("a run untouched for hours", () => {
  const untouched = async () => {
    await testDb
      .update(extractionRunsTable)
      .set({ updatedAt: sql`now() - interval '3 hours'` })
      .where(eq(extractionRunsTable.workspaceId, ids.wsA1));
  };
  const pass = async () => {
    await reconcileOrphanedWorkflows(
      {},
      { database: executeRowsDatabase(testDb), extractionRuns },
    );
  };
  const statusOfRun = async () =>
    (await runsOfMatter()).map(({ status }) => status);
  /** The last step of a pass alone, for a matter that no run holds. */
  const end = async () => {
    await extractionRuns.endAbandoned({
      announce: () => undefined,
      before: new Date("2100-01-01T00:00:00.000Z"),
      holdsMatter: async () => await Promise.resolve(false),
      limit: 1,
    });
    return await statusOfRun();
  };
  const startRun = async () => {
    const runId = await keepStart([ids.entityA1]);
    queueJobs();
    await startWaiting();
    await untouched();
    const runState = rootRunStateStore.getRootWorkflowRunStateStore();
    return {
      job: [...queued.values()].at(0) ?? panic("The run has no job"),
      /** As when the claim ran out. */
      loseMatter: async () => {
        await runState.endRun({ ...matter, requestId: runId });
      },
      runState,
    };
  };
  const cellContents = async () =>
    (
      await testDb
        .select({ content: fields.content })
        .from(fields)
        .where(eq(fields.propertyId, propertyId))
    ).map(({ content }) => content.type);

  test("goes on while it holds the matter, and ends once it does not", async () => {
    const { loseMatter } = await startRun();
    const info = spyOn(logger, "info").mockImplementation(() => undefined);
    await pass();
    expect(await statusOfRun()).toEqual(["running"]);
    expect(info).not.toHaveBeenCalled();

    await loseMatter();
    await pass();
    expect(await statusOfRun()).toEqual(["failed"]);
    // The number alone: an operator needs no more to follow a rollout.
    expect(info.mock.calls).toEqual([
      ["workflow.abandoned_runs_ended", { count: 1 }],
    ]);
  });

  test("goes on when nobody can tell whether it holds the matter", async () => {
    const { runState } = await startRun();
    spyOn(runState, "isCurrentRequest").mockRejectedValue(
      new TestQueueError({ message: "The run state did not answer" }),
    );
    expect(await Result.tryPromise(pass)).toMatchObject({ status: "error" });
    expect(await statusOfRun()).toEqual(["running"]);
  });

  test("goes on while a start comes back to it", async () => {
    const runId = await keepStart([ids.entityA1]);
    await extractionRuns.create({
      ...matter,
      id: runId,
      requestedBy: ids.userA1,
      scope: "entities",
    });
    expect(await end()).toEqual(["planning"]);
    await testDb
      .delete(waitingExtractionStarts)
      .where(eq(waitingExtractionStarts.id, runId));
    expect(await end()).toEqual(["failed"]);
  });

  test("goes on while a worker reads a document for it", async () => {
    const { job } = await startRun();
    const during: unknown[] = [];
    duringModelCall = async () => {
      during.push(await end(), await cellContents());
    };
    await work(job);
    expect(during).toEqual([["running"], ["pending"]]);
    expect(await cellContents()).toEqual(["text"]);
    expect(await statusOfRun()).toEqual(["completed"]);
  });

  test("whose job waited in the queue past its claim does nothing late, and the next run takes the document", async () => {
    const { job, loseMatter } = await startRun();
    await loseMatter();
    await pass();
    expect(await statusOfRun()).toEqual(["failed"]);

    await work(job);
    expect(asked, "the late job asks nothing").toEqual([]);
    expect(await cellContents()).toEqual([]);
    expect(await statusOfRun()).toEqual(["failed"]);
    const [column] = await testDb
      .select({ status: properties.status })
      .from(properties)
      .where(eq(properties.id, propertyId));
    expect(column?.status).toBe("stale");

    queued = new Map();
    await keepStart([ids.entityA1]);
    await startWaiting();
    for (const next of [...queued.values()]) {
      await work(next);
    }
    expect(await cellContents()).toEqual(["text"]);
    expect(await statusOfRun()).toEqual(["failed", "completed"]);
  });

  test("gives no cell to a worker that comes after its end", async () => {
    const { job, loseMatter, runState } = await startRun();
    await loseMatter();
    await pass();
    // The worker asked just before the matter was lost.
    spyOn(runState, "isCurrentRequest").mockResolvedValue(true);
    await work(job);
    expect(asked).toEqual([]);
    expect(await cellContents()).toEqual([]);
    expect(await statusOfRun()).toEqual(["failed"]);
  });
});

describe("the run a worker works for", () => {
  const runs = async () => {
    const rows = await testDb
      .select({
        id: extractionRunsTable.id,
        requestedBy: extractionRunsTable.requestedBy,
        status: extractionRunsTable.status,
      })
      .from(extractionRunsTable)
      .where(eq(extractionRunsTable.workspaceId, ids.wsA1));
    return new Map(rows.map((run) => [run.id, run]));
  };
  const workAll = async () => {
    const jobs = [...queued.values()];
    for (const job of jobs) {
      await work(job);
    }
    return brandPersistedExtractionRunId(
      (jobs.at(0) ?? panic("Nothing was queued")).data.requestId,
    );
  };
  const valuesOf = async (column: SafeId<"property">) =>
    (
      await testDb
        .select({ content: fields.content })
        .from(fields)
        .where(eq(fields.propertyId, column))
    ).map(({ content }) => content.type);
  const startAsMember = async () => {
    const userId = ids.userA2;
    await startWorkflow({
      authority: await testExtractionStartAuthority({ ...matter, userId }),
      scopedDb: executeRowsScopedDb(
        actorOf(userId, createSafeId<"extractionRun">()).inputDb,
      ),
      entityIds: [ids.entityA1],
      extractionRunStore: extractionRuns,
    });
  };

  test("is seen after a member's start", async () => {
    queueJobs();
    await startAsMember();
    const runId = await workAll();
    expect((await runs()).get(runId)).toMatchObject({
      requestedBy: ids.userA2,
      status: "completed",
    });
    expect(await valuesOf(propertyId)).toEqual(["text"]);
  });

  test("is seen after a start that waited", async () => {
    const waitingId = await keepStart([ids.entityA1]);
    queueJobs();
    await startWaiting();
    expect(await workAll()).toBe(waitingId);
    expect((await runs()).get(waitingId)?.status).toBe("completed");
    expect(await valuesOf(propertyId)).toEqual(["text"]);
  });

  test("is seen at the second try of a cell", async () => {
    const firstId = createSafeId<"extractionRun">();
    const key = { ...matter, id: firstId };
    await extractionRuns.create({
      ...key,
      requestedBy: ids.userA2,
      scope: "entities",
    });
    await extractionRuns.fail({ ...key, errorCode: "WorkerGone" });
    await testDb.insert(fields).values({
      id: createSafeId<"field">(),
      workspaceId: ids.wsA1,
      propertyId,
      entityVersionId: ids.entityVersionA1,
      content: { version: 1, type: "pending" },
      ownerRunId: firstId,
      ownerBatchId: "batch",
      deadlineAt: new Date("2020-01-01T00:00:00.000Z"),
      attempt: 0,
    });
    queueJobs();
    await reconcileOrphanedWorkflows(
      {},
      { database: executeRowsDatabase(testDb), extractionRuns },
    );
    const secondId = await workAll();
    expect(secondId).not.toBe(firstId);
    expect((await runs()).get(secondId)).toMatchObject({
      requestedBy: ids.userA2,
      status: "completed",
    });
    expect(await valuesOf(propertyId)).toEqual(["text"]);
  });

  test("is seen when a playbook starts for a document just classified", async () => {
    const typeId = createSafeId<"documentType">();
    const playbookId = createSafeId<"playbookDefinition">();
    const positions: PlaybookPositions = {
      version: 3,
      items: [
        {
          mode: "extract",
          sourceId: Bun.randomUUIDv7(),
          issue: "Penalty",
          ask: {
            question: "Which penalty?",
            content: { version: 1, type: "text" },
          },
          enabled: true,
        },
      ],
    };
    const scope = { documentTypeKey: "nda", trigger: "onClassified" } as const;
    await testDb.insert(documentTypes).values({
      id: typeId,
      organizationId: ids.orgA,
      key: "nda",
      label: "NDA",
    });
    await testDb
      .update(properties)
      .set({
        name: "Document Type",
        role: "document-type-classifier",
        content: {
          version: 1,
          type: "single-select",
          options: [{ value: "NDA", color: "blue" }],
          fallback: null,
        },
      })
      .where(eq(properties.id, propertyId));
    await testDb.insert(playbookDefinitions).values({
      id: playbookId,
      organizationId: ids.orgA,
      name: "NDA review",
      positions,
      scope,
    });
    await testDb.insert(playbookDefinitionVersions).values({
      id: createSafeId<"playbookDefinitionVersion">(),
      organizationId: ids.orgA,
      playbookDefinitionId: playbookId,
      version: 1,
      source: PLAYBOOK_VERSION_SOURCE.APPROVAL,
      name: "NDA review",
      positions,
      scope,
      createdBy: ids.userA1,
    });
    const ofPlaybook = eq(properties.playbookDefinitionId, playbookId);
    const fileColumn = eq(properties.id, ids.filePropertyA1);
    // Routing reads the documents through the matter's own file column.
    await testDb.update(properties).set({ system: true }).where(fileColumn);
    try {
      queueJobs();
      await startAsMember();
      const routed = Promise.withResolvers<undefined>();
      const first = [...queued.values()];
      queued = new Map();
      workflowQueueJobs.takeWith(async (batch) => {
        enqueue(batch);
        routed.resolve(undefined);
        await Promise.resolve();
      });
      for (const job of first) {
        await work(job);
      }
      await routed.promise;
      const routedId = await workAll();
      expect((await runs()).get(routedId)).toMatchObject({
        requestedBy: ids.userA2,
        status: "completed",
      });
      const [column] = await testDb
        .select({ id: properties.id })
        .from(properties)
        .where(ofPlaybook);
      expect(
        await valuesOf(column?.id ?? panic("The playbook made no column")),
      ).toEqual(["text"]);
    } finally {
      await testDb.update(properties).set({ system: false }).where(fileColumn);
      await testDb.delete(properties).where(ofPlaybook);
      await testDb
        .delete(playbookDefinitions)
        .where(eq(playbookDefinitions.id, playbookId));
      await testDb.delete(documentTypes).where(eq(documentTypes.id, typeId));
    }
  });

  test("is seen by its worker after the person lost the matter", async () => {
    queueJobs();
    await startAsMember();
    const [job] = queued.values();
    const runId = brandPersistedExtractionRunId(
      (job ?? panic("Nothing was queued")).data.requestId,
    );
    await testDb
      .delete(workspaceMembers)
      .where(
        sql`${workspaceMembers.workspaceId} = ${ids.wsA1} AND ${workspaceMembers.userId} = ${ids.userA2}`,
      );
    const actor = actorOf(ids.userA2, runId);
    expect(
      await actor.writeDb(async (tx) => await joinActiveRun(tx, runId)),
    ).toMatchObject({ status: "ok", value: true });
    // The handle that follows the person does not see it: a fault, no end.
    expect(
      await actor.inputDb(async (tx) => await joinActiveRun(tx, runId)),
    ).toMatchObject({
      status: "error",
      error: { _tag: "ExtractionRunUnseenError" },
    });
  });

  test("leaves a trace and a stale column when it ended while it holds the matter", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => undefined);
    queueJobs();
    const { inputDb } = actorOf(ids.userA1, createSafeId<"extractionRun">());
    await startWorkflow({
      authority: await testExtractionStartAuthority({
        ...matter,
        userId: ids.userA1,
      }),
      scopedDb: executeRowsScopedDb(inputDb),
      extractionRunStore: extractionRuns,
    });
    const [job] = queued.values();
    const runId = brandPersistedExtractionRunId(
      (job ?? panic("Nothing was queued")).data.requestId,
    );
    await extractionRuns.fail({ ...matter, id: runId, errorCode: "TestOver" });
    await workAll();

    expect(asked).toEqual([]);
    expect(await valuesOf(propertyId)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "workflow.run_over",
      expect.objectContaining({ runId }),
    );
    expect(await holderOfMatter(), "the matter is free again").toBeNull();
    const [column] = await testDb
      .select({ status: properties.status })
      .from(properties)
      .where(eq(properties.id, propertyId));
    expect(column?.status).toBe("stale");
    expect((await runs()).get(runId)?.status).toBe("failed");
  });

  test("is a fault of the job when it cannot be seen", async () => {
    queueJobs();
    await startAsMember();
    await testDb
      .delete(extractionRunsTable)
      .where(eq(extractionRunsTable.workspaceId, ids.wsA1));
    const outcome = await Result.tryPromise({
      try: workAll,
      catch: (cause) => cause,
    });
    expect(outcome).toMatchObject({
      status: "error",
      error: { _tag: "ExtractionRunUnseenError" },
    });
    expect(asked).toEqual([]);
  });
});

test("the last job of a run ends it, also when an earlier try only recorded the document", async () => {
  await withDocuments(1, async (documents) => {
    const runId = await keepStart(documents);
    queueJobs();
    await startWaiting();
    const [first, last] = queued.values();
    await work(first ?? panic("No job was queued"));
    const lastJob = last ?? panic("The second document has no job");
    await rootRunStateStore
      .getRootWorkflowRunStateStore()
      .recordEntityCompletion({
        entityId: brandPersistedEntityId(lastJob.data.entityId),
        readVersionId: null,
        requestId: runId,
        runLockTtlSec: 60,
        workspaceId: matter.workspaceId,
      });

    await work(lastJob);

    expect(asked, "the recorded document is not read again").toHaveLength(1);
    expect(await runsOfMatter()).toEqual([
      expect.objectContaining({ id: runId, status: "completed" }),
    ]);
  });
});

test("a document is read once in a run, however often its job is queued", async () => {
  await withDocuments(1, async (documents) => {
    const runId = await keepStart(documents);
    queueJobs();
    await startWaiting();
    const [first, second] = queued.values();
    await work(first ?? panic("No job was queued"));

    // The queue forgets a finished job, so it takes the same one again.
    await work(first ?? panic("No job was queued"));

    expect(asked).toHaveLength(1);
    await expectOneRunOf(documents, runId, [
      second ?? panic("The second document has no job"),
    ]);
  });
});
