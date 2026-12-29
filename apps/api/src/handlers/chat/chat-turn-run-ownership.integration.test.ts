import { EventType, memoryStream, RUN_CANCEL_REASON } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { setImmediate } from "node:timers/promises";

import { waitForExternalState } from "@stll/property-testing/external-state";
import { rejectionOf } from "@stll/property-testing/rejection";
import {
  deferred,
  settledWithin,
  waitForAbort,
  WaitTimeoutError,
} from "@stll/test-kit";

import { member } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatThreads,
  chatTurns,
  workspaceMembers,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import {
  bindChatTurnRunId,
  CHAT_TURN_RUN_LEASE_MS,
  claimChatTurnForExecution,
  createChatTurnAcceptance,
  insertChatTurnAcceptanceOnTx,
  isChatTurnRunIdTaken,
  OWNER_LOST_OUTCOME,
  reapOwnerlessChatTurnOnTx,
  settleChatTurnOnTx,
  startChatTurnRun,
} from "@/api/handlers/chat/chat-turn-persistence";
import type { ChatTurnExecution } from "@/api/handlers/chat/chat-turn-persistence";
import {
  ChatTurnOwnership,
  ChatTurnRun,
} from "@/api/handlers/chat/chat-turn-run";
import type { ChatTurnStoredSettlement } from "@/api/handlers/chat/chat-turn-run";
import { CHAT_TURN_OWNER_LOST_REASON } from "@/api/handlers/chat/chat-turn-run-cut";
import type { ChatTurnOutcome } from "@/api/handlers/chat/types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import type { MemberRole } from "@/api/lib/member-roles";
import { buildWireSnapshot } from "@/api/tests/helpers/chat-fixtures";
import { HELD_TEST_STREAM_BINDING } from "@/api/tests/helpers/sse-stream-binding";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// A producing run holds its turn by a heartbeat lease. It renews the lease,
// stops producing once the turn is no longer its own, and on shutdown stores
// what it has as `owner-lost`. A run id names one turn in its organization.

let testDb: TestDatabase;
let ids: TestIds;
let safeDb: SafeDb;
/** Another member of the same organization, who cannot read the first's turns. */
let otherMember: Member;
const seededThreadIds: SafeId<"chatThread">[] = [];

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  safeDb = toSafeDbMock(
    driverScopedDb(createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1)),
  );
  otherMember = {
    safeDb: toSafeDbMock(
      driverScopedDb(createScopedDb(testDb, [ids.wsA2], ids.orgA, ids.userA2)),
    ),
    userId: ids.userA2,
    workspaceId: ids.wsA2,
  };
});

afterAll(async () => {
  if (seededThreadIds.length > 0) {
    await testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreadIds));
  }
  await releaseRlsFixture();
});

const unwrap = <T>(result: Result<T, unknown>): T =>
  Result.isError(result)
    ? panic("Unexpected failure", result.error)
    : result.value;

const noAudit: AuditRecorder = async () => {
  await Promise.resolve();
};

type Member = {
  safeDb: SafeDb;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

const seedRunningTurn = async (other?: Member) => {
  const as = other ?? { safeDb, userId: ids.userA1, workspaceId: ids.wsA1 };
  const threadId = toSafeId<"chatThread">(Bun.randomUUIDv7());
  const userMessageId = toSafeId<"chatMessage">(Bun.randomUUIDv7());
  seededThreadIds.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Run ownership test",
    userId: as.userId,
    workspaceId: as.workspaceId,
  });
  const acceptance = createChatTurnAcceptance({
    source: { type: "member" },
    organizationId: ids.orgA,
    threadId,
    userId: as.userId,
    userMessageId,
    workspaceId: as.workspaceId,
  });
  unwrap(
    await withChatRunPings(
      async (pings) =>
        await as.safeDb(async (tx) => {
          await tx.insert(chatMessages).values({
            content: toPersistedChatMessageContentV3({
              data: [{ content: "Draft it", type: "text" }],
            }),
            id: userMessageId,
            role: "user",
            threadId,
            userId: as.userId,
            workspaceId: as.workspaceId,
          });
          await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx });
        }),
    ),
  );
  const execution = unwrap(
    await claimChatTurnForExecution({
      acceptedTurnId: acceptance.id,
      incomingMessageId: userMessageId,
      incomingMessageRole: "user",
      organizationId: ids.orgA,
      safeDb: as.safeDb,
      threadId,
      userId: as.userId,
      workspaceId: as.workspaceId,
    }),
  );
  return {
    execution: execution ?? panic("Expected the accepted turn to be claimed"),
    threadId,
  };
};

const readTurn = async (turnId: SafeId<"chatTurn">) =>
  (await testDb.query.chatTurns.findFirst({ where: { id: { eq: turnId } } })) ??
  panic("Expected the turn row");

/** How a cut-short run ends: `streamChat` maps its abort reason the same. */
const cutShortOutcome = (reason: unknown): ChatTurnOutcome =>
  reason === CHAT_TURN_OWNER_LOST_REASON
    ? OWNER_LOST_OUTCOME
    : { reason: "client-disconnected", type: "interrupted" };

