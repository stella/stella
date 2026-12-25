import { panic } from "better-result";
/**
 * The link API against a real (PGlite) database, object storage and a fake
 * Graph: reading a document's link, choosing who keeps it up to date,
 * unlinking it, and pulling SharePoint's file on request.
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
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_LINK_KEEPER,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_AVAILABILITY,
} from "@stll/api-contract/sharepoint";
import { createTestState } from "@stll/test-state";

import {
  auditLogs,
  entities,
  organizationSettings,
  sharepointConnections,
  sharepointFileLinks,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { keepLinkUpToDate } from "@/api/handlers/sharepoint/file-links";
import importSharepointFiles from "@/api/handlers/sharepoint/imports/create";
import deleteSharepointLink from "@/api/handlers/sharepoint/links/delete";
import getSharepointLink from "@/api/handlers/sharepoint/links/get";
import syncSharepointLink from "@/api/handlers/sharepoint/links/sync";
import updateSharepointLink from "@/api/handlers/sharepoint/links/update";
import sharepointConnectionStatus from "@/api/handlers/sharepoint/status";
import { HttpStatusResponse } from "@/api/http/status";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import {
  authorizedMemberRole,
  sessionMemberRole,
} from "@/api/lib/permission-authorization";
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
  documentVersionCount,
  importSharepointDocument,
  openCollabRoom,
  openDesktopEditSession,
  writeLocalVersion,
} from "@/api/tests/helpers/sharepoint-documents";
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
let connectionEnabledBefore: boolean;
const s3 = startFakeS3();

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  const settings = await testDb
    .select({
      sharepointConnectionEnabled:
        organizationSettings.sharepointConnectionEnabled,
    })
    .from(organizationSettings)
    .where(eq(organizationSettings.organizationId, ids.orgA))
    .limit(1);
  connectionEnabledBefore =
    settings.at(0)?.sharepointConnectionEnabled ?? false;
});

const DRIVE_ID = "b!engagementLetters";
const ITEM_ID = "01LETTER";
const TAGS = {
  original: { eTag: '"{7A3C},1"', cTag: '"c:{7A3C},1"' },
  edited: { eTag: '"{7A3C},2"', cTag: '"c:{7A3C},2"' },
  // A rename or a move: a new ETag over the same content.
  renamed: { eTag: '"{7A3C},3"', cTag: '"c:{7A3C},1"' },
} as const;

let graph: FakeGraph;
let events: AuditEvent[];
const documents: SafeId<"entity">[] = [];

const recordAuditEvent: AuditRecorder = async (_tx, event) => {
  events.push(...(Array.isArray(event) ? event : [event]));
  await Promise.resolve();
};

/** The document imported from the item, as a snapshot. */
const seedDocument = async (): Promise<SafeId<"entity">> => {
  graph.put(DRIVE_ID, ITEM_ID, TAGS.original);
  const imported = (
    await importSharepointDocument(fixture, {
      graph,
      driveId: DRIVE_ID,
      itemId: ITEM_ID,
    })
  ).unwrap();
  if (imported.status !== "created") {
    return panic(`Seeding imported nothing: ${JSON.stringify(imported)}`);
  }
  documents.push(imported.entityId);
  graph.requests.length = 0;
  return imported.entityId;
};

/** A handler call by `userId` on matter A1, about `entityId`. */
const callAs = (
  userId: SafeId<"user">,
  entityId: SafeId<"entity">,
  body?: unknown,
) => ({
  workspaceId: ids.wsA1,
  session: { activeOrganizationId: ids.orgA },
  user: { id: userId },
  safeDb: executeRowsSafeDb(createSafeDb(testDb, [ids.wsA1], ids.orgA, userId)),
  scopedDb: executeRowsScopedDb(
    createScopedDb(testDb, [ids.wsA1], ids.orgA, userId),
  ),
  audit: recordAuditEvent,
  getWorkspaceAccess: async (workspaceId: SafeId<"workspace">) =>
    await Promise.resolve(
      workspaceId === ids.wsA1
        ? { id: workspaceId, status: "active" as const }
        : null,
    ),
  params: { workspaceId: ids.wsA1, entityId },
  ...(body === undefined ? {} : { body }),
});

/** A call by member A1 through matter A2, about `entityId`. */
const callFromMatterA2 = (entityId: SafeId<"entity">, body?: unknown) => ({
  ...callAs(ids.userA1, entityId, body),
  workspaceId: ids.wsA2,
  safeDb: executeRowsSafeDb(
    createSafeDb(testDb, [ids.wsA2], ids.orgA, ids.userA1),
  ),
  scopedDb: executeRowsScopedDb(
    createScopedDb(testDb, [ids.wsA2], ids.orgA, ids.userA1),
  ),
  getWorkspaceAccess: async (workspaceId: SafeId<"workspace">) =>
    await Promise.resolve(
      workspaceId === ids.wsA2
        ? { id: workspaceId, status: "active" as const }
        : null,
    ),
  params: { workspaceId: ids.wsA2, entityId },
});

