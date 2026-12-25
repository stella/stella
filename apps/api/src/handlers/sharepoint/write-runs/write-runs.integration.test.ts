/**
 * Background writes to SharePoint: who may still carry one out when it
 * starts, that none is carried out twice, and who reads how it ended.
 */
import { panic } from "better-result";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { PgInsertValue } from "drizzle-orm/pg-core";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_WRITE_RUN_KIND,
  SHAREPOINT_WRITE_RUN_OUTCOME,
  SHAREPOINT_WRITE_RUN_STATUS,
} from "@stll/api-contract/sharepoint";
import { createTestState } from "@stll/test-state";

import { member } from "@/api/db/auth-schema";
import {
  entities,
  organizationSettings,
  sharepointConnections,
  sharepointFileLinks,
  sharepointWriteRuns,
  workspaceMembers,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import { env } from "@/api/env";
import getSharepointWriteRun from "@/api/handlers/sharepoint/write-runs/get";
import {
  closeAbandonedSharepointWriteRuns,
  reconcileQueuedSharepointWriteRuns,
  refuseUnstartedSharepointWriteRuns,
  RUN_TIMEOUT_MS,
} from "@/api/handlers/sharepoint/write-runs/run-queue";
import { HttpStatusResponse } from "@/api/http/status";
import { delegatedReadScopes } from "@/api/lib/auth/microsoft365/capabilities";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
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
  importSharepointDocument,
} from "@/api/tests/helpers/sharepoint-documents";
import {
  carryOutWriteRun,
  readWriteRun,
  type WriteRunOwner,
} from "@/api/tests/helpers/sharepoint-write-run";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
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
const TAGS = { eTag: '"{7A3C},1"', cTag: '"c:{7A3C},1"' } as const;
const WRITE_SCOPE = "https://graph.microsoft.com/Files.ReadWrite.All";
const NOW = new Date("2026-12-20T10:00:00Z");
const MINUTES_PER_HOUR = 60;
const MS_PER_MINUTE = 60_000;
/** Dated by the database's own clock, which the sweeps read. */
const minutesAgo = (minutes: number) =>
  sql<Date>`now() - make_interval(mins => ${minutes})`;

let graph: FakeGraph;
const documents: SafeId<"entity">[] = [];

testState.beforeAll(async () => {
  fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

const owner = (): WriteRunOwner => ({
  testDb,
  organizationId: ids.orgA,
  workspaceId: ids.wsA1,
  userId: ids.userA1,
});

const sweepDb = () => asTestRaw<SchedulerTaskContext["db"]>(testDb);

/** A synced document whose current version its file does not hold yet. */
const seedUnpushedDocument = async (): Promise<SafeId<"entity">> => {
  graph.put(DRIVE_ID, ITEM_ID, TAGS);
  const imported = (
    await importSharepointDocument(fixture, {
      graph,
      driveId: DRIVE_ID,
      itemId: ITEM_ID,
      mode: SHAREPOINT_FILE_LINK_MODE.synced,
    })
  ).unwrap();
  if (imported.status !== "created") {
    return panic("Seeding imported nothing", { status: imported.status });
  }
  documents.push(imported.entityId);
  await testDb
    .update(sharepointFileLinks)
    .set({ syncedVersionId: null })
    .where(eq(sharepointFileLinks.entityId, imported.entityId));
  graph.requests.length = 0;
  return imported.entityId;
};

type SeedRun = Partial<PgInsertValue<typeof sharepointWriteRuns>>;

const seedRun = async (values: SeedRun = {}) => {
  const id = createSafeId<"sharepointWriteRun">();
  await testDb.insert(sharepointWriteRuns).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    entityId: values.entityId ?? (await seedUnpushedDocument()),
    kind: SHAREPOINT_WRITE_RUN_KIND.update,
    requestedBy: ids.userA1,
    ...values,
  });
  return id;
};

const carryOut = async (runId: SafeId<"sharepointWriteRun">) => {
  await withOutboundTestFetch(
    graph.fetch,
    async () => await carryOutWriteRun(owner(), runId),
  );
};

const readAs = async (
  userId: SafeId<"user">,
  runId: SafeId<"sharepointWriteRun">,
) =>
  await getSharepointWriteRun.handler(
    createTestHandlerContext<
      Parameters<typeof getSharepointWriteRun.handler>[0]
    >({
      workspaceId: ids.wsA1,
      session: { activeOrganizationId: ids.orgA },
      user: { id: userId },
      safeDb: executeRowsSafeDb(
        createSafeDb(testDb, [ids.wsA1], ids.orgA, userId),
      ),
      scopedDb: executeRowsScopedDb(
        createScopedDb(testDb, [ids.wsA1], ids.orgA, userId),
      ),
      params: { workspaceId: ids.wsA1, runId },
    }),
  );

beforeEach(async () => {
  testState.setConfig("FEATURE_SHAREPOINT", true);
  testState.setConfig("FEATURE_SHAREPOINT_SYNC", true);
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
      sharepointFileWriteEnabled: true,
    })
    .where(eq(organizationSettings.organizationId, ids.orgA));
  await connectSharepointMember(fixture, ids.userA1);
  await testDb
    .update(sharepointConnections)
    .set({ scope: `${delegatedReadScopes(["files.read"])} ${WRITE_SCOPE}` })
    .where(
      and(
        eq(sharepointConnections.organizationId, ids.orgA),
        eq(sharepointConnections.userId, ids.userA1),
      ),
    );
  graph = createFakeGraph();
});

