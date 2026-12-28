import { panic } from "better-result";
/**
 * The SharePoint check and pull against a real (PGlite) database, object
 * storage and a fake Graph: what each answer Graph can give leaves on the
 * link and the document, that a replay changes nothing more, that a late
 * write never overwrites a newer record, and that a member who cannot check
 * sends nothing to Graph.
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as fc from "fast-check";

import {
  SHAREPOINT_FILE_LINK_FAILURE,
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_LINK_LAST_CHECK,
  type SharepointFileLinkMode,
  type SharepointFileLinkStatus,
} from "@stll/api-contract/sharepoint";
import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestState } from "@stll/test-state";

import { member as organizationMembers } from "@/api/db/auth-schema";
import {
  auditLogs,
  desktopEditSessions,
  entities,
  organizationSettings,
  properties,
  sharepointConnections,
  sharepointFileLinks,
  workspaceMembers,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { recordUnchangedLinkedCopy } from "@/api/handlers/sharepoint/file-links";
import { recordLastCheck } from "@/api/handlers/sharepoint/sync/record-link-change";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  createSharepointSyncPollTask,
  SHAREPOINT_SYNC_POLL,
} from "@/api/lib/scheduler/tasks/sharepoint-sync-poll";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import {
  createFakeGraph,
  FAKE_GRAPH_REQUEST,
  type FakeGraph,
  fakeGraphBytes,
} from "@/api/tests/helpers/fake-graph";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { withOutboundTestFetch } from "@/api/tests/helpers/outbound-test-fetch";
import {
  connectSharepointMember,
  currentDocumentFile,
  documentVersionCount,
  importSharepointDocument,
  openDesktopEditSession,
  SHAREPOINT_TEST_ACCESS_TOKEN,
  type SharepointDocumentMember,
  storeSharepointAccessToken,
  writeLocalVersion,
} from "@/api/tests/helpers/sharepoint-documents";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  applicationRoleDatabase,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: each test imports documents and runs the poll against a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });
let testDb: TestDatabase;
let ids: TestIds;
let fixture: { testDb: TestDatabase; ids: TestIds };
let poll: ReturnType<typeof createSharepointSyncPollTask>;
let connectionEnabledBefore: Map<SafeId<"organization">, boolean>;
const s3 = startFakeS3();

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  poll = createSharepointSyncPollTask({
    database: applicationRoleDatabase(testDb),
    // A run that takes no time, so a delay counts from the claim exactly.
    clock: () => 0,
  });
  const settings = await testDb
    .select({
      organizationId: organizationSettings.organizationId,
      sharepointConnectionEnabled:
        organizationSettings.sharepointConnectionEnabled,
    })
    .from(organizationSettings)
    .where(inArray(organizationSettings.organizationId, [ids.orgA, ids.orgB]));
  connectionEnabledBefore = new Map(
    [ids.orgA, ids.orgB].map((organizationId) => [
      organizationId,
      settings.find((row) => row.organizationId === organizationId)
        ?.sharepointConnectionEnabled ?? false,
    ]),
  );
});

const DRIVE_ID = "b!leaseDisputeDocuments";
const FIRST_DUE = new Date("2026-12-07T09:00:00Z");
const INTERVAL = SHAREPOINT_SYNC_POLL.intervalMs;
const at = (intervals: number) =>
  new Date(FIRST_DUE.getTime() + intervals * INTERVAL);

const TAGS = {
  original: { eTag: '"{5E1A07C3},1"', cTag: '"c:{5E1A07C3},1"' },
  edited: { eTag: '"{5E1A07C3},2"', cTag: '"c:{5E1A07C3},2"' },
  /** The original content under a new ETag: a rename. */
  renamed: { eTag: '"{5E1A07C3},3"', cTag: '"c:{5E1A07C3},1"' },
  /** A later edit, after `edited`. */
  reedited: { eTag: '"{5E1A07C3},4"', cTag: '"c:{5E1A07C3},4"' },
} as const;

type RunPollOptions = {
  /** When the runner got to the slot; the slot itself when on time. */
  claimedAt?: Date;
  /** Ends the run early, as a server that shuts down does. */
  signal?: AbortSignal;
  /** The task to run, when not the one on the plain test database. */
  task?: ReturnType<typeof createSharepointSyncPollTask>;
};

/** Runs the poll at `due` and answers the counts it logged. */
const runPoll = async (
  fetch: typeof globalThis.fetch,
  due: Date,
  {
    claimedAt = due,
    signal = new AbortController().signal,
    task = poll,
  }: RunPollOptions = {},
) => {
  const reported: unknown[] = [];
  await withOutboundTestFetch(fetch, async () => {
    await task(
      asTestRaw<SchedulerTaskContext>({
        db: testDb,
        dueAt: DueSlot.of({ nextRunAt: due, lockedAt: claimedAt }),
        logger: {
          ...logger,
          info: (...[message, attributes]: Parameters<typeof logger.info>) => {
            if (message === "scheduler.sharepoint_sync_poll") {
              reported.push(attributes);
            }
          },
        },
        runId: createSafeId<"schedulerJobRun">(),
        signal,
      }),
    );
  });
  return reported.at(0);
};

const connect = async (
  userId: SafeId<"user">,
  organizationId: SafeId<"organization"> = ids.orgA,
) => await connectSharepointMember(fixture, userId, organizationId);

const seededDocuments: SafeId<"entity">[] = [];

type ImportFromOptions = {
  drive: FakeGraph;
  itemId: string;
  /** Member A1 in matter A1 unless given. */
  member?: SharepointDocumentMember;
};

/** `member` importing `itemId` as Graph holds it in `drive`. */
const importFrom = async ({ drive, itemId, member }: ImportFromOptions) =>
  await importSharepointDocument(fixture, {
    graph: drive,
    driveId: DRIVE_ID,
    itemId,
    ...(member === undefined ? {} : { member }),
  });

type SeedLinkOptions = {
  itemId: string;
  syncUserId?: SafeId<"user"> | null;
  mode?: SharepointFileLinkMode;
  /** Matter A1 of organization A unless given. */
  matter?: {
    organizationId: SafeId<"organization">;
    workspaceId: SafeId<"workspace">;
  };
};

/**
 * A document of `matter` imported from `itemId` at its original tags, then
 * kept up to date by `syncUserId` unless it stays a snapshot.
 */
const seedLink = async ({
  itemId,
  syncUserId = ids.userA1,
  mode = SHAREPOINT_FILE_LINK_MODE.synced,
  matter = { organizationId: ids.orgA, workspaceId: ids.wsA1 },
}: SeedLinkOptions): Promise<SafeId<"sharepointFileLink">> => {
  const drive = createFakeGraph();
  drive.put(DRIVE_ID, itemId, TAGS.original);
  const imported = await importFrom({
    drive,
    itemId,
    member: { ...matter, userId: syncUserId ?? ids.userA1 },
  });
  const result = imported.unwrap();
  if (result.status !== "created") {
    return panic(
      `Seeding ${itemId} imported nothing: ${JSON.stringify(result)}`,
    );
  }
  seededDocuments.push(result.entityId);
  const links = await testDb
    .update(sharepointFileLinks)
    .set(
      mode === SHAREPOINT_FILE_LINK_MODE.synced
        ? { mode, syncUserId, nextCheckAt: FIRST_DUE }
        : { mode },
    )
    .where(eq(sharepointFileLinks.entityId, result.entityId))
    .returning({ id: sharepointFileLinks.id });
  return links.at(0)?.id ?? panic(`Seeding ${itemId} wrote no link`);
};

