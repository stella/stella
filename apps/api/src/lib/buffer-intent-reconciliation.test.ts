import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import { rejectionOf } from "@stll/property-testing/rejection";
import { dbClock } from "@stll/test-kit/db";

import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
  chatThreads,
  pendingUploads,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  abandonBufferIntent,
  BUFFER_INTENT_TELEMETRY,
  isBufferIntentWorkspaceUnavailableError,
  OBJECT_INTENT_WORKSPACE_AVAILABILITY,
  reconcileBufferObjectCleanupIntents,
  reconcileStaleBufferIntentsGlobally,
  releaseObjectCleanupIntentsForLifecycle,
  reserveBufferIntent,
  reserveObjectCleanupIntents,
  settleObjectCleanupIntentsAfterWriter,
} from "@/api/lib/buffer-intent-reconciliation";
import { OrganizationFileUsageError } from "@/api/lib/files/organization-file-usage";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  applicationRoleDatabase,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const { ORPHANED, RECOVERING, WRITING } = BUFFER_OBJECT_CLEANUP_INTENT_STATUS;
const LONG_DUE = new Date("2000-01-01T00:00:00.000Z");
const NOT_DUE = new Date("2100-01-01T00:00:00.000Z");

type DeleteObject = NonNullable<
  Parameters<typeof reconcileBufferObjectCleanupIntents>[0]["deleteObject"]
>;

let database: TestDatabase;
let ids: TestIds;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  // The clean-up reads every organization, so no other row may be waiting.
  await database.delete(bufferObjectCleanupIntents);
  await database.delete(pendingUploads);
  ids = createTestIds();
  await setupRlsTestData(database, ids);
});

afterAll(releaseTestDb);

/** The scheduler's own connection, which no row rule narrows. */
const rootSafeDb = () => safeDbFromScoped(transactionScopedDb(database));

const memberSafeDb = () =>
  createSafeDb(
    applicationRoleDatabase(database),
    [ids.wsA1, ids.wsA2],
    ids.orgA,
    ids.userA1,
  );

/** Storage that removes every file asked for and remembers which. */
const removing = () => {
  const removed: string[] = [];
  const deleteObject: DeleteObject = async (key) => {
    removed.push(key);
    return await Promise.resolve(Result.ok(undefined));
  };
  return { deleteObject, removed };
};

const refusedRemoval = () =>
  Result.err(
    new OrganizationFileUsageError({
      message: "Ledger unavailable",
      reason: "storage_unavailable",
    }),
  );

type FileRow = Partial<typeof bufferObjectCleanupIntents.$inferInsert>;

const storeFile = async (row: FileRow = {}) => {
  const id = createSafeId<"pendingUpload">();
  const objectKey = `${ids.orgA}/${ids.wsA1}/${id}.docx`;
  await database.insert(bufferObjectCleanupIntents).values({
    id,
    nextAttemptAt: LONG_DUE,
    objectKey,
    organizationId: ids.orgA,
    status: ORPHANED,
    workspaceId: ids.wsA1,
    ...row,
  });
  return { id, objectKey };
};

const storedFile = async (id: SafeId<"pendingUpload">) =>
  (
    await database
      .select({
        attemptCount: bufferObjectCleanupIntents.attemptCount,
        status: bufferObjectCleanupIntents.status,
      })
      .from(bufferObjectCleanupIntents)
      .where(eq(bufferObjectCleanupIntents.id, id))
  ).at(0);

/** A chat about these matters, whose files belong to each of them. */
const chatAbout = async (dataWorkspaceIds: SafeId<"workspace">[]) => {
  await database
    .update(chatThreads)
    .set({ dataWorkspaceIds })
    .where(eq(chatThreads.id, ids.chatThreadGlobalA1));
  return ids.chatThreadGlobalA1;
};

