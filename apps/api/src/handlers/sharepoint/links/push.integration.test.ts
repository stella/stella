import { panic } from "better-result";
/**
 * Pushing a document to its linked file against a real (PGlite) database,
 * object storage and a fake Graph: the write grant, the `if-match` write,
 * refusals the link records, and attempts whose answer never came.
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

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_CONFLICT_DECISION,
  SHAREPOINT_WRITE_REFUSAL,
  type SharepointFileLinkMode,
} from "@stll/api-contract/sharepoint";
import {
  WORKSPACE_STATUS,
  type WorkspaceStatus,
} from "@stll/api-contract/workspace-status";
import { pushEach } from "@stll/collections";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import {
  entities,
  entityVersions,
  fields,
  folioCollabRooms,
  organizationSettings,
  SHAREPOINT_PUSH_ATTEMPT_STATUS,
  sharepointConnections,
  sharepointFileLinks,
  sharepointPushAttempts,
  sharepointSyncConflicts,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import joinFolioCollabRoom from "@/api/handlers/entities/join-folio-collab-room";
import resolveSharepointConflict from "@/api/handlers/sharepoint/conflicts/resolve";
import pushSharepointLink from "@/api/handlers/sharepoint/links/push";
import syncSharepointLink from "@/api/handlers/sharepoint/links/sync";
import {
  PUSH_ORIGIN,
  pushLinkedDocument,
  readPushableLink,
  type RecognisePush,
  recognisePushConservatively,
  syncedPushableLink,
} from "@/api/handlers/sharepoint/sync/push-link";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { delegatedReadScopes } from "@/api/lib/auth/microsoft365/capabilities";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { reserveObjectCleanupIntent } from "@/api/lib/buffer-intent-reconciliation";
import {
  loadPublicationPreliminary,
  publishCheckpointInTransaction,
} from "@/api/lib/entity-versions/publish-folio-collab-checkpoint";
import { createFileKey } from "@/api/lib/file-key";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE } from "@/api/lib/folio-collab-mime";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createFakeGraph,
  FAKE_GRAPH_REQUEST,
  type FakeGraph,
  fakeGraphBytes,
} from "@/api/tests/helpers/fake-graph";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import {
  testGraphAccess,
  withOutboundTestFetch,
} from "@/api/tests/helpers/outbound-test-fetch";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  connectSharepointMember,
  currentDocumentFile,
  currentVersionIdOf,
  documentVersionCount,
  importSharepointDocument,
  openCollabRoom,
  SHAREPOINT_TEST_ACCESS_TOKEN,
  writeLocalVersion,
} from "@/api/tests/helpers/sharepoint-documents";
import {
  finishSharepointWrite,
  holdSharepointWriteHandoff,
  replayedWrite,
  startedWrite,
  type WriteRunAuditEvent,
  writeRunIdsOf,
} from "@/api/tests/helpers/sharepoint-write-run";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";
import { replayDelayedRefusal } from "@/api/tests/sharepoint/delayed-refusal";

// timeout: each test imports a document into a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });
const testClock = createTestClock();
let testDb: TestDatabase;
let ids: TestIds;
let fixture: { testDb: TestDatabase; ids: TestIds };
const s3 = startFakeS3();

const DRIVE_ID = "b!engagementLetters";
const ITEM_ID = "01LETTER";
const TAGS = {
  original: { eTag: '"{7A3C},1"', cTag: '"c:{7A3C},1"' },
  edited: { eTag: '"{7A3C},2"', cTag: '"c:{7A3C},2"' },
  // A rename or a move: a new ETag over the same content.
  renamed: { eTag: '"{7A3C},3"', cTag: '"c:{7A3C},1"' },
} as const;
const WRITE_SCOPE = "https://graph.microsoft.com/Files.ReadWrite.All";
const GRAPH_ACCESS = testGraphAccess(SHAREPOINT_TEST_ACCESS_TOKEN);

let graph: FakeGraph;
let events: WriteRunAuditEvent[];
const documents: SafeId<"entity">[] = [];

const recordAuditEvent: AuditRecorder = async (_tx, event) => {
  events.push(...(Array.isArray(event) ? event : [event]));
  await Promise.resolve();
};

const heldHandoff = holdSharepointWriteHandoff();

/** Ends a started write as member A1's worker does. */
const finish = async (
  started: Parameters<typeof finishSharepointWrite>[0],
  signal?: AbortSignal,
) =>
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
    ...(signal === undefined ? {} : { signal }),
  });

const operations = () =>
  events.map(({ metadata }) => metadata?.operation).filter(Boolean);

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

type FakeGraphItem = Parameters<FakeGraph["put"]>[2];

/** A Word file, which the collaborative editor opens, holding `text`. */
const wordItem = async (
  tags: (typeof TAGS)[keyof typeof TAGS],
  text: string,
): Promise<FakeGraphItem> => ({
  ...tags,
  bytes: await minimalDocx(`<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`),
  fileType: { extension: "docx", mimeType: DOCX_MIME_TYPE },
});

/**
 * A linked document (synced unless told otherwise) whose current version its
 * file does not hold yet: the link names no synced version.
 */
