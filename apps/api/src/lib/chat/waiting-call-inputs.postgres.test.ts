import { panic } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { dbClock } from "@stll/test-kit/db";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  accountExports,
  chatMessages,
  chatPlaceholderOrigins,
  chatThreadPlaceholders,
  chatThreads,
  chatTurns,
  legalHolds,
  mcpConnectors,
  mcpUserConnections,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { stopChatTurnOnTx } from "@/api/handlers/chat/chat-turn-persistence";
import deleteThread from "@/api/handlers/chat/threads/delete";
import { deleteChatThreadsAndFileLinks } from "@/api/lib/account-deletion-steps";
import { createSafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import {
  copyPlaceholderOriginsOnTx,
  readPlaceholderOriginsOnTx,
  storePlaceholderOriginsOnTx,
} from "@/api/lib/chat/placeholder-origins";
import {
  copyThreadPlaceholdersOnTx,
  storeThreadPlaceholders,
} from "@/api/lib/chat/thread-placeholders";
import {
  createWaitingCallInputs,
  readWaitingCallInput,
} from "@/api/lib/chat/waiting-call-inputs";
import { completeOrganizationDeletion } from "@/api/lib/organization-storage-teardown";
import { getPgErrorCode } from "@/api/lib/pg-error";
import {
  placeLegalHold,
  releaseLegalHold,
} from "@/api/lib/workspaces/legal-holds/lifecycle";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { openAccountDeletion } from "@/api/tests/helpers/account-deletion";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  holdOpen,
  isWaiting,
  openWork,
  someoneWaitsFor,
  waitUntilWaitingOrSettled,
} from "@/api/tests/helpers/open-work";
import type { GatedTestTransaction } from "@/api/tests/helpers/open-work";
import { seedReadyOrganizationAuditExport } from "@/api/tests/helpers/organization-audit-export";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: PostgreSQL sessions meet at each other's locks.
setDefaultTimeout(60_000);

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" &&
  databaseUrl !== undefined;

const CALL = { sourceKey: "source", toolCallId: "call-1" };
const SENT = { query: "Klára Hollensteiner" };

/** A running turn in a matter's chat, with one call that waits and one value a
 *  connected service returned. */
