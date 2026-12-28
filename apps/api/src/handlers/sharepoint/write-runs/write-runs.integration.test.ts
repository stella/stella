/**
 * Background writes to SharePoint: who may still carry one out when it
 * starts, that none is carried out twice, and who reads how it ended.
 */
import { panic, Result } from "better-result";
import { DelayedError } from "bullmq";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { and, eq, inArray, sql, TransactionRollbackError } from "drizzle-orm";
import type { PgInsertValue } from "drizzle-orm/pg-core";

import {
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_WRITE_RUN_KIND,
  SHAREPOINT_WRITE_RUN_LIMIT_MS,
  SHAREPOINT_WRITE_RUN_OUTCOME,
  SHAREPOINT_WRITE_RUN_STATUS,
} from "@stll/api-contract/sharepoint";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { createTestState } from "@stll/test-state";

import { member } from "@/api/db/auth-schema";
import {
  entities,
  entityVersions,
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
  sharepointWriteRunActor,
  sharepointWriteRunQueue,
} from "@/api/handlers/sharepoint/write-runs/run-queue";
import { HttpStatusResponse } from "@/api/http/status";
import { delegatedReadScopes } from "@/api/lib/auth/microsoft365/capabilities";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import {
  createFakeGraph,
  type FakeGraph,
} from "@/api/tests/helpers/fake-graph";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_AUDIT,
} from "@/api/tests/helpers/handler-context";
import { testModelAdmission } from "@/api/tests/helpers/model-dispatch-admission";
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
  carryOutWriteRun,
  readWriteRun,
  type WriteRunOwner,
} from "@/api/tests/helpers/sharepoint-write-run";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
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
const FOLDER_ID = "01LETTERS";
const NEW_FILE_NAME = "Engagement letter copy";
const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;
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

type SeedRun = Partial<
  Omit<PgInsertValue<typeof sharepointWriteRuns>, "entityId">
> & { entityId?: SafeId<"entity"> };

const seedRun = async (values: SeedRun = {}) => {
  const id = createSafeId<"sharepointWriteRun">();
  const entityId = values.entityId ?? (await seedUnpushedDocument());
  await testDb.insert(sharepointWriteRuns).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    entityId,
    entityVersionId: (await currentDocumentFile(fixture, entityId)).versionId,
    kind: SHAREPOINT_WRITE_RUN_KIND.update,
    requestedBy: ids.userA1,
    ...values,
  });
  return id;
};

/** A run a worker holds, whose heartbeat was renewed `beatMinutes` ago. */
const runningSince = (startedMinutes: number, beatMinutes: number) => ({
  status: SHAREPOINT_WRITE_RUN_STATUS.running,
  startedAt: minutesAgo(startedMinutes),
  heartbeatAt: minutesAgo(beatMinutes),
});

const closeStuck = async () =>
  await sharepointWriteRunQueue.reconcileStuck({ db: sweepDb() });