const seedUnpushedDocument = async (
  mode: SharepointFileLinkMode = SHAREPOINT_FILE_LINK_MODE.synced,
  original: FakeGraphItem = TAGS.original,
): Promise<SafeId<"entity">> => {
  graph.put(DRIVE_ID, ITEM_ID, original);
  const imported = (
    await importSharepointDocument(fixture, {
      graph,
      driveId: DRIVE_ID,
      itemId: ITEM_ID,
      mode,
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
  graph.requests.length = 0;
  return imported.entityId;
};

/** Member A1 grants file writes and the organization allows them. */
const grantWrite = async () => {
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
};

const safeDbOf = () =>
  executeRowsSafeDb(createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1));

type PushOptions = {
  fetch?: typeof globalThis.fetch;
  workspaceStatus?: WorkspaceStatus;
};

/** A route call by member A1 about `entityId`. */
const callAsA1 = (
  entityId: SafeId<"entity">,
  workspaceStatus: WorkspaceStatus = WORKSPACE_STATUS.active,
) => ({
  workspaceId: ids.wsA1,
  session: { activeOrganizationId: ids.orgA },
  user: { id: ids.userA1 },
  safeDb: safeDbOf(),
  scopedDb: executeRowsScopedDb(
    createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  ),
  audit: recordAuditEvent,
  getWorkspaceAccess: async (workspaceId: SafeId<"workspace">) =>
    await Promise.resolve(
      workspaceId === ids.wsA1
        ? { id: workspaceId, status: workspaceStatus }
        : null,
    ),
  params: { workspaceId: ids.wsA1, entityId },
});

/** The push endpoint, for the current version, inside the caller's fetch scope. */
const pushCall = async (
  entityId: SafeId<"entity">,
  workspaceStatus: WorkspaceStatus = WORKSPACE_STATUS.active,
  signal?: AbortSignal,
) =>
  await finish(
    await pushSharepointLink.handler(
      createTestHandlerContext<
        Parameters<typeof pushSharepointLink.handler>[0]
      >({
        ...callAsA1(entityId, workspaceStatus),
        body: { versionId: await currentVersionIdOf(fixture, entityId) },
      }),
    ),
    signal,
  );

const push = async (
  entityId: SafeId<"entity">,
  {
    fetch = graph.fetch,
    workspaceStatus = WORKSPACE_STATUS.active,
  }: PushOptions = {},
) =>
  await withOutboundTestFetch(
    fetch,
    async () => await pushCall(entityId, workspaceStatus),
  );

/** Graph as a push meets it whose connection is removed before its first request. */
const graphWithoutConnection = (): typeof globalThis.fetch =>
  Object.assign(
    async () => {
      await testDb
        .delete(sharepointConnections)
        .where(
          and(
            eq(sharepointConnections.organizationId, ids.orgA),
            eq(sharepointConnections.userId, ids.userA1),
          ),
        );
      return Response.json(
        { error: { code: "InvalidAuthenticationToken" } },
        { status: 401 },
      );
    },
    { preconnect: globalThis.fetch.preconnect },
  );

/** "Check for changes" inside the caller's fetch scope. */
const checkForChangesCall = async (entityId: SafeId<"entity">) =>
  await syncSharepointLink.handler(
    createTestHandlerContext<Parameters<typeof syncSharepointLink.handler>[0]>(
      callAsA1(entityId),
    ),
  );

/** "Check for changes": the document takes the file if it changed. */
const checkForChanges = async (entityId: SafeId<"entity">) =>
  await withOutboundTestFetch(
    graph.fetch,
    async () => await checkForChangesCall(entityId),
  );

/**
 * The push library call for the document as it stands, with the given way of
 * recognising a write; it runs inside the caller's fetch scope. `afterRead`
 * runs once the push has read the link and the document, as a request that
 * lands in between would.
 */
const pushCallWith = async (
  entityId: SafeId<"entity">,
  recognise: RecognisePush,
  afterRead: () => Promise<void> = async () => {},
) => {
  const safeDb = safeDbOf();
  const found =
    (
      await safeDb(
        async (tx) =>
          await readPushableLink(tx, { workspaceId: ids.wsA1, entityId }),
      )
    ).unwrap() ?? panic("The document has no link");
  const link =
    syncedPushableLink(found) ?? panic("The document's link is not synced");
  const { versionId } = await currentDocumentFile(fixture, entityId);
  await afterRead();
  return async (now = new Date(testClock.now())) =>
    (
      await pushLinkedDocument({
        graphAccess: GRAPH_ACCESS,
        link,
        version: { id: versionId, bytes: fakeGraphBytes(TAGS.original.cTag) },
        writer: {
          safeDb,
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          userId: ids.userA1,
          recordAuditEvent,
        },
        recognise,
        now,
        signal: null,
      })
    ).unwrap();
};

const pushWith = async (
  entityId: SafeId<"entity">,
  recognise: RecognisePush,
  afterRead?: () => Promise<void>,
) =>
  await withOutboundTestFetch(
    graph.fetch,
    await pushCallWith(entityId, recognise, afterRead),
  );

const roomOf = async (entityId: SafeId<"entity">) =>
  (
    await testDb
      .select()
      .from(folioCollabRooms)
      .where(eq(folioCollabRooms.entityId, entityId))
  ).at(0) ?? panic("The document has no collaboration room");

/** Member A1 opens the document in the editor, joining its room. */
const joinRoom = async (
  entityId: SafeId<"entity">,
  propertyId: SafeId<"property">,
) =>
  await joinFolioCollabRoom.handler(
    createTestHandlerContext<Parameters<typeof joinFolioCollabRoom.handler>[0]>(
      {
        ...callAsA1(entityId),
        body: { entityId, propertyId },
        session: { activeOrganizationId: ids.orgA },
        user: { id: ids.userA1, email: "editor@example.test" },
        memberRole: sessionMemberRole("owner"),
        request: new Request("https://example.test/join"),
        route:
          "/v1/entities/:workspaceId/folio-collab-rooms/join" satisfies ApiRoutePath,
      },
    ),
  );

/** Publishes a checkpoint of the room at `generation`, as its editor does. */
const publishRoom = async (
  roomId: SafeId<"folioCollabRoom">,
  generation: number,
) => {
  const checkpointHash = "c".repeat(64);
  const checkpointFileId = createSafeId<"userFile">();
  const sourceFileId = allocateFileObject();
  const fileKey = (fileId: string) =>
    createFileKey({
      fileId,
      mimeType: DOCX_MIME_TYPE,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
    });
  const safeDb = safeDbOf();
  const cleanupIntentId = (
    await reserveObjectCleanupIntent({
      objectKey: fileKey(sourceFileId),
      organizationId: ids.orgA,
      safeDb,
      workspaceId: ids.wsA1,
    })
  ).unwrap();
  await testDb
    .update(folioCollabRooms)
    .set({
      docxCheckpointFileId: checkpointFileId,
      docxCheckpointSha256Hex: checkpointHash,
      docxCheckpointSizeBytes: 1,
      docxCheckpointUpdatedAt: new Date(testClock.now()),
    })
    .where(eq(folioCollabRooms.id, roomId));
  const cut = {
    roomId,
    expectedGeneration: generation,
    expectedSha256Hex: checkpointHash,
    idempotencyKey: Bun.randomUUIDv7(),
  };
  return (
    await safeDb(async (scopedTx) => {
      const tx = testTransaction(scopedTx);
      const preliminary = await loadPublicationPreliminary({
        cut,
        tx,
        workspaceId: ids.wsA1,
      });
      if (preliminary.status !== "checkpoint") {
        return panic("The room holds no checkpoint", { preliminary });
      }
      return await publishCheckpointInTransaction({
        body: cut,
        checkpointKey: fileKey(checkpointFileId),
        checkpointRoom: preliminary.room,
        organizationId: ids.orgA,
        recordAuditEvent,
        source: {
          cleanupIntentId,
          fileId: sourceFileId,
          key: fileKey(sourceFileId),
          organizationId: ids.orgA,
        },
        storedSha256Hex: checkpointHash,
        storedSizeBytes: 1,
        tx,
        userId: ids.userA1,
        workspaceId: ids.wsA1,
      });
    })
  ).unwrap();
};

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
        status: sharepointFileLinks.status,
        syncedVersionId: sharepointFileLinks.syncedVersionId,
        remoteEtag: sharepointFileLinks.remoteEtag,
        remoteContentHash: sharepointFileLinks.remoteContentHash,
        generation: sharepointFileLinks.generation,
      })
      .from(sharepointFileLinks)
      .where(eq(sharepointFileLinks.entityId, entityId))
  ).at(0) ?? panic("The document has no link");

const attemptsOf = async (entityId: SafeId<"entity">) =>
  await testDb
    .select({
      status: sharepointPushAttempts.status,
      baseEtag: sharepointPushAttempts.baseEtag,
      pushedEtag: sharepointPushAttempts.pushedEtag,
      errorCode: sharepointPushAttempts.errorCode,
    })
    .from(sharepointPushAttempts)
    .innerJoin(
      sharepointFileLinks,
      eq(sharepointFileLinks.id, sharepointPushAttempts.linkId),
    )
    .where(eq(sharepointFileLinks.entityId, entityId));

const conflictsOf = async (entityId: SafeId<"entity">) =>
  await testDb
    .select({
      localVersionId: sharepointSyncConflicts.localVersionId,
      remoteVersionId: sharepointSyncConflicts.remoteVersionId,
      userId: sharepointSyncConflicts.userId,
      reason: sharepointSyncConflicts.reason,
      status: sharepointSyncConflicts.status,
      resolution: sharepointSyncConflicts.resolution,
    })
    .from(sharepointSyncConflicts)
    .where(eq(sharepointSyncConflicts.entityId, entityId));

/** A member closes the document's only conflict, leaving the document as it is. */
const dismissConflictOf = async (entityId: SafeId<"entity">) => {
  const conflict = (
    await testDb
      .select({ id: sharepointSyncConflicts.id })
      .from(sharepointSyncConflicts)
      .where(eq(sharepointSyncConflicts.entityId, entityId))
  ).at(0);
  await resolveSharepointConflict.handler(
    createTestHandlerContext<
      Parameters<typeof resolveSharepointConflict.handler>[0]
    >({
      ...callAsA1(entityId),
      params: {
        workspaceId: ids.wsA1,
        entityId,
        conflictId: conflict?.id ?? panic("The push opened no conflict"),
      },
      body: { resolution: SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed },
    }),
  );
};

/** The document's live versions, oldest first. */
const versionIdsOf = async (entityId: SafeId<"entity">) =>
  (
    await testDb
      .select({ id: entityVersions.id })
      .from(entityVersions)
      .where(
        and(
          eq(entityVersions.entityId, entityId),
          sql`${entityVersions.deletedAt} IS NULL`,
        ),
      )
      .orderBy(entityVersions.versionNumber)
  ).map(({ id }) => id);

const uploadSessions = () =>
  graph.requests.filter(({ kind }) => kind === FAKE_GRAPH_REQUEST.uploadSession)
    .length;

const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  left.byteLength === right.byteLength &&
  left.every((byte, index) => byte === right[index]);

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
    .where(eq(organizationSettings.organizationId, ids.orgA));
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
    .set({ sharepointFileWriteEnabled: false })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  s3.stop();
  await releaseRlsFixture();
});

type StartPushOptions = {
  entityId: SafeId<"entity">;
  versionId: SafeId<"entityVersion">;
  idempotencyKey: string;
};

/** Starts a push as one submission; its worker is not run. */
const startPush = async ({
  entityId,
  versionId,
  idempotencyKey,
}: StartPushOptions) =>
  await pushSharepointLink.handler(
    createTestHandlerContext<Parameters<typeof pushSharepointLink.handler>[0]>({
      ...callAsA1(entityId),
      body: { versionId },
      request: new Request("https://example.test/push", {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey },
      }),
      route:
        "/v1/sharepoint/links/:workspaceId/:entityId/push" satisfies ApiRoutePath,
    }),
  );