/**
 * A run that settles after an abort or after its finite chunk source ends.
 * `stored` says how that settlement went.
 */
const produceUntilCut = ({
  chunks,
  end = "on-abort",
  execution,
  heartbeat,
  ownerDb = safeDb,
  ownership = new ChatTurnOwnership(),
  persist,
  onDeliveryStalled,
  threadId,
}: {
  chunks?: AsyncIterable<StreamChunk>;
  end?: "on-abort" | "after-chunks";
  execution: ChatTurnExecution;
  heartbeat: {
    accessTimeoutMs?: number;
    intervalMs: number;
    renewEvery: number;
  };
  /** The database the run's heartbeat reads its turn through. */
  ownerDb?: SafeDb;
  ownership?: ChatTurnOwnership;
  /** Stores the cut; the turn's own settlement by default. */
  persist?: () => Promise<ChatTurnStoredSettlement>;
  onDeliveryStalled?: () => void;
  threadId: SafeId<"chatThread">;
}) => {
  const run = new ChatTurnRun({
    connectors: undefined,
    bound: { type: "provider-deadline", deadlineMs: 60_000 },
    mode: "raw",
    heartbeat,
    ownership,
    onDeliveryStalled,
    owner: {
      sender: { organizationId: ids.orgA, role: "member" },
      flushSearchRepairs: async () => await Promise.resolve(),
      execution,
      owningAssistantMessage: undefined,
      recordAuditEvent: noAudit,
      safeDb: ownerDb,
      threadId,
      userId: ids.userA1,
      workspaceId: ids.wsA1,
    },
  });
  const stored: { settlement?: string } = {};
  const { signal } = run.control.abortController;
  const output = async function* (): AsyncGenerator<StreamChunk> {
    if (chunks !== undefined) {
      yield* chunks;
    }
    let outcome: ChatTurnOutcome;
    switch (end) {
      case "on-abort":
        if (!signal.aborted) {
          await new Promise((resolve) => {
            signal.addEventListener("abort", resolve, { once: true });
          });
        }
        outcome = cutShortOutcome(signal.reason);
        break;
      case "after-chunks":
        outcome = { type: "completed" };
        break;
      default:
        end satisfies never;
        panic(`Unknown run end: ${String(end)}`);
    }
    await run.settle(
      persist ??
        (async () => {
          const settlement = unwrap(
            await withChatRunPings(
              async (pings) =>
                await safeDb(async (tx) => {
                  const assistantMessageId =
                    outcome.type === "completed"
                      ? toSafeId<"chatMessage">(Bun.randomUUIDv7())
                      : null;
                  if (assistantMessageId !== null) {
                    await tx.insert(chatMessages).values({
                      content: toPersistedChatMessageContentV3({
                        data: [{ content: "Done", type: "text" }],
                        metadata: { turnOutcome: outcome },
                      }),
                      id: assistantMessageId,
                      role: "assistant",
                      threadId,
                      userId: ids.userA1,
                      workspaceId: ids.wsA1,
                    });
                  }
                  return await settleChatTurnOnTx({
                    pings,
                    assistantMessageId,
                    execution,
                    outcome,
                    tx,
                  });
                }),
            ),
          );
          stored.settlement = settlement;
          return settlement === "not-owned"
            ? { type: "not-owned" }
            : { type: "stored", outcome };
        }),
    );
  };
  const response = run.produce(
    output(),
    memoryStream({ runId: Bun.randomUUIDv7() }),
    HELD_TEST_STREAM_BINDING,
  );
  return { response, run, stored };
};

const expireLease = async (turnId: SafeId<"chatTurn">) => {
  await testDb
    .update(chatTurns)
    .set({
      leaseExpiresAt: sql`${chatTurns.createdAt} + interval '1 millisecond'`,
    })
    .where(eq(chatTurns.id, turnId));
};