const actorOf = (runId: SafeId<"sharepointWriteRun">) =>
  sharepointWriteRunActor(
    {
      runId,
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
    },
    applicationRoleDatabase(testDb),
  );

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
      audit: NO_AUDIT,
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

  test("a second delivery leaves a run its worker still carries out alone", async () => {
    const runId = await seedRun(runningSince(5, 0));

    await carryOut(runId);

    expect(await readWriteRun(owner(), runId)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.running,
      finishedAt: null,
    });
    expect(graph.requests).toEqual([]);
  });

  /** Carries the run out with `act` in the middle of its upload. */
  const carryOutWith = async (
    runId: SafeId<"sharepointWriteRun">,
    act: (signal: AbortSignal | null | undefined) => Promise<void>,
  ) => {
    const fetch: typeof globalThis.fetch = Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: RequestInit,
      ) => {
        if (init?.method === "PUT") {
          await act(init.signal);
        }
        return await graph.fetch(input, init);
      },
      { preconnect: globalThis.fetch.preconnect },
    );
    await withOutboundTestFetch(
      fetch,
      async () =>
        await sharepointWriteRunQueue.processRun({
          admission: testModelAdmission(ids.orgA),
          actor: actorOf(runId),
          signal: new AbortController().signal,
          heartbeatIntervalMs: 5,
        }),
    );
  };

  test("a long upload keeps its run from the sweep", async () => {
    const runId = await seedRun();
    const stale = async () => (await closeStuck()) > 0;

    await carryOutWith(runId, async () => {
      await testDb
        .update(sharepointWriteRuns)
        .set({ heartbeatAt: minutesAgo(2) })
        .where(eq(sharepointWriteRuns.id, runId));
      const before = (await readWriteRun(owner(), runId)).heartbeatAt;
      await waitForExternalState({
        description: "the worker renews its run's heartbeat in the database",
        read: async () =>
          (await readWriteRun(owner(), runId)).heartbeatAt?.getTime() !==
          before?.getTime(),
      });
      expect(await stale()).toBe(false);
    });

    expect(await readWriteRun(owner(), runId)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.completed,
      outcome: SHAREPOINT_WRITE_RUN_OUTCOME.pushed,
    });
  });

  test("an upload whose run was ended meanwhile is stopped", async () => {
    const runId = await seedRun();
    let stopped = false;

    await carryOutWith(runId, async (signal) => {
      await testDb
        .update(sharepointWriteRuns)
        .set({
          status: SHAREPOINT_WRITE_RUN_STATUS.unknown,
          finishedAt: sql`now()`,
        })
        .where(eq(sharepointWriteRuns.id, runId));
      const upload = signal ?? panic("The upload carries no signal");
      if (!upload.aborted) {
        const aborted = Promise.withResolvers<undefined>();
        upload.addEventListener("abort", () => aborted.resolve(undefined), {
          once: true,
        });
        await aborted.promise;
      }
      stopped = true;
      upload.throwIfAborted();
    });

    expect(stopped).toBe(true);
    expect(graph.writes()).toBe(0);
    expect(await readWriteRun(owner(), runId)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.unknown,
    });
  });

  test("while its organization's slots are taken a run waits and stays queued", async () => {
    const runId = await seedRun();
    const delayed: number[] = [];

    const refusal = await sharepointWriteRunQueue
      .processJob({
        job: {
          data: {
            runId,
            organizationId: ids.orgA,
            workspaceId: ids.wsA1,
            userId: ids.userA1,
          },
          moveToDelayed: async (timestamp) => {
            delayed.push(timestamp);
            await Promise.resolve();
          },
        },
        slot: async () =>
          await Promise.resolve(
            Result.err(
              new ActionAdmissionError({
                message: "Every background slot is taken",
                reason: "busy",
              }),
            ),
          ),
      })
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(DelayedError);
    expect(delayed).toHaveLength(1);
    expect(await readWriteRun(owner(), runId)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.queued,
    });
    expect(graph.requests).toEqual([]);
  });

  test("a push whose version is no longer the current one sends nothing", async () => {
    const entityId = await seedUnpushedDocument();
    const runId = await seedRun({ entityId });
    await writeLocalVersion(fixture, entityId);

    await carryOut(runId);

    expect(await readWriteRun(owner(), runId)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.completed,
      outcome: SHAREPOINT_WRITE_RUN_OUTCOME.superseded,
    });
    expect(graph.writes()).toBe(0);
  });

  /** A save as a new file, chosen before a newer version was saved. */
  const seedOvertakenSave = async () => {
    const entityId = await seedUnpushedDocument();
    const { bytes, name } = graph.item(DRIVE_ID, ITEM_ID);
    graph.putFolder(DRIVE_ID, FOLDER_ID);
    await testDb
      .delete(sharepointFileLinks)
      .where(eq(sharepointFileLinks.entityId, entityId));
    const { versionId } = await currentDocumentFile(fixture, entityId);
    const extension = /\.[^.]+$/u.exec(name)?.[0] ?? "";
    const runId = await seedRun({
      entityId,
      kind: SHAREPOINT_WRITE_RUN_KIND.create,
      driveId: DRIVE_ID,
      parentItemId: FOLDER_ID,
      fileName: `${NEW_FILE_NAME}${extension}`,
    });
    await writeLocalVersion(fixture, entityId);
    return { bytes, runId, versionId };
  };

  test("a new file holds the version the member saved, not a newer one", async () => {
    const { bytes, runId } = await seedOvertakenSave();

    await carryOut(runId);

    expect(await readWriteRun(owner(), runId)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.completed,
      outcome: SHAREPOINT_WRITE_RUN_OUTCOME.created,
    });
    expect(
      graph.children(DRIVE_ID, FOLDER_ID).map(({ item }) => item.bytes),
    ).toEqual([bytes]);
  });

  test("a save whose version was deleted before it started is refused", async () => {
    const { runId, versionId } = await seedOvertakenSave();
    await testDb
      .update(entityVersions)
      .set({ deletedAt: sql`now()` })
      .where(eq(entityVersions.id, versionId));

    await carryOut(runId);

    expect(await readWriteRun(owner(), runId)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.refused,
      errorHttpCode: 409,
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

    expect(await closeStuck()).toBe(1);

    expect(await readWriteRun(owner(), old)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.refused,
      errorHttpCode: 503,
      errorHint: expect.any(String),
    });
    expect(await readWriteRun(owner(), young)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.queued,
    });
  });

  test("a queued run whose member is gone is refused at once", async () => {
    const runId = await seedRun({ requestedBy: null });

    expect(await closeStuck()).toBe(1);

    expect(await readWriteRun(owner(), runId)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.refused,
      startedAt: null,
    });
  });

  test("a run that outlived its worker ends as unknown and is not queued again", async () => {
    const entityId = await seedUnpushedDocument();
    const silent = await seedRun({ entityId, ...runningSince(10, 4) });
    const overdue = await seedRun({
      entityId,
      ...runningSince(MINUTES_PER_HOUR, 0),
    });
    const alive = await seedRun({
      entityId,
      ...runningSince(SHAREPOINT_WRITE_RUN_LIMIT_MS.running / MS_PER_MINUTE, 1),
    });

    expect(await closeStuck()).toBe(2);

    for (const dead of [silent, overdue]) {
      expect(await readWriteRun(owner(), dead)).toMatchObject({
        status: SHAREPOINT_WRITE_RUN_STATUS.unknown,
      });
    }
    expect(await readWriteRun(owner(), alive)).toMatchObject({
      status: SHAREPOINT_WRITE_RUN_STATUS.running,
    });
  });

  test("only queued runs go back to the queue, under their own id", async () => {
    const entityId = await seedUnpushedDocument();
    const queued = await seedRun({ entityId });
    await seedRun({ entityId, ...runningSince(5, 0) });
    const added: { runId: string; userId: string }[] = [];

    const swept = await sharepointWriteRunQueue.reconcileQueued({
      db: sweepDb(),
      queue: {
        getJob: async () => await Promise.resolve(null),
        add: async (_name, { runId, userId }) => {
          added.push({ runId, userId });
          await Promise.resolve();
        },
      },
    });

    expect(Result.isOk(swept)).toBe(true);
    expect(added).toEqual([{ runId: queued, userId: ids.userA1 }]);
  });
});