describe("pushing a document to its file", () => {
  test("one submission sent twice starts one run, and the next one its own", async () => {
    const entityId = await seedUnpushedDocument();
    const versionId = await currentVersionIdOf(fixture, entityId);
    const pressed = { entityId, versionId, idempotencyKey: Bun.randomUUIDv7() };

    const first = startedWrite(await startPush(pressed));
    expect(await replayedWrite(await startPush(pressed))).toEqual(first);
    expect(await writeRunIdsOf({ testDb }, entityId)).toEqual([first.run.id]);

    const next = startedWrite(
      await startPush({ ...pressed, idempotencyKey: Bun.randomUUIDv7() }),
    );
    expect(await writeRunIdsOf({ testDb }, entityId)).toEqual([
      first.run.id,
      next.run.id,
    ]);
  });

  test("a version overtaken before its request arrives is not written, and the newer one is written once", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const overtaken = await currentVersionIdOf(fixture, entityId);
    await writeLocalVersion(fixture, entityId);
    const newer = await currentVersionIdOf(fixture, entityId);
    const send = async (versionId: SafeId<"entityVersion">) =>
      await withOutboundTestFetch(
        graph.fetch,
        async () =>
          await finish(
            startedWrite(
              await startPush({
                entityId,
                versionId,
                idempotencyKey: Bun.randomUUIDv7(),
              }),
            ),
          ),
      );

    expect(await send(overtaken)).toMatchObject({ result: "superseded" });
    expect(graph.writes()).toBe(0);
    expect(await send(newer)).toMatchObject({
      result: "pushed",
      link: { syncedVersionId: newer },
    });
    // Sent once more, the overtaken version still replaces nothing.
    expect(await send(overtaken)).toMatchObject({ result: "superseded" });

    expect(graph.writes()).toBe(1);
    expect(await storedLink(entityId)).toMatchObject({
      syncedVersionId: newer,
    });
    expect(await conflictsOf(entityId)).toEqual([]);
  });

  test("without a write grant it is refused before any Graph call, with the step that allows it", async () => {
    const entityId = await seedUnpushedDocument();

    const refusal = refusalOf(await push(entityId));

    expect(refusal.status).toBe(403);
    expect(refusal.body).toMatchObject({
      code: SHAREPOINT_REFUSAL_CODE.writeNotGranted,
      hint: expect.any(String),
    });
    expect(graph.requests).toEqual([]);
    expect(await attemptsOf(entityId)).toEqual([]);
  });

  test("in an archived matter it is refused before any Graph call", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const before = await storedLink(entityId);

    const refusal = refusalOf(
      await push(entityId, { workspaceStatus: WORKSPACE_STATUS.archived }),
    );

    expect(refusal.status).toBe(409);
    expect(graph.requests).toEqual([]);
    expect(await attemptsOf(entityId)).toEqual([]);
    expect(await storedLink(entityId)).toEqual(before);
  });

  test("a snapshot link is refused before any Graph call, with the step that allows it", async () => {
    const entityId = await seedUnpushedDocument(
      SHAREPOINT_FILE_LINK_MODE.snapshot,
    );
    await grantWrite();
    const before = await storedLink(entityId);

    const refusal = refusalOf(await push(entityId));

    expect(refusal.status).toBe(409);
    expect(refusal.body).toMatchObject({
      code: SHAREPOINT_REFUSAL_CODE.notSynced,
      hint: expect.any(String),
    });
    expect(graph.requests).toEqual([]);
    expect(await attemptsOf(entityId)).toEqual([]);
    expect(await storedLink(entityId)).toEqual(before);
  });

  test("writes the current version once and records it; a second push writes nothing", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId } = await currentDocumentFile(fixture, entityId);

    expect(await push(entityId)).toMatchObject({
      result: "pushed",
      // The answer names the version SharePoint now holds.
      link: {
        status: SHAREPOINT_FILE_LINK_STATUS.inSync,
        syncedVersionId: versionId,
      },
    });
    expect(await push(entityId)).toMatchObject({ result: "in_sync" });

    const item = graph.item(DRIVE_ID, ITEM_ID);
    expect(sameBytes(item.bytes, fakeGraphBytes(TAGS.original.cTag))).toBe(
      true,
    );
    expect(uploadSessions()).toBe(1);
    expect(
      graph.requests.find(
        ({ kind }) => kind === FAKE_GRAPH_REQUEST.uploadSession,
      ),
    ).toMatchObject({ ifMatch: TAGS.original.eTag });
    expect(await storedLink(entityId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      syncedVersionId: versionId,
      remoteEtag: item.eTag,
    });
    expect(await attemptsOf(entityId)).toEqual([
      {
        status: SHAREPOINT_PUSH_ATTEMPT_STATUS.committed,
        baseEtag: TAGS.original.eTag,
        pushedEtag: item.eTag,
        errorCode: null,
      },
    ]);
    expect(operations()).toContain("sharepoint_file_pushed");
  });

  test("a file changed in SharePoint is never overwritten: its content becomes the current version, and the refused one stays with one open conflict", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId: refusedVersionId } = await currentDocumentFile(
      fixture,
      entityId,
    );
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);

    const refusal = refusalOf(await push(entityId));

    expect(refusal.status).toBe(409);
    expect(refusal.body).toMatchObject({
      code: SHAREPOINT_REFUSAL_CODE.remoteChanged,
    });
    expect(graph.writes()).toBe(0);
    expect(
      sameBytes(
        graph.item(DRIVE_ID, ITEM_ID).bytes,
        fakeGraphBytes(TAGS.edited.cTag),
      ),
    ).toBe(true);
    const { versionId: pulledVersionId } = await currentDocumentFile(
      fixture,
      entityId,
    );
    expect(pulledVersionId).not.toBe(refusedVersionId);
    expect(await versionIdsOf(entityId)).toEqual([
      refusedVersionId,
      pulledVersionId,
    ]);
    expect(await storedLink(entityId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      syncedVersionId: pulledVersionId,
      remoteEtag: TAGS.edited.eTag,
    });
    expect(await attemptsOf(entityId)).toMatchObject([
      { status: SHAREPOINT_PUSH_ATTEMPT_STATUS.refused },
    ]);
    expect(await conflictsOf(entityId)).toEqual([
      {
        localVersionId: refusedVersionId,
        remoteVersionId: pulledVersionId,
        userId: ids.userA1,
        reason: "remote_changed",
        status: "open",
        resolution: null,
      },
    ]);
    expect(operations()).toContain("sharepoint_sync_conflict_recorded");

    // SharePoint's content is now the document's: nothing is left to push.
    expect(await push(entityId)).toMatchObject({ result: "in_sync" });
    expect(graph.writes()).toBe(0);
    expect(await conflictsOf(entityId)).toHaveLength(1);
  });

  test("a file changed in SharePoint while a collaboration room edits the document is pulled once the room is idle", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId: refusedVersionId } = await currentDocumentFile(
      fixture,
      entityId,
    );
    await openCollabRoom(fixture, entityId);
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);

    const refusal = refusalOf(await push(entityId));

    expect(refusal.body).toMatchObject({
      code: SHAREPOINT_REFUSAL_CODE.remoteChanged,
    });
    // The room's next version still starts from the current one.
    expect(await versionIdsOf(entityId)).toEqual([refusedVersionId]);
    expect(await conflictsOf(entityId)).toMatchObject([
      {
        localVersionId: refusedVersionId,
        remoteVersionId: null,
        status: "open",
      },
    ]);

    await testDb
      .update(folioCollabRooms)
      .set({ lastActivityAt: new Date(0) })
      .where(eq(folioCollabRooms.entityId, entityId));
    await checkForChanges(entityId);

    const { versionId: pulledVersionId } = await currentDocumentFile(
      fixture,
      entityId,
    );
    expect(pulledVersionId).not.toBe(refusedVersionId);
    expect(await conflictsOf(entityId)).toMatchObject([
      {
        localVersionId: refusedVersionId,
        remoteVersionId: pulledVersionId,
        status: "open",
      },
    ]);
  });

  test("a room idle on the refused version moves to SharePoint's: the next editor starts from it and can publish", async () => {
    const entityId = await seedUnpushedDocument(
      SHAREPOINT_FILE_LINK_MODE.synced,
      await wordItem(TAGS.original, "Engagement letter"),
    );
    await grantWrite();
    const { versionId: refusedVersionId, propertyId } =
      await currentDocumentFile(fixture, entityId);
    await openCollabRoom(fixture, entityId);
    const before = await roomOf(entityId);
    graph.put(
      DRIVE_ID,
      ITEM_ID,
      await wordItem(TAGS.edited, "Engagement letter, edited in SharePoint"),
    );
    refusalOf(await push(entityId));

    // As if the file was renamed in SharePoint since the room opened.
    await testDb
      .update(folioCollabRooms)
      .set({ lastActivityAt: new Date(0), fileName: "Draft.docx" })
      .where(eq(folioCollabRooms.entityId, entityId));
    await checkForChanges(entityId);

    const { versionId: pulledVersionId } = await currentDocumentFile(
      fixture,
      entityId,
    );
    expect(pulledVersionId).not.toBe(refusedVersionId);
    expect(await roomOf(entityId)).toMatchObject({
      baseVersionId: pulledVersionId,
      sourceVersionId: pulledVersionId,
      seedState: "empty",
      generation: before.generation + 1,
      fileName: `${ITEM_ID}.docx`,
    });

    const joined = await joinRoom(entityId, propertyId);
    expect(joined).toMatchObject({
      roomId: before.id,
      baseVersionId: pulledVersionId,
      shouldSeed: true,
      snapshotRecovery: "none",
    });
    const generation =
      "generation" in joined
        ? joined.generation
        : panic("The editor could not join the room", { joined });

    const published = await publishRoom(before.id, generation);
    const publishedVersionId =
      published.status === "created"
        ? published.versionId
        : panic("The room's checkpoint was not published", { published });
    expect(await currentDocumentFile(fixture, entityId)).toMatchObject({
      versionId: publishedVersionId,
    });
  });

  test("a room keeps its version when SharePoint's file that replaces it is no longer a Word file", async () => {
    const entityId = await seedUnpushedDocument(
      SHAREPOINT_FILE_LINK_MODE.synced,
      await wordItem(TAGS.original, "Engagement letter"),
    );
    await grantWrite();
    const { versionId: refusedVersionId } = await currentDocumentFile(
      fixture,
      entityId,
    );
    await openCollabRoom(fixture, entityId);
    const before = await roomOf(entityId);
    await testDb
      .update(folioCollabRooms)
      .set({ lastActivityAt: new Date(0) })
      .where(eq(folioCollabRooms.id, before.id));
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);

    refusalOf(await push(entityId));

    expect(await currentDocumentFile(fixture, entityId)).not.toMatchObject({
      versionId: refusedVersionId,
    });
    expect(await roomOf(entityId)).toMatchObject({
      baseVersionId: refusedVersionId,
      generation: before.generation,
      fileName: before.fileName,
    });
  });

  test("SharePoint's file waits while a room holds changes no version saved", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId: refusedVersionId } = await currentDocumentFile(
      fixture,
      entityId,
    );
    await openCollabRoom(fixture, entityId);
    const before = await roomOf(entityId);
    // Edits stored after the room's seed, idle since, and never published.
    s3.put(
      envBase.S3_BUCKET,
      createFileKey({
        fileId: before.yjsSnapshotFileId,
        mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
      }),
      new Uint8Array([1, 2, 3]),
      FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
    );
    await testDb
      .update(folioCollabRooms)
      .set({
        seedState: "seeded",
        seedClaimedAt: new Date(0),
        seededAt: new Date(0),
        yjsSnapshotRevision: 1,
        yjsSnapshotSizeBytes: 3,
        yjsSnapshotUpdatedAt: sql`now() + interval '1 minute'`,
        lastActivityAt: new Date(0),
      })
      .where(eq(folioCollabRooms.id, before.id));
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);

    refusalOf(await push(entityId));

    expect(await currentDocumentFile(fixture, entityId)).toMatchObject({
      versionId: refusedVersionId,
    });
    const kept = {
      baseVersionId: refusedVersionId,
      generation: before.generation,
      yjsSnapshotFileId: before.yjsSnapshotFileId,
      yjsSnapshotRevision: 1,
    };
    expect(await roomOf(entityId)).toMatchObject(kept);

    // A check waits as the push did.
    await checkForChanges(entityId);
    expect(await versionIdsOf(entityId)).toEqual([refusedVersionId]);
    expect(await roomOf(entityId)).toMatchObject(kept);

    // Saved in the version it edits, the shared edit lets the file in.
    await testDb
      .update(folioCollabRooms)
      .set({
        savedSnapshotCut: {
          versionId: refusedVersionId,
          sha256Hex: sha256Hex(new Uint8Array([1, 2, 3])),
        },
      })
      .where(eq(folioCollabRooms.id, before.id));
    await checkForChanges(entityId);
    expect(await versionIdsOf(entityId)).toHaveLength(2);
  });

  test("a push stopped while the room is read writes no version and leaves the room", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId: refusedVersionId } = await currentDocumentFile(
      fixture,
      entityId,
    );
    await openCollabRoom(fixture, entityId);
    const before = await roomOf(entityId);
    s3.put(
      envBase.S3_BUCKET,
      createFileKey({
        fileId: before.yjsSnapshotFileId,
        mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
      }),
      new Uint8Array([1, 2, 3]),
      FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
    );
    await testDb
      .update(folioCollabRooms)
      .set({
        seedState: "seeded",
        seedClaimedAt: new Date(0),
        seededAt: new Date(0),
        yjsSnapshotRevision: 1,
        yjsSnapshotSizeBytes: 3,
        yjsSnapshotUpdatedAt: new Date(0),
        lastActivityAt: new Date(0),
      })
      .where(eq(folioCollabRooms.id, before.id));
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
    const hold = s3.holdNext({
      method: "GET",
      keyIncludes: before.yjsSnapshotFileId,
    });
    const caller = new AbortController();
    const pushing = withOutboundTestFetch(
      graph.fetch,
      async () =>
        await pushCall(entityId, WORKSPACE_STATUS.active, caller.signal),
    );
    await hold.reached;
    caller.abort();
    hold.release();
    await pushing;

    expect(await versionIdsOf(entityId)).toEqual([refusedVersionId]);
    expect(await roomOf(entityId)).toMatchObject({
      baseVersionId: refusedVersionId,
      generation: before.generation,
    });
  });

  test("a conflict decided while it waits is not opened again when SharePoint's version arrives", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    await openCollabRoom(fixture, entityId);
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
    refusalOf(await push(entityId));
    await dismissConflictOf(entityId);
    await testDb
      .update(folioCollabRooms)
      .set({ lastActivityAt: new Date(0) })
      .where(eq(folioCollabRooms.entityId, entityId));

    await checkForChanges(entityId);

    expect(await versionIdsOf(entityId)).toHaveLength(2);
    expect(await conflictsOf(entityId)).toMatchObject([
      { status: "resolved", resolution: "dismissed" },
    ]);
  });

  test("a blocked link whose version was deleted has nothing to write and returns to in sync", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    graph.refuseItem(DRIVE_ID, ITEM_ID, { status: 423 });
    refusalOf(await push(entityId));
    // The blocked version is gone: the document is back at the version the
    // file holds.
    const { versionId } = await currentDocumentFile(fixture, entityId);
    await testDb
      .update(sharepointFileLinks)
      .set({ syncedVersionId: versionId })
      .where(eq(sharepointFileLinks.entityId, entityId));
    const sessions = uploadSessions();
    events = [];

    expect(await push(entityId)).toMatchObject({
      result: "in_sync",
      link: { status: SHAREPOINT_FILE_LINK_STATUS.inSync },
    });
    expect(uploadSessions()).toBe(sessions);
    expect(operations()).toEqual(["sharepoint_link_status_changed"]);
  });

  test("a version saved while the push runs keeps the link blocked", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    graph.refuseItem(DRIVE_ID, ITEM_ID, { status: 423 });
    refusalOf(await push(entityId));
    const { versionId } = await currentDocumentFile(fixture, entityId);
    await testDb
      .update(sharepointFileLinks)
      .set({ syncedVersionId: versionId })
      .where(eq(sharepointFileLinks.entityId, entityId));

    // The push read the synced version as the current one; the save lands
    // before it moves the link.
    const outcome = await pushWith(
      entityId,
      recognisePushConservatively,
      async () => {
        await writeLocalVersion(fixture, entityId);
      },
    );

    expect(outcome).toEqual({ type: "superseded" });
    expect((await storedLink(entityId)).status).toBe(
      SHAREPOINT_FILE_LINK_STATUS.pushBlocked,
    );
  });

  test("a document whose current version holds no file is refused before any Graph call", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId } = await currentDocumentFile(fixture, entityId);
    await testDb.delete(fields).where(eq(fields.entityVersionId, versionId));

    const refusal = refusalOf(await push(entityId));

    expect(refusal.status).toBe(409);
    expect(refusal.body).toMatchObject({
      code: SHAREPOINT_REFUSAL_CODE.noFileContent,
    });
    expect(graph.requests).toEqual([]);
    expect(await attemptsOf(entityId)).toEqual([]);
  });

  test("a pushed document whose file then moved on is not reported in sync", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    await push(entityId);
    // The file changed after the push, and the background check saw it.
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
    await testDb
      .update(sharepointFileLinks)
      .set({
        status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
        seenEtag: TAGS.edited.eTag,
        seenAt: new Date(testClock.now()),
      })
      .where(eq(sharepointFileLinks.entityId, entityId));

    const refusal = refusalOf(await push(entityId));

    expect(refusal.body).toMatchObject({
      code: SHAREPOINT_REFUSAL_CODE.remoteChanged,
    });
    expect(uploadSessions()).toBe(1);
    // SharePoint took the pushed version, so replacing it opens no conflict.
    expect(await conflictsOf(entityId)).toEqual([]);
  });

  test("a file only renamed in SharePoint takes the version after the pull finds its content unchanged", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId } = await currentDocumentFile(fixture, entityId);
    const renamed = { eTag: '"{7A3C},3"', cTag: TAGS.original.cTag };
    graph.put(DRIVE_ID, ITEM_ID, renamed);

    expect(await push(entityId)).toMatchObject({
      result: "pushed",
      link: { status: SHAREPOINT_FILE_LINK_STATUS.inSync },
    });

    expect(graph.writes()).toBe(1);
    expect(await versionIdsOf(entityId)).toEqual([versionId]);
    expect(await storedLink(entityId)).toMatchObject({
      syncedVersionId: versionId,
    });
    expect(await conflictsOf(entityId)).toEqual([
      {
        localVersionId: versionId,
        remoteVersionId: null,
        userId: ids.userA1,
        reason: "remote_changed",
        status: "resolved",
        resolution: "pushed",
      },
    ]);
  });

  test("a file only renamed in SharePoint while a collaboration room edits the document takes the version", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId } = await currentDocumentFile(fixture, entityId);
    await openCollabRoom(fixture, entityId);
    graph.put(DRIVE_ID, ITEM_ID, TAGS.renamed);

    expect(await push(entityId)).toMatchObject({
      result: "pushed",
      link: { status: SHAREPOINT_FILE_LINK_STATUS.inSync },
    });

    expect(graph.writes()).toBe(1);
    expect(await versionIdsOf(entityId)).toEqual([versionId]);
    expect(await storedLink(entityId)).toMatchObject({
      syncedVersionId: versionId,
    });
  });

  test("a locked file blocks the push and keeps a conflict; once it is closed the push writes it and resolves the conflict", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId } = await currentDocumentFile(fixture, entityId);
    graph.refuseItem(DRIVE_ID, ITEM_ID, { status: 423 });

    const refusal = refusalOf(await push(entityId));

    expect(refusal.status).toBe(409);
    expect(refusal.body).toMatchObject({
      code: SHAREPOINT_REFUSAL_CODE.remoteLocked,
    });
    expect((await storedLink(entityId)).status).toBe(
      SHAREPOINT_FILE_LINK_STATUS.pushBlocked,
    );
    expect(await conflictsOf(entityId)).toMatchObject([
      {
        localVersionId: versionId,
        remoteVersionId: null,
        reason: "remote_locked",
        status: "open",
      },
    ]);

    // Refused again while still locked: the same conflict.
    refusalOf(await push(entityId));
    expect(await conflictsOf(entityId)).toHaveLength(1);

    graph.refuseItem(DRIVE_ID, ITEM_ID, null);
    expect(await push(entityId)).toMatchObject({
      result: "pushed",
      link: { status: SHAREPOINT_FILE_LINK_STATUS.inSync },
    });
    expect(await conflictsOf(entityId)).toMatchObject([
      { status: "resolved", resolution: "pushed" },
    ]);
  });

  test("a version pushed while an older one waits leaves that one's conflict open against it", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId: waitingVersionId } = await currentDocumentFile(
      fixture,
      entityId,
    );
    graph.refuseItem(DRIVE_ID, ITEM_ID, { status: 423 });
    refusalOf(await push(entityId));
    graph.refuseItem(DRIVE_ID, ITEM_ID, null);
    await writeLocalVersion(fixture, entityId);
    const { versionId: pushedVersionId } = await currentDocumentFile(
      fixture,
      entityId,
    );

    expect(await push(entityId)).toMatchObject({ result: "pushed" });

    // SharePoint never took the older version: it is still to decide.
    expect(await conflictsOf(entityId)).toEqual([
      {
        localVersionId: waitingVersionId,
        remoteVersionId: pushedVersionId,
        userId: ids.userA1,
        reason: "remote_changed",
        status: "open",
        resolution: null,
      },
    ]);
  });

  test("a waiting conflict decided as the push lands records no change it did not make", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    graph.refuseItem(DRIVE_ID, ITEM_ID, { status: 423 });
    refusalOf(await push(entityId));
    graph.refuseItem(DRIVE_ID, ITEM_ID, null);
    await writeLocalVersion(fixture, entityId);
    // As a decision committed between the push's read and its update: the
    // update finds the conflict no longer open and leaves it.
    await testDb.execute(
      sql`CREATE FUNCTION test_skip_conflict_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.remote_version_id IS DISTINCT FROM OLD.remote_version_id THEN RETURN NULL; END IF; RETURN NEW; END $$`,
    );
    await testDb.execute(
      sql`CREATE TRIGGER test_skip_conflict_update BEFORE UPDATE ON sharepoint_sync_conflicts FOR EACH ROW EXECUTE FUNCTION test_skip_conflict_update()`,
    );
    const recordedBefore = events.length;
    try {
      expect(await push(entityId)).toMatchObject({ result: "pushed" });
    } finally {
      await testDb.execute(
        sql`DROP TRIGGER IF EXISTS test_skip_conflict_update ON sharepoint_sync_conflicts`,
      );
      await testDb.execute(
        sql`DROP FUNCTION IF EXISTS test_skip_conflict_update()`,
      );
    }

    expect(
      events.slice(recordedBefore).map(({ metadata }) => metadata?.operation),
    ).not.toContain("sharepoint_sync_conflict_recorded");
    expect(await conflictsOf(entityId)).toMatchObject([
      { remoteVersionId: null, status: "open" },
    ]);
  });

  test("a link switched to a snapshot as the refusal commits takes no pull", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId } = await currentDocumentFile(fixture, entityId);
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
    await testDb.execute(
      sql`CREATE FUNCTION test_snapshot_on_conflict() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN UPDATE sharepoint_file_links SET mode = 'snapshot', sync_user_id = NULL, next_check_at = NULL, status = 'in_sync', seen_etag = NULL, seen_at = NULL, observed_at = NULL, failure_code = NULL, generation = generation + 1 WHERE id = NEW.link_id; RETURN NULL; END $$`,
    );
    await testDb.execute(
      sql`CREATE TRIGGER test_snapshot_on_conflict AFTER INSERT ON sharepoint_sync_conflicts FOR EACH ROW EXECUTE FUNCTION test_snapshot_on_conflict()`,
    );
    try {
      expect(await push(entityId)).toMatchObject({ result: "superseded" });
    } finally {
      await testDb.execute(
        sql`DROP TRIGGER IF EXISTS test_snapshot_on_conflict ON sharepoint_sync_conflicts`,
      );
      await testDb.execute(
        sql`DROP FUNCTION IF EXISTS test_snapshot_on_conflict()`,
      );
    }
    expect(await versionIdsOf(entityId)).toEqual([versionId]);
  });

  test("a link replaced as the refusal commits takes no pull", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId } = await currentDocumentFile(fixture, entityId);
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
    // Unlinking and linking the file again: the same file, another link.
    await testDb.execute(
      sql`CREATE FUNCTION test_relink_on_conflict() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ DECLARE copy sharepoint_file_links; BEGIN SELECT * INTO copy FROM sharepoint_file_links WHERE id = NEW.link_id; DELETE FROM sharepoint_file_links WHERE id = NEW.link_id; copy.id := gen_random_uuid(); INSERT INTO sharepoint_file_links SELECT (copy).*; RETURN NULL; END $$`,
    );
    await testDb.execute(
      sql`CREATE TRIGGER test_relink_on_conflict AFTER INSERT ON sharepoint_sync_conflicts FOR EACH ROW EXECUTE FUNCTION test_relink_on_conflict()`,
    );
    try {
      expect(await push(entityId)).toMatchObject({ result: "superseded" });
    } finally {
      await testDb.execute(
        sql`DROP TRIGGER IF EXISTS test_relink_on_conflict ON sharepoint_sync_conflicts`,
      );
      await testDb.execute(
        sql`DROP FUNCTION IF EXISTS test_relink_on_conflict()`,
      );
    }
    expect(await versionIdsOf(entityId)).toEqual([versionId]);
  });

  test("a link removed as the refusal commits takes no pull and answers superseded with no link", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId } = await currentDocumentFile(fixture, entityId);
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
    await testDb.execute(
      sql`CREATE FUNCTION test_unlink_on_conflict() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN DELETE FROM sharepoint_file_links WHERE id = NEW.link_id; RETURN NULL; END $$`,
    );
    await testDb.execute(
      sql`CREATE TRIGGER test_unlink_on_conflict AFTER INSERT ON sharepoint_sync_conflicts FOR EACH ROW EXECUTE FUNCTION test_unlink_on_conflict()`,
    );
    try {
      expect(await push(entityId)).toEqual({
        result: "superseded",
        link: null,
      });
    } finally {
      await testDb.execute(
        sql`DROP TRIGGER IF EXISTS test_unlink_on_conflict ON sharepoint_sync_conflicts`,
      );
      await testDb.execute(
        sql`DROP FUNCTION IF EXISTS test_unlink_on_conflict()`,
      );
    }
    expect(await versionIdsOf(entityId)).toEqual([versionId]);
  });

  test("a link switched to a snapshot while SharePoint's file is pulled keeps the document and answers superseded", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId } = await currentDocumentFile(fixture, entityId);
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
    graph.beforeNextDownload(async () => {
      await testDb.execute(
        sql`UPDATE sharepoint_file_links SET mode = 'snapshot', sync_user_id = NULL, next_check_at = NULL, status = 'in_sync', seen_etag = NULL, seen_at = NULL, observed_at = NULL, failure_code = NULL, generation = generation + 1 WHERE entity_id = ${entityId}`,
      );
    });

    expect(await push(entityId)).toMatchObject({
      result: "superseded",
      link: { mode: SHAREPOINT_FILE_LINK_MODE.snapshot },
    });
    expect(await versionIdsOf(entityId)).toEqual([versionId]);
  });

  test("a locked file changed meanwhile turns the retry into a changed-file conflict", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId: refusedVersionId } = await currentDocumentFile(
      fixture,
      entityId,
    );
    graph.refuseItem(DRIVE_ID, ITEM_ID, { status: 423 });
    refusalOf(await push(entityId));
    graph.refuseItem(DRIVE_ID, ITEM_ID, null);
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);

    const refusal = refusalOf(await push(entityId));

    expect(refusal.body).toMatchObject({
      code: SHAREPOINT_REFUSAL_CODE.remoteChanged,
    });
    const { versionId: pulledVersionId } = await currentDocumentFile(
      fixture,
      entityId,
    );
    expect(await conflictsOf(entityId)).toEqual([
      {
        localVersionId: refusedVersionId,
        remoteVersionId: pulledVersionId,
        userId: ids.userA1,
        reason: "remote_changed",
        status: "open",
        resolution: null,
      },
    ]);
    expect(graph.writes()).toBe(0);
  });

  test("a version whose conflict was decided gets no second one while the file stays locked; a new version gets its own", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId: decidedVersionId } = await currentDocumentFile(
      fixture,
      entityId,
    );
    graph.refuseItem(DRIVE_ID, ITEM_ID, { status: 423 });
    refusalOf(await push(entityId));
    await dismissConflictOf(entityId);
    events = [];

    expect(refusalOf(await push(entityId)).body).toMatchObject({
      code: SHAREPOINT_REFUSAL_CODE.remoteLocked,
    });
    expect(await conflictsOf(entityId)).toMatchObject([
      {
        localVersionId: decidedVersionId,
        status: "resolved",
        resolution: "dismissed",
      },
    ]);
    expect(operations()).not.toContain("sharepoint_sync_conflict_recorded");

    await writeLocalVersion(fixture, entityId);
    const { versionId: newVersionId } = await currentDocumentFile(
      fixture,
      entityId,
    );
    refusalOf(await push(entityId));
    const conflicts = await conflictsOf(entityId);
    expect(conflicts).toHaveLength(2);
    expect(conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          localVersionId: decidedVersionId,
          status: "resolved",
        }),
        expect.objectContaining({
          localVersionId: newVersionId,
          reason: "remote_locked",
          status: "open",
        }),
      ]),
    );
  });

  test("a version whose conflict was decided is not asked about again when its file changed meanwhile", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId: decidedVersionId } = await currentDocumentFile(
      fixture,
      entityId,
    );
    graph.refuseItem(DRIVE_ID, ITEM_ID, { status: 423 });
    refusalOf(await push(entityId));
    await dismissConflictOf(entityId);
    graph.refuseItem(DRIVE_ID, ITEM_ID, null);
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
    events = [];

    const refusal = refusalOf(await push(entityId));

    expect(refusal.body).toMatchObject({
      code: SHAREPOINT_REFUSAL_CODE.remoteChanged,
    });
    expect(await versionIdsOf(entityId)).toHaveLength(2);
    expect(await conflictsOf(entityId)).toMatchObject([
      {
        localVersionId: decidedVersionId,
        remoteVersionId: null,
        status: "resolved",
        resolution: "dismissed",
      },
    ]);
    expect(operations()).not.toContain("sharepoint_sync_conflict_recorded");
    expect(graph.writes()).toBe(0);
  });

  test("a file open in an editor refuses every push as locked, and is written once closed", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    graph.lock(DRIVE_ID, ITEM_ID, true);

    const first = refusalOf(await push(entityId));
    const second = refusalOf(await push(entityId));

    expect(first.body).toMatchObject({
      code: SHAREPOINT_REFUSAL_CODE.remoteLocked,
    });
    expect(second.body).toMatchObject({
      code: SHAREPOINT_REFUSAL_CODE.remoteLocked,
    });
    expect(graph.openSessions()).toBe(0);

    graph.lock(DRIVE_ID, ITEM_ID, false);
    expect(await push(entityId)).toMatchObject({ result: "pushed" });
  });

  test("a full library refuses the write and leaves the link as it was", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    graph.refuseItem(DRIVE_ID, ITEM_ID, { status: 507 });
    const before = await storedLink(entityId);

    const refusal = refusalOf(await push(entityId));

    expect(refusal.body).toMatchObject({
      code: SHAREPOINT_REFUSAL_CODE.quotaExceeded,
    });
    expect(await storedLink(entityId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      syncedVersionId: before.syncedVersionId,
    });
  });

  test("without its connection it answers so and settles its attempt; connected again it writes", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const before = await storedLink(entityId);

    const refusal = refusalOf(
      await push(entityId, { fetch: graphWithoutConnection() }),
    );

    expect(refusal).toMatchObject({
      status: 404,
      body: { code: SHAREPOINT_REFUSAL_CODE.notConnected },
    });
    expect(await attemptsOf(entityId)).toEqual([
      {
        status: SHAREPOINT_PUSH_ATTEMPT_STATUS.refused,
        baseEtag: TAGS.original.eTag,
        pushedEtag: null,
        errorCode: SHAREPOINT_WRITE_REFUSAL.upstream,
      },
    ]);
    expect(await storedLink(entityId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      syncedVersionId: before.syncedVersionId,
      remoteEtag: before.remoteEtag,
    });

    await connectSharepointMember(fixture, ids.userA1);
    await grantWrite();
    expect(await push(entityId)).toMatchObject({ result: "pushed" });
    expect(graph.writes()).toBe(1);
  });

  test("two pushes at once write the file once", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();

    const answers = await Promise.all([push(entityId), push(entityId)]);

    expect(uploadSessions()).toBe(1);
    expect(
      answers.filter(
        (answer) => "result" in answer && answer.result === "pushed",
      ),
    ).toHaveLength(1);
  });

  test("a push whose link moved meanwhile does not mark its version synced", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    // Another write moves the link while the bytes are on their way.
    const racing: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname.endsWith("/createUploadSession")) {
          await testDb
            .update(sharepointFileLinks)
            .set({ generation: sql`${sharepointFileLinks.generation} + 1` })
            .where(eq(sharepointFileLinks.entityId, entityId));
        }
        return await graph.fetch(input, init);
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    expect(await push(entityId, { fetch: racing })).toMatchObject({
      result: "superseded",
    });
    expect((await storedLink(entityId)).syncedVersionId).toBeNull();
    expect(await attemptsOf(entityId)).toMatchObject([
      { status: SHAREPOINT_PUSH_ATTEMPT_STATUS.committed },
    ]);
  });

  test("a check for changes while the push reads the file back leaves the push recorded", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId } = await currentDocumentFile(fixture, entityId);
    // The check runs between the commit answer and the read-back's download.
    let committed = false;
    graph.afterNextCommit(() => {
      committed = true;
    });
    const checks: unknown[] = [];
    const checking: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (committed && url.pathname.endsWith("/content")) {
          committed = false;
          checks.push(await checkForChangesCall(entityId));
        }
        return await graph.fetch(input, init);
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    expect(await push(entityId, { fetch: checking })).toMatchObject({
      result: "pushed",
    });
    expect(checks).toMatchObject([{ result: "in_sync" }]);
    expect((await storedLink(entityId)).syncedVersionId).toBe(versionId);
    expect(await push(entityId)).toMatchObject({ result: "in_sync" });
    expect(graph.writes()).toBe(1);
  });

  test("a check for changes while the push uploads leaves the push recorded", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    const { versionId } = await currentDocumentFile(fixture, entityId);
    // The check runs while the bytes are on their way, before the commit:
    // SharePoint still holds the file the link last recorded.
    let uploading = true;
    const checks: unknown[] = [];
    const checking: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (uploading && url.pathname.startsWith("/upload/")) {
          uploading = false;
          checks.push(await checkForChangesCall(entityId));
        }
        return await graph.fetch(input, init);
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    expect(await push(entityId, { fetch: checking })).toMatchObject({
      result: "pushed",
    });
    expect(checks).toMatchObject([{ result: "superseded" }]);
    expect((await storedLink(entityId)).syncedVersionId).toBe(versionId);
    expect(await push(entityId)).toMatchObject({ result: "in_sync" });
    expect(graph.writes()).toBe(1);
  });
});

