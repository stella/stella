import { panic } from "better-result";
/**
 * Deciding SharePoint sync conflicts against a real (PGlite) database, object
 * storage and a fake Graph: conflicts come from real refused pushes, and
 * every decision keeps both versions.
 */
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_CONFLICT_DECISION,
  SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT,
  type SharepointSyncConflictDecision,
} from "@stll/api-contract/sharepoint";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { pushEach } from "@stll/collections";
import { createTestState } from "@stll/test-state";

import {
  entities,
  entityVersions,
  fields,
  organizationSettings,
  sharepointConnections,
  sharepointFileLinks,
  sharepointSyncConflicts,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { SHAREPOINT_CONFLICT_PAGE_SIZE } from "@/api/handlers/sharepoint/conflicts/conflict-view";
import listSharepointConflicts from "@/api/handlers/sharepoint/conflicts/list";
import resolveSharepointConflict from "@/api/handlers/sharepoint/conflicts/resolve";
import pushSharepointLink from "@/api/handlers/sharepoint/links/push";
import { HttpStatusResponse } from "@/api/http/status";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { delegatedReadScopes } from "@/api/lib/auth/microsoft365/capabilities";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createFakeGraph,
  type FakeGraph,
} from "@/api/tests/helpers/fake-graph";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withOutboundTestFetch } from "@/api/tests/helpers/outbound-test-fetch";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  connectSharepointMember,
  currentDocumentFile,
  currentVersionIdOf,
  importSharepointDocument,
} from "@/api/tests/helpers/sharepoint-documents";
import {
  finishSharepointWrite,
  holdSharepointWriteHandoff,
  type WriteRunAuditEvent,
} from "@/api/tests/helpers/sharepoint-write-run";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: each test imports a document into a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });
let testDb: TestDatabase;
let ids: TestIds;
let fixture: { testDb: TestDatabase; ids: TestIds };
const s3 = startFakeS3();

const DRIVE_ID = "b!engagementLetters";
const ITEM_ID = "01LETTER";
const TAGS = {
  original: { eTag: '"{7A3C},1"', cTag: '"c:{7A3C},1"' },
  edited: { eTag: '"{7A3C},2"', cTag: '"c:{7A3C},2"' },
} as const;
const WRITE_SCOPE = "https://graph.microsoft.com/Files.ReadWrite.All";

let graph: FakeGraph;
let events: WriteRunAuditEvent[];
const documents: SafeId<"entity">[] = [];

const recordAuditEvent: AuditRecorder = async (_tx, event) => {
  events.push(...(Array.isArray(event) ? event : [event]));
  await Promise.resolve();
};

const heldHandoff = holdSharepointWriteHandoff();

/** Ends a started write as member A1's worker does. */
const finish = async (started: Parameters<typeof finishSharepointWrite>[0]) =>
  await finishSharepointWrite(started, {
    owner: {
      testDb,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
    },
    onAudit: (recorded) => {
      pushEach(events, recorded);
    },
  });

const operations = () =>
  events.map(({ metadata }) => metadata?.operation).filter(Boolean);

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

/** Who calls: member A1 in matter A1 unless told otherwise. */
type Caller = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
  role: "owner" | "external";
};

const memberA1 = (): Caller => ({
  organizationId: ids.orgA,
  userId: ids.userA1,
  workspaceId: ids.wsA1,
  role: "owner",
});

const handlerContext = (caller: Caller) => ({
  workspaceId: caller.workspaceId,
  session: { activeOrganizationId: caller.organizationId },
  user: { id: caller.userId },
  memberRole: sessionMemberRole(caller.role),
  safeDb: executeRowsSafeDb(
    createSafeDb(
      testDb,
      [caller.workspaceId],
      caller.organizationId,
      caller.userId,
    ),
  ),
  scopedDb: executeRowsScopedDb(
    createScopedDb(
      testDb,
      [caller.workspaceId],
      caller.organizationId,
      caller.userId,
    ),
  ),
  audit: recordAuditEvent,
  getWorkspaceAccess: async (workspaceId: SafeId<"workspace">) =>
    await Promise.resolve(
      workspaceId === caller.workspaceId
        ? { id: workspaceId, status: WORKSPACE_STATUS.active }
        : null,
    ),
});

