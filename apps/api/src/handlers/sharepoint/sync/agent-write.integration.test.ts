/**
 * Automatic edits of a linked document against a real (PGlite) database,
 * object storage and a fake Graph: SharePoint takes the edit first, or
 * nothing is written on either side.
 */
import { panic, Result } from "better-result";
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
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_CONFLICT_REASON,
  SHAREPOINT_SYNC_CONFLICT_STATUS,
  type SharepointFileLinkMode,
} from "@stll/api-contract/sharepoint";
import {
  WORKSPACE_STATUS,
  type WorkspaceStatus,
} from "@stll/api-contract/workspace-status";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import {
  entities,
  entityVersions,
  fields,
  folioCollabRooms,
  organizationSettings,
  sharepointConnections,
  sharepointFileLinks,
  sharepointSyncConflicts,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import { readDocumentLink } from "@/api/handlers/sharepoint/file-links";
import {
  clearLinkedAgentWrite,
  refreshLinkedDocumentBeforeAgentEdit,
} from "@/api/handlers/sharepoint/sync/agent-write";
import {
  PULL_OUTCOME,
  pullLink,
} from "@/api/handlers/sharepoint/sync/pull-link";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import { delegatedReadScopes } from "@/api/lib/auth/microsoft365/capabilities";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { requireCurrentActiveWorkspaceMemberPermission } from "@/api/lib/db/member-authority";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { documentFileName } from "@/api/lib/entities/document-file-name";
import { createEntityVersionFromBuffer } from "@/api/lib/entity-versions/create-entity-version-from-buffer";
import { readCurrentFileField } from "@/api/lib/entity-versions/current-file-field";
import {
  AGENT_EDIT_REFRESH,
  LINKED_WRITE_CLEARANCE,
  type LinkedWriteClearance,
  LinkedWriteRefusedError,
} from "@/api/lib/entity-versions/linked-write";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import {
  createFakeGraph,
  FAKE_GRAPH_REQUEST,
  type FakeGraph,
  fakeGraphBytes,
} from "@/api/tests/helpers/fake-graph";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  testGraphAccess,
  withOutboundTestFetch,
} from "@/api/tests/helpers/outbound-test-fetch";
import { executeRowsSafeDb } from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  connectSharepointMember,
  currentDocumentFile,
  documentVersionCount,
  importSharepointDocument,
  openCollabRoom,
  openDesktopEditSession,
  SHAREPOINT_TEST_ACCESS_TOKEN,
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
const testClock = createTestClock();
let testDb: TestDatabase;
let ids: TestIds;
let fixture: { testDb: TestDatabase; ids: TestIds };
const s3 = startFakeS3();

const DRIVE_ID = "b!engagementLetters";
const ITEM_ID = "01LETTER";
/** What an automatic edit calls its file; the document has another name. */
const SUBMITTED_FILE_NAME = "Automatic edit.txt";
const TAGS = {
  original: { eTag: '"{7A3C},1"', cTag: '"c:{7A3C},1"' },
  edited: { eTag: '"{7A3C},2"', cTag: '"c:{7A3C},2"' },
  newer: { eTag: '"{7A3C},3"', cTag: '"c:{7A3C},3"' },
} as const;
const WRITE_SCOPE = "https://graph.microsoft.com/Files.ReadWrite.All";
const GRAPH_ACCESS = testGraphAccess(SHAREPOINT_TEST_ACCESS_TOKEN);
const EDITED = new TextEncoder().encode("Revised by an automatic edit.");

let graph: FakeGraph;
let events: AuditEvent[];
const documents: SafeId<"entity">[] = [];

const recordAuditEvent: AuditRecorder = async (_tx, event) => {
  events.push(...(Array.isArray(event) ? event : [event]));
  await Promise.resolve();
};

const operations = () =>
  events.map(({ metadata }) => metadata?.operation).filter(Boolean);

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