describe("a file SharePoint stores with other bytes than it was sent", () => {
  /** A pushed document whose file SharePoint rewrote, as it does Office files. */
  const pushRewritten = async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    graph.rewriteUploads(DRIVE_ID, ITEM_ID);
    expect(await push(entityId)).toMatchObject({ result: "pushed" });
    const pushed = await currentDocumentFile(fixture, entityId);
    expect(
      sameBytes(
        graph.item(DRIVE_ID, ITEM_ID).bytes,
        fakeGraphBytes(TAGS.original.cTag),
      ),
    ).toBe(false);
    return { entityId, pushed: pushed.versionId };
  };

  test("a check during read-back preserves a newer local edit when SharePoint rewrites the upload", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    graph.rewriteUploads(DRIVE_ID, ITEM_ID);
    const checks: unknown[] = [];
    const saves: SafeId<"entityVersion">[] = [];
    graph.afterNextCommit(() => {
      graph.beforeNextDownload(async () => {
        saves.push(
          (await writeLocalVersion(fixture, entityId)).entityVersionId,
        );
        checks.push(await checkForChangesCall(entityId));
      });
    });
    expect(await push(entityId)).toMatchObject({ result: "pushed" });
    expect(checks).toMatchObject([{ result: "in_sync" }]);
    expect(await documentVersionCount(fixture, entityId)).toBe(2);
    expect(saves).toEqual([
      (await currentDocumentFile(fixture, entityId)).versionId,
    ]);
    expect(await conflictsOf(entityId)).toEqual([]);
  });

  test("a check for changes after the push takes nothing back", async () => {
    const { entityId, pushed } = await pushRewritten();
    const versions = await documentVersionCount(fixture, entityId);

    expect(await checkForChanges(entityId)).toMatchObject({
      result: "in_sync",
    });
    expect(await documentVersionCount(fixture, entityId)).toBe(versions);
    expect((await currentDocumentFile(fixture, entityId)).versionId).toBe(
      pushed,
    );
  });

  test("a rename after the push takes nothing back", async () => {
    const { entityId, pushed } = await pushRewritten();
    const versions = await documentVersionCount(fixture, entityId);
    const stored = graph.item(DRIVE_ID, ITEM_ID);
    // A rename: a new ETag over the same content.
    graph.put(DRIVE_ID, ITEM_ID, {
      eTag: '"{7A3C},renamed"',
      cTag: stored.cTag,
      bytes: stored.bytes,
    });

    expect(await checkForChanges(entityId)).toMatchObject({
      result: "in_sync",
    });
    expect(await documentVersionCount(fixture, entityId)).toBe(versions);
    expect((await currentDocumentFile(fixture, entityId)).versionId).toBe(
      pushed,
    );
  });

  test("a version saved after the push is not set against SharePoint's copy of the push", async () => {
    const { entityId } = await pushRewritten();
    await writeLocalVersion(fixture, entityId);
    const saved = await currentDocumentFile(fixture, entityId);
    const versions = await documentVersionCount(fixture, entityId);

    // Taking SharePoint's copy here would replace the saved version and
    // open a conflict against the member's own push.
    expect(await checkForChanges(entityId)).toMatchObject({
      result: "in_sync",
    });
    expect(await documentVersionCount(fixture, entityId)).toBe(versions);
    expect((await currentDocumentFile(fixture, entityId)).versionId).toBe(
      saved.versionId,
    );
    expect(await conflictsOf(entityId)).toEqual([]);
  });

  test("a write by someone else right after the commit is taken at the next check", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    graph.rewriteUploads(DRIVE_ID, ITEM_ID);
    graph.afterNextCommit(() => {
      graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
    });

    expect(await push(entityId)).toMatchObject({ result: "pushed" });
    expect(await documentVersionCount(fixture, entityId)).toBe(1);

    expect(await checkForChanges(entityId)).toMatchObject({
      result: "pulled",
    });
    expect(await documentVersionCount(fixture, entityId)).toBe(2);
    expect((await storedLink(entityId)).remoteEtag).toBe(TAGS.edited.eTag);
  });

  test("a stored hash the database refuses leaves the push answered as pushed", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    graph.rewriteUploads(DRIVE_ID, ITEM_ID);
    const { versionId } = await currentDocumentFile(fixture, entityId);
    // Refuses only the hash update after the settlement: it keeps the tags
    // the settlement recorded.
    try {
      await testDb.execute(
        sql`CREATE FUNCTION test_refuse_stored_hash() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'stored hash refused'; END $$`,
      );
      await testDb.execute(
        sql`CREATE TRIGGER test_refuse_stored_hash BEFORE UPDATE ON sharepoint_file_links FOR EACH ROW WHEN (NEW.remote_content_hash IS DISTINCT FROM OLD.remote_content_hash AND NEW.remote_etag = OLD.remote_etag) EXECUTE FUNCTION test_refuse_stored_hash()`,
      );

      expect(await push(entityId)).toMatchObject({ result: "pushed" });
    } finally {
      await testDb.execute(
        sql`DROP TRIGGER IF EXISTS test_refuse_stored_hash ON sharepoint_file_links`,
      );
      await testDb.execute(
        sql`DROP FUNCTION IF EXISTS test_refuse_stored_hash()`,
      );
    }
    expect((await storedLink(entityId)).syncedVersionId).toBe(versionId);
  });

  test("a later push refused during the read-back leaves the stored hash recorded", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    graph.rewriteUploads(DRIVE_ID, ITEM_ID);
    // Between the commit answer and the read-back, a newer version is saved
    // and its push is refused: the file is open in an editor.
    let committed = false;
    graph.afterNextCommit(() => {
      committed = true;
    });
    const refusals: unknown[] = [];
    const pushingAgain: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (committed && url.pathname.endsWith("/content")) {
          committed = false;
          await writeLocalVersion(fixture, entityId);
          graph.refuseItem(DRIVE_ID, ITEM_ID, { status: 423 });
          refusals.push(refusalOf(await pushCall(entityId)).body);
          graph.refuseItem(DRIVE_ID, ITEM_ID, null);
        }
        return await graph.fetch(input, init);
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    expect(await push(entityId, { fetch: pushingAgain })).toMatchObject({
      result: "pushed",
    });
    expect(refusals).toMatchObject([
      { code: SHAREPOINT_REFUSAL_CODE.remoteLocked },
    ]);
    const saved = await currentDocumentFile(fixture, entityId);
    const versions = await documentVersionCount(fixture, entityId);

    // The file holds the first push's bytes as SharePoint stored them, which
    // the link now recognises: the check takes nothing over the saved version.
    expect(await checkForChanges(entityId)).toMatchObject({
      result: "in_sync",
    });
    expect((await currentDocumentFile(fixture, entityId)).versionId).toBe(
      saved.versionId,
    );
    expect(await documentVersionCount(fixture, entityId)).toBe(versions);
  });

  test("a push that claims the link during the read-back still settles", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    graph.rewriteUploads(DRIVE_ID, ITEM_ID);
    // A second push claims the link and starts uploading before the first
    // records the stored hash, and commits after it.
    let committed = false;
    graph.afterNextCommit(() => {
      committed = true;
    });
    const uploading = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const started: { second?: Promise<unknown> } = {};
    const interleaving: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        const url = new URL(input instanceof Request ? input.url : input);
        const headers = new Headers(
          input instanceof Request ? input.headers : init?.headers,
        );
        if (committed && url.pathname.endsWith("/content")) {
          committed = false;
          await writeLocalVersion(fixture, entityId);
          started.second = pushCall(entityId);
        } else if (
          started.second !== undefined &&
          url.pathname.startsWith("/upload/")
        ) {
          uploading.resolve(undefined);
          await release.promise;
        } else if (
          started.second !== undefined &&
          headers.has("if-none-match")
        ) {
          await uploading.promise;
        }
        return await graph.fetch(input, init);
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    await withOutboundTestFetch(interleaving, async () => {
      expect(await pushCall(entityId)).toMatchObject({ result: "pushed" });
      // The first push recorded the file SharePoint stored for it while the
      // second was uploading.
      expect((await storedLink(entityId)).remoteContentHash).toBe(
        sha256Hex(graph.item(DRIVE_ID, ITEM_ID).bytes),
      );
      release.resolve(undefined);
      expect(await started.second).toMatchObject({ result: "pushed" });
    });
    expect((await storedLink(entityId)).remoteContentHash).toBe(
      sha256Hex(graph.item(DRIVE_ID, ITEM_ID).bytes),
    );
  });

  test("a stored file that cannot be read back still records the push", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    graph.rewriteUploads(DRIVE_ID, ITEM_ID);
    graph.refuseContent(DRIVE_ID, ITEM_ID, { status: 503 });

    expect(await push(entityId)).toMatchObject({
      result: "pushed",
      link: { status: SHAREPOINT_FILE_LINK_STATUS.inSync },
    });
    expect(graph.writes()).toBe(1);
    expect(await attemptsOf(entityId)).toMatchObject([
      { status: SHAREPOINT_PUSH_ATTEMPT_STATUS.committed },
    ]);
  });

  test("a lost commit answer recognised as the write records the stored file", async () => {
    const entityId = await seedUnpushedDocument();
    graph.rewriteUploads(DRIVE_ID, ITEM_ID);
    graph.failFragments({ type: "lose_answer" });

    const outcome = await pushWith(entityId, () => PUSH_ORIGIN.ours);

    expect(outcome).toEqual({ type: "pushed" });
    const versions = await documentVersionCount(fixture, entityId);
    expect(await checkForChanges(entityId)).toMatchObject({
      result: "in_sync",
    });
    expect(await documentVersionCount(fixture, entityId)).toBe(versions);
  });
});

