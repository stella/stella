import { and, eq } from "drizzle-orm";

import { timeEntries, timeTimers } from "@/api/db/schema";
import discardTimer from "@/api/handlers/time-timers/discard";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { withBillingWorkflow } from "@/api/tests/helpers/billing-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  discardTimer,
  "an owner cannot discard another timekeeper’s timer and discarding their own preserves other timers and recorded time",
  async (verify, databaseUrl) => {
    await withBillingWorkflow(
      databaseUrl,
      "time-timers",
      async ({
        db,
        context,
        organizationId,
        workspaceId,
        userId,
        scopedRead,
        readEvents,
      }) => {
        const timerId = createSafeId<"timeTimer">();
        const neighborId = createSafeId<"timeTimer">();
        const peerId = createSafeId<"timeTimer">();
        const peer = context("DELETE", "member", { timerId: peerId });
        const startedAt = new Date("2026-01-02T09:00:00Z");
        const paused = {
          workspaceId,
          userId,
          state: "paused",
          startedAt,
          accumulatedSeconds: 240,
          lastResumedAt: null,
          legacyTimeEntryId: null,
        } as const;
        const running = {
          workspaceId,
          userId: peer.user.id,
          state: "running",
          startedAt,
          accumulatedSeconds: 120,
          lastResumedAt: new Date("2026-01-02T09:10:00Z"),
          legacyTimeEntryId: null,
        } as const;
        await db.insert(timeTimers).values([
          { organizationId, id: timerId, ...paused },
          { organizationId, id: neighborId, ...paused },
          { organizationId, id: peerId, ...running },
        ]);
        const entry = {
          id: createSafeId<"timeEntry">(),
          workspaceId,
          userId,
          durationMinutes: 30,
          billedMinutes: 30,
          billable: true,
        };
        await db.insert(timeEntries).values({
          ...entry,
          organizationId,
          dateWorked: "2026-01-02",
          timezoneId: "UTC",
          rateAtEntry: cents(12_000),
          currency: "USD",
          narrative: "Lease review",
        });

        // Read through each timekeeper's own scope. An owner's administrative
        // view sees other running timers but would miss one paused by mistake.
        const timers = async (read: typeof scopedRead, owner: SafeId<"user">) =>
          await read(async (tx) => {
            const rows = await tx
              .select({
                id: timeTimers.id,
                userId: timeTimers.userId,
                workspaceId: timeTimers.workspaceId,
                state: timeTimers.state,
                startedAt: timeTimers.startedAt,
                accumulatedSeconds: timeTimers.accumulatedSeconds,
                lastResumedAt: timeTimers.lastResumedAt,
                legacyTimeEntryId: timeTimers.legacyTimeEntryId,
              })
              .from(timeTimers)
              .where(
                and(
                  eq(timeTimers.organizationId, organizationId),
                  eq(timeTimers.userId, owner),
                ),
              );
            return Object.fromEntries(
              rows.map(({ id, ...timer }) => [id, timer]),
            );
          });
        const read = async () => ({
          own: await timers(scopedRead, userId),
          other: await timers(peer.scopedDb, peer.user.id),
          entries: await scopedRead(
            async (tx) =>
              await tx
                .select({
                  id: timeEntries.id,
                  workspaceId: timeEntries.workspaceId,
                  userId: timeEntries.userId,
                  durationMinutes: timeEntries.durationMinutes,
                  billedMinutes: timeEntries.billedMinutes,
                  billable: timeEntries.billable,
                })
                .from(timeEntries)
                .where(eq(timeEntries.organizationId, organizationId)),
          ),
          events: await scopedRead(readEvents),
        });
        const input = (id: SafeId<"timeTimer">) =>
          createTestHandlerContext<Parameters<typeof discardTimer.handler>[0]>({
            ...context("DELETE", "owner", { timerId: id }),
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
