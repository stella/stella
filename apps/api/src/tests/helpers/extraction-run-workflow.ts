import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  cellMetadata,
  entities,
  entityVersions,
  extractionRuns,
  properties,
  propertyDependencies,
  workspaceMembers,
} from "@/api/db/schema";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import * as runStateStore from "@/api/lib/workflow/root-run-state-store";
import {
  initAgentAuthTestDb,
  releaseAgentAuthTestDb,
} from "@/api/tests/helpers/mock-agent-auth-db";
import type { rlsActors } from "@/api/tests/helpers/rls-actors";
import { withTemplateModel } from "@/api/tests/helpers/template-model";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { workflowQueueJobs } from "@/api/tests/helpers/workflow-queue-jobs";

type Actors = Awaited<ReturnType<typeof rlsActors>>;
type RunStateStore = ReturnType<
  typeof runStateStore.getRootWorkflowRunStateStore
>;

const queuedDocument = v.object({
  workspaceId: v.string(),
  userId: v.string(),
  entityId: v.string(),
  forcePropertyIds: v.array(v.string()),
});

/** Which matters have a run, held in memory in place of the shared store. */
const heldRunStates = () => {
  const running = new Set<string>();
  const release = async ({ workspaceId }: { workspaceId: string }) => {
    await Promise.resolve();
    return running.delete(workspaceId);
  };
  const nothing = async () => {
    await Promise.resolve();
  };
  const store = asTestRaw<RunStateStore>({
    tryClaim: async ({ workspaceId }: { workspaceId: string }) => {
      await Promise.resolve();
      const free = !running.has(workspaceId);
      running.add(workspaceId);
      return free;
    },
    isRunning: async (workspaceId: string) =>
      await Promise.resolve(running.has(workspaceId)),
    releaseClaim: release,
    endRun: release,
    setRequestId: nothing,
    extendPlanningLease: nothing,
    initializeCompletion: nothing,
  });
  return { running, store };
};

const chatOnly = {
  provider: "openai_compatible",
  modelId: "org-llama-70b",
} as const;

/** The organization's own server serves chat; no model of it reads PDFs. */
export const OWN_SERVER_ONLY: OrgAIConfig = {
  providers: [
    {
      provider: "openai_compatible",
      baseURL: "https://models.example.test/v1",
      models: [
        {
          id: chatOnly.modelId,
          toolCalling: "supported",
          replyStart: "answer",
          contextWindowTokens: 32_768,
        },
      ],
    },
  ],
  overrideModels: { chat: chatOnly, fast: chatOnly, reasoning: chatOnly },
  decision: null,
};

/**
 * The first matter with two documents and a column a model fills, and what a
 * started extraction leaves behind: its stored run and the queued documents.
 */
export const withExtraction = async (
  { people, ids, testDb }: Actors,
  use: (extraction: {
    column: SafeId<"property">;
    /** The second document, whose cell of the column is locked. */
    lockedDocument: SafeId<"entity">;
    read: () => Promise<unknown>;
    idle: unknown;
    started: unknown;
  }) => Promise<void>,
) => {
  // A start asks the stored assignment, not the matters the request names.
  await testDb
    .insert(workspaceMembers)
    .values({ workspaceId: ids.wsA1, userId: people.lawyer.userId })
    .onConflictDoNothing();
  const column = createSafeId<"property">();
  const besideId = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  await testDb.insert(properties).values({
    id: column,
    workspaceId: ids.wsA1,
    name: "Governing law",
    content: { version: 1, type: "text" },
    tool: { version: 1, type: "ai-model", prompt: "Governing law" },
    status: "stale",
  });
  await testDb.insert(propertyDependencies).values({
    workspaceId: ids.wsA1,
    propertyId: column,
    dependsOnPropertyId: ids.propertyA1,
  });
  await testDb.insert(entities).values({
    id: besideId,
    workspaceId: ids.wsA1,
    kind: "document",
    name: "Beside",
  });
  await testDb
    .insert(entityVersions)
    .values({ id: versionId, workspaceId: ids.wsA1, entityId: besideId });
  await testDb
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, besideId));
  await testDb.insert(cellMetadata).values({
    workspaceId: ids.wsA1,
    entityVersionId: versionId,
    propertyId: column,
    metadata: {
      version: 1,
      manualFlags: [],
      flagProvenance: {},
      locked: true,
    },
    createdBy: people.owner.userId,
    updatedBy: people.owner.userId,
  });

  const queued: unknown[] = [];
  const { running, store } = heldRunStates();
  const states = spyOn(
    runStateStore,
    "getRootWorkflowRunStateStore",
  ).mockReturnValue(store);
  workflowQueueJobs.install();
  workflowQueueJobs.takeWith(async (jobs) => {
    await Promise.resolve();
    queued.push(...jobs.map((job) => v.parse(queuedDocument, job.data)));
  });
  await initAgentAuthTestDb();
  try {
    await withTemplateModel({}, async () => {
      await use({
        column,
        lockedDocument: besideId,
        read: async () => ({
          runs: await testDb
            .select({
              workspaceId: extractionRuns.workspaceId,
              requestedBy: extractionRuns.requestedBy,
              scope: extractionRuns.scope,
              status: extractionRuns.status,
              total: extractionRuns.total,
            })
            .from(extractionRuns),
          queued: [...queued],
          running: new Set(running),
        }),
        idle: { runs: [], queued: [], running: new Set() },
        started: {
          runs: [
            {
              workspaceId: ids.wsA1,
              requestedBy: people.lawyer.userId,
              scope: "cells",
              status: "running",
              total: 1,
            },
          ],
          queued: [
            {
              workspaceId: ids.wsA1,
              userId: people.lawyer.userId,
              entityId: ids.entityA1,
              forcePropertyIds: [column],
            },
          ],
          running: new Set([ids.wsA1]),
        },
      });
    });
  } finally {
    await releaseAgentAuthTestDb();
    workflowQueueJobs.restore();
    states.mockRestore();
  }
};
