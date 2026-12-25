import { panic } from "better-result";
/**
 * Saving an unlinked document as a new SharePoint file against a real
 * (PGlite) database, object storage and a fake Graph: the folder and its
 * name rules, the refusals, one link per document, and saves whose answer
 * never came.
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { MatterVisibility } from "@stll/api-contract/matter-visibility";
import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_LINK_DESTINATION,
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_ROOT_ITEM_ID,
} from "@stll/api-contract/sharepoint";
import {
  SHAREPOINT_ACCESS_POLICY,
  SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE,
  type SharepointAccessPolicy,
} from "@stll/api-contract/sharepoint-access";
import { pushEach } from "@stll/collections";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import {
  entities,
  organizationSettings,
  SHAREPOINT_PUSH_ATTEMPT_KIND,
  SHAREPOINT_PUSH_ATTEMPT_STATUS,
  sharepointConnections,
  sharepointFileLinks,
  sharepointPushAttempts,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import createSharepointLink from "@/api/handlers/sharepoint/links/create";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { delegatedReadScopes } from "@/api/lib/auth/microsoft365/capabilities";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import * as resourceRealtime from "@/api/lib/resource-realtime";
import {
  createFakeGraph,
  FAKE_GRAPH_REQUEST,
  type FakeGraph,
  fakeGraphBytes,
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
  importSharepointDocument,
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
let visibilityBefore: MatterVisibility | null;
const s3 = startFakeS3();

const DRIVE_ID = "b!matterFiles";
const FOLDER_ID = "01ENGAGEMENTS";
const FILE_NAME = "Engagement letter (2).txt";
const SOURCE_TAGS = { eTag: '"{5D1E},1"', cTag: '"c:{5D1E},1"' } as const;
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

const confirmations = () =>
  events.filter(
    ({ metadata }) =>
      metadata?.operation === "sharepoint_access_warning_confirmed",
  );

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  visibilityBefore =
    (
      await testDb
        .select({ visibility: workspaces.visibility })
        .from(workspaces)
        .where(eq(workspaces.id, ids.wsA1))
    ).at(0)?.visibility ?? null;
});

const setPolicy = async (policy: SharepointAccessPolicy) =>
  await testDb
    .update(organizationSettings)
    .set({ sharepointAccessPolicy: policy })
    .where(eq(organizationSettings.organizationId, ids.orgA));

const setVisibility = async (visibility: MatterVisibility | null) =>
  await testDb
    .update(workspaces)
    .set({ visibility })
    .where(eq(workspaces.id, ids.wsA1));

type SeedOptions = { itemId: string; parentId?: string; name?: string };

/** A document imported from `itemId`, still linked to it. */
const seedLinkedDocument = async ({
  itemId,
  parentId,
  name,
}: SeedOptions): Promise<SafeId<"entity">> => {
  graph.put(DRIVE_ID, itemId, {
    ...SOURCE_TAGS,
    ...(parentId === undefined ? {} : { parentId }),
    ...(name === undefined ? {} : { name }),
  });
  const imported = (
    await importSharepointDocument(fixture, {
      graph,
      driveId: DRIVE_ID,
      itemId,
    })
  ).unwrap();
  if (imported.status !== "created") {
    return panic(`Seeding imported nothing: ${JSON.stringify(imported)}`);
  }
  documents.push(imported.entityId);
  graph.requests.length = 0;
  return imported.entityId;
};

/**
 * A document holding `fakeGraphBytes(SOURCE_TAGS.cTag)`, with no link; each
 * one imported from its own item.
 */
const seedUnlinkedDocument = async (
  itemId = "01SOURCE",
): Promise<SafeId<"entity">> => {
  const entityId = await seedLinkedDocument({ itemId });
  await testDb
    .delete(sharepointFileLinks)
    .where(eq(sharepointFileLinks.entityId, entityId));
  return entityId;
};

const DOCUMENT_BYTES = () => fakeGraphBytes(SOURCE_TAGS.cTag);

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

type CreateBody = Parameters<typeof createSharepointLink.handler>[0]["body"];

const INTO_FOLDER = {
  type: SHAREPOINT_LINK_DESTINATION.folder,
  driveId: DRIVE_ID,
  parentItemId: FOLDER_ID,
} as const;

const INTO_FOLDER_AS_FILE_NAME: CreateBody = {
  destination: INTO_FOLDER,
  fileName: FILE_NAME,
};