test("a chat file is reserved for each of the chat's matters and left alone while it is being written", async () => {
  const chatThreadId = await chatAbout([ids.wsA1, ids.wsA2]);
  const file = `${ids.orgA}/scan.png`;
  const thumbnail = `${ids.orgA}/scan.thumbnail.webp`;

  const reserved = (
    await reserveObjectCleanupIntents({
      chatThreadId,
      objectKeys: [file, thumbnail],
      organizationId: ids.orgA,
      safeDb: memberSafeDb(),
      workspaceIds: [ids.wsA2, ids.wsA1, ids.wsA2],
    })
  ).unwrap();

  for (const objectKey of [file, thumbnail]) {
    const rows = await database
      .select({
        id: bufferObjectCleanupIntents.id,
        status: bufferObjectCleanupIntents.status,
        workspaceId: bufferObjectCleanupIntents.workspaceId,
      })
      .from(bufferObjectCleanupIntents)
      .where(eq(bufferObjectCleanupIntents.objectKey, objectKey));
    expect(
      rows.map(({ workspaceId }) => String(workspaceId)).toSorted(),
    ).toEqual([String(ids.wsA1), String(ids.wsA2)].toSorted());
    expect(rows.every(({ status }) => status === WRITING)).toBe(true);
    expect(reserved.get(objectKey)?.map(String).toSorted()).toEqual(
      rows.map(({ id }) => String(id)).toSorted(),
    );
  }
  const { deleteObject, removed } = removing();
  expect(
    await reconcileBufferObjectCleanupIntents({
      deleteObject,
      limit: 10,
      safeDb: rootSafeDb(),
    }),
  ).toBe(0);
  expect(removed).toEqual([]);
});

test("files are reserved all together or not at all", async () => {
  const chatThreadId = await chatAbout([ids.wsA1]);

  expect(
    await reserveObjectCleanupIntents({
      chatThreadId,
      // The second key is outside what this member may write.
      objectKeys: [`${ids.orgA}/scan.png`, `${ids.orgB}/scan.png`],
      organizationId: ids.orgA,
      safeDb: memberSafeDb(),
      workspaceIds: [ids.wsA1],
    }),
  ).toMatchObject({ status: "error" });
  expect(await database.$count(bufferObjectCleanupIntents)).toBe(0);
});

test("a file of a chat without a matter is reserved for the organization alone", async () => {
  await reserveObjectCleanupIntents({
    chatThreadId: ids.chatThreadGlobalA1,
    objectKeys: [`${ids.userA1}/note.png`],
    organizationId: ids.orgA,
    safeDb: memberSafeDb(),
    workspaceIds: [],
  }).then((result) => result.unwrap());

  expect(
    await database
      .select({
        organizationId: bufferObjectCleanupIntents.organizationId,
        workspaceId: bufferObjectCleanupIntents.workspaceId,
      })
      .from(bufferObjectCleanupIntents),
  ).toEqual([{ organizationId: ids.orgA, workspaceId: null }]);
});

const { ACTIVE, NOT_DELETING } = OBJECT_INTENT_WORKSPACE_AVAILABILITY;

test.each([
  { status: "archived", workspaceAvailability: ACTIVE, stored: 0 },
  { status: "archived", workspaceAvailability: NOT_DELETING, stored: 2 },
  { status: "deleting", workspaceAvailability: NOT_DELETING, stored: 0 },
] as const)(
  "with one of two matters $status, a file that needs them $workspaceAvailability stores $stored reservations",
  async ({ status, stored, workspaceAvailability }) => {
    const chatThreadId = await chatAbout([ids.wsA1, ids.wsA2]);
    await database
      .update(workspaces)
      .set({ status })
      .where(eq(workspaces.id, ids.wsA2));

    const reserved = await reserveObjectCleanupIntents({
      chatThreadId,
      objectKeys: [`${ids.orgA}/scan.png`],
      organizationId: ids.orgA,
      safeDb: memberSafeDb(),
      workspaceAvailability,
      workspaceIds: [ids.wsA1, ids.wsA2],
    });

    expect(reserved).toMatchObject(
      stored === 0
        ? {
            status: "error",
            error: { cause: { message: "Workspace is not active" } },
          }
        : { status: "ok" },
    );
    expect(await database.$count(bufferObjectCleanupIntents)).toBe(stored);
  },
);

test.each(["object-deleted", "cleanup-required", "write-uncertain"] as const)(
  "a writer that no longer owns one of its files settles none of them: %s",
  async (objectState) => {
    const owned = await storeFile({ status: WRITING });
    const lost = await storeFile({ status: ORPHANED });

    expect(
      await settleObjectCleanupIntentsAfterWriter({
        intentIds: [owned.id, lost.id],
        objectState,
        safeDb: rootSafeDb(),
      }),
    ).toMatchObject({
      status: "error",
      error: {
        cause: { message: "Object cleanup settlement ownership was lost" },
      },
    });
    expect(await storedFile(owned.id)).toMatchObject({ status: WRITING });
    expect(await storedFile(lost.id)).toMatchObject({ status: ORPHANED });
  },
);

