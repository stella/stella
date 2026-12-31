/**
 * Whoever ends a person's membership, and through whichever handle, the
 * signings that person left open end with it: those of the matter they leave,
 * or of every matter when they leave the organization.
 */
import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";

import { member, organization, user } from "@/api/db/auth-schema";
import type { SafeDb } from "@/api/db/safe-db";
import {
  auditLogs,
  entities,
  entityVersions,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  pdfSigningSessions,
  properties,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createScopedDb,
  markRlsDatabase,
  onLiveMembership,
} from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { removeWorkspaceMemberHandler } from "@/api/handlers/workspaces/members/remove";
import {
  AUDIT_RESOURCE_TYPE,
  createBackgroundAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  clearMemberAssignments,
  removeOrganizationMemberInTransaction,
} from "@/api/lib/member-assignment-offboarding";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { openAccountDeletion } from "@/api/tests/helpers/account-deletion";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const HANDLES = ["request", "chat turn"] as const;
type HandleKind = (typeof HANDLES)[number];

type Document = {
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  baseVersionId: SafeId<"entityVersion">;
};

const seedDocument = async (
  db: GatedTestDb,
  workspaceId: SafeId<"workspace">,
): Promise<Document> => {
  const entityId = createSafeId<"entity">();
  const propertyId = createSafeId<"property">();
  const baseVersionId = createSafeId<"entityVersion">();
  await db
    .insert(entities)
    .values({ id: entityId, workspaceId, kind: "document", name: "Lease" });
  await db
    .insert(entityVersions)
    .values({ id: baseVersionId, workspaceId, entityId });
  await db.insert(properties).values({
    id: propertyId,
    workspaceId,
    name: "File",
    status: "fresh",
    content: { version: 1, type: "file" },
    tool: { version: 1, type: "manual-input" },
  });
  return { workspaceId, entityId, propertyId, baseVersionId };
};

const seed = async (db: GatedTestDb) => {
  const organizationId = mintAuthProviderId<"organization">();
  const removerId = mintAuthProviderId<"user">();
  const leaverId = mintAuthProviderId<"user">();
  const leaverMemberId = Bun.randomUUIDv7();
  await db.insert(organization).values({
    id: organizationId,
    name: "Signings",
    slug: organizationId,
    createdAt: sql`now()`,
  });
  await db.insert(user).values(
    [removerId, leaverId].map((id) => ({
      id,
      name: "Signings",
      email: `${id}@example.test`,
    })),
  );
  await db.insert(organizationAccessStates).values({
    organizationId,
    state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
  });
  await db.insert(member).values([
    {
      id: Bun.randomUUIDv7(),
      organizationId,
      userId: removerId,
      role: "member",
      createdAt: sql`now()`,
    },
    {
      id: leaverMemberId,
      organizationId,
      userId: leaverId,
      role: "member",
      createdAt: sql`now()`,
    },
  ]);
  const workspaceId = createSafeId<"workspace">();
  const otherWorkspaceId = createSafeId<"workspace">();
  const matterIds = [workspaceId, otherWorkspaceId];
  await db.insert(workspaces).values(
    matterIds.map((id) => ({
      id,
      organizationId,
      name: "Lease review",
      reference: id,
      visibility: MATTER_VISIBILITY.adminsAndAssigned,
    })),
  );
  await db
    .insert(workspaceMembers)
    .values(
      matterIds.flatMap((id) =>
        [removerId, leaverId].map((userId) => ({ workspaceId: id, userId })),
      ),
    );
  const lease = await seedDocument(db, workspaceId);
  const annex = await seedDocument(db, workspaceId);
  const elsewhere = await seedDocument(db, otherWorkspaceId);

  const open = async (
    { workspaceId: matterId, entityId, propertyId, baseVersionId }: Document,
    createdBy: SafeId<"user">,
    expiresAt = sql`now() + interval '1 hour'`,
  ) => {
    const id = createSafeId<"pdfSigningSession">();
    // The table's policies hold the owner login too, so only a request inserts.
    await createScopedDb(
      markRlsDatabase(db),
      [matterId],
      organizationId,
      createdBy,
    )(
      async (tx) =>
        await tx.insert(pdfSigningSessions).values({
          id,
          workspaceId: matterId,
          entityId,
          propertyId,
          baseVersionId,
          createdBy,
          handoffTokenHash: Bun.randomUUIDv7(),
          handoffExpiresAt: expiresAt,
          tokenExpiresAt: expiresAt,
        }),
    );
    return id;
  };
  return {
    organizationId,
    removerId,
    leaverId,
    leaverMemberId,
    workspaceId,
    otherWorkspaceId,
    signings: {
      running: await open(lease, leaverId),
      abandoned: await open(annex, leaverId, sql`now() - interval '1 day'`),
      elsewhere: await open(elsewhere, leaverId),
      remover: await open(lease, removerId),
    },
  };
};