/** A linked document in matter A1 whose file holds its current version. */
const seedDocument = async (
  mode: SharepointFileLinkMode = SHAREPOINT_FILE_LINK_MODE.synced,
): Promise<SafeId<"entity">> => {
  graph.put(DRIVE_ID, ITEM_ID, TAGS.original);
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

/** Member A1 writing from a matter, matter A1 unless given. */
const writer = (workspaceId: SafeId<"workspace"> = ids.wsA1) => ({
  safeDb: executeRowsSafeDb(
    createSafeDb(testDb, [workspaceId], ids.orgA, ids.userA1),
  ),
  authority: CALLER_AUTHORIZED,
  organizationId: ids.orgA,
  workspaceId,
  userId: ids.userA1,
  recordAuditEvent,
});

/** The document's file field in its current version. */
const fileTarget = async (entityId: SafeId<"entity">) => {
  const { versionId, propertyId } = await currentDocumentFile(
    fixture,
    entityId,
  );
  const field =
    (
      await testDb
        .select({ id: fields.id })
        .from(fields)
        .where(
          and(
            eq(fields.entityVersionId, versionId),
            eq(fields.propertyId, propertyId),
          ),
        )
    ).at(0) ?? panic("The document's version holds no file field");
  return { versionId, propertyId, fieldId: field.id };
};

const clear = async (
  entityId: SafeId<"entity">,
  workspaceId: SafeId<"workspace"> = ids.wsA1,
  bytes: Uint8Array = EDITED,
) => {
  const { versionId, propertyId } = await fileTarget(entityId);
  return await withOutboundTestFetch(
    graph.fetch,
    async () =>
      await clearLinkedAgentWrite({
        writer: writer(workspaceId),
        entityId,
        expectedCurrentVersionId: versionId,
        filePropertyId: propertyId,
        bytes,
        now: new Date(testClock.now()),
      }),
  );
};

/** The version writer, as an automatic edit calls it after its clearance. */
const writeVersion = async (
  entityId: SafeId<"entity">,
  linkedWrite: LinkedWriteClearance,
  workspaceId: SafeId<"workspace"> = ids.wsA1,
) => {
  const { versionId, propertyId, fieldId } = await fileTarget(entityId);
  return await createEntityVersionFromBuffer({
    authority: CALLER_AUTHORIZED,
    safeDb: writer(workspaceId).safeDb,
    organizationId: ids.orgA,
    workspaceId,
    entityId,
    userId: ids.userA1,
    recordAuditEvent,
    buffer: EDITED.slice().buffer,
    fileName: SUBMITTED_FILE_NAME,
    mimeType: "text/plain",
    encryption: serverBuiltFileEncryption(),
    source: null,
    writePolicy: {
      type: "automatic-docx-edit",
      expectedCurrentVersionId: versionId,
      filePropertyId: propertyId,
      replacedFileFieldId: fieldId,
      linkedWrite,
    },
  });
};

/** An automatic edit end to end: the clearance, then the version. */
const automaticEdit = async (
  entityId: SafeId<"entity">,
  workspaceId: SafeId<"workspace"> = ids.wsA1,
) => {
  const cleared = await clear(entityId, workspaceId);
  if (Result.isError(cleared)) {
    return { type: "refused", error: cleared.error } as const;
  }
  const written = await writeVersion(entityId, cleared.value, workspaceId);
  return Result.isError(written)
    ? ({ type: "write-failed", error: written.error } as const)
    : ({ type: "written", version: written.value } as const);
};

const refusalOf = (outcome: Awaited<ReturnType<typeof automaticEdit>>) => {
  if (
    outcome.type !== "refused" ||
    !LinkedWriteRefusedError.is(outcome.error)
  ) {
    return panic("The edit should have been refused", { outcome });
  }
  return outcome.error.refusal;
};

const storedLink = async (entityId: SafeId<"entity">) =>
  (
    await testDb
      .select({
        id: sharepointFileLinks.id,
        status: sharepointFileLinks.status,
        syncedVersionId: sharepointFileLinks.syncedVersionId,
        remoteEtag: sharepointFileLinks.remoteEtag,
        remoteContentHash: sharepointFileLinks.remoteContentHash,
        generation: sharepointFileLinks.generation,
      })
      .from(sharepointFileLinks)
      .where(eq(sharepointFileLinks.entityId, entityId))
  ).at(0) ?? panic("The document has no link");

const setMatterStatus = async (status: WorkspaceStatus) => {
  await testDb
    .update(workspaces)
    .set({ status })
    .where(eq(workspaces.id, ids.wsA1));
};

/** SHA-256 of the file each version of the document holds. */
const versionFileHashes = async (entityId: SafeId<"entity">) =>
  (
    await testDb
      .select({ hash: sql<string>`${fields.content}->>'sha256Hex'` })
      .from(fields)
      .innerJoin(entityVersions, eq(entityVersions.id, fields.entityVersionId))
      .where(
        and(
          eq(entityVersions.entityId, entityId),
          sql`${fields.content}->>'type' = 'file'`,
        ),
      )
  ).map(({ hash }) => hash);

/** SHA-256 of the file the document's current version holds. */
const currentFileHash = async (entityId: SafeId<"entity">) => {
  const { fieldId } = await fileTarget(entityId);
  return (
    await testDb
      .select({ hash: sql<string>`${fields.content}->>'sha256Hex'` })
      .from(fields)
      .where(eq(fields.id, fieldId))
  ).at(0)?.hash;
};

/** The pull the background check makes of the document's link. */
const pullForCheck = async (entityId: SafeId<"entity">) => {
  const link =
    (
      await writer().safeDb(
        async (tx) =>
          await readDocumentLink(tx, { workspaceId: ids.wsA1, entityId }),
      )
    ).unwrap() ?? panic("The document has no link");
  return await withOutboundTestFetch(
    graph.fetch,
    async () =>
      await pullLink({
        graphAccess: GRAPH_ACCESS,
        link,
        writer: writer(),
        trigger: { type: "refresh" },
        now: new Date(testClock.now()),
      }),
  );
};

const conflictRows = async (entityId: SafeId<"entity">) =>
  await testDb
    .select()
    .from(sharepointSyncConflicts)
    .where(eq(sharepointSyncConflicts.entityId, entityId));

/**
 * A member's push SharePoint refused, then SharePoint's file pulled over
 * the refused version: the conflict waits for a member's decision while
 * the link is back in sync.
 */
const seedMemberConflict = async () => {
  const entityId = await seedDocument();
  await grantWrite();
  const refused = await currentDocumentFile(fixture, entityId);
  graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
  expect((await pullForCheck(entityId)).unwrap()).toMatchObject({
    type: PULL_OUTCOME.pulled,
  });
  const remote = await currentDocumentFile(fixture, entityId);
  const link = await storedLink(entityId);
  await testDb.insert(sharepointSyncConflicts).values({
    id: createSafeId<"sharepointSyncConflict">(),
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    linkId: link.id,
    entityId,
    localVersionId: refused.versionId,
    remoteVersionId: remote.versionId,
    userId: ids.userA1,
    reason: SHAREPOINT_SYNC_CONFLICT_REASON.remoteChanged,
  });
  expect(link).toMatchObject({
    status: SHAREPOINT_FILE_LINK_STATUS.inSync,
    syncedVersionId: remote.versionId,
  });
  graph.requests.length = 0;
  return entityId;
};

const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  left.byteLength === right.byteLength &&
  left.every((byte, index) => byte === right[index]);

const storesTheEdit = () =>
  [...s3.objects.values()].some(({ bytes }) => sameBytes(bytes, EDITED));

const uploadSessions = () =>
  graph.requests.filter(
    ({ kind }) => kind === FAKE_GRAPH_REQUEST.uploadSession,
  );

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
  s3.objects.clear();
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
    .set({ sharepointFileWriteEnabled: false })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  s3.stop();
  await releaseRlsFixture();
});

