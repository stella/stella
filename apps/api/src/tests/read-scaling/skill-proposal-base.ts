import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { createTestClock } from "@stll/test-kit";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  agentSkillProposals,
  agentSkillRevisions,
  agentSkills,
} from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import updateBase from "@/api/handlers/skills/proposals/base/update";
import { isHttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";

// All proposals pin revision one. Advancing the skill forces the measured
// request down the write path, even when the skill has many other proposals.
const measureBaseUpdate = async (raw: GatedTestDb, size: number) => {
  const db = markRlsDatabase(raw);
  const clock = createTestClock();
  const organizationId = mintAuthProviderId<"organization">();
  const userId = mintAuthProviderId<"user">();
  const skillId = createSafeId<"agentSkill">();
  try {
    await db.insert(organization).values({
      id: organizationId,
      name: "Review",
      slug: organizationId,
      createdAt: new Date(clock.now()),
    });
    await db
      .insert(user)
      .values({ id: userId, name: "Writer", email: `${userId}@example.test` });
    await db.insert(member).values({
      id: mintAuthProviderIdValue(),
      organizationId,
      userId,
      role: "owner",
      createdAt: new Date(clock.now()),
    });
    await db.insert(agentSkills).values({
      id: skillId,
      organizationId,
      userId,
      scope: "team",
      origin: "authored",
      name: "Example",
      slug: "example",
      description: "Example",
      body: "First",
      contentHash: "a".repeat(64),
    });
    const [base] = await db
      .select({ id: agentSkillRevisions.id })
      .from(agentSkillRevisions)
      .where(eq(agentSkillRevisions.skillId, skillId));
    if (!base) {
      panic("Missing starting revision");
    }
    const [target] = await db
      .insert(agentSkillProposals)
      .values(
        Array.from({ length: size }, () => ({
          skillId,
          organizationId,
          authorId: userId,
          baseRevisionId: base.id,
          body: "Change",
        })),
      )
      .returning({
        id: agentSkillProposals.id,
        updatedAt: agentSkillProposals.updatedAt,
      });
    if (!target) {
      panic("Missing proposal");
    }
    await db
      .update(agentSkills)
      .set({ body: "Second", contentHash: "b".repeat(64) })
      .where(eq(agentSkills.id, skillId));
    const context = createTestHandlerContext<
      Parameters<typeof updateBase.handler>[0]
    >({
      audit: auditRecorderDouble(),
      scopedDb: NO_DB,
      safeDb: createSafeDb(db, [], organizationId, userId),
      user: { id: userId },
      session: { activeOrganizationId: organizationId },
      memberRole: sessionMemberRole("owner"),
      body: { expectedUpdatedAt: target.updatedAt.toISOString() },
      params: { skillId, proposalId: target.id },
    });
    return await runWithMeasuredQueryCounter(async (counter) => {
      const response = await updateBase.handler(context);
      if (
        isHttpStatusResponse(response) ||
        response.baseRevisionId === base.id
      ) {
        panic("Expected an updated proposal base");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
      };
    });
  } finally {
    await deleteOrganizationsForTest(db, [organizationId]);
    await db.delete(user).where(eq(user.id, userId));
  }
};
export const skillProposalBaseScenario = {
  name: "skill proposal base",
  definition: updateBase,
  measure: measureBaseUpdate,
};
