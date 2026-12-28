import { setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import { TIME_ENTRY_RATE_REQUIRED_CODE } from "@stll/api-contract/time-entries";

import { rateEntries, rateTables, timeEntries } from "@/api/db/schema";
import confirmTimer from "@/api/handlers/time-timers/confirm";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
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
        db,
        organizationId,
        workspaceId,
        context,
        userId,
        peerUserId,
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

          // The member confirms their own timer as billable. Without a rate it
          // is refused and the timer stays.
          const confirmAsMember = async () =>
            await confirmTimer.handler(
              createTestHandlerContext<
                Parameters<typeof confirmTimer.handler>[0]
              >({
                ...context("POST", "member", {
                  timerId: peerId,
                  action: "confirm",
                }),
                params: { id: peerId },
                body: { timezoneId: "UTC", billable: true },
              }),
            );
          deepStrictEqual(unwrapStatus(await confirmAsMember()), {
            code: 400,
            value: {
              code: TIME_ENTRY_RATE_REQUIRED_CODE,
              message: "Billable time entries need an effective rate",
              hint: "Add an effective matter rate for this person and date, or set billable to false.",
            },
          });
          deepStrictEqual(await readById(), saved);

          // With a rate the server prices the entry; the answer carries none.
          const hourlyRate = cents(15_000);
          const rateTableId = createSafeId<"rateTable">();
          await db.insert(rateTables).values({
            id: rateTableId,
            organizationId,
            workspaceId,
            name: "Matter rates",
            scope: "matter",
            isDefault: true,
            currency: "EUR",
          });
          await db.insert(rateEntries).values({
            id: createSafeId<"rateEntry">(),
            workspaceId,
            userId: peerUserId,
            rateTableId,
            effectiveFrom: "2026-01-02",
            hourlyRate,
          });
          const confirmed = unwrapStatus(await confirmAsMember()).value;
          const priced = await db
            .select({
              id: timeEntries.id,
              billable: timeEntries.billable,
              durationMinutes: timeEntries.durationMinutes,
              billedMinutes: timeEntries.billedMinutes,
              rateAtEntry: timeEntries.rateAtEntry,
              currency: timeEntries.currency,
            })
            .from(timeEntries)
            .where(eq(timeEntries.userId, peerUserId));
          const [own] = priced;
          ok(own !== undefined);
          deepStrictEqual(priced, [
            {
              id: own.id,
              billable: true,
              // Two minutes before the resume at 09:10, five since.
              durationMinutes: 7,
              billedMinutes: 12,
              rateAtEntry: hourlyRate,
              currency: "EUR",
            },
          ]);
          deepStrictEqual(confirmed, {
            id: own.id,
            activityGroup: TIME_ENTRY_ACTIVITY_GROUP.CLIENT,
            durationMinutes: 7,
            billedMinutes: 12,
          });
          deepStrictEqual((await readById()).other, {});
        } finally {
          setSystemTime();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
