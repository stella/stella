import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db";
import { agentSkillGrants, agentSkills, auditLogs } from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import previewShare from "@/api/handlers/skills/preview-share";
import shareSkill from "@/api/handlers/skills/share";
import { AUDIT_RESOURCE_TYPE, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  type ContendingWriters,
  withContendingWriters,
} from "@/api/tests/helpers/contending-writers";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

const seedAccess = async ({ holder, waiter, race }: ContendingWriters) => {
  const { db } = waiter;
  const {
    organizationId,
    actorUserId: ownerId,
    members,
    cleanup,
  } = await seedMemberBillingScaling(db, 5);
  const [firstAdminId, secondAdminId, readerId, colleagueId] = members
    .map(({ userId }) => userId)
    .filter((userId) => userId !== ownerId);
  if (!firstAdminId || !secondAdminId || !readerId || !colleagueId) {
    return panic("Expected four members");
  }
  const database = markRlsDatabase(db);
  const skillId = createSafeId<"agentSkill">();
  await createScopedDb(
    database,
    [],
    organizationId,
    ownerId,
  )(async (tx) => {
    // The insert gives the whole organization its reading grant.
    await tx.insert(agentSkills).values({
      id: skillId,
      organizationId,
      userId: ownerId,
      scope: "team",
      origin: "authored",
      slug: `review-${skillId}`,
      name: "Review",
      description: "Review clauses",
      metadata: {},
      contentHash: "0".repeat(64),
      body: "Read the references.",
      enabled: true,
    });
    await tx.insert(agentSkillGrants).values(
      [firstAdminId, secondAdminId].map((granteeUserId) => ({
        organizationId,
        skillId,
        tier: "admin" as const,
        granteeType: "user" as const,
        granteeUserId,
        createdBy: ownerId,
      })),
    );
  });
  const personal = (granteeUserId: SafeId<"user">) => ({
    skillId,
    granteeType: "user" as const,
    granteeGroupId: null,
    granteeUserId,
  });
  const context = (
    userId: SafeId<"user">,
    safeDb: SafeDb = createSafeDb(database, [], organizationId, userId),
  ) => ({
    safeDb,
    scopedDb: NO_DB,
    audit: createAuditRecorder({
      organizationId,
      workspaceId: null,
      userId,
      request: new Request("https://example.test/skill-access"),
      server: null,
    }),
    session: { activeOrganizationId: organizationId },
    user: { id: userId },
    memberRole: sessionMemberRole(userId === ownerId ? "owner" : "member"),
  });
  const give = async (
    granteeUserId: typeof readerId,
    tier: "edit" | "admin",
  ) => {
    const caller = {
      ...context(secondAdminId),
      audit: auditRecorderDouble(),
      params: { skillId },
    };
    const preview = await previewShare.handler(
      createTestHandlerContext<Parameters<typeof previewShare.handler>[0]>(
        caller,
      ),
    );
    if (!("reviewId" in preview)) {
      return panic("Expected a published skill");
    }
    const result = await shareSkill.handler(
      createTestHandlerContext<Parameters<typeof shareSkill.handler>[0]>({
        ...caller,
        body: {
          reviewId: preview.reviewId,
          acknowledged: [],
          changes: [
            {
              granteeType: "user",
              granteeUserId,
              granteeGroupId: null,
              previous: null,
              tier,
            },
          ],
        },
      }),
    );
    if (!("success" in result)) {
      return panic("Expected a reviewed grant");
    }
  };
  const read = async () => ({
    grants: new Set(
      await db
        .select({
          skillId: agentSkillGrants.skillId,
          granteeType: agentSkillGrants.granteeType,
          granteeUserId: agentSkillGrants.granteeUserId,
          tier: agentSkillGrants.tier,
        })
        .from(agentSkillGrants)
        .where(eq(agentSkillGrants.organizationId, organizationId)),
    ),
    events: await db
      .select({
        userId: auditLogs.userId,
        action: auditLogs.action,
        resourceId: auditLogs.resourceId,
        changes: auditLogs.changes,
        metadata: auditLogs.metadata,
      })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, organizationId),
          eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.AGENT_SKILL),
        ),
      )
      .orderBy(auditLogs.createdAt),
  });
  const grant = (granteeUserId: SafeId<"user">, tier: "edit" | "admin") => ({
    skillId,
    granteeType: "user" as const,
    granteeUserId,
    tier,
  });
  return {
    cleanup,
    fixture: {
      organizationId,
      holder,
      race,
      skillId,
      firstAdminId,
      secondAdminId,
      readerId,
      colleagueId,
      personal,
      give,
      context,
      read,
      grant,
      everyone: {
        skillId,
        granteeType: "organization" as const,
        granteeUserId: null,
        tier: "view" as const,
      },
    },
  };
};

type AccessFixture = Awaited<ReturnType<typeof seedAccess>>["fixture"];

/**
 * A team skill everyone in the organization reads and two of its members
 * administer by a grant of their own.
 */
export const withSkillAccessWorkflow = async (
  databaseUrl: string,
  run: (fixture: AccessFixture) => Promise<void>,
) =>
  await withContendingWriters(databaseUrl, async (writers) => {
    const { cleanup, fixture } = await seedAccess(writers);
    try {
      await run(fixture);
    } finally {
      await cleanup();
    }
  });
