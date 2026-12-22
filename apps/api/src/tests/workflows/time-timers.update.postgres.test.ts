import { setSystemTime } from "bun:test";
import { deepStrictEqual, notStrictEqual, ok } from "node:assert";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";

import confirmTimer from "@/api/handlers/time-timers/confirm";
import updateTimer from "@/api/handlers/time-timers/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTimerWorkflow } from "@/api/tests/helpers/timer-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateTimer,
  "editing a timer preserves its matter and confirmation carries the saved description into one time entry",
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
        read,
      }) => {
        const description = "Review revised lease terms";
        const updatedAt = new Date("2026-01-02T09:15:00Z");
        const input = (id: SafeId<"timeTimer">) =>
          createTestHandlerContext<Parameters<typeof updateTimer.handler>[0]>({
            ...context("PATCH", "owner", { personalId: id }),
            params: { id },
            body: { description },
          });
        const retained = { other: { [peerId]: running }, entries: [entry] };
        const edited = {
          action: AUDIT_ACTION.UPDATE,
          resourceId: timerId,
          userId,
        };
        setSystemTime(updatedAt);
        try {
          await verify({
            read,
            before: {
              ...retained,
              own: { [timerId]: paused, [neighborId]: paused },
              events: [],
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
            retry: input(timerId),
            success: {
              id: timerId,
              matterId: paused.workspaceId,
              description,
              state: paused.state,
              startedAt: paused.startedAt.toISOString(),
              accumulatedSeconds: paused.accumulatedSeconds,
              lastResumedAt: null,
              createdAt: paused.createdAt.toISOString(),
              updatedAt: updatedAt.toISOString(),
            },
            after: {
              ...retained,
              own: {
                [timerId]: { ...paused, description, updatedAt },
                [neighborId]: paused,
              },
              events: [edited],
            },
          });
        } finally {
          setSystemTime();
        }

        const confirm = async () =>
          await confirmTimer.handler(
            createTestHandlerContext<
              Parameters<typeof confirmTimer.handler>[0]
            >({
              ...context("POST", "owner", {
                timerId,
                action: "confirm",
              }),
              params: { id: timerId },
              body: { timezoneId: "UTC" },
            }),
          );
        const receipt = await confirm();
        ok("id" in receipt, JSON.stringify(receipt));
        notStrictEqual(receipt.id, entry.id);
        deepStrictEqual(receipt, {
          id: receipt.id,
          activityGroup: TIME_ENTRY_ACTIVITY_GROUP.CLIENT,
          durationMinutes: 4,
          billedMinutes: 6,
        });
        const checkConfirmation = async () => {
          const saved = await read();
          deepStrictEqual(saved.own, { [neighborId]: paused });
          deepStrictEqual(saved.other, retained.other);
          deepStrictEqual(
            new Set(saved.entries),
            new Set([
              entry,
              {
                id: receipt.id,
                userId,
                workspaceId: paused.workspaceId,
                durationMinutes: 4,
                billedMinutes: 6,
                billable: false,
                narrative: description,
              },
            ]),
          );
          deepStrictEqual(
            new Set(saved.events),
            new Set([
              edited,
              { action: AUDIT_ACTION.DELETE, resourceId: timerId, userId },
            ]),
          );
        };
        await checkConfirmation();
        deepStrictEqual(await confirm(), receipt);
        await checkConfirmation();
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