const seedChat = async (db: GatedTestDb, runningIn: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const matterId = createSafeId<"workspace">();
  const threadId = createSafeId<"chatThread">();
  const messageId = createSafeId<"chatMessage">();
  const connectorId = createSafeId<"mcpConnector">();
  const connectionId = createSafeId<"mcpUserConnection">();
  const execution = {
    executionId: Bun.randomUUIDv7(),
    id: createSafeId<"chatTurn">(),
  };
  await db.insert(user).values({
    id: userId,
    name: "Member",
    email: `${userId}@example.test`,
  });
  await db.insert(organization).values({
    id: organizationId,
    name: "Waiting calls",
    slug: organizationId,
    createdAt: dbClock.now(),
  });
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(member).values({
    createdAt: dbClock.now(),
    id: Bun.randomUUIDv7(),
    organizationId,
    role: "owner",
    userId,
  });
  await db.insert(workspaces).values({
    id: matterId,
    name: "Harbourline",
    organizationId,
    reference: matterId,
  });
  await db.insert(workspaceMembers).values({
    id: createSafeId<"workspaceMember">(),
    userId,
    workspaceId: matterId,
  });
  await db.insert(chatThreads).values({
    id: threadId,
    organizationId,
    title: "Calls",
    userId,
    workspaceId: matterId,
  });
  await db.insert(chatMessages).values({
    content: toPersistedChatMessageContentV3({
      data: [{ type: "text", content: "Enter it" }],
    }),
    id: messageId,
    role: "user",
    threadId,
    userId,
    workspaceId: matterId,
  });
  await db.insert(chatTurns).values({
    ...execution,
    leaseExpiresAt: sql`now() + interval '1 hour'`,
    organizationId,
    status: "running",
    threadId,
    userId,
    userMessageId: messageId,
    workspaceId: matterId,
  });
  await db.insert(mcpConnectors).values({
    authType: "none",
    description: "",
    displayName: "Registry",
    id: connectorId,
    organizationId,
    slug: `registry-${connectorId}`,
    url: "https://mcp.example.test",
  });
  await db.insert(mcpUserConnections).values({
    connectorId,
    id: connectionId,
    organizationId,
    status: "connected",
    userId,
  });
  const safeDb = createSafeDb(
    markRlsDatabase(runningIn),
    [matterId],
    organizationId,
    userId,
  );
  // The database gives placeholders to the thread's owner alone.
  (
    await safeDb(async (tx) => {
      await tx
        .insert(chatThreadPlaceholders)
        .values({ label: "PERSON", number: 1, original: SENT.query, threadId });
      await tx.insert(chatPlaceholderOrigins).values({
        connectionId,
        label: "PERSON",
        number: 1,
        sourceKey: CALL.sourceKey,
        threadId,
        value: SENT.query,
      });
    })
  ).unwrap();
  const inputs = createWaitingCallInputs({
    execution,
    organizationId,
    safeDb,
    shown: new Set(),
    threadId,
  });
  if ((await inputs.replace([{ ...CALL, input: SENT }])).unwrap() !== "kept") {
    panic("The seeded turn does not run");
  }

  const holdOf = {
    actorId: userId,
    organizationId,
    reason: "Proceedings",
    recordAuditEvent: auditRecorderDouble(),
    scope: { type: "matter", workspaceId: matterId },
  } as const;
  const place = async (tx: GatedTestTransaction) =>
    (await placeLegalHold({ ...holdOf, tx })).unwrap();
  return {
    connectionId,
    connectorId,
    endTurn: async (tx: Pick<GatedTestTransaction, "update">) => {
      await tx
        .update(chatTurns)
        .set({
          cancellationReason: "user-stop",
          executionId: null,
          leaseExpiresAt: null,
          settledAt: sql`now()`,
          status: "cancelled",
        })
        .where(eq(chatTurns.id, execution.id));
    },
    inputs,
    /** What is stored of the arguments, oldest first. */
    kept: async () =>
      (
        await db.execute<{ input_json: string | null }>(
          sql`SELECT input_json FROM chat_waiting_call_inputs WHERE thread_id = ${threadId} ORDER BY created_at, tool_call_id`,
        )
      ).map(({ input_json: input }) =>
        input === null ? null : (JSON.parse(input) as unknown),
      ),
    matterId,
    messageId,
    organizationId,
    origins: async () =>
      await db
        .select({ value: chatPlaceholderOrigins.value })
        .from(chatPlaceholderOrigins)
        .where(eq(chatPlaceholderOrigins.threadId, threadId)),
    place,
    placeAndCommit: async () =>
      await db.transaction(async (tx) => await place(tx)),
    release: async (holdId: Awaited<ReturnType<typeof place>>["id"]) => {
      await db.transaction(async (tx) =>
        (await releaseLegalHold({ ...holdOf, holdId, tx })).unwrap(),
      );
    },
    remove: async () => {
      await db
        .delete(legalHolds)
        .where(eq(legalHolds.organizationId, organizationId));
      await db.delete(chatThreads).where(eq(chatThreads.id, threadId));
      await deleteOrganizationsForTest(db, [organizationId]);
      await db.delete(accountExports).where(eq(accountExports.userId, userId));
      await db.delete(user).where(eq(user.id, userId));
    },
    safeDb,
    /** What the approval window reads. */
    shown: async (toolCallId = CALL.toolCallId) =>
      (
        await readWaitingCallInput(safeDb, {
          organizationId,
          threadId,
          toolCallId,
          userId,
        })
      ).unwrap(),
    threadId,
    turnId: execution.id,
    userId,
  };
};

type Chat = Awaited<ReturnType<typeof seedChat>>;

const withChat = async (
  run: (
    chat: Chat,
    dbs: { db: GatedTestDb; other: GatedTestDb; third: GatedTestDb },
  ) => Promise<void>,
) => {
  await withGatedTestClients(
    databaseUrl ?? panic("DATABASE_URL required"),
    async ({ openClient }) => {
      const { db } = openClient();
      const other = openClient().db;
      const third = openClient().db;
      const chat = await seedChat(db, openClient().db);
      try {
        await run(chat, { db, other, third });
      } finally {
        await chat.remove();
      }
    },
  );
};

