import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { STARTER_SKILLS } from "@stll/skills/starter-skills";

import { member } from "@/api/db/auth-schema";
import { agentSkills, auditLogs } from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import createSkill from "@/api/handlers/skills/create";
import { unwrapStatus } from "@/api/http/status";
import { seedDefaultSkills } from "@/api/lib/agent-skills/default-skills";
import { AUDIT_RESOURCE_TYPE, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import {
  lockSkillCapacity,
  withAggregateLock,
} from "@/api/lib/db/aggregate-lock";
import { LIMITS } from "@/api/lib/limits";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { withContendingWriters } from "@/api/tests/helpers/contending-writers";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

const url = () => process.env["DATABASE_URL"] ?? panic("DATABASE_URL");
const limit = LIMITS.agentSkillsPerUser;

const fixture = async (db: GatedTestDb, count: number, existing?: string) => {
  const {
    organizationId,
    actorUserId: userId,
    targetUserId,
    cleanup,
  } = await seedMemberBillingScaling(db, 2);
  const owner = { organizationId, userId };
  const rows = Array.from({ length: count }, (_, index) => ({
    ...owner,
    id: createSafeId<"agentSkill">(),
    scope: index === 1 ? ("team" as const) : ("private" as const),
    origin: "authored" as const,
    slug: index === 0 && existing !== undefined ? existing : `review-${index}`,
    name: "Review",
    description: "Review clauses",
    body: "Existing instructions",
    contentHash: "0".repeat(64),
  }));
  if (rows.length > 0) {
    await db.insert(agentSkills).values(rows);
  }
  const read = async () =>
    await db
      .select()
      .from(agentSkills)
      .where(eq(agentSkills.organizationId, organizationId));
  const before = await read();
  const verify = async (expected: readonly string[]) => {
    const after = await read();
    expect(new Set(after.filter((row) => row.origin === "authored"))).toEqual(
      new Set(before),
    );
    const added = after.filter((row) => row.origin === "default");
    expect(added.map((row) => row.slug).toSorted()).toEqual(
      expected.toSorted(),
    );
    const audits = await db
      .select({ id: auditLogs.resourceId })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, organizationId),
          eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.AGENT_SKILL),
        ),
      );
    expect(audits.map((row) => row.id).toSorted()).toEqual(
      added.map((row) => row.id).toSorted(),
    );
  };
  return { owner, targetUserId, verify, cleanup };
};

describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "membership starter skill capacity",
  () => {
    const slugs = STARTER_SKILLS.map((skill) => skill.slug);
    test.each([
      { count: 0, expected: slugs },
      { count: limit - 2, expected: slugs.slice(0, 2) },
      { count: limit, expected: [] },
      { count: limit + 1, expected: [] },
      { count: limit - 1, existing: slugs[0], expected: slugs.slice(1, 2) },
    ])(
      "seeds available places with $count existing skills",
      async ({ count, existing, expected }) => {
        await withGatedTestClients(url(), async ({ openClient }) => {
          const { db } = openClient();
          const { owner, targetUserId, verify, cleanup } = await fixture(
            db,
            count,
            existing,
          );
          try {
            await db.transaction(async (tx) => {
              await tx.execute(
                sql`SELECT set_config('app.user_id', ${targetUserId}, true), set_config('app.organization_id', ${owner.organizationId}, true)`,
              );
              await seedDefaultSkills({ ...owner, tx });
              const restored = await tx
                .select({ id: sql<string>`current_setting('app.user_id')` })
                .from(sql`(SELECT 1) AS settings`);
              expect(restored).toEqual([{ id: targetUserId }]);
            });
            await verify(expected);
          } finally {
            await cleanup();
          }
        });
      },
    );

    test.each([
      { seconds: 0.1, expected: slugs, failures: 0 },
      { seconds: 1.5, expected: [], failures: 1 },
    ])(
      "after membership creation, an organization row lock lasts $seconds seconds",
      async ({ seconds, expected, failures }) => {
        await withContendingWriters(url(), async ({ holder, waiter, race }) => {
          // afterAddMember runs the seed in a separate transaction after admission.
          const {
            owner: { organizationId },
            targetUserId: userId,
            verify,
            cleanup,
          } = await fixture(waiter.db, 0);
          const analytics = installRecordingAnalytics();
          try {
            const restored = await race(async ({ block }) => {
              await holder.db.transaction(async (tx) => {
                await withAggregateLock({
                  tx,
                  aggregate: "organization",
                  id: organizationId,
                  mode: "update",
                });
                await block(
                  async () =>
                    await waiter.db.transaction(async (joining) => {
                      await joining.execute(sql`SET LOCAL lock_timeout = '4s'`);
                      await seedDefaultSkills({
                        organizationId,
                        userId,
                        tx: joining,
                      });
                      return await joining
                        .select({
                          timeout: sql<string>`current_setting('lock_timeout')`,
                        })
                        .from(member)
                        .where(
                          and(
                            eq(member.organizationId, organizationId),
                            eq(member.userId, userId),
                          ),
                        );
                    }),
                );
                await tx.execute(sql`SELECT pg_sleep(${seconds})`);
              });
            });
            expect(restored).toEqual([{ timeout: "4s" }]);
            expect(analytics.exceptions()).toHaveLength(failures);
            await verify(expected);
          } finally {
            analytics.restore();
            await cleanup();
          }
        });
      },
    );

    test("joining skips a busy lock and a competing author sees the last slot taken", async () => {
      await withContendingWriters(url(), async ({ holder, waiter, race }) => {
        const { owner, verify, cleanup } = await fixture(waiter.db, limit - 1);
        const database = markRlsDatabase(waiter.db);
        const { organizationId, userId } = owner;
        const request = new Request("https://example.test/v1/skills", {
          method: "POST",
        });
        const author = createTestHandlerContext<
          Parameters<typeof createSkill.handler>[0]
        >({
          audit: createAuditRecorder({
            ...owner,
            workspaceId: null,
            request,
            server: null,
          }),
          safeDb: createSafeDb(database, [], organizationId, userId),
          scopedDb: createScopedDb(database, [], organizationId, userId),
          request,
          session: { activeOrganizationId: organizationId },
          user: { id: userId },
          memberRole: sessionMemberRole("owner"),
          body: {
            scope: "private",
            command: "parties",
            name: "parties",
            description: "Contract review",
            body: "Identify the parties.",
          },
        });
        const analytics = installRecordingAnalytics();
        try {
          await holder.db.transaction(async (tx) => {
            await lockSkillCapacity(tx, { ...owner, scope: "private" });
            await waiter.db.transaction(
              async (competing) =>
                await seedDefaultSkills({ ...owner, tx: competing }),
            );
          });
          expect(analytics.exceptions()).toHaveLength(1);
          await verify([]);
          const refusal = await race(async ({ block }) => {
            await holder.db.transaction(async (tx) => {
              await seedDefaultSkills({ ...owner, tx });
              await block(async () => await createSkill.handler(author));
            });
          });
          expect(unwrapStatus(refusal)).toEqual({
            code: 400,
            value: { message: "Skill limit reached for this user" },
          });
          await verify(slugs.slice(0, 1));
        } finally {
          analytics.restore();
          await cleanup();
        }
      });
    });
  },
);
