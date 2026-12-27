import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  comments,
  entities,
  notifications,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

// timeout: each test opens gated clients on a shared database and seeds an organization first.
setDefaultTimeout(60_000);
const clock = createTestClock();
const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

if (!databaseUrl || !runPostgresTests) {
  describe.skip("notifications beside a held comment (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests).toBe(true);
    });
  });
} else {
  // Deleting a comment locks it and then its notifications. A notification
  // that asked for the comment while being read or emailed would wait for that
  // delete, which waits for the notification.
  test("reading and emailing a notification take no lock on its comment", async () => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const { db: reader } = openClient({
        connection: { lock_timeout: 2000, statement_timeout: 20_000 },
      });
      const organizationId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const workspaceId = createSafeId<"workspace">();
      const entityId = createSafeId<"entity">();
      const commentId = createSafeId<"comment">();
      const notificationId = createSafeId<"notification">();
      await db.insert(user).values({
        id: userId,
        name: "Comment reader",
        email: `${userId}@example.test`,
      });
      try {
        const now = new Date(clock.now());
        await db.insert(organization).values({
          id: organizationId,
          name: "Comment organization",
          slug: organizationId,
          createdAt: now,
        });
        await recordNewOrganizationAccessState(db, { organizationId, now });
        await db.insert(member).values({
          id: Bun.randomUUIDv7(),
          organizationId,
          userId,
          role: "member",
          createdAt: now,
        });
        await db.insert(workspaces).values({
          id: workspaceId,
          organizationId,
          name: "Comment matter",
          reference: workspaceId,
        });
        await db.insert(workspaceMembers).values({ workspaceId, userId });
        await db.insert(entities).values({
          id: entityId,
          workspaceId,
          kind: "task",
          name: "Review the lease",
        });
        await db.insert(comments).values({
          id: commentId,
          workspaceId,
          entityId,
          body: "Please check",
          authorId: userId,
        });
        await db.insert(notifications).values({
          id: notificationId,
          kind: NOTIFICATION_KIND.MENTION,
          metadata: { actorName: "Ada" },
          entityType: "entity",
          entityId,
          workspaceId,
          commentId,
          organizationId,
          userId,
          idempotencyKey: `test:held-comment:${commentId}`,
        });

        const write = async (
          values: Partial<typeof notifications.$inferInsert>,
        ) =>
          await reader
            .update(notifications)
            .set(values)
            .where(eq(notifications.id, notificationId))
            .returning({ id: notifications.id });

        await db.transaction(async (holder) => {
          await holder
            .select({ id: comments.id })
            .from(comments)
            .where(eq(comments.id, commentId))
            .for("update");
          for (const values of [
            { emailClaimedAt: now },
            { emailClaimedAt: null },
            { readAt: now },
          ]) {
            expect(await write(values)).toHaveLength(1);
          }
          // Naming the comment does ask for it: the row is truly held.
          const waited = await rejectionOf(write({ commentId }));
          expect(isPgError(waited, PG_ERROR.LOCK_NOT_AVAILABLE)).toBe(true);
        });
        expect(await write({ commentId })).toHaveLength(1);
      } finally {
        await deleteOrganizationsForTest(db, [organizationId]);
        await db.delete(user).where(inArray(user.id, [userId]));
      }
    });
  });
}