/** Each change a caller can make to a link, answered for `call`. */
const changeEveryWay = async (
  call: (body?: unknown) => Parameters<typeof createTestHandlerContext>[0],
) => [
  await updateSharepointLink.handler(
    createTestHandlerContext<
      Parameters<typeof updateSharepointLink.handler>[0]
    >(call({ mode: SHAREPOINT_FILE_LINK_MODE.synced })),
  ),
  await withOutboundTestFetch(
    graph.fetch,
    async () =>
      await syncSharepointLink.handler(
        createTestHandlerContext<
          Parameters<typeof syncSharepointLink.handler>[0]
        >(call()),
      ),
  ),
  await deleteSharepointLink.handler(
    createTestHandlerContext<
      Parameters<typeof deleteSharepointLink.handler>[0]
    >(call()),
  ),
];

const getLink = async (entityId: SafeId<"entity">) =>
  await getSharepointLink.handler(
    createTestHandlerContext<Parameters<typeof getSharepointLink.handler>[0]>(
      callAs(ids.userA1, entityId),
    ),
  );

const updateLink = async (
  userId: SafeId<"user">,
  entityId: SafeId<"entity">,
  body: unknown,
) =>
  await updateSharepointLink.handler(
    createTestHandlerContext<
      Parameters<typeof updateSharepointLink.handler>[0]
    >(callAs(userId, entityId, body)),
  );

const syncLink = async (
  entityId: SafeId<"entity">,
  fetch: typeof globalThis.fetch = graph.fetch,
) =>
  await withOutboundTestFetch(
    fetch,
    async () =>
      await syncSharepointLink.handler(
        createTestHandlerContext<
          Parameters<typeof syncSharepointLink.handler>[0]
        >(callAs(ids.userA1, entityId)),
      ),
  );

const refusalOf = (answer: unknown) => {
  if (!(answer instanceof HttpStatusResponse)) {
    return panic("The call should have been refused", { answer });
  }
  return { status: answer.code, body: answer.response };
};

const storedLink = async (entityId: SafeId<"entity">) =>
  (
    await testDb
      .select({
        mode: sharepointFileLinks.mode,
        syncUserId: sharepointFileLinks.syncUserId,
        nextCheckAt: sharepointFileLinks.nextCheckAt,
        status: sharepointFileLinks.status,
        seenEtag: sharepointFileLinks.seenEtag,
        generation: sharepointFileLinks.generation,
        checkFailures: sharepointFileLinks.checkFailures,
      })
      .from(sharepointFileLinks)
      .where(eq(sharepointFileLinks.entityId, entityId))
  ).at(0);

/** The link kept by member A2, who does not reach matter A1 (any longer). */
const keptByDepartedMember = async (entityId: SafeId<"entity">) =>
  await testDb
    .update(sharepointFileLinks)
    .set({
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
      syncUserId: ids.userA2,
      nextCheckAt: sql`now()`,
    })
    .where(eq(sharepointFileLinks.entityId, entityId));

/** Who each recorded mode change made keep the document up to date. */
const storedModeChanges = async (entityId: SafeId<"entity">) =>
  (
    await testDb
      .select({ metadata: auditLogs.metadata })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.resourceId, entityId),
          sql`${auditLogs.metadata}->>'operation' = 'sharepoint_link_mode_changed'`,
        ),
      )
  ).map(({ metadata }) => [metadata?.["mode"], metadata?.["syncUserId"]]);

const operations = () =>
  events.map(({ metadata }) => metadata?.["operation"]).filter(Boolean);

beforeEach(async () => {
  testState.setConfig("FEATURE_SHAREPOINT", true);
  testState.setConfig("FEATURE_SHAREPOINT_SYNC", true);
  await testDb
    .delete(sharepointFileLinks)
    .where(eq(sharepointFileLinks.organizationId, ids.orgA));
  await testDb
    .delete(sharepointConnections)
    .where(eq(sharepointConnections.organizationId, ids.orgA));
  // An import finds a document already holding the same bytes: each test
  // imports its own.
  await testDb
    .delete(entities)
    .where(inArray(entities.id, documents.splice(0)));
  await testDb
    .update(organizationSettings)
    .set({ sharepointConnectionEnabled: true })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  await connectSharepointMember(fixture, ids.userA1);
  graph = createFakeGraph();
  events = [];
});

afterAll(async () => {
  await testDb
    .delete(sharepointFileLinks)
    .where(eq(sharepointFileLinks.organizationId, ids.orgA));
  await testDb
    .delete(sharepointConnections)
    .where(eq(sharepointConnections.organizationId, ids.orgA));
  await testDb.delete(entities).where(inArray(entities.id, documents));
  await testDb
    .update(organizationSettings)
    .set({ sharepointConnectionEnabled: connectionEnabledBefore })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  s3.stop();
  await releaseRlsFixture();
});

