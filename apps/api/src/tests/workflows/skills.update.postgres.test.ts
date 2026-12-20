import { expect } from "bun:test";
import { and, eq } from "drizzle-orm";
import { ok } from "node:assert";

import { agentSkillRevisions, auditLogs } from "@/api/db/schema";
import getSkill from "@/api/handlers/skills/get";
import updateSkill from "@/api/handlers/skills/update";
import { auditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import { hashSkillPackageContent } from "@/api/lib/agent-skills/content-hash";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { seedSkillExportScaling } from "@/api/tests/read-scaling/skill-export";

testPostgresWriteWorkflow(
  updateSkill,
  "saving skill instructions refreshes the editor and current revision once, even after a stale retry and an unchanged save",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      // Exercise the trigger's exact 1 ms floor without relying on wall time.
      const start = new Date("2099-01-01T00:00:00.000Z");
      const next = new Date(start.getTime() + 1);
      const {
        cleanup,
        skillId,
        organizationId,
        userId,
        safeDb,
        scopedDb,
        recordAuditEvent,
      } = await seedSkillExportScaling(openClient().db, 1, start);
      try {
        const context = {
          audit: recordAuditEvent,
          safeDb,
          scopedDb,
          session: { activeOrganizationId: organizationId },
          user: { id: userId },
          memberRole: sessionMemberRole("member"),
          params: { skillId },
        };
        const original = "Read the references.";
        const edited = "Summarize the references.";
        const edit = (base: Date) =>
          createTestHandlerContext<Parameters<typeof updateSkill.handler>[0]>({
            ...context,
            body: { body: edited, expectedUpdatedAt: base.toISOString() },
          });
        const read = async () => {
          const skill = await getSkill.handler(
            createTestHandlerContext<Parameters<typeof getSkill.handler>[0]>(
              context,
            ),
          );
          ok("body" in skill);
          const { body, contentHash, updatedAt, resources } = skill;
          return await scopedDb(async (tx) => ({
            body,
            contentHash,
            updatedAt,
            files: resources.map(({ path, content }) => ({ path, content })),
            revisions: await tx
              .select({
                number: agentSkillRevisions.revisionNumber,
                body: agentSkillRevisions.body,
                contentHash: agentSkillRevisions.contentHash,
              })
              .from(agentSkillRevisions)
              .where(eq(agentSkillRevisions.skillId, skillId)),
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
        };
        const files = [
          { path: "references/ref-0000.md", content: "Reference 0\n" },
        ];
        const contentHash = hashSkillPackageContent({
          body: edited,
          name: "Export scaling",
          description: "Export scaling fixture.",
          compatibility: null,
          license: null,
          metadata: {},
          version: null,
          resources: files,
        });
        const conflict = {
          code: 409,
          response: {
            code: VERSION_CONFLICT_ERROR_CODE,
            message:
              "Skill changed while you were editing. Keep a copy of your edits, reload the latest version and reconcile the changes.",
          },
        };
        const success = { id: skillId, updatedAt: next };
        // Same author, no comments or proposals: the revision trigger folds the edit into the current revision.
        const after = {
          body: edited,
          contentHash,
          updatedAt: next,
          files,
          revisions: [{ number: 1, body: edited, contentHash }],
          events: [
            {
              userId,
              action: AUDIT_ACTION.UPDATE,
              resourceId: skillId,
              changes: {
                body: {
                  old: auditedSkillBody(original),
                  new: auditedSkillBody(edited),
                },
              },
            },
          ],
        };
        await verify({
          read,
          before: {
            body: original,
            contentHash: "0".repeat(64),
            updatedAt: start,
            files,
            revisions: [
              { number: 1, body: original, contentHash: "0".repeat(64) },
            ],
            events: [],
          },
          refused: edit(new Date(start.getTime() - 1)),
          refusal: conflict,
          retry: () => edit(start),
          replay: conflict,
          success,
          after,
        });
        expect(await updateSkill.handler(edit(next))).toEqual(success);
        expect(await read()).toEqual(after);
      } finally {
        await cleanup();
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