/** A save by member A1. */
const callAsA1 = (entityId: SafeId<"entity">, body: CreateBody) => ({
  workspaceId: ids.wsA1,
  session: { activeOrganizationId: ids.orgA },
  user: { id: ids.userA1 },
  safeDb: executeRowsSafeDb(
    createSafeDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  ),
  scopedDb: executeRowsScopedDb(
    createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  ),
  audit: recordAuditEvent,
  getWorkspaceAccess: async (workspaceId: SafeId<"workspace">) =>
    await Promise.resolve(
      workspaceId === ids.wsA1
        ? { id: workspaceId, status: "active" as const }
        : null,
    ),
  params: { workspaceId: ids.wsA1, entityId },
  body,
});

const create = async (
  entityId: SafeId<"entity">,
  body = INTO_FOLDER_AS_FILE_NAME,
  fetch: typeof globalThis.fetch = graph.fetch,
) =>
  await withOutboundTestFetch(
    fetch,
    async () =>
      await finish(
        await createSharepointLink.handler(
          createTestHandlerContext<
            Parameters<typeof createSharepointLink.handler>[0]
          >(callAsA1(entityId, body)),
        ),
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
        driveId: sharepointFileLinks.driveId,
        itemId: sharepointFileLinks.itemId,
        mode: sharepointFileLinks.mode,
        syncUserId: sharepointFileLinks.syncUserId,
        syncedVersionId: sharepointFileLinks.syncedVersionId,
        remoteEtag: sharepointFileLinks.remoteEtag,
        remoteContentHash: sharepointFileLinks.remoteContentHash,
      })
      .from(sharepointFileLinks)
      .where(eq(sharepointFileLinks.entityId, entityId))
  ).at(0) ?? null;

const attemptsOf = async (entityId: SafeId<"entity">) =>
  await testDb
    .select({
      kind: sharepointPushAttempts.kind,
      status: sharepointPushAttempts.status,
      fileName: sharepointPushAttempts.fileName,
      errorCode: sharepointPushAttempts.errorCode,
    })
    .from(sharepointPushAttempts)
    .where(eq(sharepointPushAttempts.entityId, entityId));

const createSessions = () =>
  graph.requests.filter(
    ({ kind }) => kind === FAKE_GRAPH_REQUEST.createSession,
  );

const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  Buffer.compare(left, right) === 0;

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
      sharepointAccessPolicy: SHAREPOINT_ACCESS_POLICY.off,
    })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  await setVisibility(visibilityBefore);
  await connectSharepointMember(fixture, ids.userA1);
  graph = createFakeGraph();
  graph.putFolder(DRIVE_ID, FOLDER_ID);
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
      sharepointFileWriteEnabled: false,
      sharepointAccessPolicy: SHAREPOINT_ACCESS_POLICY.off,
    })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  await setVisibility(visibilityBefore);
  s3.stop();
  await releaseRlsFixture();
});

/** Starts a save as one submission; its worker is not run. */
const startCreate = async (
  entityId: SafeId<"entity">,
  idempotencyKey: string,
) =>
  await createSharepointLink.handler(
    createTestHandlerContext<
      Parameters<typeof createSharepointLink.handler>[0]
    >({
      ...callAsA1(entityId, INTO_FOLDER_AS_FILE_NAME),
      request: new Request("https://example.test/links", {
        method: "POST",
        headers: { "Idempotency-Key": idempotencyKey },
      }),
      route:
        "/v1/sharepoint/links/:workspaceId/:entityId" satisfies ApiRoutePath,
    }),
  );

