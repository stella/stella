import { expect } from "bun:test";
import { and, eq } from "drizzle-orm";

import { SKILL_RESOURCE_REFUSAL_CODE } from "@stll/api-contract";

import { agentSkillResources, agentSkills, auditLogs } from "@/api/db/schema";
import deleteResource from "@/api/handlers/skills/resources/delete";
import { unwrapStatus } from "@/api/http/status";
import { hashSkillPackageContent } from "@/api/lib/agent-skills/content-hash";
import { workingCopyVersion } from "@/api/lib/agent-skills/copy-version";
import { NEW_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { seedSkillExportScaling } from "@/api/tests/read-scaling/skill-export";

testPostgresWriteWorkflow(
  deleteResource,
  "a missing path preserves the skill base, removing a file advances it once and protects the remaining file from stale requests",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      // Starting ahead of the clock exercises the trigger's exact 1 ms floor.
      const start = new Date("2099-01-01T00:00:00.000Z");
      const next = new Date(start.getTime() + 1);
      const {
        cleanup,
        expectedCopyVersion,
        skillId,
        organizationId,
        userId,
        safeDb,
        scopedDb,
        recordAuditEvent,
      } = await seedSkillExportScaling(openClient().db, 2, {
        updatedAt: start,
        use: NEW_SKILL_USE,
      });
      try {
        const remove = (path: string) =>
          createTestHandlerContext<
            Parameters<typeof deleteResource.handler>[0]
          >({
            audit: recordAuditEvent,
            safeDb,
            scopedDb,
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            memberRole: sessionMemberRole("member"),
            params: { skillId },
            body: { path, expectedCopyVersion },
          });
        const read = async () =>
          await scopedDb(async (tx) => ({
            skill: await tx
              .select({
                id: agentSkills.id,
                updatedAt: agentSkills.updatedAt,
                contentHash: agentSkills.contentHash,
              })
              .from(agentSkills)
              .where(eq(agentSkills.id, skillId)),
            files: await tx
              .select({
                path: agentSkillResources.path,
                content: agentSkillResources.content,
              })
              .from(agentSkillResources)
              .where(eq(agentSkillResources.skillId, skillId))
              .orderBy(agentSkillResources.path),
            events: await tx
              .select({
                userId: auditLogs.userId,
                action: auditLogs.action,
                resourceId: auditLogs.resourceId,
                changes: auditLogs.changes,
              })
              .from(auditLogs)
              .where(
                and(
                  eq(auditLogs.organizationId, organizationId),
                  eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.AGENT_SKILL),
                ),
              ),
          }));
        const target = {
          path: "references/ref-0000.md",
          content: "Reference 0\n",
        };
        const survivor = {
          path: "references/ref-0001.md",
          content: "Reference 1\n",
        };
        const contentHash = hashSkillPackageContent({
          body: "Read the references.",
          name: "Export scaling",
          description: "Export scaling fixture.",
          compatibility: null,
          license: null,
          metadata: {},
          version: null,
          resources: [survivor],
        });
        const after = {
          skill: [{ id: skillId, updatedAt: next, contentHash }],
          files: [survivor],
          events: [
            {
              userId,
              action: AUDIT_ACTION.DELETE,
              resourceId: skillId,
              changes: {
                resource: {
                  old: {
                    path: target.path,
                    sizeBytes: Buffer.byteLength(target.content),
                  },
                  new: null,
                },
              },
            },
          ],
        };
        await verify({
          read,
          before: {
            skill: [
              { id: skillId, updatedAt: start, contentHash: "0".repeat(64) },
            ],
            files: [target, survivor],
            events: [],
          },
          refused: remove("references/missing.md"),
          refusal: {
            code: 404,
            response: {
              code: SKILL_RESOURCE_REFUSAL_CODE.notFound,
              message: "Resource not found",
            },
          },
          retry: remove(target.path),
          success: {
            copyVersion: workingCopyVersion({ draftWrites: 0, skillWrites: 2 }),
            ok: true,
          },
          after,
        });
        expect(
          unwrapStatus(await deleteResource.handler(remove(survivor.path))),
        ).toMatchObject({
          code: 409,
          value: { code: VERSION_CONFLICT_ERROR_CODE },
        });
        expect(await read()).toEqual(after);
      } finally {
        await cleanup();
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
