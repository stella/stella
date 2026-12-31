import {
  EventType,
  RUN_CANCEL_REASON,
  type StreamChunk,
  toServerSentEventsResponse,
} from "@tanstack/ai";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import * as fc from "fast-check";

import {
  createChatTurnTimingObserver,
  getChatTurnDurationMs,
} from "@stll/api-contract/chat-turn-duration";
import { assertProperty } from "@stll/property-testing";
import { rejectionOf, settledWithin, WaitTimeoutError } from "@stll/test-kit";

import type { rootDb } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatRunLogEntries,
  chatRunLogs,
  chatThreads,
  chatTurns,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import {
  claimChatTurnForExecution,
  createChatTurnAcceptance,
  insertChatTurnAcceptanceOnTx,
  readChatTurnTiming,
  reapOwnerlessChatTurnOnTx,
  settleChatTurnOnTx,
  startChatTurnRun,
  USER_STOP_OUTCOME,
} from "@/api/handlers/chat/chat-turn-persistence";
import type { ChatTurnExecution } from "@/api/handlers/chat/chat-turn-persistence";
import {
  ChatTurnOwnership,
  ChatTurnRun,
} from "@/api/handlers/chat/chat-turn-run";
import {
  createChatTurnTimingDurability,
  withChatTurnTiming,
} from "@/api/handlers/chat/chat-turn-timing-stream";
import { joinChatTurn } from "@/api/handlers/chat/turns/resume";
import type {
  ChatTurnOutcome,
  ChatTurnTiming,
} from "@/api/handlers/chat/types";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import {
  createChatRunLog,
  createChatRunLogReplay,
  MAX_RUN_BYTES,
  sweepClosedChatRunLogs,
} from "@/api/lib/chat/run-log";
import { ChatRunLogRefusedError } from "@/api/lib/chat/run-log-refusal";
import { createStreamMessageCapture } from "@/api/lib/chat/stream-message-capture";
import type { ReadOutcome } from "@/api/lib/errors/read-outcome";
import { readPresent, readUnavailable } from "@/api/lib/errors/read-outcome";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { HELD_TEST_STREAM_BINDING } from "@/api/tests/helpers/sse-stream-binding";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;
const seededThreads: SafeId<"chatThread">[] = [];
let rawDb: Pick<typeof rootDb, "transaction">;
let scopedDbA: ScopedDb;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  rawDb = asTestRaw<Pick<typeof rootDb, "transaction">>(testDb);
  scopedDbA = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  );
});

afterAll(async () => {
  if (seededThreads.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreads));
  }
  await releaseRlsFixture();
});

const seedRunningTurn = async (): Promise<{
  execution: ChatTurnExecution;
  runId: string;
  threadId: SafeId<"chatThread">;
}> => {
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  const messageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
  seededThreads.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Chat run log test",
    userId: ids.userA1,
    workspaceId: ids.wsA1,
  });
  await testDb.insert(chatMessages).values({
    id: messageId,
    threadId,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
    role: "user",
    content: toPersistedChatMessageContentV3({
      data: [{ content: "Run", type: "text" }],
    }),
  });
  const acceptance = createChatTurnAcceptance({
    source: { type: "member" },
    organizationId: ids.orgA,
    threadId,
    userId: ids.userA1,
    userMessageId: messageId,
    workspaceId: ids.wsA1,
  });
  const scopedDb = toSafeDbMock(
    driverScopedDb(createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1)),
  );
  const inserted = await withChatRunPings(
    async (pings) =>
      await scopedDb(
        async (tx) =>
          await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx }),
      ),
  );
  if (Result.isError(inserted)) {
    panic("Could not seed chat turn", inserted.error);
  }
  const claimed = await claimChatTurnForExecution({
    acceptedTurnId: acceptance.id,
    incomingMessageId: messageId,
    incomingMessageRole: "user",
    organizationId: ids.orgA,
    safeDb: scopedDb,
    threadId,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
  });
  if (Result.isError(claimed)) {
    panic("Could not claim seeded chat turn", claimed.error);
  }
  const execution =
    claimed.value ?? panic("Expected seeded turn to be claimed");
  const runId = Bun.randomUUIDv7();
  const started = await startChatTurnRun({
    execution,
    runId,
    safeDb: scopedDb,
  });
  if (Result.isError(started)) {
    panic("Could not start seeded chat run", started.error);
  }
  expect(started.value).toBe("owned");
  return { execution, runId, threadId };
};

const logFor = (
  { execution, runId }: { execution: ChatTurnExecution; runId: string },
  db: ScopedDb = scopedDbA,
  organizationId = ids.orgA,
) => createChatRunLog({ db, execution, organizationId, runId });

const chunk = (text: string): StreamChunk => ({
  type: EventType.CUSTOM,
  name: "test",
  value: { text },
});

// bun-types declares `.rejects.toThrow` as void; capture the rejection so
// type-aware lint and the runtime observe the same promise.
const rejectionMessage = async (
  promise: Promise<unknown>,
): Promise<string | null> =>
  await promise
    .then(() => null)
    .catch((error: unknown) =>
      error instanceof Error ? error.message : String(error),
    );

