import { panic } from "better-result";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { dbClock } from "@stll/test-kit/db";

import { organization, user } from "@/api/db/auth-schema";
import {
  chatMessages,
  chatThreads,
  chatTurns,
  chatWaitingCallInputs,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import { createSafeId } from "@/api/lib/branded-types";
import { createWaitingCallInputs } from "@/api/lib/chat/waiting-call-inputs";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestClientScope } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

// timeout: three PostgreSQL sessions meet at a row lock.
setDefaultTimeout(60_000);

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" &&
  databaseUrl !== undefined;

type Client = ReturnType<GatedTestClientScope["openClient"]>;

const pidOf = async ({ db }: Client) => {
  const rows = await db
    .select({ pid: sql<number>`pg_backend_pid()` })
    .from(sql`(SELECT 1) AS backend_identity`);
  return rows.at(0)?.pid ?? panic("Backend identity missing");
};

describe.skipIf(!runPostgresTests)("what a waiting call will send", () => {
  test("is not kept by a turn that ends while it is being kept", async () => {
    await withGatedTestClients(
      databaseUrl ?? panic("DATABASE_URL required"),
      async ({ openClient }) => {
        const setup = openClient();
        const observer = openClient();
        const ending = openClient();
        const keeping = openClient();
        const { db } = setup;
        const organizationId = mintAuthProviderId<"organization">();
        const userId = mintAuthProviderId<"user">();
        const threadId = createSafeId<"chatThread">();
        const messageId = createSafeId<"chatMessage">();
        const execution = {
          executionId: Bun.randomUUIDv7(),
          id: createSafeId<"chatTurn">(),
        };
        await db.insert(user).values({
          id: userId,
          name: "Member",
          email: `${userId}@example.test`,
        });
        try {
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
          await db
            .insert(chatThreads)
            .values({ id: threadId, organizationId, title: "Calls", userId });
          await db.insert(chatMessages).values({
            content: toPersistedChatMessageContentV3({
              data: [{ type: "text", content: "Enter it" }],
            }),
            id: messageId,
            role: "user",
            threadId,
            userId,
          });
          await db.insert(chatTurns).values({
            ...execution,
            leaseExpiresAt: sql`now() + interval '1 hour'`,
            organizationId,
            status: "running",
            threadId,
            userId,
            userMessageId: messageId,
          });
          const [endingPid, keepingPid] = [
            await pidOf(ending),
            await pidOf(keeping),
          ];
          const inputs = createWaitingCallInputs({
            execution,
            safeDb: createSafeDb(
              markRlsDatabase(keeping.db),
              [],
              organizationId,
              userId,
            ),
            threadId,
          });

          const ended = Promise.withResolvers<undefined>();
          const release = Promise.withResolvers<undefined>();
          const stop = ending.db.transaction(async (tx) => {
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
            ended.resolve(undefined);
            await release.promise;
          });
          await Promise.race([ended.promise, stop]);
          const kept = inputs.replace([
            { input: {}, sourceKey: "source", toolCallId: "call-1" },
          ]);
          try {
            await waitForBlockedPid(observer.sql, {
              waitingPid: keepingPid,
              holdingPid: endingPid,
            });
          } finally {
            release.resolve(undefined);
            await stop;
          }

          expect((await kept).unwrap()).toBe("ended");
          expect(
            await db.$count(
              chatWaitingCallInputs,
              eq(chatWaitingCallInputs.turnId, execution.id),
            ),
          ).toBe(0);
        } finally {
          await deleteOrganizationsForTest(db, [organizationId]);
          await db.delete(user).where(eq(user.id, userId));
        }
      },
    );
  });
});
