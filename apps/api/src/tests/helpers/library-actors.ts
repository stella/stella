import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import { member } from "@/api/db/auth-schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

const seedLibraryActors = async ({
  db,
  organizationId,
  actorUserId,
  targetMemberId,
}: Awaited<ReturnType<typeof seedMemberBillingScaling>>) => {
  const [intern] = await db
    .update(member)
    .set({ role: "intern" })
    .where(
      and(
        eq(member.organizationId, organizationId),
        eq(member.id, targetMemberId),
      ),
    )
    .returning({ userId: member.userId });
  if (!intern) {
    return panic("Missing library workflow intern");
  }
  const internId = brandPersistedUserId(intern.userId);
  const database = markRlsDatabase(db);
  const scope = createScopedDb(database, [], organizationId, actorUserId);
  const context = (role: "intern" | "owner") => {
    const userId = role === "owner" ? actorUserId : internId;
    const request = new Request("https://example.test/library", {
      method: "DELETE",
    });
    return {
      memberRole: sessionMemberRole(role),
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      request,
      safeDb: createSafeDb(database, [], organizationId, userId),
      scopedDb: createScopedDb(database, [], organizationId, userId),
      audit: createAuditRecorder({
        organizationId,
        workspaceId: null,
        userId,
        request,
        server: null,
      }),
    };
  };

  return { db, organizationId, actorUserId, internId, scope, context };
};

export type LibraryActors = Awaited<ReturnType<typeof seedLibraryActors>>;

export const withLibraryActors = async (
  databaseUrl: string,
  run: (actors: LibraryActors) => Promise<void>,
) =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const seed = await seedMemberBillingScaling(openClient().db, 2);
    try {
      await run(await seedLibraryActors(seed));
    } finally {
      await seed.cleanup();
    }
  });