afterAll(async () => {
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

describe("carrying out a write to SharePoint", () => {
  test("a queued run writes the file once and ends with its outcome", async () => {
    const runId = await seedRun();

    await carryOut(runId);
    expect(await readWriteRun(owner(), runId)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.completed,
      outcome: SHAREPOINT_WRITE_RUN_OUTCOME.pushed,
      startedAt: expect.any(Date),
      finishedAt: expect.any(Date),
    });
    const writes = graph.writes();
    expect(writes).toBe(1);

    await carryOut(runId);
    expect(graph.writes()).toBe(writes);
  });

  test("a second delivery of a started run ends it as unknown and sends nothing", async () => {
    const runId = await seedRun({
      status: SHAREPOINT_WRITE_RUN_STATUS.running,
      startedAt: NOW,
    });

    await carryOut(runId);

    expect(await readWriteRun(owner(), runId)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.unknown,
      outcome: null,
      errorHttpCode: null,
    });
    expect(graph.requests).toEqual([]);
  });

  const expectStoppedBeforeSending = async (
    runId: SafeId<"sharepointWriteRun">,
  ) => {
    await carryOut(runId);
    expect(await readWriteRun(owner(), runId)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.refused,
      startedAt: null,
      errorHttpCode: 403,
    });
    expect(graph.requests).toEqual([]);
  };

  test("a run stops when its requester no longer has access to the matter", async () => {
    const runId = await seedRun();
    const removed = await testDb
      .delete(workspaceMembers)
      .where(eq(workspaceMembers.id, ids.memberA1wsA1))
      .returning();
    try {
      await expectStoppedBeforeSending(runId);
    } finally {
      await testDb.insert(workspaceMembers).values(removed);
    }
  });

  test("a run stops when its requester has left the organization", async () => {
    const runId = await seedRun();
    const seats = await testDb
      .select()
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, ids.userA1));
    const left = await testDb
      .delete(member)
      .where(eq(member.id, ids.memberA1org))
      .returning();
    try {
      await expectStoppedBeforeSending(runId);
    } finally {
      await testDb.insert(member).values(left);
      await testDb.insert(workspaceMembers).values(seats).onConflictDoNothing();
    }
  });
});

describe("runs no worker drives", () => {
  test("a run no worker took in an hour is refused, and a younger one waits", async () => {
    const entityId = await seedUnpushedDocument();
    const old = await seedRun({
      entityId,
      createdAt: minutesAgo(MINUTES_PER_HOUR + 1),
    });
    const young = await seedRun({
      entityId,
      createdAt: minutesAgo(MINUTES_PER_HOUR - 1),
    });

    expect(
      await refuseUnstartedSharepointWriteRuns({
        db: sweepDb(),
        now: SWEPT_AT,
      }),
    ).toBe(1);

    expect(await readWriteRun(owner(), old)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.refused,
      errorHttpCode: 503,
      errorHint: expect.any(String),
    });
    expect(await readWriteRun(owner(), young)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.queued,
    });
  });

  test("a run that outlived its worker ends as unknown and is not queued again", async () => {
    const entityId = await seedUnpushedDocument();
    const running = { entityId, status: SHAREPOINT_WRITE_RUN_STATUS.running };
    const dead = await seedRun({
      ...running,
      startedAt: minutesAgo(MINUTES_PER_HOUR),
    });
    const alive = await seedRun({
      ...running,
      startedAt: minutesAgo(RUN_TIMEOUT_MS / MS_PER_MINUTE),
    });

    expect(await closeAbandonedSharepointWriteRuns(sweepDb())).toBe(1);

    expect(await readWriteRun(owner(), dead)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.unknown,
    });
    expect(await readWriteRun(owner(), alive)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.running,
    });
  });

  test("only queued runs go back to the queue, under their own id", async () => {
    const entityId = await seedUnpushedDocument();
    const queued = await seedRun({ entityId });
    await seedRun({
      entityId,
      status: SHAREPOINT_WRITE_RUN_STATUS.running,
      startedAt: NOW,
    });
    const added: { runId: string; userId: string }[] = [];

    await reconcileQueuedSharepointWriteRuns({
      db: sweepDb(),
      queue: {
        getJob: async () => await Promise.resolve(null),
        add: async (_name, { runId, userId }) => {
          added.push({ runId, userId });
          await Promise.resolve();
        },
      },
    });

    expect(added).toEqual([{ runId: queued, userId: ids.userA1 }]);
  });
});

test("only the member who started a write reads how it ended", async () => {
  const runId = await seedRun();
  await carryOut(runId);

  expect(await readAs(ids.userA1, runId)).toMatchObject({
    run: {
      id: runId,
      status: SHAREPOINT_WRITE_RUN_STATUS.completed,
      outcome: SHAREPOINT_WRITE_RUN_OUTCOME.pushed,
      error: null,
    },
    link: { itemId: ITEM_ID },
  });
  const other = await readAs(ids.userA2, runId);
  expect(other).toBeInstanceOf(HttpStatusResponse);
  expect(other).toMatchObject({
    code: 404,
    response: { code: "sharepoint_write_run_not_found" },
  });
});
