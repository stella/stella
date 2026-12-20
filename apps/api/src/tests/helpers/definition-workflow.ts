import { panic } from "better-result";
import { and, eq } from "drizzle-orm";
import { deepStrictEqual, strictEqual } from "node:assert";

import { member } from "@/api/db/auth-schema";
import { auditLogs, workspaceMembers, workspaces } from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { unwrapStatus } from "@/api/http/status";
import { createAuditRecorder } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestClientScope } from "@/api/tests/gated-test-database";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

type DefinitionScope = "organization" | "matter";
const prepare = async (
  { openClient }: GatedTestClientScope,
  {
    db,
    organizationId,
    actorUserId,
    targetMemberId,
  }: Awaited<ReturnType<typeof seedMemberBillingScaling>>,
  scope: DefinitionScope,
) => {
  const workspaceId = createSafeId<"workspace">();
  const [intern] = await db
    .update(member)
    .set({ role: "intern" })
    .where(
      and(
        eq(member.organizationId, organizationId),
        eq(member.id, targetMemberId),
      ),
    )
    .returning({ userId: member.userId });
  if (!intern) {
    return panic("Missing definition workflow intern");
  }
  const internId = brandPersistedUserId(intern.userId);
  await db.insert(workspaces).values({
    id: workspaceId,
    organizationId,
    name: "Agreement review",
    reference: workspaceId,
  });
  await db.insert(workspaceMembers).values({
    workspaceId,
    userId: actorUserId,
  });
  if (scope === "matter") {
    await db.insert(workspaceMembers).values({ workspaceId, userId: internId });
  }
  const workspaceIds = scope === "matter" ? [workspaceId] : [];
  const winner = openClient({ max: 1 });
  const competitor = openClient({ max: 1 });
  const observer = openClient();
  const pid = async (client: typeof winner) =>
    (await client.sql<{ pid: number }[]>`select pg_backend_pid() as pid`).at(0)
      ?.pid ?? panic("Missing definition writer backend");
  const holdingPid = await pid(winner);
  const waitingPid = await pid(competitor);
  const pending: Promise<unknown>[] = [];
  const context = (
    role: "intern" | "owner",
    compete?: () => Promise<unknown>,
  ) => {
    const userId = role === "owner" ? actorUserId : internId;
    const client = compete ? winner : competitor;
    const request = new Request("https://example.test/definition", {
      method: "DELETE",
    });
    const record = createAuditRecorder({
      organizationId,
      workspaceId: scope === "matter" ? workspaceId : null,
      userId,
      request,
      server: null,
    });
    const audit: AuditRecorder = async (tx, event) => {
      // The first write is uncommitted. A plain
      // SELECT still sees the previous version. Wait for the next writer to
      // block on the winner before allowing that transaction to commit.
      if (compete) {
        pending.push(compete());
        await waitForBlockedPid(observer.sql, { waitingPid, holdingPid });
      }
      await record(tx, event);
    };
    const database = markRlsDatabase(client.db);
    return {
      memberRole: sessionMemberRole(role),
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      request,
      safeDb: createSafeDb(database, workspaceIds, organizationId, userId),
      scopedDb: createScopedDb(database, workspaceIds, organizationId, userId),
      audit,
    };
  };
  const events = async () => {
    // Read committed history after both requests have settled.
    await Promise.all(pending);
    return await db
      .select({
        userId: auditLogs.userId,
        action: auditLogs.action,
        resourceType: auditLogs.resourceType,
        resourceId: auditLogs.resourceId,
      })
      .from(auditLogs)
      .where(eq(auditLogs.organizationId, organizationId));
  };
  return {
    db,
    organizationId,
    actorUserId,
    workspaceId,
    internId,
    context,
    events,
    pending,
  };
};

export type DefinitionFixture = Awaited<ReturnType<typeof prepare>>;

type RemovalPolicy = {
  scope: DefinitionScope;
  replay: "missing" | "idempotent";
};
const organizationRemoval = {
  scope: "organization",
  replay: "missing",
} as const satisfies RemovalPolicy;

export const withOverlappingWrites = async (
  databaseUrl: string,
  run: (fixture: DefinitionFixture) => Promise<void>,
  scope: DefinitionScope = "organization",
) =>
  await withGatedTestClients(databaseUrl, async (clients) => {
    const seed = await seedMemberBillingScaling(clients.openClient().db, 2);
    try {
      const fixture = await prepare(clients, seed, scope);
      try {
        await run(fixture);
        strictEqual(fixture.pending.length, 1);
        await Promise.all(fixture.pending);
      } finally {
        await Promise.allSettled(fixture.pending);
      }
    } finally {
      await seed.cleanup();
    }
  });

export const withDefinitionWorkflow = async (
  databaseUrl: string,
  run: (fixture: DefinitionFixture) => Promise<void>,
  { scope, replay }: RemovalPolicy = organizationRemoval,
) =>
  await withOverlappingWrites(
    databaseUrl,
    async (fixture) => {
      await run(fixture);
      const [response] = await Promise.all(fixture.pending);
      if (replay === "idempotent") {
        deepStrictEqual(response, {});
      } else {
        deepStrictEqual(unwrapStatus(response).code, 404);
      }
    },
    scope,
  );
