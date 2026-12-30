import { Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { createTestState } from "@stll/test-state";

import {
  chatMessages,
  chatPlaceholderOrigins,
  chatThreadPlaceholders,
  chatThreads,
  chatThreadShares,
  chatTurns,
  chatWaitingCallInputs,
  mcpConnectors,
  mcpUserConnections,
} from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  createWaitingCallInputs,
  readWaitingCallInput,
} from "@/api/lib/chat/waiting-call-inputs";
import { LIMITS } from "@/api/lib/limits";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { chatWaitingCallInputScalingScenario } from "@/api/tests/read-scaling/chat-waiting-call-input";
import { readScalingViolations } from "@/api/tests/read-scaling/measurement";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

const testState = createTestState({ file: import.meta.path, config: env });
let fixture: Awaited<ReturnType<typeof getRlsFixture>>;
const seededThreads: SafeId<"chatThread">[] = [];
const seededConnectors: SafeId<"mcpConnector">[] = [];

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
});

afterAll(async () => {
  if (seededThreads.length > 0) {
    await fixture.testDb
      .delete(chatThreads)
      .where(inArray(chatThreads.id, seededThreads));
    await fixture.testDb
      .delete(mcpConnectors)
      .where(inArray(mcpConnectors.id, seededConnectors));
  }
  await releaseRlsFixture();
});

const CALL = "call-1";
const SENT = { query: "Klára Hollensteiner" };

/** A thread of A1 that A2 works in too, with one call that waits and one
 *  value a service returned. */
const seedWaitingCall = async () => {
  const { ids, testDb } = fixture;
  const threadId = createSafeId<"chatThread">();
  seededThreads.push(threadId);
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    title: "Register",
    userId: ids.userA1,
  });
  await testDb.insert(chatThreadShares).values({
    invitedByUserId: ids.userA1,
    organizationId: ids.orgA,
    role: "cowork",
    targetKind: "member",
    threadId,
    userId: ids.userA2,
  });
  const messageId = createSafeId<"chatMessage">();
  await testDb.insert(chatMessages).values({
    content: toPersistedChatMessageContentV3({
      data: [{ type: "text", content: "Look it up" }],
    }),
    id: messageId,
    role: "user",
    threadId,
    userId: ids.userA1,
  });
  const turnId = createSafeId<"chatTurn">();
  const execution = { executionId: Bun.randomUUIDv7(), id: turnId };
  await testDb.insert(chatTurns).values({
    ...execution,
    status: "running",
    leaseExpiresAt: sql`now() + interval '1 hour'`,
    threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    userMessageId: messageId,
  });
  const connectorId = createSafeId<"mcpConnector">();
  seededConnectors.push(connectorId);
  await testDb.insert(mcpConnectors).values({
    id: connectorId,
    organizationId: ids.orgA,
    slug: `registry-${connectorId}`,
    displayName: "Registry",
    description: "",
    url: "https://mcp.example.test",
    authType: "none",
  });
  const connectionId = createSafeId<"mcpUserConnection">();
  await testDb.insert(mcpUserConnections).values({
    id: connectionId,
    connectorId,
    organizationId: ids.orgA,
    status: "connected",
    userId: ids.userA1,
  });
  await testDb
    .insert(chatThreadPlaceholders)
    .values({ label: "PERSON", number: 1, original: SENT.query, threadId });
  await testDb.insert(chatPlaceholderOrigins).values({
    connectionId,
    label: "PERSON",
    number: 1,
    sourceKey: "source",
    threadId,
    value: SENT.query,
  });
  const owner = scopedAs(ids.userA1);
  const inputs = createWaitingCallInputs({
    execution,
    organizationId: ids.orgA,
    safeDb: owner,
    shown: new Set(),
    threadId,
  });
  (
    await inputs.replace([
      { input: SENT, sourceKey: "source", toolCallId: CALL },
    ])
  ).unwrap();
  return { execution, inputs, owner, threadId, turnId };
};

const scopedDbAs = (userId: SafeId<"user">) =>
  driverScopedDb(
    createScopedDb(
      fixture.testDb,
      [fixture.ids.wsA1, fixture.ids.wsA2],
      fixture.ids.orgA,
      userId,
    ),
  );

const scopedAs = (userId: SafeId<"user">) => toSafeDbMock(scopedDbAs(userId));

const callOf = (threadId: SafeId<"chatThread">, userId: SafeId<"user">) => ({
  organizationId: fixture.ids.orgA,
  threadId,
  toolCallId: CALL,
  userId,
});

