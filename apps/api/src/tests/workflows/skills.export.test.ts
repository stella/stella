import { eq } from "drizzle-orm";

import { ZipArchive } from "@stll/docx-core/zip";

import { agentSkillResources, agentSkills } from "@/api/db/schema";
import exportSkill from "@/api/handlers/skills/export";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { AuditEvent } from "@/api/lib/audit-log";
import {
  insertTestSkill,
  skillHandlerContext,
} from "@/api/tests/helpers/agent-skill-db";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  exportSkill,
  "exporting a private skill delivers its files to the owner alone and leaves the skill unchanged",
  async (verify, { testDb, ids }) => {
    const body = "Compare the lease with `references/checklist.md`.";
    const checklist = "- strany\n- lhůta\n";
    const { orgA: organizationId, userA1: userId } = ids;
    const slug = `export-${Bun.randomUUIDv7().slice(-10)}`;
    const skillId = await insertTestSkill(testDb, {
      organizationId,
      userId,
      slug,
      body,
    });
    const store = startFakeS3();
    try {
      await testDb.insert(agentSkillResources).values({
        organizationId,
        skillId,
        path: "references/checklist.md",
        content: checklist,
        sizeBytes: new TextEncoder().encode(checklist).byteLength,
      });
      const auditEvents: AuditEvent[] = [];
      const request = (caller: typeof userId) =>
        skillHandlerContext<Parameters<typeof exportSkill.handler>[0]>({
          testDb,
          organizationId,
          userId: caller,
          role: "member",
          auditEvents,
          params: { skillId },
          query: { format: "skill", state: "published" },
        });
      const readSkill = async () => ({
        skills: await testDb
          .select()
          .from(agentSkills)
          .where(eq(agentSkills.id, skillId)),
        resources: await testDb
          .select()
          .from(agentSkillResources)
          .where(eq(agentSkillResources.skillId, skillId)),
      });
      const skill = await readSkill();
      const read = async () => ({
        ...(await readSkill()),
        files: store.objects.size,
        audited: auditEvents.map(({ action, resourceId }) => ({
          action,
          resourceId,
        })),
      });
      await verify({
        read,
        before: { ...skill, files: 0, audited: [] },
        refused: request(ids.userA2),
        refusal: {
          code: 404,
          response: {
            code: "skill_package_skill_not_found",
            message: "Skill not found",
          },
        },
        retry: request(userId),
        delivery: {
          metadata: {
            userId,
            rights: {
              permissions: { chat: ["create"] },
              featureId: null,
              scopes: ["stella:skills"],
            },
            organizationId,
            fileName: `${slug}.skill`,
            contentType: "application/zip",
            source: {
              type: "stored",
              workspaceId: null,
              requiredWorkspaceIds: [],
              keyspace: "exports",
              keyPrefix: `exports/${organizationId}/skills/${skillId}/`,
            },
          },
          besideDownload: {
            format: "skill",
            publication: "published",
            state: "published",
          },
          readContents: async (bytes) => {
            const entries = (await ZipArchive.read(bytes)).entries();
            const textOf = async (path: string) =>
              await entries
                .find((entry) => entry.path === `${slug}/${path}`)
                ?.text();
            return {
              instructions: (await textOf("SKILL.md"))?.includes(body),
              checklist: await textOf("references/checklist.md"),
            };
          },
          expectedContents: { instructions: true, checklist },
        },
        after: {
          ...skill,
          files: 1,
          audited: [{ action: AUDIT_ACTION.DOWNLOAD, resourceId: skillId }],
        },
      });
    } finally {
      store.stop();
      await testDb.delete(agentSkills).where(eq(agentSkills.id, skillId));
    }
  },
);