describe.skipIf(!runPostgresTests)("what a waiting call will send", () => {
  test("is not kept by a turn that ends while it is being kept", async () => {
    await withChat(async (chat, { db, other }) => {
      const stop = openWork(other, chat.endTurn);
      await stop.worked;
      const kept = chat.inputs.replace([{ ...CALL, input: SENT }]);
      try {
        await waitUntilWaitingOrSettled(db, {
          waits: someoneWaitsFor(await stop.pid),
          settles: kept,
        });
        expect(Bun.peek.status(kept)).toBe("pending");
      } finally {
        await stop.finish();
      }

      expect((await kept).unwrap()).toBe("ended");
      expect(await chat.kept()).toEqual([]);
    });
  });

  /** The member's stop, which reaches the turn while `call` writes. */
  const stopDuring = async (
    call: (chat: Chat) => Promise<unknown>,
  ): Promise<void> => {
    await withChat(async (chat, { db, other, third }) => {
      const reading = openWork(third, async (tx) => {
        await tx.execute(
          sql`SELECT 1 FROM chat_waiting_call_inputs WHERE thread_id = ${chat.threadId} FOR UPDATE`,
        );
      });
      await reading.worked;
      const writing = call(chat);
      const stopping = Promise.withResolvers<number>();
      const stopped = { done: Promise.resolve<unknown>(undefined) };
      try {
        await waitUntilWaitingOrSettled(db, {
          waits: someoneWaitsFor(await reading.pid),
          settles: writing,
        });
        expect(Bun.peek.status(writing)).toBe("pending");
        stopped.done = withChatRunPings(
          async (pings) =>
            await other.transaction(async (raw) => {
              const [row] = await raw.execute<{ pid: number }>(
                sql`SELECT pg_backend_pid() AS pid`,
              );
              stopping.resolve(row?.pid ?? panic("No backend pid"));
              return await stopChatTurnOnTx({
                pings,
                threadId: chat.threadId,
                turnId: chat.turnId,
                tx: testTransaction(raw),
              });
            }),
        );
        await waitUntilWaitingOrSettled(db, {
          waits: isWaiting(await stopping.promise),
          settles: stopped.done,
        });
        expect(Bun.peek.status(stopped.done)).toBe("pending");
      } finally {
        await reading.finish();
      }

      const outcomes = await Promise.allSettled([writing, stopped.done]);
      expect(
        outcomes.flatMap((outcome) =>
          outcome.status === "rejected" ? [getPgErrorCode(outcome.reason)] : [],
        ),
      ).toEqual([]);
      expect(outcomes).toMatchObject([
        { status: "fulfilled", value: { status: "ok" } },
        { status: "fulfilled", value: { type: "requested" } },
      ]);
    });
  };

  test("is taken while its turn is being stopped", async () => {
    await stopDuring(async ({ inputs }) => await inputs.take(CALL));
  });

  test("is replaced while its turn is being stopped", async () => {
    await stopDuring(
      async ({ inputs }) => await inputs.replace([{ ...CALL, input: SENT }]),
    );
  });

  test("is made once where nothing was kept for it", async () => {
    await withChat(async ({ inputs }) => {
      const call = { ...CALL, toolCallId: "call-raw" };
      expect((await inputs.take(call)).unwrap()).toEqual({ type: "none" });
      expect((await inputs.take(call)).unwrap()).toEqual({
        type: "given-before",
      });
    });
  });

  test("is made once where its turn asks for another call after it", async () => {
    await withChat(async ({ inputs }) => {
      const raw = { ...CALL, toolCallId: "call-raw" };
      (await inputs.take(CALL)).unwrap();
      (await inputs.take(raw)).unwrap();
      (
        await inputs.replace([{ ...CALL, input: SENT, toolCallId: "call-2" }])
      ).unwrap();
      expect((await inputs.take(CALL)).unwrap()).toEqual({
        type: "given-before",
      });
      expect((await inputs.take(raw)).unwrap()).toEqual({
        type: "given-before",
      });
    });
  });

  const raw = { ...CALL, toolCallId: "call-raw" };
  const WAYS = [
    {
      call: CALL,
      first: { type: "kept", input: SENT } as const,
      way: "shown",
    },
    { call: raw, first: { type: "none" } as const, way: "asked raw" },
  ];
  test.each(
    WAYS.flatMap((way) => [
      { ...way, held: true, where: "under a hold" },
      { ...way, held: false, where: "without one" },
    ]),
  )(
    "never waits again once made, $way and $where",
    async ({ call, first, held }) => {
      await withChat(async (chat) => {
        if (held) {
          await chat.placeAndCommit();
        }
        expect((await chat.inputs.take(call)).unwrap()).toEqual(first);
        expect(
          (await chat.inputs.replace([{ ...call, input: SENT }])).unwrap(),
        ).toBe("kept");
        expect(await chat.shown(call.toolCallId)).toBeNull();
        expect((await chat.inputs.take(call)).unwrap()).toEqual({
          type: "given-before",
        });
      });
    },
  );

  test.each([
    { held: true, where: "under a hold" },
    { held: false, where: "without one" },
  ])(
    "is asked again where another call was answered first, $where",
    async ({ held }) => {
      await withChat(async ({ inputs, placeAndCommit, shown }) => {
        if (held) {
          await placeAndCommit();
        }
        const a = { ...CALL, input: SENT };
        const b = {
          ...CALL,
          input: { note: "Tomáš Vrbický" },
          toolCallId: "b",
        };
        (await inputs.replace([a, b])).unwrap();
        expect((await inputs.take(b)).unwrap()).toEqual({
          type: "kept",
          input: b.input,
        });
        (await inputs.replace([a])).unwrap();
        expect(await shown()).toEqual({ input: SENT });
        expect((await inputs.take(a)).unwrap()).toEqual({
          type: "kept",
          input: SENT,
        });
        (await inputs.replace([a, b])).unwrap();
        expect((await inputs.take(a)).unwrap()).toEqual({
          type: "given-before",
        });
        expect((await inputs.take(b)).unwrap()).toEqual({
          type: "given-before",
        });
      });
    },
  );

  test.each([
    { held: true, where: "under a hold" },
    { held: false, where: "without one" },
  ])(
    "is made where its turn withdrew it and asked it again raw, $where",
    async ({ held }) => {
      await withChat(async (chat) => {
        if (held) {
          await chat.placeAndCommit();
        }
        (await chat.inputs.replace([])).unwrap();
        expect(await chat.shown()).toBeNull();
        expect((await chat.inputs.take(CALL)).unwrap()).toEqual({
          type: "none",
        });
        expect((await chat.inputs.take(CALL)).unwrap()).toEqual({
          type: "given-before",
        });
        expect(await chat.kept()).toEqual(held ? [SENT, null] : [null]);
      });
    },
  );

  test("goes with its call and its turn where no hold retains the chat", async () => {
    await withChat(async (chat, { db }) => {
      expect((await chat.inputs.take(CALL)).unwrap()).toEqual({
        type: "kept",
        input: SENT,
      });
      expect(await chat.kept()).toEqual([null]);
      await chat.endTurn(db);
      expect(await chat.kept()).toEqual([]);
    });
  });

  test("stays where a hold retains the chat, and is sent once", async () => {
    await withChat(async (chat, { db }) => {
      const hold = await chat.placeAndCommit();
      expect((await chat.inputs.take(CALL)).unwrap()).toEqual({
        type: "kept",
        input: SENT,
      });
      expect((await chat.inputs.take(CALL)).unwrap()).toEqual({
        type: "given-before",
      });
      expect(await chat.kept()).toEqual([SENT]);

      // The turn asks for another call, then ends.
      const next = { note: "Tomáš Vrbický" };
      (
        await chat.inputs.replace([
          { ...CALL, input: next, toolCallId: "call-2" },
        ])
      ).unwrap();
      await chat.endTurn(db);
      expect(await chat.kept()).toEqual([SENT, next]);

      // A rewritten history removes the message and its turn.
      await db.delete(chatMessages).where(eq(chatMessages.id, chat.messageId));
      expect(await chat.kept()).toEqual([SENT, next]);

      // Once released, it goes with its chat.
      await chat.release(hold.id);
      await db.delete(chatThreads).where(eq(chatThreads.id, chat.threadId));
      expect(await chat.kept()).toEqual([]);
    });
  });

  test("is neither sent again nor shown as waiting after its hold is released", async () => {
    await withChat(async (chat, { db }) => {
      const hold = await chat.placeAndCommit();
      expect(await chat.shown()).toEqual({ input: SENT });
      (await chat.inputs.take(CALL)).unwrap();
      expect(await chat.shown()).toBeNull();
      await chat.release(hold.id);
      expect(await chat.kept()).toEqual([SENT]);
      expect(await chat.shown()).toBeNull();
      expect((await chat.inputs.take(CALL)).unwrap()).toEqual({
        type: "given-before",
      });

      // Nor one that its turn's end settled.
      await chat.endTurn(db);
    });
    await withChat(async (chat, { db }) => {
      const hold = await chat.placeAndCommit();
      await chat.endTurn(db);
      await chat.release(hold.id);
      expect(await chat.kept()).toEqual([SENT]);
      expect(await chat.shown()).toBeNull();
      expect((await chat.inputs.take(CALL)).unwrap()).toEqual({
        type: "refused",
      });
    });
  });

  test("goes with a turn removed after its hold is released", async () => {
    await withChat(async (chat, { db }) => {
      const hold = await chat.placeAndCommit();
      await chat.endTurn(db);
      expect(await chat.kept()).toEqual([SENT]);
      await chat.release(hold.id);
      await db.delete(chatMessages).where(eq(chatMessages.id, chat.messageId));
      expect(await chat.kept()).toEqual([]);
    });
  });

  test("stays where a hold is placed while its call settles", async () => {
    await withChat(async (chat, { db, other }) => {
      const placing = openWork(other, chat.place);
      await placing.worked;
      const taken = chat.inputs.take(CALL);
      try {
        await waitUntilWaitingOrSettled(db, {
          waits: someoneWaitsFor(await placing.pid),
          settles: taken,
        });
      } finally {
        await placing.finish();
      }

      expect((await taken).unwrap()).toEqual({ type: "kept", input: SENT });
      expect(await chat.kept()).toEqual([SENT]);
    });
  });

  test("stays where a hold is placed while its turn ends, which waits for nothing", async () => {
    await withChat(async (chat, { db, other }) => {
      const placing = openWork(other, chat.place);
      try {
        await placing.worked;
        await chat.endTurn(db);
        expect(await chat.kept()).toEqual([SENT]);
      } finally {
        await placing.finish();
      }
    });
  });
});