describe("reading a document's link", () => {
  test("answers where the document came from and that nothing checks it", async () => {
    const entityId = await seedDocument();
    const { versionId } = await currentDocumentFile(fixture, entityId);

    expect(await getLink(entityId)).toEqual({
      link: {
        entityId,
        driveId: DRIVE_ID,
        itemId: ITEM_ID,
        webUrl: `https://contoso.sharepoint.com/${ITEM_ID}.txt`,
        mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
        syncUserId: null,
        status: SHAREPOINT_FILE_LINK_STATUS.inSync,
        seenAt: null,
        observedAt: null,
        failureCode: null,
        lastCheck: "read",
        syncedVersionId: versionId,
      },
    });
  });

  test("names the version SharePoint holds: a version saved here moves past it, and a pull brings them together", async () => {
    const entityId = await seedDocument();
    await updateLink(ids.userA1, entityId, {
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
    });
    const { versionId: imported } = await currentDocumentFile(
      fixture,
      entityId,
    );
    await writeLocalVersion(fixture, entityId);
    const { versionId: savedHere } = await currentDocumentFile(
      fixture,
      entityId,
    );

    expect(savedHere).not.toBe(imported);
    expect(await getLink(entityId)).toMatchObject({
      link: {
        status: SHAREPOINT_FILE_LINK_STATUS.inSync,
        syncedVersionId: imported,
      },
    });

    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
    expect(await syncLink(entityId)).toMatchObject({ result: "pulled" });
    const { versionId: pulled } = await currentDocumentFile(fixture, entityId);
    expect(await getLink(entityId)).toMatchObject({
      link: { syncedVersionId: pulled },
    });
  });

  test("a document without a link has an explicit empty link", async () => {
    const entityId = await seedDocument();
    await testDb
      .delete(sharepointFileLinks)
      .where(eq(sharepointFileLinks.entityId, entityId));

    expect(await getLink(entityId)).toEqual({ link: null });
  });
});

describe("keeping a document up to date", () => {
  test("synced makes the caller keep it and schedules a check at once; repeating it changes nothing", async () => {
    const entityId = await seedDocument();

    expect(
      await updateLink(ids.userA1, entityId, {
        mode: SHAREPOINT_FILE_LINK_MODE.synced,
      }),
    ).toMatchObject({
      link: { mode: SHAREPOINT_FILE_LINK_MODE.synced, syncUserId: ids.userA1 },
    });
    const afterPatchRows = await testDb
      .select({ now: sql<string>`now()` })
      .from(sharepointFileLinks)
      .limit(1);
    const afterPatch = afterPatchRows.at(0)?.now;
    const synced = await storedLink(entityId);
    expect(synced?.nextCheckAt).toBeInstanceOf(Date);
    expect(afterPatch).toBeDefined();
    expect(synced?.nextCheckAt?.getTime()).toBeLessThanOrEqual(
      new Date(afterPatch ?? 0).getTime(),
    );
    expect(operations()).toEqual(["sharepoint_link_mode_changed"]);

    expect(
      await updateLink(ids.userA1, entityId, {
        mode: SHAREPOINT_FILE_LINK_MODE.synced,
      }),
    ).toMatchObject({
      link: { mode: SHAREPOINT_FILE_LINK_MODE.synced, syncUserId: ids.userA1 },
    });
    expect(await storedLink(entityId)).toEqual(synced);
    expect(operations()).toHaveLength(1);
  });

  test("another member keeps the current keeper unless they take it over", async () => {
    const entityId = await seedDocument();
    await updateLink(ids.userA1, entityId, {
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
    });
    await connectSharepointMember(fixture, ids.userAdmin);

    await updateLink(ids.userAdmin, entityId, {
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
    });
    expect((await storedLink(entityId))?.syncUserId).toBe(ids.userA1);

    expect(
      await updateLink(ids.userAdmin, entityId, {
        mode: SHAREPOINT_FILE_LINK_MODE.synced,
        keptBy: SHAREPOINT_LINK_KEEPER.caller,
      }),
    ).toMatchObject({ link: { syncUserId: ids.userAdmin } });
    expect(operations()).toEqual([
      "sharepoint_link_mode_changed",
      "sharepoint_link_mode_changed",
    ]);
  });

  test("taking it over needs the caller's own connection, and a usable one", async () => {
    const entityId = await seedDocument();
    await updateLink(ids.userA1, entityId, {
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
    });
    const before = await storedLink(entityId);
    const takeOver = async () =>
      refusalOf(
        await updateLink(ids.userAdmin, entityId, {
          mode: SHAREPOINT_FILE_LINK_MODE.synced,
          keptBy: SHAREPOINT_LINK_KEEPER.caller,
        }),
      );

    expect(await takeOver()).toMatchObject({
      status: 404,
      body: { code: SHAREPOINT_REFUSAL_CODE.notConnected },
    });

    await connectSharepointMember(fixture, ids.userAdmin);
    await testDb
      .update(sharepointConnections)
      .set({ status: "reconnect_required" })
      .where(eq(sharepointConnections.userId, ids.userAdmin));
    expect(await takeOver()).toMatchObject({
      status: 409,
      body: { code: SHAREPOINT_REFUSAL_CODE.reconnectRequired },
    });
    expect(await storedLink(entityId)).toEqual(before);
  });

  test("a former keeper's misses count as one for the new keeper", async () => {
    const entityId = await seedDocument();
    await updateLink(ids.userA1, entityId, {
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
    });
    await testDb
      .update(sharepointFileLinks)
      .set({ checkFailures: 5 })
      .where(eq(sharepointFileLinks.entityId, entityId));
    await connectSharepointMember(fixture, ids.userAdmin);

    await updateLink(ids.userAdmin, entityId, {
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
      keptBy: SHAREPOINT_LINK_KEEPER.caller,
    });

    expect(await storedLink(entityId)).toMatchObject({
      syncUserId: ids.userAdmin,
      checkFailures: 1,
    });
  });

  test("a keeper who left the matter is replaced by the next member asking", async () => {
    const entityId = await seedDocument();
    await keptByDepartedMember(entityId);

    expect(
      await updateLink(ids.userA1, entityId, {
        mode: SHAREPOINT_FILE_LINK_MODE.synced,
      }),
    ).toMatchObject({ link: { syncUserId: ids.userA1 } });
    expect(operations()).toEqual(["sharepoint_link_mode_changed"]);
  });

  test("snapshot stops the checks and clears what they found", async () => {
    const entityId = await seedDocument();
    await updateLink(ids.userA1, entityId, {
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
    });
    await testDb
      .update(sharepointFileLinks)
      .set({
        status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
        seenEtag: TAGS.edited.eTag,
        seenAt: sql`now()`,
      })
      .where(eq(sharepointFileLinks.entityId, entityId));

    await updateLink(ids.userA1, entityId, {
      mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
    });

    expect(await storedLink(entityId)).toMatchObject({
      mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
      syncUserId: null,
      nextCheckAt: null,
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      seenEtag: null,
    });
    expect(operations()).toEqual([
      "sharepoint_link_mode_changed",
      "sharepoint_link_status_changed",
      "sharepoint_link_mode_changed",
    ]);
  });

  test("synced is refused while keeping files up to date is off", async () => {
    testState.setConfig("FEATURE_SHAREPOINT_SYNC", false);
    const entityId = await seedDocument();

    expect(
      refusalOf(
        await updateLink(ids.userA1, entityId, {
          mode: SHAREPOINT_FILE_LINK_MODE.synced,
        }),
      ),
    ).toMatchObject({
      status: 422,
      body: {
        code: SHAREPOINT_REFUSAL_CODE.syncUnavailable,
        hint: expect.stringContaining("FEATURE_SHAREPOINT_SYNC"),
      },
    });
    expect((await storedLink(entityId))?.mode).toBe(
      SHAREPOINT_FILE_LINK_MODE.snapshot,
    );
  });
});