test("deleting a matter or an organization hands over only its own files still being written, each for its full time", async () => {
  // Enough attempts to be let go, were they not counted anew.
  const waiting = {
    attemptCount: 11,
    nextAttemptAt: NOT_DUE,
    status: WRITING,
  };
  const inMatter = await storeFile(waiting);
  const inOtherMatter = await storeFile({ ...waiting, workspaceId: ids.wsA2 });
  const inNoMatter = await storeFile({ ...waiting, workspaceId: null });
  await storeFile({
    ...waiting,
    organizationId: ids.orgB,
    workspaceId: ids.wsB1,
  });
  await storeFile({ ...waiting, status: ORPHANED });
  await storeFile({ ...waiting, status: RECOVERING });

  const removedAfter = async (
    scope: Parameters<typeof releaseObjectCleanupIntentsForLifecycle>[1],
  ) => {
    (
      await rootSafeDb()(
        async (tx) => await releaseObjectCleanupIntentsForLifecycle(tx, scope),
      )
    ).unwrap();
    const { deleteObject, removed } = removing();
    await reconcileBufferObjectCleanupIntents({
      deleteObject,
      limit: 10,
      safeDb: rootSafeDb(),
    });
    return removed.toSorted();
  };

  expect(
    await removedAfter({
      organizationId: ids.orgA,
      type: "workspace",
      workspaceId: ids.wsA1,
    }),
  ).toEqual([inMatter.objectKey]);
  expect(
    await removedAfter({ organizationId: ids.orgA, type: "organization" }),
  ).toEqual([inOtherMatter.objectKey, inNoMatter.objectKey].toSorted());
  for (const { id } of [inMatter, inOtherMatter, inNoMatter]) {
    expect(await storedFile(id)).toEqual({
      attemptCount: 1,
      status: RECOVERING,
    });
  }
});

test("a removed file is let go once nobody can write it any more; every other one is tried again, after up to a day", async () => {
  // Minutes until the next attempt, after this many before it.
  const waits = [
    [0, 1],
    [1, 2],
    [3, 8],
    [10, 1024],
    [11, 1440],
    [20, 1440],
  ] as const;
  const answers = {
    refused: refusedRemoval,
    removed: () => Result.ok(undefined),
    thrown: () => {
      throw new DOMException("Storage is away", "NetworkError");
    },
  };
  const files = await Promise.all(
    [ORPHANED, RECOVERING, WRITING].flatMap((status) =>
      waits.flatMap(([attemptCount, wait]) =>
        (["refused", "removed", "thrown"] as const).map(async (answer) => ({
          ...(await storeFile({ attemptCount, status })),
          answer,
          attemptCount,
          status,
          wait,
        })),
      ),
    ),
  );

  // One transaction holds the database's clock still.
  const left = await database.transaction(async (tx) => {
    expect(
      await reconcileBufferObjectCleanupIntents({
        deleteObject: async (key) => {
          const file = files.find(({ objectKey }) => objectKey === key);
          return await Promise.resolve(
            answers[file?.answer ?? panic("Only stored files are removed")](),
          );
        },
        limit: files.length,
        safeDb: safeDbFromScoped(transactionScopedDb(tx)),
      }),
    ).toBe(files.length);
    return await tx
      .select({
        attemptCount: bufferObjectCleanupIntents.attemptCount,
        id: bufferObjectCleanupIntents.id,
        status: bufferObjectCleanupIntents.status,
        wait: sql`extract(epoch FROM ${bufferObjectCleanupIntents.nextAttemptAt} - now()) / 60`.mapWith(
          Number,
        ),
      })
      .from(bufferObjectCleanupIntents);
  });

  const byId = new Map(left.map(({ id, ...row }) => [id, row]));
  for (const { answer, attemptCount, id, status, wait } of files) {
    // A late write may still arrive for more than a day after the writer.
    const letGo =
      answer === "removed" &&
      (status === ORPHANED || (status === RECOVERING && attemptCount >= 11));
    expect({ answer, attemptCount, status, row: byId.get(id) }).toEqual({
      answer,
      attemptCount,
      status,
      row: letGo
        ? undefined
        : {
            attemptCount: attemptCount + 1,
            status: status === WRITING ? RECOVERING : status,
            wait,
          },
    });
  }
});