describe("a producing run", () => {
  test("ends a stalled provider when durable production fails", async () => {
    const { execution, threadId } = await seedRunningTurn();
    const stalled = Promise.withResolvers<undefined>();
    const closed = Promise.withResolvers<undefined>();
    const run = new ChatTurnRun({
      connectors: undefined,
      bound: { type: "provider-deadline", deadlineMs: 60_000 },
      mode: "raw",
      owner: {
        sender: { organizationId: ids.orgA, role: "member" },
        flushSearchRepairs: async () => await Promise.resolve(),
        execution,
        owningAssistantMessage: undefined,
        recordAuditEvent: noAudit,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      },
    });
    const { signal } = run.control.abortController;
    const output = async function* (): AsyncGenerator<StreamChunk> {
      try {
        stalled.resolve(undefined);
        await new Promise((resolve) => {
          signal.addEventListener("abort", resolve, { once: true });
        });
        yield* [];
      } finally {
        closed.resolve(undefined);
      }
    };
    const response = run.produce(
      output(),
      memoryStream({ runId: Bun.randomUUIDv7() }),
      HELD_TEST_STREAM_BINDING,
    );
    try {
      await stalled.promise;
      await run.failProduction("started");
      expect(signal.aborted).toBe(true);
      await closed.promise;
      expect(await run.settled).toBe("stored");
      expect((await readTurn(execution.id)).status).toBe("failed");
    } finally {
      run.control.abortController.abort();
      await response.text();
    }
  });

  test("delivers a large snapshot over HTTP to a continuously reading client", async () => {
    const { execution, threadId } = await seedRunningTurn();
    const snapshot = buildWireSnapshot([
      {
        id: "large-history",
        role: "assistant",
        content: "x".repeat(8 * 1024 * 1024),
      },
    ]);
    const encodedSnapshot = JSON.stringify(snapshot);
    expect(
      new TextEncoder().encode(encodedSnapshot).byteLength,
    ).toBeGreaterThan(1024 * 1024);
    const clientConnected = Promise.withResolvers<undefined>();
    const chunks = async function* (): AsyncGenerator<StreamChunk> {
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "http-connected",
        delta: "connected",
      };
      // The initial event flushes HTTP headers before the large event starts.
      await clientConnected.promise;
      yield snapshot;
    };
    const { response, run } = produceUntilCut({
      chunks: chunks(),
      end: "after-chunks",
      execution,
      threadId,
      heartbeat: { intervalMs: 5000, renewEvery: 4 },
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => response,
    });
    try {
      const client = await fetch(server.url, {
        signal: AbortSignal.timeout(10_000),
      });
      const body = client.body ?? panic("Expected HTTP turn delivery");
      const decoder = new TextDecoder();
      const delivered: string[] = [];
      clientConnected.resolve(undefined);
      for await (const chunk of body) {
        delivered.push(decoder.decode(chunk, { stream: true }));
        // Real socket progress must continue between reads, even for a slower viewer.
        await setImmediate();
      }
      delivered.push(decoder.decode());
      expect(delivered.join("")).toContain(encodedSnapshot);
      expect(await run.settled).toBe("stored");
      expect(run.control.abortController.signal.aborted).toBe(false);
      expect((await readTurn(execution.id)).status).toBe("completed");
    } finally {
      clientConnected.resolve(undefined);
      await server.stop(true);
      await run.stop();
    }
  }, 15_000);

  test("fails a stalled HTTP reader while preserving the completed turn", async () => {
    const { execution, threadId } = await seedRunningTurn();
    const clientConnected = Promise.withResolvers<undefined>();
    const deliveryStalled = deferred();
    const snapshot = buildWireSnapshot([
      {
        id: "stalled-http-history",
        role: "assistant",
        content: "x".repeat(32 * 1024 * 1024),
      },
    ]);
    const chunks = async function* (): AsyncGenerator<StreamChunk> {
      yield {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "stalled-http-connected",
        delta: "connected",
      };
      await clientConnected.promise;
      yield snapshot;
    };
    const { response, run } = produceUntilCut({
      chunks: chunks(),
      end: "after-chunks",
      execution,
      threadId,
      heartbeat: { intervalMs: 5000, renewEvery: 4 },
      onDeliveryStalled: deliveryStalled.resolve,
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => response,
    });
    const firstBytes = Promise.withResolvers<undefined>();
    const closed = Promise.withResolvers<undefined>();
    const wire: string[] = [];
    const networkErrors: string[] = [];
    const socket = await Bun.connect({
      hostname: "127.0.0.1",
      port: server.port ?? panic("Expected a TCP server port"),
      socket: {
        data: (connection, data) => {
          wire.push(data.toString());
          if (wire.length === 1) {
            // Pause native socket reads, rather than a buffered fetch body.
            connection.pause();
            firstBytes.resolve(undefined);
          }
        },
        error: (_connection, error) => {
          networkErrors.push(error.message);
        },
        close: () => closed.resolve(undefined),
        open: (connection) => {
          connection.write(
            "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
          );
        },
      },
    });
    try {
      await firstBytes.promise;
      clientConnected.resolve(undefined);
      await deliveryStalled.promise;
      expect(await run.settled).toBe("stored");
      socket.resume();
      // Bun can leave a failed chunked socket open until client cancellation.
      // Collect its buffered prefix without waiting for that close handshake.
      await settledWithin(closed.promise, {
        description: "stalled HTTP socket to close",
        timeoutMs: 200, // timeout: bounded window collecting buffered prefix without waiting for close handshake
      }).catch((error: unknown) => {
        if (error instanceof WaitTimeoutError) {
          return;
        }
        throw error;
      });
      const delivered = wire.join("");
      expect(delivered).toContain("HTTP/1.1 200");
      expect(delivered).toContain("connected");
      expect(delivered.length).toBeLessThan(JSON.stringify(snapshot).length);
      // A failed chunked response must not claim a complete HTTP body.
      expect(delivered.endsWith("\r\n0\r\n\r\n")).toBe(false);
      expect(networkErrors.every((message) => /reset/iu.test(message))).toBe(
        true,
      );
      expect(run.control.abortController.signal.aborted).toBe(false);
      expect((await readTurn(execution.id)).status).toBe("completed");
    } finally {
      clientConnected.resolve(undefined);
      socket.terminate();
      await server.stop(true);
      await run.stop();
    }
  }, 15_000);

  test("bounds an unread delivery without indefinitely pausing its owned producer", async () => {
    const { execution, threadId } = await seedRunningTurn();
    const drained = Promise.withResolvers<undefined>();
    const chunks = async function* (): AsyncGenerator<StreamChunk> {
      // Cross the SDK durability batch boundary before the producer settles.
      for (let index = 0; index < 40; index += 1) {
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "buffer-test",
          delta: "x".repeat(60_000),
        };
      }
      drained.resolve(undefined);
    };
    const { response, run } = produceUntilCut({
      chunks: chunks(),
      execution,
      threadId,
      heartbeat: { intervalMs: 5000, renewEvery: 4 },
    });
    try {
      await drained.promise;
      expect(run.control.abortController.signal.aborted).toBe(false);
      expect(await rejectionOf(response.text())).toMatchObject({
        message: expect.stringContaining("Chat delivery exceeded its buffer"),
      });
    } finally {
      await run.stop();
    }
    expect((await readTurn(execution.id)).status).toBe("interrupted");
  }, 15_000);

  test("an overflowing delivery preserves a naturally completed turn", async () => {
    const { execution, threadId } = await seedRunningTurn();
    const chunks = async function* (): AsyncGenerator<StreamChunk> {
      // Cross the SDK durability batch boundary before the producer settles.
      for (let index = 0; index < 40; index += 1) {
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "completed-buffer-test",
          delta: "x".repeat(60_000),
        };
      }
    };
    const { response, run } = produceUntilCut({
      chunks: chunks(),
      end: "after-chunks",
      execution,
      threadId,
      heartbeat: { intervalMs: 5000, renewEvery: 4 },
    });
    try {
      expect(await run.settled).toBe("stored");
      expect(run.control.abortController.signal.aborted).toBe(false);
      expect(await rejectionOf(response.text())).toMatchObject({
        message: expect.stringContaining("Chat delivery exceeded its buffer"),
      });
      expect((await readTurn(execution.id)).status).toBe("completed");
    } finally {
      await run.stop();
    }
  }, 15_000);

  test("cancelling queued delivery after EOF preserves the completed turn", async () => {
    const { execution, threadId } = await seedRunningTurn();
    const chunks = async function* (): AsyncGenerator<StreamChunk> {
      for (let index = 0; index < 3; index += 1) {
        yield {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "queued-eof-test",
          delta: "queued",
        };
      }
    };
    const { response, run } = produceUntilCut({
      chunks: chunks(),
      end: "after-chunks",
      execution,
      threadId,
      heartbeat: { intervalMs: 5000, renewEvery: 4 },
    });
    try {
      expect(await run.settled).toBe("stored");
      // Let the transport's pending iterator read observe EOF after settlement.
      await setImmediate();
      const body = response.body ?? panic("Expected queued turn delivery");
      await body.cancel();
      expect(run.control.abortController.signal.aborted).toBe(false);
      expect((await readTurn(execution.id)).status).toBe("completed");
    } finally {
      await run.stop();
    }
  });

  test("keeps its turn by renewing the lease on its heartbeat", async () => {
    const { execution, threadId } = await seedRunningTurn();
    await expireLease(execution.id);
    const { response, run } = produceUntilCut({
      execution,
      heartbeat: { intervalMs: 5, renewEvery: 2 },
      threadId,
    });
    await waitForExternalState({
      description: "the heartbeat renews the lease past now",
      intervalMs: 5,
      read: async () => {
        const { leaseExpiresAt } = await readTurn(execution.id);
        return leaseExpiresAt !== null && leaseExpiresAt > new Date();
      },
      // The reaper below decides the outcome either way.
      onTimeout: () => undefined,
    });
    // Renewed past now: the reaper leaves a live owner's turn alone.
    unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(
            async (tx) =>
              await reapOwnerlessChatTurnOnTx({ pings, threadId, tx }),
          ),
      ),
    );
    expect((await readTurn(execution.id)).status).toBe("running");
    await run.stop();
    await response.body?.cancel();
  });

  test("stops producing once its turn is no longer its own, leaving the reaper's outcome", async () => {
    const { execution, threadId } = await seedRunningTurn();
    // Renewing only rarely, so the reaper finds the lease expired first.
    const { response, run, stored } = produceUntilCut({
      execution,
      heartbeat: { intervalMs: 5, renewEvery: 1000 },
      threadId,
    });
    await expireLease(execution.id);
    unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(
            async (tx) =>
              await reapOwnerlessChatTurnOnTx({ pings, threadId, tx }),
          ),
      ),
    );

    await run.settled;
    expect(run.control.abortController.signal.reason).toBe(
      CHAT_TURN_OWNER_LOST_REASON,
    );
    // The former owner's own settlement is fenced off.
    expect(stored.settlement).toBe("not-owned");
    expect(await readTurn(execution.id)).toMatchObject({
      executionId: null,
      interruptionReason: "owner-lost",
      status: "interrupted",
    });
    await response.body?.cancel();
  });

  test("is not cut short by its own settlement", async () => {
    const { execution, threadId } = await seedRunningTurn();
    const run = new ChatTurnRun({
      connectors: undefined,
      bound: { type: "provider-deadline", deadlineMs: 60_000 },
      mode: "raw",
      heartbeat: { intervalMs: 1, renewEvery: 1 },
      owner: {
        sender: { organizationId: ids.orgA, role: "member" },
        flushSearchRepairs: async () => await Promise.resolve(),
        execution,
        owningAssistantMessage: undefined,
        recordAuditEvent: noAudit,
        safeDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      },
    });
    const output = async function* (): AsyncGenerator<StreamChunk> {
      await run.settle(async () => {
        unwrap(
          await withChatRunPings(
            async (pings) =>
              await safeDb(
                async (tx) =>
                  await settleChatTurnOnTx({
                    pings,
                    assistantMessageId: null,
                    execution,
                    outcome: {
                      reason: "client-disconnected",
                      type: "interrupted",
                    },
                    tx,
                  }),
              ),
          ),
        );
        // The turn is no longer running while the settlement finishes: a
        // beat now would read it as lost.
        expect(
          await rejectionOf(
            settledWithin(waitForAbort(run.control.abortController.signal), {
              description: "run abort during own settlement",
              timeoutMs: 30, // timeout: bounded window asserting own settlement is not aborted by heartbeat
            }),
          ),
        ).toBeInstanceOf(WaitTimeoutError);
        return {
          type: "stored",
          outcome: { reason: "client-disconnected", type: "interrupted" },
        };
      });
      yield* [];
    };
    const response = run.produce(
      output(),
      memoryStream({ runId: Bun.randomUUIDv7() }),
      HELD_TEST_STREAM_BINDING,
    );
    await response.text();

    expect(run.control.abortController.signal.aborted).toBe(false);
  });

  test("stores what it has as owner-lost when its process gives up its turns", async () => {
    const { execution, threadId } = await seedRunningTurn();
    const ownership = new ChatTurnOwnership();
    const { response, stored } = produceUntilCut({
      execution,
      heartbeat: { intervalMs: 60_000, renewEvery: 4 },
      ownership,
      threadId,
    });

    expect(await ownership.relinquish({ type: "end" })).toBe("stored");

    expect(stored.settlement).toBe("settled");
    expect(await readTurn(execution.id)).toMatchObject({
      interruptionReason: "owner-lost",
      status: "interrupted",
    });
    await response.body?.cancel();
  });

  test("gives a turn still in preflight the short lease, and cuts short the run it starts", async () => {
    const claimedAfter = Date.now();
    const { execution, threadId } = await seedRunningTurn();
    const ownership = new ChatTurnOwnership();
    const releaseClaim = ownership.holdClaim({ execution, safeDb });
    // The claim's lease covers preflight: well past the run lease.
    const claimedLease = (await readTurn(execution.id)).leaseExpiresAt;
    expect(claimedLease?.getTime() ?? 0).toBeGreaterThan(
      claimedAfter + CHAT_TURN_RUN_LEASE_MS * 2,
    );

    const relinquished = ownership.relinquish({ type: "end" });
    await waitForExternalState({
      description: "the relinquished claim shortens the lease",
      intervalMs: 5,
      read: async () => {
        const { leaseExpiresAt } = await readTurn(execution.id);
        return (
          (leaseExpiresAt?.getTime() ?? 0) < (claimedLease?.getTime() ?? 0)
        );
      },
      // The assertion below reports a lease that stayed long.
      onTimeout: () => undefined,
    });
    expect(
      (await readTurn(execution.id)).leaseExpiresAt?.getTime() ?? 0,
    ).toBeLessThanOrEqual(Date.now() + CHAT_TURN_RUN_LEASE_MS);

    // The send hands its turn to a run, as `startRun` does: run first.
    const { response, run } = produceUntilCut({
      execution,
      heartbeat: { intervalMs: 60_000, renewEvery: 4 },
      ownership,
      threadId,
    });
    releaseClaim();

    expect(await relinquished).toBe("stored");
    expect(run.control.abortController.signal.reason).toBe(
      CHAT_TURN_OWNER_LOST_REASON,
    );
    expect(await readTurn(execution.id)).toMatchObject({
      interruptionReason: "owner-lost",
      status: "interrupted",
    });
    await response.body?.cancel();
  });

  test("is over only once a beat still reading its turn is done", async () => {
    const { execution, threadId } = await seedRunningTurn();
    const ownership = new ChatTurnOwnership();
    const beatStarted = Promise.withResolvers<undefined>();
    const beatMayFinish = Promise.withResolvers<undefined>();
    // The heartbeat's reads wait here: a beat is in flight until let go.
    const heldDb: SafeDb = async (callback, retry) => {
      beatStarted.resolve(undefined);
      await beatMayFinish.promise;
      return await safeDb(callback, retry);
    };
    const { response, run } = produceUntilCut({
      execution,
      heartbeat: { intervalMs: 1, renewEvery: 1000 },
      ownerDb: heldDb,
      ownership,
      threadId,
    });
    await beatStarted.promise;

    const relinquished = ownership.relinquish({ type: "end" });
    let over = false;
    const settled = run.settled.then((end) => {
      over = true;
      return end;
    });
    // The run stored its outcome, but a beat still reads its turn.
    expect(
      await rejectionOf(
        settledWithin(settled, {
          description: "run to settle while heartbeat reads turn",
          timeoutMs: 40, // timeout: bounded window asserting run waits for in-flight heartbeat
        }),
      ),
    ).toBeInstanceOf(WaitTimeoutError);
    expect((await readTurn(execution.id)).status).toBe("interrupted");
    expect(over).toBe(false);

    beatMayFinish.resolve(undefined);
    expect(await settled).toBe("stored");
    expect(await relinquished).toBe("stored");
    await response.body?.cancel();
  });

  test("gives up its turns only once a run that settled on its own is done reading its turn", async () => {
    const { execution, threadId } = await seedRunningTurn();
    const ownership = new ChatTurnOwnership();
    const beatStarted = Promise.withResolvers<undefined>();
    const beatMayFinish = Promise.withResolvers<undefined>();
    const heldDb: SafeDb = async (callback, retry) => {
      beatStarted.resolve(undefined);
      await beatMayFinish.promise;
      return await safeDb(callback, retry);
    };
    const run = new ChatTurnRun({
      connectors: undefined,
      bound: { type: "provider-deadline", deadlineMs: 60_000 },
      mode: "raw",
      heartbeat: { intervalMs: 1, renewEvery: 1000 },
      ownership,
      owner: {
        sender: { organizationId: ids.orgA, role: "member" },
        flushSearchRepairs: async () => await Promise.resolve(),
        execution,
        owningAssistantMessage: undefined,
        recordAuditEvent: noAudit,
        safeDb: heldDb,
        threadId,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      },
    });
    // The run settles on its own while a beat is still reading its turn.
    const output = async function* (): AsyncGenerator<StreamChunk> {
      await beatStarted.promise;
      await run.settle(async () => {
        unwrap(
          await withChatRunPings(
            async (pings) =>
              await safeDb(
                async (tx) =>
                  await settleChatTurnOnTx({
                    pings,
                    assistantMessageId: null,
                    execution,
                    outcome: {
                      reason: "client-disconnected",
                      type: "interrupted",
                    },
                    tx,
                  }),
              ),
          ),
        );
        return {
          type: "stored",
          outcome: { reason: "client-disconnected", type: "interrupted" },
        };
      });
      yield* [];
    };
    await run
      .produce(
        output(),
        memoryStream({ runId: Bun.randomUUIDv7() }),
        HELD_TEST_STREAM_BINDING,
      )
      .text();
    expect(ownership.run(execution.executionId)).toBeUndefined();

    // Giving up the process's turns from here still waits for that beat.
    let relinquishedWith: string | undefined;
    const relinquished = ownership.relinquish({ type: "end" }).then((end) => {
      relinquishedWith = end;
      return end;
    });
    expect(
      await rejectionOf(
        settledWithin(relinquished, {
          description: "ownership to relinquish while heartbeat reads turn",
          timeoutMs: 40, // timeout: bounded window asserting relinquish waits for in-flight heartbeat
        }),
      ),
    ).toBeInstanceOf(WaitTimeoutError);
    expect(relinquishedWith).toBeUndefined();

    beatMayFinish.resolve(undefined);
    expect(await relinquished).toBe("stored");
    expect(await run.settled).toBe("stored");
  });

  test("gives up its turns only once the work they left running is done", async () => {
    const { execution, threadId } = await seedRunningTurn();
    const ownership = new ChatTurnOwnership();
    const { response, run } = produceUntilCut({
      execution,
      heartbeat: { intervalMs: 60_000, renewEvery: 4 },
      ownership,
      threadId,
    });
    const followUpMayFinish = Promise.withResolvers<undefined>();
    let followUpDone = false;
    const followUp = run.followUp(
      followUpMayFinish.promise.finally(() => {
        followUpDone = true;
      }),
    );

    let relinquishedWith: string | undefined;
    const relinquished = ownership.relinquish({ type: "end" }).then((end) => {
      relinquishedWith = end;
      return end;
    });
    expect(await run.settled).toBe("stored");
    expect(
      await rejectionOf(
        settledWithin(relinquished, {
          description: "ownership to relinquish while follow-up is running",
          timeoutMs: 40, // timeout: bounded window asserting relinquish waits for follow-up work
        }),
      ),
    ).toBeInstanceOf(WaitTimeoutError);
    expect(relinquishedWith).toBeUndefined();

    followUpMayFinish.resolve(undefined);
    await relinquished;
    expect(followUpDone).toBe(true);
    await followUp;
    expect(relinquishedWith).toBe("stored");
    await response.body?.cancel();
  });

  test("reports a run that could not store its outcome", async () => {
    const { execution, threadId } = await seedRunningTurn();
    const ownership = new ChatTurnOwnership();
    const { response } = produceUntilCut({
      execution,
      heartbeat: { intervalMs: 60_000, renewEvery: 4 },
      ownership,
      persist: async () =>
        await Promise.reject(new Error("The database is unavailable")),
      threadId,
    });

    expect(await ownership.relinquish({ type: "end" })).toBe("unstored");
    await response.body?.cancel();
  });
});

