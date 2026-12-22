import { setSystemTime } from "bun:test";

import resumeTimer from "@/api/handlers/time-timers/resume";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTimerWorkflow } from "@/api/tests/helpers/timer-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  resumeTimer,
  "resuming a timer pauses the owner's running one with its time kept and leaves another member's running, and resuming it again changes nothing",
  async (verify, databaseUrl) => {
    await withTimerWorkflow(
      databaseUrl,
      async ({
        context,
        userId,
        timerId,
        neighborId,
        peerId,
        paused,
        running,
        entry,
        readById,
        runOwn,
      }) => {
        const { id: entryId, ...recorded } = entry;
        const runningNeighbor = await runOwn(neighborId);
        const now = new Date("2026-01-02T09:15:00Z");
        const input = (id: SafeId<"timeTimer">) =>
          createTestHandlerContext<Parameters<typeof resumeTimer.handler>[0]>({
            ...context("POST", "owner", { timerId: id, action: "resume" }),
            params: { id },
            body: {},
          });
        const retained = {
          other: { [peerId]: running },
          entries: { [entryId]: recorded },
        };
        const updated = { action: AUDIT_ACTION.UPDATE, userId };
        setSystemTime(now);
        try {
          await verify({
            read: readById,
            before: {
              ...retained,
              own: { [timerId]: paused, [neighborId]: runningNeighbor },
              events: {},
            },
            refused: input(peerId),
            refusal: {
              code: 404,
              response: {
                code: "time_timer_not_found",
                message: "Timer not found",
                hint: "List your timers before choosing a timer ID.",
              },
            },
            retry: () => input(timerId),
            replay: "same-success",
            success: {
              id: timerId,
              matterId: paused.workspaceId,
              description: paused.description,
              state: "running",
              startedAt: paused.startedAt.toISOString(),
              accumulatedSeconds: paused.accumulatedSeconds,
              lastResumedAt: now.toISOString(),
              createdAt: paused.createdAt.toISOString(),
              updatedAt: now.toISOString(),
            },
            after: {
              ...retained,
              own: {
                [timerId]: {
                  ...paused,
                  state: "running",
                  lastResumedAt: now,
                  updatedAt: now,
                },
                [neighborId]: {
                  ...paused,
                  accumulatedSeconds: 540,
                  updatedAt: now,
                },
              },
              events: { [timerId]: updated, [neighborId]: updated },
            },
          });
        } finally {
          setSystemTime();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