describe("who reaches a document's link", () => {
  test("a member who may only read documents changes nothing", async () => {
    const entityId = await seedDocument();
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
    const before = await storedLink(entityId);

    const answers = await changeEveryWay((body) => ({
      ...callAs(ids.userA1, entityId, body),
      memberRole: sessionMemberRole("intern"),
    }));

    expect(answers.map(refusalOf)).toMatchObject([
      { status: 403 },
      { status: 403 },
      { status: 403 },
    ]);
    expect(await storedLink(entityId)).toEqual(before);
    expect(graph.requests).toEqual([]);
    expect(await documentVersionCount(fixture, entityId)).toBe(1);
  });

  test("a document of another matter is out of reach, even for a member of both", async () => {
    const entityId = await seedDocument();
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
    const before = await storedLink(entityId);

    const answers = await changeEveryWay((body) =>
      callFromMatterA2(entityId, body),
    );
    const read = await getSharepointLink.handler(
      createTestHandlerContext<Parameters<typeof getSharepointLink.handler>[0]>(
        callFromMatterA2(entityId),
      ),
    );

    expect([...answers, read].map(refusalOf)).toMatchObject([
      { status: 404 },
      { status: 404 },
      { status: 404 },
      { status: 404 },
    ]);
    expect(await storedLink(entityId)).toEqual(before);
    expect(graph.requests).toEqual([]);
    expect(operations()).toEqual([]);
  });

  test("a keeper change written after the link changed writes nothing", async () => {
    const entityId = await seedDocument();
    const read =
      (
        await testDb
          .select({
            id: sharepointFileLinks.id,
            entityId: sharepointFileLinks.entityId,
            generation: sharepointFileLinks.generation,
          })
          .from(sharepointFileLinks)
          .where(eq(sharepointFileLinks.entityId, entityId))
      ).at(0) ?? panic("The seeded document has no link");
    await testDb
      .update(sharepointFileLinks)
      .set({ generation: sql`${sharepointFileLinks.generation} + 1` })
      .where(eq(sharepointFileLinks.id, read.id));
    const before = await storedLink(entityId);

    const wrote = await executeRowsSafeDb(
      createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
    )(
      async (tx) =>
        await keepLinkUpToDate(tx, {
          link: read,
          workspaceId: ids.wsA1,
          keeper: ids.userA1,
          recordAuditEvent,
        }),
    );

    expect(wrote.unwrap()).toBe(false);
    expect(await storedLink(entityId)).toEqual(before);
    expect(operations()).toEqual([]);
  });
});