describe.skipIf(!runPostgresTests)("what a connected service returned", () => {
  const disconnect = async (chat: Chat, db: GatedTestDb) => {
    await db
      .delete(mcpUserConnections)
      .where(eq(mcpUserConnections.id, chat.connectionId));
  };

  /** What a call to the service may get back. */
  const returnedTo = async (chat: Chat) =>
    (
      await chat.safeDb(
        async (tx) =>
          await readPlaceholderOriginsOnTx({
            account: {
              connectionId: chat.connectionId,
              sourceKey: CALL.sourceKey,
            },
            placeholders: [{ label: "PERSON", number: 1 }],
            threadId: chat.threadId,
            tx,
          }),
      )
    )
      .unwrap()
      .map(({ value }) => value);

  test("goes with the connection where no hold retains the chat", async () => {
    await withChat(async (chat, { db }) => {
      await disconnect(chat, db);
      expect(await chat.origins()).toEqual([]);
    });
  });

  test("stays without the connection where a hold retains the chat", async () => {
    await withChat(async (chat, { db }) => {
      await chat.placeAndCommit();
      expect(await returnedTo(chat)).toEqual([SENT.query]);
      await disconnect(chat, db);
      expect(await chat.origins()).toEqual([{ value: SENT.query }]);
      expect(await returnedTo(chat)).toEqual([]);
    });
  });

  test("stays where a hold is placed while the connection is removed", async () => {
    await withChat(async (chat, { db, other }) => {
      const placing = openWork(other, chat.place);
      try {
        await placing.worked;
        await disconnect(chat, db);
        expect(await chat.origins()).toEqual([{ value: SENT.query }]);
      } finally {
        await placing.finish();
      }
    });
  });

  const RETURNED = "Osoba 2";
  const NAME = { label: "PERSON", number: 2 };
  const returnedBy = (chat: Chat) => ({
    account: { connectionId: chat.connectionId, sourceKey: CALL.sourceKey },
    origins: [{ ...NAME, value: RETURNED }],
  });
  /** Stores a result of the service, as the turn that called it does. */
  const storeResult = async (chat: Chat) =>
    (
      await storeThreadPlaceholders({
        addsValues: true,
        placeholders: [{ ...NAME, original: RETURNED }],
        returned: returnedBy(chat),
        safeDb: chat.safeDb,
        threadId: chat.threadId,
      })
    ).unwrap();
  /** The names a thread of the member has. Its owner alone reads them. */
  const namesOf = async (chat: Chat, threadId = chat.threadId) =>
    (
      await chat.safeDb(
        async (tx) =>
          await tx
            .select({ number: chatThreadPlaceholders.number })
            .from(chatThreadPlaceholders)
            .where(eq(chatThreadPlaceholders.threadId, threadId))
            .orderBy(chatThreadPlaceholders.number)
            .limit(10),
      )
    )
      .unwrap()
      .map(({ number }) => number);
  const originsOf = async (db: GatedTestDb, threadId: Chat["threadId"]) =>
    await db
      .select({
        connectionId: chatPlaceholderOrigins.connectionId,
        value: chatPlaceholderOrigins.value,
      })
      .from(chatPlaceholderOrigins)
      .where(eq(chatPlaceholderOrigins.threadId, threadId));

  /** Does `work` once it waits for a removal of the connection, which then
   *  ends as `removal` says. */
  const duringRemoval = async <T>(
    chat: Chat,
    { db, other }: { db: GatedTestDb; other: GatedTestDb },
    {
      removal,
      work,
    }: { removal: "commits" | "is undone"; work: () => Promise<T> },
  ): Promise<T> => {
    const { opened, within } = holdOpen();
    const removing = opened(
      other.transaction(async (tx) => {
        await within(
          tx,
          async () =>
            await tx
              .delete(mcpUserConnections)
              .where(eq(mcpUserConnections.id, chat.connectionId)),
        );
        if (removal === "is undone") {
          tx.rollback();
        }
      }),
    );
    await removing.worked;
    const working = work();
    try {
      await waitUntilWaitingOrSettled(db, {
        waits: someoneWaitsFor(await removing.pid),
        settles: working,
      });
      expect(Bun.peek.status(working)).toBe("pending");
    } finally {
      await removing.finish();
    }
    return await working;
  };

  test("is not kept where its connection was removed; its names are", async () => {
    await withChat(async (chat, { db }) => {
      await disconnect(chat, db);
      expect(await storeResult(chat)).toEqual({
        returned: undefined,
        type: "stored",
      });
      expect(await namesOf(chat)).toEqual([1, 2]);
      expect(await chat.origins()).toEqual([]);
    });
  });

  test("is not kept where its connection is removed first; its names are", async () => {
    await withChat(async (chat, dbs) => {
      expect(
        await duringRemoval(chat, dbs, {
          removal: "commits",
          work: async () => await storeResult(chat),
        }),
      ).toEqual({ returned: undefined, type: "stored" });
      expect(await namesOf(chat)).toEqual([1, 2]);
      expect(await chat.origins()).toEqual([]);
    });
  });

  test("is kept where the removal of its connection is undone", async () => {
    await withChat(async (chat, dbs) => {
      expect(
        await duringRemoval(chat, dbs, {
          removal: "is undone",
          work: async () => await storeResult(chat),
        }),
      ).toEqual({ returned: returnedBy(chat), type: "stored" });
      expect(await chat.origins()).toHaveLength(2);
    });
  });

  test("goes with a connection whose removal waits for it, as a member's own role stores it", async () => {
    await withChat(async (chat, { db, other }) => {
      const { opened, within } = holdOpen();
      const storing = opened(
        chat.safeDb(
          async (tx) =>
            await within(tx, async () => {
              await tx.insert(chatThreadPlaceholders).values({
                ...NAME,
                original: RETURNED,
                threadId: chat.threadId,
              });
              const stored = await storePlaceholderOriginsOnTx({
                ...returnedBy(chat),
                threadId: chat.threadId,
                tx,
              });
              const [role] = await tx.execute(
                sql`SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
              );
              return { role, stored };
            }),
        ),
      );
      await storing.worked;
      const removing = disconnect(chat, other);
      try {
        await waitUntilWaitingOrSettled(db, {
          waits: someoneWaitsFor(await storing.pid),
          settles: removing,
        });
        expect(Bun.peek.status(removing)).toBe("pending");
      } finally {
        await storing.finish();
      }
      expect(await storing.done).toMatchObject({
        status: "ok",
        value: {
          role: { rolbypassrls: false, rolname: "stella" },
          stored: returnedBy(chat),
        },
      });
      await removing;
      expect(await namesOf(chat)).toEqual([1, 2]);
      expect(await chat.origins()).toEqual([]);
    });
  });

  test("is not given to a connection that replaced its own", async () => {
    await withChat(async (chat, { db }) => {
      await disconnect(chat, db);
      await db.insert(mcpUserConnections).values({
        connectorId: chat.connectorId,
        id: createSafeId<"mcpUserConnection">(),
        organizationId: chat.organizationId,
        status: "connected",
        userId: chat.userId,
      });
      expect(await storeResult(chat)).toMatchObject({ returned: undefined });
      expect(await chat.origins()).toEqual([]);
    });
  });

  test.each([
    { copied: 0, removal: "commits" },
    { copied: 1, removal: "is undone" },
  ] as const)(
    "is copied $copied times where a removal of its connection $removal meanwhile; its names are",
    async ({ copied, removal }) => {
      await withChat(async (chat, dbs) => {
        const to = createSafeId<"chatThread">();
        const copy = await duringRemoval(chat, dbs, {
          removal,
          work: async () =>
            await chat.safeDb(async (tx) => {
              await tx.insert(chatThreads).values({
                id: to,
                organizationId: chat.organizationId,
                title: "Copy",
                userId: chat.userId,
              });
              const threads = { from: chat.threadId, to, tx };
              await copyThreadPlaceholdersOnTx(threads);
              await copyPlaceholderOriginsOnTx(threads);
            }),
        });
        try {
          expect(copy).toMatchObject({ status: "ok" });
          expect(await namesOf(chat, to)).toEqual([1]);
          expect(await originsOf(dbs.db, to)).toEqual(
            Array.from({ length: copied }, () => ({
              connectionId: chat.connectionId,
              value: SENT.query,
            })),
          );
        } finally {
          await dbs.db.delete(chatThreads).where(eq(chatThreads.id, to));
        }
      });
    },
  );
});

const REMOVALS = {
  "the chat": async (chat: Chat) => {
    expect(
      await deleteThread.handler(
        createTestHandlerContext<Parameters<typeof deleteThread.handler>[0]>({
          audit: async () => {},
          getWorkspaceAccess: async () => ({
            id: chat.matterId,
            status: "active",
          }),
          safeDb: asTestRaw(chat.safeDb),
          scopedDb: NO_DB,
          session: { activeOrganizationId: chat.organizationId },
          user: { id: chat.userId },
          params: { threadId: chat.threadId },
          query: { workspaceId: chat.matterId },
        }),
      ),
    ).toEqual({});
  },
  "its person's data": async (chat: Chat, db: GatedTestDb) => {
    await db.transaction(async (raw) => {
      const tx = testTransaction(raw);
      await openAccountDeletion({
        tx,
        organizationIds: [chat.organizationId],
        userId: chat.userId,
      });
      await deleteChatThreadsAndFileLinks({ tx, currentUserId: chat.userId });
    });
  },
  "its organization": async (chat: Chat, db: GatedTestDb) => {
    await seedReadyOrganizationAuditExport({
      db: asTestRaw<TestDatabase>(db),
      organizationId: chat.organizationId,
      userId: chat.userId,
    });
    const deletion = await db.transaction(
      async (tx) =>
        await completeOrganizationDeletion({
          deletedBy: chat.userId,
          organizationId: chat.organizationId,
          tx: testTransaction(tx),
        }),
    );
    expect(deletion.type).toBe("deleted");
  },
};

describe.skipIf(!runPostgresTests)("what a former hold kept", () => {
  test.each(Object.entries(REMOVALS))(
    "goes with the deletion of %s",
    async (_name, remove) => {
      await withChat(async (chat, { db }) => {
        const hold = await chat.placeAndCommit();
        await chat.endTurn(db);
        await db
          .delete(mcpUserConnections)
          .where(eq(mcpUserConnections.id, chat.connectionId));
        await chat.release(hold.id);
        expect(await chat.kept()).toEqual([SENT]);
        expect(await chat.origins()).toEqual([{ value: SENT.query }]);

        await remove(chat, db);
        expect(await chat.kept()).toEqual([]);
        expect(await chat.origins()).toEqual([]);
      });
    },
  );
});
