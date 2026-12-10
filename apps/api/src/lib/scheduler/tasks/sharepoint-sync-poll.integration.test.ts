import { panic } from "better-result";
/**
 * The SharePoint check against a real (PGlite) database and a fake Graph:
 * what it records for each answer Graph can give, that a replay changes
 * nothing more, that a late check never overwrites a newer record, and that
 * a member who cannot check sends nothing to Graph.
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
import { and, eq, inArray, sql } from "drizzle-orm";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  type SharepointFileLinkMode,
  type SharepointFileLinkStatus,
} from "@stll/api-contract/sharepoint";
import { createTestState } from "@stll/test-state";
import { Temporal } from "@stll/time";

import type { Transaction } from "@/api/db/root";
import {
  auditLogs,
  entities,
  entityVersions,
  organizationSettings,
  sharepointConnections,
  sharepointFileLinks,
  workspaceMembers,
} from "@/api/db/schema";
import type { RlsDatabase } from "@/api/db/scoped";
import { env } from "@/api/env";
import {
  recordLinkedVersion,
  recordUnchangedLinkedCopy,
} from "@/api/handlers/sharepoint/file-links";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import { delegatedReadScopes } from "@/api/lib/auth/microsoft365/capabilities";
import { encryptSharepointSecret } from "@/api/lib/auth/microsoft365/crypto";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  createSharepointSyncPollTask,
  SHAREPOINT_SYNC_POLL,
} from "@/api/lib/scheduler/tasks/sharepoint-sync-poll";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import {
  createFakeGraph,
  type FakeGraph,
} from "@/api/tests/helpers/fake-graph";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

// timeout: each test runs the poll against a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });
let testDb: TestDatabase;
let ids: TestIds;
let poll: ReturnType<typeof createSharepointSyncPollTask>;
let connectionEnabledBefore: Map<SafeId<"organization">, boolean>;

testState.beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  poll = createSharepointSyncPollTask({
    database: asTestRaw<RlsDatabase<Transaction>>(testDb),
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
const ACCESS_TOKEN = "graph-access-token-a1";
const FIRST_DUE = new Date("2026-12-07T09:00:00Z");
const INTERVAL = SHAREPOINT_SYNC_POLL.intervalMs;
const at = (intervals: number) =>
  new Date(FIRST_DUE.getTime() + intervals * INTERVAL);

const TAGS = {
  original: { eTag: '"{5E1A07C3},1"', cTag: '"c:{5E1A07C3},1"' },
  edited: { eTag: '"{5E1A07C3},2"', cTag: '"c:{5E1A07C3},2"' },
  /** The original content under a new ETag: a rename. */
  renamed: { eTag: '"{5E1A07C3},3"', cTag: '"c:{5E1A07C3},1"' },
} as const;

type RunPollOptions = {
  /** When the runner got to the slot; the slot itself when on time. */
  claimedAt?: Date;
};

const runPoll = async (
  fetch: typeof globalThis.fetch,
  due: Date,
  { claimedAt = due }: RunPollOptions = {},
) => {
  await withTestFetch(fetch, async () => {
    await poll(
      asTestRaw<SchedulerTaskContext>({
        db: testDb,
        dueAt: DueSlot.of({ nextRunAt: due, lockedAt: claimedAt }),
        logger,
        runId: createSafeId<"schedulerJobRun">(),
        signal: new AbortController().signal,
      }),
    );
  });
};

const connect = async (
  userId: SafeId<"user">,
  organizationId: SafeId<"organization"> = ids.orgA,
) => {
  const encrypted = await encryptSharepointSecret({
    purpose: "sharepoint_access_token",
    secret: ACCESS_TOKEN,
    organizationId,
    userId,
  });
  await testDb.insert(sharepointConnections).values({
    id: createSafeId<"sharepointConnection">(),
    organizationId,
    userId,
    accessTokenEncrypted: encrypted.ciphertext,
    accessTokenIv: encrypted.iv,
    // The token store judges expiry by the wall clock, not the due slot.
    expiresAt: new Date(Temporal.Now.instant().epochMilliseconds + 3_600_000),
    status: "connected",
    scope: delegatedReadScopes(["files.read"]),
  });
};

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