describe("the member's SharePoint connection", () => {
  const readSync = async () => {
    const answer = await sharepointConnectionStatus.handler(
      createTestHandlerContext<
        Parameters<typeof sharepointConnectionStatus.handler>[0]
      >({
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1 },
        safeDb: executeRowsSafeDb(
          createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
        ),
        scopedDb: executeRowsScopedDb(
          createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
        ),
        audit: recordAuditEvent,
      }),
    );
    return answer instanceof HttpStatusResponse
      ? panic("The connection status should be readable", { answer })
      : answer.sync;
  };

  test("says whether this deployment keeps linked files up to date", async () => {
    expect(await readSync()).toBe(SHAREPOINT_SYNC_AVAILABILITY.available);

    testState.setConfig("FEATURE_SHAREPOINT_SYNC", false);
    expect(await readSync()).toBe(SHAREPOINT_SYNC_AVAILABILITY.unavailable);
  });
});

describe("unlinking a document", () => {
  test("removes the link, keeps the document and records it", async () => {
    const entityId = await seedDocument();

    expect(
      await deleteSharepointLink.handler(
        createTestHandlerContext<
          Parameters<typeof deleteSharepointLink.handler>[0]
        >(callAs(ids.userA1, entityId)),
      ),
    ).toEqual({ entityId });

    expect(await storedLink(entityId)).toBeUndefined();
    expect(await documentVersionCount(fixture, entityId)).toBe(1);
    expect(operations()).toEqual(["sharepoint_link_removed"]);
    expect(await getLink(entityId)).toEqual({ link: null });
  });

  test("a document unlinked already is answered as having no link", async () => {
    const entityId = await seedDocument();
    const unlink = async () =>
      await deleteSharepointLink.handler(
        createTestHandlerContext<
          Parameters<typeof deleteSharepointLink.handler>[0]
        >(callAs(ids.userA1, entityId)),
      );
    await unlink();

    expect(refusalOf(await unlink())).toMatchObject({ status: 404 });
    expect(operations()).toEqual(["sharepoint_link_removed"]);
  });
});