describe("a producing run's sender", () => {
  const ofSender = () =>
    and(eq(member.organizationId, ids.orgA), eq(member.userId, ids.userA1));
  const inMatter = () =>
    and(
      eq(workspaceMembers.workspaceId, ids.wsA1),
      eq(workspaceMembers.userId, ids.userA1),
    );
  const setRole = async (role: MemberRole) => {
    await testDb.update(member).set({ role }).where(ofSender());
  };

  afterEach(async () => {
    await testDb
      .insert(member)
      .values({
        createdAt: new Date("2026-01-05T09:00:00.000Z"),
        id: ids.memberA1org,
        organizationId: ids.orgA,
        role: "member",
        userId: ids.userA1,
      })
      .onConflictDoNothing();
    await setRole("member");
    await testDb
      .insert(workspaceMembers)
      .values([
        {
          id: ids.memberA1wsA1,
          userId: ids.userA1,
          workspaceId: ids.wsA1,
        },
        {
          id: ids.memberA1wsA2,
          userId: ids.userA1,
          workspaceId: ids.wsA2,
        },
        {
          id: ids.memberA2wsA2,
          userId: ids.userA2,
          workspaceId: ids.wsA2,
        },
      ])
      .onConflictDoNothing();
  });

  /** A run and the looks it finished: each reads the turn, then the access. */
  const watchedRun = async ({
    accessTimeoutMs = 2000,
  }: { accessTimeoutMs?: number } = {}) => {
    const { execution, threadId } = await seedRunningTurn();
    let reads = 0;
    let accessReads: "answer" | "fail" | "hang" = "answer";
    let hangingLooks = 0;
    const released = Promise.withResolvers<undefined>();
    const ownerDb: SafeDb = async (callback, retry) => {
      const result = await safeDb(callback, retry);
      reads += 1;
      const value: unknown = Result.isOk(result) ? result.value : undefined;
      // Which of the two reads this was shows in its answer.
      if (value !== "kept" && value !== "ended") {
        return result;
      }
      switch (accessReads) {
        case "answer":
          return result;
        case "fail":
          return Result.err(
            new DatabaseError({ message: "The database is away" }),
          );
        case "hang":
          hangingLooks += 1;
          await released.promise;
          return await safeDb(callback, retry);
        default:
          accessReads satisfies never;
          return panic("Unknown access read");
      }
    };
    const { response, run } = produceUntilCut({
      execution,
      heartbeat: { accessTimeoutMs, intervalMs: 5, renewEvery: 3 },
      ownerDb,
      threadId,
    });
    const { signal } = run.control.abortController;
    return {
      execution,
      signal,
      setAccessReads: (next: "answer" | "fail" | "hang") => {
        accessReads = next;
      },
      hangingLooks: () => hangingLooks,
      answerHangingLook: () => {
        released.resolve(undefined);
      },
      /** Whether the run goes on after two whole looks from now. */
      staysAfterTwoLooks: async () => {
        const from = reads;
        await waitForExternalState({
          description: "the run looks twice more, or is cut short",
          intervalMs: 5,
          read: () => signal.aborted || reads >= from + 6,
        });
        return !signal.aborted;
      },
      stop: async () => {
        await run.stop();
        await response.body?.cancel();
      },
    };
  };

  test.each([
    {
      change: "leaves the organization",
      make: async () => {
        await testDb.delete(member).where(ofSender());
      },
    },
    {
      change: "is taken off the chat's matter",
      make: async () => {
        await testDb.delete(workspaceMembers).where(inMatter());
      },
    },
    {
      change: "gets a role that allows less",
      make: async () => {
        await setRole("intern");
      },
    },
  ])("ends the run as their own stop once it $change", async ({ make }) => {
    const watched = await watchedRun();
    try {
      expect(await watched.staysAfterTwoLooks()).toBe(true);
      await make();
      expect(await watched.staysAfterTwoLooks()).toBe(false);
      expect(watched.signal.reason).toBe(RUN_CANCEL_REASON);
    } finally {
      await watched.stop();
    }
  });

  test.each([
    {
      change: "another member is taken off a matter",
      make: async () => {
        await testDb
          .delete(workspaceMembers)
          .where(eq(workspaceMembers.id, ids.memberA2wsA2));
      },
    },
    {
      change: "they get a role that allows more",
      make: async () => {
        await setRole("admin");
      },
    },
  ])("keeps the run while $change", async ({ make }) => {
    const watched = await watchedRun();
    try {
      await make();
      expect(await watched.staysAfterTwoLooks()).toBe(true);
    } finally {
      await watched.stop();
    }
  });

  test("keeps one look open while it gives no answer, renews the lease beside it, and ends the run on the late answer", async () => {
    const watched = await watchedRun({ accessTimeoutMs: 20 });
    try {
      watched.setAccessReads("hang");
      expect(await watched.staysAfterTwoLooks()).toBe(true);
      await expireLease(watched.execution.id);
      const expired = (await readTurn(watched.execution.id)).leaseExpiresAt;
      await waitForExternalState({
        description: "a beat after the hanging look renews the lease",
        intervalMs: 5,
        read: async () => {
          const { leaseExpiresAt } = await readTurn(watched.execution.id);
          return (leaseExpiresAt?.getTime() ?? 0) > (expired?.getTime() ?? 0);
        },
      });
      expect(watched.hangingLooks()).toBe(1);
      expect(watched.signal.aborted).toBe(false);

      await testDb.delete(member).where(ofSender());
      watched.answerHangingLook();
      expect(await watched.staysAfterTwoLooks()).toBe(false);
      expect(watched.signal.reason).toBe(RUN_CANCEL_REASON);
      // The late answer ended it, not a look of a later beat.
      expect(watched.hangingLooks()).toBe(1);
    } finally {
      await watched.stop();
    }
  });

  test("ends the run on an answer only, not on a look that failed", async () => {
    const watched = await watchedRun();
    try {
      watched.setAccessReads("fail");
      await testDb.delete(member).where(ofSender());
      expect(await watched.staysAfterTwoLooks()).toBe(true);
      watched.setAccessReads("answer");
      expect(await watched.staysAfterTwoLooks()).toBe(false);
      expect(watched.signal.reason).toBe(RUN_CANCEL_REASON);
    } finally {
      await watched.stop();
    }
  });
});