describe("a write whose answer never came", () => {
  test("a lost commit answer is not claimed as the write until a rule recognises it", async () => {
    const entityId = await seedUnpushedDocument();
    graph.failFragments({ type: "lose_answer" });

    const outcome = await pushWith(entityId, recognisePushConservatively);

    expect(graph.writes()).toBe(1);
    expect(outcome).toMatchObject({ type: "refused" });
    expect((await storedLink(entityId)).status).toBe(
      SHAREPOINT_FILE_LINK_STATUS.pushRefused,
    );
  });

  test("a lost commit answer that a later refusal follows is still settled from the file", async () => {
    const entityId = await seedUnpushedDocument();
    graph.failFragments({ type: "lose_answer" });
    // Graph throttles the session started again, before its tag is checked.
    let throttled = 0;
    const throttleRestart: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.endsWith("/createUploadSession") && uploadSessions() > 0) {
          throttled += 1;
          return new Response(null, {
            status: 429,
            headers: { "retry-after": "30" },
          });
        }
        return await graph.fetch(input, init);
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    const outcome = await withOutboundTestFetch(
      throttleRestart,
      await pushCallWith(entityId, () => PUSH_ORIGIN.ours),
    );

    expect(throttled).toBe(1);
    expect(graph.writes()).toBe(1);
    expect(outcome).toEqual({ type: "pushed" });
    expect((await storedLink(entityId)).remoteEtag).toBe(
      graph.item(DRIVE_ID, ITEM_ID).eTag,
    );
  });

  test("a file that moved on before any byte was sent is not claimed as the write", async () => {
    const entityId = await seedUnpushedDocument();
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);

    const outcome = await pushWith(entityId, () => PUSH_ORIGIN.ours);

    expect(graph.writes()).toBe(0);
    expect(outcome).toMatchObject({
      type: "refused",
      refusal: { kind: SHAREPOINT_WRITE_REFUSAL.remoteChanged },
    });
    expect((await storedLink(entityId)).status).toBe(
      SHAREPOINT_FILE_LINK_STATUS.pushRefused,
    );
  });

  test("a lost commit answer recognised as the write settles the link on the file's tags", async () => {
    const entityId = await seedUnpushedDocument();
    graph.failFragments({ type: "lose_answer" });
    const { versionId } = await currentDocumentFile(fixture, entityId);

    const outcome = await pushWith(entityId, () => PUSH_ORIGIN.ours);

    expect(outcome).toEqual({ type: "pushed" });
    expect(graph.writes()).toBe(1);
    expect(await storedLink(entityId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      syncedVersionId: versionId,
      remoteEtag: graph.item(DRIVE_ID, ITEM_ID).eTag,
    });
  });

  /**
   * A started attempt for the current version, conditioned on the original
   * tags, last touched at `updatedAt`.
   */
  const seedStartedAttempt = async (
    entityId: SafeId<"entity">,
    updatedAt: Date,
  ) => {
    const link =
      (
        await testDb
          .select({ id: sharepointFileLinks.id })
          .from(sharepointFileLinks)
          .where(eq(sharepointFileLinks.entityId, entityId))
      ).at(0) ?? panic("The document has no link");
    const { versionId } = await currentDocumentFile(fixture, entityId);
    await testDb.insert(sharepointPushAttempts).values({
      id: createSafeId<"sharepointPushAttempt">(),
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      linkId: link.id,
      entityVersionId: versionId,
      baseEtag: TAGS.original.eTag,
      actorUserId: ids.userA1,
      updatedAt,
    });
  };
  const anHourAgo = () => new Date(testClock.now() - 60 * 60_000);

  test("after a crash before the upload, the next push writes the file", async () => {
    const entityId = await seedUnpushedDocument();
    await seedStartedAttempt(entityId, anHourAgo());

    const outcome = await pushWith(entityId, recognisePushConservatively);

    expect(outcome).toEqual({ type: "pushed" });
    expect(graph.writes()).toBe(1);
    expect(await attemptsOf(entityId)).toMatchObject([
      { status: SHAREPOINT_PUSH_ATTEMPT_STATUS.committed },
    ]);
  });

  test("a push that cannot settle an earlier attempt without its connection answers so", async () => {
    const entityId = await seedUnpushedDocument();
    await grantWrite();
    await seedStartedAttempt(entityId, anHourAgo());

    const refusal = refusalOf(
      await push(entityId, { fetch: graphWithoutConnection() }),
    );

    expect(refusal).toMatchObject({
      status: 404,
      body: { code: SHAREPOINT_REFUSAL_CODE.notConnected },
    });
    expect(await attemptsOf(entityId)).toMatchObject([
      { status: SHAREPOINT_PUSH_ATTEMPT_STATUS.started, errorCode: null },
    ]);

    await connectSharepointMember(fixture, ids.userA1);
    await grantWrite();
    expect(await push(entityId)).toMatchObject({ result: "pushed" });
    expect(graph.writes()).toBe(1);
  });

  test("after a crash past the upload, a recognised write converges without writing again", async () => {
    const entityId = await seedUnpushedDocument();
    await seedStartedAttempt(entityId, anHourAgo());
    // The crashed attempt's bytes landed: the file moved on from its base.
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
    const { versionId } = await currentDocumentFile(fixture, entityId);

    const outcome = await pushWith(entityId, () => PUSH_ORIGIN.ours);

    expect(outcome).toEqual({ type: "in_sync" });
    expect(uploadSessions()).toBe(0);
    expect(await storedLink(entityId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      syncedVersionId: versionId,
      remoteEtag: TAGS.edited.eTag,
    });
  });

  test("a delayed upload refusal leaves a restarted push free to commit", async () => {
    const entityId = await seedUnpushedDocument();
    const first = await pushCallWith(entityId, recognisePushConservatively);
    const outcomes = await replayDelayedRefusal({
      graph,
      first,
      async retry() {
        const replacement = await pushCallWith(
          entityId,
          recognisePushConservatively,
        );
        const [attempt] = await testDb
          .select({ startedAt: sharepointPushAttempts.updatedAt })
          .from(sharepointPushAttempts)
          .innerJoin(
            sharepointFileLinks,
            eq(sharepointFileLinks.id, sharepointPushAttempts.linkId),
          )
          .where(eq(sharepointFileLinks.entityId, entityId));
        if (!attempt) {
          return panic("The first push did not start");
        }
        return await replacement(
          new Date(attempt.startedAt.getTime() + 60 * 60_000),
        );
      },
    });
    expect(uploadSessions()).toBe(2);
    expect(graph.writes()).toBe(1);
    expect(
      await attemptsOf(entityId),
      JSON.stringify({ oracle: "sharepoint.push.claim-owner" }),
    ).toMatchObject([
      {
        status: SHAREPOINT_PUSH_ATTEMPT_STATUS.committed,
        pushedEtag: graph.item(DRIVE_ID, ITEM_ID).eTag,
      },
    ]);
    expect(outcomes.map(({ type }) => type)).toEqual(["superseded", "pushed"]);
    expect(await storedLink(entityId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: graph.item(DRIVE_ID, ITEM_ID).eTag,
    });
  });

  test("two pushes that find the same crashed attempt settle it once, and one writes the file", async () => {
    const entityId = await seedUnpushedDocument();
    await seedStartedAttempt(entityId, anHourAgo());
    const { versionId } = await currentDocumentFile(fixture, entityId);
    const calls = [
      await pushCallWith(entityId, recognisePushConservatively),
      await pushCallWith(entityId, recognisePushConservatively),
    ];
    // The second push to read the file waits until the first has settled the
    // attempt and started it again; the first then holds its bytes until the
    // second has answered.
    const waiter = () => {
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { release, released };
    };
    const restarted = waiter();
    const answered = waiter();
    let itemReads = 0;
    const staged: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (init?.method === "PUT") {
          await answered.released;
        } else if (url.pathname.endsWith("/createUploadSession")) {
          restarted.release();
        } else if (url.hostname === "graph.microsoft.com") {
          itemReads += 1;
          if (itemReads === 2) {
            await restarted.released;
          }
        }
        return await graph.fetch(input, init);
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    const outcomes = await withOutboundTestFetch(staged, async () => {
      const running = calls.map(async (call) => await call());
      const first = await Promise.race(running);
      answered.release();
      return { first, all: await Promise.all(running) };
    });

    expect(outcomes.first).toEqual({ type: "superseded" });
    expect(outcomes.all.map(({ type }) => type).toSorted()).toEqual([
      "pushed",
      "superseded",
    ]);
    expect(graph.writes()).toBe(1);
    expect(await attemptsOf(entityId)).toMatchObject([
      { status: SHAREPOINT_PUSH_ATTEMPT_STATUS.committed },
    ]);
    expect(await storedLink(entityId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      syncedVersionId: versionId,
    });
  });

  test("a check for changes after a crashed push's lease takes SharePoint's file", async () => {
    const entityId = await seedUnpushedDocument();
    await seedStartedAttempt(entityId, anHourAgo());
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);

    expect(await checkForChanges(entityId)).toMatchObject({
      result: "pulled",
    });
  });

  test("a push while another is still uploading writes nothing", async () => {
    const entityId = await seedUnpushedDocument();
    await seedStartedAttempt(entityId, new Date(testClock.now()));

    const outcome = await pushWith(entityId, () => PUSH_ORIGIN.ours);

    expect(outcome).toEqual({ type: "superseded" });
    expect(graph.requests).toEqual([]);
  });
});