describe("an automatic edit of a linked document", () => {
  test("a snapshot link clears without Graph; the version alone records the edit", async () => {
    const entityId = await seedDocument(SHAREPOINT_FILE_LINK_MODE.snapshot);
    const before = await storedLink(entityId);

    const outcome = await automaticEdit(entityId);

    expect(outcome.type).toBe("written");
    expect(graph.requests).toEqual([]);
    expect(await storedLink(entityId)).toEqual(before);
    expect(await versionFileHashes(entityId)).toContain(sha256Hex(EDITED));
    const document = await testDb.query.entities.findFirst({
      where: { id: { eq: entityId } },
      columns: { name: true },
    });
    const documentName =
      document?.name ?? panic("The edited document is missing");
    expect(documentName).not.toBe(SUBMITTED_FILE_NAME);
    expect(outcome).toMatchObject({
      version: { fileName: String(documentFileName(documentName, ".txt")) },
    });
  });

  test("SharePoint takes the edit first; the version and the link commit together", async () => {
    const entityId = await seedDocument();
    await grantWrite();
    const versionsBefore = await documentVersionCount(fixture, entityId);

    const outcome = await automaticEdit(entityId);

    const version =
      outcome.type === "written"
        ? outcome.version
        : panic("The edit should have been written", { outcome });
    const item = graph.item(DRIVE_ID, ITEM_ID);
    expect(sameBytes(item.bytes, EDITED)).toBe(true);
    expect(uploadSessions()).toMatchObject([{ ifMatch: TAGS.original.eTag }]);
    expect(await documentVersionCount(fixture, entityId)).toBe(
      (versionsBefore ?? 0) + 1,
    );
    expect(await storedLink(entityId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      syncedVersionId: version.entityVersionId,
      remoteEtag: item.eTag,
      remoteContentHash: sha256Hex(EDITED),
    });
    expect(storesTheEdit()).toBe(true);
    expect(operations()).toEqual(
      expect.arrayContaining([
        "sharepoint_file_push_started",
        "sharepoint_file_pushed",
      ]),
    );
  });

  test("a file changed in SharePoint refuses the edit, writes nothing, and is pulled in", async () => {
    const entityId = await seedDocument();
    await grantWrite();
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);

    const refusal = refusalOf(await automaticEdit(entityId));

    // The chat tool answers with this refusal as it is: the model reads
    // that nothing was saved and that SharePoint's file changed, so it
    // reports neither success nor a fault.
    expect(refusal).toMatchObject({
      type: "sharepoint",
      code: SHAREPOINT_REFUSAL_CODE.remoteChanged,
      message: expect.stringMatching(
        /changed in SharePoint\. Nothing was written\./u,
      ),
      hint: expect.stringMatching(/read the document again/u),
    });
    expect(graph.writes()).toBe(0);
    expect(storesTheEdit()).toBe(false);
    expect(await versionFileHashes(entityId)).not.toContain(sha256Hex(EDITED));
    // The document stands on SharePoint's file: the next attempt starts
    // from it.
    const pulled = fakeGraphBytes(TAGS.edited.cTag);
    const { versionId } = await currentDocumentFile(fixture, entityId);
    expect(await currentFileHash(entityId)).toBe(sha256Hex(pulled));
    expect(await storedLink(entityId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      syncedVersionId: versionId,
      remoteEtag: TAGS.edited.eTag,
      remoteContentHash: sha256Hex(pulled),
    });
    // The pull replaced the synced version, not a refused one: nothing waits
    // for a member's decision.
    expect(
      await testDb
        .select({ id: sharepointSyncConflicts.id })
        .from(sharepointSyncConflicts)
        .where(eq(sharepointSyncConflicts.entityId, entityId)),
    ).toEqual([]);
  });

  test("a refused edit leaves a conflict a member's push left open as it was", async () => {
    const entityId = await seedMemberConflict();
    const before = await conflictRows(entityId);
    graph.put(DRIVE_ID, ITEM_ID, TAGS.newer);

    const refusal = refusalOf(await automaticEdit(entityId));

    expect(refusal.code).toBe(SHAREPOINT_REFUSAL_CODE.remoteChanged);
    expect(before).toMatchObject([
      { status: SHAREPOINT_SYNC_CONFLICT_STATUS.open, resolution: null },
    ]);
    expect(await conflictRows(entityId)).toEqual(before);
    expect(await currentFileHash(entityId)).toBe(
      sha256Hex(fakeGraphBytes(TAGS.newer.cTag)),
    );
  });

  test("a written edit leaves a conflict a member's push left open as it was", async () => {
    const entityId = await seedMemberConflict();
    const before = await conflictRows(entityId);

    expect((await automaticEdit(entityId)).type).toBe("written");

    expect(before).toMatchObject([
      { status: SHAREPOINT_SYNC_CONFLICT_STATUS.open, resolution: null },
    ]);
    expect(await conflictRows(entityId)).toEqual(before);
  });

  test("an edit whose commit answer was lost fails unconfirmed: neither refused nor pulled", async () => {
    const entityId = await seedDocument();
    await grantWrite();
    graph.failFragments({ type: "lose_answer" });
    const before = await storedLink(entityId);
    const versionsBefore = await documentVersionCount(fixture, entityId);

    const outcome = await automaticEdit(entityId);

    // The edit landed in SharePoint, and no answer said so.
    expect(graph.writes()).toBe(1);
    const error =
      outcome.type === "refused"
        ? outcome.error
        : panic("The edit should have failed", { outcome });
    expect(LinkedWriteRefusedError.is(error)).toBe(false);
    expect(
      HandlerError.is(error) && {
        status: error.status,
        code: error.code,
        message: error.message,
      },
    ).toMatchObject({
      status: 502,
      code: "upstream_unavailable",
      message: expect.stringMatching(/may have reached SharePoint/u),
    });
    expect(storesTheEdit()).toBe(false);
    expect(await documentVersionCount(fixture, entityId)).toBe(versionsBefore);
    expect(await storedLink(entityId)).toMatchObject({
      syncedVersionId: before.syncedVersionId,
      remoteEtag: before.remoteEtag,
    });
  });

  test("an unconfirmed edit whose restart Graph no longer authorizes still marks the connection for reconnect", async () => {
    const entityId = await seedDocument();
    await grantWrite();
    graph.failFragments({ type: "lose_answer" });
    const revokeRestart: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        const url = input instanceof Request ? input.url : input.toString();
        return url.endsWith("/createUploadSession") &&
          uploadSessions().length > 0
          ? new Response(null, { status: 401 })
          : await graph.fetch(input, init);
      },
      { preconnect: globalThis.fetch.preconnect },
    );
    const { versionId, propertyId } = await fileTarget(entityId);

    const cleared = await withOutboundTestFetch(
      revokeRestart,
      async () =>
        await clearLinkedAgentWrite({
          writer: writer(ids.wsA1),
          entityId,
          expectedCurrentVersionId: versionId,
          filePropertyId: propertyId,
          bytes: EDITED,
          now: new Date(testClock.now()),
        }),
    );

    expect(graph.writes()).toBe(1);
    const error = Result.isError(cleared)
      ? cleared.error
      : panic("The edit should have failed");
    expect(HandlerError.is(error) && error.code).toBe("upstream_unavailable");
    expect(operations()).toContain("sharepoint_reconnect_required");
  });

  test("a locked file refuses the edit and nothing is written on either side", async () => {
    const entityId = await seedDocument();
    await grantWrite();
    graph.refuseItem(DRIVE_ID, ITEM_ID, { status: 423 });
    const versionsBefore = await documentVersionCount(fixture, entityId);
    const before = await storedLink(entityId);

    const refusal = refusalOf(await automaticEdit(entityId));

    expect(refusal).toMatchObject({
      type: "sharepoint",
      code: SHAREPOINT_REFUSAL_CODE.remoteLocked,
    });
    expect(graph.writes()).toBe(0);
    expect(storesTheEdit()).toBe(false);
    expect(await documentVersionCount(fixture, entityId)).toBe(versionsBefore);
    expect(await storedLink(entityId)).toMatchObject({
      status: before.status,
      syncedVersionId: before.syncedVersionId,
      remoteEtag: before.remoteEtag,
    });
  });

  test("an open edit session refuses the edit before any Graph call", async () => {
    const entityId = await seedDocument();
    await grantWrite();
    await openDesktopEditSession(fixture, entityId);

    const refusal = refusalOf(await automaticEdit(entityId));

    expect(refusal).toMatchObject({
      type: "document",
      code: "edit-session-open",
    });
    expect(graph.requests).toEqual([]);
    expect(storesTheEdit()).toBe(false);
  });

  test("a shared edit nobody saved refuses the edit before any Graph call", async () => {
    const entityId = await seedDocument();
    await grantWrite();
    await openCollabRoom(fixture, entityId);
    await testDb
      .update(folioCollabRooms)
      .set({
        seedState: "seeded",
        seedClaimedAt: new Date(0),
        seededAt: new Date(0),
        lastActivityAt: new Date(0),
        yjsSnapshotRevision: 1,
        yjsSnapshotSizeBytes: 3,
        yjsSnapshotUpdatedAt: new Date(0),
      })
      .where(eq(folioCollabRooms.entityId, entityId));

    const refusal = refusalOf(await automaticEdit(entityId));

    expect(refusal).toMatchObject({
      type: "document",
      code: "unsaved-shared-edit",
    });
    expect(graph.requests).toEqual([]);
    expect(storesTheEdit()).toBe(false);
  });

  test("without the write grant the edit is refused before any Graph call", async () => {
    const entityId = await seedDocument();
    const versionsBefore = await documentVersionCount(fixture, entityId);

    const refusal = refusalOf(await automaticEdit(entityId));

    expect(refusal).toMatchObject({
      type: "sharepoint",
      code: SHAREPOINT_REFUSAL_CODE.writeNotGranted,
      hint: expect.any(String),
    });
    expect(graph.requests).toEqual([]);
    expect(storesTheEdit()).toBe(false);
    expect(await documentVersionCount(fixture, entityId)).toBe(versionsBefore);
  });

  test("an archived matter refuses the edit before any Graph call", async () => {
    const entityId = await seedDocument();
    await grantWrite();
    await setMatterStatus(WORKSPACE_STATUS.archived);
    try {
      const refusal = refusalOf(await automaticEdit(entityId));

      expect(refusal).toMatchObject({
        type: "document",
        code: "workspace-not-active",
      });
      expect(graph.requests).toEqual([]);
      expect(storesTheEdit()).toBe(false);
    } finally {
      await setMatterStatus(WORKSPACE_STATUS.active);
    }
  });

  test("an edit too large for a version is refused before any Graph call", async () => {
    const entityId = await seedDocument();
    await grantWrite();
    // Never written to: the gate refuses on the length alone.
    const tooLarge = new Uint8Array(FILE_SIZE_LIMIT_BYTES.document + 1);

    const cleared = await clear(entityId, ids.wsA1, tooLarge);

    expect(
      refusalOf(
        Result.isError(cleared)
          ? { type: "refused", error: cleared.error }
          : panic("The edit should have been refused"),
      ),
    ).toMatchObject({ type: "document", code: "document-too-large" });
    expect(graph.requests).toEqual([]);
    expect(storesTheEdit()).toBe(false);
  });

  test("a read-only document refuses the edit before any Graph call", async () => {
    const entityId = await seedDocument();
    await grantWrite();
    await testDb
      .update(entities)
      .set({ readOnly: true })
      .where(eq(entities.id, entityId));

    const refusal = refusalOf(await automaticEdit(entityId));

    expect(refusal).toMatchObject({
      type: "document",
      code: "entity-read-only",
    });
    expect(graph.requests).toEqual([]);
    expect(storesTheEdit()).toBe(false);
  });

  test.each([
    [
      SHAREPOINT_FILE_LINK_STATUS.pushRefused,
      SHAREPOINT_REFUSAL_CODE.remoteChanged,
    ],
    [
      SHAREPOINT_FILE_LINK_STATUS.pushBlocked,
      SHAREPOINT_REFUSAL_CODE.localVersionUnsynced,
    ],
  ])(
    "a link a member's push left %s refuses the edit before any Graph call",
    async (status, code) => {
      const entityId = await seedDocument();
      await grantWrite();
      await testDb
        .update(sharepointFileLinks)
        .set({ status })
        .where(eq(sharepointFileLinks.entityId, entityId));

      const refusal = refusalOf(await automaticEdit(entityId));

      expect(refusal).toMatchObject({ type: "sharepoint", code });
      expect(graph.requests).toEqual([]);
      expect(storesTheEdit()).toBe(false);
    },
  );

  test("a requester no longer authorized in the matter writes nothing to SharePoint", async () => {
    const entityId = await seedDocument();
    await grantWrite();
    const before = await storedLink(entityId);
    const { versionId, propertyId } = await fileTarget(entityId);

    const cleared = await withOutboundTestFetch(
      graph.fetch,
      async () =>
        await clearLinkedAgentWrite({
          writer: {
            ...writer(),
            authority: {
              type: "current-member",
              authorize: async (tx) =>
                await requireCurrentActiveWorkspaceMemberPermission({
                  db: tx,
                  organizationId: ids.orgA,
                  userId: ids.userB1,
                  workspaceId: ids.wsA1,
                  permissions: { entity: ["update"] },
                }),
            },
          },
          entityId,
          expectedCurrentVersionId: versionId,
          filePropertyId: propertyId,
          bytes: EDITED,
          now: new Date(testClock.now()),
        }),
    );

    expect(Result.isError(cleared)).toBe(true);
    expect(graph.requests).toEqual([]);
    expect(await storedLink(entityId)).toEqual(before);
  });

  test("a member writing from another matter writes the document nowhere", async () => {
    const entityId = await seedDocument();
    await grantWrite();
    const versionsBefore = await documentVersionCount(fixture, entityId);
    const before = await storedLink(entityId);

    const outcome = await automaticEdit(entityId, ids.wsA2);

    expect(outcome.type).toBe("write-failed");
    expect(graph.requests).toEqual([]);
    expect(storesTheEdit()).toBe(false);
    expect(await documentVersionCount(fixture, entityId)).toBe(versionsBefore);
    expect(await storedLink(entityId)).toEqual(before);
  });

  test("a link that moves after the upload refuses the version", async () => {
    const entityId = await seedDocument();
    await grantWrite();
    const cleared = (await clear(entityId)).unwrap();
    expect(cleared.type).toBe(LINKED_WRITE_CLEARANCE.uploaded);
    await testDb
      .update(sharepointFileLinks)
      .set({ generation: sql`${sharepointFileLinks.generation} + 1` })
      .where(eq(sharepointFileLinks.entityId, entityId));

    const written = await writeVersion(entityId, cleared);

    const error = Result.isError(written)
      ? written.error
      : panic("The version should have been refused");
    expect(error).toMatchObject({ code: "external-link-changed" });
    // SharePoint already holds the edit: only a caller that knows no upload
    // happened may advise a retry.
    expect(error.message).not.toMatch(/retry/iu);
    expect(await versionFileHashes(entityId)).not.toContain(sha256Hex(EDITED));
  });

  test("an edit SharePoint took but the document never recorded is pulled in", async () => {
    const entityId = await seedDocument();
    await grantWrite();
    // The process stops between the upload and the version.
    const cleared = (await clear(entityId)).unwrap();
    expect(cleared.type).toBe(LINKED_WRITE_CLEARANCE.uploaded);
    expect(await versionFileHashes(entityId)).not.toContain(sha256Hex(EDITED));
    // The upload is on record before any version names it.
    expect(operations()).toContain("sharepoint_file_push_started");

    const pulled = await pullForCheck(entityId);

    expect(pulled.unwrap()).toMatchObject({ type: PULL_OUTCOME.pulled });
    const { versionId } = await currentDocumentFile(fixture, entityId);
    expect(await storedLink(entityId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      syncedVersionId: versionId,
      remoteEtag: graph.item(DRIVE_ID, ITEM_ID).eTag,
      remoteContentHash: sha256Hex(EDITED),
    });
    expect(await versionFileHashes(entityId)).toContain(sha256Hex(EDITED));
  });
});