test("the sweep reaches every run where the table's owner is an ordinary role", async () => {
  const entityId = await seedUnpushedDocument();
  const unstarted = await seedRun({
    entityId,
    createdAt: minutesAgo(MINUTES_PER_HOUR + 1),
  });
  await seedRun({
    entityId,
    status: SHAREPOINT_WRITE_RUN_STATUS.completed,
    outcome: SHAREPOINT_WRITE_RUN_OUTCOME.pushed,
    startedAt: minutesAgo(31 * MINUTES_PER_DAY),
    finishedAt: minutesAgo(31 * MINUTES_PER_DAY),
  });
  const role = sql.identifier("sharepoint_write_run_owner");

  const swept: object[] = [];
  const outcome = await Result.tryPromise({
    try: async () =>
      await testDb.transaction(async (tx) => {
        await tx.execute(
          sql`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`,
        );
        await tx.execute(
          sql`ALTER TABLE public.sharepoint_write_runs OWNER TO ${role}`,
        );
        // As the migration leaves it; the test schema carries only policies.
        await tx.execute(
          sql`ALTER TABLE public.sharepoint_write_runs FORCE ROW LEVEL SECURITY`,
        );
        await tx.execute(sql`SET LOCAL ROLE ${role}`);
        // The sweep's own transactions nest under this one.
        const db = asTestRaw<SchedulerTaskContext["db"]>({
          select: tx.select.bind(tx),
          transaction: tx.transaction.bind(tx),
        });
        swept.push({
          closed: await sharepointWriteRunQueue.reconcileStuck({ db }),
          deleted: await sharepointWriteRunQueue.deleteEnded?.({ db }),
          left: await tx
            .select({
              id: sharepointWriteRuns.id,
              status: sharepointWriteRuns.status,
            })
            .from(sharepointWriteRuns)
            .where(eq(sharepointWriteRuns.entityId, entityId)),
        });
        // Takes the role and its ownership out again.
        tx.rollback();
      }),
    catch: (error) => error,
  });

  expect(Result.isError(outcome) ? outcome.error : null).toBeInstanceOf(
    TransactionRollbackError,
  );
  expect(swept).toEqual([
    {
      closed: 1,
      deleted: 1,
      left: [{ id: unstarted, status: SHAREPOINT_WRITE_RUN_STATUS.refused }],
    },
  ]);
});

test("ended runs are deleted after thirty days, and none that still goes on", async () => {
  const entityId = await seedUnpushedDocument();
  const ended = (minutes: number) => ({
    entityId,
    status: SHAREPOINT_WRITE_RUN_STATUS.completed,
    outcome: SHAREPOINT_WRITE_RUN_OUTCOME.pushed,
    startedAt: minutesAgo(minutes),
    finishedAt: minutesAgo(minutes),
  });
  await seedRun(ended(31 * MINUTES_PER_DAY));
  const kept = [
    await seedRun(ended(29 * MINUTES_PER_DAY)),
    await seedRun({ entityId, createdAt: minutesAgo(31 * MINUTES_PER_DAY) }),
  ];

  expect(await sharepointWriteRunQueue.deleteEnded?.({ db: sweepDb() })).toBe(
    1,
  );

  const left = await testDb
    .select({ id: sharepointWriteRuns.id })
    .from(sharepointWriteRuns)
    .where(eq(sharepointWriteRuns.entityId, entityId));
  expect(left.map(({ id }) => id).toSorted()).toEqual(kept.toSorted());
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
