/**
 * A workflow run reads its fields under its requester's current access, so a
 * requester who lost the matter or left the organization gets no model call,
 * no cell values and no successor run. Driven against a real (PGlite)
 * database; the run-state store, the model and the successor starter are
 * fakes, and the model and the starter panic unless a test opts in.
 *
 * The `workflow` and `workflow-flex` workers hand every job to the same
 * `processWorkflowEntityRun`; each case runs once per queue class.
 */

import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  type Mock,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { member } from "@/api/db/auth-schema";
import {
  extractionRuns as extractionRunsTable,
  fields,
  properties,
  waitingExtractionStarts,
  workspaceMembers,
} from "@/api/db/schema";
import * as aiConfigLoader from "@/api/lib/ai-config-loader";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { createSafeId } from "@/api/lib/branded-types";
import { DEFAULT_MANAGED_AI_RESIDENCY } from "@/api/lib/chat/ai-data-policy";
import { createExtractionRunStore } from "@/api/lib/extraction-runs/store";
import type { ExtractionRunDb } from "@/api/lib/extraction-runs/store";
import type { WaitingStart } from "@/api/lib/extraction-runs/waiting-starts";
import { createRootRunActor } from "@/api/lib/root-scoped-db";
import { brandPersistedExtractionRunId } from "@/api/lib/safe-id-boundaries";
import {
  processWorkflowEntityRun,
  startWorkflow,
} from "@/api/lib/workflow-queue";
import * as batchGenerator from "@/api/lib/workflow/generate-batch-provider";
import type { ExecutionLevel } from "@/api/lib/workflow/get-execution-plan";
import { WORKFLOW_QUEUE_CLASSES } from "@/api/lib/workflow/queue-topology";
import * as rootRunStateStore from "@/api/lib/workflow/root-run-state-store";
import * as waitingStarts from "@/api/lib/workflow/run-waiting-starts";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

setDefaultTimeout(120_000);

const { testDb, ids } = await getRlsFixture();
const database = applicationRoleDatabase(testDb);
const extractionRuns = createExtractionRunStore(
  asTestRaw<ExtractionRunDb>(testDb),
);

const originalOrganizationMember = (
  await testDb
    .select()
    .from(member)
    .where(eq(member.id, ids.memberA1org))
    .limit(1)
).at(0);
const originalMatterMember = await testDb.query.workspaceMembers.findFirst({
  where: { id: { eq: ids.memberA1wsA1 } },
});
if (!originalOrganizationMember || !originalMatterMember) {
  panic("Workflow run fixture is incomplete");
}

/** Who asks for a second extraction while the first one runs. */
const secondMatterMember = { workspaceId: ids.wsA1, userId: ids.userA2 };
const extractedPropertyId = createSafeId<"property">();
const extractedTool = {
  version: 1,
  type: "ai-model",
  prompt: "Governing law",
} as const;
await testDb.insert(properties).values({
  id: extractedPropertyId,
  workspaceId: ids.wsA1,
  name: "Governing law",
  content: { version: 1, type: "text" },
  tool: extractedTool,
  status: "stale",
});

const executionPlan: ExecutionLevel[] = [
  [
    {
      id: "batch-1",
      inputs: [],
      properties: [
        {
          id: extractedPropertyId,
          status: "stale",
          answerShape: "value",
          content: { version: 1, type: "text" },
          tool: extractedTool,
          dependencies: [],
        },
      ],
    },
  ],
];

const EXTRACTED_VALUE = "Laws of England and Wales";

let settingsSpy: Mock<typeof aiConfigLoader.loadOrgAISettings>;
type BatchGenerator = ReturnType<typeof batchGenerator.getBatchGenerator>;

const generateSpy = mock<BatchGenerator>();
let generatorSpy: Mock<typeof batchGenerator.getBatchGenerator>;
const runActualWaitingStarts = waitingStarts.runWaitingStarts;
let waitingSpy: Mock<typeof waitingStarts.runWaitingStarts>;
let runStateSpy: Mock<typeof rootRunStateStore.getRootWorkflowRunStateStore>;
const clearedWorkspaceIds: string[] = [];
/** What was started once the run in hand had ended. */
let successors: WaitingStart[] = [];
let waitingRuns: Promise<void>[] = [];
const successorsStarted = async () => {
  await Promise.all(waitingRuns);
  return successors;
};
const createdRunIds: string[] = [];

