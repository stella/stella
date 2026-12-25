import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { deferred, settledWithin } from "@stll/test-kit";

import { organization } from "@/api/db/auth-schema";
import { flowDefinitions, schedulerJobs, workspaces } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { FlowTrigger } from "@/api/lib/flows/flow-types";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  flowScheduleJobId,
  RECONCILE_FLOW_SCHEDULES_TASK,
} from "@/api/lib/scheduler/flow-schedule-identity";
import { createReconcileFlowSchedulesTask } from "@/api/lib/scheduler/tasks/flow-schedule-reconcile";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

const CREATED_AT = new Date("2026-12-24T00:00:00Z");

const databaseUrl = process.env["DATABASE_URL"];
const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!runPostgres || !databaseUrl) {
  describe.skip("flow schedule comparison", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("flow schedule comparison", () => {
    test("a repair waits for a flow another transaction is changing and writes what that commits", async () => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db, sql: observer } = openClient();
        const editor = openClient({ max: 1 });
        const runner = openClient({ max: 1 });
        const organizationId = mintAuthProviderId<"organization">();
        const workspaceId = createSafeId<"workspace">();
        // Ids are time-ordered: a page of one flow behind `previousId` is this
        // flow, whatever other flows the database holds.
        const previousId = createSafeId<"flowDefinition">();
        const id = createSafeId<"flowDefinition">();
        const jobId = `test.reconcileFlowSchedules.${id}`;
        const dailyAt = (hourUtc: number): FlowTrigger => ({
          type: "schedule",
          workspaceId,
          schedule: { frequency: "daily", hourUtc },
        });
        const scheduleOfFlow = async () =>
          await db.query.schedulerJobs.findFirst({
            where: { id: { eq: flowScheduleJobId(id) } },
          });
        const job = createLeasedSchedulerJobFixture({
          id: jobId,
          task: RECONCILE_FLOW_SCHEDULES_TASK,
          nextRunAt: CREATED_AT,
          payload: { walkCursor: `flows:${previousId}` },
        });
        const changed = deferred();
        const release = deferred();
        const launched: Promise<void>[] = [];
        try {
          await db.insert(organization).values({
            id: organizationId,
            name: "Flow schedules",
            slug: organizationId,
            createdAt: CREATED_AT,
          });
          await db.insert(workspaces).values({
            id: workspaceId,
            organizationId,
            name: "Flow schedules",
            reference: "FLOWS",
          });
          await db.insert(flowDefinitions).values({
            id,
            organizationId,
            name: "Weekly summary",
            steps: [
              {
                kind: "ai",
                name: "Summary",
                prompt: "Summarise the matter.",
                includeDocuments: false,
              },
            ],
            enabled: true,
            trigger: dailyAt(12),
          });
          // Disabled, so no runner of another test takes the row.
          await db.insert(schedulerJobs).values({ ...job, enabled: false });
          const [editorSession] = await editor.sql<
            { pid: number }[]
          >`select pg_backend_pid() as pid`;
          const [runnerSession] = await runner.sql<
            { pid: number }[]
          >`select pg_backend_pid() as pid`;
          if (!editorSession || !runnerSession) {
            panic("The editing and the repairing session must exist");
          }

          launched.push(
            editor.db.transaction(async (tx) => {
              await tx
                .update(flowDefinitions)
                .set({ trigger: dailyAt(18) })
                .where(eq(flowDefinitions.id, id));
              changed.resolve();
              await release.promise;
            }),
          );
          await settledWithin(changed.promise, {
            description: "the other transaction to change the flow",
          });
          launched.push(
            (async () => {
              await createReconcileFlowSchedulesTask({ pageSize: 1 })(
                asTestRaw<SchedulerTaskContext>({
                  db: runner.db,
                  dueAt: DueSlot.of(job),
                  job,
                  logger,
                  payload: job.payload,
                  runId: createSafeId<"schedulerJobRun">(),
                  scheduleContinuation: () => undefined,
                  signal: new AbortController().signal,
                }),
              );
            })(),
          );
          await waitForBlockedPid(observer, {
            waitingPid: runnerSession.pid,
            holdingPid: editorSession.pid,
          });
          expect(await scheduleOfFlow()).toBeUndefined();

          release.resolve();
          await Promise.all(launched);

          expect(await scheduleOfFlow()).toMatchObject({
            enabled: true,
            payload: { definitionId: id },
            schedule: { type: "daily", hour: 18, minute: 0, timeZone: "UTC" },
          });
        } finally {
          release.resolve();
          await Promise.allSettled(launched);
          await db
            .delete(schedulerJobs)
            .where(inArray(schedulerJobs.id, [jobId, flowScheduleJobId(id)]));
          await deleteOrganizationsForTest(db, [organizationId]);
        }
      });
    });
  });
}