describe("what a waiting call to a connected service will send", () => {
  test("is read by the owner of the thread, not by who works in it too", async () => {
    const { ids } = fixture;
    const { threadId } = await seedWaitingCall();
    const readBy = async (userId: SafeId<"user">) =>
      (
        await readWaitingCallInput(scopedAs(userId), callOf(threadId, userId))
      ).unwrap();

    expect(await readBy(ids.userA1)).toEqual({ input: SENT });
    expect(await readBy(ids.userA2)).toBeNull();
    // The database itself shows a co-worker neither table.
    const rowsOf = async (userId: SafeId<"user">) =>
      await scopedDbAs(userId)(async (tx) => ({
        origins: await tx.$count(
          chatPlaceholderOrigins,
          eq(chatPlaceholderOrigins.threadId, threadId),
        ),
        waiting: await tx.$count(
          chatWaitingCallInputs,
          eq(chatWaitingCallInputs.threadId, threadId),
        ),
      }));
    expect(await rowsOf(ids.userA1)).toEqual({ origins: 1, waiting: 1 });
    expect(await rowsOf(ids.userA2)).toEqual({ origins: 0, waiting: 0 });
  });

  test("goes with the end of its turn, whoever ends it", async () => {
    const { ids, testDb } = fixture;
    const { threadId, turnId } = await seedWaitingCall();
    await scopedDbAs(ids.userA2)(
      async (tx) =>
        await tx
          .update(chatTurns)
          .set({
            cancellationReason: "user-stop",
            executionId: null,
            leaseExpiresAt: null,
            settledAt: sql`now()`,
            status: "cancelled",
          })
          .where(eq(chatTurns.id, turnId)),
    );

    expect(
      await testDb.$count(
        chatWaitingCallInputs,
        eq(chatWaitingCallInputs.threadId, threadId),
      ),
    ).toBe(0);
  });

  test.each(["BYPASSRLS", "SUPERUSER"])(
    "goes with its turn and its connection where a %s role that owns no table cleans up",
    async (attribute) => {
      const { threadId, turnId } = await seedWaitingCall();
      const undone = new Error("Undone");
      const left = await Result.tryPromise(
        async () =>
          await fixture.testDb.transaction(async (tx) => {
            await tx.execute(
              sql.raw(`CREATE ROLE cleanup_owner NOLOGIN ${attribute}`),
            );
            await tx.execute(
              sql`GRANT USAGE, CREATE ON SCHEMA public TO cleanup_owner`,
            );
            await tx.execute(
              sql`GRANT SELECT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO cleanup_owner`,
            );
            await tx.execute(
              sql`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO cleanup_owner`,
            );
            for (const name of [
              "stella_end_chat_waiting_call_inputs()",
              "stella_end_chat_placeholder_origins()",
            ]) {
              await tx.execute(
                sql.raw(`ALTER FUNCTION public.${name} OWNER TO cleanup_owner`),
              );
            }
            await tx
              .update(chatTurns)
              .set({
                cancellationReason: "user-stop",
                executionId: null,
                leaseExpiresAt: null,
                settledAt: sql`now()`,
                status: "cancelled",
              })
              .where(eq(chatTurns.id, turnId));
            await tx
              .delete(mcpUserConnections)
              .where(eq(mcpUserConnections.organizationId, fixture.ids.orgA));
            expect({
              origins: await tx.$count(
                chatPlaceholderOrigins,
                eq(chatPlaceholderOrigins.threadId, threadId),
              ),
              waiting: await tx.$count(
                chatWaitingCallInputs,
                eq(chatWaitingCallInputs.threadId, threadId),
              ),
            }).toEqual({ origins: 0, waiting: 0 });
            throw undone;
          }),
      );
      expect(Result.isError(left) ? left.error.cause : null).toBe(undone);
    },
  );

  test("goes with the thread", async () => {
    const { testDb } = fixture;
    const { threadId } = await seedWaitingCall();
    await testDb.delete(chatThreads).where(eq(chatThreads.id, threadId));

    expect(
      await testDb.$count(
        chatWaitingCallInputs,
        eq(chatWaitingCallInputs.threadId, threadId),
      ),
    ).toBe(0);
    expect(
      await testDb.$count(
        chatPlaceholderOrigins,
        eq(chatPlaceholderOrigins.threadId, threadId),
      ),
    ).toBe(0);
  });

  test("stays while its turn still asks for it, and goes once it does not", async () => {
    const { inputs, threadId } = await seedWaitingCall();
    const waiting = async () =>
      (
        await fixture.testDb
          .select({
            inputJson: chatWaitingCallInputs.inputJson,
            toolCallId: chatWaitingCallInputs.toolCallId,
          })
          .from(chatWaitingCallInputs)
          .where(eq(chatWaitingCallInputs.threadId, threadId))
          .orderBy(chatWaitingCallInputs.toolCallId)
      ).map(({ inputJson, toolCallId }) => [toolCallId, inputJson]);
    const kept = [CALL, JSON.stringify(SENT)];
    const next = { input: SENT, sourceKey: "source", toolCallId: `${CALL}-2` };

    (await inputs.replace([{ toolCallId: CALL }])).unwrap();
    expect(await waiting()).toEqual([kept]);
    (await inputs.replace([next, { toolCallId: CALL }])).unwrap();
    expect(await waiting()).toEqual([
      kept,
      [next.toolCallId, JSON.stringify(SENT)],
    ]);
    (await inputs.replace([{ toolCallId: next.toolCallId }])).unwrap();
    expect(await waiting()).toEqual([[next.toolCallId, JSON.stringify(SENT)]]);
    (await inputs.replace([{ toolCallId: "a question" }])).unwrap();
    expect(await waiting()).toEqual([]);
  });

  test("is given out once, and to its own source only", async () => {
    const { inputs } = await seedWaitingCall();
    const other = await inputs.take({ sourceKey: "other", toolCallId: CALL });
    expect(other.unwrap()).toEqual({ type: "refused" });

    const again = await seedWaitingCall();
    const call = { sourceKey: "source", toolCallId: CALL };
    expect((await again.inputs.take(call)).unwrap()).toEqual({
      type: "kept",
      input: SENT,
    });
    // What went out is gone; that it did is known until the turn ends.
    expect((await again.inputs.take(call)).unwrap()).toEqual({
      type: "given-before",
    });
    expect(
      await fixture.testDb
        .select({ inputJson: chatWaitingCallInputs.inputJson })
        .from(chatWaitingCallInputs)
        .where(eq(chatWaitingCallInputs.threadId, again.threadId)),
    ).toEqual([{ inputJson: null }]);
    expect(
      (
        await readWaitingCallInput(
          again.owner,
          callOf(again.threadId, fixture.ids.userA1),
        )
      ).unwrap(),
    ).toBeNull();
    expect(
      (
        await again.inputs.take({ sourceKey: "source", toolCallId: "other" })
      ).unwrap(),
    ).toEqual({ type: "none" });
  });

  test("is kept and given out only by the execution that runs the turn", async () => {
    const { execution, owner, threadId } = await seedWaitingCall();
    const former = createWaitingCallInputs({
      execution: { ...execution, executionId: Bun.randomUUIDv7() },
      organizationId: fixture.ids.orgA,
      safeDb: owner,
      shown: new Set(),
      threadId,
    });
    const call = { sourceKey: "source", toolCallId: CALL };
    expect((await former.replace([])).unwrap()).toBe("ended");
    expect((await former.take(call)).unwrap()).toEqual({ type: "refused" });
    expect(
      (
        await readWaitingCallInput(owner, callOf(threadId, fixture.ids.userA1))
      ).unwrap(),
    ).toEqual({ input: SENT });
  });

  test("has a bounded size", async () => {
    const { inputs, owner, threadId } = await seedWaitingCall();
    const refused = await inputs.replace([
      {
        input: { query: "x".repeat(LIMITS.chatWaitingCallInputBytesMax) },
        sourceKey: "source",
        toolCallId: CALL,
      },
    ]);
    expect(Result.isError(refused)).toBe(true);
    expect(
      (
        await readWaitingCallInput(owner, callOf(threadId, fixture.ids.userA1))
      ).unwrap(),
    ).toEqual({ input: SENT });
  });

  test("is read in one statement however many calls wait", async () => {
    const { inputs, owner, threadId } = await seedWaitingCall();
    const measured = {
      call: callOf(threadId, fixture.ids.userA1),
      safeDb: owner,
    };
    const small = await chatWaitingCallInputScalingScenario.measure(measured);
    (
      await inputs.replace(
        Array.from({ length: 20 }, (_, index) => ({
          input: SENT,
          sourceKey: "source",
          toolCallId: index === 0 ? CALL : `${CALL}-${String(index)}`,
        })),
      )
    ).unwrap();
    const large = await chatWaitingCallInputScalingScenario.measure(measured);
    expect(small.rows).toBe(1);
    expect(
      readScalingViolations({
        // The other one sets the transaction's scope.
        budget: { maxStatements: 2, maxTransactionRoundTrips: 0 },
        large,
        small,
      }),
    ).toEqual([]);
  });
});
