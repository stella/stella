/**
 * A start refused behind another run is kept and started later exactly once.
 * Two connections take it at the same time, a process dies after the start,
 * and the requester or the matter goes away while it waits.
 */

import { panic, Result } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { dbClock } from "@stll/test-kit/db";

import { member, organization, user } from "@/api/db/auth-schema";
import type { rootDb } from "@/api/db/root";
import {
  auditLogs,
  extractionRuns,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  waitingExtractionStarts,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { markRlsDatabase } from "@/api/db/scoped";
import type { OrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createExtractionRunStore } from "@/api/lib/extraction-runs/store";
import {
  MAX_WAITING_START_ATTEMPTS,
  MAX_WAITING_STARTS_PER_MATTER,
  WAITING_START_ABANDONED_ERROR_CODE,
} from "@/api/lib/extraction-runs/waiting-starts";
import type { WaitingStart } from "@/api/lib/extraction-runs/waiting-starts";
import { createRootRunActor } from "@/api/lib/root-scoped-db";
import { brandPersistedExtractionRunId } from "@/api/lib/safe-id-boundaries";
import type { WorkflowStartStatus } from "@/api/lib/workflow-queue";
import { EXTRACTION_START_REFUSAL } from "@/api/lib/workflow/extraction-start-authority";
import { runWaitingStarts } from "@/api/lib/workflow/run-waiting-starts";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestClientScope } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

// timeout: each test opens its own PostgreSQL connections.
setDefaultTimeout(60_000);

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" &&
  databaseUrl !== undefined;

type Client = ReturnType<GatedTestClientScope["openClient"]>;

const storeOf = ({ db }: Client) =>
  createExtractionRunStore(asTestRaw<typeof rootDb>(db));

type Scene = {
  client: Client;
  openClient: GatedTestClientScope["openClient"];
  organizationId: SafeId<"organization">;
  userIds: readonly [SafeId<"user">, SafeId<"user">];
  workspaceId: SafeId<"workspace">;
};

const withMatter = async (run: (scene: Scene) => Promise<void>) => {
  await withGatedTestClients(
    databaseUrl ?? panic("DATABASE_URL required"),
    async ({ openClient }) => {
      const client = openClient();
      const { db } = client;
      const organizationId = mintAuthProviderId<"organization">();
      const workspaceId = createSafeId<"workspace">();
      const userIds = [
        mintAuthProviderId<"user">(),
        mintAuthProviderId<"user">(),
      ] as const;
      await db.insert(organization).values({
        id: organizationId,
        name: "Waiting starts",
        slug: organizationId,
        createdAt: dbClock.now(),
      });
      await db.insert(organizationAccessStates).values({
        organizationId,
        state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
      });
      try {
        for (const userId of userIds) {
          await db.insert(user).values({
            id: userId,
            name: "Reviewer",
            email: `${userId}@example.test`,
          });
          await db.insert(member).values({
            id: Bun.randomUUIDv7(),
            organizationId,
            userId,
            role: "owner",
            createdAt: dbClock.now(),
          });
        }
        await db.insert(workspaces).values({
          id: workspaceId,
          organizationId,
          name: "Waiting starts matter",
          reference: workspaceId,
        });
        await db
          .insert(workspaceMembers)
          .values(userIds.map((userId) => ({ workspaceId, userId })));
        await run({ client, openClient, organizationId, userIds, workspaceId });
      } finally {
        await deleteOrganizationsForTest(db, [organizationId]);
        for (const userId of userIds) {
          await db.delete(user).where(eq(user.id, userId));
        }
      }
    },
  );
};

const auditOf = ({
  organizationId,
  userIds,
  workspaceId,
}: Pick<Scene, "organizationId" | "userIds" | "workspaceId">) =>
  createBackgroundAuditRecorder({
    organizationId,
    workspaceId,
    userId: userIds[0],
    execution: {
      performer: { type: "user", id: userIds[0] },
      trigger: {
        type: "user_dispatch",
        source: "action",
        userId: userIds[0],
      },
    },
  });

const asked = (scene: Scene) => ({
  organizationId: scene.organizationId,
  workspaceId: scene.workspaceId,
  userId: scene.userIds[0],
  recordAuditEvent: auditOf(scene),
  serviceTier: "standard" as const,
  entityIds: [createSafeId<"entity">(), createSafeId<"entity">()],
  propertyIds: [createSafeId<"property">()],
});