beforeEach(() => {
  settingsSpy = spyOn(aiConfigLoader, "loadOrgAISettings");
  generatorSpy = spyOn(batchGenerator, "getBatchGenerator");
  waitingSpy = spyOn(waitingStarts, "runWaitingStarts");
  runStateSpy = spyOn(rootRunStateStore, "getRootWorkflowRunStateStore");

  settingsSpy.mockReset();
  generateSpy.mockReset();
  generatorSpy.mockReset();
  waitingSpy.mockReset();
  runStateSpy.mockReset();
  clearedWorkspaceIds.length = 0;
  successors = [];
  waitingRuns = [];
  settingsSpy.mockImplementation(async () =>
    Result.ok({
      orgAIConfig: null,
      promptCachingEnabled: false,
      managedAIResidency: DEFAULT_MANAGED_AI_RESIDENCY,
    }),
  );
  // Reaching the model is a failure unless a test opts in, so a stop that
  // happens later than it should cannot pass unnoticed.
  generateSpy.mockImplementation(() =>
    panic("the model must not be called for this run"),
  );
  generatorSpy.mockImplementation(() => generateSpy);
  waitingSpy.mockImplementation(async (args) => {
    const run = runActualWaitingStarts({
      ...args,
      aiSettingsOf: async () =>
        await Promise.resolve({
          orgAIConfig: {
            providers: [{ provider: "openai", apiKey: "test-openai-org-key" }],
            overrideModels: {
              pdf: { provider: "openai", modelId: "gpt-5.4" },
            },
            decision: null,
          },
          orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
          promptCachingEnabled: null,
          managedAIResidency: null,
          desktopAIActions: null,
        }),
      requesterOf: ({ id, organizationId, userId, workspaceId }) =>
        createRootRunActor(
          { organizationId, workspaceId, userId, runId: id },
          brandPersistedExtractionRunId,
          database,
        ),
      start: async (successor) => {
        successors.push(successor);
        return await Promise.resolve("started");
      },
    });
    waitingRuns.push(run);
    await run;
  });
});

afterEach(async () => {
  mock.restore();
  await testDb.delete(fields).where(eq(fields.propertyId, extractedPropertyId));
  await testDb
    .delete(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, secondMatterMember.workspaceId),
        eq(workspaceMembers.userId, secondMatterMember.userId),
      ),
    );
  for (const runId of createdRunIds.splice(0)) {
    // db-await-in-loop: test cleanup of at most one run per test.
    await testDb
      .delete(extractionRunsTable)
      .where(eq(extractionRunsTable.id, brandPersistedExtractionRunId(runId)));
  }
  await testDb
    .insert(member)
    .values(originalOrganizationMember)
    .onConflictDoNothing();
  await testDb
    .insert(workspaceMembers)
    .values(originalMatterMember)
    .onConflictDoNothing();
});

afterAll(async () => {
  settingsSpy.mockRestore();
  generatorSpy.mockRestore();
  waitingSpy.mockRestore();
  runStateSpy.mockRestore();
  await testDb.delete(properties).where(eq(properties.id, extractedPropertyId));
  await releaseRlsFixture();
});

const answerEveryProperty = (
  batch: Parameters<BatchGenerator>[0]["batch"],
): Awaited<ReturnType<BatchGenerator>> =>
  Result.ok({
    aiResults: batch.properties.map((property) => ({
      fieldId: createSafeId<"field">(),
      propertyId: property.id,
      content: { version: 1, type: "text", value: EXTRACTED_VALUE },
    })),
    aiJustifications: [],
    skippedPropertyIds: [],
    unsupportedPropertyIds: [],
    withheld: [],
    settlements: new Map(
      batch.properties.map((property) => [property.id, "answered" as const]),
    ),
  });