const readLink = async (linkId: SafeId<"sharepointFileLink">) => {
  const rows = await testDb
    .select({
      mode: sharepointFileLinks.mode,
      status: sharepointFileLinks.status,
      remoteEtag: sharepointFileLinks.remoteEtag,
      remoteCtag: sharepointFileLinks.remoteCtag,
      webUrl: sharepointFileLinks.webUrl,
      remoteContentHash: sharepointFileLinks.remoteContentHash,
      syncedVersionId: sharepointFileLinks.syncedVersionId,
      seenEtag: sharepointFileLinks.seenEtag,
      seenAt: sharepointFileLinks.seenAt,
      observedAt: sharepointFileLinks.observedAt,
      failureCode: sharepointFileLinks.failureCode,
      nextCheckAt: sharepointFileLinks.nextCheckAt,
      checkFailures: sharepointFileLinks.checkFailures,
      generation: sharepointFileLinks.generation,
      entityId: sharepointFileLinks.entityId,
    })
    .from(sharepointFileLinks)
    .where(eq(sharepointFileLinks.id, linkId));
  return rows.at(0) ?? panic(`Link ${linkId} is missing`);
};

/** Until when the member's links are left alone after Graph throttled them. */
const resumeAtOf = async (userId: SafeId<"user">) =>
  (
    await testDb
      .select({ resumeAt: sharepointConnections.linkChecksResumeAt })
      .from(sharepointConnections)
      .where(
        and(
          eq(sharepointConnections.organizationId, ids.orgA),
          eq(sharepointConnections.userId, userId),
        ),
      )
  ).at(0)?.resumeAt;

const currentFile = async (entityId: SafeId<"entity">) =>
  await currentDocumentFile(fixture, entityId);
const versionCount = async (entityId: SafeId<"entity">) =>
  await documentVersionCount(fixture, entityId);

/** Graph's item reads, by the ETag each was conditional on. */
const itemReads = (graph: FakeGraph) =>
  graph.requests.flatMap((request) =>
    request.kind === FAKE_GRAPH_REQUEST.item ? [request.ifNoneMatch] : [],
  );

/**
 * The item each Graph request named; an upload's fragments name its session,
 * a read or create by name names the folder.
 */
const requestedItems = (graph: FakeGraph) =>
  graph.requests.flatMap((request) => {
    switch (request.kind) {
      case FAKE_GRAPH_REQUEST.item:
      case FAKE_GRAPH_REQUEST.content:
      case FAKE_GRAPH_REQUEST.uploadSession:
        return [request.itemId];
      case FAKE_GRAPH_REQUEST.child:
      case FAKE_GRAPH_REQUEST.createSession:
        return [request.parentId];
      case FAKE_GRAPH_REQUEST.fragment:
      case FAKE_GRAPH_REQUEST.uploadStatus:
      case FAKE_GRAPH_REQUEST.uploadCancel:
        return [];
      default:
        request satisfies never;
        return panic("Unhandled fake Graph request");
    }
  });

const downloads = (graph: FakeGraph) =>
  graph.requests.filter(({ kind }) => kind === FAKE_GRAPH_REQUEST.content)
    .length;

const statusEvents = async (entityId: SafeId<"entity">) =>
  (
    await testDb
      .select({ metadata: auditLogs.metadata })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.resourceId, entityId),
          sql`${auditLogs.metadata}->>'operation' = 'sharepoint_link_status_changed'`,
        ),
      )
  ).map(({ metadata }) => [metadata?.["from"], metadata?.["to"]]);

let graph: FakeGraph;

/** A synced link to an item SharePoint holds at the edited tags. */
const seedEditedLink = async (itemId: string) => {
  graph.put(DRIVE_ID, itemId, TAGS.edited);
  return await seedLink({ itemId });
};

/** `graph`, running `before` once ahead of the first download it serves. */
const beforeDownload = (
  before: () => Promise<unknown>,
): typeof globalThis.fetch => {
  let ran = false;
  return Object.assign(
    async (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: RequestInit,
    ) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (!ran && url.pathname.endsWith("/content")) {
        ran = true;
        await before();
      }
      return await graph.fetch(input, init);
    },
    { preconnect: globalThis.fetch.preconnect },
  );
};

const setRoleOfA1 = async (role: "member" | "intern") =>
  await testDb
    .update(organizationMembers)
    .set({ role })
    .where(
      and(
        eq(organizationMembers.organizationId, ids.orgA),
        eq(organizationMembers.userId, ids.userA1),
      ),
    );

/** Member A1 may read the matter's documents but no longer write them. */
const demoteA1 = async () => {
  onTestFinished(async () => {
    await setRoleOfA1("member");
  });
  await setRoleOfA1("intern");
};

beforeEach(async () => {
  testState.setConfig("FEATURE_SHAREPOINT", true);
  testState.setConfig("FEATURE_SHAREPOINT_SYNC", true);
  await testDb
    .delete(sharepointFileLinks)
    .where(inArray(sharepointFileLinks.organizationId, [ids.orgA, ids.orgB]));
  await testDb
    .delete(sharepointConnections)
    .where(inArray(sharepointConnections.organizationId, [ids.orgA, ids.orgB]));
  // An import finds a document already holding the same bytes: each test
  // imports its own.
  await testDb
    .delete(entities)
    .where(inArray(entities.id, seededDocuments.splice(0)));
  await testDb
    .update(organizationSettings)
    .set({ sharepointConnectionEnabled: true })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  await connect(ids.userA1);
  graph = createFakeGraph();
});

afterAll(async () => {
  await testDb
    .delete(sharepointFileLinks)
    .where(inArray(sharepointFileLinks.organizationId, [ids.orgA, ids.orgB]));
  await testDb
    .delete(sharepointConnections)
    .where(inArray(sharepointConnections.organizationId, [ids.orgA, ids.orgB]));
  for (const [organizationId, enabled] of connectionEnabledBefore) {
    // db-await-in-loop: restores the two fixture organizations' settings.
    await testDb
      .update(organizationSettings)
      .set({ sharepointConnectionEnabled: enabled })
      .where(eq(organizationSettings.organizationId, organizationId));
  }
  await testDb.delete(entities).where(inArray(entities.id, seededDocuments));
  s3.stop();
  await releaseRlsFixture();
});

