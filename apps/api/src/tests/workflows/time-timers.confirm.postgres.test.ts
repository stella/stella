import { setSystemTime } from "bun:test";
import { deepStrictEqual, ok } from "node:assert";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";

import confirmTimer from "@/api/handlers/time-timers/confirm";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTimerWorkflow } from "@/api/tests/helpers/timer-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  confirmTimer,
  "confirming a timer turns it into one draft entry, never another member's timer, and a repeat adds no second entry",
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
      }) => {
        const { id: entryId, ...recorded } = entry;
        const input = (id: SafeId<"timeTimer">) =>
          createTestHandlerContext<Parameters<typeof confirmTimer.handler>[0]>({
            ...context("POST", "owner", { timerId: id, action: "confirm" }),
            params: { id },
            body: { timezoneId: "UTC" },
          });
        const answer = (id: string) => ({
          id,
          activityGroup: TIME_ENTRY_ACTIVITY_GROUP.CLIENT,
          durationMinutes: 4,
          billedMinutes: 6,
        });
        const before = {
          own: { [timerId]: paused, [neighborId]: paused },
          other: { [peerId]: running },
          entries: { [entryId]: recorded },
          events: {},
        };
        setSystemTime(new Date("2026-01-02T09:15:00Z"));
        try {
          await verify({
            read: readById,
            before,
            refused: input(peerId),
            refusal: {
              code: 404,
              response: {
                code: "time_timer_not_found",
                message: "Timer not found",
                hint: "List your timers before choosing a timer ID.",
              },
            },
            retry: input(timerId),
            seededIds: [entryId],
            createdResponse: { idKey: "id", expected: answer },
            created: (id) => ({
              own: { [neighborId]: paused },
              other: before.other,
              entries: {
                [entryId]: recorded,
                [id]: {
                  workspaceId: paused.workspaceId,
                  userId,
                  durationMinutes: 4,
                  narrative: paused.description,
                  billedMinutes: 6,
                  billable: false,
                },
              },
              events: { [timerId]: { action: AUDIT_ACTION.DELETE, userId } },
            }),
          });
          // The same timer ends once: a repeat answers with its first entry.
          const saved = await readById();
          const entryIds = Object.keys(saved.entries).filter(
            (id) => id !== entryId,
          );
          const [created] = entryIds;
          ok(created !== undefined && entryIds.length === 1);
          deepStrictEqual(
            await confirmTimer.handler(input(timerId)),
            answer(created),
          );
          deepStrictEqual(await readById(), saved);
        } finally {
          setSystemTime();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