describe("saving a document as a new SharePoint file", () => {
  test("one submission sent twice starts one run", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    const key = Bun.randomUUIDv7();

    const first = startedWrite(await startCreate(entityId, key));
    expect(await replayedWrite(await startCreate(entityId, key))).toEqual(
      first,
    );
    expect(await writeRunIdsOf({ testDb }, entityId)).toEqual([first.run.id]);
  });

  test("the current version becomes a new file in the folder, and the document is kept up to date with it by the caller", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    const { versionId } = await currentDocumentFile(fixture, entityId);

    const answer = await create(entityId);

    const created =
      graph.child(DRIVE_ID, FOLDER_ID, FILE_NAME) ??
      panic("No file was created");
    expect(sameBytes(created.item.bytes, DOCUMENT_BYTES())).toBe(true);
    expect(createSessions()).toMatchObject([
      { name: FILE_NAME, parentId: FOLDER_ID, conflictBehavior: "fail" },
    ]);
    expect(answer).toMatchObject({
      link: {
        entityId,
        driveId: DRIVE_ID,
        itemId: created.itemId,
        mode: SHAREPOINT_FILE_LINK_MODE.synced,
        syncUserId: ids.userA1,
      },
    });
    expect(await storedLink(entityId)).toEqual({
      driveId: DRIVE_ID,
      itemId: created.itemId,
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
      syncUserId: ids.userA1,
      syncedVersionId: versionId,
      remoteEtag: created.item.eTag,
      remoteContentHash: sha256Hex(DOCUMENT_BYTES()),
    });
    expect(await attemptsOf(entityId)).toEqual([
      {
        kind: SHAREPOINT_PUSH_ATTEMPT_KIND.create,
        status: SHAREPOINT_PUSH_ATTEMPT_STATUS.committed,
        fileName: FILE_NAME,
        errorCode: null,
      },
    ]);
    expect(operations()).toEqual([
      "sharepoint_file_created",
      "sharepoint_link_mode_changed",
    ]);
  });

  test("the drive's top level takes the new file", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();

    await create(entityId, {
      destination: {
        type: SHAREPOINT_LINK_DESTINATION.folder,
        driveId: DRIVE_ID,
        parentItemId: SHAREPOINT_ROOT_ITEM_ID,
      },
      fileName: FILE_NAME,
    });

    const created = graph.child(DRIVE_ID, SHAREPOINT_ROOT_ITEM_ID, FILE_NAME);
    expect((await storedLink(entityId))?.itemId).toBe(
      created?.itemId ?? panic("No file was created"),
    );
  });

  test("beside a linked document, the file goes to the folder holding that document's file", async () => {
    const original = await seedLinkedDocument({
      itemId: "01ORIGINAL",
      parentId: FOLDER_ID,
      name: "Engagement letter.docx",
    });
    const entityId = await seedUnlinkedDocument();
    await grantWrite();

    await create(entityId, {
      destination: {
        type: SHAREPOINT_LINK_DESTINATION.besideLinkedDocument,
        entityId: original,
      },
      fileName: FILE_NAME,
    });

    const created = graph.child(DRIVE_ID, FOLDER_ID, FILE_NAME);
    expect((await storedLink(entityId))?.itemId).toBe(
      created?.itemId ?? panic("No file was created"),
    );
  });

  test("beside a document that has no link is refused before any Graph call", async () => {
    const unlinked = await seedUnlinkedDocument("01OTHER");
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    graph.requests.length = 0;

    const refusal = refusalOf(
      await create(entityId, {
        destination: {
          type: SHAREPOINT_LINK_DESTINATION.besideLinkedDocument,
          entityId: unlinked,
        },
        fileName: FILE_NAME,
      }),
    );

    expect(refusal).toMatchObject({
      status: 404,
      body: { code: SHAREPOINT_REFUSAL_CODE.notLinked },
    });
    expect(graph.requests).toEqual([]);
  });

  test.each(["Agreement", "Agreement.pdf", ".txt"])(
    "refuses %s before upload when it drops or replaces the stored extension",
    async (fileName) => {
      const entityId = await seedUnlinkedDocument();
      await grantWrite();
      const answer = await create(entityId, {
        destination: INTO_FOLDER,
        fileName,
      });
      expect(refusalOf(answer)).toMatchObject({
        status: 400,
        body: { code: SHAREPOINT_REFUSAL_CODE.invalidFileName },
      });
      expect(graph.requests).toEqual([]);
      expect(await attemptsOf(entityId)).toEqual([]);
    },
  );

  test("a name SharePoint does not accept is refused before any Graph call", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();

    const refusal = refusalOf(
      await create(entityId, {
        destination: INTO_FOLDER,
        fileName: "Brief: final?.docx",
      }),
    );

    expect(refusal).toMatchObject({
      status: 400,
      body: { code: SHAREPOINT_REFUSAL_CODE.invalidFileName },
    });
    expect(graph.requests).toEqual([]);
    expect(await attemptsOf(entityId)).toEqual([]);
  });

  test("a document linked already is refused, and nothing is written", async () => {
    const entityId = await seedLinkedDocument({ itemId: "01LINKED" });
    await grantWrite();

    const refusal = refusalOf(await create(entityId));

    expect(refusal).toMatchObject({
      status: 409,
      body: { code: SHAREPOINT_REFUSAL_CODE.alreadyLinked },
    });
    expect(graph.requests).toEqual([]);
  });

  test("without a write grant it is refused before any Graph call", async () => {
    const entityId = await seedUnlinkedDocument();

    const refusal = refusalOf(await create(entityId));

    expect(refusal).toMatchObject({
      status: 403,
      body: { code: SHAREPOINT_REFUSAL_CODE.writeNotGranted },
    });
    expect(graph.requests).toEqual([]);
  });

  test("a name the folder holds is refused, the folder's file is kept and the document stays unlinked", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    graph.put(DRIVE_ID, "01THEIRS", {
      eTag: '"{9F0A},4"',
      cTag: '"c:{9F0A},4"',
      name: FILE_NAME,
      parentId: FOLDER_ID,
    });

    const refusal = refusalOf(await create(entityId));

    expect(refusal).toMatchObject({
      status: 409,
      body: { code: SHAREPOINT_REFUSAL_CODE.nameTaken },
    });
    expect(graph.item(DRIVE_ID, "01THEIRS").eTag).toBe('"{9F0A},4"');
    expect(await storedLink(entityId)).toBe(null);
    expect(await attemptsOf(entityId)).toMatchObject([
      {
        status: SHAREPOINT_PUSH_ATTEMPT_STATUS.refused,
        errorCode: "name_taken",
      },
    ]);
  });

  test("a folder the member may not add to is refused as the destination's", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    graph.setState(DRIVE_ID, FOLDER_ID, "denied");

    const refusal = refusalOf(await create(entityId));

    expect(refusal).toMatchObject({
      status: 403,
      body: { code: SHAREPOINT_REFUSAL_CODE.destinationDenied },
    });
    expect(await storedLink(entityId)).toBe(null);
  });
});

