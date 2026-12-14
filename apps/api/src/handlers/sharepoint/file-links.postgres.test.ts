import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql, TransactionRollbackError } from "drizzle-orm";
import * as v from "valibot";

import { waitForExternalState } from "@stll/property-testing/external-state";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  entities,
  entityVersions,
  SHAREPOINT_PUSH_ATTEMPT_KIND,
  SHAREPOINT_PUSH_ATTEMPT_STATUS,
  sharepointFileLinks,
  sharepointPushAttempts,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb, markRlsDatabase } from "@/api/db/scoped";
import {
  LINK_RECORD_OUTCOME,
  recordLinkedVersion,
  type SharepointSource,
} from "@/api/handlers/sharepoint/file-links";
import {
  CREATE_OUTCOME,
  createLinkedFile,
} from "@/api/handlers/sharepoint/sync/create-link";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { secretSchema } from "@/api/lib/secret-brands";
import { recordNewOrganizationAccessState } from "@/api/lib/usage/organization-access-state";
import {
  type GatedTestClientScope,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  createFakeGraph,
  FAKE_GRAPH_REQUEST,
} from "@/api/tests/helpers/fake-graph";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { SHAREPOINT_TEST_ACCESS_TOKEN } from "@/api/tests/helpers/sharepoint-documents";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const DRIVE_ID = "b!matterDocuments";

/** These writes leave every link in sync, so no transition is audited. */
const linkWrite = {
  remoteCtag: null,
  recordAuditEvent: async () => undefined,
};

type Document = {
  entityId: SafeId<"entity">;
  entityVersionId: SafeId<"entityVersion">;
};

type Matter = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  documents: readonly [Document, Document];
};

/** A matter with one owner and two documents, each with one version. */
const seedMatter = async ({ openClient }: GatedTestClientScope) => {
  const { db: adminDb } = openClient({ max: 1 });
  const suffix = Bun.randomUUIDv7().replaceAll("-", "");
  const documents = [0, 1].map(() => ({
    entityId: createSafeId<"entity">(),
    entityVersionId: createSafeId<"entityVersion">(),
  }));
  const [first, second] = documents;
  if (first === undefined || second === undefined) {
    return panic("Two documents are seeded");
  }
  const matter: Matter = {
    organizationId: mintAuthProviderId<"organization">(),
    workspaceId: createSafeId<"workspace">(),
    userId: mintAuthProviderId<"user">(),
    documents: [first, second],
  };
  await adminDb.insert(organization).values({
    id: matter.organizationId,
    name: "Berger & Lindqvist",
    slug: `berger-lindqvist-${suffix}`,
    createdAt: new Date("2026-11-30T08:00:00Z"),
  });
  await recordNewOrganizationAccessState(adminDb, {
    organizationId: matter.organizationId,
    now: new Date("2026-11-30T08:00:00Z"),
  });
  await adminDb.insert(user).values({
    id: matter.userId,
    name: "Maja Lindqvist",
    email: `maja.lindqvist-${suffix}@berger-lindqvist.test`,
    emailVerified: true,
  });
  await adminDb.insert(member).values({
    id: mintAuthProviderIdValue(),
    organizationId: matter.organizationId,
    userId: matter.userId,
    role: "owner",
    createdAt: new Date("2026-11-30T08:00:00Z"),
  });
  await adminDb.insert(workspaces).values({
    id: matter.workspaceId,
    organizationId: matter.organizationId,
    name: "Halvorsen lease dispute",
    reference: `HL-${suffix.slice(0, 8)}`,
  });
  await adminDb
    .insert(workspaceMembers)
    .values({ workspaceId: matter.workspaceId, userId: matter.userId });
  await adminDb.insert(entities).values(
    documents.map(({ entityId }, index) => ({
      id: entityId,
      workspaceId: matter.workspaceId,
      kind: "document" as const,
      name: `Lease agreement ${String(index + 1)}.docx`,
      createdBy: matter.userId,
    })),
  );
  await adminDb.insert(entityVersions).values(
    documents.map(({ entityId, entityVersionId }) => ({
      id: entityVersionId,
      workspaceId: matter.workspaceId,
      entityId,
    })),
  );
  const cleanUp = async () => {
    await deleteOrganizationsForTest(adminDb, [matter.organizationId]);
    await adminDb.delete(user).where(eq(user.id, matter.userId));
  };
  return { adminDb, matter, cleanUp };
};