const waitingOf = async ({ client, workspaceId }: Scene) =>
  await client.db
    .select()
    .from(waitingExtractionStarts)
    .where(eq(waitingExtractionStarts.workspaceId, workspaceId));

const makeDue = async ({ client, workspaceId }: Scene) => {
  await client.db
    .update(waitingExtractionStarts)
    .set({ nextAttemptAt: sql`now()` })
    .where(eq(waitingExtractionStarts.workspaceId, workspaceId));
};

const settingsWithPdfModel: OrgSettingsForAuth = {
  orgAIConfig: {
    providers: [{ provider: "openai", apiKey: "test-openai-org-key" }],
    overrideModels: { pdf: { provider: "openai", modelId: "gpt-5.4" } },
    decision: null,
  },
  orgAIConfigStatus: ORG_AI_CONFIG_STATUS.ok,
  promptCachingEnabled: null,
  managedAIResidency: null,
  desktopAIActions: null,
};

const eventsOf = async ({ client, workspaceId }: Scene) =>
  await client.db
    .select({
      action: auditLogs.action,
      metadata: auditLogs.metadata,
      resourceId: auditLogs.resourceId,
    })
    .from(auditLogs)
    .where(eq(auditLogs.workspaceId, workspaceId))
    .orderBy(auditLogs.createdAt);

const runsOf = async ({ client, workspaceId }: Scene) =>
  await client.db
    .select({
      errorCode: extractionRuns.errorCode,
      status: extractionRuns.status,
    })
    .from(extractionRuns)
    .where(eq(extractionRuns.workspaceId, workspaceId));

/** Takes the scene's only start, as the process that then dies does. */
const takeOnly = async (scene: Scene) => {
  const taken = await storeOf(scene.client).waitingStarts.take(scene);
  return taken.type === "taken" ? taken.start : panic("Nothing was taken");
};

const runnerOf = (
  client: Client,
  {
    organizationId,
    workspaceId,
  }: Pick<Scene, "organizationId" | "workspaceId">,
) => ({
  organizationId,
  workspaceId,
  waitingStarts: storeOf(client).waitingStarts,
  aiSettingsOf: async () => await Promise.resolve(settingsWithPdfModel),
  announce: () => undefined,
  requesterOf: ({ id, userId }: WaitingStart) =>
    createRootRunActor(
      { organizationId, workspaceId, userId, runId: id },
      brandPersistedExtractionRunId,
      markRlsDatabase(client.db),
    ),
});

/** Records the run the way `startWorkflow` does, on the given connection. */
const beginRun =
  (store: ReturnType<typeof storeOf>, started: WaitingStart[]) =>
  async (start: WaitingStart): Promise<WorkflowStartStatus> => {
    const phase = await store.create({
      id: start.id,
      organizationId: start.organizationId,
      workspaceId: start.workspaceId,
      requestedBy: start.userId,
      scope: "cells",
    });
    if (phase !== "planning") {
      return phase === "begun" ? "started" : "failed";
    }
    await store.start({
      id: start.id,
      organizationId: start.organizationId,
      workspaceId: start.workspaceId,
      total: 1,
    });
    started.push(start);
    return "started";
  };

