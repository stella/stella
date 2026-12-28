import { panic } from "better-result";
import { eq } from "drizzle-orm";

import {
  agentSkillDraftFiles,
  agentSkillDrafts,
  agentSkillResources,
  agentSkills,
} from "@/api/db/schema";
import discardDraft from "@/api/handlers/skills/draft/delete";
import getDraftFile from "@/api/handlers/skills/draft/files/get";
import reviewDraft from "@/api/handlers/skills/draft/get";
import publishSkill from "@/api/handlers/skills/publish";
import { isHttpStatusResponse } from "@/api/http/status";
import { workingCopyVersion } from "@/api/lib/agent-skills/copy-version";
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
      .returning({ draftWrites: agentSkillDrafts.copyWrites });
    const [skill] = await tx
      .select({ skillWrites: agentSkills.copyWrites })
      .from(agentSkills)
      .where(eq(agentSkills.id, skillId));
    const version = workingCopyVersion({
      draftWrites: stored?.draftWrites ?? panic("Missing draft"),
      skillWrites: skill?.skillWrites ?? panic("Missing skill"),
    });
    const files = await tx
      .select({ id: agentSkillResources.id, path: agentSkillResources.path })
      .from(agentSkillResources)
      .where(eq(agentSkillResources.skillId, skillId));
    const content = `Revised ${version}\n`;
    // An earlier scenario may have left its draft of the same files.
    await tx
      .delete(agentSkillDraftFiles)
      .where(eq(agentSkillDraftFiles.skillId, skillId));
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

/** Each works on a draft that changes as many files as the skill holds. */
export const skillPublicationScalingScenarios = [
  {
    name: "review a skill draft",
    budget: { maxStatements: 8, maxTransactionRoundTrips: 2 },
    definition: reviewDraft,
    measure: async (fixture: SkillFixture) => {
      await draftEveryFile(fixture);
      return await runWithMeasuredQueryCounter(async (counter) => {
        const response = await reviewDraft.handler(
          createTestHandlerContext<Parameters<typeof reviewDraft.handler>[0]>(
            contextOf(fixture),
          ),
        );
        if (isHttpStatusResponse(response) || response.changes === null) {
          return panic("Expected a draft to review");
        }
        return {
          rows: response.changes.files.length,
          responseBytes: Buffer.byteLength(JSON.stringify(response)),
          statements: counter.count,
          transactionRoundTrips: counter.transactions,
        };
      });
    },
  },
  {
    name: "read one file of a skill draft",
    budget: { maxStatements: 6, maxTransactionRoundTrips: 2 },
    definition: getDraftFile,
    measure: async (fixture: SkillFixture) => {
      await draftEveryFile(fixture);
      const { fileId } = await fixture.scopedDb(async (tx) => {
        const [file] = await tx
          .select({ fileId: agentSkillDraftFiles.id })
          .from(agentSkillDraftFiles)
          .where(eq(agentSkillDraftFiles.skillId, fixture.skillId))
          .limit(1);
        return file ?? panic("Missing draft file");
      });
      return await runWithMeasuredQueryCounter(async (counter) => {
        const response = await getDraftFile.handler(
          createTestHandlerContext<Parameters<typeof getDraftFile.handler>[0]>({
            ...contextOf(fixture),
            params: { fileId, skillId: fixture.skillId },
          }),
        );
        if (isHttpStatusResponse(response)) {
          panic("Expected a draft file");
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
    name: "publish a skill",
    budget: { maxStatements: 19, maxTransactionRoundTrips: 6 },
    definition: publishSkill,
    measure: async (fixture: SkillFixture) => {
      const expectedCopyVersion = await draftEveryFile(fixture);
      return await runWithMeasuredQueryCounter(async (counter) => {
        const response = await publishSkill.handler(
          createTestHandlerContext<Parameters<typeof publishSkill.handler>[0]>({
            ...contextOf(fixture),
            body: { conflict: "refuse", expectedCopyVersion },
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
    budget: { maxStatements: 10, maxTransactionRoundTrips: 4 },
    definition: discardDraft,
    measure: async (fixture: SkillFixture) => {
      const expectedCopyVersion = await draftEveryFile(fixture);
      return await runWithMeasuredQueryCounter(async (counter) => {
        const response = await discardDraft.handler(
          createTestHandlerContext<Parameters<typeof discardDraft.handler>[0]>({
            ...contextOf(fixture),
            body: { expectedCopyVersion },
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
