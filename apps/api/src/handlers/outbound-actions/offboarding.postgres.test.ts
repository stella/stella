import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import { chatThreads, outboundActions } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { removeOrganizationMemberInTransaction } from "@/api/lib/member-assignment-offboarding";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { outboundActionInEveryState } from "@/api/tests/helpers/outbound-action-rows";

const databaseUrl = process.env["DATABASE_URL"];

const runPostgres = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const clock = createTestClock();

describe.skipIf(!runPostgres)("outbound action offboarding", () => {
  test("member removal clears what never left and retains what was sent or may have been", async () => {
    const url = databaseUrl ?? panic("DATABASE_URL required");
    await withGatedTestClients(url, async ({ openClient }) => {
      const { db } = openClient();
      const organizationId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const actorUserId = mintAuthProviderId<"user">();
      const memberId = Bun.randomUUIDv7();
      const threadId = createSafeId<"chatThread">();
      await db.insert(user).values(
        [userId, actorUserId].map((id) => ({
          id,
          name: "Action member",
          email: `${id}@example.test`,
        })),
      );
      try {
        await db.insert(organization).values({
          id: organizationId,
          name: "Action organization",
          slug: organizationId,
          createdAt: new Date(clock.now()),
        });
        await db.insert(member).values({
          id: memberId,
          organizationId,
          userId,
          role: "member",
          createdAt: new Date(clock.now()),
        });
        await db.insert(chatThreads).values({
          id: threadId,
          organizationId,
          userId,
          title: "Prepared actions",
        });
        const actions = outboundActionInEveryState({
          organizationId,
          userId,
          chatThreadId: threadId,
        });
        await db.insert(outboundActions).values(actions);
        await db.transaction(async (tx) => {
          await removeOrganizationMemberInTransaction(tx, {
            organizationId,
            userId,
            memberId,
            actor: { type: "user", userId: actorUserId },
          });
        });
        const remaining = await db
          .select({
            id: outboundActions.id,
            status: outboundActions.status,
          })
          .from(outboundActions)
          .where(eq(outboundActions.organizationId, organizationId));
        const expected = actions
          .filter(({ status }) => status === "sending" || status === "sent")
          .map(({ id, status }) => ({ id, status }));
        expect(remaining).toHaveLength(expected.length);
        expect(remaining).toEqual(expect.arrayContaining(expected));
      } finally {
        await deleteOrganizationsForTest(db, [organizationId]);
        await db.delete(user).where(eq(user.id, userId));
        await db.delete(user).where(eq(user.id, actorUserId));
      }
    });
  });
});
