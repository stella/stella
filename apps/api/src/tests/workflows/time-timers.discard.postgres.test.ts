import discardTimer from "@/api/handlers/time-timers/discard";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTimerWorkflow } from "@/api/tests/helpers/timer-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  discardTimer,
  "an owner cannot discard another timekeeper’s timer and discarding their own preserves other timers and recorded time",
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
        const input = (id: SafeId<"timeTimer">) =>
          createTestHandlerContext<Parameters<typeof discardTimer.handler>[0]>({
            ...context("DELETE", "owner", { personalId: id }),
            params: { id },
          });
        const retained = { other: { [peerId]: running }, entries: [entry] };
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
          success: { id: timerId },
          after: {
            ...retained,
            own: { [neighborId]: paused },
            events: [
              { action: AUDIT_ACTION.DELETE, resourceId: timerId, userId },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
