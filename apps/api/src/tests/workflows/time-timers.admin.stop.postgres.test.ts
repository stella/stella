import { setSystemTime } from "bun:test";
import { deepStrictEqual, ok } from "node:assert";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";

import stopMemberTimer from "@/api/handlers/time-timers/admin/stop";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTimerWorkflow } from "@/api/tests/helpers/timer-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  stopMemberTimer,
  "only an administrator ends a member's running timer, into one draft of that member, and a repeat adds no second entry",
  async (verify, databaseUrl) => {
    await withTimerWorkflow(
      databaseUrl,
      async ({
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
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<
            Parameters<typeof stopMemberTimer.handler>[0]
          >({
            ...context("POST", role, { timerId: peerId, action: "stop" }),
            params: { id: peerId },
            body: {},
          });
        const answer = (id: string) => ({
          id,
          activityGroup: TIME_ENTRY_ACTIVITY_GROUP.CLIENT,
          durationMinutes: 7,
          billedMinutes: 12,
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
            refused: input("intern"),
            refusal: {
              code: 403,
              response: { code: "forbidden", message: "Forbidden" },
            },
            retry: input("owner"),
            seededIds: [entryId],
            createdResponse: { idKey: "id", expected: answer },
            created: (id) => ({
              own: before.own,
              other: {},
              entries: {
                [entryId]: recorded,
                [id]: {
                  workspaceId: paused.workspaceId,
                  userId: peerUserId,
                  durationMinutes: 7,
                  narrative: paused.description,
                  billedMinutes: 12,
                  billable: false,
                },
              },
              events: { [peerId]: { action: AUDIT_ACTION.DELETE, userId } },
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
            await stopMemberTimer.handler(input("owner")),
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