describe("checking a synced link", () => {
  test("an unchanged file is read conditionally and nothing is written", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    graph.put(DRIVE_ID, "01LEASE", TAGS.original);

    await runPoll(graph.fetch, at(0));

    expect(graph.requests).toEqual([
      {
        kind: FAKE_GRAPH_REQUEST.item,
        driveId: DRIVE_ID,
        itemId: "01LEASE",
        ifNoneMatch: TAGS.original.eTag,
        authorization: `Bearer ${SHAREPOINT_TEST_ACCESS_TOKEN}`,
      },
    ]);
    expect(await readLink(linkId)).toEqual(
      expect.objectContaining({
        status: SHAREPOINT_FILE_LINK_STATUS.inSync,
        generation: 0,
        nextCheckAt: at(1),
      }),
    );
  });

  test("a new version is pulled once, and replaying the check reaches the same state", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    graph.put(DRIVE_ID, "01LEASE", TAGS.edited);

    expect(await runPoll(graph.fetch, at(0))).toMatchObject({
      written: 1,
      pullsStarted: 1,
      pulled: 1,
      failed: 0,
    });
    const first = await readLink(linkId);
    expect(first).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: TAGS.edited.eTag,
      remoteCtag: TAGS.edited.cTag,
      remoteContentHash: sha256Hex(fakeGraphBytes(TAGS.edited.cTag)),
      syncedVersionId: (await currentFile(first.entityId)).versionId,
      seenEtag: null,
      seenAt: null,
      // The check's record of the newer file, then the pull's.
      generation: 2,
    });
    expect(await versionCount(first.entityId)).toBe(2);

    await runPoll(graph.fetch, at(1));
    await runPoll(graph.fetch, at(2));
    // The pull revalidates the last synced revision. Using the newer tag
    // seen by the poll here would skip the download.
    expect(itemReads(graph)).toEqual([
      TAGS.original.eTag,
      TAGS.original.eTag,
      TAGS.edited.eTag,
      TAGS.edited.eTag,
    ]);
    expect(downloads(graph)).toBe(1);
    expect(await readLink(linkId)).toEqual({ ...first, nextCheckAt: at(3) });
    expect(await versionCount(first.entityId)).toBe(2);
    expect(await statusEvents(first.entityId)).toEqual([
      [
        SHAREPOINT_FILE_LINK_STATUS.inSync,
        SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
      ],
      [
        SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
        SHAREPOINT_FILE_LINK_STATUS.inSync,
      ],
    ]);
  });

  test("a new ETag over the same bytes settles the link without a version", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    graph.put(DRIVE_ID, "01LEASE", {
      ...TAGS.edited,
      bytes: fakeGraphBytes(TAGS.original.cTag),
    });

    await runPoll(graph.fetch, at(0));

    const link = await readLink(linkId);
    expect(link).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: TAGS.edited.eTag,
      remoteCtag: TAGS.edited.cTag,
      remoteContentHash: sha256Hex(fakeGraphBytes(TAGS.original.cTag)),
    });
    expect(await versionCount(link.entityId)).toBe(1);
  });

  test("a rename keeps the link in sync at the new ETag", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    graph.put(DRIVE_ID, "01LEASE", TAGS.renamed);

    await runPoll(graph.fetch, at(0));
    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: TAGS.renamed.eTag,
      remoteCtag: TAGS.original.cTag,
      seenEtag: null,
    });

    await runPoll(graph.fetch, at(1));
    expect(itemReads(graph).at(1)).toBe(TAGS.renamed.eTag);
  });

  test("a deleted file, then a denied one, then the file back", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    graph.put(DRIVE_ID, "01LEASE", TAGS.original);
    const observed: [SharepointFileLinkStatus, Date | null][] = [];
    for (const [index, state] of (
      ["deleted", "denied", "present"] as const
    ).entries()) {
      graph.setState(DRIVE_ID, "01LEASE", state);
      await runPoll(graph.fetch, at(index));
      const link = await readLink(linkId);
      observed.push([link.status, link.observedAt]);
    }
    expect(observed).toEqual([
      [SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable, at(0)],
      [SHAREPOINT_FILE_LINK_STATUS.accessLost, at(1)],
      [SHAREPOINT_FILE_LINK_STATUS.inSync, null],
    ]);
  });

  test("a check that read the link before an import cannot overwrite the import", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    graph.put(DRIVE_ID, "01LEASE", TAGS.edited);
    // The member imports the new version while the check waits on Graph.
    const importDuringCheck: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        await testDb
          .update(sharepointFileLinks)
          .set({
            remoteEtag: TAGS.edited.eTag,
            remoteCtag: TAGS.edited.cTag,
            generation: sql`${sharepointFileLinks.generation} + 1`,
          })
          .where(eq(sharepointFileLinks.id, linkId));
        return await graph.fetch(input, init);
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    await runPoll(importDuringCheck, at(0));

    const link = await readLink(linkId);
    expect(link).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: TAGS.edited.eTag,
      seenEtag: null,
      generation: 1,
    });
    expect(await statusEvents(link.entityId)).toEqual([]);
  });

  test("a file Graph cannot serve does not hold up the others", async () => {
    const before = await seedEditedLink("01A");
    const poisoned = await seedEditedLink("01B");
    const after = await seedEditedLink("01C");
    graph.refuseItem(DRIVE_ID, "01B", { status: 500 });

    await runPoll(graph.fetch, at(0));

    for (const pulled of [before, after]) {
      expect(await readLink(pulled)).toMatchObject({
        status: SHAREPOINT_FILE_LINK_STATUS.inSync,
        remoteEtag: TAGS.edited.eTag,
      });
    }
    expect(await readLink(poisoned)).toEqual(
      expect.objectContaining({
        status: SHAREPOINT_FILE_LINK_STATUS.inSync,
        remoteEtag: TAGS.original.eTag,
        generation: 0,
        nextCheckAt: at(1),
        checkFailures: 1,
      }),
    );
  });
});

describe("pulling a newer file", () => {
  test("a download that fails leaves its link ahead, pulls the others, and retries at the next check", async () => {
    const before = await seedEditedLink("01A");
    const poisoned = await seedEditedLink("01B");
    const after = await seedEditedLink("01C");
    graph.refuseContent(DRIVE_ID, "01B", { status: 500 });

    await runPoll(graph.fetch, at(0));

    for (const pulled of [before, after]) {
      expect((await readLink(pulled)).status).toBe(
        SHAREPOINT_FILE_LINK_STATUS.inSync,
      );
    }
    expect(await readLink(poisoned)).toEqual(
      expect.objectContaining({
        status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
        seenEtag: TAGS.edited.eTag,
        nextCheckAt: at(1),
      }),
    );

    graph.refuseContent(DRIVE_ID, "01B", null);
    await runPoll(graph.fetch, at(1));

    expect(await readLink(poisoned)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: TAGS.edited.eTag,
    });
  });

  test("a file the document cannot take is recorded as failed and waits for a newer one", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    graph.put(DRIVE_ID, "01LEASE", {
      ...TAGS.edited,
      size: FILE_SIZE_LIMIT_BYTES.document + 1,
    });

    expect(await runPoll(graph.fetch, at(0))).toMatchObject({ refused: 1 });
    const failed = await readLink(linkId);
    expect(failed).toEqual(
      expect.objectContaining({
        status: SHAREPOINT_FILE_LINK_STATUS.pullFailed,
        remoteEtag: TAGS.original.eTag,
        seenEtag: TAGS.edited.eTag,
        seenAt: at(0),
        failureCode: SHAREPOINT_FILE_LINK_FAILURE.fileTooLarge,
      }),
    );

    // The same file is not read again.
    await runPoll(graph.fetch, at(1));
    expect(await readLink(linkId)).toEqual({ ...failed, nextCheckAt: at(2) });
    expect(downloads(graph)).toBe(0);

    graph.put(DRIVE_ID, "01LEASE", TAGS.reedited);
    await runPoll(graph.fetch, at(2));

    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: TAGS.reedited.eTag,
      failureCode: null,
    });
    expect(await statusEvents(failed.entityId)).toEqual([
      [
        SHAREPOINT_FILE_LINK_STATUS.inSync,
        SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
      ],
      [
        SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
        SHAREPOINT_FILE_LINK_STATUS.pullFailed,
      ],
      [
        SHAREPOINT_FILE_LINK_STATUS.pullFailed,
        SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
      ],
      [
        SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
        SHAREPOINT_FILE_LINK_STATUS.inSync,
      ],
    ]);
  });

  test("a document open for editing is not pulled until it is closed", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    const { entityId } = await readLink(linkId);
    const sessionId = await openDesktopEditSession(fixture, entityId);
    graph.put(DRIVE_ID, "01LEASE", TAGS.edited);

    expect(await runPoll(graph.fetch, at(0))).toMatchObject({ deferred: 1 });

    expect((await readLink(linkId)).status).toBe(
      SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
    );
    // Deferred before Graph is asked for the file.
    expect(itemReads(graph)).toEqual([TAGS.original.eTag]);
    expect(await versionCount(entityId)).toBe(1);

    await testDb
      .delete(desktopEditSessions)
      .where(eq(desktopEditSessions.id, sessionId));
    await runPoll(graph.fetch, at(1));

    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: TAGS.edited.eTag,
    });
    expect(await versionCount(entityId)).toBe(2);
  });
});