describe("pulling a document's file on request", () => {
  test("a newer file becomes a version once", async () => {
    const entityId = await seedDocument();
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);

    expect(await syncLink(entityId)).toMatchObject({
      result: "pulled",
      versionNumber: 2,
      link: { status: SHAREPOINT_FILE_LINK_STATUS.inSync },
    });
    expect(await syncLink(entityId)).toMatchObject({
      result: "in_sync",
      versionNumber: null,
    });
    expect(await documentVersionCount(fixture, entityId)).toBe(2);
  });

  /** The document with a newer version SharePoint refused for a changed file. */
  const seedRefusedPush = async () => {
    const entityId = await seedDocument();
    await updateLink(ids.userA1, entityId, {
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
    });
    await writeLocalVersion(fixture, entityId);
    await testDb
      .update(sharepointFileLinks)
      .set({ status: SHAREPOINT_FILE_LINK_STATUS.pushRefused })
      .where(eq(sharepointFileLinks.entityId, entityId));
    return entityId;
  };

  test("a refused push is resolved by taking the changed file as the newest version", async () => {
    const entityId = await seedRefusedPush();
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);

    expect(await syncLink(entityId)).toMatchObject({
      result: "pulled",
      versionNumber: 3,
      link: { status: SHAREPOINT_FILE_LINK_STATUS.inSync },
    });
    expect(await documentVersionCount(fixture, entityId)).toBe(3);
  });

  test("a refused push over a file that only moved is lifted without a version", async () => {
    const entityId = await seedRefusedPush();
    graph.put(DRIVE_ID, ITEM_ID, TAGS.renamed);

    // SharePoint holds the content the document last took, so there is no
    // file to add: the newer version stays the current one, to push again.
    expect(await syncLink(entityId)).toMatchObject({
      result: "in_sync",
      versionNumber: null,
      link: { status: SHAREPOINT_FILE_LINK_STATUS.inSync },
    });
    expect(await documentVersionCount(fixture, entityId)).toBe(2);
  });

  test("a write that lands first wins and the pull writes nothing", async () => {
    const entityId = await seedDocument();
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
    let moved = false;
    const writeDuringDownload: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname.endsWith("/content") && !moved) {
          moved = true;
          await testDb
            .update(sharepointFileLinks)
            .set({ generation: sql`${sharepointFileLinks.generation} + 1` })
            .where(eq(sharepointFileLinks.entityId, entityId));
        }
        return await graph.fetch(input, init);
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    expect(await syncLink(entityId, writeDuringDownload)).toMatchObject({
      result: "superseded",
      versionNumber: null,
    });
    expect(await documentVersionCount(fixture, entityId)).toBe(1);
  });

  test("an open document is not pulled", async () => {
    const entityId = await seedDocument();
    await openDesktopEditSession(fixture, entityId);
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);

    expect(await syncLink(entityId)).toMatchObject({ result: "deferred" });
    expect(graph.requests).toEqual([]);
    expect(await documentVersionCount(fixture, entityId)).toBe(1);
  });

  test("a document open in a collaboration room is not pulled", async () => {
    const entityId = await seedDocument();
    await openCollabRoom(fixture, entityId);
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);

    expect(await syncLink(entityId)).toMatchObject({ result: "deferred" });
    expect(graph.requests).toEqual([]);
    expect(await documentVersionCount(fixture, entityId)).toBe(1);
  });

  test("a file deleted in SharePoint is refused with a way forward", async () => {
    const entityId = await seedDocument();
    graph.setState(DRIVE_ID, ITEM_ID, "deleted");

    expect(refusalOf(await syncLink(entityId))).toMatchObject({
      status: 404,
      body: { code: SHAREPOINT_REFUSAL_CODE.remoteDeleted },
    });
  });

  test("a file the document cannot take is refused and the link stays in sync", async () => {
    const entityId = await seedDocument();
    graph.put(DRIVE_ID, ITEM_ID, {
      ...TAGS.edited,
      size: FILE_SIZE_LIMIT_BYTES.document + 1,
    });

    expect(refusalOf(await syncLink(entityId))).toMatchObject({
      status: 413,
      body: {
        code: SHAREPOINT_REFUSAL_CODE.fileTooLarge,
        hint: expect.stringContaining("sharepoint.links.update"),
      },
    });
    expect((await storedLink(entityId))?.status).toBe(
      SHAREPOINT_FILE_LINK_STATUS.inSync,
    );
  });

  /** The document kept up to date by the caller. */
  const seedKeptDocument = async () => {
    const entityId = await seedDocument();
    await updateLink(ids.userA1, entityId, {
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
    });
    return entityId;
  };

  // Every way Microsoft can answer a check, and what the link says after it.
  test.each([
    {
      answer: "the file as it was",
      arrange: () => undefined,
      result: { result: "in_sync" },
      link: { status: "in_sync", lastCheck: "read" },
    },
    {
      answer: "a newer file",
      arrange: () => {
        graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
      },
      result: { result: "pulled" },
      link: { status: "in_sync", lastCheck: "read" },
    },
    {
      answer: "a newer file whose bytes it does not send",
      arrange: () => {
        graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
        graph.refuseContent(DRIVE_ID, ITEM_ID, { status: 500 });
      },
      result: { status: 502 },
      link: { status: "remote_ahead", lastCheck: "read" },
    },
    {
      answer: "a newer file no document can take",
      arrange: () => {
        graph.put(DRIVE_ID, ITEM_ID, {
          ...TAGS.edited,
          size: FILE_SIZE_LIMIT_BYTES.document + 1,
        });
      },
      result: { status: 413 },
      link: {
        status: "pull_failed",
        failureCode: "file_too_large",
        lastCheck: "read",
      },
    },
    {
      answer: "no such file",
      arrange: () => {
        graph.setState(DRIVE_ID, ITEM_ID, "deleted");
      },
      result: { status: 404 },
      link: { status: "remote_unavailable", lastCheck: "read" },
    },
    {
      answer: "no access to the file",
      arrange: () => {
        graph.setState(DRIVE_ID, ITEM_ID, "denied");
      },
      result: { status: 403 },
      link: { status: "access_lost", lastCheck: "read" },
    },
    {
      answer: "a sign-in it no longer accepts",
      arrange: () => {
        graph.refuseAll({ status: 401 });
      },
      result: { status: 409 },
      link: { status: "in_sync", lastCheck: "missed" },
    },
    {
      answer: "a request to wait",
      arrange: () => {
        graph.refuseAll({ status: 429, retryAfter: "5" });
      },
      result: { status: 429 },
      link: { status: "in_sync", lastCheck: "missed" },
    },
    {
      answer: "a failure of its own",
      arrange: () => {
        graph.refuseAll({ status: 500 });
      },
      result: { status: 502 },
      link: { status: "in_sync", lastCheck: "missed" },
    },
  ])(
    "a check answered with $answer leaves the link saying so",
    async ({ arrange, result, link }) => {
      const entityId = await seedKeptDocument();
      arrange();

      const answer = await syncLink(entityId);

      expect(
        answer instanceof HttpStatusResponse
          ? { status: refusalOf(answer).status }
          : answer,
      ).toMatchObject(result);
      expect(await getLink(entityId)).toMatchObject({ link });
    },
  );

  test("a member without a connection leaves the link saying its check missed", async () => {
    const entityId = await seedKeptDocument();
    await testDb
      .delete(sharepointConnections)
      .where(eq(sharepointConnections.organizationId, ids.orgA));

    expect(refusalOf(await syncLink(entityId)).status).toBe(404);
    expect(await getLink(entityId)).toMatchObject({
      link: { status: "in_sync", lastCheck: "missed" },
    });
  });

  test("the next check that reads the file ends the missed one", async () => {
    const entityId = await seedKeptDocument();
    const recordedChecks = () =>
      events
        .filter(
          ({ metadata }) =>
            metadata?.["operation"] === "sharepoint_link_last_check_changed",
        )
        .map(({ metadata }) => metadata?.["lastCheck"]);
    graph.refuseAll({ status: 503 });
    await syncLink(entityId);
    await syncLink(entityId);
    // The second miss says nothing new.
    expect(recordedChecks()).toEqual(["missed"]);
    graph.refuseAll(null);

    expect(await syncLink(entityId)).toMatchObject({ result: "in_sync" });
    expect(await getLink(entityId)).toMatchObject({
      link: { status: "in_sync", lastCheck: "read" },
    });
    expect(recordedChecks()).toEqual(["missed", "read"]);
  });

  test("a pull that fails after the check read the file leaves the check as read", async () => {
    const entityId = await seedKeptDocument();
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
    graph.refuseContent(DRIVE_ID, ITEM_ID, { status: 500 });
    await syncLink(entityId);
    // The newer file is known now: the next check finds nothing new, and its
    // pull ends in a refusal.
    graph.refuseContent(DRIVE_ID, ITEM_ID, { status: 429, retryAfter: "5" });

    expect(refusalOf(await syncLink(entityId)).status).toBe(429);
    expect(await getLink(entityId)).toMatchObject({
      link: { status: "remote_ahead", lastCheck: "read" },
    });
  });

  test("a file moved in SharePoint takes its new address with its new tags", async () => {
    const entityId = await seedKeptDocument();
    graph.put(DRIVE_ID, ITEM_ID, { ...TAGS.renamed, name: "moved.txt" });

    expect(await syncLink(entityId)).toMatchObject({
      result: "in_sync",
      link: {
        status: "in_sync",
        webUrl: "https://contoso.sharepoint.com/moved.txt",
      },
    });
    expect(await documentVersionCount(fixture, entityId)).toBe(1);
  });

  // Another check, push or member can get to the link while Microsoft answers.
  test.each([
    {
      late: "refused",
      arrange: () => {
        graph.refuseAll({ status: 500 });
      },
      meanwhile: () => ({
        generation: sql`${sharepointFileLinks.generation} + 1`,
        checkFailures: 0,
      }),
      result: { status: 502 },
      stays: () => ({ syncUserId: ids.userA1, checkFailures: 0 }),
    },
    {
      late: "unchanged",
      arrange: () => undefined,
      meanwhile: () => ({
        generation: sql`${sharepointFileLinks.generation} + 1`,
        checkFailures: 1,
      }),
      result: { result: "superseded" },
      stays: () => ({ syncUserId: ids.userA1, checkFailures: 1 }),
    },
    {
      late: "newer",
      arrange: () => {
        graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
      },
      meanwhile: () => ({ syncUserId: ids.userA2, checkFailures: 1 }),
      result: { result: "superseded" },
      stays: () => ({ syncUserId: ids.userA2, checkFailures: 1 }),
    },
  ])(
    "a late $late answer leaves what the link says since",
    async ({ arrange, meanwhile, result, stays }) => {
      const entityId = await seedKeptDocument();
      arrange();
      let moved = false;
      const answerLate: typeof globalThis.fetch = Object.assign(
        async (
          input: Parameters<typeof globalThis.fetch>[0],
          init?: RequestInit,
        ) => {
          if (!moved) {
            moved = true;
            await testDb
              .update(sharepointFileLinks)
              .set(meanwhile())
              .where(eq(sharepointFileLinks.entityId, entityId));
          }
          return await graph.fetch(input, init);
        },
        { preconnect: globalThis.fetch.preconnect },
      );

      const answer = await syncLink(entityId, answerLate);

      expect(moved).toBe(true);
      expect(
        answer instanceof HttpStatusResponse
          ? { status: refusalOf(answer).status }
          : answer,
      ).toMatchObject(result);
      expect(await storedLink(entityId)).toMatchObject({
        status: SHAREPOINT_FILE_LINK_STATUS.inSync,
        ...stays(),
      });
      expect(await documentVersionCount(fixture, entityId)).toBe(1);
    },
  );

  test("a newer file that waits for an open document shows as waiting", async () => {
    const entityId = await seedKeptDocument();
    await openDesktopEditSession(fixture, entityId);
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);

    expect(await syncLink(entityId)).toMatchObject({
      result: "deferred",
      link: { status: "remote_ahead", lastCheck: "read" },
    });
  });

  test("a refusal of another member's account says nothing about the keeper's link", async () => {
    const entityId = await seedDocument();
    await keptByDepartedMember(entityId);
    graph.setState(DRIVE_ID, ITEM_ID, "denied");

    expect(refusalOf(await syncLink(entityId)).status).toBe(403);
    expect(await getLink(entityId)).toMatchObject({
      link: { status: "in_sync", lastCheck: "read" },
    });
  });

  test("is refused while keeping files up to date is off", async () => {
    testState.setConfig("FEATURE_SHAREPOINT_SYNC", false);
    const entityId = await seedDocument();

    expect(refusalOf(await syncLink(entityId))).toMatchObject({
      status: 422,
      body: { code: SHAREPOINT_REFUSAL_CODE.syncUnavailable },
    });
    expect(graph.requests).toEqual([]);
  });
});

