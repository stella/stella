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

const prepare = async (
  { openClient }: GatedTestClientScope,
  {
    db,
    organizationId,
    actorUserId,
    targetMemberId,
  }: Awaited<ReturnType<typeof seedMemberBillingScaling>>,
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
      workspaceId: null,
      userId,
      request,
      server: null,
    });
    const audit: AuditRecorder = async (tx, event) => {
      // The winner already deleted the row but has not committed. A plain
      // SELECT in the second request still sees it. Wait for its DELETE to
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
      safeDb: createSafeDb(database, [], organizationId, userId),
      scopedDb: createScopedDb(database, [], organizationId, userId),
      audit,
    };
  };
  const events = async () => {
    // Read committed history after both DELETE requests have settled.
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
    context,
    events,
    pending,
  };
};

export const withDefinitionWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof prepare>>) => Promise<void>,
) =>
  await withGatedTestClients(databaseUrl, async (clients) => {
    const seed = await seedMemberBillingScaling(clients.openClient().db, 2);
    try {
      const fixture = await prepare(clients, seed);
      try {
        await run(fixture);
        strictEqual(fixture.pending.length, 1);
        const [response] = await Promise.all(fixture.pending);
        deepStrictEqual(unwrapStatus(response).code, 404);
      } finally {
        await Promise.allSettled(fixture.pending);
      }
    } finally {
      await seed.cleanup();
    }
  });