/** A document of matter A1 linked to `itemId` at its original tags. */
const seedLink = async ({
  itemId,
  syncUserId = ids.userA1,
  mode = SHAREPOINT_FILE_LINK_MODE.synced,
  matter = { organizationId: ids.orgA, workspaceId: ids.wsA1 },
}: SeedLinkOptions): Promise<SafeId<"sharepointFileLink">> => {
  const entityId = createSafeId<"entity">();
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId: matter.workspaceId,
    kind: "document",
    name: `${itemId}.docx`,
    createdBy: syncUserId ?? ids.userA1,
  });
  const linkId = createSafeId<"sharepointFileLink">();
  await testDb.insert(sharepointFileLinks).values({
    id: linkId,
    organizationId: matter.organizationId,
    workspaceId: matter.workspaceId,
    entityId,
    driveId: DRIVE_ID,
    itemId,
    webUrl: `https://contoso.sharepoint.com/${itemId}.docx`,
    remoteEtag: TAGS.original.eTag,
    remoteCtag: TAGS.original.cTag,
    remoteContentHash: "a".repeat(64),
    createdBy: syncUserId ?? ids.userA1,
    mode,
    ...(mode === SHAREPOINT_FILE_LINK_MODE.synced
      ? { syncUserId, nextCheckAt: FIRST_DUE }
      : {}),
  });
  return linkId;
};

const readLink = async (linkId: SafeId<"sharepointFileLink">) => {
  const rows = await testDb
    .select({
      status: sharepointFileLinks.status,
      remoteEtag: sharepointFileLinks.remoteEtag,
      remoteCtag: sharepointFileLinks.remoteCtag,
      seenEtag: sharepointFileLinks.seenEtag,
      seenAt: sharepointFileLinks.seenAt,
      observedAt: sharepointFileLinks.observedAt,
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

beforeEach(async () => {
  testState.setConfig("FEATURE_SHAREPOINT", true);
  testState.setConfig("FEATURE_SHAREPOINT_SYNC", true);
  await testDb
    .delete(sharepointFileLinks)
    .where(inArray(sharepointFileLinks.organizationId, [ids.orgA, ids.orgB]));
  await testDb
    .delete(sharepointConnections)
    .where(inArray(sharepointConnections.organizationId, [ids.orgA, ids.orgB]));
  await testDb
    .update(organizationSettings)
    .set({ sharepointConnectionEnabled: true })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  await connect(ids.userA1);
  graph = createFakeGraph();
});

afterEach(() => {
  mock.restore();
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
  await releaseRlsFixture();
});

describe("checking a synced link", () => {
  test("an unchanged file is read conditionally and nothing is written", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    graph.put(DRIVE_ID, "01LEASE", TAGS.original);

    await runPoll(graph.fetch, at(0));

    expect(graph.requests).toEqual([
      {
        driveId: DRIVE_ID,
        itemId: "01LEASE",
        ifNoneMatch: TAGS.original.eTag,
        authorization: `Bearer ${ACCESS_TOKEN}`,
      },
    ]);
    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      generation: 0,
      nextCheckAt: at(1),
    });
  });

  test("a new version is recorded once, and replaying the check reaches the same state", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    graph.put(DRIVE_ID, "01LEASE", TAGS.edited);

    await runPoll(graph.fetch, at(0));
    const first = await readLink(linkId);
    expect(first).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
      remoteEtag: TAGS.original.eTag,
      seenEtag: TAGS.edited.eTag,
      seenAt: at(0),
      generation: 1,
    });

    // The next check asks for anything newer than what it saw.
    await runPoll(graph.fetch, at(1));
    await runPoll(graph.fetch, at(2));
    expect(graph.requests.map(({ ifNoneMatch }) => ifNoneMatch)).toEqual([
      TAGS.original.eTag,
      TAGS.edited.eTag,
      TAGS.edited.eTag,
    ]);
    expect(await readLink(linkId)).toMatchObject({
      ...first,
      nextCheckAt: at(3),
    });
    expect(await statusEvents(first.entityId)).toEqual([
      [
        SHAREPOINT_FILE_LINK_STATUS.inSync,
        SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
      ],
    ]);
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
    expect(graph.requests.at(1)?.ifNoneMatch).toBe(TAGS.renamed.eTag);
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

    expect((await readLink(before)).status).toBe(
      SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
    );
    expect(await readLink(poisoned)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      generation: 0,
      nextCheckAt: at(1),
      checkFailures: 1,
    });
    expect((await readLink(after)).status).toBe(
      SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
    );
  });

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
      database: asTestRaw<RlsDatabase<Transaction>>(faulty),
      clock: () => 0,
    });
    const runFaulty = async (due: Date) => {
      await withTestFetch(graph.fetch, async () => {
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

    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      nextCheckAt: at(1),
      checkFailures: 1,
    });

    await runFaulty(at(1));

    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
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

    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
      nextCheckAt: new Date(due.getTime() + INTERVAL),
      checkFailures: 0,
    });
  });
});

