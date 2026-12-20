import { and, eq, isNotNull, sql } from "drizzle-orm";

import {
  auditLogs,
  correspondenceAllowedSenderMatters as grants,
  correspondenceAllowedSenders as senders,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { assertCorrespondenceAccess } from "@/api/lib/email/correspondence/access";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { NO_DB } from "@/api/tests/helpers/handler-context";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

const seedSenders = async ({
  db,
  organizationId,
  actorUserId: userId,
  targetUserId: memberId,
}: Awaited<ReturnType<typeof seedMemberBillingScaling>>) => {
  const matterId = createSafeId<"workspace">();
  const otherMatterId = createSafeId<"workspace">();
  const matterIds = [matterId, otherMatterId];
  await db.insert(workspaces).values(
    matterIds.map((id) => ({
      id,
      organizationId,
      name: "Review",
      reference: id,
    })),
  );
  await db
    .insert(workspaceMembers)
    .values(matterIds.map((workspaceId) => ({ workspaceId, userId })));

  const database = markRlsDatabase(db);
  const scope = createScopedDb(database, matterIds, organizationId, userId);
  const targetId = createSafeId<"correspondenceAllowedSender">();
  const siblingId = createSafeId<"correspondenceAllowedSender">();
  const firmId = createSafeId<"correspondenceAllowedSender">();
  const approval = {
    kind: "shared_mailbox",
    approvedBy: userId,
    approvedAt: new Date("2026-01-01T12:00:00Z"),
    approvedByDisplay: {
      status: "active",
      name: "Reviewer",
      email: "reviewer@example.test",
    },
  } as const;
  const approvals = [
    {
      ...approval,
      id: targetId,
      address: "office@example.test",
      scope: "matters",
    },
    {
      ...approval,
      id: siblingId,
      address: "reviews@example.test",
      scope: "matters",
    },
    {
      ...approval,
      id: firmId,
      address: "firm@example.test",
      scope: "organization",
    },
  ] as const;
  const retained = [
    { allowedSenderId: targetId, workspaceId: otherMatterId },
    { allowedSenderId: siblingId, workspaceId: matterId },
  ];
  const memberships = [
    { allowedSenderId: targetId, workspaceId: matterId },
    ...retained,
  ];
  await scope(async (tx) => {
    await tx
      .insert(senders)
      .values(approvals.map((row) => ({ ...row, organizationId })));
    await tx
      .insert(grants)
      .values(memberships.map((row) => ({ ...row, organizationId })));
  });
  const context = (actor = userId, workspaceIds = matterIds) => ({
    safeDb: createSafeDb(database, workspaceIds, organizationId, actor),
    scopedDb: NO_DB,
    audit: createAuditRecorder({
      organizationId,
      workspaceId: null,
      userId: actor,
      request: new Request("https://example.test/allowed-senders", {
        method: "DELETE",
      }),
      server: null,
    }),
    session: { activeOrganizationId: organizationId },
    user: { id: actor },
    memberRole: sessionMemberRole(actor === userId ? "owner" : "member"),
  });
  const read = async () =>
    await scope(async (tx) => {
      const permits = async (
        allowedSenderId: typeof targetId,
        workspaceId: typeof matterId,
      ) =>
        (
          await assertCorrespondenceAccess({
            tx,
            organizationId,
            workspaceId,
            filer: { type: "shared_mailbox", allowedSenderId },
          })
        ).isOk();
      return {
        approvals: new Set(
          await tx
            .select({
              id: senders.id,
              address: senders.address,
              scope: senders.scope,
              kind: senders.kind,
              approvedAt: senders.approvedAt,
              approvedBy: senders.approvedBy,
              approvedByDisplay: senders.approvedByDisplay,
              revoked: isNotNull(senders.revokedAt),
            })
            .from(senders)
            .where(eq(senders.organizationId, organizationId)),
        ),
        grants: new Set(
          await tx
            .select({
              allowedSenderId: grants.allowedSenderId,
              workspaceId: grants.workspaceId,
            })
            .from(grants)
            .where(eq(grants.organizationId, organizationId)),
        ),
        filing: {
          target: await permits(targetId, matterId),
          otherMatter: await permits(targetId, otherMatterId),
          sibling: await permits(siblingId, matterId),
          siblingOtherMatter: await permits(siblingId, otherMatterId),
          firm: await permits(firmId, matterId),
        },
        events: await tx
          .select({
            action: auditLogs.action,
            userId: auditLogs.userId,
            resourceId: auditLogs.resourceId,
            field: sql<string>`${auditLogs.metadata} ->> 'field'`,
            allowedSenderId: sql<string>`${auditLogs.metadata} ->> 'allowedSenderId'`,
            change: sql<string | null>`${auditLogs.metadata} ->> 'change'`,
            addedMatterId: sql<
              string | null
            >`${auditLogs.metadata} ->> 'addedMatterId'`,
            removedMatterId: sql<
              string | null
            >`${auditLogs.metadata} ->> 'removedMatterId'`,
          })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.organizationId, organizationId),
              eq(
                auditLogs.resourceType,
                AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
              ),
            ),
          ),
      };
    });
  const before = {
    approvals: new Set(approvals.map((row) => ({ ...row, revoked: false }))),
    grants: new Set(memberships),
    filing: {
      target: true,
      otherMatter: true,
      sibling: true,
      siblingOtherMatter: false,
      firm: true,
    },
    events: [],
  };
  return {
    read,
    before,
    context,
    memberId,
    matterId,
    otherMatterId,
    siblingId,
    targetId,
    firmId,
    retained,
    event: {
      action: AUDIT_ACTION.UPDATE,
      userId,
      resourceId: organizationId,
      allowedSenderId: targetId,
      addedMatterId: null,
    },
  };
};

export const withAllowedSenderWorkflow = async (
  databaseUrl: string,
  run: (fixture: Awaited<ReturnType<typeof seedSenders>>) => Promise<void>,
) =>
  await withGatedTestClients(databaseUrl, async ({ openClient }) => {
    const seed = await seedMemberBillingScaling(openClient().db, 2);
    try {
      await run(await seedSenders(seed));
    } finally {
      await seed.cleanup();
    }
  });