/** A synced document whose current version SharePoint never took. */
const seedUnpushedDocument = async (): Promise<SafeId<"entity">> => {
  graph.put(DRIVE_ID, ITEM_ID, TAGS.original);
  const imported = (
    await importSharepointDocument(fixture, {
      graph,
      driveId: DRIVE_ID,
      itemId: ITEM_ID,
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
    })
  ).unwrap();
  if (imported.status !== "created") {
    return panic(`Seeding imported nothing: ${JSON.stringify(imported)}`);
  }
  documents.push(imported.entityId);
  await testDb
    .update(sharepointFileLinks)
    .set({ syncedVersionId: null })
    .where(eq(sharepointFileLinks.entityId, imported.entityId));
  await testDb
    .update(organizationSettings)
    .set({ sharepointFileWriteEnabled: true })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  await testDb
    .update(sharepointConnections)
    .set({ scope: `${delegatedReadScopes(["files.read"])} ${WRITE_SCOPE}` })
    .where(
      and(
        eq(sharepointConnections.organizationId, ids.orgA),
        eq(sharepointConnections.userId, ids.userA1),
      ),
    );
  return imported.entityId;
};

const push = async (entityId: SafeId<"entity">) =>
  await withOutboundTestFetch(
    graph.fetch,
    async () =>
      await finish(
        await pushSharepointLink.handler(
          createTestHandlerContext<
            Parameters<typeof pushSharepointLink.handler>[0]
          >({
            ...handlerContext(memberA1()),
            params: { workspaceId: ids.wsA1, entityId },
            body: { versionId: await currentVersionIdOf(fixture, entityId) },
          }),
        ),
      ),
  );

const list = async (
  entityId: SafeId<"entity">,
  caller = memberA1(),
  cursor?: string,
) =>
  await listSharepointConflicts.handler(
    createTestHandlerContext<
      Parameters<typeof listSharepointConflicts.handler>[0]
    >({
      ...handlerContext(caller),
      params: { workspaceId: caller.workspaceId, entityId },
      query: cursor === undefined ? {} : { cursor },
    }),
  );

const resolve = async (
  {
    entityId,
    conflictId,
  }: {
    entityId: SafeId<"entity">;
    conflictId: SafeId<"sharepointSyncConflict">;
  },
  resolution: SharepointSyncConflictDecision,
  caller = memberA1(),
) =>
  await resolveSharepointConflict.handler(
    createTestHandlerContext<
      Parameters<typeof resolveSharepointConflict.handler>[0]
    >({
      ...handlerContext(caller),
      params: { workspaceId: caller.workspaceId, entityId, conflictId },
      body: { resolution },
    }),
  );

const refusalOf = (answer: unknown) => {
  if (!(answer instanceof HttpStatusResponse)) {
    return panic("The call should have been refused", { answer });
  }
  return { status: answer.code, body: answer.response };
};

const answered = <T>(answer: T | HttpStatusResponse) => {
  if (answer instanceof HttpStatusResponse) {
    return panic("The call should have been answered", { answer });
  }
  return answer;
};

/** The one open conflict a refused push of the document recorded. */
const onlyConflict = async (entityId: SafeId<"entity">) => {
  const { conflicts } = answered(await list(entityId));
  expect(conflicts).toHaveLength(1);
  const conflict = conflicts.at(0) ?? panic("The document has no conflict");
  return { ...conflict, entityId, conflictId: conflict.id };
};

const fileHashOf = async (versionId: SafeId<"entityVersion">) => {
  const content = (
    await testDb
      .select({ content: fields.content })
      .from(fields)
      .where(
        and(
          eq(fields.entityVersionId, versionId),
          sql`${fields.content}->>'type' = 'file'`,
        ),
      )
  ).at(0)?.content;
  return content?.type === "file"
    ? content.sha256Hex
    : panic(`Version ${versionId} has no file`);
};

const storedConflicts = async (entityId: SafeId<"entity">) =>
  await testDb
    .select({
      status: sharepointSyncConflicts.status,
      resolution: sharepointSyncConflicts.resolution,
    })
    .from(sharepointSyncConflicts)
    .where(eq(sharepointSyncConflicts.entityId, entityId));

