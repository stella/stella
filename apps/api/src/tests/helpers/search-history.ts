import type { SQL } from "bun";
import { inArray } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import type { RlsDatabaseMarker } from "@/api/db/scoped";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { NO_DB } from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

const INITIAL_MEMBERSHIP_CREATED_AT = new Date("2000-01-01T00:00:00.000Z");

export type HistoryFixture = {
  sql: SQL;
  db: GatedTestDb;
  rlsDb: GatedTestDb & RlsDatabaseMarker;
  organizationId: SafeId<"organization">;
  otherOrganizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  otherUserId: SafeId<"user">;
  ownerId: SafeId<"user">;
  memberId: string;
};

export const withHistory = async (
  connectionUrl: string,
  work: (fixture: HistoryFixture) => Promise<void>,
) => {
  await withGatedTestClients(connectionUrl, async ({ openClient }) => {
    const { db, sql: client } = openClient({ max: 4 });
    const organizationId = mintAuthProviderId<"organization">();
    const otherOrganizationId = mintAuthProviderId<"organization">();
    const userId = mintAuthProviderId<"user">();
    const otherUserId = mintAuthProviderId<"user">();
    const ownerId = mintAuthProviderId<"user">();
    const memberId = Bun.randomUUIDv7();
    const organizationIds = [organizationId, otherOrganizationId];
    const userIds = [userId, otherUserId, ownerId];
    await db.insert(user).values(
      userIds.map((id) => ({
        id,
        name: "History member",
        email: `${id}@example.test`,
      })),
    );
    try {
      await db.insert(organization).values(
        organizationIds.map((id) => ({
          id,
          name: "History organization",
          slug: id,
          createdAt: new Date(INITIAL_MEMBERSHIP_CREATED_AT),
        })),
      );
      for (const id of organizationIds) {
        await recordNewOrganizationAccessState(db, {
          organizationId: id,
          now: new Date(INITIAL_MEMBERSHIP_CREATED_AT),
        });
      }
      await db.insert(member).values([
        {
          id: memberId,
          organizationId,
          userId,
          role: "member",
          createdAt: new Date(INITIAL_MEMBERSHIP_CREATED_AT),
        },
        {
          id: Bun.randomUUIDv7(),
          organizationId,
          userId: otherUserId,
          role: "member",
          createdAt: new Date(INITIAL_MEMBERSHIP_CREATED_AT),
        },
        {
          id: Bun.randomUUIDv7(),
          organizationId,
          userId: ownerId,
          role: "owner",
          createdAt: new Date(INITIAL_MEMBERSHIP_CREATED_AT),
        },
        {
          id: Bun.randomUUIDv7(),
          organizationId: otherOrganizationId,
          userId,
          role: "owner",
          createdAt: new Date(INITIAL_MEMBERSHIP_CREATED_AT),
        },
      ]);
      const rlsDb = markRlsDatabase(db);
      await work({
        sql: client,
        db,
        rlsDb,
        organizationId,
        otherOrganizationId,
        userId,
        otherUserId,
        ownerId,
        memberId,
      });
    } finally {
      await deleteOrganizationsForTest(db, organizationIds);
      await db.delete(user).where(inArray(user.id, userIds));
    }
  });
};

export const historyAuditRecorder = (fixture: HistoryFixture) =>
  createBackgroundAuditRecorder({
    organizationId: fixture.organizationId,
    userId: fixture.userId,
    workspaceId: null,
    execution: {
      performer: { type: "user", id: fixture.userId },
      trigger: { type: "direct" },
    },
  });

export const historyIdentity = (fixture: HistoryFixture) => ({
  query: {
    expectedOrganizationId: fixture.organizationId,
    expectedUserId: fixture.userId,
  },
  audit: historyAuditRecorder(fixture),
  scopedDb: NO_DB,
  safeDb: createSafeDb(
    fixture.rlsDb,
    [],
    fixture.organizationId,
    fixture.userId,
  ),
  session: { activeOrganizationId: fixture.organizationId },
  user: { id: fixture.userId },
});
