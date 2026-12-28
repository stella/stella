import { Result } from "better-result";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { SHAREPOINT_WRITE_RUN_KIND } from "@stll/api-contract/sharepoint";

import {
  entities,
  sharepointConnections,
  sharepointFileLinks,
  sharepointOAuthState,
  sharepointPushAttempts,
  sharepointSyncConflicts,
  sharepointWriteRuns,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import {
  createScopedQuery,
  getTestDb,
  releaseTestDb,
} from "@/api/tests/security/test-utils";
import type {
  TestDatabase,
  TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

setDefaultTimeout(120_000);

// The SharePoint token tables are covered by a cross-tenant *waiver* in the
// handler matrix (their only reads are per-user+org connection state). This
// focused test still proves the org+user RLS holds at the row level: neither a
// different org nor a same-org non-owner can read, mutate, or delete another
// user's stored delegated tokens.

let testDb: TestDatabase;
let ids: TestIds;
let scopedQuery: ReturnType<typeof createScopedQuery>;

const connOrgAUserA1 = createSafeId<"sharepointConnection">();
const connOrgBUserB1 = createSafeId<"sharepointConnection">();
const stateOrgAUserA1 = `spstate-a-${connOrgAUserA1}`;
const stateOrgBUserB1 = `spstate-b-${connOrgBUserB1}`;

const enc = () => Buffer.from("ciphertext");
const iv = () => Buffer.alloc(12);

const linkA1 = createSafeId<"sharepointFileLink">();
const linkB1 = createSafeId<"sharepointFileLink">();
const attemptA1 = createSafeId<"sharepointPushAttempt">();
const attemptB1 = createSafeId<"sharepointPushAttempt">();
const writeRunA1 = createSafeId<"sharepointWriteRun">();
const writeRunB1 = createSafeId<"sharepointWriteRun">();
const conflictA1 = createSafeId<"sharepointSyncConflict">();
const conflictB1 = createSafeId<"sharepointSyncConflict">();
/** A document of matter A1 no link names yet. */
const unlinkedEntityA1 = createSafeId<"entity">();

const linkValues = ({
  organizationId,
  workspaceId,
  entityId,
  itemId,
}: {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  itemId: string;
}) =>
  ({
    organizationId,
    workspaceId,
    entityId,
    driveId: "b!matterDocuments",
    itemId,
    webUrl: `https://kanzlei-berger.sharepoint.com/sites/matters/${itemId}.docx`,
    remoteEtag: '"{6B0F2C1D-3E4A-4B5C-8D9E-0F1A2B3C4D5E},1"',
    remoteContentHash: "c".repeat(64),
  }) satisfies typeof sharepointFileLinks.$inferInsert;

/** The database error a write raised, or null when it went through. */
const refusalOf = async (write: () => Promise<unknown>) => {
  const outcome = await Result.tryPromise(write);
  return Result.isError(outcome) ? outcome.error.cause : null;
};

beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  scopedQuery = createScopedQuery(testDb);

  await testDb.insert(sharepointConnections).values([
    {
      id: connOrgAUserA1,
      organizationId: ids.orgA,
      userId: ids.userA1,
      accessTokenEncrypted: enc(),
      accessTokenIv: iv(),
      status: "connected",
      scope: "Files.Read.All Sites.Read.All",
    },
    {
      id: connOrgBUserB1,
      organizationId: ids.orgB,
      userId: ids.userB1,
      accessTokenEncrypted: enc(),
      accessTokenIv: iv(),
      status: "connected",
      scope: "Files.Read.All Sites.Read.All",
    },
  ]);

  await testDb.insert(sharepointOAuthState).values([
    {
      state: stateOrgAUserA1,
      organizationId: ids.orgA,
      userId: ids.userA1,
      codeVerifier: "verifier",
      redirectUri: "https://api.example.test/v1/sharepoint/oauth/callback",
    },
    {
      state: stateOrgBUserB1,
      organizationId: ids.orgB,
      userId: ids.userB1,
      codeVerifier: "verifier",
      redirectUri: "https://api.example.test/v1/sharepoint/oauth/callback",
    },
  ]);

  await testDb.insert(entities).values({
    id: unlinkedEntityA1,
    workspaceId: ids.wsA1,
    kind: "document",
    name: "Unlinked memo",
  });
  await testDb.insert(sharepointFileLinks).values([
    {
      id: linkA1,
      ...linkValues({
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        entityId: ids.entityA1,
        itemId: "01LEASEAGREEMENT",
      }),
      syncedVersionId: ids.entityVersionA1,
      createdBy: ids.userA1,
    },
    {
      id: linkB1,
      ...linkValues({
        organizationId: ids.orgB,
        workspaceId: ids.wsB1,
        entityId: ids.entityB1,
        itemId: "01LEASEAGREEMENT",
      }),
      syncedVersionId: ids.entityVersionB1,
      createdBy: ids.userB1,
    },
  ]);
  await testDb.insert(sharepointPushAttempts).values([
    {
      id: attemptA1,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      linkId: linkA1,
      entityVersionId: ids.entityVersionA1,
      baseEtag: '"{6B0F2C1D-3E4A-4B5C-8D9E-0F1A2B3C4D5E},1"',
      actorUserId: ids.userA1,
    },
    {
      id: attemptB1,
      organizationId: ids.orgB,
      workspaceId: ids.wsB1,
      linkId: linkB1,
      entityVersionId: ids.entityVersionB1,
      baseEtag: '"{6B0F2C1D-3E4A-4B5C-8D9E-0F1A2B3C4D5E},1"',
      actorUserId: ids.userB1,
    },
  ]);
  await testDb.insert(sharepointWriteRuns).values([
    {
      id: writeRunA1,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      entityId: ids.entityA1,
      entityVersionId: ids.entityVersionA1,
      kind: SHAREPOINT_WRITE_RUN_KIND.update,
      requestedBy: ids.userA1,
    },
    {
      id: writeRunB1,
      organizationId: ids.orgB,
      workspaceId: ids.wsB1,
      entityId: ids.entityB1,
      entityVersionId: ids.entityVersionB1,
      kind: SHAREPOINT_WRITE_RUN_KIND.update,
      requestedBy: ids.userB1,
    },
  ]);
  await testDb.insert(sharepointSyncConflicts).values([
    {
      id: conflictA1,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      linkId: linkA1,
      entityId: ids.entityA1,
      localVersionId: ids.entityVersionA1,
      userId: ids.userA1,
      reason: "remote_changed",
    },
    {
      id: conflictB1,
      organizationId: ids.orgB,
      workspaceId: ids.wsB1,
      linkId: linkB1,
      entityId: ids.entityB1,
      localVersionId: ids.entityVersionB1,
      userId: ids.userB1,
      reason: "remote_changed",
    },
  ]);
});