/** A push refused because the file changed in SharePoint meanwhile. */
const refusedAsChanged = async () => {
  const entityId = await seedUnpushedDocument();
  graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
  expect(refusalOf(await push(entityId)).body).toMatchObject({
    code: SHAREPOINT_REFUSAL_CODE.remoteChanged,
  });
  return await onlyConflict(entityId);
};

beforeEach(async () => {
  testState.setConfig("FEATURE_SHAREPOINT", true);
  testState.setConfig("FEATURE_SHAREPOINT_SYNC", true);
  await testDb
    .delete(sharepointFileLinks)
    .where(eq(sharepointFileLinks.organizationId, ids.orgA));
  await testDb
    .delete(sharepointConnections)
    .where(eq(sharepointConnections.organizationId, ids.orgA));
  await testDb
    .delete(entities)
    .where(inArray(entities.id, documents.splice(0)));
  await testDb
    .update(organizationSettings)
    .set({
      sharepointConnectionEnabled: true,
      sharepointFileWriteEnabled: false,
    })
    .where(inArray(organizationSettings.organizationId, [ids.orgA, ids.orgB]));
  await connectSharepointMember(fixture, ids.userA1);
  graph = createFakeGraph();
  events = [];
});

afterAll(async () => {
  heldHandoff.mockRestore();
  await testDb
    .delete(sharepointFileLinks)
    .where(eq(sharepointFileLinks.organizationId, ids.orgA));
  await testDb
    .delete(sharepointConnections)
    .where(eq(sharepointConnections.organizationId, ids.orgA));
  await testDb.delete(entities).where(inArray(entities.id, documents));
  await testDb
    .update(organizationSettings)
    .set({
      sharepointConnectionEnabled: false,
      sharepointFileWriteEnabled: false,
    })
    .where(inArray(organizationSettings.organizationId, [ids.orgA, ids.orgB]));
  s3.stop();
  await releaseRlsFixture();
});

describe("listing a document's sync conflicts", () => {
  test("a page holds the newest conflicts and its cursor leads to the older ones", async () => {
    const newest = await refusedAsChanged();
    const stored =
      (
        await testDb
          .select()
          .from(sharepointSyncConflicts)
          .where(eq(sharepointSyncConflicts.id, newest.conflictId))
      ).at(0) ?? panic("The refused push stored no conflict");
    // One instant for all, so only the id orders them across the page boundary.
    const olderAt = new Date(stored.createdAt.getTime() - 60_000);
    const refusedVersions = Array.from(
      { length: SHAREPOINT_CONFLICT_PAGE_SIZE },
      (_, index) => ({
        id: createSafeId<"entityVersion">(),
        workspaceId: stored.workspaceId,
        entityId: stored.entityId,
        versionNumber: 100 + index,
      }),
    );
    await testDb.insert(entityVersions).values(refusedVersions);
    const older = refusedVersions.map(({ id: localVersionId }) => ({
      id: createSafeId<"sharepointSyncConflict">(),
      organizationId: stored.organizationId,
      workspaceId: stored.workspaceId,
      linkId: stored.linkId,
      entityId: stored.entityId,
      localVersionId,
      userId: stored.userId,
      reason: stored.reason,
      createdAt: olderAt,
    }));
    await testDb.insert(sharepointSyncConflicts).values(older);

    const firstPage = answered(await list(newest.entityId));
    const nextCursor =
      firstPage.nextCursor ?? panic("A full page names where the next starts");
    const secondPage = answered(
      await list(newest.entityId, memberA1(), nextCursor),
    );

    expect(firstPage.conflicts).toHaveLength(SHAREPOINT_CONFLICT_PAGE_SIZE);
    expect(secondPage.nextCursor).toBeNull();
    expect(
      [...firstPage.conflicts, ...secondPage.conflicts].map(({ id }) => id),
    ).toEqual([
      newest.conflictId,
      ...older
        .map(({ id }) => id)
        .toSorted()
        .toReversed(),
    ]);
  });

  test("a cursor the list did not issue is refused", async () => {
    const conflict = await refusedAsChanged();

    expect(
      refusalOf(await list(conflict.entityId, memberA1(), "bm90LWEtY3Vyc29y")),
    ).toMatchObject({ status: 400, body: { code: "invalid_cursor" } });
  });
});

