import { and, eq } from "drizzle-orm";

import { ZipArchive } from "@stll/docx-core/zip";

import {
  agentSkillResources,
  agentSkills,
  type AgentSkillScope,
  auditLogs,
} from "@/api/db/schema";
import uploadSkill from "@/api/handlers/skills/upload";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { seedSkillExportScaling } from "@/api/tests/read-scaling/skill-export";

testPostgresWriteWorkflow(
  uploadSkill,
  "a member cannot install a pack for the team, and their own install, also when it is sent twice, stores its files once without archiver metadata, in use at once",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const {
        cleanup,
        skillId: neighbor,
        organizationId,
        userId,
        safeDb,
        scopedDb,
        recordAuditEvent,
      } = await seedSkillExportScaling(openClient().db, 1);
      try {
        const zip = new ZipArchive();
        zip.set(
          "SKILL.md",
          "---\nname: filing-review\ndescription: Review a filing.\n---\n\nCheck the deadline.\n",
        );
        zip.set("references/deadlines.md", "# Deadlines\n");
        zip.set("references/._deadlines.md", "archiver metadata");
        zip.set("__MACOSX/deadlines.md", "archiver metadata");
        const { buffer } = await zip.generate({ compression: "store" });
        const upload = (scope: AgentSkillScope) =>
          createTestHandlerContext<Parameters<typeof uploadSkill.handler>[0]>({
            audit: recordAuditEvent,
            safeDb,
            scopedDb,
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            memberRole: sessionMemberRole("member"),
            request: new Request("https://example.test/v1/skills/upload", {
              method: "POST",
            }),
            body: {
              scope,
              file: new File([buffer], "filing-review.zip", {
                type: "application/zip",
              }),
            },
          });
        const read = async () =>
          await scopedDb(async (tx) => ({
            skills: new Set(
              await tx
                .select({
                  id: agentSkills.id,
                  userId: agentSkills.userId,
                  scope: agentSkills.scope,
                  origin: agentSkills.origin,
                  enabled: agentSkills.enabled,
                  publication: agentSkills.publication,
                  name: agentSkills.name,
                  body: agentSkills.body,
                })
                .from(agentSkills)
                .where(eq(agentSkills.organizationId, organizationId)),
            ),
            files: new Set(
              await tx
                .select({
                  skillId: agentSkillResources.skillId,
                  path: agentSkillResources.path,
                  content: agentSkillResources.content,
                })
                .from(agentSkillResources)
                .where(eq(agentSkillResources.organizationId, organizationId)),
            ),
            events: await tx
              .select({
                userId: auditLogs.userId,
                action: auditLogs.action,
                resourceId: auditLogs.resourceId,
              })
              .from(auditLogs)
              .where(
                and(
                  eq(auditLogs.organizationId, organizationId),
                  eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.AGENT_SKILL),
                ),
              ),
          }));
        const skills = [
          {
            id: neighbor,
            userId,
            scope: "private",
            origin: "authored",
            ...INSTALLED_SKILL_USE,
            name: "Export scaling",
            body: "Read the references.",
          },
        ];
        const files = [
          {
            skillId: neighbor,
            path: "references/ref-0000.md",
            content: "Reference 0\n",
          },
        ];
        await verify({
          read,
          before: {
            skills: new Set(skills),
            files: new Set(files),
            events: [],
          },
          refused: upload("team"),
          refusal: {
            code: 403,
            response: {
              message: "Only admins and owners can install team skills",
            },
          },
          retry: () => upload("private"),
          replay: "stored-response",
          seededIds: [neighbor],
          created: (id) => ({
            skills: new Set([
              ...skills,
              {
                id,
                userId,
                scope: "private",
                origin: "upload",
                ...INSTALLED_SKILL_USE,
                name: "filing-review",
                body: "Check the deadline.",
              },
            ]),
            files: new Set([
              ...files,
              {
                skillId: id,
                path: "references/deadlines.md",
                content: "# Deadlines\n",
              },
            ]),
            events: [{ userId, action: AUDIT_ACTION.CREATE, resourceId: id }],
          }),
          createdResponse: {
            idKey: "id",
            expected: (id) => ({
              id,
              name: "filing-review",
              skippedFiles: [],
            }),
          },
        });
      } finally {
        await cleanup();
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