type Seeded = Awaited<ReturnType<typeof seed>>;

describe.skipIf(!enabled)("the open signings of a person who leaves", () => {
  const databaseUrl = process.env["DATABASE_URL"] ?? "";
  const { db, cleanUp } = openGatedTestDatabase(databaseUrl, { max: 2 });
  const seeded: Seeded[] = [];
  /** Whose live connections to the matter were cut. */
  const revoked: string[] = [];
  let f: Seeded;

  beforeEach(async () => {
    f = await seed(db);
    seeded.push(f);
  });
  afterEach(() => {
    revoked.length = 0;
  });
  cleanUp(async () => {
    await deleteOrganizationsForTest(
      db,
      seeded.map(({ organizationId }) => organizationId),
    );
    await db.delete(user).where(
      inArray(
        user.id,
        seeded.flatMap(({ removerId, leaverId }) => [removerId, leaverId]),
      ),
    );
  });

  /** A request pins the matter of its address; a chat turn pins none. */
  const handle = (kind: HandleKind, userId: SafeId<"user">): SafeDb => {
    const request = createMembershipSafeDb(markRlsDatabase(db), {
      organizationId: f.organizationId,
      serverValidatedWorkspaceIds: [f.workspaceId],
      userId,
    });
    return kind === "request" ? request : onLiveMembership(request);
  };

  const auditRecorder = (userId: SafeId<"user">) =>
    createBackgroundAuditRecorder({
      organizationId: f.organizationId,
      workspaceId: f.workspaceId,
      userId,
      execution: {
        performer: { type: "user", id: userId },
        trigger: { type: "system", source: "fixture" },
      },
    });

  const removeFromMatter = async (
    kind: HandleKind,
    removerId: SafeId<"user">,
    recordAuditEvent: AuditRecorder = auditRecorder(removerId),
  ) =>
    await Result.gen(() =>
      removeWorkspaceMemberHandler({
        safeDb: handle(kind, removerId),
        workspaceId: f.workspaceId,
        userId: f.leaverId,
        actorUserId: removerId,
        recordAuditEvent,
        dependencies: {
          broadcastSessionEvent: () => undefined,
          broadcastWorkspaceResourceSetUpdated: () => undefined,
          closeSessionConnections: () => undefined,
          endRunsWithoutAccessSoon: () => undefined,
          revokeWorkspaceSseAccess: async (_workspaceId, userId) => {
            revoked.push(userId);
            await Promise.resolve();
          },
        },
      }),
    );

  /** The names of the signings that are still open. */
  const stillOpen = async () => {
    const rows = await db
      .select({ id: pdfSigningSessions.id })
      .from(pdfSigningSessions)
      .where(
        and(
          inArray(pdfSigningSessions.id, Object.values(f.signings)),
          eq(pdfSigningSessions.status, "open"),
        ),
      );
    const ids = new Set<string>(rows.map(({ id }) => id));
    return Object.entries(f.signings)
      .filter(([, id]) => ids.has(id))
      .map(([name]) => name);
  };

  /** Who closed whose signing, once for each. */
  const signingAudit = async () =>
    await db
      .select({ actedBy: auditLogs.userId, metadata: auditLogs.metadata })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.organizationId, f.organizationId),
          eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.PDF_SIGNING_SESSION),
        ),
      );
  const closedBy = (actedBy: string, count: number) =>
    Array.from({ length: count }, () => ({
      actedBy,
      metadata: { cause: "membership_removed", userId: f.leaverId },
    }));

  const inMatter = async () =>
    await db.$count(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, f.workspaceId),
        eq(workspaceMembers.userId, f.leaverId),
      ),
    );

  test.each(HANDLES)(
    "%s: removal from a matter ends those of that matter, the abandoned one too",
    async (kind) => {
      expect(Result.isOk(await removeFromMatter(kind, f.removerId))).toBe(true);

      expect(await stillOpen()).toEqual(["elsewhere", "remover"]);
      expect(await signingAudit()).toEqual(closedBy(f.removerId, 2));
      expect(await inMatter()).toBe(0);
    },
  );

  test.each(HANDLES)(
    "%s: a person who removes themselves ends their own",
    async (kind) => {
      expect(Result.isOk(await removeFromMatter(kind, f.leaverId))).toBe(true);

      expect(await stillOpen()).toEqual(["elsewhere", "remover"]);
      expect(await signingAudit()).toEqual(closedBy(f.leaverId, 2));
    },
  );

  test.each(HANDLES)(
    "%s: a signing that cannot be closed keeps the person in the matter",
    async (kind) => {
      let refusals = 0;
      const record = auditRecorder(f.removerId);
      const removed = await removeFromMatter(
        kind,
        f.removerId,
        async (tx, events) => {
          if (
            [events]
              .flat()
              .some(
                ({ resourceType }) =>
                  resourceType === AUDIT_RESOURCE_TYPE.PDF_SIGNING_SESSION,
              )
          ) {
            refusals += 1;
            panic("The signing's record is refused");
          }
          await record(tx, events);
        },
      );

      expect(refusals).toBe(1);
      expect(Result.isError(removed)).toBe(true);
      expect(await inMatter()).toBe(1);
      expect(await stillOpen()).toEqual(Object.keys(f.signings));
      expect(revoked).toEqual([]);
    },
  );

  test("a remover who cannot open the matter is told so", async () => {
    await db
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, f.workspaceId),
          eq(workspaceMembers.userId, f.removerId),
        ),
      );

    const removed = await removeFromMatter("chat turn", f.removerId);

    expect(Result.isError(removed) ? removed.error : removed).toMatchObject({
      status: 404,
      message: "Member not found",
    });
    expect(await inMatter()).toBe(1);
    expect(await stillOpen()).toEqual(Object.keys(f.signings));
  });

  // These run on the owner connection; what they close, they close in the
  // application role.
  const DEPARTURES = {
    "is removed from the organization": {
      depart: async (tx: Transaction) => {
        await leaveOrganization(tx, { type: "user", userId: f.removerId });
      },
      actedBy: () => f.removerId,
    },
    "leaves the organization": {
      depart: async (tx: Transaction) => {
        await leaveOrganization(tx, {
          type: "leaving-member",
          userId: f.leaverId,
          sessionId: Bun.randomUUIDv7(),
        });
      },
      actedBy: () => f.leaverId,
    },
    "is switched off by the directory": {
      depart: async (tx: Transaction) => {
        await leaveOrganization(tx, {
          type: "directory",
          connectionId: Bun.randomUUIDv7(),
        });
      },
      actedBy: () => TENANT_SYSTEM_ACTOR.scimDirectory,
    },
    "deletes their account": {
      depart: async (tx: Transaction) => {
        await openAccountDeletion({
          tx,
          organizationIds: [f.organizationId],
          userId: f.leaverId,
        });
        await clearMemberAssignments({
          tx,
          scope: { type: "account" },
          userId: f.leaverId,
          actor: { type: "user", userId: f.leaverId },
        });
      },
      actedBy: () => f.leaverId,
    },
  } as const;
  const leaveOrganization = async (
    tx: Transaction,
    actor: Parameters<typeof removeOrganizationMemberInTransaction>[1]["actor"],
  ) => {
    await removeOrganizationMemberInTransaction(tx, {
      organizationId: f.organizationId,
      memberId: f.leaverMemberId,
      userId: f.leaverId,
      actor,
    });
  };

  test.each(Object.entries(DEPARTURES))(
    "a person who %s keeps none open in any matter",
    async (_departure, { depart, actedBy }) => {
      await db.transaction(async (tx) => {
        await depart(testTransaction(tx));
      });

      expect(await stillOpen()).toEqual(["remover"]);
      expect(await signingAudit()).toEqual(closedBy(actedBy(), 3));
    },
  );
});