describe("a run id", () => {
  test("binding repeats for a live owner without changing its preflight expiry", async () => {
    const first = await seedRunningTurn();
    const second = await seedRunningTurn();
    const runId = `run-${Bun.randomUUIDv7()}`;
    const before = await readTurn(first.execution.id);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(
        unwrap(
          await bindChatTurnRunId({
            execution: first.execution,
            runId,
            safeDb,
          }),
        ),
      ).toBe("owned");
      const bound = await readTurn(first.execution.id);
      expect(bound.runId).toBe(runId);
      expect(bound.leaseExpiresAt).toEqual(before.leaseExpiresAt);
    }
    expect(
      unwrap(
        await bindChatTurnRunId({ execution: second.execution, runId, safeDb }),
      ),
    ).toBe("run-taken");
    unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(
            async (tx) =>
              await settleChatTurnOnTx({
                pings,
                assistantMessageId: null,
                execution: first.execution,
                outcome: { type: "interrupted", reason: "client-disconnected" },
                tx,
              }),
          ),
      ),
    );
    expect((await readTurn(first.execution.id)).runId).toBe(runId);
    expect(
      unwrap(
        await bindChatTurnRunId({ execution: second.execution, runId, safeDb }),
      ),
    ).toBe("run-taken");
    expect(
      unwrap(
        await bindChatTurnRunId({ execution: first.execution, runId, safeDb }),
      ),
    ).toBe("lost");
  });

  test("concurrent bindings give a run id to exactly one owned turn", async () => {
    const first = await seedRunningTurn();
    const second = await seedRunningTurn();
    const runId = `run-${Bun.randomUUIDv7()}`;
    const outcomes = await Promise.all(
      [first, second].map(async ({ execution }) =>
        unwrap(await bindChatTurnRunId({ execution, runId, safeDb })),
      ),
    );
    expect(outcomes.toSorted()).toEqual(["owned", "run-taken"]);
  });

  test("names one turn in its organization, and the turn keeps it once settled", async () => {
    const first = await seedRunningTurn();
    const second = await seedRunningTurn();
    const runId = `run-${Bun.randomUUIDv7()}`;

    expect(
      unwrap(
        await startChatTurnRun({
          execution: first.execution,
          runId,
          safeDb,
        }),
      ),
    ).toBe("owned");
    expect(
      unwrap(
        await isChatTurnRunIdTaken({
          execution: first.execution,
          runId,
          safeDb,
        }),
      ),
    ).toBe(false);
    expect(
      unwrap(
        await isChatTurnRunIdTaken({
          execution: second.execution,
          runId,
          safeDb,
        }),
      ),
    ).toBe(true);
    // Starting the same run again, as a retried dispatch would, keeps it.
    expect(
      unwrap(
        await startChatTurnRun({
          execution: first.execution,
          runId,
          safeDb,
        }),
      ),
    ).toBe("owned");
    expect(
      unwrap(
        await startChatTurnRun({
          execution: second.execution,
          runId,
          safeDb,
        }),
      ),
    ).toBe("run-taken");
    expect((await readTurn(second.execution.id)).runId).toBeNull();

    // A turn the caller cannot read holds its id just the same.
    const hidden = await seedRunningTurn(otherMember);
    expect(
      unwrap(
        await isChatTurnRunIdTaken({
          execution: hidden.execution,
          runId,
          safeDb: otherMember.safeDb,
        }),
      ),
    ).toBe(true);
    expect(
      unwrap(
        await startChatTurnRun({
          execution: hidden.execution,
          runId,
          safeDb: otherMember.safeDb,
        }),
      ),
    ).toBe("run-taken");

    unwrap(
      await withChatRunPings(
        async (pings) =>
          await safeDb(
            async (tx) =>
              await settleChatTurnOnTx({
                pings,
                assistantMessageId: null,
                execution: first.execution,
                outcome: OWNER_LOST_OUTCOME,
                tx,
              }),
          ),
      ),
    );
    expect(await readTurn(first.execution.id)).toMatchObject({
      runId,
      status: "interrupted",
    });
    // Settled, the turn still holds the id.
    expect(
      unwrap(
        await startChatTurnRun({
          execution: second.execution,
          runId,
          safeDb,
        }),
      ),
    ).toBe("run-taken");
  });
});