describe("a pull the document's own state stops", () => {
  test("a version saved while the newer file downloads stays current, and the link waits", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    const { entityId } = await readLink(linkId);
    graph.put(DRIVE_ID, "01LEASE", TAGS.edited);

    const localVersions: SafeId<"entityVersion">[] = [];
    const saved = beforeDownload(async () => {
      localVersions.push(
        (await writeLocalVersion(fixture, entityId)).entityVersionId,
      );
    });
    expect(await runPoll(saved, at(0))).toMatchObject({ deferred: 1 });

    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
      failureCode: null,
    });
    expect(await versionCount(entityId)).toBe(2);
    expect([(await currentFile(entityId)).versionId]).toEqual(localVersions);
  });

  test("an editor that opens while the newer file downloads is left undisturbed", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    const { entityId } = await readLink(linkId);
    graph.put(DRIVE_ID, "01LEASE", TAGS.edited);

    const opened = beforeDownload(
      async () => await openDesktopEditSession(fixture, entityId),
    );
    expect(await runPoll(opened, at(0))).toMatchObject({ deferred: 1 });

    expect((await readLink(linkId)).status).toBe(
      SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
    );
    expect(await versionCount(entityId)).toBe(1);
  });

  test("a read-only document waits for the pull instead of recording a failure", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    const { entityId } = await readLink(linkId);
    await testDb
      .update(entities)
      .set({ readOnly: true })
      .where(eq(entities.id, entityId));
    graph.put(DRIVE_ID, "01LEASE", TAGS.edited);

    expect(await runPoll(graph.fetch, at(0))).toMatchObject({ deferred: 1 });
    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
      failureCode: null,
    });
    expect(downloads(graph)).toBe(0);

    await testDb
      .update(entities)
      .set({ readOnly: false })
      .where(eq(entities.id, entityId));
    await runPoll(graph.fetch, at(1));

    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: TAGS.edited.eTag,
    });
    expect(await versionCount(entityId)).toBe(2);
  });
});

describe("a pull that read the link before another write", () => {
  test("rolls its version back and leaves the newer record", async () => {
    const linkId = await seedEditedLink("01LEASE");
    let moved = false;
    // Another write moves the link while the pull downloads the file.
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
            .where(eq(sharepointFileLinks.id, linkId));
        }
        return await graph.fetch(input, init);
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    expect(await runPoll(writeDuringDownload, at(0))).toMatchObject({
      pulled: 0,
      superseded: 1,
      failed: 0,
    });

    const link = await readLink(linkId);
    expect(link).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
      remoteEtag: TAGS.original.eTag,
      // The check's write, then the other write; the pull wrote nothing.
      generation: 2,
    });
    expect(await versionCount(link.entityId)).toBe(1);
  });
});

describe.each([429, 503])("throttling the pull with %d", (status) => {
  test("a Retry-After holds the organization's links and leaves the file ahead", async () => {
    const linkId = await seedEditedLink("01LEASE");
    graph.refuseContent(DRIVE_ID, "01LEASE", { status, retryAfter: "900" });

    await runPoll(graph.fetch, at(0));

    const resumeAt = new Date(at(0).getTime() + 900_000);
    expect(await resumeAtOf(ids.userA1)).toEqual(resumeAt);
    expect(await readLink(linkId)).toEqual(
      expect.objectContaining({
        status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
        nextCheckAt: at(1),
      }),
    );

    graph.refuseContent(DRIVE_ID, "01LEASE", null);
    const requestsBeforeHold = graph.requests.length;
    await runPoll(graph.fetch, at(1));
    expect(graph.requests).toHaveLength(requestsBeforeHold);

    await runPoll(graph.fetch, resumeAt);
    expect((await readLink(linkId)).status).toBe(
      SHAREPOINT_FILE_LINK_STATUS.inSync,
    );
  });

  test("without Retry-After the file is pulled at the next interval", async () => {
    const linkId = await seedEditedLink("01LEASE");
    graph.refuseContent(DRIVE_ID, "01LEASE", { status });

    await runPoll(graph.fetch, at(0));
    expect(await readLink(linkId)).toEqual(
      expect.objectContaining({
        status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
        nextCheckAt: at(1),
      }),
    );

    graph.refuseContent(DRIVE_ID, "01LEASE", null);
    await runPoll(graph.fetch, at(1));
    expect((await readLink(linkId)).status).toBe(
      SHAREPOINT_FILE_LINK_STATUS.inSync,
    );
  });
});

describe("pulls a check cannot make", () => {
  test("a link whose read fails is not pulled on an older reading", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    const { entityId } = await readLink(linkId);
    const sessionId = await openDesktopEditSession(fixture, entityId);
    graph.put(DRIVE_ID, "01LEASE", TAGS.edited);
    expect(await runPoll(graph.fetch, at(0))).toMatchObject({ deferred: 1 });
    await testDb
      .delete(desktopEditSessions)
      .where(eq(desktopEditSessions.id, sessionId));
    graph.refuseItem(DRIVE_ID, "01LEASE", { status: 500 });
    graph.requests.length = 0;

    await runPoll(graph.fetch, at(1));

    // Only the check's own read reached Graph.
    expect(itemReads(graph)).toEqual([TAGS.edited.eTag]);
    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
      checkFailures: 1,
    });
  });

  test("a member who may no longer write the documents leaves the newer file there and backs off", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    graph.put(DRIVE_ID, "01LEASE", TAGS.edited);
    await demoteA1();

    await runPoll(graph.fetch, at(0));
    await runPoll(graph.fetch, at(1));

    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
      checkFailures: 2,
    });
    expect(downloads(graph)).toBe(0);
  });

  test("a member who loses write access during a pull leaves the link as it was", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    // A new ETag over the same bytes: the pull would only settle the link.
    graph.put(DRIVE_ID, "01LEASE", {
      ...TAGS.edited,
      bytes: fakeGraphBytes(TAGS.original.cTag),
    });

    await runPoll(beforeDownload(demoteA1), at(0));

    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
      remoteEtag: TAGS.original.eTag,
      checkFailures: 1,
    });
  });

  test("each pull presents the member's token as it stands then", async () => {
    const first = await seedEditedLink("01A");
    const second = await seedEditedLink("01B");
    const rotated = "graph-access-token-a1-refreshed";
    let refreshed = false;
    // Once the stored token is refreshed, Graph refuses the one it replaced.
    const refreshing: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        const headers = new Headers(
          input instanceof Request ? input.headers : init?.headers,
        );
        if (
          refreshed &&
          headers.get("authorization") ===
            `Bearer ${SHAREPOINT_TEST_ACCESS_TOKEN}`
        ) {
          return new Response(null, { status: 401 });
        }
        const url = new URL(input instanceof Request ? input.url : input);
        if (!refreshed && url.pathname.endsWith("/content")) {
          refreshed = true;
          await storeSharepointAccessToken(fixture, ids.userA1, rotated);
        }
        return await graph.fetch(input, init);
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    expect(await runPoll(refreshing, at(0))).toMatchObject({ pulled: 2 });

    for (const linkId of [first, second]) {
      expect((await readLink(linkId)).status).toBe(
        SHAREPOINT_FILE_LINK_STATUS.inSync,
      );
    }
    expect(
      (
        await testDb
          .select({ status: sharepointConnections.status })
          .from(sharepointConnections)
          .where(
            and(
              eq(sharepointConnections.organizationId, ids.orgA),
              eq(sharepointConnections.userId, ids.userA1),
            ),
          )
      ).at(0)?.status,
    ).toBe("connected");
  });
});