const sourceFor = (itemId: string): SharepointSource => ({
  kind: "sharepoint",
  driveId: DRIVE_ID,
  itemId,
  eTag: '"{6B0F2C1D-3E4A-4B5C-8D9E-0F1A2B3C4D5E},1"',
  webUrl: `https://kanzlei-berger.sharepoint.com/sites/matters/${itemId}.docx`,
  contentHash: "a".repeat(64),
});

type Session = ReturnType<GatedTestClientScope["openClient"]>;

const backendPid = async (session: Session) =>
  (
    await session.db
      .select({ pid: sql<number>`pg_backend_pid()` })
      .from(sql`(SELECT 1) AS backend_identity`)
  ).at(0)?.pid ?? panic("Backend identity missing");

/**
 * Starts the first session's link write and holds its transaction open,
 * then starts the second session's write for the same item and waits until
 * Postgres reports it blocked on the first.
 */
const raceOnItem = async ({
  scope,
  matter,
  itemId,
  firstEnds,
}: {
  scope: GatedTestClientScope;
  matter: Matter;
  itemId: string;
  firstEnds: "commit" | "rollback";
}) => {
  const [firstSession, secondSession, observer] = [
    scope.openClient({ max: 1 }),
    scope.openClient({ max: 1 }),
    scope.openClient({ max: 1 }),
  ];
  const [firstPid, secondPid] = [
    await backendPid(firstSession),
    await backendPid(secondSession),
  ];
  const scoped = (session: Session) =>
    createScopedDb(
      markRlsDatabase(session.db),
      [matter.workspaceId],
      matter.organizationId,
      matter.userId,
    );
  const link = (document: Document) => ({
    organizationId: matter.organizationId,
    workspaceId: matter.workspaceId,
    entityId: document.entityId,
    entityVersionId: document.entityVersionId,
    source: sourceFor(itemId),
    userId: matter.userId,
    ...linkWrite,
  });
  const written = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const first = Result.tryPromise(
    async () =>
      await scoped(firstSession)(async (tx) => {
        const outcome = await recordLinkedVersion(
          tx,
          link(matter.documents[0]),
        );
        written.resolve(undefined);
        await release.promise;
        if (firstEnds === "rollback") {
          tx.rollback();
        }
        return outcome;
      }),
  );
  // A first write that fails never signals; its own outcome ends the wait.
  await Promise.race([written.promise, first]);
  const second = scoped(secondSession)(
    async (tx) => await recordLinkedVersion(tx, link(matter.documents[1])),
  );
  try {
    await waitForExternalState({
      description: "the second link write waits on the first transaction",
      read: async () =>
        (
          await observer.db
            .select({
              blocked: sql<boolean>`${firstPid} = ANY(pg_blocking_pids(${secondPid}))`,
            })
            .from(sql`(SELECT 1) AS lock_observation`)
        ).at(0)?.blocked === true,
    });
  } finally {
    // Neither session holds a lock when the caller deletes the fixture.
    release.resolve(undefined);
    await Promise.allSettled([first, second]);
  }
  return { first: await first, second: await second };
};

/**
 * The item's links as the matter's owner reads them. The table forces row
 * security with no owner policy, so the fixture's owner login sees none.
 */