test("the files waiting longest are removed first, and none before its time", async () => {
  const second = await storeFile({
    nextAttemptAt: new Date("2001-01-01T00:00:00.000Z"),
  });
  const first = await storeFile();
  await storeFile({ nextAttemptAt: NOT_DUE });
  const { deleteObject, removed } = removing();

  for (const claimed of [1, 1, 0]) {
    expect(
      await reconcileBufferObjectCleanupIntents({
        deleteObject,
        limit: 1,
        safeDb: rootSafeDb(),
      }),
    ).toBe(claimed);
  }
  expect(removed).toEqual([first.objectKey, second.objectKey]);
});

test("a file its writer reports as uncertain during the last removal is not let go", async () => {
  const { id } = await storeFile({ attemptCount: 11, status: RECOVERING });

  await reconcileBufferObjectCleanupIntents({
    deleteObject: async () => {
      const settled = await settleObjectCleanupIntentsAfterWriter({
        intentIds: [id],
        objectState: "write-uncertain",
        safeDb: rootSafeDb(),
      });
      settled.unwrap();
      return Result.ok(undefined);
    },
    limit: 1,
    safeDb: rootSafeDb(),
  });

  expect(await storedFile(id)).toEqual({ attemptCount: 0, status: RECOVERING });
});

type UploadRow = Partial<typeof pendingUploads.$inferInsert>;

const storeUpload = async (row: UploadRow = {}) => {
  const id = createSafeId<"pendingUpload">();
  const reservedFileId = Bun.randomUUIDv7();
  await database.insert(pendingUploads).values({
    claimedAt: LONG_DUE,
    claimedByRequestId: "the writer",
    declaredMime: DOCX_MIME_TYPE,
    declaredName: "Contract.docx",
    declaredSha256: "0".repeat(64),
    declaredSize: 1,
    expiresAt: LONG_DUE,
    id,
    organizationId: ids.orgA,
    purpose: "entity_create",
    purposeData: {
      type: "entity_create",
      propertyId: ids.filePropertyA1,
      reservedFileId,
    },
    status: "scanning",
    userId: ids.userA1,
    workspaceId: ids.wsA1,
    ...row,
  });
  return {
    id,
    objectKey: `${ids.orgA}/${ids.wsA1}/${reservedFileId}.docx`,
    reservedFileId,
  };
};

const storedUpload = async (id: SafeId<"pendingUpload">) =>
  (
    await database
      .select({
        finalizedAt: pendingUploads.finalizedAt,
        rejectReason: pendingUploads.rejectReason,
        status: pendingUploads.status,
      })
      .from(pendingUploads)
      .where(eq(pendingUploads.id, id))
  ).at(0);

/** Half of a pass goes to uploads, half to files handed over. */
const reconcileAll = async (deleteObject: DeleteObject, signal?: AbortSignal) =>
  await reconcileStaleBufferIntentsGlobally({
    deleteObject,
    limit: 20,
    safeDb: rootSafeDb(),
    signal,
  });

test("the file of an abandoned upload is removed and looked for again, since its writer may still finish", async () => {
  const created = await storeUpload();
  const versionFileId = Bun.randomUUIDv7();
  const version = await storeUpload({
    purpose: "entity_version",
    purposeData: {
      type: "entity_version",
      entityId: ids.entityA1,
      reservedFileId: versionFileId,
    },
    status: "failed",
  });
  const files = [
    created.objectKey,
    `${ids.orgA}/${ids.wsA1}/${versionFileId}.docx`,
  ].toSorted();
  const { deleteObject, removed } = removing();

  expect(await reconcileAll(deleteObject)).toBe(2);
  expect(removed.toSorted()).toEqual(files);
  expect(await storedUpload(created.id)).toEqual({
    finalizedAt: null,
    rejectReason: "Reconciled abandoned server-generated entity bytes",
    status: "failed",
  });
  expect(await storedUpload(version.id)).toEqual({
    finalizedAt: null,
    rejectReason: "Reconciled abandoned server-generated version bytes",
    status: "failed",
  });

  expect(await reconcileAll(deleteObject)).toBe(0);
  await database
    .update(pendingUploads)
    .set({ claimedAt: LONG_DUE })
    .where(inArray(pendingUploads.id, [created.id, version.id]));
  expect(await reconcileAll(deleteObject)).toBe(2);
  expect(removed.toSorted()).toEqual([...files, ...files].toSorted());
});