describe("checks that miss", () => {
  test("a member check that throws backs its links off and the run still ends", async () => {
    const linkId = await seedEditedLink("01LEASE");
    let opened = 0;
    // The member's first transaction fails outright; later ones go through.
    const faulty = new Proxy(testDb, {
      get: (target, key, receiver): unknown => {
        if (key === "transaction" && opened === 0) {
          return async () => {
            opened += 1;
            throw new Error("Connection reset while opening the transaction");
          };
        }
        const value: unknown = Reflect.get(target, key, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const faultyPoll = createSharepointSyncPollTask({
      database: applicationRoleDatabase(faulty),
      clock: () => 0,
    });
    const runFaulty = async (due: Date) => {
      await withOutboundTestFetch(graph.fetch, async () => {
        await faultyPoll(
          asTestRaw<SchedulerTaskContext>({
            db: testDb,
            dueAt: DueSlot.of({ nextRunAt: due, lockedAt: due }),
            logger,
            runId: createSafeId<"schedulerJobRun">(),
            signal: new AbortController().signal,
          }),
        );
      });
    };

    await runFaulty(at(0));

    expect(await readLink(linkId)).toEqual(
      expect.objectContaining({
        status: SHAREPOINT_FILE_LINK_STATUS.inSync,
        nextCheckAt: at(1),
        checkFailures: 1,
      }),
    );

    await runFaulty(at(1));

    // Read again, the newer file is pulled in the same run.
    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      checkFailures: 0,
    });
  });

  test("a run that ends during a read counts no miss against the link", async () => {
    const linkId = await seedEditedLink("01LEASE");
    const run = new AbortController();
    let cutOff = 0;

    await runPoll(
      Object.assign(
        async (...request: Parameters<typeof fetch>) => {
          const [input] = request;
          const url = input instanceof Request ? input.url : String(input);
          if (!url.includes("01LEASE")) {
            return await graph.fetch(...request);
          }
          cutOff += 1;
          run.abort();
          throw new DOMException("The run ended", "AbortError");
        },
        { preconnect: graph.fetch.preconnect },
      ),
      at(0),
      { signal: run.signal },
    );

    expect(cutOff).toBe(1);
    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      checkFailures: 0,
    });
  });

  test("a link Graph keeps failing waits longer each time, up to an hour, and is back on the interval once read", async () => {
    const linkId = await seedEditedLink("01LEASE");
    graph.refuseItem(DRIVE_ID, "01LEASE", { status: 500 });
    const waits: number[] = [];
    let due = at(0);
    // Each run is due when the one before it scheduled the link.
    for (const _run of Array.from({ length: 6 })) {
      await runPoll(graph.fetch, due);
      const { nextCheckAt } = await readLink(linkId);
      if (nextCheckAt === null) {
        panic("A synced link keeps its next check");
      }
      waits.push((nextCheckAt.getTime() - due.getTime()) / INTERVAL);
      due = nextCheckAt;
    }
    expect(waits).toEqual([1, 2, 4, 8, 12, 12]);
    expect((await readLink(linkId)).checkFailures).toBe(6);

    graph.refuseItem(DRIVE_ID, "01LEASE", null);
    await runPoll(graph.fetch, due);

    // Read again, the newer file is pulled in the same run.
    expect(await readLink(linkId)).toEqual(
      expect.objectContaining({
        status: SHAREPOINT_FILE_LINK_STATUS.inSync,
        nextCheckAt: new Date(due.getTime() + INTERVAL),
        checkFailures: 0,
      }),
    );
  });

  // The keeper asks for a check while the background one waits for Microsoft.
  test.each([
    {
      late: "that missed",
      arrange: () => {
        graph.refuseItem(DRIVE_ID, "01LEASE", { status: 500 });
      },
      etagAfter: TAGS.original.eTag,
      before: 0,
      meanwhile: SHAREPOINT_LINK_LAST_CHECK.read,
      stays: 0,
    },
    {
      late: "that found the file as it was",
      arrange: () => {
        graph.put(DRIVE_ID, "01LEASE", TAGS.original);
      },
      etagAfter: TAGS.original.eTag,
      before: 2,
      meanwhile: SHAREPOINT_LINK_LAST_CHECK.missed,
      stays: 2,
    },
    {
      late: "that found the file renamed",
      arrange: () => {
        graph.put(DRIVE_ID, "01LEASE", TAGS.renamed);
      },
      etagAfter: TAGS.renamed.eTag,
      before: 2,
      meanwhile: SHAREPOINT_LINK_LAST_CHECK.missed,
      stays: 2,
    },
  ])(
    "a late check $late leaves what the keeper's own check recorded",
    async ({ arrange, before, etagAfter, meanwhile, stays }) => {
      const linkId = await seedLink({ itemId: "01LEASE" });
      await testDb
        .update(sharepointFileLinks)
        .set({ checkFailures: before })
        .where(eq(sharepointFileLinks.id, linkId));
      const { entityId, generation } = await readLink(linkId);
      arrange();
      let recorded = false;
      const answerLate: typeof globalThis.fetch = Object.assign(
        async (
          input: Parameters<typeof globalThis.fetch>[0],
          init?: RequestInit,
        ) => {
          if (!recorded) {
            recorded = true;
            await testDb.transaction(async (tx) => {
              await recordLastCheck({
                tx: testTransaction(tx),
                link: { id: linkId, entityId, generation },
                workspaceId: ids.wsA1,
                userId: ids.userA1,
                lastCheck: meanwhile,
                recordAuditEvent: async () => undefined,
              });
            });
          }
          return await graph.fetch(input, init);
        },
        { preconnect: globalThis.fetch.preconnect },
      );

      await runPoll(answerLate, at(0));

      expect(recorded).toBe(true);
      // The claim alone schedules it: neither backed off nor forgotten.
      expect(await readLink(linkId)).toEqual(
        expect.objectContaining({
          checkFailures: stays,
          nextCheckAt: at(1),
          remoteEtag: TAGS.original.eTag,
        }),
      );

      graph.refuseItem(DRIVE_ID, "01LEASE", null);
      const readsBefore = itemReads(graph).length;
      await runPoll(graph.fetch, at(1));
      expect(itemReads(graph)).toHaveLength(readsBefore + 1);
      expect(await readLink(linkId)).toEqual(
        expect.objectContaining({
          checkFailures: 0,
          nextCheckAt: at(2),
          remoteEtag: etagAfter,
        }),
      );
    },
  );

  // The keeper asks for a check right after the background one pulled.
  test.each([
    {
      pull: "that wrote a version",
      file: TAGS.edited,
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      versions: 2,
    },
    {
      pull: "that found the same content",
      file: {
        eTag: TAGS.edited.eTag,
        cTag: null,
        bytes: fakeGraphBytes(TAGS.original.cTag),
      },
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      versions: 1,
    },
    {
      pull: "that could not take the file",
      file: { ...TAGS.edited, size: FILE_SIZE_LIMIT_BYTES.document + 1 },
      status: SHAREPOINT_FILE_LINK_STATUS.pullFailed,
      versions: 1,
    },
  ])(
    "a check that misses after a pull $pull stays on the link",
    async ({ file, status, versions }) => {
      const linkId = await seedLink({ itemId: "01LEASE" });
      graph.put(DRIVE_ID, "01LEASE", file);
      await testDb
        .update(sharepointFileLinks)
        .set({ checkFailures: 2 })
        .where(eq(sharepointFileLinks.id, linkId));
      let recorded = false;
      const missOncePulled = async () => {
        const link = await readLink(linkId);
        // The check's write, then the pull's.
        if (recorded || link.generation !== 2) {
          return;
        }
        await testDb.transaction(async (tx) => {
          recorded = await recordLastCheck({
            tx: testTransaction(tx),
            link: { id: linkId, ...link },
            workspaceId: ids.wsA1,
            userId: ids.userA1,
            lastCheck: SHAREPOINT_LINK_LAST_CHECK.missed,
            recordAuditEvent: async () => undefined,
          });
        });
      };
      // Runs the member's check as soon as the pull's transaction commits.
      const observed = new Proxy(testDb, {
        get: (target, key, receiver): unknown => {
          const value: unknown = Reflect.get(target, key, receiver);
          if (typeof value !== "function") {
            return value;
          }
          if (key !== "transaction") {
            return value.bind(target);
          }
          return async (...args: unknown[]) => {
            const result: unknown = await Reflect.apply(value, target, args);
            await missOncePulled();
            return result;
          };
        },
      });

      await runPoll(graph.fetch, at(0), {
        task: createSharepointSyncPollTask({
          database: applicationRoleDatabase(observed),
          clock: () => 0,
        }),
      });

      expect(recorded).toBe(true);
      const link = await readLink(linkId);
      expect(link).toEqual(
        expect.objectContaining({
          status,
          checkFailures: 2,
          nextCheckAt: at(1),
        }),
      );
      expect(await versionCount(link.entityId)).toBe(versions);
    },
  );

  test("a file moved in SharePoint takes its new address with its new tags", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    graph.put(DRIVE_ID, "01LEASE", { ...TAGS.renamed, name: "moved.txt" });

    await runPoll(graph.fetch, at(0));

    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: TAGS.renamed.eTag,
      remoteCtag: TAGS.renamed.cTag,
      webUrl: "https://contoso.sharepoint.com/moved.txt",
    });
    expect(downloads(graph)).toBe(0);
  });

  test("a file whose download keeps failing backs off like one the check cannot read", async () => {
    const linkId = await seedEditedLink("01LEASE");
    graph.refuseContent(DRIVE_ID, "01LEASE", { status: 500 });

    await runPoll(graph.fetch, at(0));
    expect(await readLink(linkId)).toEqual(
      expect.objectContaining({
        status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
        nextCheckAt: at(1),
        checkFailures: 1,
      }),
    );

    await runPoll(graph.fetch, at(1));
    expect(await readLink(linkId)).toEqual(
      expect.objectContaining({
        status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
        nextCheckAt: at(3),
        checkFailures: 2,
      }),
    );

    graph.refuseContent(DRIVE_ID, "01LEASE", null);
    await runPoll(graph.fetch, at(3));
    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      checkFailures: 0,
    });
  });
});

