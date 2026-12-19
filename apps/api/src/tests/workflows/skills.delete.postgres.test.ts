import { panic } from "better-result";
import { expect } from "bun:test";
import { and, eq } from "drizzle-orm";

import { SKILL_PACKAGE_SKILL_NOT_FOUND_CODE } from "@stll/api-contract";

import { type SafeDb, safeDbFromScoped } from "@/api/db/safe-db";
import { agentSkillResources, agentSkills, auditLogs } from "@/api/db/schema";
import { createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import deleteSkill from "@/api/handlers/skills/delete";
import { unwrapStatus } from "@/api/http/status";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { seedSkillExportScaling } from "@/api/tests/read-scaling/skill-export";

testPostgresWriteWorkflow(
  deleteSkill,
  "the author removes only the selected skill and its files, and competing removals record a single deletion",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db, sql } = openClient();
      const {
        safeDb,
        scopedDb,
        organizationId,
        userId,
        cleanup,
        skillId,
        resourceId,
        recordAuditEvent,
      } = await seedSkillExportScaling(db, 1);
      try {
        const sibling = createSafeId<"agentSkill">();
        await scopedDb(async (tx) => {
          await tx.insert(agentSkills).values({
            id: sibling,
            organizationId,
            userId,
            name: "Neighbor",
            slug: "neighbor",
            description: "Independent skill",
            scope: "private",
            origin: "authored",
            metadata: {},
            contentHash: "0".repeat(64),
            body: "Review the contract.",
          });
        });
        const remove = (id: typeof skillId, database: SafeDb = safeDb) =>
          createTestHandlerContext<Parameters<typeof deleteSkill.handler>[0]>({
            audit: recordAuditEvent,
            safeDb: database,
            scopedDb,
            params: { skillId: id },
            user: { id: userId },
            session: { activeOrganizationId: organizationId },
            memberRole: sessionMemberRole("member"),
          });
        const read = async () =>
          await scopedDb(async (tx) => ({
            skills: new Set(
              await tx
                .select({ id: agentSkills.id })
                .from(agentSkills)
                .where(eq(agentSkills.organizationId, organizationId)),
            ),
            files: await tx
              .select({
                id: agentSkillResources.id,
                skillId: agentSkillResources.skillId,
              })
              .from(agentSkillResources)
              .where(eq(agentSkillResources.organizationId, organizationId)),
            events: await tx
              .select({
                resourceId: auditLogs.resourceId,
                userId: auditLogs.userId,
                action: auditLogs.action,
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
        const deletion = (id: typeof skillId, slug: string) => ({
          resourceId: id,
          userId,
          action: AUDIT_ACTION.DELETE,
          changes: { deleted: { old: { scope: "private", slug }, new: null } },
        });
        const first = deletion(skillId, "export-scaling");
        await verify({
          read,
          before: {
            skills: new Set([{ id: skillId }, { id: sibling }]),
            files: [{ id: resourceId, skillId }],
            events: [],
          },
          refused: remove(createSafeId<"agentSkill">()),
          refusal: { code: 404, response: { message: "Skill not found" } },
          retry: remove(skillId),
          success: { id: skillId },
          after: {
            skills: new Set([{ id: sibling }]),
            files: [],
            events: [first],
          },
        });

        const holder = openClient();
        const observer = openClient().sql;
        const [holding] = await holder.sql<
          { pid: number }[]
        >`SELECT pg_backend_pid() AS pid`;
        const [waiting] = await sql<
          { pid: number }[]
        >`SELECT pg_backend_pid() AS pid`;
        if (!holding || !waiting) {
          panic("Missing skill removal backend");
        }
        const race = await createScopedDb(
          markRlsDatabase(holder.db),
          [],
          organizationId,
          userId,
        )(async (tx) => {
          const result = await deleteSkill.handler(
            remove(
              sibling,
              safeDbFromScoped(async (run) => await run(tx)),
            ),
          );
          expect(unwrapStatus(result).value).toEqual({ id: sibling });
          // Both requests have seen the skill. Commit the first removal only
          // when PostgreSQL confirms the second writer is waiting on it.
          const pending = deleteSkill.handler(remove(sibling));
          await waitForBlockedPid(observer, {
            holdingPid: holding.pid,
            waitingPid: waiting.pid,
          });
          return { pending };
        });
        expect(unwrapStatus(await race.pending)).toEqual({
          code: 404,
          value: {
            code: SKILL_PACKAGE_SKILL_NOT_FOUND_CODE,
            message: "Skill not found",
          },
        });
        const final = await read();
        expect(final.skills.size).toBe(0);
        expect(final.files).toEqual([]);
        expect(final.events).toHaveLength(2);
        expect(final.events).toContainEqual(first);
        expect(final.events).toContainEqual(deletion(sibling, "neighbor"));
      } finally {
        await cleanup();
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