describe("saving under the organization's warn access policy", () => {
  test("while others can open the matter, a save without the confirmation records and sends nothing", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    await setVisibility("admins_and_assigned");
    await setPolicy(SHAREPOINT_ACCESS_POLICY.warn);

    const refusal = refusalOf(await create(entityId));

    expect(refusal).toMatchObject({
      status: 409,
      body: { code: SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE },
    });
    expect(graph.requests).toEqual([]);
    expect(await attemptsOf(entityId)).toEqual([]);
    expect(await storedLink(entityId)).toBe(null);
    expect(events).toEqual([]);
  });

  test("the copy beside a linked document is asked about before SharePoint is read", async () => {
    const original = await seedLinkedDocument({
      itemId: "01ORIGINAL",
      parentId: FOLDER_ID,
      name: "Engagement letter.docx",
    });
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    await setVisibility("all_members");
    await setPolicy(SHAREPOINT_ACCESS_POLICY.warn);

    const refusal = refusalOf(
      await create(entityId, {
        destination: {
          type: SHAREPOINT_LINK_DESTINATION.besideLinkedDocument,
          entityId: original,
        },
        fileName: FILE_NAME,
      }),
    );

    expect(refusal).toMatchObject({
      status: 409,
      body: { code: SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE },
    });
    expect(graph.requests).toEqual([]);
    expect(await attemptsOf(entityId)).toEqual([]);
  });

  test("with the confirmation it saves, and the confirmation is audited with the link", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    await setVisibility("admins_and_assigned");
    await setPolicy(SHAREPOINT_ACCESS_POLICY.warn);

    const answer = await create(entityId, {
      ...INTO_FOLDER_AS_FILE_NAME,
      confirmAccessWarning: true,
    });

    expect(answer).toMatchObject({
      link: { entityId, mode: SHAREPOINT_FILE_LINK_MODE.synced },
    });
    expect(operations()).toEqual([
      "sharepoint_file_created",
      "sharepoint_link_mode_changed",
      "sharepoint_access_warning_confirmed",
    ]);
    expect(confirmations()).toEqual([
      expect.objectContaining({
        resourceType: "entity",
        resourceId: entityId,
        workspaceId: ids.wsA1,
        metadata: {
          operation: "sharepoint_access_warning_confirmed",
          policy: SHAREPOINT_ACCESS_POLICY.warn,
          matterVisibility: "admins_and_assigned",
          otherReaders: 1,
        },
      }),
    ]);
  });

  test("a confirmed save SharePoint refuses records no confirmation", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    graph.put(DRIVE_ID, "01THEIRS", {
      eTag: '"{9F0A},4"',
      cTag: '"c:{9F0A},4"',
      name: FILE_NAME,
      parentId: FOLDER_ID,
    });
    await setVisibility("admins_and_assigned");
    await setPolicy(SHAREPOINT_ACCESS_POLICY.warn);

    const refusal = refusalOf(
      await create(entityId, {
        ...INTO_FOLDER_AS_FILE_NAME,
        confirmAccessWarning: true,
      }),
    );

    expect(refusal).toMatchObject({
      status: 409,
      body: { code: SHAREPOINT_REFUSAL_CODE.nameTaken },
    });
    expect(confirmations()).toEqual([]);
  });

  test("asks nothing when only the caller can open the matter", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    await setVisibility("assigned_only");
    await setPolicy(SHAREPOINT_ACCESS_POLICY.warn);

    expect(await create(entityId)).toMatchObject({
      link: { entityId, mode: SHAREPOINT_FILE_LINK_MODE.synced },
    });
    expect(confirmations()).toEqual([]);
  });
});

