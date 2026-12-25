import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, asc, eq } from "drizzle-orm";

import { dbClock } from "@stll/test-kit/db";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  flowDefinitions,
  flowRuns,
  flowRunSteps,
  schedulerJobs,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { MAX_AUTOMATED_FLOW_RUNS_PER_DEFINITION_PER_DAY } from "@/api/lib/flows/flow-types";
import {
  automatedFlowRunDependencies,
  startAutomatedFlowRun,
} from "@/api/lib/flows/start-automated-flow-run";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  flowScheduleJobId,
  scheduledFlowRunId,
} from "@/api/lib/scheduler/flow-schedule-identity";
import {
  acquireNextDueJob,
  runSchedulerOnce,
} from "@/api/lib/scheduler/runner";
import type { SchedulerTask } from "@/api/lib/scheduler/types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

import { createScheduledFlowTask } from "./flow-run";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const LEASE_MS = 3 * 60_000;
const FIRST_SLOT = new Date("2020-01-06T12:00:00.000Z");
const EDITED_SLOT = new Date("2020-01-06T15:00:00.000Z");
const FIXTURE_CREATED_AT = new Date("2020-01-01T00:00:00.000Z");

type QueuedStep = { runId: string; stepIndex: number };

type Fixture = {
  db: GatedTestDb;
  definitionId: SafeId<"flowDefinition">;
  workspaceId: SafeId<"workspace">;
  jobId: string;
  /** What reached the queue, in order. */
  queued: QueuedStep[];
  /** Runs the claim's task and ends there, as a killed runner does. */
  stopInTheMiddle: (queue: "lost" | "reached") => Promise<void>;
  expireLease: () => Promise<void>;
  sweep: () => ReturnType<typeof runSchedulerOnce>;
  storedRuns: () => Promise<{ id: SafeId<"flowRun">; status: string }[]>;
};

