import { panic } from "better-result";
import { setSystemTime } from "bun:test";

import startTimer from "@/api/handlers/time-timers/start";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withTimerWorkflow } from "@/api/tests/helpers/timer-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  startTimer,
  "starting a timer needs a matter the owner can open, pauses their running timer and leaves another member's running",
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
        const description = "Call with the landlord";
        const input = (matterId: SafeId<"workspace">) =>
          createTestHandlerContext<Parameters<typeof startTimer.handler>[0]>({
            ...context("POST", "owner", { organizationPath: "/start" }),
            body: { matterId, description },
          });
        const retained = {
          other: { [peerId]: running },
          entries: { [entryId]: recorded },
        };
        // Rows and answers carry the database's creation time; every other
        // value is the test's own.
        const read = async () => {
          const state = await readById();
          return {
            ...state,
            own: Object.fromEntries(
              Object.entries(state.own).map(
                ([
                  id,
                  { createdAt: _createdAt, updatedAt: _updatedAt, ...timer },
                ]) => [id, timer],
              ),
            ),
          };
        };
        const {
          createdAt: _createdAt,
          updatedAt: _updatedAt,
          ...pausedTimer
        } = paused;
        const ownTimer = {
          ...pausedTimer,
          state: own.state,
          lastResumedAt: own.lastResumedAt,
        };
        setSystemTime(now);
        try {
          await verify({
            read,
            before: {
              ...retained,
              own: { [timerId]: ownTimer, [neighborId]: pausedTimer },
              events: {},
            },
            refused: input(createSafeId<"workspace">()),
            refusal: {
              code: 404,
              response: {
                code: "not_found",
                message: "Matter not found or not accessible",
              },
            },
            retry: input(paused.workspaceId),
            seededIds: [timerId, neighborId, peerId],
            createdResponse: {
              idKey: "id",
              expected: (id) => ({
                id,
                matterId: paused.workspaceId,
                description,
                state: "running",
                startedAt: now.toISOString(),
                accumulatedSeconds: 0,
                lastResumedAt: now.toISOString(),
              }),
              timestampFormat: "iso",
              readStoredTimestamps: async (id) => {
                const stored = (await readById()).own[id];
                return stored ?? panic("The started timer was not stored");
              },
            },
            created: (id) => ({
              ...retained,
              own: {
                [timerId]: { ...pausedTimer, accumulatedSeconds: 540 },
                [neighborId]: pausedTimer,
                [id]: {
                  ...pausedTimer,
                  description,
                  state: "running",
                  startedAt: now,
                  accumulatedSeconds: 0,
                  lastResumedAt: now,
                },
              },
              events: {
                [timerId]: { action: AUDIT_ACTION.UPDATE, userId },
                [id]: { action: AUDIT_ACTION.CREATE, userId },
              },
            }),
          });
        } finally {
          setSystemTime();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