describe("an import after SharePoint moved on", () => {
  test("brings the link back in sync at the imported version", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    graph.put(DRIVE_ID, "01LEASE", TAGS.edited);
    // The pull cannot read the file, so the link stays ahead.
    graph.refuseContent(DRIVE_ID, "01LEASE", { status: 500 });
    await runPoll(graph.fetch, at(0));
    const { entityId } = await readLink(linkId);

    graph.refuseContent(DRIVE_ID, "01LEASE", null);
    const imported = (
      await importFrom({ drive: graph, itemId: "01LEASE" })
    ).unwrap();
    expect(imported).toMatchObject({ status: "versioned", entityId });

    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: TAGS.edited.eTag,
      remoteCtag: TAGS.edited.cTag,
      seenEtag: null,
      seenAt: null,
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
      // The check's write, the import's write, the return to in sync.
      generation: 3,
    });
    expect(await statusEvents(entityId)).toEqual([
      [
        SHAREPOINT_FILE_LINK_STATUS.inSync,
        SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
      ],
      [
        SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
        SHAREPOINT_FILE_LINK_STATUS.inSync,
      ],
    ]);
  });
});

describe("a re-import that found the bytes unchanged", () => {
  const recordUnchanged = async (contentHash: string) => {
    await testDb.transaction(async (tx) => {
      const [link] = await tx
        .select({ entityId: sharepointFileLinks.entityId })
        .from(sharepointFileLinks)
        .where(eq(sharepointFileLinks.itemId, "01LEASE"));
      await recordUnchangedLinkedCopy(testTransaction(tx), {
        workspaceId: ids.wsA1,
        entityId: link?.entityId ?? panic("Seed the link first"),
        source: {
          kind: "sharepoint",
          driveId: DRIVE_ID,
          itemId: "01LEASE",
          eTag: TAGS.renamed.eTag,
          webUrl: "https://contoso.sharepoint.com/01LEASE-renamed.docx",
          contentHash,
        },
        remoteCtag: TAGS.renamed.cTag,
        recordAuditEvent: async () => {
          panic("An in-sync link records no status change");
        },
      });
    });
  };

  test("records the tags SharePoint reports for the bytes the link holds", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    const { remoteContentHash } = await readLink(linkId);

    await recordUnchanged(remoteContentHash);

    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: TAGS.renamed.eTag,
      remoteCtag: TAGS.renamed.cTag,
      generation: 1,
    });
    // Recording the same tags again writes nothing.
    await recordUnchanged(remoteContentHash);
    expect((await readLink(linkId)).generation).toBe(1);
  });

  test("leaves the link alone once a newer import recorded other bytes", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });

    // These bytes were read before the import that recorded the link's.
    await recordUnchanged("0".repeat(64));

    expect(await readLink(linkId)).toMatchObject({
      remoteEtag: TAGS.original.eTag,
      remoteCtag: TAGS.original.cTag,
      generation: 0,
    });
  });
});

describe.each([429, 503])("throttling with %d", (status) => {
  test("a Retry-After holds the member's links for that long", async () => {
    const links = [await seedEditedLink("01A"), await seedEditedLink("01B")];
    graph.refuseAll({ status, retryAfter: "900" });

    await runPoll(graph.fetch, at(0));

    // The check stops at the first refusal.
    expect(graph.requests).toHaveLength(1);
    expect(await resumeAtOf(ids.userA1)).toEqual(
      new Date(at(0).getTime() + 900_000),
    );
    const read = await testDb
      .select({
        status: sharepointFileLinks.status,
        checkFailures: sharepointFileLinks.checkFailures,
      })
      .from(sharepointFileLinks)
      .where(inArray(sharepointFileLinks.id, links));
    expect(read).toEqual(
      links.map(() => ({
        status: SHAREPOINT_FILE_LINK_STATUS.inSync,
        checkFailures: 0,
      })),
    );

    // Due again, but inside the Retry-After: nothing is claimed.
    graph.refuseAll(null);
    await runPoll(graph.fetch, at(1));
    expect(graph.requests).toHaveLength(1);

    // Past it, both are read and pulled.
    await runPoll(graph.fetch, at(3));
    expect(downloads(graph)).toBe(2);
    const pulled = await Promise.all(
      links.map(async (linkId) => await readLink(linkId)),
    );
    expect(
      pulled.map((link) => ({
        status: link.status,
        remoteEtag: link.remoteEtag,
      })),
    ).toEqual(
      links.map(() => ({
        status: SHAREPOINT_FILE_LINK_STATUS.inSync,
        remoteEtag: TAGS.edited.eTag,
      })),
    );
  });

  test("a Retry-After for one member leaves another member's links due", async () => {
    await connect(ids.userA2);
    // Member A2 joins matter A1 for this test.
    const membership = createSafeId<"workspaceMember">();
    await testDb.insert(workspaceMembers).values({
      id: membership,
      workspaceId: ids.wsA1,
      userId: ids.userA2,
    });
    try {
      await seedEditedLink("01A");
      const other = await seedLink({ itemId: "01B", syncUserId: ids.userA2 });
      graph.put(DRIVE_ID, "01B", TAGS.edited);
      graph.refuseItem(DRIVE_ID, "01A", { status, retryAfter: "900" });

      await runPoll(graph.fetch, at(0));
      await runPoll(graph.fetch, at(1));

      expect(await resumeAtOf(ids.userA1)).toEqual(
        new Date(at(0).getTime() + 900_000),
      );
      expect(await resumeAtOf(ids.userA2)).toBeNull();
      // A2's check read the newer file and pulled it.
      expect(await readLink(other)).toMatchObject({
        status: SHAREPOINT_FILE_LINK_STATUS.inSync,
        remoteEtag: TAGS.edited.eTag,
      });
    } finally {
      await testDb
        .delete(workspaceMembers)
        .where(eq(workspaceMembers.id, membership));
    }
  });

  test("a late run counts the Retry-After from when it ran", async () => {
    await seedLink({ itemId: "01A" });
    graph.put(DRIVE_ID, "01A", TAGS.edited);
    graph.refuseAll({ status, retryAfter: "900" });
    const claimedAt = new Date(at(0).getTime() + 10 * 60_000);

    await runPoll(graph.fetch, at(0), { claimedAt });

    expect(await resumeAtOf(ids.userA1)).toEqual(
      new Date(claimedAt.getTime() + 900_000),
    );
  });

  test("without Retry-After the links are due at the next interval", async () => {
    const linkId = await seedLink({ itemId: "01A" });
    graph.put(DRIVE_ID, "01A", TAGS.edited);
    graph.refuseAll({ status });

    await runPoll(graph.fetch, at(0));

    expect(await readLink(linkId)).toEqual(
      expect.objectContaining({
        status: SHAREPOINT_FILE_LINK_STATUS.inSync,
        nextCheckAt: at(1),
      }),
    );

    graph.refuseAll(null);
    await runPoll(graph.fetch, at(1));
    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: TAGS.edited.eTag,
    });
  });
});

