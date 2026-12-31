import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { member, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db-types";
import { auditLogs, comments, entities } from "@/api/db/schema";
import { createMembershipSafeDb } from "@/api/db/scoped";
import listTaskComments from "@/api/handlers/tasks/comments/list";
import readOverviewActivity from "@/api/handlers/workspaces/read-overview-activity";
import readOverviewActivityActors from "@/api/handlers/workspaces/read-overview-activity-actors";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// Whether a matter still names a person once their membership of its
// organization ended, read as a member's request reads it: on the scoped
// connection, where the row policy of `user` decides, whatever the query joins.

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
});

afterAll(async () => {
  await releaseRlsFixture();
});

/** The member's own connection; each of its transactions must be row-secured. */
const memberSafeDb = () => {
  const safeDb = createMembershipSafeDb(testDb, {
    organizationId: ids.orgA,
    serverValidatedWorkspaceIds: [],
    userId: ids.userA1,
  });
  const roles: string[] = [];
  const checked = asTestRaw<SafeDb>(
    async (
      run: Parameters<typeof safeDb>[0],
      ...options: unknown[]
    ): Promise<unknown> =>
      await asTestRaw<(...args: unknown[]) => Promise<unknown>>(safeDb)(
        async (tx: Parameters<typeof run>[0]) => {
          const [connection] = await tx
            .select({
              role: sql<string>`current_user`,
              secured: sql<boolean>`pg_catalog.row_security_active('"user"'::regclass)`,
            })
            .from(sql`(SELECT 1) AS connection`);
          expect(connection).toEqual({ role: "stella", secured: true });
          roles.push(connection?.role ?? "");
          return await run(tx);
        },
        ...options,
      ),
  );
  return { roles, safeDb: checked };
};

const ask = async (
  handler: { handler: (input: never) => unknown },
  route: ApiRoutePath,
  input: Record<string, unknown>,
) => {
  const { roles, safeDb } = memberSafeDb();
  const answer = await handler.handler(
    asTestRaw<never>({
      query: {},
      ...input,
      memberRole: sessionMemberRole("member"),
      request: new Request(`https://api.stella.test${route}`),
      route,
      safeDb,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      workspaceId: ids.wsA1,
    }),
  );
  expect(roles.length).toBeGreaterThan(0);
  return answer;
};

const nullableName = v.nullable(v.string());

test("a matter names a person through membership of its organization", async () => {
  const taskId = createSafeId<"entity">();
  const resourceId = Bun.randomUUIDv7();
  const membership = and(
    eq(member.userId, ids.userA2),
    eq(member.organizationId, ids.orgA),
  );
  const memberships = await testDb.select().from(member).where(membership);
  expect(memberships).toHaveLength(1);

  const shown = async () => {
    const listed = v.parse(
      v.object({ items: v.array(v.object({ authorName: nullableName })) }),
      await ask(listTaskComments, "/v1/tasks/:workspaceId/:taskId/comments", {
        params: { workspaceId: ids.wsA1, taskId },
      }),
    );
    const activity = v.parse(
      v.object({
        items: v.array(
          v.object({
            performer: v.object({
              id: v.nullish(v.string()),
              name: nullableName,
            }),
          }),
        ),
      }),
      await ask(
        readOverviewActivity,
        "/v1/workspaces/:workspaceId/overview/activity",
        {},
      ),
    );
    const actors = async (search?: string) =>
      v
        .parse(
          v.object({
            items: v.array(v.object({ id: v.string(), name: nullableName })),
          }),
          await ask(
            readOverviewActivityActors,
            "/v1/workspaces/:workspaceId/overview/activity",
            { query: search === undefined ? {} : { search } },
          ),
        )
        .items.flatMap(({ id, name }) => (id === ids.userA2 ? [name] : []));
    return {
      comment: listed.items.map(({ authorName }) => authorName),
      activity: activity.items.flatMap(({ performer }) =>
        performer.id === ids.userA2 ? [performer.name] : [],
      ),
      actorFilter: await actors(),
      actorSearch: await actors("User A2"),
    };
  };

  await testDb.insert(entities).values({
    id: taskId,
    workspaceId: ids.wsA1,
    kind: "task",
    name: "Check the minutes",
  });
  try {
    await testDb.insert(comments).values({
      id: createSafeId<"comment">(),
      workspaceId: ids.wsA1,
      entityId: taskId,
      authorId: ids.userA2,
      body: "The date is right.",
    });
    const record = createBackgroundAuditRecorder({
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA2,
      execution: {
        performer: { type: "user", id: ids.userA2 },
        trigger: { type: "direct" },
      },
    });
    await transactionScopedDb(testDb)(
      async (tx) =>
        await record(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
          resourceId,
        }),
    );
    expect(await shown()).toEqual({
      comment: ["User A2"],
      activity: ["User A2"],
      actorFilter: ["User A2"],
      actorSearch: ["User A2"],
    });

    await testDb.delete(member).where(membership);
    // The account keeps its name; the member's connection no longer reads it.
    expect(
      await testDb
        .select({ name: user.name })
        .from(user)
        .where(eq(user.id, ids.userA2)),
    ).toEqual([{ name: "User A2" }]);
    expect(await shown()).toEqual({
      comment: [null],
      activity: [null],
      actorFilter: [null],
      actorSearch: [],
    });
  } finally {
    await testDb.delete(auditLogs).where(eq(auditLogs.resourceId, resourceId));
    await testDb.delete(entities).where(eq(entities.id, taskId));
    await testDb.insert(member).values(memberships).onConflictDoNothing();
  }
});
