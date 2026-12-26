import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { CHAT_HISTORY_CHANGED_ERROR_CODE } from "@stll/api-contract";
import {
  ASK_USER_TOOL_NAME,
  CHAT_TOOL_EXECUTOR_METADATA_KEY,
} from "@stll/api-contract/chat";
import { chatCloudRunTarget } from "@stll/api-contract/chat-run-target";
import { CHAT_THREAD_CONTEXT_MODE } from "@stll/api-contract/chat-thread-shares";
import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  chatMessages,
  chatThreads,
  chatTurns,
  organizationSettings,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import {
  toPersistableChatMessage,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import {
  CHAT_MEMBER_MESSAGE_PLACEMENT,
  persistAcceptedMessageWithClaim,
} from "@/api/handlers/chat/chat-message-persistence";
import {
  claimChatTurnForExecution,
  createChatTurnAcceptance,
  insertChatTurnAcceptanceOnTx,
  settleChatTurnOnTx,
} from "@/api/handlers/chat/chat-turn-persistence";
import { EMPTY_CHAT_HISTORY_SNAPSHOT } from "@/api/handlers/chat/history-window";
import { createSafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { storedChatRunTarget, turnRunTarget } from "@/api/lib/chat/run-target";
import {
  lockChatThreadForTurnOnTx,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const clock = createTestClock();
const FULL_AUTO = chatCloudRunTarget("full_auto");
const ASK_CALL_ID = "ask-limit";

const pidOf = (rows: readonly Record<string, unknown>[]) => {
  const pid = rows.at(0)?.["pid"];
  return typeof pid === "number" ? pid : panic("Missing backend pid");
};

const unwrap = <T, E>(result: Result<T, E>): T =>
  Result.isError(result)
    ? panic("The fixture step failed", result.error)
    : result.value;

/**
 * A chat at Full Auto in an organization that allows it, and a member's
 * sender on a connection of its own. `race` starts `sending` while another
 * session holds the chat, lowers the limit to Ask once it waits for the chat,
 * and then lets the chat go.
 */
const withWaitingSend = async (
  run: (fixture: {
    owner: {
      organizationId: ReturnType<typeof mintAuthProviderId<"organization">>;
      userId: ReturnType<typeof mintAuthProviderId<"user">>;
    };
    race: <T>(sending: () => Promise<T>) => Promise<T>;
    safeDb: SafeDb;
    threadId: ReturnType<typeof createSafeId<"chatThread">>;
    turns: () => Promise<{ status: string; placed: string | null }[]>;
  }) => Promise<void>,
) => {
  const url = databaseUrl ?? panic("DATABASE_URL required");
  await withGatedTestClients(url, async ({ openClient }) => {
    const { db } = openClient();
    const holder = openClient();
    const sender = openClient();
    const observer = openClient();
    const organizationId = mintAuthProviderId<"organization">();
    const userId = mintAuthProviderId<"user">();
    const threadId = createSafeId<"chatThread">();
    await db.insert(user).values({
      id: userId,
      name: "Limit member",
      email: `${userId}@example.test`,
    });
    try {
      await db.insert(organization).values({
        id: organizationId,
        name: "Limit organization",
        slug: organizationId,
        createdAt: new Date(clock.now()),
      });
      await db.insert(member).values({
        id: mintAuthProviderIdValue(),
        organizationId,
        userId,
        role: "member",
        createdAt: new Date(clock.now()),
      });
      await db.insert(organizationSettings).values({
        id: createSafeId<"organizationSettings">(),
        organizationId,
        localRunMaxApprovalMode: "full_auto",
      });
      await db.insert(chatThreads).values({
        id: threadId,
        organizationId,
        userId,
        title: "Limit race",
        ...storedChatRunTarget(FULL_AUTO),
      });
      // One connection per client, so these are the sessions below.
      const holdingPid = pidOf(
        await holder.sql`SELECT pg_backend_pid() AS pid`,
      );
      const waitingPid = pidOf(
        await sender.sql`SELECT pg_backend_pid() AS pid`,
      );
      await run({
        owner: { organizationId, userId },
        race: async (sending) => {
          const pending = await withAggregateTransaction(
            holder.db,
            async (tx) => {
              expect(await lockChatThreadForTurnOnTx({ threadId, tx })).toBe(
                true,
              );
              const sent = sending();
              await waitForBlockedPid(observer.sql, { holdingPid, waitingPid });
              // Committed on its own connection while the send waits.
              await db
                .update(organizationSettings)
                .set({ localRunMaxApprovalMode: "ask" })
                .where(eq(organizationSettings.organizationId, organizationId));
              return { sent };
            },
          );
          return await pending.sent;
        },
        safeDb: createSafeDb(
          markRlsDatabase(sender.db),
          [],
          organizationId,
          userId,
        ),
        threadId,
        turns: async () =>
          await db
            .select({
              status: chatTurns.status,
              placed: chatTurns.placedApprovals,
            })
            .from(chatTurns)
            .where(eq(chatTurns.threadId, threadId)),
      });
    } finally {
      await deleteOrganizationsForTest(db, [organizationId]);
      await db.delete(user).where(eq(user.id, userId));
    }
  });
};

describe.skipIf(!runPostgresTests)(
  "a limit lowered while a turn waits for its chat (postgres)",
  () => {
    test("refuses a new turn prepared above it", async () => {
      await withWaitingSend(
        async ({ owner, race, safeDb, threadId, turns }) => {
          const messageId = createSafeId<"chatMessage">();
          const placement = unwrap(
            await turnRunTarget({
              readApprovalCeiling: async () =>
                await Promise.resolve(Result.ok("full_auto" as const)),
              send: { runTarget: FULL_AUTO },
              thread: FULL_AUTO,
            }),
          );
          const accepted = await race(
            async () =>
              await persistAcceptedMessageWithClaim({
                flushSearchRepairs: async () =>
                  await Promise.resolve(undefined),
                persistencePlan: {
                  message: toPersistableChatMessage({
                    id: messageId,
                    parts: [{ content: "Review this", type: "text" }],
                    role: "user",
                  }),
                  type: "insert",
                },
                placement: { type: CHAT_MEMBER_MESSAGE_PLACEMENT.append },
                plannedContextMode: CHAT_THREAD_CONTEXT_MODE.private,
                plannedOnHistory: EMPTY_CHAT_HISTORY_SNAPSHOT,
                recordAuditEvent: async () => await Promise.resolve(),
                safeDb,
                threadId,
                threadSettings: {
                  adoption: null,
                  matters: { type: "created" },
                  runTarget: { requested: FULL_AUTO, resumed: false },
                },
                turnAcceptance: createChatTurnAcceptance({
                  ...owner,
                  placement,
                  source: { type: "member" },
                  threadId,
                  userMessageId: messageId,
                  workspaceId: null,
                }),
                userId: owner.userId,
                workspaceId: null,
              }),
          );

          expect(accepted.isErr() ? accepted.error : null).toMatchObject({
            code: CHAT_HISTORY_CHANGED_ERROR_CODE,
          });
          expect(await turns()).toEqual([]);
        },
      );
    });

    test("leaves a turn that waits on its member unclaimed above it", async () => {
      await withWaitingSend(
        async ({ owner, race, safeDb, threadId, turns }) => {
          const userMessageId = createSafeId<"chatMessage">();
          const assistantMessageId = createSafeId<"chatMessage">();
          const placement = unwrap(
            await turnRunTarget({
              readApprovalCeiling: async () =>
                await Promise.resolve(Result.ok("full_auto" as const)),
              send: { runTarget: FULL_AUTO },
              thread: FULL_AUTO,
            }),
          );
          const acceptance = createChatTurnAcceptance({
            ...owner,
            placement,
            source: { type: "member" },
            threadId,
            userMessageId,
            workspaceId: null,
          });
          const message = {
            threadId,
            userId: owner.userId,
            workspaceId: null,
          };
          unwrap(
            await withChatRunPings(
              async (pings) =>
                await safeDb(async (tx) => {
                  await tx.insert(chatMessages).values([
                    {
                      ...message,
                      content: toPersistedChatMessageContentV3({
                        data: [{ content: "Review this", type: "text" }],
                      }),
                      id: userMessageId,
                      role: "user",
                    },
                    {
                      ...message,
                      content: toPersistedChatMessageContentV3({
                        data: [
                          {
                            arguments: "{}",
                            id: ASK_CALL_ID,
                            metadata: {
                              [CHAT_TOOL_EXECUTOR_METADATA_KEY]: "client",
                            },
                            name: ASK_USER_TOOL_NAME,
                            state: "input-complete",
                            type: "tool-call",
                          },
                        ],
                      }),
                      id: assistantMessageId,
                      role: "assistant",
                    },
                  ]);
                  await insertChatTurnAcceptanceOnTx({ pings, acceptance, tx });
                }),
            ),
          );
          const execution =
            unwrap(
              await claimChatTurnForExecution({
                ...owner,
                acceptedTurnId: acceptance.id,
                incomingMessageId: userMessageId,
                incomingMessageRole: "user",
                safeDb,
                threadId,
                workspaceId: null,
              }),
            ) ?? panic("The seeded turn was not claimed");
          unwrap(
            await withChatRunPings(
              async (pings) =>
                await safeDb(
                  async (tx) =>
                    await settleChatTurnOnTx({
                      assistantMessageId,
                      execution,
                      outcome: {
                        interaction: {
                          toolCallId: ASK_CALL_ID,
                          type: "ask-user",
                        },
                        type: "awaiting-user",
                      },
                      pings,
                      tx,
                    }),
                ),
            ),
          );
          const waiting = [{ status: "awaiting-user", placed: "full_auto" }];
          expect(await turns()).toEqual(waiting);

          const claimed = unwrap(
            await race(
              async () =>
                await claimChatTurnForExecution({
                  ...owner,
                  acceptedTurnId: null,
                  continuationInteraction: {
                    toolCallId: ASK_CALL_ID,
                    type: "ask-user",
                  },
                  incomingMessageId: assistantMessageId,
                  incomingMessageRole: "assistant",
                  runTarget: FULL_AUTO,
                  safeDb,
                  threadId,
                  workspaceId: null,
                }),
            ),
          );
          expect(claimed).toBeNull();

          expect(await turns()).toEqual(waiting);
        },
      );
    });
  },
);