describe("who checks", () => {
  test("a member whose connection lapsed sends nothing to Graph", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    await seedLink({ itemId: "01RENEWAL" });
    graph.put(DRIVE_ID, "01LEASE", TAGS.edited);
    await testDb
      .update(sharepointConnections)
      .set({ status: "reconnect_required" })
      .where(eq(sharepointConnections.userId, ids.userA1));

    expect(await runPoll(graph.fetch, at(0))).toMatchObject({
      claimed: 2,
      paused: 2,
    });

    expect(graph.requests).toEqual([]);
    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      checkFailures: 1,
    });

    // The next run finds them held off again and waits twice as long.
    await runPoll(graph.fetch, at(1));
    expect(await readLink(linkId)).toEqual(
      expect.objectContaining({
        nextCheckAt: at(3),
        checkFailures: 2,
      }),
    );
  });

  test("a run that loses the connection holds its links off, as one that starts without it", async () => {
    const linkIds: SafeId<"sharepointFileLink">[] = [];
    for (const itemId of ["01LEASE", "01RENEWAL", "01NOTICE"]) {
      graph.put(DRIVE_ID, itemId, TAGS.original);
      // db-await-in-loop: seeds the three documents of one member.
      linkIds.push(await seedLink({ itemId }));
    }
    let refused = 0;
    const lapsing: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        if (graph.requests.length > 0) {
          refused += 1;
          return new Response(null, { status: 401 });
        }
        await testDb
          .update(organizationSettings)
          .set({ sharepointConnectionEnabled: false })
          .where(eq(organizationSettings.organizationId, ids.orgA));
        return await graph.fetch(input, init);
      },
      { preconnect: globalThis.fetch.preconnect },
    );

    expect(await runPoll(lapsing, at(0))).toMatchObject({
      claimed: 3,
      paused: 3,
      failed: 0,
    });

    expect(refused).toBe(1);
    for (const linkId of linkIds) {
      expect(await readLink(linkId)).toMatchObject({
        status: SHAREPOINT_FILE_LINK_STATUS.inSync,
        checkFailures: 1,
      });
    }
  });

  test("a file seen ahead is not pulled once the connection lapses", async () => {
    const linkId = await seedEditedLink("01LEASE");
    graph.refuseContent(DRIVE_ID, "01LEASE", { status: 500 });
    await runPoll(graph.fetch, at(0));
    const sent = graph.requests.length;
    await testDb
      .update(sharepointConnections)
      .set({ status: "reconnect_required" })
      .where(eq(sharepointConnections.userId, ids.userA1));
    graph.refuseContent(DRIVE_ID, "01LEASE", null);

    await runPoll(graph.fetch, at(1));

    expect(graph.requests).toHaveLength(sent);
    expect((await readLink(linkId)).status).toBe(
      SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
    );
  });

  test("a member without access to the matter sends nothing to Graph", async () => {
    // Member A2 is connected but not on matter A1.
    await connect(ids.userA2);
    const linkId = await seedLink({
      itemId: "01LEASE",
      syncUserId: ids.userA2,
    });
    await seedLink({ itemId: "01RENEWAL", syncUserId: ids.userA2 });
    graph.put(DRIVE_ID, "01LEASE", TAGS.edited);

    expect(await runPoll(graph.fetch, at(0))).toMatchObject({
      claimed: 2,
      paused: 2,
    });

    expect(graph.requests).toEqual([]);
    expect((await readLink(linkId)).status).toBe(
      SHAREPOINT_FILE_LINK_STATUS.inSync,
    );
  });

  test("snapshot links and links nobody checks are never claimed", async () => {
    const snapshot = await seedLink({
      itemId: "01A",
      mode: SHAREPOINT_FILE_LINK_MODE.snapshot,
    });
    const unchecked = await seedLink({ itemId: "01B", syncUserId: null });
    graph.put(DRIVE_ID, "01A", TAGS.edited);
    graph.put(DRIVE_ID, "01B", TAGS.edited);

    await runPoll(graph.fetch, at(0));

    expect(graph.requests).toEqual([]);
    expect((await readLink(snapshot)).nextCheckAt).toBeNull();
    expect((await readLink(unchecked)).nextCheckAt).toEqual(at(0));
  });

  test("nothing runs while the deployment flag is off", async () => {
    testState.setConfig("FEATURE_SHAREPOINT_SYNC", false);
    const linkId = await seedLink({ itemId: "01LEASE" });
    graph.put(DRIVE_ID, "01LEASE", TAGS.edited);

    await runPoll(graph.fetch, at(0));

    expect(graph.requests).toEqual([]);
    expect((await readLink(linkId)).nextCheckAt).toEqual(at(0));
  });
});

describe("organizations sharing a run", () => {
  afterEach(async () => {
    // The backlog's documents; their links go with them.
    await testDb
      .delete(entities)
      .where(
        and(
          eq(entities.workspaceId, ids.wsA1),
          sql`${entities.name} LIKE '01BACKLOG%'`,
        ),
      );
  });

  /**
   * `count` due links of matter A1, all older than any link seeded by
   * {@link seedLink}: one organization's backlog.
   */
  const seedBacklog = async (count: number) => {
    const rows = Array.from({ length: count }, (_, index) => ({
      entityId: createSafeId<"entity">(),
      itemId: `01BACKLOG${String(index).padStart(4, "0")}`,
    }));
    await testDb.insert(entities).values(
      rows.map(({ entityId, itemId }) => ({
        id: entityId,
        workspaceId: ids.wsA1,
        kind: "document" as const,
        name: `${itemId}.docx`,
        createdBy: ids.userA1,
      })),
    );
    await testDb.insert(sharepointFileLinks).values(
      rows.map(({ entityId, itemId }, index) => ({
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        entityId,
        driveId: DRIVE_ID,
        itemId,
        webUrl: `https://contoso.sharepoint.com/${itemId}.docx`,
        remoteEtag: TAGS.original.eTag,
        remoteCtag: TAGS.original.cTag,
        remoteContentHash: "a".repeat(64),
        createdBy: ids.userA1,
        mode: SHAREPOINT_FILE_LINK_MODE.synced,
        syncUserId: ids.userA1,
        // Due for hours, oldest first.
        nextCheckAt: new Date(FIRST_DUE.getTime() - (count - index) * 60_000),
      })),
    );
    for (const { itemId } of rows) {
      graph.put(DRIVE_ID, itemId, TAGS.original);
    }
  };

  test("one organization's backlog leaves another's due link to the same run", async () => {
    await testDb
      .update(organizationSettings)
      .set({ sharepointConnectionEnabled: true })
      .where(eq(organizationSettings.organizationId, ids.orgB));
    await connect(ids.userB1, ids.orgB);
    // More due links than a run checks, all older than organization B's.
    await seedBacklog(1000);
    const linkB = await seedLink({
      itemId: "01ORGB",
      syncUserId: ids.userB1,
      matter: { organizationId: ids.orgB, workspaceId: ids.wsB1 },
    });
    graph.put(DRIVE_ID, "01ORGB", TAGS.original);

    await runPoll(graph.fetch, at(0));

    const backlogRequests = requestedItems(graph).filter((itemId) =>
      itemId.startsWith("01BACKLOG"),
    );
    expect(backlogRequests).toHaveLength(
      SHAREPOINT_SYNC_POLL.perOrganizationLimit,
    );
    // The oldest of the backlog go first.
    expect(backlogRequests.toSorted()).toEqual(
      Array.from(
        { length: SHAREPOINT_SYNC_POLL.perOrganizationLimit },
        (_, index) => `01BACKLOG${String(index).padStart(4, "0")}`,
      ),
    );
    expect(
      requestedItems(graph).filter((itemId) => itemId === "01ORGB"),
    ).toHaveLength(1);
    expect((await readLink(linkB)).nextCheckAt).toEqual(at(1));
    const stillDue = await testDb
      .select({ count: sql<number>`count(*)::int` })
      .from(sharepointFileLinks)
      .where(
        and(
          eq(sharepointFileLinks.organizationId, ids.orgA),
          sql`${sharepointFileLinks.nextCheckAt} <= ${at(0).toISOString()}::timestamptz`,
        ),
      );
    expect(stillDue.at(0)?.count).toBe(
      1000 - SHAREPOINT_SYNC_POLL.perOrganizationLimit,
    );
  });

  test("a throttled member's due links leave the organization's other member theirs", async () => {
    // Matter A2 stores no documents in the fixture; member A2 imports into it.
    const filePropertyA2 = createSafeId<"property">();
    await testDb.insert(properties).values({
      id: filePropertyA2,
      workspaceId: ids.wsA2,
      name: "File A2",
      content: { version: 1, type: "file" },
      tool: { version: 1, type: "manual-input" },
      status: "fresh",
    });
    onTestFinished(async () => {
      await testDb
        .delete(entities)
        .where(
          and(
            eq(entities.workspaceId, ids.wsA2),
            inArray(entities.id, seededDocuments),
          ),
        );
      await testDb.delete(properties).where(eq(properties.id, filePropertyA2));
    });
    await connect(ids.userA2);
    await testDb
      .update(sharepointConnections)
      .set({ linkChecksResumeAt: at(3) })
      .where(
        and(
          eq(sharepointConnections.organizationId, ids.orgA),
          eq(sharepointConnections.userId, ids.userA1),
        ),
      );
    await seedBacklog(100);
    const linkA2 = await seedLink({
      itemId: "01MEMBER2",
      syncUserId: ids.userA2,
      matter: { organizationId: ids.orgA, workspaceId: ids.wsA2 },
    });
    graph.put(DRIVE_ID, "01MEMBER2", TAGS.original);

    await runPoll(graph.fetch, at(0));

    expect(requestedItems(graph)).toEqual(["01MEMBER2"]);
    expect((await readLink(linkA2)).nextCheckAt).toEqual(at(1));
    // The throttled member's links keep their schedule.
    const rescheduled = await testDb
      .select({ count: sql<number>`count(*)::int` })
      .from(sharepointFileLinks)
      .where(
        and(
          eq(sharepointFileLinks.syncUserId, ids.userA1),
          sql`${sharepointFileLinks.nextCheckAt} > ${FIRST_DUE.toISOString()}::timestamptz`,
        ),
      );
    expect(rescheduled.at(0)?.count).toBe(0);
  });
});

