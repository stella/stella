import { panic } from "better-result";
import { eq } from "drizzle-orm";

import {
  agentSkillDraftFiles,
  agentSkillDrafts,
  agentSkillResources,
} from "@/api/db/schema";
import discardDraft from "@/api/handlers/skills/draft/delete";
import publishSkill from "@/api/handlers/skills/publish";
import { isHttpStatusResponse } from "@/api/http/status";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";

import type { seedSkillExportScaling } from "./skill-export";

type SkillFixture = Awaited<ReturnType<typeof seedSkillExportScaling>>;

/** A draft that rewrites every file of the skill. Answers its version. */
const draftEveryFile = async ({
  organizationId,
  scopedDb,
  skillId,
  userId,
}: SkillFixture): Promise<string> =>
  await scopedDb(async (tx) => {
    const draft = { contentHash: "1".repeat(64), organizationId, skillId };
    const [stored] = await tx
      .insert(agentSkillDrafts)
      .values(draft)
      .onConflictDoUpdate({ target: agentSkillDrafts.skillId, set: draft })
      .returning({ updatedAt: agentSkillDrafts.updatedAt });
    const version = stored?.updatedAt.toISOString() ?? panic("Missing draft");
    const files = await tx
      .select({ id: agentSkillResources.id, path: agentSkillResources.path })
      .from(agentSkillResources)
      .where(eq(agentSkillResources.skillId, skillId));
    const content = `Revised ${version}\n`;
    await tx.insert(agentSkillDraftFiles).values(
      files.map(({ id, path }) => ({
        content,
        id: createSafeId<"agentSkillResource">(),
        organizationId,
        path,
        resourceId: id,
        sizeBytes: content.length,
        skillId,
        updatedBy: userId,
      })),
    );
    return version;
  });

const contextOf = (fixture: SkillFixture) => ({
  audit: fixture.recordAuditEvent,
  memberRole: sessionMemberRole("member"),
  params: { skillId: fixture.skillId },
  safeDb: fixture.safeDb,
  scopedDb: fixture.scopedDb,
  session: { activeOrganizationId: fixture.organizationId },
  user: { email: fixture.email, id: fixture.userId },
});

/** Both end a draft that changes as many files as the skill holds. */
export const skillPublicationScalingScenarios = [
  {
    name: "publish a skill",
    definition: publishSkill,
    measure: async (fixture: SkillFixture) => {
      const expectedUpdatedAt = await draftEveryFile(fixture);
      return await runWithMeasuredQueryCounter(async (counter) => {
        const response = await publishSkill.handler(
          createTestHandlerContext<Parameters<typeof publishSkill.handler>[0]>({
            ...contextOf(fixture),
            body: { conflict: "refuse", expectedUpdatedAt },
          }),
        );
        if (isHttpStatusResponse(response)) {
          panic("Expected a published skill");
        }
        return {
          rows: 1,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
        };
      });
    },
  },
  {
    name: "discard a skill draft",
    definition: discardDraft,
    measure: async (fixture: SkillFixture) => {
      const expectedUpdatedAt = await draftEveryFile(fixture);
      return await runWithMeasuredQueryCounter(async (counter) => {
        const response = await discardDraft.handler(
          createTestHandlerContext<Parameters<typeof discardDraft.handler>[0]>({
            ...contextOf(fixture),
            body: { expectedUpdatedAt },
          }),
        );
        if (isHttpStatusResponse(response)) {
          panic("Expected a discarded draft");
        }
        return {
          rows: 1,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
        };
      });
    },
  },
];
