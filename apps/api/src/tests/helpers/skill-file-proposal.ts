import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { agentSkillGrants, agentSkills } from "@/api/db/schema";
import reviewSkillProposal from "@/api/handlers/skills/proposals/review";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import {
  insertTestSkill,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

export const seedSkillForFileReview = async (
  testDb: TestDatabase,
  ids: TestIds,
) => {
  const skillId = await insertTestSkill(testDb, {
    organizationId: ids.orgA,
    userId: ids.userA1,
    scope: "team",
    body: "Original instructions.",
  });
  await testDb.insert(agentSkillGrants).values([
    {
      organizationId: ids.orgA,
      skillId,
      granteeType: "user",
      granteeUserId: ids.userA1,
      tier: "edit",
      createdBy: ids.userAdmin,
    },
    {
      organizationId: ids.orgA,
      skillId,
      granteeType: "user",
      granteeUserId: ids.userA2,
      tier: "admin",
      createdBy: ids.userAdmin,
    },
  ]);
  await testDb
    .update(agentSkills)
    .set({ reviewPolicy: "second_admin" })
    .where(eq(agentSkills.id, skillId));
  return skillId;
};

export const proposedSkillSaveId = (result: unknown) => {
  if (
    typeof result === "object" &&
    result !== null &&
    "proposalId" in result &&
    typeof result.proposalId === "string"
  ) {
    return toSafeId<"agentSkillProposal">(result.proposalId);
  }
  return panic(`Expected a proposal in ${JSON.stringify(result)}`);
};

export const decideFileProposal = async (
  testDb: TestDatabase,
  ids: TestIds,
  skillId: SafeId<"agentSkill">,
  proposalId: SafeId<"agentSkillProposal">,
  decision: "accepted" | "rejected",
) =>
  await reviewSkillProposal.handler(
    skillHandlerContext<Parameters<typeof reviewSkillProposal.handler>[0]>({
      testDb,
      organizationId: ids.orgA,
      userId: ids.userAdmin,
      params: { skillId, proposalId },
      body: { decision },
    }),
  );
