/**
 * A start kept behind a run becomes a run of its own: through the end of the
 * first run, and again after the process that was queueing its jobs died.
 *
 * Everything between the end of a run and the next run's jobs is production
 * code over a real (PGlite) database. Stand-ins sit at the outer edges only:
 * the job queue, the run state's Redis, the organization's stored provider
 * keys, and the model.
 */

import { panic, Result } from "better-result";
import { Queue } from "bullmq";
import {
  afterAll,
  afterEach,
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
  entities,
  entityVersions,
  extractionRuns as extractionRunsTable,
  fields,
  properties,
  propertyDependencies,
  waitingExtractionStarts,
  workspaceMembers,
} from "@/api/db/schema";
import * as aiConfigLoader from "@/api/lib/ai-config-loader";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DEFAULT_MANAGED_AI_RESIDENCY } from "@/api/lib/chat/ai-data-policy";
import { createExtractionRunStore } from "@/api/lib/extraction-runs/store";
import type { ExtractionRunDb } from "@/api/lib/extraction-runs/store";
import type { WaitingStart } from "@/api/lib/extraction-runs/waiting-starts";
import { LIMITS } from "@/api/lib/limits";
import * as rootScopedDb from "@/api/lib/root-scoped-db";
import { brandPersistedExtractionRunId } from "@/api/lib/safe-id-boundaries";
import {
  processWorkflowEntityRun,
  startWorkflow,
} from "@/api/lib/workflow-queue";
import * as batchGenerator from "@/api/lib/workflow/generate-batch-provider";
import * as rootRunStateStore from "@/api/lib/workflow/root-run-state-store";
import { createWorkflowRunStateStore } from "@/api/lib/workflow/run-state-store";
import { runWaitingStarts } from "@/api/lib/workflow/run-waiting-starts";
import {
  extractionOrgSettings,
  testExtractionStartAuthority,
} from "@/api/tests/helpers/extraction-start-authority";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import { createWorkflowRunRedis } from "@/api/tests/helpers/workflow-run-redis";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

// timeout: one test takes a matter larger than one queue batch to its end.
setDefaultTimeout(180_000);

const { testDb, ids } = await getRlsFixture();
const database = applicationRoleDatabase(testDb);
const extractionRuns = createExtractionRunStore(
  asTestRaw<ExtractionRunDb>(testDb),
);
const matter = { organizationId: ids.orgA, workspaceId: ids.wsA1 };
const propertyId = createSafeId<"property">();
const createRootRunActor = rootScopedDb.createRootRunActor;

type WorkflowQueue = NonNullable<Parameters<typeof startWorkflow>[0]["queue"]>;
type QueuedJob = Parameters<WorkflowQueue["addBulk"]>[0][number];

/** Documents the model was asked about, in order. */
let asked: string[] = [];
let duringModelCall: () => Promise<void> = async () => undefined;

/** Jobs by id, as the queue keeps them: a second job under an id is ignored. */
let queued = new Map<string, QueuedJob>();
const enqueue = (jobs: readonly QueuedJob[]) => {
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
const work = async ({ data }: QueuedJob) => {
  const actor = actorOf(
    data.userId,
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
    (identity, brand) => createRootRunActor(identity, brand, database),
  );
  spyOn(batchGenerator, "getBatchGenerator").mockReturnValue(
    async ({ batch, entityVersionId }) => {
      asked.push(entityVersionId);
      await duringModelCall();
      return Result.ok({
        aiResults: batch.properties.map((property) => ({
          fieldId: createSafeId<"field">(),
          propertyId: property.id,
          content: { version: 1, type: "text", value: "Czech law" },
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
  await releaseRlsFixture();
});

describe("a start kept behind a run", () => {
  test("is queued by the end of that run, for the person who asked", async () => {
    const batches: QueuedJob[][] = [];
    const secondBatch = Promise.withResolvers<undefined>();
    spyOn(Queue.prototype, "addBulk").mockImplementation(async (jobs) => {
      batches.push(asTestRaw<QueuedJob[]>(jobs));
      if (batches.length === 2) {
        secondBatch.resolve(undefined);
      }
      return await Promise.resolve([]);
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

  test("whose process died between two batches of jobs gets the missing jobs only", async () => {
    // One batch and a little more, beside the document the matter has.
    const added = Array.from(
      { length: LIMITS.workflowEntityBatchSize + 20 },
      () => ({
        entityId: createSafeId<"entity">(),
        versionId: createSafeId<"entityVersion">(),
      }),
    );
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
      await extractionRuns.waitingStarts.keep({
        ...matter,
        userId: ids.userA1,
        serviceTier: "standard",
        entityIds: [ids.entityA1, ...addedIds],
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
      const startWaiting = async (addBulk: WorkflowQueue["addBulk"]) =>
        await runWaitingStarts({
          ...matter,
          waitingStarts: extractionRuns.waitingStarts,
          announce: () => undefined,
          aiSettingsOf: async () =>
            await Promise.resolve(extractionOrgSettings),
          requesterOf: ({ id, userId }: WaitingStart) => actorOf(userId, id),
          start: async ({ entityIds }, requester, authority) => {
            const { status } = await startWorkflow({
              authority,
              scopedDb: requester.inputDb,
              entityIds: entityIds ?? panic("The start names its documents"),
              extractionRunStore: extractionRuns,
              runId: requester.runId,
              whenBusy: "refuse",
              queue: asTestRaw<WorkflowQueue>({ addBulk }),
            });
            return status;
          },
        });

      // The process dies while it hands over the second batch.
      const died = Promise.withResolvers<undefined>();
      const { promise: never } = Promise.withResolvers<never>();
      const first = startWaiting(async (jobs) => {
        if (queued.size > 0) {
          died.resolve(undefined);
          return await never;
        }
        enqueue(jobs);
        return [];
      });
      await Promise.race([
        died.promise,
        first.then(() => panic("The first try ended without dying")),
      ]);
      expect(queued.size).toBe(LIMITS.workflowEntityBatchSize);
      const finished = [...queued.values()].slice(0, 3);
      for (const job of finished) {
        await work(job);
      }
      expect(await runsOfMatter()).toEqual([
        expect.objectContaining({
          completed: 3,
          jobsQueuedAt: null,
          status: "running",
        }),
      ]);

      await testDb
        .update(waitingExtractionStarts)
        .set({ nextAttemptAt: sql`now()` })
        .where(eq(waitingExtractionStarts.workspaceId, ids.wsA1));
      const requeued: string[] = [];
      await startWaiting(async (jobs) => {
        for (const { data } of jobs) {
          requeued.push(data.entityId);
        }
        enqueue(jobs);
        return await Promise.resolve([]);
      });

      const total = added.length + 1;
      expect(requeued).not.toContainAnyValues(
        finished.map(({ data }) => data.entityId),
      );
      expect(queued.size).toBe(total);
      const [continued, ...others] = await runsOfMatter();
      expect(others).toEqual([]);
      expect(continued).toMatchObject({
        completed: 3,
        status: "running",
        total,
      });
      expect(continued?.jobsQueuedAt).not.toBeNull();
      expect(await testDb.$count(waitingExtractionStarts)).toBe(0);

      for (const job of [...queued.values()].slice(3)) {
        await work(job);
      }
      expect(asked).toHaveLength(total);
      expect(new Set(asked).size, "every document is read once").toBe(total);
      expect(await runsOfMatter()).toEqual([
        expect.objectContaining({ completed: total, status: "completed" }),
      ]);
    } finally {
      await testDb.delete(entities).where(inArray(entities.id, addedIds));
    }
  });
});
