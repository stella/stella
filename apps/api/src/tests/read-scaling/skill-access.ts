import { panic } from "better-result";
import * as v from "valibot";

import { agentSkillGrants, agentSkills } from "@/api/db/schema";
import listAccess from "@/api/handlers/skills/access/list";
import removeAccess from "@/api/handlers/skills/access/remove";
import updateAccess from "@/api/handlers/skills/access/update";
import { isHttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";

import type { seedMemberBillingScaling } from "./member-billing-access";
import { measureWrite, seedGroupScaling } from "./organization-groups";

type OrganizationFixture = Awaited<ReturnType<typeof seedMemberBillingScaling>>;

/** The target skill has a direct organization grant and one inherited group grant.
 * More team skills, groups and members must not change the work for either. */
export const seedSkillAccessScaling = async (
  fixture: OrganizationFixture,
  size: number,
) => {
  const { organizationId, actorUserId } = fixture;
  const groups = await seedGroupScaling(fixture, size);
  const skills = Array.from({ length: size }, (_, index) => ({
    id: createSafeId<"agentSkill">(),
    organizationId,
    userId: actorUserId,
    scope: "team" as const,
    origin: "authored" as const,
    name: `Agreement review ${String(index)}`,
    slug: `agreement-review-${String(index)}`,
    body: "Read the agreement.",
    description: "Review an agreement for missing terms.",
    contentHash: "0".repeat(64),
  }));
  const skillId = skills.at(0)?.id ?? panic("Skill access needs a team skill");
  const inherited = {
    skillId: null,
    granteeType: "group" as const,
    granteeGroupId: groups.add.groupId,
    granteeUserId: null,
  };
  await groups.scopedDb(async (tx) => {
    await tx.insert(agentSkills).values(skills);
    await tx.insert(agentSkillGrants).values({
      ...inherited,
      organizationId,
      createdBy: actorUserId,
      tier: "view",
    });
  });
  return { ...groups, skillId, inherited };
};

type Fixture = Awaited<ReturnType<typeof seedSkillAccessScaling>>;

export const skillAccessScalingScenarios = [
  {
    name: "list direct and inherited skill access",
    definition: listAccess,
    measure: async ({ context, skillId }: Fixture) =>
      await runWithMeasuredQueryCounter(async (counter) => {
        const response = await listAccess.handler(
          createTestHandlerContext<Parameters<typeof listAccess.handler>[0]>({
            ...context,
            query: v.parse(listAccess.config.query, { skillId }),
          }),
        );
        if (isHttpStatusResponse(response) || response.grants.length !== 2) {
          return panic(
            "Skill access must return both direct and inherited grants",
          );
        }
        return {
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          rows: response.grants.length,
        };
      }),
  },
  {
    name: "set skill access for a group",
    definition: updateAccess,
    measure: async ({ context, inherited, skillId }: Fixture) =>
      await measureWrite(
        async () =>
          await updateAccess.handler(
            createTestHandlerContext<
              Parameters<typeof updateAccess.handler>[0]
            >({
              ...context,
              body: v.parse(updateAccess.config.body, {
                ...inherited,
                skillId,
                tier: "edit",
              }),
            }),
          ),
      ),
  },
  {
    name: "remove group access across all skills",
    definition: removeAccess,
    measure: async ({ context, inherited }: Fixture) =>
      await measureWrite(
        async () =>
          await removeAccess.handler(
            createTestHandlerContext<
              Parameters<typeof removeAccess.handler>[0]
            >({
              ...context,
              body: v.parse(removeAccess.config.body, inherited),
            }),
          ),
      ),
  },
];
