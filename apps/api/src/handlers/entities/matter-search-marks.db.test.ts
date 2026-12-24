// A matter's place in the search results follows its last activity. A write
// marks the matter in its own transaction and flushes that mark after the
// commit; what the flush leaves behind, the scheduled repair brings up to date.

import { panic, Result } from "better-result";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import type { rootDb, Transaction } from "@/api/db/root";
import { abortTransaction, safeDbFromScoped } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import {
  entities,
  entityVersions,
  searchProjectionRepairQueue,
  workspaces,
  workspaceSearchDocuments,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { withDeferredCommitEffects } from "@/api/lib/idempotency/commit-effects";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type {
  flushEntitySearchRepairs,
  flushWorkspaceSearchRepairs,
} from "@/api/lib/search/projection-repair-flush";
import {
  createSearchProjectionRepairDeps,
  enqueueEntitySearchRepairs,
  enqueueWorkspaceSearchRepairs,
  flushSearchRepairs,
  SEARCH_PROJECTION_KIND,
} from "@/api/lib/search/projection-repair-queue";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import {
  executeRowsDatabase,
  executeRowsSafeDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import { runScheduledSearchRepair } from "@/api/tests/helpers/run-scheduled-search-repair";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { createCopyToWorkspace } from "./copy";
import { deleteEntitiesHandler } from "./delete";
import { createFolderFromSelectionHandler } from "./folder-from-selection/create";
import { moveEntityHandler } from "./move";

const LONG_AGO = new Date("2026-01-01T00:00:00.000Z");

let testDb: TestDatabase;
let ids: TestIds;
let db: typeof rootDb;
let safeDb: SafeDb;

// A database per test: the repair reads every owed row, also another test's.
// timeout: the first test initializes the PGlite schema
beforeEach(async () => {
  ({ testDb, ids } = await getRlsFixture());
  db = executeRowsDatabase(testDb);
  safeDb = executeRowsSafeDb(
    createSafeDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );
}, 120_000);

afterEach(releaseRlsFixture);

const recordAuditEvent: AuditRecorder = async () => undefined;

/** The process ends before the search documents are refreshed. */
const flushNothing = async () => ({ failed: 0, repaired: 0 });

const saved = <T, E>(result: Result<T, E>): T =>
  Result.isError(result)
    ? panic("The write was refused", result.error)
    : result.value;

const isCurrent = async (workspaceId: SafeId<"workspace">) => {
  const rows = await testDb
    .select({
      indexedAt: workspaceSearchDocuments.updatedAt,
      lastActivityAt: workspaces.lastActivityAt,
    })
    .from(workspaces)
    .innerJoin(
      workspaceSearchDocuments,
      eq(workspaceSearchDocuments.workspaceId, workspaces.id),
    )
    .where(eq(workspaces.id, workspaceId));
  const row = rows.at(0) ?? panic("The matter is not indexed");
  // A contact of the matter may date it later than its own last activity.
  return row.indexedAt >= row.lastActivityAt;
};

/** A document in the first matter; both matters' search documents are current. */
const seedIndexedDocument = async (): Promise<SafeId<"entity">> => {
  const entityId = createSafeId<"entity">();
  const versionId = createSafeId<"entityVersion">();
  await testDb.insert(entities).values({
    id: entityId,
    createdBy: ids.userA1,
    kind: "document",
    name: "Lease of the office",
    workspaceId: ids.wsA1,
  });
  await testDb.insert(entityVersions).values({
    id: versionId,
    entityId,
    versionNumber: 1,
    workspaceId: ids.wsA1,
  });
  await testDb
    .update(entities)
    .set({ currentVersionId: versionId })
    .where(eq(entities.id, entityId));
  const matters = [ids.wsA1, ids.wsA2];
  await testDb
    .update(workspaces)
    .set({ lastActivityAt: LONG_AGO })
    .where(inArray(workspaces.id, matters));
  await db.transaction(async (tx) => {
    await enqueueWorkspaceSearchRepairs(tx, matters);
  });
  await runScheduledSearchRepair(db);
  return entityId;
};

type FlushSearchRepairs = typeof flushWorkspaceSearchRepairs;

type WriteOptions = {
  database: SafeDb;
  entityId: SafeId<"entity">;
  flush: FlushSearchRepairs;
};

/** A write by a member whose request is scoped to the first matter. */
type WriteCase = {
  name: string;
  write: (options: WriteOptions) => Promise<Result<unknown, unknown>>;
};

type FlushEntities = typeof flushEntitySearchRepairs;

type CopyOptions = {
  database: SafeDb;
  deleteSource: boolean;
  entityId: SafeId<"entity">;
  flushEntities: FlushEntities;
};

/** Copies the document from the first matter into the second. */
const copyDocument = async ({
  database,
  deleteSource,
  entityId,
  flushEntities,
}: CopyOptions) => {
  const { handler } = createCopyToWorkspace({
    copyFileObjects: async ({ sources }) =>
      sources.length === 0
        ? Result.ok([])
        : panic("The document holds no file to copy"),
    enqueueDocumentProcessingRun: async () => undefined,
    enqueueEntitySearchRepairs,
    enqueueImageThumbnailOrMarkFailed: async () => undefined,
    enqueuePdfDerivativeOrMarkFailed: async () => undefined,
    enqueueWorkspaceSearchRepairs,
    flushEntitySearchRepairs: flushEntities,
    flushWorkspaceSearchRepairs: flushNothing,
    requestNativeExtractionRuns: async () => [],
  });
  const copied = await handler(
    createTestHandlerContext<Parameters<typeof handler>[0]>({
      audit: recordAuditEvent,
      body: {
        deleteSource,
        entityId,
        targetParentId: null,
        targetWorkspaceId: ids.wsA2,
      },
      getWorkspaceAccess: async () => ({ id: ids.wsA2, status: "active" }),
      memberRole: sessionMemberRole("owner"),
      safeDb: database,
      scopedDb: NO_DB,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      workspaceId: ids.wsA1,
    }),
  );
  return "entityId" in copied ? Result.ok(copied) : Result.err(copied);
};

const flushingCases: readonly WriteCase[] = [
  {
    name: "a document moved within it",
    write: async ({ database, entityId, flush }) =>
      await Result.gen(() =>
        moveEntityHandler({
          body: { entityId, parentId: null },
          flushSearchRepairs: flush,
          recordAuditEvent,
          safeDb: database,
          workspaceId: ids.wsA1,
        }),
      ),
  },
  {
    name: "a deleted document",
    write: async ({ database, entityId, flush }) =>
      await Result.gen(() =>
        deleteEntitiesHandler({
          body: { entityIds: [entityId] },
          enqueueCleanup: async () => undefined,
          flushSearchRepairs: flush,
          organizationId: ids.orgA,
          recordAuditEvent,
          safeDb: database,
          workspaceId: ids.wsA1,
        }),
      ),
  },
];

const cases: readonly WriteCase[] = [
  ...flushingCases,
  {
    name: "a document moved to another matter",
    write: async ({ database, entityId }) =>
      await copyDocument({
        database,
        deleteSource: true,
        entityId,
        flushEntities: flushNothing,
      }),
  },
];

const owed = async () =>
  await testDb
    .select({
      kind: searchProjectionRepairQueue.kind,
      sourceId: searchProjectionRepairQueue.sourceId,
    })
    .from(searchProjectionRepairQueue);

/** The write as one step of a transaction its caller still holds open. */
const writeInside = async (
  tx: Transaction,
  write: WriteCase["write"],
  options: Omit<WriteOptions, "database">,
) =>
  saved(
    await write({
      ...options,
      database: safeDbFromScoped(async (run) => await run(tx)),
    }),
  );

test.each([...cases])(
  "the scheduled repair alone dates a matter by $name",
  async ({ write }) => {
    const entityId = await seedIndexedDocument();
    expect(await isCurrent(ids.wsA1)).toBe(true);
    expect(await isCurrent(ids.wsA2)).toBe(true);

    saved(
      await write({
        database: safeDb,
        entityId,
        flush: flushNothing,
      }),
    );

    expect(await isCurrent(ids.wsA1)).toBe(false);

    await runScheduledSearchRepair(db);

    expect(await isCurrent(ids.wsA1)).toBe(true);
    expect(await isCurrent(ids.wsA2)).toBe(true);
    expect(await owed()).toEqual([]);
  },
);

test.each([...flushingCases])(
  "the matter of $name is flushed only once the write has committed",
  async ({ write }) => {
    const entityId = await seedIndexedDocument();
    const flush = mock<FlushSearchRepairs>(flushNothing);

    saved(
      await withDeferredCommitEffects(
        async () =>
          await safeDb(async (tx) => {
            await writeInside(tx, write, {
              entityId,
              flush,
            });
            expect(flush).not.toHaveBeenCalled();
          }),
        Result.isOk,
      ),
    );

    expect(flush.mock.calls).toEqual([[[ids.wsA1]]]);
  },
);

test.each([...flushingCases])(
  "the matter of $name is neither marked nor flushed when the write rolls back",
  async ({ write }) => {
    const entityId = await seedIndexedDocument();
    const flush = mock<FlushSearchRepairs>(flushNothing);

    const outcome = await withDeferredCommitEffects(
      async () =>
        await safeDb(async (tx) => {
          await writeInside(tx, write, {
            entityId,
            flush,
          });
          return abortTransaction(
            new HandlerError({ status: 409, message: "A later step refused" }),
          );
        }),
      Result.isOk,
    );

    expect(Result.isError(outcome)).toBe(true);
    expect(flush).not.toHaveBeenCalled();
    expect(await owed()).toEqual([]);
    expect(await isCurrent(ids.wsA1)).toBe(true);
  },
);

test.each([...flushingCases])(
  "the flush after $name settles that matter's mark and no other",
  async ({ write }) => {
    const entityId = await seedIndexedDocument();
    await db.transaction(async (tx) => {
      await enqueueWorkspaceSearchRepairs(tx, [ids.wsA2]);
    });
    const flushes: ReturnType<FlushSearchRepairs>[] = [];

    saved(
      await write({
        database: safeDb,
        entityId,
        flush: async (sourceIds) => {
          const started = flushSearchRepairs({
            deps: createSearchProjectionRepairDeps(db),
            kind: SEARCH_PROJECTION_KIND.workspace,
            sourceIds,
          });
          flushes.push(started);
          return await started;
        },
      }),
    );

    expect(await Promise.all(flushes)).toEqual([{ failed: 0, repaired: 1 }]);
    expect(await isCurrent(ids.wsA1)).toBe(true);
    expect(await owed()).toEqual([{ kind: "workspace", sourceId: ids.wsA2 }]);
  },
);

test.each([...flushingCases])(
  "$name is refused, unmarked and unflushed for a document of another matter",
  async ({ write }) => {
    const flush = mock<FlushSearchRepairs>(flushNothing);

    const outcome = await write({
      database: safeDb,
      entityId: ids.entityA2,
      flush,
    });

    expect(Result.isError(outcome)).toBe(true);
    expect(flush).not.toHaveBeenCalled();
    expect(await owed()).toEqual([]);
  },
);

test.each([...flushingCases])(
  "a failing flush after $name keeps the write and leaves the mark to the schedule",
  async ({ write }) => {
    const entityId = await seedIndexedDocument();
    const flush = mock(async () => {
      throw new DatabaseError({ message: "The flush lost its connection" });
    });

    saved(await write({ database: safeDb, entityId, flush }));

    expect(flush).toHaveBeenCalledTimes(1);
    expect(await isCurrent(ids.wsA1)).toBe(false);
    expect(await owed()).toEqual([{ kind: "workspace", sourceId: ids.wsA1 }]);

    await runScheduledSearchRepair(db);

    expect(await isCurrent(ids.wsA1)).toBe(true);
    expect(await owed()).toEqual([]);
  },
);

type EntityMarkCase = {
  name: string;
  /** The matter the write is the last activity of. */
  matter: () => SafeId<"workspace">;
  write: (
    options: Omit<CopyOptions, "deleteSource">,
  ) => Promise<Result<unknown, unknown>>;
};

/** Writes that mark the entities they add, not the matter around them. */
const entityMarkCases: readonly EntityMarkCase[] = [
  {
    name: "a document copied into it",
    matter: () => ids.wsA2,
    write: async (options) =>
      await copyDocument({ ...options, deleteSource: false }),
  },
  {
    name: "a folder made from its documents",
    matter: () => ids.wsA1,
    write: async ({ database, entityId, flushEntities }) =>
      await Result.gen(() =>
        createFolderFromSelectionHandler({
          body: { entityIds: [entityId], name: "Leases", parentId: null },
          flushSearchRepairs: flushEntities,
          recordAuditEvent,
          safeDb: database,
          userId: ids.userA1,
          workspaceId: ids.wsA1,
        }),
      ),
  },
];

test.each([...entityMarkCases])(
  "the flush of the new entities alone dates a matter by $name",
  async ({ matter, write }) => {
    const entityId = await seedIndexedDocument();
    const flushes: ReturnType<FlushEntities>[] = [];

    saved(
      await write({
        database: safeDb,
        entityId,
        flushEntities: async (sourceIds) => {
          const started = flushSearchRepairs({
            deps: createSearchProjectionRepairDeps(db),
            kind: SEARCH_PROJECTION_KIND.entity,
            sourceIds,
          });
          flushes.push(started);
          return await started;
        },
      }),
    );

    expect(await Promise.all(flushes)).toEqual([{ failed: 0, repaired: 1 }]);
    expect(await isCurrent(matter())).toBe(true);
    expect(await owed()).toEqual([]);
  },
);

test.each([...entityMarkCases])(
  "without that flush the scheduled repair dates a matter by $name",
  async ({ matter, write }) => {
    const entityId = await seedIndexedDocument();

    saved(
      await write({
        database: safeDb,
        entityId,
        flushEntities: flushNothing,
      }),
    );
    expect(await isCurrent(matter())).toBe(false);

    await runScheduledSearchRepair(db);

    expect(await isCurrent(matter())).toBe(true);
    expect(await owed()).toEqual([]);
  },
);
