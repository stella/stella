import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";

import { waitForExternalState } from "@stll/property-testing/external-state";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  chatAgentPermissions,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import createAgentPermission from "@/api/handlers/chat/agent-permissions/create";
import { createResponseSet } from "@/api/http/context";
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
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { countHeldLockWaiters } from "@/api/tests/helpers/held-lock-waiters";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const createdAt = new Date("2026-11-02T08:30:00.000Z");

const seedMember = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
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
  await db.insert(user).values({
    id: userId,
    name: "Harbour colleague",
    email: `${userId}@harbour.example`,
  });
  await db.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId,
    userId,
    role: "member",
    createdAt,
  });
  const cleanUp = async () => {
    await deleteOrganizationsForTest(db, [organizationId]);
    await db.delete(user).where(eq(user.id, userId));
  };
  return { cleanUp, organizationId, userId };
};

if (!databaseUrl || !runPostgresTests) {
  describe.skip("an agent permission stored twice at once (postgres)", () => {
    test("requires DATABASE_URL and STELLA_RUN_POSTGRES_TESTS=true", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  test("two sessions storing the same permission at once keep one entry and one audit event", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const { cleanUp, organizationId, userId } = await seedMember(db);
      const owner = { organizationId, userId };
      let audits = 0;
      const store = async () => {
        const session = markRlsDatabase(openClient().db);
        const scope = {
          organizationId,
          serverValidatedWorkspaceIds: [],
          userId,
        };
        return await createAgentPermission.handler(
          createTestHandlerContext<
            Parameters<typeof createAgentPermission.handler>[0]
          >({
            scopedDb: createMembershipScopedDb(session, scope),
            safeDb: createMembershipSafeDb(session, scope),
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            memberRole: sessionMemberRole("member"),
            body: { harness: "antigravity", subject: { type: "web_search" } },
            params: {},
            query: {},
            set: createResponseSet(),
            request: new Request(
              "https://example.test/v1/chat/agent-permissions",
              {
                method: "POST",
              },
            ),
            route: "/v1/chat/agent-permissions",
            audit: auditRecorderDouble((events) => {
              audits += events.length;
            }),
          }),
        );
      };
      const waiting: ReturnType<typeof store>[] = [];
      try {
        await db.transaction(async (tx) => {
          await withAggregateLock({
            tx: testTransaction(tx),
            aggregate: "chatToolGrants",
            id: owner,
          });
          waiting.push(store(), store());
          await waitForExternalState({
            description: "a store waits on the member's approvals",
            read: async () =>
              (await countHeldLockWaiters(
                async (text) => await tx.execute(sql.raw(text)),
              )) > 0,
          });
        });
        const [first, second] = await Promise.all(waiting);
        const rows = await db
          .select({ id: chatAgentPermissions.id })
          .from(chatAgentPermissions)
          .where(eq(chatAgentPermissions.userId, userId));
        expect(rows).toHaveLength(1);
        expect(first).toMatchObject({
          ...rows[0],
          harness: "antigravity",
          subject: { type: "web_search" },
        });
        expect(second).toEqual(first);
        expect(audits).toBe(1);
      } finally {
        await Promise.allSettled(waiting);
        await cleanUp();
      }
    });
  });
}