describe("chat run log database contract", () => {
  test.each([0, 300])(
    "fresh rejoin refreshes running timing without a continuation jumping backward (%s deltas)",
    async (deltaCount) => {
      const run = await seedRunningTurn();
      const log = logFor(run);
      const messageId = Bun.randomUUIDv7();
      const oldTiming = {
        status: "running",
        durationMs: 4000,
        elapsedMs: 1000,
        startedAt: "2026-01-01T00:00:00.000Z",
        observedAt: "2026-01-01T00:00:01.000Z",
      } satisfies ChatTurnTiming;
      await log.append([
        {
          type: EventType.TEXT_MESSAGE_START,
          messageId,
          role: "assistant",
          metadata: { turnTiming: oldTiming },
        },
        ...Array.from(
          { length: deltaCount },
          () =>
            ({
              type: EventType.TEXT_MESSAGE_CONTENT,
              messageId,
              delta: "x",
            }) satisfies StreamChunk,
        ),
      ]);
      // Advance the authoritative active segment by ten seconds without
      // sleeping. The stored start event still describes the earlier reading.
      await testDb
        .update(chatTurns)
        .set({
          activeDurationMs: 4000,
          activeStartedAt: sql`statement_timestamp() - interval '11 seconds'`,
        })
        .where(eq(chatTurns.id, run.execution.id));
      const replay =
        (await createChatRunLogReplay({
          db: scopedDbA,
          organizationId: ids.orgA,
          runId: run.runId,
          resumeOffset: "-1",
        })) ?? panic("Expected running rejoin");
      const reader = replay.read("-1")[Symbol.asyncIterator]();
      const first = await reader.next();
      if (first.done) {
        panic("Expected replayed assistant start");
      }
      const { processor } = createStreamMessageCapture({
        initialMessages: [],
        capture: (message) => message,
      });
      processor.processChunk(first.value.chunk);
      const metadata = processor.getMessages().at(0)?.metadata;
      const timing: unknown = metadata?.["turnTiming"];
      if (
        typeof timing !== "object" ||
        timing === null ||
        !("status" in timing) ||
        timing.status !== "running" ||
        !("durationMs" in timing) ||
        typeof timing.durationMs !== "number" ||
        !("elapsedMs" in timing) ||
        typeof timing.elapsedMs !== "number" ||
        !("startedAt" in timing) ||
        typeof timing.startedAt !== "string" ||
        !("observedAt" in timing) ||
        typeof timing.observedAt !== "string"
      ) {
        panic("Expected running timing in the fresh SDK runtime");
      }
      const reading = {
        status: timing.status,
        durationMs: timing.durationMs,
        elapsedMs: timing.elapsedMs,
        startedAt: timing.startedAt,
        observedAt: timing.observedAt,
      } satisfies ChatTurnTiming;
      const messages = [{ id: messageId, metadata: { turnTiming: reading } }];
      const fakeReceiptClock = 500;
      const observeFresh = createChatTurnTimingObserver();
      observeFresh(messages, fakeReceiptClock);
      const freshDuration = getChatTurnDurationMs(reading, fakeReceiptClock);
      expect(freshDuration).toBeGreaterThanOrEqual(15_000);
      expect(freshDuration).toBeLessThan(17_000);
      expect(getChatTurnDurationMs(reading, fakeReceiptClock + 2500)).toBe(
        (freshDuration ?? panic("Expected observed duration")) + 2500,
      );
      // A mounted continuation has already accrued the same ten-second gap.
      const observeContinuation = createChatTurnTimingObserver();
      observeContinuation(
        [{ id: messageId, metadata: { turnTiming: oldTiming } }],
        fakeReceiptClock - 10_000,
      );
      const beforeReplay = getChatTurnDurationMs(oldTiming, fakeReceiptClock);
      observeContinuation(messages, fakeReceiptClock);
      expect(
        getChatTurnDurationMs(reading, fakeReceiptClock),
      ).toBeGreaterThanOrEqual(
        beforeReplay ?? panic("Expected continuation duration"),
      );
      const storedStart = (await log.snapshot()).at(0)?.chunk;
      if (storedStart?.type !== EventType.TEXT_MESSAGE_START) {
        panic("Expected unchanged producer start event");
      }
      expect(storedStart.metadata?.["turnTiming"]).toEqual(oldTiming);
      await reader.return?.();
      await log.close();
    },
  );

  test("appends in order, preserves JSONB objects, normalizes bigint offsets, and reads strictly after an offset", async () => {
    const run = await seedRunningTurn();
    const log = logFor(run);
    const first = {
      type: EventType.CUSTOM,
      name: "test",
      value: { ordinal: 1, flags: [true, null], nested: { enabled: true } },
    } satisfies StreamChunk;
    const second = chunk("two");
    expect(await log.append([first, second])).toEqual(["1", "2"]);
    await log.close();
    const snapshot = await log.snapshot();
    expect(snapshot.map(({ offset }) => offset)).toEqual(["1", "2"]);
    expect(snapshot.map(({ chunk: value }) => value)).toEqual([first, second]);
    const resumed = await Array.fromAsync(
      log.read("1", new AbortController().signal),
    );
    expect(resumed).toEqual([{ offset: "2", chunk: second }]);
  });

  test("rejects an append after the execution fence is lost", async () => {
    const run = await seedRunningTurn();
    const log = logFor({
      ...run,
      execution: { ...run.execution, executionId: Bun.randomUUIDv7() },
    });
    expect(await rejectionMessage(log.append([chunk("rejected")]))).toContain(
      "execution fence lost",
    );
  });

  test("closes idempotently and rejects subsequent appends", async () => {
    const run = await seedRunningTurn();
    const log = logFor(run);
    await log.close();
    await log.close();
    expect(await rejectionMessage(log.append([chunk("late")]))).toContain(
      "closed",
    );
  });

  test("rejects a stale execution close and leaves the open log unchanged", async () => {
    const run = await seedRunningTurn();
    const log = logFor(run);
    await log.append([chunk("still open")]);
    const stale = logFor({
      ...run,
      execution: { ...run.execution, executionId: Bun.randomUUIDv7() },
    });
    // Refused as an append is, so the owner that lost the log reports neither.
    const refusal = await rejectionOf(stale.close());
    expect(ChatRunLogRefusedError.is(refusal) && refusal.reason).toBe(
      "fence-lost",
    );
    const [row] = await testDb
      .select({ closedAt: chatRunLogs.closedAt })
      .from(chatRunLogs)
      .where(eq(chatRunLogs.runId, run.runId));
    expect(row?.closedAt).toBeNull();
    await log.close();
  });

  test("a reader drains stored chunks and waits for the close marker", async () => {
    const run = await seedRunningTurn();
    const log = logFor(run);
    const reader = log.read("-1")[Symbol.asyncIterator]();
    const firstRead = reader.next();
    const finished = chunk("live entry");
    await log.append([finished]);
    expect(await firstRead).toEqual({
      done: false,
      value: { offset: "1", chunk: finished },
    });
    const finalRead = reader.next();
    await log.close();
    expect(await finalRead).toEqual({ done: true, value: undefined });
  });

  test("keeps repeated chunks at distinct offsets", async () => {
    const run = await seedRunningTurn();
    const log = logFor(run);
    const repeated = chunk("same");
    expect(await log.append([repeated, repeated])).toEqual(["1", "2"]);
    await log.close();
    expect(await log.snapshot()).toEqual([
      { offset: "1", chunk: repeated },
      { offset: "2", chunk: repeated },
    ]);
  });

  test("uses forced row security and cascades turn deletion to run log rows", async () => {
    const run = await seedRunningTurn();
    const log = logFor(run);
    await log.append([chunk("transient")]);
    await log.close();
    const policies = await testDb.execute(sql`
      select relname, relforcerowsecurity
      from pg_class
      where oid in ('public.chat_run_logs'::regclass, 'public.chat_run_log_entries'::regclass)
    `);
    expect(policies.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          relname: "chat_run_logs",
          relforcerowsecurity: true,
        }),
        expect.objectContaining({
          relname: "chat_run_log_entries",
          relforcerowsecurity: true,
        }),
      ]),
    );
    await testDb.delete(chatTurns).where(eq(chatTurns.id, run.execution.id));
    const headers = await testDb
      .select()
      .from(chatRunLogs)
      .where(eq(chatRunLogs.runId, run.runId));
    const entries = await testDb
      .select()
      .from(chatRunLogEntries)
      .where(eq(chatRunLogEntries.runId, run.runId));
    expect(headers).toEqual([]);
    expect(entries).toEqual([]);
  });

  test("durable delivery stores the final batch before settlement removes its execution fence", async () => {
    const run = await seedRunningTurn();
    const log = logFor(run);
    const chunks = [chunk("first"), chunk("second"), chunk("third")];
    const response = toServerSentEventsResponse(
      (async function* () {
        yield* chunks;
      })(),
      {
        durability: {
          adapter: {
            ...log,
            close: async () => {
              await log.close();
              await withChatRunPings(
                async (pings) =>
                  await scopedDbA(
                    async (tx) =>
                      await settleChatTurnOnTx({
                        pings,
                        assistantMessageId: null,
                        execution: run.execution,
                        outcome: USER_STOP_OUTCOME,
                        tx,
                      }),
                  ),
              );
            },
          },
        },
      },
    );
    const delivered = await response.text();
    for (const entry of chunks) {
      expect(delivered).toContain(JSON.stringify(entry));
    }
    expect(
      (await log.snapshot()).slice(1).map(({ chunk: entry }) => entry),
    ).toEqual(chunks);
    const [header] = await testDb
      .select({ closedAt: chatRunLogs.closedAt })
      .from(chatRunLogs)
      .where(eq(chatRunLogs.runId, run.runId));
    expect(header?.closedAt).toBeInstanceOf(Date);
  });

  test.each(["drain", "abort", "error", "throw", "unavailable"] as const)(
    "durable %s finalizes live and persisted timing before close",
    async (exit) => {
      const seeded = await seedRunningTurn();
      const log = logFor(seeded);
      const safeDb = toSafeDbMock(scopedDbA);
      const run = new ChatTurnRun({
        connectors: undefined,
        bound: { type: "provider-deadline", deadlineMs: 60_000 },
        heartbeat: { intervalMs: 60_000, renewEvery: 1000 },
        mode: "raw",
        ownership: new ChatTurnOwnership(),
        owner: {
          sender: { organizationId: ids.orgA, role: "member" },
          execution: seeded.execution,
          threadId: seeded.threadId,
          userId: ids.userA1,
          workspaceId: ids.wsA1,
          owningAssistantMessage: undefined,
          safeDb,
          flushSearchRepairs: async () => {},
          recordAuditEvent: async () => {},
        },
      });
      const phase: { status: "running" | "settled" } = { status: "running" };
      const messageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
      await testDb.insert(chatMessages).values({
        id: messageId,
        threadId: seeded.threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
        role: "assistant",
        content: toPersistedChatMessageContentV3({
          data: [{ type: "text", content: "Partial" }],
        }),
      });
      const terminal = {
        type: EventType.RUN_ERROR,
        message: "Synthetic provider failure",
      } as const satisfies StreamChunk;
      const outcome =
        exit === "error" || exit === "throw"
          ? ({
              type: "failed",
              error: "unknown",
            } as const satisfies ChatTurnOutcome)
          : USER_STOP_OUTCOME;
      let settlements = 0;
      const readTiming = async (): Promise<
        ReadOutcome<ChatTurnTiming | null>
      > => {
        if (exit === "unavailable" && settlements > 0) {
          return readUnavailable({ kind: "status", status: 503 });
        }
        const timing = await readChatTurnTiming({
          execution: seeded.execution,
          safeDb,
        });
        if (Result.isError(timing)) {
          panic("Could not read test timing", timing.error);
        }
        return readPresent(timing.value);
      };
      const source = (async function* (): AsyncIterable<StreamChunk> {
        yield {
          type: EventType.RUN_STARTED,
          runId: seeded.runId,
          threadId: seeded.threadId,
        };
        yield {
          type: EventType.TEXT_MESSAGE_START,
          messageId,
          role: "assistant",
        };
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId,
          delta: "Partial",
        };
        if (exit === "throw") {
          throw new HandlerError({
            status: 500,
            message: "Synthetic source failure",
          });
        }
        if (exit === "abort") {
          run.control.abortController.abort(RUN_CANCEL_REASON);
        }
        phase.status = "settled";
        if (exit === "error") {
          yield terminal;
        }
      })();
      const response = run.produce(
        withChatTurnTiming({
          source,
          getPhase: () => phase.status,
          isReleased: () => false,
          readTiming,
        }),
        createChatTurnTimingDurability({
          log,
          getPhase: () => phase.status,
          isReleased: () => false,
          getTerminal: () =>
            exit === "error" ? { chunk: terminal, messageId } : undefined,
          readTiming,
          finishSettlement: async () => {
            settlements += 1;
            await run.settle(async () => {
              const settled = await withChatRunPings(
                async (pings) =>
                  await scopedDbA(
                    async (tx) =>
                      await settleChatTurnOnTx({
                        pings,
                        assistantMessageId: messageId,
                        execution: seeded.execution,
                        outcome,
                        tx,
                      }),
                  ),
              );
              expect(settled).toBe("settled");
              return { type: "stored", outcome };
            });
          },
        }),
        HELD_TEST_STREAM_BINDING,
      );
      const capture = createStreamMessageCapture({
        initialMessages: [],
        capture: (message) => message,
      });
      const body = await response.text();
      for (const line of body.split("\n")) {
        if (line.startsWith("data: ")) {
          capture.processor.processChunk(JSON.parse(line.slice(6)));
        }
      }
      capture.processor.finalizeStream();
      const persistedTiming = await readChatTurnTiming({
        execution: seeded.execution,
        safeDb,
      });
      if (Result.isError(persistedTiming)) {
        panic("Could not read persisted test timing", persistedTiming.error);
      }
      expect(persistedTiming.value?.status).toBe("finished");
      expect(settlements).toBe(1);
      expect(await run.settled).toBe("stored");
      const liveTiming = capture.message()?.metadata?.["turnTiming"];
      expect(liveTiming).toEqual(
        exit === "unavailable" ? null : persistedTiming.value,
      );
      expect(capture.message()?.parts).toEqual([
        { type: "text", content: "Partial" },
      ]);
      const replay = createStreamMessageCapture({
        initialMessages: [],
        capture: (message) => message,
      });
      for await (const { chunk: entry } of log.read("-1")) {
        replay.processor.processChunk(entry);
      }
      replay.processor.finalizeStream();
      expect(replay.message()?.metadata?.["turnTiming"]).toEqual(
        persistedTiming.value,
      );
      const [header] = await testDb
        .select({ closedAt: chatRunLogs.closedAt })
        .from(chatRunLogs)
        .where(eq(chatRunLogs.runId, seeded.runId));
      expect(header?.closedAt).toBeInstanceOf(Date);
    },
  );

  test.each(["terminal", "drain"] as const)(
    "final replay timing waits for settlement after %s",
    async (terminalMode) => {
      const run = await seedRunningTurn();
      const log = logFor(run);
      const terminal = {
        type: EventType.RUN_FINISHED,
        threadId: run.threadId,
        runId: run.runId,
      } satisfies StreamChunk;
      const timingEnd = {
        type: EventType.TEXT_MESSAGE_END,
        messageId: "answer",
        metadata: { turnTiming: null },
      } satisfies StreamChunk;
      const batch =
        terminalMode === "terminal"
          ? [chunk("prefix"), timingEnd, terminal]
          : [chunk("prefix"), timingEnd];
      await log.append(batch);
      expect((await log.snapshot()).map(({ chunk: entry }) => entry)).toEqual(
        batch,
      );
      const reader = log.read("1")[Symbol.asyncIterator]();
      const nowReader = log.read("now")[Symbol.asyncIterator]();
      const nowPending = nowReader.next();
      const received: { value: unknown } = { value: null };
      const pending = reader.next().then((next) => {
        received.value = next;
        return next;
      });
      expect(
        await rejectionOf(
          settledWithin(pending, {
            description: "run-log reader to emit before settlement",
            timeoutMs: 50, // timeout: bounded window asserting reader stays blocked before settlement
          }),
        ),
      ).toBeInstanceOf(WaitTimeoutError);
      expect(received.value).toBeNull();
      await withChatRunPings(
        async (pings) =>
          await scopedDbA(
            async (tx) =>
              await settleChatTurnOnTx({
                pings,
                assistantMessageId: null,
                execution: run.execution,
                outcome: USER_STOP_OUTCOME,
                tx,
              }),
          ),
      );
      const timing = await readChatTurnTiming({
        execution: run.execution,
        safeDb: toSafeDbMock(scopedDbA),
      });
      if (Result.isError(timing)) {
        panic("Could not read settled test timing", timing.error);
      }
      expect(timing.value?.status).toBe("finished");
      expect(await pending).toEqual({
        done: false,
        value: {
          offset: "2",
          chunk: { ...timingEnd, metadata: { turnTiming: timing.value } },
        },
      });
      expect(await nowPending).toEqual({
        done: false,
        value: {
          offset: "2",
          chunk: { ...timingEnd, metadata: { turnTiming: timing.value } },
        },
      });
      expect(await reader.next()).toEqual(
        terminalMode === "terminal"
          ? {
              done: false,
              value: { offset: "3", chunk: terminal },
            }
          : { done: true, value: undefined },
      );
      await nowReader.return?.();
      await reader.return?.();
    },
  );

  test("rejoin reloads the transcript when its cursor belongs to a previous run", async () => {
    const run = await seedRunningTurn();
    const log = logFor(run);
    const entry = chunk("current run");
    await log.append([entry]);
    const join = async (runId: string, lastEventId: string) =>
      await joinChatTurn.handler(
        asTestRaw<Parameters<typeof joinChatTurn.handler>[0]>({
          getWorkspaceAccess: async () => ({ id: ids.wsA1, status: "active" }),
          memberRole: sessionMemberRole("owner"),
          params: { threadId: run.threadId, turnId: run.execution.id },
          query: { workspaceId: ids.wsA1, runId, lastEventId },
          request: new Request(
            `http://localhost/v1/chat/threads/${run.threadId}/turns/${run.execution.id}/join`,
          ),
          route:
            "/v1/chat/threads/:threadId/turns/:turnId/join" satisfies ApiRoutePath,
          safeDb: toSafeDbMock(scopedDbA),
          scopedDb: scopedDbA,
          session: { activeOrganizationId: ids.orgA },
          set: { headers: {}, status: 200 },
          user: { id: ids.userA1 },
        }),
      );
    expect(await join(Bun.randomUUIDv7(), "9")).toEqual({
      type: "transcript",
      turnId: run.execution.id,
    });
    const response = await join(run.runId, "-1");
    expect(response).toBeInstanceOf(Response);
    if (!(response instanceof Response)) {
      panic("Expected current run replay");
    }
    const replay = response.text();
    await log.close();
    const delivered = (await replay)
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line): unknown => JSON.parse(line.slice(6)));
    expect(delivered).toEqual([entry]);
  });

  test("large catch-up replaces deltas with a transcript snapshot then tails without text duplication", async () => {
    const run = await seedRunningTurn();
    const log = logFor(run);
    const messageId = "catch-up-answer";
    const deltas = Array.from({ length: 260 }, (_, index) => `${index},`);
    await log.append([
      { type: EventType.RUN_STARTED, threadId: run.threadId, runId: run.runId },
      { type: EventType.TEXT_MESSAGE_START, messageId, role: "assistant" },
      ...deltas.map(
        (delta) =>
          ({
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId,
            delta,
          }) satisfies StreamChunk,
      ),
    ]);
    const replay =
      (await createChatRunLogReplay({
        db: scopedDbA,
        organizationId: ids.orgA,
        runId: run.runId,
        resumeOffset: "-1",
      })) ?? panic("Expected replay");
    const reader = replay.read("-1")[Symbol.asyncIterator]();
    const first = await reader.next();
    if (first.done) {
      panic("Expected catch-up snapshot");
    }
    expect(first.value.chunk.type).toBe(EventType.MESSAGES_SNAPSHOT);
    expect(first.value.offset).toBe("262");
    const { processor } = createStreamMessageCapture({
      initialMessages: [],
      capture: (message) => message,
    });
    processor.processChunk(first.value.chunk);
    const suffix: StreamChunk[] = [
      { type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: "tail" },
      { type: EventType.TEXT_MESSAGE_END, messageId },
      {
        type: EventType.RUN_FINISHED,
        threadId: run.threadId,
        runId: run.runId,
      },
    ];
    await log.append(suffix);
    await log.close();
    const tail = [];
    for (;;) {
      const next = await reader.next();
      if (next.done) {
        break;
      }
      tail.push(next.value.chunk);
      processor.processChunk(next.value.chunk);
    }
    expect(tail).toEqual(suffix);
    expect(processor.getMessages().at(0)?.parts).toEqual([
      { type: "text", content: `${deltas.join("")}tail` },
    ]);
  });

  test("delivery disconnect and rejoin preserve every chunk without invoking the producer again", async () => {
    await assertProperty(
      "delivery disconnect and rejoin preserve every chunk without invoking the producer again",
      fc.property(
        fc
          .array(fc.string({ minLength: 1, maxLength: 30 }), {
            minLength: 2,
            maxLength: 12,
          })
          .chain((texts) =>
            fc.tuple(
              fc.constant(texts),
              fc.integer({ min: 1, max: texts.length - 1 }),
            ),
          ),
        async ([texts, cut]) => {
          const run = await seedRunningTurn();
          const log = logFor(run);
          const gate = Promise.withResolvers<undefined>();
          const producerClosed = Promise.withResolvers<undefined>();
          const abortController = new AbortController();
          let providerCalls = 0;
          const values = texts.map(chunk);
          const source = (async function* () {
            providerCalls += 1;
            for (const [index, value] of values.entries()) {
              if (index === cut) {
                await gate.promise;
              }
              yield value;
            }
          })();
          const original = toServerSentEventsResponse(source, {
            abortController,
            durability: {
              batch: 1,
              adapter: {
                ...log,
                close: async () => {
                  await log.close();
                  producerClosed.resolve(undefined);
                },
              },
            },
          });
          const delivery =
            original.body?.getReader() ?? panic("Expected SSE delivery");
          const decoder = new TextDecoder();
          let prefix = "";
          // The accepted marker precedes the generated chunks; stop at a generated boundary.
          while (prefix.split("data: ").length - 1 < cut + 1) {
            const read = await delivery.read();
            if (read.done) {
              panic("Producer ended before disconnect boundary");
            }
            prefix += decoder.decode(read.value);
          }
          const offset =
            prefix
              .match(/id: ([0-9]+)/gu)
              ?.at(-1)
              ?.slice(4) ?? panic("Expected durable offset");
          await delivery.cancel();
          expect(abortController.signal.aborted).toBe(false);
          const replay =
            (await createChatRunLogReplay({
              db: scopedDbA,
              organizationId: ids.orgA,
              runId: run.runId,
              resumeOffset: offset,
            })) ?? panic("Expected an open replay");
          const resumed = toServerSentEventsResponse(
            (async function* () {
              providerCalls += 1;
              yield chunk("must not run");
            })(),
            { durability: { adapter: replay } },
          ).text();
          gate.resolve(undefined);
          const tail = await resumed;
          await producerClosed.promise;
          const delivered = (prefix + tail)
            .split("\n")
            .filter((line) => line.startsWith("data: "))
            .map((line): unknown => JSON.parse(line.slice(6)));
          // The SDK's acceptance marker is delivery metadata, not provider output.
          expect(delivered.slice(1)).toEqual(values);
          expect(providerCalls).toBe(1);
          expect(
            (await log.snapshot()).slice(1).map(({ chunk: value }) => value),
          ).toEqual(values);
        },
      ),
      { numRuns: 12 },
    );
  });

  test("rejoin falls back after log closure or retention", async () => {
    const run = await seedRunningTurn();
    const log = logFor(run);
    await log.append([chunk("private")]);
    const replay = await createChatRunLogReplay({
      db: scopedDbA,
      organizationId: ids.orgA,
      runId: run.runId,
      resumeOffset: "-1",
    });
    expect(replay).not.toBeNull();
    await log.close();
    expect(
      await createChatRunLogReplay({
        db: scopedDbA,
        organizationId: ids.orgA,
        runId: run.runId,
        resumeOffset: "-1",
      }),
    ).toBeNull();
    await testDb
      .delete(chatRunLogEntries)
      .where(eq(chatRunLogEntries.runId, run.runId));
    await testDb.delete(chatRunLogs).where(eq(chatRunLogs.runId, run.runId));
    expect(
      await createChatRunLogReplay({
        db: scopedDbA,
        organizationId: ids.orgA,
        runId: run.runId,
        resumeOffset: "-1",
      }),
    ).toBeNull();
  });

  test("settlement closes an existing run log", async () => {
    const run = await seedRunningTurn();
    await logFor(run).append([chunk("before settlement")]);
    const settled = await withChatRunPings(
      async (pings) =>
        await scopedDbA(
          async (tx) =>
            await settleChatTurnOnTx({
              pings,
              assistantMessageId: null,
              execution: run.execution,
              outcome: USER_STOP_OUTCOME,
              tx,
            }),
        ),
    );
    expect(settled).toBe("settled");
    const [header] = await testDb
      .select({ closedAt: chatRunLogs.closedAt })
      .from(chatRunLogs)
      .where(eq(chatRunLogs.runId, run.runId));
    expect(header?.closedAt).toBeInstanceOf(Date);
  });

  test("settlement before delivery logging creates no log rows", async () => {
    const run = await seedRunningTurn();
    await withChatRunPings(
      async (pings) =>
        await scopedDbA(
          async (tx) =>
            await settleChatTurnOnTx({
              pings,
              assistantMessageId: null,
              execution: run.execution,
              outcome: USER_STOP_OUTCOME,
              tx,
            }),
        ),
    );
    const headers = await testDb
      .select()
      .from(chatRunLogs)
      .where(eq(chatRunLogs.runId, run.runId));
    const entries = await testDb
      .select()
      .from(chatRunLogEntries)
      .where(eq(chatRunLogEntries.runId, run.runId));
    expect(headers).toEqual([]);
    expect(entries).toEqual([]);
  });

  test("reaping closes a run log after its execution lease expires", async () => {
    const run = await seedRunningTurn();
    const log = logFor(run);
    await log.append([chunk("before reap")]);
    await rawDb.transaction(async (tx) => {
      await tx
        .update(chatTurns)
        .set({
          createdAt: sql`now() - interval '2 minutes'`,
          leaseExpiresAt: sql`now() - interval '1 minute'`,
        })
        .where(eq(chatTurns.id, run.execution.id));
    });
    await withChatRunPings(
      async (pings) =>
        await scopedDbA(
          async (tx) =>
            await reapOwnerlessChatTurnOnTx({
              pings,
              threadId: run.threadId,
              tx,
            }),
        ),
    );
    const [header] = await testDb
      .select({ closedAt: chatRunLogs.closedAt })
      .from(chatRunLogs)
      .where(eq(chatRunLogs.runId, run.runId));
    expect(header?.closedAt).toBeInstanceOf(Date);
  });

  test("retry after an ambiguous commit matches canonical persisted JSON", async () => {
    const run = await seedRunningTurn();
    let injectPostCommitFailure = true;
    const flakyDb: ScopedDb = async (fn) => {
      const result = await scopedDbA(fn);
      if (injectPostCommitFailure) {
        injectPostCommitFailure = false;
        throw new Error("injected response loss after commit");
      }
      return result;
    };
    const log = logFor(run, flakyDb);
    const withUndefined = {
      type: EventType.CUSTOM,
      name: "test",
      value: { omittedByJsonb: undefined, kept: true },
    } satisfies StreamChunk;
    expect(await rejectionMessage(log.append([withUndefined]))).toContain(
      "injected response loss after commit",
    );
    expect(await log.append([withUndefined])).toEqual(["1"]);
    await log.close();
  });

  test("delivery stores the terminal error of a batch refused for its size, and surfaces the refusal itself", async () => {
    const run = await seedRunningTurn();
    const log = logFor(run);
    const before = chunk("before");
    const oversized = chunk("x".repeat(1024 * 1024));
    const response = toServerSentEventsResponse(
      (async function* () {
        yield before;
        yield oversized;
        yield chunk("never produced");
      })(),
      // One chunk per append, so the refusal drops only the oversized batch.
      { durability: { adapter: log, batch: 1 } },
    );
    const delivered = (await response.text())
      .split("\n")
      .flatMap((line): unknown[] => {
        if (!line.startsWith("data: ")) {
          return [];
        }
        const event: unknown = JSON.parse(line.slice("data: ".length));
        return [event];
      });
    const refusal = "Chat run log chunk exceeds its size limit";
    // The live reader ends on the refusal itself, not on a follow-on failure
    // of the terminal append it would otherwise have blocked.
    expect(delivered.at(-1)).toMatchObject({
      type: EventType.RUN_ERROR,
      message: refusal,
    });
    const stored = (await log.snapshot()).map(({ chunk: entry }) => entry);
    expect(stored.slice(1, -1)).toEqual([before]);
    expect(stored.at(-1)).toMatchObject({
      type: EventType.RUN_ERROR,
      message: refusal,
    });
    const [header] = await testDb
      .select({ closedAt: chatRunLogs.closedAt })
      .from(chatRunLogs)
      .where(eq(chatRunLogs.runId, run.runId));
    expect(header?.closedAt).toBeInstanceOf(Date);
  });

  test("a turn whose output outgrows its run log ends live, stored and settled as too large", async () => {
    const seeded = await seedRunningTurn();
    const log = logFor(seeded);
    const run = new ChatTurnRun({
      connectors: undefined,
      bound: { type: "provider-deadline", deadlineMs: 60_000 },
      heartbeat: { intervalMs: 60_000, renewEvery: 1000 },
      mode: "raw",
      ownership: new ChatTurnOwnership(),
      owner: {
        sender: { organizationId: ids.orgA, role: "member" },
        execution: seeded.execution,
        threadId: seeded.threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
        owningAssistantMessage: undefined,
        safeDb: toSafeDbMock(scopedDbA),
        flushSearchRepairs: async () => {},
        recordAuditEvent: async () => {},
      },
    });
    const messageId = Bun.randomUUIDv7();
    const source = (async function* (): AsyncIterable<StreamChunk> {
      yield {
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: "assistant",
      };
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: "Partial",
      };
      // One event past the run log's per-chunk limit.
      yield chunk("x".repeat(1024 * 1024));
      yield chunk("never delivered");
    })();
    const readTiming = async (): Promise<ReadOutcome<ChatTurnTiming | null>> =>
      readPresent(null);
    const response = run.produce(
      source,
      createChatTurnTimingDurability({
        log,
        getPhase: () => "running",
        isReleased: () => false,
        getTerminal: () => undefined,
        readTiming,
        // What a turn settles as when its stream ends before any outcome.
        finishSettlement: async () => {
          await run.failProduction("started");
        },
      }),
      HELD_TEST_STREAM_BINDING,
    );
    const delivered = (await response.text())
      .split("\n")
      .flatMap((line): unknown[] => {
        if (!line.startsWith("data: ")) {
          return [];
        }
        const event: unknown = JSON.parse(line.slice("data: ".length));
        return [event];
      });
    const explained = {
      type: EventType.RUN_ERROR,
      message: "turn_too_large",
      code: "ai_turn_too_large",
    };
    // The client reads the kind from the message (`aiErrorKindFromMessage`).
    expect(delivered.at(-1)).toMatchObject(explained);
    const stored = (await log.snapshot()).map(({ chunk: entry }) => entry);
    expect(stored.at(-1)).toMatchObject(explained);
    expect(await run.settled).toBe("stored");
    const [turn] = await testDb
      .select({
        status: chatTurns.status,
        failureCode: chatTurns.failureCode,
        failureRetryable: chatTurns.failureRetryable,
      })
      .from(chatTurns)
      .where(eq(chatTurns.id, seeded.execution.id));
    expect(turn).toEqual({
      status: "failed",
      failureCode: "persistence",
      failureRetryable: false,
    });
  });

  test("a run refused for its total size still stores its terminal error", async () => {
    const run = await seedRunningTurn();
    const log = logFor(run);
    expect(await log.append([chunk("first")])).toEqual(["1"]);
    // Fill the budget ordinary output may use, leaving the terminal reserve.
    await rawDb.transaction(async (tx) => {
      await tx
        .update(chatRunLogs)
        .set({ bytesUsed: BigInt(MAX_RUN_BYTES - 64 * 1024) })
        .where(eq(chatRunLogs.runId, run.runId));
    });
    const refused = await Result.tryPromise(
      async () => await log.append([chunk("over budget")]),
    );
    expect(
      refused.isErr() && ChatRunLogRefusedError.is(refused.error.cause)
        ? refused.error.cause.reason
        : null,
    ).toBe("run-too-large");
    const terminal = {
      type: EventType.RUN_ERROR,
      message: "Chat run log exceeds its size limit",
    } as const satisfies StreamChunk;
    expect(await log.append([terminal])).toEqual(["2"]);
    await log.close();
    expect(
      (await log.snapshot()).map(({ chunk: entry }) => entry.type),
    ).toEqual([EventType.CUSTOM, EventType.RUN_ERROR]);
  });

  test("only a failure of unknown outcome holds the log for its batch", async () => {
    const run = await seedRunningTurn();
    let injectFailure = false;
    const flakyDb: ScopedDb = async (fn) => {
      if (injectFailure) {
        injectFailure = false;
        throw new Error("injected connection loss");
      }
      return await scopedDbA(fn);
    };
    const log = logFor(run, flakyDb);
    injectFailure = true;
    expect(await rejectionMessage(log.append([chunk("ambiguous")]))).toBe(
      "injected connection loss",
    );
    // The ambiguous batch may have committed: only its own retry may append.
    expect(await rejectionMessage(log.append([chunk("other")]))).toContain(
      "awaiting retry",
    );
    expect(await log.append([chunk("ambiguous")])).toEqual(["1"]);
    // A refusal is known not to be stored and never holds the log.
    expect(
      await rejectionMessage(log.append([chunk("x".repeat(1024 * 1024))])),
    ).toBe("Chat run log chunk exceeds its size limit");
    expect(await log.append([chunk("after refusal")])).toEqual(["2"]);
    await log.close();
  });

  test("sweep closes an open log whose turn is no longer running", async () => {
    const run = await seedRunningTurn();
    const log = logFor(run);
    await log.append([chunk("abandoned")]);
    await withChatRunPings(
      async (pings) =>
        await scopedDbA(
          async (tx) =>
            await settleChatTurnOnTx({
              pings,
              assistantMessageId: null,
              execution: run.execution,
              outcome: USER_STOP_OUTCOME,
              tx,
            }),
        ),
    );
    // Simulate an orphaned header while preserving the settled turn contract.
    await rawDb.transaction(async (tx) => {
      await tx
        .update(chatRunLogs)
        .set({ closedAt: null })
        .where(eq(chatRunLogs.runId, run.runId));
    });
    const [openHeader] = await testDb
      .select({ closedAt: chatRunLogs.closedAt })
      .from(chatRunLogs)
      .where(eq(chatRunLogs.runId, run.runId));
    expect(openHeader?.closedAt).toBeNull();
    const result = await sweepClosedChatRunLogs(rawDb);
    expect(result.logsClosed).toBeGreaterThanOrEqual(1);
    const [header] = await testDb
      .select({ closedAt: chatRunLogs.closedAt })
      .from(chatRunLogs)
      .where(eq(chatRunLogs.runId, run.runId));
    expect(header?.closedAt).toBeInstanceOf(Date);
  });

  test("sweep caps entry deletion and drains an expired log across batches", async () => {
    const expiredRun = await seedRunningTurn();
    const recentRun = await seedRunningTurn();
    const expired = logFor(expiredRun);
    const recent = logFor(recentRun);
    await expired.append(
      Array.from({ length: 70 }, (_, index) => chunk(`expired ${index}`)),
    );
    await expired.close();
    await recent.close();
    await rawDb.transaction(async (tx) => {
      await tx
        .update(chatRunLogs)
        .set({ closedAt: sql`now() - interval '16 minutes'` })
        .where(eq(chatRunLogs.runId, expiredRun.runId));
    });
    // Each call removes at most 64 entry rows and leaves the header until empty.
    const firstBatch = await sweepClosedChatRunLogs(rawDb);
    expect(firstBatch.entriesDeleted).toBe(64);
    const [expiredHeader] = await testDb
      .select()
      .from(chatRunLogs)
      .where(eq(chatRunLogs.runId, expiredRun.runId));
    expect(expiredHeader).toBeDefined();
    const remainingEntries = await testDb
      .select({ seq: chatRunLogEntries.seq })
      .from(chatRunLogEntries)
      .where(eq(chatRunLogEntries.runId, expiredRun.runId));
    expect(remainingEntries).toHaveLength(6);
    const secondBatch = await sweepClosedChatRunLogs(rawDb);
    expect(secondBatch.entriesDeleted).toBe(6);
    expect(secondBatch.logsDeleted).toBe(1);
    const [deletedHeader] = await testDb
      .select()
      .from(chatRunLogs)
      .where(eq(chatRunLogs.runId, expiredRun.runId));
    const [recentHeader] = await testDb
      .select()
      .from(chatRunLogs)
      .where(eq(chatRunLogs.runId, recentRun.runId));
    expect(deletedHeader).toBeUndefined();
    expect(recentHeader).toBeDefined();
  });
});
