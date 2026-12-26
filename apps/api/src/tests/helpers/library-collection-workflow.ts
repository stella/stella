import { panic } from "better-result";
import { and, eq } from "drizzle-orm";

import { member } from "@/api/db/auth-schema";
import {
  auditLogs,
  libraryCollections,
  libraryCollectionWorks,
  libraryWorks,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import { runInProcessScope } from "@/api/lib/async-context/context-stores";
import {
  AUDIT_RESOURCE_TYPE,
  type AuditRecorder,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  type GatedTestClientScope,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";
import { seedMemberBillingScaling } from "@/api/tests/read-scaling/member-billing-access";

type Seed = Awaited<ReturnType<typeof seedMemberBillingScaling>>;

const collectionWorkflow = async (
  { openClient }: GatedTestClientScope,
  { db, organizationId, actorUserId, targetMemberId, targetUserId }: Seed,
) => {
  await db
    .update(member)
    .set({ role: "intern" })
    .where(
      and(
        eq(member.organizationId, organizationId),
        eq(member.id, targetMemberId),
      ),
    );
  const scope = createScopedDb(
    markRlsDatabase(db),
    [],
    organizationId,
    actorUserId,
  );
  const root = {
    id: createSafeId<"libraryCollection">(),
    parentId: null,
    name: "Commentary",
  };
  const child = {
    id: createSafeId<"libraryCollection">(),
    parentId: root.id,
    name: "Contracts",
  };
  const sibling = {
    id: createSafeId<"libraryCollection">(),
    parentId: null,
    name: "Authorities",
  };
  const book = { id: createSafeId<"libraryWork">(), title: "Civil code" };
  const other = { id: createSafeId<"libraryWork">(), title: "Casebook" };
  const membership = { collectionId: root.id, workId: book.id };
  const nested = { collectionId: child.id, workId: other.id };
  const retained = { collectionId: sibling.id, workId: other.id };
  const createdAt = new Date("2026-01-02T09:00:00Z");
  const collections = [root, child, sibling];
  const works = [book, other];
  const memberships = [membership, nested, retained];
  await scope(async (tx) => {
    await tx.insert(libraryWorks).values(
      works.map((work) => ({
        ...work,
        organizationId,
        createdBy: actorUserId,
      })),
    );
    await tx.insert(libraryCollections).values(
      collections.map((row) => ({
        ...row,
        createdAt,
        organizationId,
        createdBy: actorUserId,
      })),
    );
    await tx.insert(libraryCollectionWorks).values(
      memberships.map((row) => ({
        ...row,
        organizationId,
        addedBy: actorUserId,
      })),
    );
  });

  const winner = openClient({ max: 1 });
  const competitor = openClient({ max: 1 });
  const observer = openClient();
  const pid = async (client: typeof winner) =>
    (await client.sql<{ pid: number }[]>`select pg_backend_pid() as pid`).at(0)
      ?.pid ?? panic("Missing collection writer backend");
  const holdingPid = await pid(winner);
  const waitingPid = await pid(competitor);
  const pending: Promise<unknown>[] = [];
  const context = (
    request: Request,
    role: "owner" | "intern",
    compete?: () => Promise<unknown>,
  ) => {
    const userId = role === "owner" ? actorUserId : targetUserId;
    const record = createAuditRecorder({
      organizationId,
      workspaceId: null,
      userId,
      request,
      server: null,
    });
    const audit: AuditRecorder = async (tx, event) => {
      if (compete) {
        // Keep the first change uncommitted until the other handler reaches its lock.
        pending.push(runInProcessScope(compete));
        await waitForBlockedPid(observer.sql, { holdingPid, waitingPid });
      }
      await record(tx, event);
    };
    const database = markRlsDatabase(compete ? winner.db : competitor.db);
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
  const read = async () => {
    await Promise.all(pending);
    return await scope(async (tx) => ({
      collections: new Set(
        await tx
          .select({
            id: libraryCollections.id,
            parentId: libraryCollections.parentId,
            name: libraryCollections.name,
          })
          .from(libraryCollections)
          .where(eq(libraryCollections.organizationId, organizationId)),
      ),
      works: new Set(
        await tx
          .select({ id: libraryWorks.id, title: libraryWorks.title })
          .from(libraryWorks)
          .where(eq(libraryWorks.organizationId, organizationId)),
      ),
      memberships: new Set(
        await tx
          .select({
            collectionId: libraryCollectionWorks.collectionId,
            workId: libraryCollectionWorks.workId,
          })
          .from(libraryCollectionWorks)
          .where(eq(libraryCollectionWorks.organizationId, organizationId)),
      ),
      events: new Set(
        await tx
          .select({
            userId: auditLogs.userId,
            action: auditLogs.action,
            resourceType: auditLogs.resourceType,
            resourceId: auditLogs.resourceId,
            changes: auditLogs.changes,
          })
          .from(auditLogs)
          .where(eq(auditLogs.organizationId, organizationId)),
      ),
    }));
  };
  return {
    read,
    context,
    pending,
    createdAt,
    organizationId,
    root,
    child,
    sibling,
    book,
    nested,
    retained,
    before: {
      collections: new Set(collections),
      works: new Set(works),
      memberships: new Set(memberships),
      events: new Set(),
    },
    event: {
      userId: actorUserId,
      resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_WORK,
    },
  };
};

export const withLibraryCollections = async (
  databaseUrl: string,
  run: (
    fixture: Awaited<ReturnType<typeof collectionWorkflow>>,
  ) => Promise<void>,
) => {
  await withGatedTestClients(databaseUrl, async (clients) => {
    const seed = await seedMemberBillingScaling(clients.openClient().db, 2);
    try {
      const fixture = await collectionWorkflow(clients, seed);
      try {
        await run(fixture);
      } finally {
        await Promise.allSettled(fixture.pending);
      }
    } finally {
      await seed.cleanup();
    }
  });
};