/** A queued run of one entity whose completion finalizes the run. */
const queueRun = async (
  serviceTier: "standard" | "flex",
  plan: ExecutionLevel[] = executionPlan,
  now?: () => string,
) => {
  const runId = createSafeId<"extractionRun">();
  createdRunIds.push(runId);
  const runKey = { id: runId, organizationId: ids.orgA, workspaceId: ids.wsA1 };
  await extractionRuns.create({
    ...runKey,
    requestedBy: ids.userA1,
    scope: "entities",
  });
  await extractionRuns.start({ ...runKey, total: 1 });
  runStateSpy.mockImplementation(() =>
    asTestRaw<
      ReturnType<typeof rootRunStateStore.getRootWorkflowRunStateStore>
    >({
      isCurrentRequest: async ({ requestId }: { requestId: string }) =>
        await Promise.resolve(requestId === runId),
      recordEntityCompletion: async () =>
        await Promise.resolve({ matched: true, completed: 1, total: 1 }),
      readFinalizationState: async () =>
        await Promise.resolve(
          Result.ok({
            status: "available",
            manifest: {
              version: 1,
              requestId: runId,
              freshnessScope: "cells",
              propertyIds: [extractedPropertyId],
              serviceTier,
            },
          }),
        ),
      clear: async (workspaceId: string) => {
        clearedWorkspaceIds.push(workspaceId);
        await Promise.resolve();
      },
    }),
  );
  const actor = createRootRunActor(
    {
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
      runId,
    },
    brandPersistedExtractionRunId,
    database,
  );
  const run = async () =>
    await processWorkflowEntityRun({
      actor,
      admission: testModelAdmission(actor.organizationId),
      data: {
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        userId: ids.userA1,
        entityId: ids.entityA1,
        executionPlan: plan,
        requestId: runId,
        serviceTier,
      },
      signal: new AbortController().signal,
      extractionRuns,
      ...(now === undefined ? {} : { now }),
    });
  return { actor, run, runId };
};

const readRun = async (runId: string) => {
  const [run] = await testDb
    .select()
    .from(extractionRunsTable)
    .where(eq(extractionRunsTable.id, brandPersistedExtractionRunId(runId)))
    .limit(1);
  return run;
};

const readCells = async () =>
  await testDb
    .select({ content: fields.content, aiSettlement: fields.aiSettlement })
    .from(fields)
    .where(
      and(
        eq(fields.propertyId, extractedPropertyId),
        eq(fields.entityVersionId, ids.entityVersionA1),
      ),
    );

const expectStoppedBeforeReading = async (serviceTier: "standard" | "flex") => {
  const { run, runId } = await queueRun(serviceTier);
  await run();
  expect(await readRun(runId)).toMatchObject({
    status: "failed",
    errorCode: "ExtractionRunInputsUnavailable",
  });
  expect((await readRun(runId))?.finishedAt).not.toBeNull();
  expect(await readCells()).toEqual([]);
  expect(generateSpy).not.toHaveBeenCalled();
  expect(await successorsStarted(), "nobody else asked for a run").toEqual([]);
  expect(clearedWorkspaceIds).toEqual([ids.wsA1]);
};