const linkedEntities = async (
  scope: GatedTestClientScope,
  matter: Matter,
  itemId: string,
) =>
  (
    await createScopedDb(
      markRlsDatabase(scope.openClient({ max: 1 }).db),
      [matter.workspaceId],
      matter.organizationId,
      matter.userId,
    )(
      async (tx) =>
        await tx
          .select({ entityId: sharepointFileLinks.entityId })
          .from(sharepointFileLinks)
          .where(
            and(
              eq(sharepointFileLinks.workspaceId, matter.workspaceId),
              eq(sharepointFileLinks.driveId, DRIVE_ID),
              eq(sharepointFileLinks.itemId, itemId),
            ),
          ),
    )
  ).map(({ entityId }) => entityId);

if (!databaseUrl || !runPostgresTests) {
  describe.skip("SharePoint link writes racing on one item (postgres)", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(Boolean(databaseUrl) && runPostgresTests).toBe(false);
    });
  });
} else {
  describe("SharePoint link writes racing on one item (postgres)", () => {
    test("a write waiting on another document's uncommitted link yields once that link commits", async () => {
      await withGatedTestClients(databaseUrl, async (scope) => {
        const { matter, cleanUp } = await seedMatter(scope);
        try {
          const itemId = "01LEASEAGREEMENT";
          const { first, second } = await raceOnItem({
            scope,
            matter,
            itemId,
            firstEnds: "commit",
          });
          expect(first.unwrap()).toBe(LINK_RECORD_OUTCOME.recorded);
          expect(second).toBe(LINK_RECORD_OUTCOME.heldByAnotherDocument);
          expect(await linkedEntities(scope, matter, itemId)).toEqual([
            matter.documents[0].entityId,
          ]);
        } finally {
          await cleanUp();
        }
      });
    });

    test("a write waiting on an uncommitted link records its own once that link rolls back", async () => {
      await withGatedTestClients(databaseUrl, async (scope) => {
        const { matter, cleanUp } = await seedMatter(scope);
        try {
          const itemId = "01TENANCYNOTICE";
          const { first, second } = await raceOnItem({
            scope,
            matter,
            itemId,
            firstEnds: "rollback",
          });
          expect(
            Result.isError(first) &&
              first.error.cause instanceof TransactionRollbackError,
          ).toBe(true);
          expect(second).toBe(LINK_RECORD_OUTCOME.recorded);
          expect(await linkedEntities(scope, matter, itemId)).toEqual([
            matter.documents[1].entityId,
          ]);
        } finally {
          await cleanUp();
        }
      });
    });

    test("the migrated policies keep a link to its matter and organization", async () => {
      await withGatedTestClients(databaseUrl, async (scope) => {
        const firm = await seedMatter(scope);
        const { adminDb, matter } = firm;
        const colleague = mintAuthProviderId<"user">();
        const otherMatterId = createSafeId<"workspace">();
        // Seeded inside the cleanup scope, so a failed second seed still
        // removes the first firm.
        const seeded: { otherFirm?: Awaited<ReturnType<typeof seedMatter>> } =
          {};
        try {
          const otherFirm = await seedMatter(scope);
          seeded.otherFirm = otherFirm;
          await adminDb.insert(user).values({
            id: colleague,
            name: "Jonas Strand",
            email: `jonas.strand-${colleague}@berger-lindqvist.test`,
            emailVerified: true,
          });
          await adminDb.insert(member).values({
            id: mintAuthProviderIdValue(),
            organizationId: matter.organizationId,
            userId: colleague,
            role: "member",
            createdAt: new Date("2026-11-30T08:00:00Z"),
          });
          await adminDb.insert(workspaces).values({
            id: otherMatterId,
            organizationId: matter.organizationId,
            name: "Strand employment claim",
            reference: `SE-${otherMatterId.slice(0, 8)}`,
          });
          await adminDb
            .insert(workspaceMembers)
            .values({ workspaceId: otherMatterId, userId: colleague });
          const scoped = (
            workspaceIds: SafeId<"workspace">[],
            organizationId: SafeId<"organization">,
            userId: SafeId<"user">,
          ) =>
            createScopedDb(
              markRlsDatabase(scope.openClient({ max: 1 }).db),
              workspaceIds,
              organizationId,
              userId,
            );
          const asOwner = scoped(
            [matter.workspaceId],
            matter.organizationId,
            matter.userId,
          );
          const document = matter.documents[0];
          expect(
            await asOwner(
              async (tx) =>
                await recordLinkedVersion(tx, {
                  organizationId: matter.organizationId,
                  workspaceId: matter.workspaceId,
                  entityId: document.entityId,
                  entityVersionId: document.entityVersionId,
                  source: sourceFor("01RENTREVIEW"),
                  userId: matter.userId,
                  ...linkWrite,
                }),
            ),
          ).toBe(LINK_RECORD_OUTCOME.recorded);
          const readLinks = async (as: ReturnType<typeof scoped>) =>
            await as(
              async (tx) =>
                await tx
                  .select({ entityId: sharepointFileLinks.entityId })
                  .from(sharepointFileLinks)
                  .where(eq(sharepointFileLinks.entityId, document.entityId)),
            );
          expect(await readLinks(asOwner)).toEqual([
            { entityId: document.entityId },
          ]);
          // Another organization's member, even naming the matter.
          expect(
            await readLinks(
              scoped(
                [matter.workspaceId],
                otherFirm.matter.organizationId,
                otherFirm.matter.userId,
              ),
            ),
          ).toEqual([]);
          // A member of another matter in the same organization.
          const asColleague = scoped(
            [otherMatterId],
            matter.organizationId,
            colleague,
          );
          expect(await readLinks(asColleague)).toEqual([]);
          expect(
            await asColleague(
              async (tx) =>
                await tx
                  .delete(sharepointFileLinks)
                  .where(eq(sharepointFileLinks.entityId, document.entityId))
                  .returning({ id: sharepointFileLinks.id }),
            ),
          ).toEqual([]);
          const intoOtherMatter = await Result.tryPromise(
            async () =>
              await asColleague(
                async (tx) =>
                  await recordLinkedVersion(tx, {
                    organizationId: matter.organizationId,
                    workspaceId: matter.workspaceId,
                    entityId: matter.documents[1].entityId,
                    entityVersionId: matter.documents[1].entityVersionId,
                    source: sourceFor("01SUBLETTINGCONSENT"),
                    userId: colleague,
                    ...linkWrite,
                  }),
              ),
          );
          expect(
            Result.isError(intoOtherMatter) &&
              isPgError(
                intoOtherMatter.error.cause,
                PG_ERROR.INSUFFICIENT_PRIVILEGE,
              ),
          ).toBe(true);
          expect(await readLinks(asOwner)).toEqual([
            { entityId: document.entityId },
          ]);
        } finally {
          await firm.cleanUp();
          await seeded.otherFirm?.cleanUp();
          await adminDb.delete(user).where(eq(user.id, colleague));
        }
      });
    });
  });

  describe("saving a document as a new SharePoint file while another save links it (postgres)", () => {
    test("a save that records its attempt after another save linked the document uploads nothing", async () => {
      await withGatedTestClients(databaseUrl, async (scope) => {
        const { matter, cleanUp } = await seedMatter(scope);
        const [document] = matter.documents;
        const graph = createFakeGraph();
        graph.putFolder(DRIVE_ID, "01LEASES");
        const [earlierSession, laterSession, observer] = [
          scope.openClient({ max: 1 }),
          scope.openClient({ max: 1 }),
          scope.openClient({ max: 1 }),
        ];
        const [earlierPid, laterPid] = [
          await backendPid(earlierSession),
          await backendPid(laterSession),
        ];
        const linked = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        try {
          // The earlier save claims, uploads and links the document in one
          // transaction, held open until the later save's claim waits on it.
          const earlier = Result.tryPromise(
            async () =>
              await createScopedDb(
                markRlsDatabase(earlierSession.db),
                [matter.workspaceId],
                matter.organizationId,
                matter.userId,
              )(async (tx) => {
                const attemptId = createSafeId<"sharepointPushAttempt">();
                await tx.insert(sharepointPushAttempts).values({
                  id: attemptId,
                  organizationId: matter.organizationId,
                  workspaceId: matter.workspaceId,
                  kind: SHAREPOINT_PUSH_ATTEMPT_KIND.create,
                  entityId: document.entityId,
                  entityVersionId: document.entityVersionId,
                  driveId: DRIVE_ID,
                  parentItemId: "01LEASES",
                  fileName: "Lease agreement.docx",
                  contentHash: "b".repeat(64),
                  actorUserId: matter.userId,
                });
                await tx
                  .update(sharepointPushAttempts)
                  .set({
                    status: SHAREPOINT_PUSH_ATTEMPT_STATUS.committed,
                    pushedEtag: sourceFor("01EARLIER").eTag,
                  })
                  .where(eq(sharepointPushAttempts.id, attemptId));
                await recordLinkedVersion(tx, {
                  organizationId: matter.organizationId,
                  workspaceId: matter.workspaceId,
                  entityId: document.entityId,
                  entityVersionId: document.entityVersionId,
                  source: sourceFor("01EARLIER"),
                  userId: matter.userId,
                  ...linkWrite,
                });
                linked.resolve(undefined);
                await release.promise;
              }),
          );
          await Promise.race([linked.promise, earlier]);
          const later = withTestFetch(
            graph.fetch,
            async () =>
              await createLinkedFile({
                accessToken: v.parse(
                  secretSchema,
                  SHAREPOINT_TEST_ACCESS_TOKEN,
                ),
                accessWarning: { type: "clear" },
                writer: {
                  safeDb: createSafeDb(
                    markRlsDatabase(laterSession.db),
                    [matter.workspaceId],
                    matter.organizationId,
                    matter.userId,
                  ),
                  organizationId: matter.organizationId,
                  workspaceId: matter.workspaceId,
                  userId: matter.userId,
                  recordAuditEvent: async () => undefined,
                },
                entityId: document.entityId,
                version: {
                  id: document.entityVersionId,
                  bytes: new TextEncoder().encode("Lease agreement"),
                },
                destination: {
                  driveId: DRIVE_ID,
                  parentItemId: "01LEASES",
                  fileName: "Lease agreement (2).docx",
                },
                now: new Date("2026-12-01T09:00:00Z"),
              }),
          );
          await waitForExternalState({
            description:
              "the later save's attempt waits on the earlier save's transaction",
            read: async () =>
              (
                await observer.db
                  .select({
                    blocked: sql<boolean>`${earlierPid} = ANY(pg_blocking_pids(${laterPid}))`,
                  })
                  .from(sql`(SELECT 1) AS lock_observation`)
              ).at(0)?.blocked === true,
          });
          release.resolve(undefined);
          (await earlier).unwrap();
          expect((await later).unwrap()).toEqual({
            type: CREATE_OUTCOME.linked,
          });
          expect(
            graph.requests.filter(
              ({ kind }) => kind === FAKE_GRAPH_REQUEST.createSession,
            ),
          ).toEqual([]);
          const attempts = await createScopedDb(
            markRlsDatabase(observer.db),
            [matter.workspaceId],
            matter.organizationId,
            matter.userId,
          )(
            async (tx) =>
              await tx
                .select({ fileName: sharepointPushAttempts.fileName })
                .from(sharepointPushAttempts)
                .where(eq(sharepointPushAttempts.entityId, document.entityId)),
          );
          expect(attempts).toEqual([{ fileName: "Lease agreement.docx" }]);
        } finally {
          release.resolve(undefined);
          await cleanUp();
        }
      });
    });
  });
}