describe("an import after SharePoint moved on", () => {
  test("brings the link back in sync at the imported version", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });
    graph.put(DRIVE_ID, "01LEASE", TAGS.edited);
    await runPoll(graph.fetch, at(0));
    const { entityId } = await readLink(linkId);
    const entityVersionId = createSafeId<"entityVersion">();
    await testDb
      .insert(entityVersions)
      .values({ id: entityVersionId, workspaceId: ids.wsA1, entityId });

    await testDb.transaction(async (tx) => {
      await recordLinkedVersion(asTestRaw<Transaction>(tx), {
        organizationId: ids.orgA,
        workspaceId: ids.wsA1,
        entityId,
        entityVersionId,
        source: {
          kind: "sharepoint",
          driveId: DRIVE_ID,
          itemId: "01LEASE",
          eTag: TAGS.edited.eTag,
          webUrl: "https://contoso.sharepoint.com/01LEASE.docx",
          contentHash: "b".repeat(64),
        },
        remoteCtag: TAGS.edited.cTag,
        userId: ids.userA1,
        recordAuditEvent: createBackgroundAuditRecorder({
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          userId: ids.userA1,
          execution: {
            performer: { type: "user", id: ids.userA1 },
            trigger: { type: "direct" },
          },
        }),
      });
    });

    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: TAGS.edited.eTag,
      remoteCtag: TAGS.edited.cTag,
      seenEtag: null,
      seenAt: null,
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
      await recordUnchangedLinkedCopy(asTestRaw<Transaction>(tx), {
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

    await recordUnchanged("a".repeat(64));

    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      remoteEtag: TAGS.renamed.eTag,
      remoteCtag: TAGS.renamed.cTag,
      generation: 1,
    });
    // Recording the same tags again writes nothing.
    await recordUnchanged("a".repeat(64));
    expect((await readLink(linkId)).generation).toBe(1);
  });

  test("leaves the link alone once a newer import recorded other bytes", async () => {
    const linkId = await seedLink({ itemId: "01LEASE" });

    // These bytes were read before the import that recorded "a…".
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
    const links = await Promise.all(
      ["01A", "01B"].map(async (itemId) => {
        graph.put(DRIVE_ID, itemId, TAGS.edited);
        return await seedLink({ itemId });
      }),
    );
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

    await runPoll(graph.fetch, at(3));
    expect(graph.requests).toHaveLength(3);
    expect(
      await Promise.all(
        links.map(async (linkId) => (await readLink(linkId)).status),
      ),
    ).toEqual(links.map(() => SHAREPOINT_FILE_LINK_STATUS.remoteAhead));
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
      expect((await readLink(other)).status).toBe(
        SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
      );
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

    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      nextCheckAt: at(1),
    });

    graph.refuseAll(null);
    await runPoll(graph.fetch, at(1));
    expect((await readLink(linkId)).status).toBe(
      SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
    );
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
    const info = spyOn(logger, "info");

    await runPoll(graph.fetch, at(0));

    expect(graph.requests).toEqual([]);
    expect(info).toHaveBeenCalledWith(
      "scheduler.sharepoint_sync_poll",
      expect.objectContaining({ claimed: 2, paused: 2 }),
    );
    expect(await readLink(linkId)).toMatchObject({
      status: SHAREPOINT_FILE_LINK_STATUS.inSync,
      checkFailures: 1,
    });

    // The next run finds them held off again and waits twice as long.
    await runPoll(graph.fetch, at(1));
    expect(await readLink(linkId)).toMatchObject({
      nextCheckAt: at(3),
      checkFailures: 2,
    });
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
    const info = spyOn(logger, "info");

    await runPoll(graph.fetch, at(0));

    expect(graph.requests).toEqual([]);
    expect(info).toHaveBeenCalledWith(
      "scheduler.sharepoint_sync_poll",
      expect.objectContaining({ claimed: 2, paused: 2 }),
    );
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

    const backlogRequests = graph.requests.filter(({ itemId }) =>
      itemId.startsWith("01BACKLOG"),
    );
    expect(backlogRequests).toHaveLength(
      SHAREPOINT_SYNC_POLL.perOrganizationLimit,
    );
    // The oldest of the backlog go first.
    expect(backlogRequests.map(({ itemId }) => itemId).toSorted()).toEqual(
      Array.from(
        { length: SHAREPOINT_SYNC_POLL.perOrganizationLimit },
        (_, index) => `01BACKLOG${String(index).padStart(4, "0")}`,
      ),
    );
    expect(
      graph.requests.filter(({ itemId }) => itemId === "01ORGB"),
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

    expect(graph.requests.map(({ itemId }) => itemId)).toEqual(["01MEMBER2"]);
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
