import { setSystemTime } from "bun:test";

import pauseTimer from "@/api/handlers/time-timers/pause";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTimerWorkflow } from "@/api/tests/helpers/timer-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  pauseTimer,
  "pausing a running timer keeps its elapsed time and leaves other timers alone, and pausing it again changes nothing",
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
        const own = await runOwn(timerId);
        const now = new Date("2026-01-02T09:15:00Z");
        const input = (id: SafeId<"timeTimer">) =>
          createTestHandlerContext<Parameters<typeof pauseTimer.handler>[0]>({
            ...context("POST", "owner", { timerId: id, action: "pause" }),
            params: { id },
            body: {},
          });
        const retained = {
          other: { [peerId]: running },
          entries: { [entryId]: recorded },
        };
        setSystemTime(now);
        try {
          await verify({
            read: readById,
            before: {
              ...retained,
              own: { [timerId]: own, [neighborId]: paused },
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
              matterId: own.workspaceId,
              description: own.description,
              state: "paused",
              startedAt: own.startedAt.toISOString(),
              accumulatedSeconds: 540,
              lastResumedAt: null,
              createdAt: own.createdAt.toISOString(),
              updatedAt: now.toISOString(),
            },
            after: {
              ...retained,
              own: {
                [timerId]: {
                  ...paused,
                  accumulatedSeconds: 540,
                  updatedAt: now,
                },
                [neighborId]: paused,
              },
              events: { [timerId]: { action: AUDIT_ACTION.UPDATE, userId } },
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