/** What happens to the file in SharePoint before the next check. */
type SharepointChange =
  | { type: "edit"; content: number }
  | { type: "oversizedEdit"; content: number }
  | { type: "rename" }
  | { type: "delete" }
  | { type: "deny" }
  | { type: "restore" };

type ModelItem = {
  state: "present" | "deleted" | "denied";
  eTag: string;
  cTag: string;
  oversized: boolean;
};

const changeArbitrary: fc.Arbitrary<SharepointChange> = fc.oneof(
  // Content 1 is the imported content: an edit can bring it back.
  fc.record({
    type: fc.constant("edit" as const),
    content: fc.integer({ min: 1, max: 3 }),
  }),
  fc.record({
    type: fc.constant("oversizedEdit" as const),
    content: fc.integer({ min: 1, max: 2 }),
  }),
  fc.constant({ type: "rename" as const }),
  fc.constant({ type: "delete" as const }),
  fc.constant({ type: "deny" as const }),
  fc.constant({ type: "restore" as const }),
);

/** The item after `change`; every change but a state flip gets a new ETag. */
const applyChange = (
  item: ModelItem,
  change: SharepointChange,
  revision: number,
): ModelItem => {
  const eTag = `"{5E1A07C3},${String(10 + revision)}"`;
  switch (change.type) {
    case "edit":
      return {
        state: "present",
        eTag,
        cTag: `"c:{5E1A07C3},${String(change.content)}"`,
        oversized: false,
      };
    case "oversizedEdit":
      return {
        state: "present",
        eTag,
        cTag: `"c:{5E1A07C3},large${String(change.content)}"`,
        oversized: true,
      };
    case "rename":
      return { ...item, eTag };
    case "delete":
      return { ...item, state: "deleted" };
    case "deny":
      return { ...item, state: "denied" };
    case "restore":
      return { ...item, state: "present" };
    default:
      change satisfies never;
      return panic("Unhandled SharePoint change");
  }
};

const putModelItem = (drive: FakeGraph, itemId: string, item: ModelItem) => {
  drive.put(DRIVE_ID, itemId, {
    eTag: item.eTag,
    cTag: item.cTag,
    ...(item.oversized ? { size: FILE_SIZE_LIMIT_BYTES.document + 1 } : {}),
  });
  drive.setState(DRIVE_ID, itemId, item.state);
};

/** What a replayed check must leave exactly as it found it. */
const settledLink = async (linkId: SafeId<"sharepointFileLink">) => {
  const {
    status,
    remoteEtag,
    remoteCtag,
    remoteContentHash,
    syncedVersionId,
    seenEtag,
    failureCode,
    generation,
    entityId,
  } = await readLink(linkId);
  return {
    status,
    remoteEtag,
    remoteCtag,
    remoteContentHash,
    syncedVersionId,
    seenEtag,
    failureCode,
    generation,
    versions: await versionCount(entityId),
  };
};

describe("any run of SharePoint changes", () => {
  // timeout: each run imports a document and runs the poll twice per change.
  test("each check reaches the state SharePoint calls for, a replay changes nothing, and every status change is a lifecycle edge", async () => {
    const lifecycleEdges = Object.entries(
      TRANSITIONS.sharepointFileLinks.edges,
    ).flatMap(([from, targets]) => targets.map((to) => `${from} -> ${to}`));
    let run = 0;
    await assertProperty(
      "each check reaches the state SharePoint calls for, a replay changes nothing, and every status change is a lifecycle edge",
      fc.asyncProperty(
        fc.array(changeArbitrary, { minLength: 1, maxLength: 4 }),
        async (changes) => {
          run += 1;
          const itemId = `01CYCLE${String(run)}`;
          const linkId = await seedLink({ itemId });
          const { entityId } = await readLink(linkId);
          try {
            const drive = createFakeGraph();
            let item: ModelItem = {
              state: "present",
              ...TAGS.original,
              oversized: false,
            };
            for (const [index, change] of changes.entries()) {
              item = applyChange(item, change, index);
              putModelItem(drive, itemId, item);

              // db-await-in-loop: each check depends on the link the last one left
              await runPoll(drive.fetch, at(2 * index));
              const checked = await settledLink(linkId);
              switch (item.state) {
                case "deleted":
                  expect(checked.status).toBe(
                    SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable,
                  );
                  break;
                case "denied":
                  expect(checked.status).toBe(
                    SHAREPOINT_FILE_LINK_STATUS.accessLost,
                  );
                  break;
                case "present":
                  if (item.oversized) {
                    expect(checked).toMatchObject({
                      status: SHAREPOINT_FILE_LINK_STATUS.pullFailed,
                      failureCode: SHAREPOINT_FILE_LINK_FAILURE.fileTooLarge,
                    });
                  } else {
                    expect(checked).toMatchObject({
                      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
                      remoteCtag: item.cTag,
                      remoteContentHash: sha256Hex(fakeGraphBytes(item.cTag)),
                      syncedVersionId: (await currentFile(entityId)).versionId,
                    });
                  }
                  break;
                default:
                  item.state satisfies never;
                  panic("Unhandled item state");
              }

              // db-await-in-loop: the replay must follow the check it repeats
              expect(
                await runPoll(drive.fetch, at(2 * index + 1)),
              ).toMatchObject({
                claimed: 1,
                written: 0,
                pullsStarted: 0,
              });
              expect(await settledLink(linkId)).toEqual(checked);
            }

            for (const [from, to] of await statusEvents(entityId)) {
              expect(lifecycleEdges).toContain(
                `${String(from)} -> ${String(to)}`,
              );
            }
          } finally {
            await testDb
              .delete(sharepointFileLinks)
              .where(eq(sharepointFileLinks.id, linkId));
            await testDb.delete(entities).where(eq(entities.id, entityId));
          }
        },
      ),
      { numRuns: 12 },
    );
  }, 600_000);
});