describe.each(WORKFLOW_QUEUE_CLASSES)("%s queue class", (queueClass) => {
  const serviceTier = queueClass;

  test("a run resolves its inputs while its requester keeps access", async () => {
    const { actor, run, runId } = await queueRun(serviceTier);
    generateSpy.mockImplementation(async ({ batch }) => {
      await Promise.resolve();
      return answerEveryProperty(batch);
    });

    await run();

    expect(generateSpy).toHaveBeenCalledTimes(1);
    const [generateOptions] = generateSpy.mock.calls.at(0) ?? [];
    expect(generateOptions?.scopedDb).toBe(actor.inputDb);
    expect(generateOptions?.entityVersionId).toBe(ids.entityVersionA1);
    expect(await readCells()).toEqual([
      {
        content: { version: 1, type: "text", value: EXTRACTED_VALUE },
        aiSettlement: {
          type: "value",
          runId,
          settledAt: expect.any(String),
        },
      },
    ]);
    expect(await readRun(runId)).toMatchObject({ status: "completed" });
    expect(waitingSpy).toHaveBeenCalledTimes(1);
    expect(waitingSpy.mock.calls.at(0)?.at(0)).toMatchObject({
      workspaceId: ids.wsA1,
    });
  });

  test("terminal empty outcomes persist and a rerun replaces the settlement", async () => {
    for (const outcome of ["notStated", "refused"] as const) {
      const first = await queueRun(serviceTier);
      generateSpy.mockImplementation(async ({ batch }) =>
        Result.ok({
          aiResults: [],
          aiJustifications: [],
          skippedPropertyIds: [],
          unsupportedPropertyIds: [],
          withheld: [],
          settlements: new Map(
            batch.properties.map((property) => [property.id, outcome]),
          ),
        }),
      );
      await first.run();
      const expectedSettlement =
        outcome === "refused"
          ? {
              type: "refused" as const,
              reason: "modelRefusal" as const,
              runId: first.runId,
              settledAt: expect.any(String),
            }
          : {
              type: "notStated" as const,
              runId: first.runId,
              settledAt: expect.any(String),
            };
      expect(await readCells()).toEqual([
        {
          content: { version: 1, type: "unsupported" },
          aiSettlement: expectedSettlement,
        },
      ]);

      const rerun = await queueRun(serviceTier);
      generateSpy.mockImplementation(async ({ batch }) =>
        Result.ok({
          aiResults: batch.properties.map((property) => ({
            fieldId: createSafeId<"field">(),
            propertyId: property.id,
            content: { version: 1, type: "text", value: EXTRACTED_VALUE },
          })),
          aiJustifications: [],
          skippedPropertyIds: [],
          unsupportedPropertyIds: [],
          withheld: [],
          settlements: new Map(
            batch.properties.map((property) => [property.id, "answered"]),
          ),
        }),
      );
      await rerun.run();
      expect(await readCells()).toEqual([
        {
          content: { version: 1, type: "text", value: EXTRACTED_VALUE },
          aiSettlement: {
            type: "value",
            runId: rerun.runId,
            settledAt: expect.any(String),
          },
        },
      ]);
      await testDb
        .delete(fields)
        .where(eq(fields.propertyId, extractedPropertyId));
    }
  });

  test("an input-skipped property does not violate the settlement invariant", async () => {
    const { run, runId } = await queueRun(serviceTier);
    generateSpy.mockImplementation(async ({ batch }) =>
      Result.ok({
        aiResults: [],
        aiJustifications: [],
        skippedPropertyIds: batch.properties.map((property) => property.id),
        unsupportedPropertyIds: [],
        withheld: [],
        settlements: new Map(),
      }),
    );

    await run();

    expect(await readRun(runId)).toMatchObject({ status: "completed" });
    expect(await readCells()).toEqual([]);
  });

  test("each terminal outcome captures the time it settles", async () => {
    const secondPropertyId = createSafeId<"property">();
    const times = ["2026-10-28T12:00:01Z", "2026-10-28T12:00:02Z"];
    await testDb.insert(properties).values({
      id: secondPropertyId,
      workspaceId: ids.wsA1,
      name: "Contract type",
      content: { version: 1, type: "text" },
      tool: extractedTool,
      status: "stale",
    });
    const level = executionPlan.at(0)?.at(0) ?? panic("batch fixture exists");
    const plan = [
      [
        {
          ...level,
          properties: [
            ...level.properties,
            {
              ...(level.properties.at(0) ?? panic("property fixture exists")),
              id: secondPropertyId,
            },
          ],
        },
      ],
    ];
    const { run } = await queueRun(
      serviceTier,
      plan,
      () => times.shift() ?? panic("settlement clock exhausted"),
    );
    generateSpy.mockImplementation(async ({ batch }) =>
      Result.ok({
        aiResults: [],
        aiJustifications: [],
        skippedPropertyIds: [],
        unsupportedPropertyIds: [],
        withheld: [],
        settlements: new Map([
          [batch.properties[0]?.id ?? panic("first property"), "notStated"],
          [batch.properties[1]?.id ?? panic("second property"), "refused"],
        ]),
      }),
    );

    try {
      await run();
      const settlements = await testDb
        .select({
          propertyId: fields.propertyId,
          aiSettlement: fields.aiSettlement,
        })
        .from(fields)
        .where(
          and(
            eq(fields.entityVersionId, ids.entityVersionA1),
            inArray(fields.propertyId, [extractedPropertyId, secondPropertyId]),
          ),
        );
      expect(
        new Map(
          settlements.map((row) => [
            row.propertyId,
            row.aiSettlement?.settledAt,
          ]),
        ),
      ).toEqual(
        new Map([
          [extractedPropertyId, "2026-10-28T12:00:01Z"],
          [secondPropertyId, "2026-10-28T12:00:02Z"],
        ]),
      );
    } finally {
      await testDb
        .delete(fields)
        .where(eq(fields.propertyId, secondPropertyId));
      await testDb
        .delete(properties)
        .where(eq(properties.id, secondPropertyId));
    }
  });

  test("a superseded run marks its owned pending field failed", async () => {
    const { run, runId } = await queueRun(serviceTier);
    await testDb.insert(fields).values({
      id: createSafeId<"field">(),
      workspaceId: ids.wsA1,
      entityVersionId: ids.entityVersionA1,
      propertyId: extractedPropertyId,
      content: { type: "pending", version: 1 },
      ownerRunId: runId,
      ownerBatchId: "batch-1",
      deadlineAt: new Date("2026-10-28T12:30:00Z"),
      attempt: 0,
    });
    let checks = 0;
    const runStateStore = rootRunStateStore.getRootWorkflowRunStateStore();
    runStateSpy.mockImplementation(() => ({
      ...runStateStore,
      isCurrentRequest: async () => await Promise.resolve(checks++ === 0),
    }));

    await run();

    expect(await readCells()).toEqual([
      {
        content: { type: "error", version: 1 },
        aiSettlement: {
          type: "failed",
          runId,
          settledAt: expect.any(String),
        },
      },
    ]);
    expect(generateSpy).not.toHaveBeenCalled();
  });

  test("completing a cell-scoped run leaves the rest of its column to the person", async () => {
    const { run, runId } = await queueRun(serviceTier);
    generateSpy.mockImplementation(async ({ batch }) =>
      answerEveryProperty(batch),
    );

    await run();

    expect(await readRun(runId)).toMatchObject({ status: "completed" });
    expect(waitingSpy).toHaveBeenCalledTimes(1);
    expect(
      await testDb
        .select({ status: properties.status })
        .from(properties)
        .where(eq(properties.id, extractedPropertyId)),
      "one document's answer leaves the column stale for the others",
    ).toEqual([{ status: "stale" }]);
    expect(
      await successorsStarted(),
      "nobody asked for the documents outside the run",
    ).toEqual([]);
  });

  test("a start refused during a run is started as asked once the run has ended", async () => {
    const { actor, run, runId } = await queueRun(serviceTier);
    await testDb.insert(workspaceMembers).values(secondMatterMember);
    // The other tier than the finished run's, so inheriting it would show.
    const askedTier = serviceTier === "flex" ? "standard" : "flex";
    generateSpy.mockImplementation(async ({ batch }) => {
      expect(
        await startWorkflow({
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          userId: ids.userA2,
          scopedDb: actor.inputDb,
          extractionRunStore: extractionRuns,
          runStateStore: asTestRaw<
            NonNullable<Parameters<typeof startWorkflow>[0]["runStateStore"]>
          >({ tryClaim: async () => await Promise.resolve(false) }),
          entityIds: [ids.entityA1],
          serviceTier: askedTier,
        }),
      ).toEqual({ status: "already-running" });
      expect(successors).toEqual([]);
      return answerEveryProperty(batch);
    });

    await run();

    expect(generateSpy).toHaveBeenCalledTimes(1);
    expect(await readRun(runId)).toMatchObject({ status: "completed" });
    expect(clearedWorkspaceIds).toEqual([ids.wsA1]);
    expect(await successorsStarted()).toEqual([
      {
        id: expect.any(String),
        leaseId: expect.any(String),
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        userId: ids.userA2,
        serviceTier: askedTier,
        propertyIds: null,
        entityIds: [ids.entityA1],
      },
    ]);
    expect(
      await testDb.$count(waitingExtractionStarts),
      "accepted, so no longer waiting",
    ).toBe(0);
  });

  test("a run stops when its requester no longer has access to the matter", async () => {
    await testDb
      .delete(workspaceMembers)
      .where(eq(workspaceMembers.id, ids.memberA1wsA1));
    await expectStoppedBeforeReading(serviceTier);
  });

  test("a run stops when its requester has left the organization", async () => {
    await testDb.delete(member).where(eq(member.id, ids.memberA1org));
    await expectStoppedBeforeReading(serviceTier);
  });

  test("a later level stops when access is removed during an earlier one", async () => {
    const level = executionPlan.at(0) ?? panic("execution plan has a level");
    const { run, runId } = await queueRun(serviceTier, [level, level]);
    generateSpy.mockImplementation(async ({ batch }) => {
      await testDb
        .delete(workspaceMembers)
        .where(eq(workspaceMembers.id, ids.memberA1wsA1));
      return answerEveryProperty(batch);
    });

    await run();

    expect(generateSpy).toHaveBeenCalledTimes(1);
    expect(await readRun(runId)).toMatchObject({
      status: "failed",
      errorCode: "ExtractionRunInputsUnavailable",
    });
    expect(await successorsStarted(), "nobody else asked for a run").toEqual(
      [],
    );
  });
});