afterAll(async () => {
  await testDb
    .delete(sharepointConnections)
    .where(eq(sharepointConnections.id, connOrgAUserA1));
  await testDb
    .delete(sharepointConnections)
    .where(eq(sharepointConnections.id, connOrgBUserB1));
  await releaseTestDb();
});

const noWorkspaces: SafeId<"workspace">[] = [];

describe("sharepoint_connections RLS", () => {
  test("owner sees only their own connection", async () => {
    const rows = await scopedQuery(
      noWorkspaces,
      ids.orgA,
      (tx) =>
        tx.select({ id: sharepointConnections.id }).from(sharepointConnections),
      ids.userA1,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(connOrgAUserA1);
  });

  test("a different org cannot read another org's connection", async () => {
    const rows = await scopedQuery(
      noWorkspaces,
      ids.orgA,
      (tx) =>
        tx
          .select({ id: sharepointConnections.id })
          .from(sharepointConnections)
          .where(eq(sharepointConnections.id, connOrgBUserB1)),
      ids.userA1,
    );
    expect(rows).toHaveLength(0);
  });

  test("a same-org non-owner cannot read the owner's connection", async () => {
    const rows = await scopedQuery(
      noWorkspaces,
      ids.orgA,
      (tx) =>
        tx.select({ id: sharepointConnections.id }).from(sharepointConnections),
      ids.userA2,
    );
    expect(rows).toHaveLength(0);
  });

  test("a different org cannot delete another org's connection", async () => {
    const deleted = await scopedQuery(
      noWorkspaces,
      ids.orgA,
      (tx) =>
        tx
          .delete(sharepointConnections)
          .where(eq(sharepointConnections.id, connOrgBUserB1))
          .returning({ id: sharepointConnections.id }),
      ids.userA1,
    );
    expect(deleted).toHaveLength(0);

    const survivor = await testDb
      .select({ id: sharepointConnections.id })
      .from(sharepointConnections)
      .where(eq(sharepointConnections.id, connOrgBUserB1));
    expect(survivor).toHaveLength(1);
  });

  test("a same-org non-owner cannot update the owner's connection", async () => {
    const updated = await scopedQuery(
      noWorkspaces,
      ids.orgA,
      (tx) =>
        tx
          .update(sharepointConnections)
          .set({ status: "reconnect_required" })
          .where(eq(sharepointConnections.id, connOrgAUserA1))
          .returning({ id: sharepointConnections.id }),
      ids.userA2,
    );
    expect(updated).toHaveLength(0);

    const unchanged = await testDb
      .select({ status: sharepointConnections.status })
      .from(sharepointConnections)
      .where(eq(sharepointConnections.id, connOrgAUserA1));
    expect(unchanged[0]?.status).toBe("connected");
  });
});

describe("sharepoint_oauth_state RLS", () => {
  test("owner sees only their own pending state", async () => {
    const rows = await scopedQuery(
      noWorkspaces,
      ids.orgA,
      (tx) =>
        tx
          .select({ state: sharepointOAuthState.state })
          .from(sharepointOAuthState),
      ids.userA1,
    );
    expect(rows.map((r) => r.state)).toEqual([stateOrgAUserA1]);
  });

  test("the application cannot update even its own pending state", async () => {
    const updated = await scopedQuery(
      noWorkspaces,
      ids.orgA,
      (tx) =>
        tx
          .update(sharepointOAuthState)
          .set({ redirectUri: "https://changed.example.test/callback" })
          .where(eq(sharepointOAuthState.state, stateOrgAUserA1))
          .returning({ state: sharepointOAuthState.state }),
      ids.userA1,
    );
    expect(updated).toHaveLength(0);
    const stored = await testDb
      .select({ redirectUri: sharepointOAuthState.redirectUri })
      .from(sharepointOAuthState)
      .where(eq(sharepointOAuthState.state, stateOrgAUserA1));
    expect(stored[0]?.redirectUri).toBe(
      "https://api.example.test/v1/sharepoint/oauth/callback",
    );
  });

  test("a same-org non-owner cannot delete the owner's pending state", async () => {
    const deleted = await scopedQuery(
      noWorkspaces,
      ids.orgA,
      (tx) =>
        tx
          .delete(sharepointOAuthState)
          .where(eq(sharepointOAuthState.state, stateOrgAUserA1))
          .returning({ state: sharepointOAuthState.state }),
      ids.userA2,
    );
    expect(deleted).toHaveLength(0);

    const survivor = await testDb
      .select({ state: sharepointOAuthState.state })
      .from(sharepointOAuthState)
      .where(eq(sharepointOAuthState.state, stateOrgAUserA1));
    expect(survivor).toHaveLength(1);
  });
});

// A link is matter data: it follows its matter and organization like the
// document it names. userA1 is a member of matters in both organizations, so
// the organization half of the check is what separates linkA1 from linkB1.
describe("sharepoint_file_links RLS", () => {
  test("a member of the matter reads its document's link and no other organization's", async () => {
    const rows = await scopedQuery(
      [ids.wsA1, ids.wsB1],
      ids.orgA,
      (tx) =>
        tx.select({ id: sharepointFileLinks.id }).from(sharepointFileLinks),
      ids.userA1,
    );
    expect(rows.map(({ id }) => id)).toEqual([linkA1]);
  });

  test("another organization cannot read, change or delete the link, even naming its matter", async () => {
    const asOrgA = async <T>(
      fn: Parameters<typeof scopedQuery<T>>[2],
    ): Promise<T> => await scopedQuery([ids.wsB1], ids.orgA, fn, ids.userA1);
    expect(
      await asOrgA((tx) =>
        tx
          .select({ id: sharepointFileLinks.id })
          .from(sharepointFileLinks)
          .where(eq(sharepointFileLinks.id, linkB1)),
      ),
    ).toEqual([]);
    expect(
      await asOrgA((tx) =>
        tx
          .update(sharepointFileLinks)
          .set({ remoteContentHash: "d".repeat(64) })
          .where(eq(sharepointFileLinks.id, linkB1))
          .returning({ id: sharepointFileLinks.id }),
      ),
    ).toEqual([]);
    expect(
      await asOrgA((tx) =>
        tx
          .delete(sharepointFileLinks)
          .where(eq(sharepointFileLinks.id, linkB1))
          .returning({ id: sharepointFileLinks.id }),
      ),
    ).toEqual([]);
    expect(
      await testDb
        .select({ hash: sharepointFileLinks.remoteContentHash })
        .from(sharepointFileLinks)
        .where(eq(sharepointFileLinks.id, linkB1)),
    ).toEqual([{ hash: "c".repeat(64) }]);
  });

  test("a member of another matter in the organization cannot read, change or delete the link", async () => {
    const asMatterA2 = async <T>(
      fn: Parameters<typeof scopedQuery<T>>[2],
    ): Promise<T> => await scopedQuery([ids.wsA2], ids.orgA, fn, ids.userA2);
    expect(
      await asMatterA2((tx) =>
        tx.select({ id: sharepointFileLinks.id }).from(sharepointFileLinks),
      ),
    ).toEqual([]);
    expect(
      await asMatterA2((tx) =>
        tx
          .update(sharepointFileLinks)
          .set({ remoteContentHash: "d".repeat(64) })
          .where(eq(sharepointFileLinks.id, linkA1))
          .returning({ id: sharepointFileLinks.id }),
      ),
    ).toEqual([]);
    expect(
      await asMatterA2((tx) =>
        tx
          .delete(sharepointFileLinks)
          .where(eq(sharepointFileLinks.id, linkA1))
          .returning({ id: sharepointFileLinks.id }),
      ),
    ).toEqual([]);
    expect(
      await testDb
        .select({ hash: sharepointFileLinks.remoteContentHash })
        .from(sharepointFileLinks)
        .where(eq(sharepointFileLinks.id, linkA1)),
    ).toEqual([{ hash: "c".repeat(64) }]);
  });

  test("a link cannot be written into another matter or another organization", async () => {
    const intoOtherMatter = await refusalOf(
      async () =>
        await scopedQuery(
          [ids.wsA2],
          ids.orgA,
          async (tx) =>
            await tx.insert(sharepointFileLinks).values(
              linkValues({
                organizationId: ids.orgA,
                workspaceId: ids.wsA1,
                entityId: unlinkedEntityA1,
                itemId: "01CROSSMATTER",
              }),
            ),
          ids.userA2,
        ),
    );
    expect(isPgError(intoOtherMatter, PG_ERROR.INSUFFICIENT_PRIVILEGE)).toBe(
      true,
    );
    const underOtherOrganization = await refusalOf(
      async () =>
        await scopedQuery(
          [ids.wsA1],
          ids.orgA,
          async (tx) =>
            await tx.insert(sharepointFileLinks).values(
              linkValues({
                organizationId: ids.orgB,
                workspaceId: ids.wsA1,
                entityId: unlinkedEntityA1,
                itemId: "01CROSSTENANT",
              }),
            ),
          ids.userA1,
        ),
    );
    expect(
      isPgError(underOtherOrganization, PG_ERROR.INSUFFICIENT_PRIVILEGE),
    ).toBe(true);
    expect(
      await testDb
        .select({ id: sharepointFileLinks.id })
        .from(sharepointFileLinks)
        .where(eq(sharepointFileLinks.entityId, unlinkedEntityA1)),
    ).toEqual([]);
  });
});

describe("sharepoint_push_attempts RLS", () => {
  const attemptIds = (rows: { id: SafeId<"sharepointPushAttempt"> }[]) =>
    rows.map(({ id }) => id);
  const selectAttempts = async (tx: TestDatabaseTransaction) =>
    await tx
      .select({ id: sharepointPushAttempts.id })
      .from(sharepointPushAttempts);

  test("a member of the matter reads its link's attempts and no other organization's", async () => {
    const rows = await scopedQuery(
      [ids.wsA1, ids.wsB1],
      ids.orgA,
      selectAttempts,
      ids.userA1,
    );
    expect(attemptIds(rows)).toEqual([attemptA1]);
  });

  test("a member of another matter in the organization sees no attempt", async () => {
    const rows = await scopedQuery(
      [ids.wsA2],
      ids.orgA,
      selectAttempts,
      ids.userA2,
    );
    expect(rows).toEqual([]);
  });

  test("another organization cannot change or delete an attempt, even naming its matter", async () => {
    const changed = await scopedQuery(
      [ids.wsB1],
      ids.orgA,
      async (tx) =>
        await tx
          .update(sharepointPushAttempts)
          .set({ baseEtag: "forged" })
          .where(eq(sharepointPushAttempts.id, attemptB1))
          .returning({ id: sharepointPushAttempts.id }),
      ids.userA1,
    );
    const deleted = await scopedQuery(
      [ids.wsB1],
      ids.orgA,
      async (tx) =>
        await tx
          .delete(sharepointPushAttempts)
          .where(eq(sharepointPushAttempts.id, attemptB1))
          .returning({ id: sharepointPushAttempts.id }),
      ids.userA1,
    );
    expect([changed, deleted]).toEqual([[], []]);
    expect(
      await testDb
        .select({ baseEtag: sharepointPushAttempts.baseEtag })
        .from(sharepointPushAttempts)
        .where(eq(sharepointPushAttempts.id, attemptB1)),
    ).toEqual([{ baseEtag: '"{6B0F2C1D-3E4A-4B5C-8D9E-0F1A2B3C4D5E},1"' }]);
  });

  test("an attempt cannot be written for another organization's link", async () => {
    const forged = await refusalOf(
      async () =>
        await scopedQuery(
          [ids.wsA1],
          ids.orgA,
          async (tx) =>
            await tx.insert(sharepointPushAttempts).values({
              organizationId: ids.orgA,
              workspaceId: ids.wsA1,
              linkId: linkB1,
              entityVersionId: ids.entityVersionA1,
              baseEtag: "forged",
              actorUserId: ids.userA1,
            }),
          ids.userA1,
        ),
    );
    expect(isPgError(forged, PG_ERROR.INSUFFICIENT_PRIVILEGE)).toBe(true);
    expect(
      await testDb
        .select({ id: sharepointPushAttempts.id })
        .from(sharepointPushAttempts)
        .where(eq(sharepointPushAttempts.linkId, linkB1)),
    ).toEqual([{ id: attemptB1 }]);
  });
});

describe("sharepoint_write_runs RLS", () => {
  const selectRuns = async (tx: TestDatabaseTransaction) =>
    await tx.select({ id: sharepointWriteRuns.id }).from(sharepointWriteRuns);

  test("a member of the matter reads its runs and no other organization's", async () => {
    expect(
      await scopedQuery([ids.wsA1, ids.wsB1], ids.orgA, selectRuns, ids.userA1),
    ).toEqual([{ id: writeRunA1 }]);
  });

  test("a member of another matter in the organization sees no run", async () => {
    expect(
      await scopedQuery([ids.wsA2], ids.orgA, selectRuns, ids.userA2),
    ).toEqual([]);
  });

  test("another organization cannot change or delete a run, even naming its matter", async () => {
    const changed = await scopedQuery(
      [ids.wsB1],
      ids.orgA,
      async (tx) =>
        await tx
          .update(sharepointWriteRuns)
          .set({ requestedBy: ids.userA1 })
          .where(eq(sharepointWriteRuns.id, writeRunB1))
          .returning({ id: sharepointWriteRuns.id }),
      ids.userA1,
    );
    const deleted = await scopedQuery(
      [ids.wsB1],
      ids.orgA,
      async (tx) =>
        await tx
          .delete(sharepointWriteRuns)
          .where(eq(sharepointWriteRuns.id, writeRunB1))
          .returning({ id: sharepointWriteRuns.id }),
      ids.userA1,
    );
    expect([changed, deleted]).toEqual([[], []]);
    expect(
      await testDb
        .select({ requestedBy: sharepointWriteRuns.requestedBy })
        .from(sharepointWriteRuns)
        .where(eq(sharepointWriteRuns.id, writeRunB1)),
    ).toEqual([{ requestedBy: ids.userB1 }]);
  });

  // The policies keep a run in the caller's own organization and matter; its
  // foreign key keeps the document in that matter.
  test.each([
    ["in that organization's matter", "orgB", PG_ERROR.INSUFFICIENT_PRIVILEGE],
    ["in the caller's own matter", "orgA", PG_ERROR.FOREIGN_KEY_VIOLATION],
  ] as const)(
    "a run cannot be written for another organization's document: %s",
    async (_, named, code) => {
      const forged = await refusalOf(
        async () =>
          await scopedQuery(
            [ids.wsA1],
            ids.orgA,
            async (tx) =>
              await tx.insert(sharepointWriteRuns).values({
                organizationId: ids[named],
                workspaceId: named === "orgA" ? ids.wsA1 : ids.wsB1,
                entityId: ids.entityB1,
                entityVersionId: ids.entityVersionB1,
                kind: SHAREPOINT_WRITE_RUN_KIND.update,
                requestedBy: ids.userA1,
              }),
            ids.userA1,
          ),
      );
      expect(isPgError(forged, code)).toBe(true);
    },
  );
});

describe("sharepoint_sync_conflicts RLS", () => {
  const selectConflicts = async (tx: TestDatabaseTransaction) =>
    await tx
      .select({ id: sharepointSyncConflicts.id })
      .from(sharepointSyncConflicts);

  test("a member of the matter reads its document's conflicts and no other organization's", async () => {
    const rows = await scopedQuery(
      [ids.wsA1, ids.wsB1],
      ids.orgA,
      selectConflicts,
      ids.userA1,
    );
    expect(rows).toEqual([{ id: conflictA1 }]);
  });

  test("a member of another matter in the organization sees no conflict", async () => {
    const rows = await scopedQuery(
      [ids.wsA2],
      ids.orgA,
      selectConflicts,
      ids.userA2,
    );
    expect(rows).toEqual([]);
  });

  test("another organization cannot resolve or delete a conflict, even naming its matter", async () => {
    const resolved = await scopedQuery(
      [ids.wsB1],
      ids.orgA,
      async (tx) =>
        await tx
          .update(sharepointSyncConflicts)
          .set({ status: "resolved", resolution: "dismissed" })
          .where(eq(sharepointSyncConflicts.id, conflictB1))
          .returning({ id: sharepointSyncConflicts.id }),
      ids.userA1,
    );
    const deleted = await scopedQuery(
      [ids.wsB1],
      ids.orgA,
      async (tx) =>
        await tx
          .delete(sharepointSyncConflicts)
          .where(eq(sharepointSyncConflicts.id, conflictB1))
          .returning({ id: sharepointSyncConflicts.id }),
      ids.userA1,
    );
    expect([resolved, deleted]).toEqual([[], []]);
    expect(
      await testDb
        .select({ status: sharepointSyncConflicts.status })
        .from(sharepointSyncConflicts)
        .where(eq(sharepointSyncConflicts.id, conflictB1)),
    ).toEqual([{ status: "open" }]);
  });

  test("a conflict cannot be written for another organization's link", async () => {
    const forged = await refusalOf(
      async () =>
        await scopedQuery(
          [ids.wsA1],
          ids.orgA,
          async (tx) =>
            await tx.insert(sharepointSyncConflicts).values({
              organizationId: ids.orgA,
              workspaceId: ids.wsA1,
              linkId: linkB1,
              entityId: ids.entityA1,
              localVersionId: ids.entityVersionA1,
              userId: ids.userA1,
              reason: "remote_locked",
            }),
          ids.userA1,
        ),
    );
    expect(isPgError(forged, PG_ERROR.INSUFFICIENT_PRIVILEGE)).toBe(true);
    expect(
      await testDb
        .select({ id: sharepointSyncConflicts.id })
        .from(sharepointSyncConflicts)
        .where(eq(sharepointSyncConflicts.linkId, linkB1)),
    ).toEqual([{ id: conflictB1 }]);
  });

  test("the table stores no resolved conflict without a resolution, no open one with one, and one open row per link and version", async () => {
    const refusals = await Promise.all([
      refusalOf(
        async () =>
          await testDb
            .update(sharepointSyncConflicts)
            .set({ status: "resolved" })
            .where(eq(sharepointSyncConflicts.id, conflictA1)),
      ),
      refusalOf(
        async () =>
          await testDb
            .update(sharepointSyncConflicts)
            .set({ resolution: "dismissed" })
            .where(eq(sharepointSyncConflicts.id, conflictA1)),
      ),
      refusalOf(
        async () =>
          await testDb
            .update(sharepointSyncConflicts)
            .set({
              reason: "remote_locked",
              remoteVersionId: ids.entityVersionA1,
            })
            .where(eq(sharepointSyncConflicts.id, conflictA1)),
      ),
    ]);
    expect(
      refusals.map((refusal) => isPgError(refusal, PG_ERROR.CHECK_VIOLATION)),
    ).toEqual([true, true, true]);
    const duplicate = await refusalOf(
      async () =>
        await testDb.insert(sharepointSyncConflicts).values({
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          linkId: linkA1,
          entityId: ids.entityA1,
          localVersionId: ids.entityVersionA1,
          userId: ids.userA1,
          reason: "remote_locked",
        }),
    );
    expect(isPgError(duplicate, PG_ERROR.UNIQUE_VIOLATION)).toBe(true);
  });
});