describe("deciding a SharePoint sync conflict", () => {
  test("keeping both makes the refused version a new, unlinked document with the same bytes", async () => {
    const conflict = await refusedAsChanged();
    const { versionId: currentVersionId } = await currentDocumentFile(
      fixture,
      conflict.entityId,
    );
    expect(conflict).toMatchObject({
      reason: "remote_changed",
      remoteVersionId: currentVersionId,
      filePropertyId: expect.any(String),
      userId: ids.userA1,
    });
    expect(conflict.decisions).toContain(
      SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth,
    );

    const answer = answered(
      await resolve(conflict, SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth),
    );

    expect(answer).toMatchObject({
      result: SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.resolved,
      conflict: { status: "resolved", resolution: "kept_both", decisions: [] },
    });
    const kept = answer.keptDocument ?? panic("Keeping both kept nothing");
    documents.push(kept.entityId);
    const { versionId: keptVersionId } = await currentDocumentFile(
      fixture,
      kept.entityId,
    );
    expect(await fileHashOf(keptVersionId)).toBe(
      await fileHashOf(conflict.localVersionId),
    );
    expect(
      await testDb
        .select({ id: sharepointFileLinks.id })
        .from(sharepointFileLinks)
        .where(eq(sharepointFileLinks.entityId, kept.entityId)),
    ).toEqual([]);
    // The linked document keeps SharePoint's version as its current one.
    expect(
      (await currentDocumentFile(fixture, conflict.entityId)).versionId,
    ).toBe(currentVersionId);
    expect(answered(await list(conflict.entityId)).conflicts).toEqual([]);
    expect(
      events.find(
        ({ metadata }) =>
          metadata?.operation === "sharepoint_sync_conflict_resolved",
      )?.metadata,
    ).toMatchObject({ resolution: "kept_both", keptEntityId: kept.entityId });
  });

  test("deciding a closed conflict again changes nothing", async () => {
    const conflict = await refusedAsChanged();

    expect(
      answered(
        await resolve(conflict, SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed),
      ),
    ).toMatchObject({
      result: SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.resolved,
    });
    events = [];
    const again = answered(
      await resolve(conflict, SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth),
    );

    expect(again).toMatchObject({
      result: SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.alreadyResolved,
      keptDocument: null,
      conflict: { resolution: "dismissed" },
    });
    expect(await storedConflicts(conflict.entityId)).toEqual([
      { status: "resolved", resolution: "dismissed" },
    ]);
    expect(operations()).toEqual([]);
  });

  test("while the file is locked a conflict is kept or closed, and only comparing waits for SharePoint's version", async () => {
    const entityId = await seedUnpushedDocument();
    graph.refuseItem(DRIVE_ID, ITEM_ID, { status: 423 });
    refusalOf(await push(entityId));
    const conflict = await onlyConflict(entityId);
    expect(conflict).toMatchObject({
      reason: "remote_locked",
      remoteVersionId: null,
    });
    expect(conflict.decisions.toSorted()).toEqual(
      [
        SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth,
        SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed,
      ].toSorted(),
    );

    const refusal = refusalOf(
      await resolve(conflict, SHAREPOINT_SYNC_CONFLICT_DECISION.compared),
    );

    expect(refusal.status).toBe(409);
    expect(refusal.body).toMatchObject({
      code: SHAREPOINT_REFUSAL_CODE.conflictAwaitingPull,
    });
    expect(await storedConflicts(entityId)).toEqual([
      { status: "open", resolution: null },
    ]);
    expect(
      answered(
        await resolve(conflict, SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed),
      ),
    ).toMatchObject({
      result: SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.resolved,
      conflict: { status: "resolved", resolution: "dismissed" },
    });
  });

  test("a matter archived after the decision was checked refuses it and keeps the conflict open", async () => {
    const conflict = await refusedAsChanged();
    // The caller still reads the matter as active; its row says archived.
    await testDb
      .update(workspaces)
      .set({ status: WORKSPACE_STATUS.archived })
      .where(eq(workspaces.id, ids.wsA1));
    try {
      const refusal = refusalOf(
        await resolve(conflict, SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed),
      );

      expect(refusal.status).toBe(409);
    } finally {
      await testDb
        .update(workspaces)
        .set({ status: WORKSPACE_STATUS.active })
        .where(eq(workspaces.id, ids.wsA1));
    }
    expect(await storedConflicts(conflict.entityId)).toEqual([
      { status: "open", resolution: null },
    ]);
  });

  test("keeping both answers with the decision even when the link goes as it commits", async () => {
    const conflict = await refusedAsChanged();
    // Removing the link removes its conflicts with it.
    await testDb.execute(
      sql`CREATE FUNCTION test_unlink_on_resolve() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN DELETE FROM sharepoint_file_links WHERE id = NEW.link_id; RETURN NULL; END $$`,
    );
    await testDb.execute(
      sql`CREATE CONSTRAINT TRIGGER test_unlink_on_resolve AFTER UPDATE ON sharepoint_sync_conflicts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.status = 'resolved') EXECUTE FUNCTION test_unlink_on_resolve()`,
    );
    try {
      const answer = answered(
        await resolve(conflict, SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth),
      );

      expect(answer).toMatchObject({
        result: SHAREPOINT_SYNC_CONFLICT_RESOLVE_RESULT.resolved,
        conflict: { status: "resolved", resolution: "kept_both" },
      });
      const kept = answer.keptDocument ?? panic("Keeping both kept nothing");
      documents.push(kept.entityId);
      expect(await storedConflicts(conflict.entityId)).toEqual([]);
    } finally {
      await testDb.execute(
        sql`DROP TRIGGER IF EXISTS test_unlink_on_resolve ON sharepoint_sync_conflicts`,
      );
      await testDb.execute(
        sql`DROP FUNCTION IF EXISTS test_unlink_on_resolve()`,
      );
    }
  });

  test("only two Word documents are compared", async () => {
    const conflict = await refusedAsChanged();
    expect(conflict.decisions).not.toContain(
      SHAREPOINT_SYNC_CONFLICT_DECISION.compared,
    );

    const refusal = refusalOf(
      await resolve(conflict, SHAREPOINT_SYNC_CONFLICT_DECISION.compared),
    );

    expect(refusal.status).toBe(422);
    expect(refusal.body).toMatchObject({
      code: SHAREPOINT_REFUSAL_CODE.conflictNotComparable,
    });
  });
});

