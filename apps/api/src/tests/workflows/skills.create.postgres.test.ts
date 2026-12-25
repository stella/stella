import { Result } from "better-result";
import { expect } from "bun:test";
import { and, eq } from "drizzle-orm";

import { member } from "@/api/db/auth-schema";
import { agentSkills, type AgentSkillScope, auditLogs } from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import createSkill from "@/api/handlers/skills/create";
import { unwrapStatus } from "@/api/http/status";
import { INSTALLED_SKILL_USE } from "@/api/lib/agent-skills/skill-publication";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { installSkill } from "@/api/lib/skills/install";
import { withContendingWriters } from "@/api/tests/helpers/contending-writers";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

testPostgresWriteWorkflow(
  createSkill,
  "correcting a reserved command saves one skill, also when it is sent twice, and authoring shares the final team and personal slots with installs",
  async (verify, databaseUrl) => {
    await withContendingWriters(
      databaseUrl,
      async ({ holder, waiter, race }) => {
        const { db } = waiter;
        const {
          organizationId,
          actorUserId: owner,
          targetUserId: admin,
          targetMemberId,
          cleanup,
        } = await seedMemberBillingScaling(db, 2);
        try {
          await db
            .update(member)
            .set({ role: "admin" })
            .where(
              and(
                eq(member.organizationId, organizationId),
                eq(member.id, targetMemberId),
              ),
            );
          const database = markRlsDatabase(db);
          const scoped = createScopedDb(database, [], organizationId, owner);
          const session = { activeOrganizationId: organizationId };
          const audit = (userId: typeof owner) =>
            createAuditRecorder({
              organizationId,
              workspaceId: null,
              userId,
              request: new Request("https://example.test/skill"),
              server: null,
            });
          const content = {
            description: "Contract review",
            body: "Identify the parties.",
          };
          const neighbors = (scope: AgentSkillScope, count: number) =>
            Array.from({ length: count }, (_, index) => ({
              id: createSafeId<"agentSkill">(),
              userId: scope === "team" ? admin : owner,
              scope,
              name: `${scope}-review-${index}`,
              command: null,
              body: content.body,
            }));
          const existing = [
            ...neighbors("private", LIMITS.agentSkillsPerUser - 2),
            ...neighbors("team", LIMITS.agentSkillsTeamPerOrganization - 1),
          ];
          const seed = async (userId: typeof owner) =>
            await createScopedDb(
              database,
              [],
              organizationId,
              userId,
            )(async (tx) => {
              await tx.insert(agentSkills).values(
                existing
                  .filter((skill) => skill.userId === userId)
                  .map((skill) => ({
                    ...skill,
                    organizationId,
                    slug: skill.name,
                    origin: "authored" as const,
                    metadata: {},
                    description: content.description,
                    contentHash: "0".repeat(64),
                  })),
              );
            });
          await seed(owner);
          await seed(admin);
          const submit = (scope: AgentSkillScope, command: string) =>
            createTestHandlerContext<Parameters<typeof createSkill.handler>[0]>(
              {
                audit: audit(owner),
                safeDb: createSafeDb(database, [], organizationId, owner),
                scopedDb: scoped,
                request: new Request("https://example.test/v1/skills", {
                  method: "POST",
                }),
                session,
                user: { id: owner },
                memberRole: sessionMemberRole("owner"),
                body: { scope, command, name: command, ...content },
              },
            );
          const read = async () =>
            await scoped(async (tx) => ({
              skills: new Set(
                await tx
                  .select({
                    id: agentSkills.id,
                    userId: agentSkills.userId,
                    scope: agentSkills.scope,
                    name: agentSkills.name,
                    command: agentSkills.command,
                    body: agentSkills.body,
                  })
                  .from(agentSkills)
                  .where(eq(agentSkills.organizationId, organizationId)),
              ),
              events: new Set(
                await tx
                  .select({
                    resourceId: auditLogs.resourceId,
                    userId: auditLogs.userId,
                    action: auditLogs.action,
                  })
                  .from(auditLogs)
                  .where(
                    and(
                      eq(auditLogs.organizationId, organizationId),
                      eq(
                        auditLogs.resourceType,
                        AUDIT_RESOURCE_TYPE.AGENT_SKILL,
                      ),
                    ),
                  ),
              ),
            }));
          await verify({
            read,
            before: { skills: new Set(existing), events: new Set() },
            refused: submit("private", "new"),
            refusal: {
              code: 400,
              response: { message: '"/new" is a reserved command' },
            },
            retry: () => submit("private", "parties"),
            replay: "stored-response",

            seededIds: existing.map((skill) => skill.id),
            created: (id) => ({
              skills: new Set([
                ...existing,
                {
                  id,
                  userId: owner,
                  scope: "private",
                  name: "parties",
                  command: "parties",
                  body: content.body,
                },
              ]),
              events: new Set([
                { resourceId: id, userId: owner, action: AUDIT_ACTION.CREATE },
              ]),
            }),
          });

          const expected = await read();
          // Different writers for the team slot isolate the organization lock.
          // The personal slot must also serialize without a team lock.
          const contend = async (scope: AgentSkillScope) => {
            const userId = scope === "team" ? admin : owner;
            const name = `installed-${scope}`;
            const response = await race(async ({ block }) => {
              const result = await installSkill({
                use: INSTALLED_SKILL_USE,
                safeDb: createSafeDb(
                  markRlsDatabase(holder.db),
                  [],
                  organizationId,
                  userId,
                ),
                session,
                user: { id: userId },
                scope,
                memberRole: sessionMemberRole(
                  scope === "team" ? "admin" : "owner",
                ),
                recordAuditEvent: audit(userId),
                origin: "upload",
                parsed: {
                  ...content,
                  name,
                  compatibility: null,
                  entrypointHash: "0".repeat(64),
                  identity: null,
                  invocation: "auto",
                  license: null,
                  metadata: {},
                  resources: [],
                  sourceUrl: null,
                  version: null,
                },
                onInstalled: async () => {
                  await block(
                    async () =>
                      await createSkill.handler(
                        submit(scope, `authored-${scope}`),
                      ),
                  );
                  return Result.ok(undefined);
                },
              });
              if (result.isErr()) {
                throw result.error;
              }
              expected.skills.add({
                id: result.value.id,
                userId,
                scope,
                name,
                command: null,
                body: content.body,
              });
              expected.events.add({
                resourceId: result.value.id,
                userId,
                action: AUDIT_ACTION.CREATE,
              });
            });
            expect(unwrapStatus(response)).toEqual({
              code: 400,
              value: {
                message:
                  scope === "team"
                    ? "Team skill limit reached for this organization"
                    : "Skill limit reached for this user",
              },
            });
            expect(await read()).toEqual(expected);
          };
          await contend("team");
          await contend("private");
        } finally {
          await cleanup();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