describe.skipIf(!runPostgresTests)("starts waiting behind a run", () => {
  test("one start is one run, whoever takes it", async () => {
    await withMatter(async (scene) => {
      const request = asked(scene);
      expect(await storeOf(scene.client).waitingStarts.keep(request)).toBe(
        "kept",
      );
      const started: WaitingStart[] = [];
      const processes = [scene.openClient(), scene.openClient()];

      await Promise.all(
        processes.map(
          async (client) =>
            await runWaitingStarts({
              ...runnerOf(client, scene),
              start: beginRun(storeOf(client), started),
            }),
        ),
      );

      expect(started).toHaveLength(1);
      expect(started.at(0)).toMatchObject({
        userId: request.userId,
        serviceTier: request.serviceTier,
        entityIds: request.entityIds,
        propertyIds: request.propertyIds,
      });
      expect(await waitingOf(scene)).toEqual([]);
      expect(
        await scene.client.db
          .select({ id: extractionRuns.id, status: extractionRuns.status })
          .from(extractionRuns)
          .where(eq(extractionRuns.workspaceId, scene.workspaceId)),
      ).toEqual([{ id: started[0]?.id ?? panic("No run"), status: "running" }]);
    });
  });

  test("the same wish waits once, another person's and another scope's beside it", async () => {
    await withMatter(async (scene) => {
      const { waitingStarts } = storeOf(scene.client);
      const request = asked(scene);
      const [first, second] = request.entityIds;
      const again = {
        ...request,
        entityIds: [
          second ?? panic("No document"),
          first ?? panic("No document"),
          second,
        ],
      };
      for (const start of [
        request,
        again,
        { ...request, userId: scene.userIds[1] },
        { ...request, serviceTier: "flex" as const },
        { ...request, propertyIds: undefined },
      ]) {
        expect(await waitingStarts.keep(start)).toBe("kept");
      }
      expect(await waitingOf(scene)).toHaveLength(4);
    });
  });

  test("at the bound a new start is refused and a waiting one still counts as kept", async () => {
    await withMatter(async (scene) => {
      const { waitingStarts } = storeOf(scene.client);
      const request = asked(scene);
      await waitingStarts.keep(request);
      for (let count = 1; count < MAX_WAITING_STARTS_PER_MATTER; count += 1) {
        expect(await waitingStarts.keep(asked(scene))).toBe("kept");
      }
      expect(await waitingStarts.keep(asked(scene))).toBe("full");
      expect(await waitingStarts.keep(request)).toBe("kept");
      expect(await waitingOf(scene)).toHaveLength(
        MAX_WAITING_STARTS_PER_MATTER,
      );
    });
  });

  test("a process that dies after the start leaves one run and no start", async () => {
    await withMatter(async (scene) => {
      const store = storeOf(scene.client);
      await store.waitingStarts.keep(asked(scene));
      const start = await takeOnly(scene);
      const started: WaitingStart[] = [];
      await beginRun(store, started)(start);
      // It died here: the start is still kept, and leased until later.
      expect(await store.waitingStarts.take(scene)).toEqual({
        type: "none",
      });
      await makeDue(scene);

      await runWaitingStarts({
        ...runnerOf(scene.client, scene),
        start: beginRun(store, started),
      });

      expect(started).toEqual([start]);
      expect(await waitingOf(scene)).toEqual([]);
    });
  });

  test("a process that dies while it plans is followed by the same run", async () => {
    await withMatter(async (scene) => {
      const store = storeOf(scene.client);
      await store.waitingStarts.keep(asked(scene));
      const start = await takeOnly(scene);
      await store.create({
        id: start.id,
        organizationId: start.organizationId,
        workspaceId: start.workspaceId,
        requestedBy: start.userId,
        scope: "cells",
      });
      await makeDue(scene);
      const started: WaitingStart[] = [];

      await runWaitingStarts({
        ...runnerOf(scene.client, scene),
        start: beginRun(store, started),
      });

      expect(started.map(({ id }) => id)).toEqual([start.id]);
      expect(
        await scene.client.db.$count(
          extractionRuns,
          eq(extractionRuns.workspaceId, scene.workspaceId),
        ),
      ).toBe(1);
    });
  });

  test("a try whose run failed before it began is followed by a new run", async () => {
    await withMatter(async (scene) => {
      const store = storeOf(scene.client);
      await store.waitingStarts.keep(asked(scene));
      const start = await takeOnly(scene);
      const runKey = {
        id: start.id,
        organizationId: start.organizationId,
        workspaceId: start.workspaceId,
      };
      await store.create({
        ...runKey,
        requestedBy: start.userId,
        scope: "cells",
      });
      await store.fail({
        ...runKey,
        by: "starter",
        errorCode: "PlanningFailed",
      });
      await makeDue(scene);
      const started: WaitingStart[] = [];

      const run = async () =>
        await runWaitingStarts({
          ...runnerOf(scene.client, scene),
          start: beginRun(store, started),
        });
      await run();
      expect(started, "the ended run is not begun").toEqual([]);
      await makeDue(scene);
      await run();

      expect(started).toHaveLength(1);
      expect(started[0]?.id).not.toBe(start.id);
      const runs = await scene.client.db
        .select({ status: extractionRuns.status })
        .from(extractionRuns)
        .where(eq(extractionRuns.workspaceId, scene.workspaceId));
      expect(runs.map(({ status }) => status).toSorted()).toEqual([
        "failed",
        "running",
      ]);
      expect(await waitingOf(scene)).toEqual([]);
    });
  });

  test("a start whose requester lost the matter leaves, and the next one runs", async () => {
    await withMatter(async (scene) => {
      const store = storeOf(scene.client);
      await store.waitingStarts.keep(asked(scene));
      await store.waitingStarts.keep({
        ...asked(scene),
        userId: scene.userIds[1],
      });
      await scene.client.db
        .delete(workspaceMembers)
        .where(eq(workspaceMembers.userId, scene.userIds[0]));
      const started: WaitingStart[] = [];

      await runWaitingStarts({
        ...runnerOf(scene.client, scene),
        start: beginRun(store, started),
      });

      expect(started.map(({ userId }) => userId)).toEqual([scene.userIds[1]]);
      expect(await waitingOf(scene)).toEqual([]);
      expect(await runsOf(scene)).toContainEqual({
        errorCode: EXTRACTION_START_REFUSAL.matterAccess,
        status: "failed",
      });
    });
  });

  test("a start whose requester may no longer change matters leaves", async () => {
    await withMatter(async (scene) => {
      const store = storeOf(scene.client);
      await store.waitingStarts.keep(asked(scene));
      await scene.client.db
        .update(member)
        .set({ role: "external" })
        .where(eq(member.userId, scene.userIds[0]));
      const started: WaitingStart[] = [];

      await runWaitingStarts({
        ...runnerOf(scene.client, scene),
        start: beginRun(store, started),
      });

      expect(started).toEqual([]);
      expect(await waitingOf(scene)).toEqual([]);
      expect(await runsOf(scene)).toEqual([
        { errorCode: EXTRACTION_START_REFUSAL.matterAccess, status: "failed" },
      ]);
    });
  });

  test("nothing starts in a matter archived meanwhile", async () => {
    await withMatter(async (scene) => {
      const store = storeOf(scene.client);
      await store.waitingStarts.keep(asked(scene));
      await scene.client.db
        .update(workspaces)
        .set({ status: "archived" })
        .where(eq(workspaces.id, scene.workspaceId));
      const started: WaitingStart[] = [];

      await runWaitingStarts({
        ...runnerOf(scene.client, scene),
        start: beginRun(store, started),
      });

      expect(started).toEqual([]);
      expect(await waitingOf(scene)).toEqual([]);
      expect(await runsOf(scene)).toEqual([
        { errorCode: EXTRACTION_START_REFUSAL.matterAccess, status: "failed" },
      ]);
    });
  });

  test("a start behind another run keeps its tries; a failing one ends as a failed run", async () => {
    await withMatter(async (scene) => {
      const store = storeOf(scene.client);
      await store.waitingStarts.keep(asked(scene));
      const run = async (status: "failed" | "refused") => {
        await makeDue(scene);
        await runWaitingStarts({
          ...runnerOf(scene.client, scene),
          start: async () => await Promise.resolve(status),
        });
      };
      await run("refused");
      expect((await waitingOf(scene)).at(0)?.attempts).toBe(0);
      expect(await store.waitingStarts.listDueMatters(100)).toContainEqual({
        organizationId: scene.organizationId,
        workspaceId: scene.workspaceId,
      });

      for (let tries = 0; tries < MAX_WAITING_START_ATTEMPTS; tries += 1) {
        await run("failed");
        expect(await waitingOf(scene)).toHaveLength(1);
        expect(
          await store.waitingStarts.listDueMatters(100),
        ).not.toContainEqual({
          organizationId: scene.organizationId,
          workspaceId: scene.workspaceId,
        });
      }
      await run("failed");

      expect(await waitingOf(scene)).toEqual([]);
      expect(
        await scene.client.db
          .select({
            errorCode: extractionRuns.errorCode,
            requestedBy: extractionRuns.requestedBy,
            scope: extractionRuns.scope,
            status: extractionRuns.status,
          })
          .from(extractionRuns)
          .where(eq(extractionRuns.workspaceId, scene.workspaceId)),
      ).toEqual([
        {
          errorCode: WAITING_START_ABANDONED_ERROR_CODE,
          requestedBy: scene.userIds[0],
          scope: "cells",
          status: "failed",
        },
      ]);
    });
  });

  test("a run that began is never begun again, however far it got", async () => {
    for (const end of ["running", "completed", "failed"] as const) {
      await withMatter(async (scene) => {
        const store = storeOf(scene.client);
        await store.waitingStarts.keep(asked(scene));
        const start = await takeOnly(scene);
        const started: WaitingStart[] = [];
        await beginRun(store, started)(start);
        const runKey = {
          id: start.id,
          organizationId: start.organizationId,
          workspaceId: start.workspaceId,
        };
        if (end === "completed") {
          await store.complete(runKey);
        }
        if (end === "failed") {
          await store.fail({ ...runKey, by: "worker" });
        }
        await makeDue(scene);

        await runWaitingStarts({
          ...runnerOf(scene.client, scene),
          start: beginRun(store, started),
        });

        expect(started, end).toEqual([start]);
        expect(await waitingOf(scene), end).toEqual([]);
        expect((await runsOf(scene)).map(({ status }) => status)).toEqual([
          end,
        ]);
      });
    }
  });

  test("a holder whose lease passed on changes nothing", async () => {
    await withMatter(async (scene) => {
      const { waitingStarts } = storeOf(scene.client);
      await waitingStarts.keep(asked(scene));
      const late = await takeOnly(scene);
      await makeDue(scene);
      const holder = await takeOnly(scene);
      expect(holder.leaseId).not.toBe(late.leaseId);
      const held = await waitingOf(scene);

      await waitingStarts.postpone(late);
      await waitingStarts.retryLater(late);
      expect(await waitingStarts.settle(late, { type: "started" })).toBe(
        "lost",
      );

      expect(await waitingOf(scene)).toEqual(held);
      expect(await waitingStarts.settle(holder, { type: "started" })).toBe(
        "started",
      );
    });
  });

  test("one matter's end leaves another matter's waiting starts alone", async () => {
    await withMatter(async (scene) => {
      await withMatter(async (other) => {
        const store = storeOf(scene.client);
        await store.waitingStarts.keep(asked(scene));
        await store.waitingStarts.keep(asked(other));
        const untouched = await waitingOf(other);
        const started: WaitingStart[] = [];

        await runWaitingStarts({
          ...runnerOf(scene.client, scene),
          start: beginRun(store, started),
        });

        expect(started.map(({ workspaceId }) => workspaceId)).toEqual([
          scene.workspaceId,
        ]);
        expect(await waitingOf(other)).toEqual(untouched);
        // Neither does a start name the wrong organization's matter.
        expect(
          await store.waitingStarts.take({
            organizationId: scene.organizationId,
            workspaceId: other.workspaceId,
          }),
        ).toEqual({ type: "none" });
      });
    });
  });

  test("who asked and what came of it is recorded", async () => {
    await withMatter(async (scene) => {
      const store = storeOf(scene.client);
      const request = asked(scene);
      await store.waitingStarts.keep(request);
      await store.waitingStarts.keep(request);
      let announced = 0;
      const refuse = {
        ...runnerOf(scene.client, scene),
        aiSettingsOf: async () =>
          await Promise.resolve({
            ...settingsWithPdfModel,
            orgAIConfigStatus: ORG_AI_CONFIG_STATUS.memberAssignmentRequired,
          }),
        announce: () => {
          announced += 1;
        },
        start: async () =>
          await Promise.reject(new Error("a refused start must not start")),
      };

      await runWaitingStarts(refuse);

      const [run] = await scene.client.db
        .select({ id: extractionRuns.id, errorCode: extractionRuns.errorCode })
        .from(extractionRuns)
        .where(eq(extractionRuns.workspaceId, scene.workspaceId));
      expect(run?.errorCode).toBe(EXTRACTION_START_REFUSAL.aiAccess);
      expect(announced).toBe(1);
      expect(await eventsOf(scene)).toEqual([
        {
          action: "create",
          metadata: null,
          resourceId: run?.id ?? panic("No run"),
        },
        {
          action: "cancel",
          metadata: {
            askedAt: expect.any(String),
            errorCode: EXTRACTION_START_REFUSAL.aiAccess,
            waitingStart: "failed",
          },
          resourceId: run?.id ?? panic("No run"),
        },
      ]);
    });
  });

  test("a deleted matter takes its waiting starts with it", async () => {
    await withMatter(async (scene) => {
      const { waitingStarts } = storeOf(scene.client);
      await waitingStarts.keep(asked(scene));
      await scene.client.db
        .delete(workspaces)
        .where(eq(workspaces.id, scene.workspaceId));
      expect(await waitingStarts.take(scene)).toEqual({
        type: "none",
      });
      const late = await Result.tryPromise(
        async () => await waitingStarts.keep(asked(scene)),
      );
      expect(late.isErr(), "no start waits for a matter that is gone").toBe(
        true,
      );
    });
  });
});