describe("who may see and decide a conflict", () => {
  test("a member without document rights is refused", async () => {
    const conflict = await refusedAsChanged();

    const refusal = refusalOf(
      await resolve(conflict, SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed, {
        ...memberA1(),
        role: "external",
      }),
    );

    expect(refusal.status).toBe(403);
    expect(await storedConflicts(conflict.entityId)).toEqual([
      { status: "open", resolution: null },
    ]);
  });

  test("another matter of the organization neither sees nor decides it", async () => {
    const conflict = await refusedAsChanged();
    const inOtherMatter = { ...memberA1(), workspaceId: ids.wsA2 };

    expect(refusalOf(await list(conflict.entityId, inOtherMatter)).status).toBe(
      404,
    );
    expect(
      refusalOf(
        await resolve(
          conflict,
          SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed,
          inOtherMatter,
        ),
      ).status,
    ).toBe(404);
    expect(await storedConflicts(conflict.entityId)).toEqual([
      { status: "open", resolution: null },
    ]);
  });

  test("another organization neither sees nor decides it", async () => {
    const conflict = await refusedAsChanged();
    const otherOrganization: Caller = {
      organizationId: ids.orgB,
      userId: ids.userB1,
      workspaceId: ids.wsB1,
      role: "owner",
    };

    expect(
      refusalOf(await list(conflict.entityId, otherOrganization)).status,
    ).toBe(404);
    expect(
      refusalOf(
        await resolve(
          conflict,
          SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth,
          otherOrganization,
        ),
      ).status,
    ).toBe(404);
    expect(await storedConflicts(conflict.entityId)).toEqual([
      { status: "open", resolution: null },
    ]);
  });
});