describe("a save whose answer never came", () => {
  const anHourAgo = () => new Date(testClock.now() - 60 * 60_000);

  afterEach(() => {
    mock.restore();
  });

  const seedOpenAttempt = async ({
    entityId,
    fileName,
    updatedAt,
  }: {
    entityId: SafeId<"entity">;
    fileName: string;
    updatedAt: Date | SQL;
  }) => {
    const { versionId } = await currentDocumentFile(fixture, entityId);
    await testDb.insert(sharepointPushAttempts).values({
      id: createSafeId<"sharepointPushAttempt">(),
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      kind: SHAREPOINT_PUSH_ATTEMPT_KIND.create,
      entityId,
      entityVersionId: versionId,
      driveId: DRIVE_ID,
      parentItemId: FOLDER_ID,
      fileName,
      contentHash: sha256Hex(DOCUMENT_BYTES()),
      actorUserId: ids.userA1,
      updatedAt,
    });
  };

  test("when the commit's answer is lost, the save adopts the file it created", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    graph.failFragments({ type: "lose_answer" });

    await create(entityId);

    const created = graph.child(DRIVE_ID, FOLDER_ID, FILE_NAME);
    expect(created).not.toBe(null);
    expect((await storedLink(entityId))?.itemId).toBe(created?.itemId);
    expect(await attemptsOf(entityId)).toMatchObject([
      { status: SHAREPOINT_PUSH_ATTEMPT_STATUS.committed },
    ]);
  });

  test("a file of the name that holds the same bytes, but that no upload of this save wrote, stays the folder's", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    graph.put(DRIVE_ID, "01THEIRS", {
      ...SOURCE_TAGS,
      bytes: DOCUMENT_BYTES(),
      name: FILE_NAME,
      parentId: FOLDER_ID,
    });

    const refusal = refusalOf(await create(entityId));

    expect(refusal).toMatchObject({
      status: 409,
      body: { code: SHAREPOINT_REFUSAL_CODE.nameTaken },
    });
    expect(await storedLink(entityId)).toBe(null);
  });

  test("while the earlier save may still be uploading, another is refused", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    await seedOpenAttempt({
      entityId,
      fileName: FILE_NAME,
      updatedAt: sql`now()`,
    });

    const refusal = refusalOf(await create(entityId));

    expect(refusal).toMatchObject({
      status: 409,
      body: { code: SHAREPOINT_REFUSAL_CODE.linkChanged },
    });
    expect(createSessions()).toEqual([]);
  });

  test("after a crash once the file landed, the next save adopts the file the earlier one created", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    await seedOpenAttempt({
      entityId,
      fileName: "Engagement letter.docx",
      updatedAt: anHourAgo(),
    });
    graph.put(DRIVE_ID, "01LANDED", {
      ...SOURCE_TAGS,
      bytes: DOCUMENT_BYTES(),
      name: "Engagement letter.docx",
      parentId: FOLDER_ID,
    });

    await create(entityId);

    expect((await storedLink(entityId))?.itemId).toBe("01LANDED");
    expect(createSessions()).toEqual([]);
    expect(graph.child(DRIVE_ID, FOLDER_ID, FILE_NAME)).toBe(null);
  });

  test("a connection that ends while the earlier save's file is looked for leaves that save open", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    await seedOpenAttempt({
      entityId,
      fileName: "Engagement letter.docx",
      updatedAt: anHourAgo(),
    });
    // The member disconnects as Graph refuses the token of the first request.
    const disconnecting: typeof globalThis.fetch = Object.assign(
      async () => {
        await testDb
          .delete(sharepointConnections)
          .where(eq(sharepointConnections.userId, ids.userA1));
        return new Response(null, { status: 401 });
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    const refusal = refusalOf(
      await create(entityId, INTO_FOLDER_AS_FILE_NAME, disconnecting),
    );

    expect(refusal).toMatchObject({
      status: 404,
      body: { code: SHAREPOINT_REFUSAL_CODE.notConnected },
    });
    expect(await attemptsOf(entityId)).toMatchObject([
      { status: SHAREPOINT_PUSH_ATTEMPT_STATUS.started },
    ]);
  });

  test("a save that settles an earlier save of an older version links that version's file and does not report the current one as saved", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    const { versionId: earlier } = await currentDocumentFile(fixture, entityId);
    await seedOpenAttempt({
      entityId,
      fileName: "Engagement letter.docx",
      updatedAt: anHourAgo(),
    });
    graph.put(DRIVE_ID, "01LANDED", {
      ...SOURCE_TAGS,
      bytes: DOCUMENT_BYTES(),
      name: "Engagement letter.docx",
      parentId: FOLDER_ID,
    });
    await writeLocalVersion(fixture, entityId);
    const announced = spyOn(
      resourceRealtime,
      "broadcastWorkspaceResourceSetUpdated",
    ).mockImplementation(() => undefined);

    const refusal = refusalOf(await create(entityId));

    expect(refusal).toMatchObject({
      status: 409,
      body: { code: SHAREPOINT_REFUSAL_CODE.alreadyLinked },
    });
    expect(await storedLink(entityId)).toMatchObject({
      itemId: "01LANDED",
      syncedVersionId: earlier,
    });
    // The refusal is not announced as a write, yet the link is new: open
    // views read it again.
    expect(announced).toHaveBeenCalledWith(ids.wsA1, RESOURCE_TYPE.ENTITY);
    expect(createSessions()).toEqual([]);
    expect(graph.child(DRIVE_ID, FOLDER_ID, FILE_NAME)).toBe(null);
  });

  test("after a crash, a file of the earlier save's name larger than any document is not read, and the next save creates its file", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    await seedOpenAttempt({
      entityId,
      fileName: "Engagement letter.docx",
      updatedAt: anHourAgo(),
    });
    graph.put(DRIVE_ID, "01LARGE", {
      ...SOURCE_TAGS,
      name: "Engagement letter.docx",
      parentId: FOLDER_ID,
      size: FILE_SIZE_LIMIT_BYTES.document + 1,
    });

    await create(entityId);

    expect(
      graph.requests.filter(
        (request) =>
          request.kind === FAKE_GRAPH_REQUEST.content &&
          request.itemId === "01LARGE",
      ),
    ).toEqual([]);
    const created = graph.child(DRIVE_ID, FOLDER_ID, FILE_NAME);
    expect((await storedLink(entityId))?.itemId).toBe(
      created?.itemId ?? panic("No file was created"),
    );
    expect(
      (await attemptsOf(entityId)).map(({ status, errorCode }) => ({
        status,
        errorCode,
      })),
    ).toEqual(
      expect.arrayContaining([
        {
          status: SHAREPOINT_PUSH_ATTEMPT_STATUS.refused,
          errorCode: "name_taken",
        },
        { status: SHAREPOINT_PUSH_ATTEMPT_STATUS.committed, errorCode: null },
      ]),
    );
  });

  test("after a crash before the file landed, the earlier save is refused and the next one creates its file", async () => {
    const entityId = await seedUnlinkedDocument();
    await grantWrite();
    await seedOpenAttempt({
      entityId,
      fileName: "Engagement letter.docx",
      updatedAt: anHourAgo(),
    });

    await create(entityId);

    const created = graph.child(DRIVE_ID, FOLDER_ID, FILE_NAME);
    expect((await storedLink(entityId))?.itemId).toBe(
      created?.itemId ?? panic("No file was created"),
    );
    expect(
      (await attemptsOf(entityId)).map(({ status, errorCode }) => ({
        status,
        errorCode,
      })),
    ).toEqual(
      expect.arrayContaining([
        {
          status: SHAREPOINT_PUSH_ATTEMPT_STATUS.refused,
          errorCode: "upstream",
        },
        { status: SHAREPOINT_PUSH_ATTEMPT_STATUS.committed, errorCode: null },
      ]),
    );
  });
});