if (!runPostgres || !databaseUrl) {
  describe.skip("scheduled flow runs across claims (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  const withFixture = async (run: (fixture: Fixture) => Promise<void>) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const organizationId = mintAuthProviderId<"organization">();
      const authorId = mintAuthProviderId<"user">();
      const workspaceId = createSafeId<"workspace">();
      const definitionId = createSafeId<"flowDefinition">();
      const jobId = flowScheduleJobId(definitionId);
      // Its own task name, so a sweep here claims no other suite's row.
      const taskName = `test.flow-run.${definitionId}`;
      const queued: QueuedStep[] = [];

      const taskWith = (queue: "lost" | "reached"): SchedulerTask =>
        createScheduledFlowTask(
          async (input, database) =>
            await startAutomatedFlowRun(input, {
              ...automatedFlowRunDependencies(database),
              enqueueStep: async ({ runId, stepIndex }) => {
                await Promise.resolve();
                if (queue === "lost") {
                  throw new TypeError("The runner stopped before the queue");
                }
                queued.push({ runId, stepIndex });
              },
              kickoff: async ({ run: start }) =>
                await start(new AbortController().signal, async () => {
                  await Promise.resolve();
                }),
            }),
        );
      const registry = new Map([[taskName, taskWith("reached")]]);

      try {
        await db.insert(organization).values({
          id: organizationId,
          name: "Scheduled runs",
          slug: organizationId,
          createdAt: FIXTURE_CREATED_AT,
        });
        await db.insert(user).values({
          id: authorId,
          name: "Flow Author",
          email: `${authorId}@example.test`,
        });
        await db.insert(member).values({
          id: Bun.randomUUIDv7(),
          organizationId,
          userId: authorId,
          role: "owner",
          createdAt: FIXTURE_CREATED_AT,
        });
        await db.insert(workspaces).values({
          id: workspaceId,
          organizationId,
          name: "Scheduled matter",
          reference: "SCHEDULED",
        });
        // The author reaches the matter, or no slot may start a run in it.
        await db
          .insert(workspaceMembers)
          .values({ workspaceId, userId: authorId });
        await db.insert(flowDefinitions).values({
          id: definitionId,
          organizationId,
          name: "Daily memo",
          steps: [
            {
              kind: "ai",
              name: "Draft memo",
              prompt: "Draft a short memo.",
              includeDocuments: false,
            },
          ],
          enabled: true,
          createdByUserId: authorId,
          trigger: {
            type: "schedule",
            workspaceId,
            schedule: { frequency: "daily", hourUtc: 12 },
          },
        });
        await db.insert(schedulerJobs).values({
          id: jobId,
          task: taskName,
          schedule: { type: "daily", hour: 12, minute: 0, timeZone: "UTC" },
          payload: { definitionId },
          nextRunAt: FIRST_SLOT,
        });
        await run({
          db,
          definitionId,
          workspaceId,
          jobId,
          queued,
          stopInTheMiddle: async (queue) => {
            const job =
              (await acquireNextDueJob({
                db,
                leaseMs: LEASE_MS,
                registry,
                runnerId: "stopped",
              })) ?? panic("The slot is due");
            await taskWith(queue)({
              db,
              dueAt: DueSlot.of(job),
              job,
              logger,
              payload: job.payload,
              runId: createSafeId<"schedulerJobRun">(),
              scheduleContinuation: () => undefined,
              signal: new AbortController().signal,
            });
          },
          expireLease: async () => {
            await db
              .update(schedulerJobs)
              .set({ lockedUntil: dbClock.ago(1000) })
              .where(eq(schedulerJobs.id, jobId));
          },
          sweep: async () =>
            await runSchedulerOnce({
              db,
              leaseMs: LEASE_MS,
              registry,
              rerunLimit: 0,
              runnerId: "next",
            }),
          storedRuns: async () =>
            await db
              .select({ id: flowRuns.id, status: flowRuns.status })
              .from(flowRuns)
              .where(
                and(
                  eq(flowRuns.definitionId, definitionId),
                  eq(flowRuns.workspaceId, workspaceId),
                ),
              )
              .orderBy(asc(flowRuns.createdAt), asc(flowRuns.id)),
        });
      } finally {
        await db.delete(schedulerJobs).where(eq(schedulerJobs.id, jobId));
        await deleteOrganizationsForTest(db, [organizationId]);
        await db.delete(user).where(eq(user.id, authorId));
      }
    });
  };

  describe("scheduled flow runs across claims (postgres)", () => {
    test.each(["lost", "reached"] as const)(
      "a slot whose runner stopped after the start (queue %s) is claimed again and keeps its one run",
      async (queue) => {
        await withFixture(
          async ({
            db,
            expireLease,
            jobId,
            queued,
            stopInTheMiddle,
            storedRuns,
            sweep,
          }) => {
            await stopInTheMiddle(queue);
            const [started] = await storedRuns();
            const runId = started?.id ?? panic("The slot started its run");

            // The lease still stands, so nobody else takes the slot.
            expect(await sweep()).toMatchObject({ acquired: 0 });

            await expireLease();
            expect(await sweep()).toMatchObject({ acquired: 1, succeeded: 1 });

            expect(await storedRuns()).toEqual([
              { id: runId, status: "pending" },
            ]);
            expect(
              await db.$count(
                flowRunSteps,
                and(eq(flowRunSteps.index, 0), eq(flowRunSteps.runId, runId)),
              ),
            ).toBe(1);
            expect(queued.at(-1)).toEqual({ runId, stepIndex: 0 });
            expect(new Set(queued.map((step) => step.runId)).size).toBe(1);

            // The slot is done: no lease is left and no sweep finds it due.
            const [job] = await db
              .select()
              .from(schedulerJobs)
              .where(eq(schedulerJobs.id, jobId));
            expect(job?.lockedBy).toBeNull();
            expect(job?.lockedUntil).toBeNull();
            expect(await sweep()).toMatchObject({ acquired: 0 });
          },
        );
      },
    );

    test("a slot claimed again finds its run finished and leaves it", async () => {
      await withFixture(
        async ({
          db,
          definitionId,
          expireLease,
          queued,
          stopInTheMiddle,
          storedRuns,
          sweep,
        }) => {
          await stopInTheMiddle("reached");
          await db
            .update(flowRuns)
            .set({ status: "running" })
            .where(eq(flowRuns.definitionId, definitionId));
          await db
            .update(flowRuns)
            .set({ status: "completed", finishedAt: dbClock.ago(0) })
            .where(eq(flowRuns.definitionId, definitionId));
          queued.length = 0;

          await expireLease();
          expect(await sweep()).toMatchObject({ acquired: 1, succeeded: 1 });

          expect(await storedRuns()).toMatchObject([{ status: "completed" }]);
          expect(queued).toEqual([]);
        },
      );
    });

    test("the run a slot already started takes no second place in the daily limit", async () => {
      await withFixture(
        async ({
          db,
          definitionId,
          expireLease,
          stopInTheMiddle,
          storedRuns,
          sweep,
          workspaceId,
        }) => {
          await db.insert(flowRuns).values(
            Array.from(
              { length: MAX_AUTOMATED_FLOW_RUNS_PER_DEFINITION_PER_DAY - 1 },
              () => ({
                workspaceId,
                definitionId,
                definitionSnapshot: { name: "Daily memo", steps: [] },
                triggerSource: {
                  type: "file-upload" as const,
                  entityId: createSafeId<"entity">(),
                },
              }),
            ),
          );
          await stopInTheMiddle("reached");
          await expireLease();

          expect(await sweep()).toMatchObject({ acquired: 1, succeeded: 1 });
          expect(await storedRuns()).toHaveLength(
            MAX_AUTOMATED_FLOW_RUNS_PER_DEFINITION_PER_DAY,
          );
        },
      );
    });

    test("another slot of the same flow starts a run of its own", async () => {
      await withFixture(
        async ({ db, definitionId, jobId, queued, storedRuns, sweep }) => {
          expect(await sweep()).toMatchObject({ succeeded: 1 });
          // An edited schedule names another hour of the same day.
          await db
            .update(schedulerJobs)
            .set({
              nextRunAt: EDITED_SLOT,
              schedule: { type: "daily", hour: 15, minute: 0, timeZone: "UTC" },
            })
            .where(eq(schedulerJobs.id, jobId));
          expect(await sweep()).toMatchObject({ succeeded: 1 });

          const expected = [FIRST_SLOT, EDITED_SLOT].map((nextRunAt) =>
            String(scheduledFlowRunId(definitionId, DueSlot.of({ nextRunAt }))),
          );
          const stored = await storedRuns();
          expect(stored.map(({ id }) => String(id)).toSorted()).toEqual(
            expected.toSorted(),
          );
          expect(queued.map(({ runId }) => runId)).toEqual(expected);
        },
      );
    });

    test("a manual start under the slot's id is not taken for the slot's run", async () => {
      await withFixture(
        async ({
          db,
          definitionId,
          jobId,
          queued,
          storedRuns,
          sweep,
          workspaceId,
        }) => {
          await db.insert(flowRuns).values({
            id: scheduledFlowRunId(
              definitionId,
              DueSlot.of({ nextRunAt: FIRST_SLOT }),
            ),
            workspaceId,
            definitionId,
            definitionSnapshot: { name: "Daily memo", steps: [] },
            triggerSource: { type: "manual", userId: "manual-actor" },
          });

          expect(await sweep()).toMatchObject({ acquired: 1, succeeded: 0 });

          expect(await storedRuns()).toHaveLength(1);
          expect(queued).toEqual([]);
          const [job] = await db
            .select({ lastError: schedulerJobs.lastError })
            .from(schedulerJobs)
            .where(eq(schedulerJobs.id, jobId));
          expect(job?.lastError).toBe("StartFailed");
        },
      );
    });
  });
}