describe("the check before an automatic edit starts", () => {
  const refresh = async (entityId: SafeId<"entity">) =>
    await withOutboundTestFetch(
      graph.fetch,
      async () =>
        await refreshLinkedDocumentBeforeAgentEdit({
          writer: writer(),
          entityId,
          now: new Date(testClock.now()),
        }),
    );

  test("a file SharePoint has not changed is read once and left alone", async () => {
    const entityId = await seedDocument();
    const before = await storedLink(entityId);

    expect((await refresh(entityId)).unwrap()).toBe(AGENT_EDIT_REFRESH.current);
    expect(graph.requests).toMatchObject([
      { kind: FAKE_GRAPH_REQUEST.item, ifNoneMatch: TAGS.original.eTag },
    ]);
    expect(await storedLink(entityId)).toEqual(before);
  });

  test("a newer file in SharePoint is pulled before the edit starts", async () => {
    const entityId = await seedDocument();
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);

    expect((await refresh(entityId)).unwrap()).toBe(
      AGENT_EDIT_REFRESH.refreshed,
    );
    const { versionId } = await currentDocumentFile(fixture, entityId);
    expect(await storedLink(entityId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      syncedVersionId: versionId,
      remoteEtag: TAGS.edited.eTag,
      remoteContentHash: sha256Hex(fakeGraphBytes(TAGS.edited.cTag)),
    });
  });

  test("the field the client read leads to the pulled version's own file field", async () => {
    const entityId = await seedDocument();
    const read = await fileTarget(entityId);
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);
    (await refresh(entityId)).unwrap();

    const pulled = await fileTarget(entityId);
    expect(pulled.versionId).not.toBe(read.versionId);
    expect(
      (
        await writer().safeDb(
          async (tx) =>
            await readCurrentFileField(tx, {
              workspaceId: ids.wsA1,
              entityId,
              fieldId: read.fieldId,
            }),
        )
      ).unwrap(),
    ).toMatchObject({
      currentVersionId: pulled.versionId,
      fieldId: pulled.fieldId,
    });
  });

  test("a file that refused a member's push is pulled over the refused version", async () => {
    const entityId = await seedDocument();
    await testDb
      .update(sharepointFileLinks)
      .set({ status: SHAREPOINT_FILE_LINK_STATUS.pushRefused })
      .where(eq(sharepointFileLinks.entityId, entityId));
    graph.put(DRIVE_ID, ITEM_ID, TAGS.edited);

    expect((await refresh(entityId)).unwrap()).toBe(
      AGENT_EDIT_REFRESH.refreshed,
    );
    expect(await storedLink(entityId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: TAGS.edited.eTag,
    });
  });

  test("a blocked push is left for its retry without a Graph call", async () => {
    const entityId = await seedDocument();
    await testDb
      .update(sharepointFileLinks)
      .set({ status: SHAREPOINT_FILE_LINK_STATUS.pushBlocked })
      .where(eq(sharepointFileLinks.entityId, entityId));

    expect((await refresh(entityId)).unwrap()).toBe(
      AGENT_EDIT_REFRESH.unchecked,
    );
    expect(graph.requests).toEqual([]);
  });
});