test("the file of an upload that is under way, over or not the server's own is never removed", async () => {
  const { id: underWay } = await storeUpload();
  await database
    .update(pendingUploads)
    .set({ claimedAt: dbClock.fromNow(0) })
    .where(eq(pendingUploads.id, underWay));
  await storeUpload({ status: "pending" });
  await storeUpload({ status: "finalized" });
  await storeUpload({ status: "rejected" });
  await storeUpload({
    purposeData: { type: "entity_create", propertyId: ids.filePropertyA1 },
  });
  const { deleteObject, removed } = removing();

  expect(await reconcileAll(deleteObject)).toBe(0);
  expect(removed).toEqual([]);
});

test("an upload whose file cannot be removed waits its turn again", async () => {
  const { id } = await storeUpload();
  const refuse: DeleteObject = async () =>
    await Promise.resolve(refusedRemoval());

  expect(await reconcileAll(refuse)).toBe(1);
  expect(await storedUpload(id)).toEqual({
    finalizedAt: null,
    rejectReason: null,
    status: "scanning",
  });
  expect(await reconcileAll(refuse)).toBe(0);
});

/** A member's claim on the file of a new document. */
const claimAs = async (userId: SafeId<"user">) =>
  await reserveBufferIntent({
    fileName: "Contract.docx",
    mimeType: DOCX_MIME_TYPE,
    organizationId: ids.orgA,
    purpose: "entity_create",
    purposeData: {
      type: "entity_create",
      propertyId: ids.filePropertyA1,
      reservedFileId: Bun.randomUUIDv7(),
    },
    safeDb: memberSafeDb(),
    sha256Hex: "0".repeat(64),
    sizeBytes: 1,
    userId,
    workspaceId: ids.wsA1,
  });

test("only a claim in a matter that takes no writes is told apart from a failed one", async () => {
  const refusalOf = async (userId: SafeId<"user">) => {
    const claimed = await claimAs(userId);
    return Result.isError(claimed)
      ? isBufferIntentWorkspaceUnavailableError(claimed.error)
      : panic("The claim was made");
  };

  // The database refuses the row of somebody who does not exist.
  expect(await refusalOf(mintAuthProviderId<"user">())).toBe(false);

  await database
    .update(workspaces)
    .set({ status: WORKSPACE_STATUS.archived })
    .where(eq(workspaces.id, ids.wsA1));
  expect(await refusalOf(ids.userA1)).toBe(true);
});

test("an upload its writer closes during the removal keeps the writer's reason", async () => {
  const intent = (await claimAs(ids.userA1)).unwrap();
  await database
    .update(pendingUploads)
    .set({ claimedAt: LONG_DUE })
    .where(eq(pendingUploads.id, intent.id));

  await reconcileAll(async () => {
    await abandonBufferIntent({
      intent,
      reason: "The document was refused",
      safeDb: memberSafeDb(),
      telemetry: BUFFER_INTENT_TELEMETRY.entity_create,
    });
    return Result.ok(undefined);
  });

  expect(await storedUpload(intent.id)).toEqual({
    finalizedAt: expect.any(Date),
    rejectReason: "The document was refused",
    status: "rejected",
  });
});

test("a pass the scheduler stops ends its removals and lets nothing go", async () => {
  const upload = await storeUpload();
  const file = await storeFile({ nextAttemptAt: NOT_DUE });
  const heard: boolean[] = [];
  const stopped = () => {
    const controller = new AbortController();
    const deleteObject: DeleteObject = async (_key, signal) => {
      controller.abort();
      heard.push(signal.aborted);
      signal.throwIfAborted();
      return await Promise.resolve(Result.ok(undefined));
    };
    return { deleteObject, signal: controller.signal };
  };

  const uploads = stopped();
  expect(
    await rejectionOf(reconcileAll(uploads.deleteObject, uploads.signal)),
  ).toMatchObject({ name: "AbortError" });
  expect(await storedUpload(upload.id)).toMatchObject({
    rejectReason: null,
    status: "scanning",
  });

  await database
    .update(bufferObjectCleanupIntents)
    .set({ nextAttemptAt: LONG_DUE })
    .where(eq(bufferObjectCleanupIntents.id, file.id));
  expect(
    await rejectionOf(
      reconcileBufferObjectCleanupIntents({
        ...stopped(),
        limit: 1,
        safeDb: rootSafeDb(),
      }),
    ),
  ).toMatchObject({ name: "AbortError" });
  expect(await storedFile(file.id)).toEqual({
    attemptCount: 1,
    status: ORPHANED,
  });
  expect(heard).toEqual([true, true]);
});
