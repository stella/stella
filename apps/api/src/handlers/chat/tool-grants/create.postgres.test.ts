import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  chatThreads,
  chatThreadShares,
  chatToolGrants,
  MCP_CONNECTION_WRITE_POLICY,
  mcpConnectors,
  mcpUserConnections,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
} from "@/api/db/schema";
import { createMembershipSafeDb, markRlsDatabase } from "@/api/db/scoped";
import createChatToolGrant from "@/api/handlers/chat/tool-grants/create";
import deleteMcpConnection from "@/api/handlers/mcp-connectors/delete-connection";
import { createSafeId } from "@/api/lib/branded-types";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const createdAt = new Date("2026-11-02T08:30:00.000Z");

/** A conversation its owner shares with a colleague who works in it. */
const seedSharedThread = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const owner = mintAuthProviderId<"user">();
  const colleague = mintAuthProviderId<"user">();
  const people = [owner, colleague];
  const threadId = createSafeId<"chatThread">();
  await db.insert(organization).values({
    id: organizationId,
    name: "Harbour Legal",
    slug: organizationId,
    createdAt,
  });
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(user).values(
    people.map((id) => ({
      id,
      name: "Harbour colleague",
      email: `${id}@harbour.example`,
    })),
  );
  await db.insert(member).values(
    people.map((userId) => ({
      id: mintAuthProviderIdValue(),
      organizationId,
      userId,
      role: "member",
      createdAt,
    })),
  );
  await db.insert(chatThreads).values({
    id: threadId,
    organizationId,
    userId: owner,
    title: "Lease review",
  });
  await db.insert(chatThreadShares).values({
    threadId,
    organizationId,
    targetKind: "member",
    userId: colleague,
    role: "cowork",
    invitedByUserId: owner,
  });
  const cleanUp = async () => {
    await deleteOrganizationsForTest(db, [organizationId]);
    await db.delete(user).where(inArray(user.id, people));
  };
  return { cleanUp, colleague, organizationId, owner, threadId };
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("a chat tool approval against a share change (postgres)", () => {
    test("requires DATABASE_URL and STELLA_RUN_POSTGRES_TESTS=true", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  test("a colleague made a reader while their approval waits stores none", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const { cleanUp, colleague, organizationId, owner, threadId } =
        await seedSharedThread(db);
      const approve = async () =>
        await createChatToolGrant.handler(
          createTestHandlerContext<
            Parameters<typeof createChatToolGrant.handler>[0]
          >({
            scopedDb: NO_DB,
            safeDb: createMembershipSafeDb(markRlsDatabase(openClient().db), {
              organizationId,
              serverValidatedWorkspaceIds: [],
              userId: colleague,
            }),
            session: { activeOrganizationId: organizationId },
            user: { id: colleague },
            memberRole: sessionMemberRole("member"),
            body: { scope: "conversation", threadId, toolName: "web_search" },
            audit: NO_AUDIT,
          }),
        );
      let waiting: ReturnType<typeof approve> | undefined;
      try {
        await db.transaction(async (tx) => {
          await withAggregateLock({
            tx: testTransaction(tx),
            aggregate: "chatThread",
            id: { id: threadId, organizationId, userId: owner },
            mode: "update",
          });
          waiting = approve();
          await waitForExternalState({
            description: "the approval waits on the conversation",
            read: async () =>
              (await countHeldLockWaiters(
                async (text) => await tx.execute(sql.raw(text)),
              )) > 0,
          });
          await tx
            .update(chatThreadShares)
            .set({ role: "view" })
            .where(eq(chatThreadShares.threadId, threadId));
        });
        expect(await waiting).toMatchObject({ code: 404 });
        expect(
          await db.$count(chatToolGrants, eq(chatToolGrants.userId, colleague)),
        ).toBe(0);
      } finally {
        await waiting;
        await cleanUp();
      }
    });
  });

  // The first of the two is held inside its transaction, by a row it needs,
  // until the second waits for it.
  test.each(["storing", "disconnecting"] as const)(
    "a choice stored while its connection is removed stays nowhere, %s first",
    async (first) => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const setup = openClient();
        const { db } = setup;
        const { cleanUp, organizationId, owner, threadId } =
          await seedSharedThread(db);
        const connectorId = createSafeId<"mcpConnector">();
        const connectionId = createSafeId<"mcpUserConnection">();
        await db.insert(mcpConnectors).values({
          id: connectorId,
          slug: "notes",
          organizationId,
          displayName: "Notes",
          description: "",
          url: "https://mcp.example.test",
          authType: "none",
        });
        await db.insert(mcpUserConnections).values({
          id: connectionId,
          organizationId,
          connectorId,
          userId: owner,
          status: "connected",
          writePolicy: MCP_CONNECTION_WRITE_POLICY.allowWrites,
        });
        const [observer, gate, storing, disconnecting] = [
          openClient(),
          openClient(),
          openClient(),
          openClient(),
        ];
        const pidOf = async (client: typeof setup) => {
          const rows = await client.db
            .select({ pid: sql<number>`pg_backend_pid()` })
            .from(sql`(SELECT 1) AS backend_identity`);
          return rows.at(0)?.pid ?? panic("Backend identity missing");
        };
        const pids = {
          gate: await pidOf(gate),
          storing: await pidOf(storing),
          disconnecting: await pidOf(disconnecting),
        };
        const person = (client: typeof setup) => ({
          scopedDb: NO_DB,
          safeDb: createMembershipSafeDb(markRlsDatabase(client.db), {
            organizationId,
            serverValidatedWorkspaceIds: [],
            userId: owner,
          }),
          session: { activeOrganizationId: organizationId },
          user: { id: owner },
          memberRole: sessionMemberRole("member"),
          audit: auditRecorderDouble(),
        });
        const acts = {
          storing: async (): Promise<unknown> =>
            await createChatToolGrant.handler(
              createTestHandlerContext<
                Parameters<typeof createChatToolGrant.handler>[0]
              >({
                ...person(storing),
                body: {
                  scope: "always",
                  threadId,
                  toolName: "mcp__notes__search",
                },
              }),
            ),
          disconnecting: async (): Promise<unknown> =>
            await deleteMcpConnection.handler(
              createTestHandlerContext<
                Parameters<typeof deleteMcpConnection.handler>[0]
              >({ ...person(disconnecting), params: { connectionId } }),
            ),
        };
        const second = first === "storing" ? "disconnecting" : "storing";
        const running: Promise<unknown>[] = [];
        try {
          await gate.db.transaction(async (tx) => {
            // Storing refers to the connector, disconnecting deletes the
            // connection.
            await (first === "storing"
              ? tx
                  .select({ id: mcpConnectors.id })
                  .from(mcpConnectors)
                  .where(eq(mcpConnectors.id, connectorId))
                  .for("update")
              : tx
                  .select({ id: mcpUserConnections.id })
                  .from(mcpUserConnections)
                  .where(eq(mcpUserConnections.id, connectionId))
                  .for("update"));
            running.push(acts[first]());
            await waitForBlockedPid(observer.sql, {
              waitingPid: pids[first],
              holdingPid: pids.gate,
            });
            running.push(acts[second]());
            await waitForBlockedPid(observer.sql, {
              waitingPid: pids[second],
              holdingPid: pids[first],
            });
          });

          const removed = { id: connectionId };
          expect(await Promise.all(running)).toMatchObject(
            first === "storing"
              ? [{ created: true }, removed]
              : [removed, { code: 409 }],
          );
          expect(
            await db.$count(
              chatToolGrants,
              eq(chatToolGrants.mcpConnectorId, connectorId),
            ),
          ).toBe(0);
        } finally {
          await Promise.allSettled(running);
          await cleanUp();
        }
      });
    },
  );
}