describe("importing a file to keep it up to date", () => {
  test("links the new document as synced, kept by the importer, and records it", async () => {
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
      panic(`The import created nothing: ${JSON.stringify(imported)}`);
    }
    documents.push(imported.entityId);

    const afterImportRows = await testDb
      .select({ now: sql<string>`now()` })
      .from(sharepointFileLinks)
      .limit(1);
    const afterImport = afterImportRows.at(0)?.now;
    const link = await storedLink(imported.entityId);
    expect(link).toMatchObject({
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
      syncUserId: ids.userA1,
    });
    expect(link?.nextCheckAt).toBeInstanceOf(Date);
    expect(afterImport).toBeDefined();
    expect(link?.nextCheckAt?.getTime()).toBeLessThanOrEqual(
      new Date(afterImport ?? 0).getTime(),
    );
    expect(await storedModeChanges(imported.entityId)).toEqual([
      [SHAREPOINT_FILE_LINK_MODE.synced, ids.userA1],
    ]);
  });

  test("an unchanged file already imported becomes synced once", async () => {
    const entityId = await seedDocument();
    const importSynced = async () =>
      (
        await importSharepointDocument(fixture, {
          graph,
          driveId: DRIVE_ID,
          itemId: ITEM_ID,
          mode: SHAREPOINT_FILE_LINK_MODE.synced,
        })
      ).unwrap();

    expect(await importSynced()).toMatchObject({ status: "unchanged" });
    expect(await importSynced()).toMatchObject({ status: "unchanged" });

    expect((await storedLink(entityId))?.mode).toBe(
      SHAREPOINT_FILE_LINK_MODE.synced,
    );
    expect(await storedModeChanges(entityId)).toEqual([
      [SHAREPOINT_FILE_LINK_MODE.synced, ids.userA1],
    ]);
    expect(await documentVersionCount(fixture, entityId)).toBe(1);
  });

  test("an import that asks for synced replaces a keeper who left the matter", async () => {
    const entityId = await seedDocument();
    await keptByDepartedMember(entityId);

    expect(
      (
        await importSharepointDocument(fixture, {
          graph,
          driveId: DRIVE_ID,
          itemId: ITEM_ID,
          mode: SHAREPOINT_FILE_LINK_MODE.synced,
        })
      ).unwrap(),
    ).toMatchObject({ status: "unchanged" });

    expect((await storedLink(entityId))?.syncUserId).toBe(ids.userA1);
  });

  test("a key that may create documents but not change them leaves a document as it was", async () => {
    const entityId = await seedDocument();
    const before = await storedLink(entityId);

    const answer = await withOutboundTestFetch(
      graph.fetch,
      async () =>
        await importSharepointFiles.handler(
          createTestHandlerContext<
            Parameters<typeof importSharepointFiles.handler>[0]
          >({
            ...callAs(ids.userA1, entityId, {
              items: [{ driveId: DRIVE_ID, itemId: ITEM_ID }],
              mode: SHAREPOINT_FILE_LINK_MODE.synced,
            }),
            memberRole: authorizedMemberRole({
              role: "member",
              credential: {
                type: "attenuated",
                permissions: { workspace: ["read"], entity: ["create"] },
              },
            }),
          }),
        ),
    );

    expect(refusalOf(answer)).toMatchObject({ status: 403 });
    expect(await storedLink(entityId)).toEqual(before);
    expect(graph.requests).toEqual([]);
  });

  test("is refused while keeping files up to date is off, before Graph is called", async () => {
    testState.setConfig("FEATURE_SHAREPOINT_SYNC", false);
    graph.put(DRIVE_ID, ITEM_ID, TAGS.original);

    const answer = await withOutboundTestFetch(
      graph.fetch,
      async () =>
        await importSharepointFiles.handler(
          createTestHandlerContext<
            Parameters<typeof importSharepointFiles.handler>[0]
          >(
            // A new document: the entity is not part of the request.
            callAs(ids.userA1, createSafeId<"entity">(), {
              items: [{ driveId: DRIVE_ID, itemId: ITEM_ID }],
              mode: SHAREPOINT_FILE_LINK_MODE.synced,
            }),
          ),
        ),
    );

    expect(refusalOf(answer)).toMatchObject({
      status: 422,
      body: { code: SHAREPOINT_REFUSAL_CODE.syncUnavailable },
    });
    expect(graph.requests).toEqual([]);
  });
});
