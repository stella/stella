import { Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";

import { compareCodeUnit } from "@stll/collation";
import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { organization } from "@/api/db/auth-schema";
import {
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
  desktopEditSessions,
  entities,
  folioCollabRooms,
  legalHolds,
  pendingUploads,
  unsavedDocumentCopies,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import {
  reconcileBufferObjectCleanupIntents,
  retireOwedObjectDeletionsInTransaction,
} from "@/api/lib/buffer-intent-reconciliation";
import {
  deleteOrganizationFilesWithSignal,
  deleteOrganizationFileWithSignal,
} from "@/api/lib/files/delete-organization-file";
import { unsavedCopyObjectKey } from "@/api/lib/files/unsaved-copy-object-key";
import { scheduleDesktopEditCheckpointCleanup } from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-cleanup";
import { legacyTmpUploadKey, tmpUploadKey } from "@/api/lib/uploads/runtime";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { retainedObjectsAcross } from "@/api/lib/workspaces/legal-holds/holds";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const workerState = createTestState({
  file: import.meta.path,
  config: envBase,
});
const clock = createTestClock();
const ids = createTestIds();
/** A document of the matter that no row below names. */
const heldDocumentId = createSafeId<"entity">();
let db: TestDatabase;
let fake: FakeS3;

workerState.beforeAll(async () => {
  db = await getTestDb();
  await setupRlsTestData(db, ids);
  await db.insert(entities).values({
    id: heldDocumentId,
    workspaceId: ids.wsA1,
    name: "Held",
    kind: "document",
  });
  fake = startFakeS3();
  workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", false);
});

afterAll(async () => {
  fake.stop();
  await db.delete(legalHolds).where(eq(legalHolds.organizationId, ids.orgA));
  await releaseTestDb();
});

type FileUsageDb = NonNullable<
  NonNullable<
    Parameters<typeof deleteOrganizationFileWithSignal>[2]
  >["fileUsageDb"]
>;

const erase = async (key: string, signal = new AbortController().signal) =>
  await deleteOrganizationFileWithSignal(key, signal, {
    fileUsageDb: asTestRaw<FileUsageDb>(db),
  });

const stored = (key: string) => fake.objects.has(`${envBase.S3_BUCKET}/${key}`);

const objectKey = (fileId: string, extension: string) =>
  `${ids.orgA}/${ids.wsA1}/${fileId}.${extension}`;

const room = async () => {
  const yjsSnapshotFileId = createSafeId<"userFile">();
  const docxCheckpointFileId = createSafeId<"userFile">();
  const id = createSafeId<"folioCollabRoom">();
  await db.insert(folioCollabRooms).values({
    id,
    workspaceId: ids.wsA1,
    entityId: ids.entityA1,
    propertyId: ids.filePropertyA1,
    baseVersionId: ids.entityVersionA1,
    sourceVersionId: ids.entityVersionA1,
    fileName: "Lease",
    yjsSnapshotFileId,
    docxCheckpointFileId,
  });
  return {
    docxCheckpointFileId,
    yjsSnapshotFileId,
    forget: async () => {
      await db.delete(folioCollabRooms).where(eq(folioCollabRooms.id, id));
    },
  };
};

const upload = async (
  values: Pick<typeof pendingUploads.$inferInsert, "status"> & {
    reservedFileId?: string;
  },
) => {
  const id = createSafeId<"pendingUpload">();
  const { reservedFileId, status } = values;
  await db.insert(pendingUploads).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    userId: ids.userA1,
    purpose: "entity_version",
    purposeData: {
      type: "entity_version",
      entityId: ids.entityA1,
      ...(reservedFileId === undefined ? {} : { reservedFileId }),
    },
    declaredName: "Lease",
    declaredMime: "application/pdf",
    declaredSize: 10,
    declaredSha256: "a".repeat(64),
    status,
    expiresAt: new Date(clock.now()),
  });
  return {
    id,
    forget: async () => {
      await db.delete(pendingUploads).where(eq(pendingUploads.id, id));
    },
  };
};

const intent = async (
  key: string,
  status: (typeof bufferObjectCleanupIntents.$inferInsert)["status"] = "orphaned",
) => {
  const id = createSafeId<"pendingUpload">();
  await db.insert(bufferObjectCleanupIntents).values({
    id,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    objectKey: key,
    status,
  });
  return {
    id,
    key,
    forget: async () => {
      await db
        .delete(bufferObjectCleanupIntents)
        .where(eq(bufferObjectCleanupIntents.id, id));
    },
  };
};

type Named = { key: string; forget: () => Promise<void> };

/** Each kind of row that names an object of the matter. */
const NAMED_OBJECTS: [name: string, name: () => Promise<Named>][] = [
  [
    "a room's current snapshot",
    async () => {
      const { forget, yjsSnapshotFileId } = await room();
      return { forget, key: objectKey(yjsSnapshotFileId, "bin") };
    },
  ],
  [
    "a room's checkpoint",
    async () => {
      const { docxCheckpointFileId, forget } = await room();
      return { forget, key: objectKey(docxCheckpointFileId, "docx") };
    },
  ],
  [
    "a room's retired snapshot",
    async () => {
      const key = objectKey(Bun.randomUUIDv7(), "bin");
      return await intent(key);
    },
  ],
  [
    "a desktop edit's checkpoint",
    async () => {
      const id = createSafeId<"desktopEditSession">();
      const checkpointFileId = createSafeId<"userFile">();
      await db.insert(desktopEditSessions).values({
        id,
        workspaceId: ids.wsA1,
        entityId: ids.entityA1,
        propertyId: ids.filePropertyA1,
        baseVersionId: ids.entityVersionA1,
        createdBy: ids.userA1,
        fileName: "Lease",
        fileType: "docx",
        checkpointFileId,
        sessionTokenHash: Bun.randomUUIDv7(),
        tokenExpiresAt: new Date(clock.now()),
        status: "expired",
      });
      return {
        key: objectKey(checkpointFileId, "docx"),
        forget: async () => {
          await db
            .delete(desktopEditSessions)
            .where(eq(desktopEditSessions.id, id));
        },
      };
    },
  ],
  [
    "a person's unsaved copy",
    async () => {
      const id = createSafeId<"unsavedDocumentCopy">();
      const fileId = createSafeId<"userFile">();
      await db.insert(unsavedDocumentCopies).values({
        id,
        workspaceId: ids.wsA1,
        entityId: ids.entityA1,
        sessionId: createSafeId<"desktopEditSession">(),
        propertyId: createSafeId<"property">(),
        createdBy: ids.userA1,
        fileName: "Lease",
        revision: 1,
        format: "docx",
        fileId,
        sizeBytes: 1,
        sha256Hex: "a".repeat(64),
      });
      return {
        key: unsavedCopyObjectKey({
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          fileId,
          format: "docx",
        }),
        forget: async () => {
          await db
            .delete(unsavedDocumentCopies)
            .where(eq(unsavedDocumentCopies.id, id));
        },
      };
    },
  ],
  [
    "the kept draft of a deleted document",
    async () => {
      const id = createSafeId<"desktopEditSession">();
      const checkpointFileId = createSafeId<"userFile">();
      await db.insert(desktopEditSessions).values({
        id,
        workspaceId: ids.wsA1,
        entityId: null,
        propertyId: ids.filePropertyA1,
        baseVersionId: null,
        createdBy: ids.userA1,
        fileName: "Lease",
        fileType: "docx",
        checkpointFileId,
        sessionTokenHash: Bun.randomUUIDv7(),
        tokenExpiresAt: new Date(clock.now()),
        status: "revoked",
        closeReason: "document_deleted",
      });
      return {
        key: objectKey(checkpointFileId, "docx"),
        forget: async () => {
          await db
            .delete(desktopEditSessions)
            .where(eq(desktopEditSessions.id, id));
        },
      };
    },
  ],
  [
    "an upload's staged file",
    async () => {
      const { forget, id } = await upload({ status: "failed" });
      return {
        forget,
        key: tmpUploadKey({
          organizationId: ids.orgA,
          workspaceId: ids.wsA1,
          uploadId: id,
        }),
      };
    },
  ],
  [
    "an upload staged outside its matter's prefix",
    async () => {
      const { forget, id } = await upload({ status: "rejected" });
      return { forget, key: legacyTmpUploadKey(id) };
    },
  ],
  [
    "an upload's reserved file",
    async () => {
      const reservedFileId = Bun.randomUUIDv7();
      const { forget } = await upload({ status: "scanning", reservedFileId });
      return { forget, key: objectKey(reservedFileId, "pdf") };
    },
  ],
];

type SelectingTransaction = ReturnType<typeof testTransaction>;

/** The transaction, running `after` once each query built on it answered. */
const afterEachSelect = (
  tx: SelectingTransaction,
  after: () => Promise<void>,
): SelectingTransaction => {
  const answering = (query: object): object =>
    new Proxy(query, {
      get: (target, property) => {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") {
          return value;
        }
        return (...args: readonly unknown[]) => {
          if (property === "then") {
            const [resolve, reject] = args;
            return Promise.resolve(asTestRaw<PromiseLike<unknown>>(target))
              .then(async (rows) => {
                await after();
                return rows;
              })
              .then(asTestRaw(resolve), asTestRaw(reject));
          }
          const result: unknown = Reflect.apply(value, target, args);
          return typeof result === "object" && result !== null
            ? answering(result)
            : result;
        };
      },
    });
  return new Proxy(tx, {
    get: (target, property) => {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") {
        return value;
      }
      return (...args: readonly unknown[]) => {
        const result: unknown = Reflect.apply(value, target, args);
        return property === "select" && typeof result === "object" && result
          ? answering(result)
          : result;
      };
    },
  });
};

/** Holds one document of the matter while `run` runs. */
const whileHeld = async (run: () => Promise<void>) => {
  const id = createSafeId<"legalHold">();
  await db.insert(legalHolds).values({
    id,
    organizationId: ids.orgA,
    scopeType: "entity",
    entityId: heldDocumentId,
    placedBy: ids.userA1,
    reason: "Preserve matter evidence",
  });
  // Released, not removed: the row of an ended hold stays.
  const release = async () => {
    await db
      .update(legalHolds)
      .set({
        releasedAt: new Date(clock.now()),
        releasedBy: ids.userA1,
        releaseReason: "The matter is closed",
      })
      .where(eq(legalHolds.id, id));
  };
  try {
    await run();
  } finally {
    await release();
  }
};

describe("a deletion of several objects", () => {
  const eraseAll = async (keys: string[]) =>
    await deleteOrganizationFilesWithSignal(
      keys,
      new AbortController().signal,
      { fileUsageDb: asTestRaw<FileUsageDb>(db) },
    );

  test("a held object delays only itself, in its chunk and before later ones", async () => {
    const held = await intent(objectKey(Bun.randomUUIDv7(), "bin"));
    const free = Array.from({ length: 60 }, () =>
      objectKey(Bun.randomUUIDv7(), "pdf"),
    );
    const keys = [held.key, ...free];
    for (const key of keys) {
      fake.put(envBase.S3_BUCKET, key, "content");
    }
    try {
      await whileHeld(async () => {
        const refused = await eraseAll(keys);
        expect(Result.isError(refused) && refused.error).toBeInstanceOf(
          LegalHoldActiveError,
        );
        expect(keys.filter(stored)).toEqual([held.key]);
      });
      expect(Result.isOk(await eraseAll(keys))).toBe(true);
      expect(keys.filter(stored)).toEqual([]);
    } finally {
      await held.forget();
    }
  });

  test("a name in one matter keeps nothing of another", async () => {
    // Both matters are held; the row names the object in the first one only.
    const fileId = Bun.randomUUIDv7();
    const named = await intent(objectKey(fileId, "bin"));
    const other = `${ids.orgA}/${ids.wsA2}/${fileId}.bin`;
    const secondId = createSafeId<"entity">();
    const secondHoldId = createSafeId<"legalHold">();
    await db.insert(entities).values({
      id: secondId,
      workspaceId: ids.wsA2,
      name: "Held elsewhere",
      kind: "document",
    });
    await db.insert(legalHolds).values({
      id: secondHoldId,
      organizationId: ids.orgA,
      scopeType: "entity",
      entityId: secondId,
      placedBy: ids.userA1,
      reason: "Preserve matter evidence",
    });
    for (const key of [named.key, other]) {
      fake.put(envBase.S3_BUCKET, key, "content");
    }
    try {
      await whileHeld(async () => {
        await eraseAll([named.key, other]);
        expect([named.key, other].filter(stored)).toEqual([named.key]);
      });
    } finally {
      await named.forget();
      await db.delete(legalHolds).where(eq(legalHolds.id, secondHoldId));
      await db.delete(entities).where(eq(entities.id, secondId));
      fake.objects.delete(`${envBase.S3_BUCKET}/${named.key}`);
    }
  });

  test("a key of an unknown form is refused, and the others go", async () => {
    const free = objectKey(Bun.randomUUIDv7(), "pdf");
    const unknown = ["archive/lease.pdf", "tmp/lease.pdf", "lease.pdf"];
    for (const key of [free, ...unknown]) {
      fake.put(envBase.S3_BUCKET, key, "content");
    }
    for (const key of unknown) {
      const refused = await erase(key);
      expect(Result.isError(refused), key).toBe(true);
    }
    expect(Result.isError(await eraseAll([free, ...unknown]))).toBe(true);
    expect([free, ...unknown].filter(stored)).toEqual(unknown);
  });

  test("an export goes while its whole matter is held", async () => {
    const holdId = createSafeId<"legalHold">();
    await db.insert(legalHolds).values({
      id: holdId,
      organizationId: ids.orgA,
      scopeType: "matter",
      workspaceId: ids.wsA1,
      placedBy: ids.userA1,
      reason: "Preserve matter evidence",
    });
    const key = `exports/${ids.orgA}/${ids.wsA1}/${Bun.randomUUIDv7()}.pdf`;
    fake.put(envBase.S3_BUCKET, key, "content");
    try {
      expect(Result.isOk(await erase(key))).toBe(true);
      expect(stored(key)).toBe(false);
    } finally {
      await db.delete(legalHolds).where(eq(legalHolds.id, holdId));
    }
  });
});

describe("an object that a row of a held matter names", () => {
  test.each(NAMED_OBJECTS)(
    "%s stays while any hold is on the matter, and goes after it",
    async (_, name) => {
      const { forget, key } = await name();
      fake.put(envBase.S3_BUCKET, key, "content");
      try {
        await whileHeld(async () => {
          const refused = await erase(key);
          expect(Result.isError(refused) && refused.error).toBeInstanceOf(
            LegalHoldActiveError,
          );
          expect(stored(key)).toBe(true);
        });
        expect(Result.isOk(await erase(key))).toBe(true);
        expect(stored(key)).toBe(false);
      } finally {
        await forget();
      }
    },
  );

  const whileMatterHeld = async (run: () => Promise<void>) => {
    const holdId = createSafeId<"legalHold">();
    await db.insert(legalHolds).values({
      id: holdId,
      organizationId: ids.orgA,
      scopeType: "matter",
      workspaceId: ids.wsA1,
      placedBy: ids.userA1,
      reason: "Preserve matter evidence",
    });
    try {
      await run();
    } finally {
      await db.delete(legalHolds).where(eq(legalHolds.id, holdId));
    }
  };

  const HOLDS = [
    ["a document", whileHeld],
    ["the matter", whileMatterHeld],
  ] as const;

  describe.each(HOLDS)("with a hold on %s", (_, whileHoldStands) => {
    test("of the cleanup records, only a replaced draft's lets its object go", async () => {
      const kept: string[] = [];
      for (const status of Object.values(BUFFER_OBJECT_CLEANUP_INTENT_STATUS)) {
        const key = objectKey(Bun.randomUUIDv7(), "docx");
        // db-await-in-loop: one record at a time stands beside the hold
        const { forget } = await intent(key, status);
        fake.put(envBase.S3_BUCKET, key, "content");
        try {
          await whileHoldStands(async () => {
            await erase(key);
          });
          if (stored(key)) {
            kept.push(status);
          }
        } finally {
          await forget();
          fake.objects.delete(`${envBase.S3_BUCKET}/${key}`);
        }
      }
      expect(kept.toSorted(compareCodeUnit)).toEqual([
        "orphaned",
        "recovering",
        "writing",
      ]);
    });

    test.each(NAMED_OBJECTS)(
      "%s stays though a record calls it a replaced draft",
      async (__, name) => {
        const { forget, key } = await name();
        const record = await intent(key, "replaced_draft");
        fake.put(envBase.S3_BUCKET, key, "content");
        try {
          await whileHoldStands(async () => {
            const refused = await erase(key);
            expect(Result.isError(refused) && refused.error).toBeInstanceOf(
              LegalHoldActiveError,
            );
            expect(stored(key)).toBe(true);
          });
        } finally {
          await record.forget();
          await forget();
          fake.objects.delete(`${envBase.S3_BUCKET}/${key}`);
        }
      },
    );
  });

  test("an object no row names goes while another document is held", async () => {
    const key = objectKey(Bun.randomUUIDv7(), "pdf");
    fake.put(envBase.S3_BUCKET, key, "content");
    await whileHeld(async () => {
      expect(Result.isOk(await erase(key))).toBe(true);
    });
    expect(stored(key)).toBe(false);
  });

  test("a finalized upload no longer names its staged file", async () => {
    const { forget, id } = await upload({ status: "finalized" });
    const key = tmpUploadKey({
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      uploadId: id,
    });
    fake.put(envBase.S3_BUCKET, key, "content");
    try {
      await whileHeld(async () => {
        expect(Result.isOk(await erase(key))).toBe(true);
      });
      expect(stored(key)).toBe(false);
    } finally {
      await forget();
    }
  });

  test("an upload finalized while its hold is read is refused with that hold", async () => {
    const { forget, id } = await upload({ status: "rejected" });
    const key = tmpUploadKey({
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      uploadId: id,
    });
    let reads = 0;
    const answer = async () =>
      await db.transaction(async (tx) => {
        const finalizing = afterEachSelect(testTransaction(tx), async () => {
          reads += 1;
          await tx
            .update(pendingUploads)
            .set({ status: "finalized" })
            .where(eq(pendingUploads.id, id));
        });
        return await retainedObjectsAcross({
          tx: finalizing,
          organizationIds: [ids.orgA],
          objectKeys: [key],
        });
      });
    try {
      await whileHeld(async () => {
        const held = await answer();
        expect(held?.error).toBeInstanceOf(LegalHoldActiveError);
        expect([...(held?.objectKeys ?? [])]).toEqual([key]);
        expect(reads).toBeGreaterThan(0);
        // The finalized upload names it no longer.
        expect(await answer()).toBeNull();
      });
    } finally {
      await forget();
    }
  });

  test("the cleanup of a retired snapshot runs again after the hold ends", async () => {
    const key = objectKey(Bun.randomUUIDv7(), "bin");
    const { forget, id } = await intent(key);
    fake.put(envBase.S3_BUCKET, key, "content");
    const reconcile = async () => {
      await db
        .update(bufferObjectCleanupIntents)
        .set({ nextAttemptAt: new Date(0) })
        .where(eq(bufferObjectCleanupIntents.id, id));
      await reconcileBufferObjectCleanupIntents({
        safeDb: asTestRaw<
          Parameters<typeof reconcileBufferObjectCleanupIntents>[0]["safeDb"]
        >(async (run: (tx: unknown) => Promise<unknown>) =>
          Result.ok(await db.transaction(async (tx) => await run(tx))),
        ),
        limit: 100,
        deleteObject: erase,
      });
    };
    const left = async () =>
      await db.$count(
        bufferObjectCleanupIntents,
        eq(bufferObjectCleanupIntents.id, id),
      );
    try {
      await whileHeld(async () => {
        const analytics = installRecordingAnalytics();
        try {
          await reconcile();
          // A delay by a hold is no failure to report.
          expect(analytics.exceptions()).toEqual([]);
        } finally {
          analytics.restore();
        }
        expect(stored(key)).toBe(true);
        expect(await left()).toBe(1);
      });
      await reconcile();
      expect(stored(key)).toBe(false);
      expect(await left()).toBe(0);
    } finally {
      await forget();
    }
  });
});

test("a member's close retires the cleanup records it wrote, and no other", async () => {
  const memberDb = createSafeDb(db, [ids.wsA1], ids.orgA, ids.userA1);
  const checkpoint = () => ({
    checkpointFileId: createSafeId<"userFile">(),
    checkpointSizeBytes: 7,
    fileType: "docx" as const,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
  });
  const schedule = async () =>
    Result.unwrap(
      await memberDb(
        async (tx) =>
          await scheduleDesktopEditCheckpointCleanup(testTransaction(tx), {
            now: new Date(clock.now()),
            sessions: [checkpoint()],
          }),
      ),
    );
  const written = await schedule();
  const others = await schedule();
  const left = async () =>
    (
      await db
        .select({ id: bufferObjectCleanupIntents.id })
        .from(bufferObjectCleanupIntents)
        .where(inArray(bufferObjectCleanupIntents.id, [...written, ...others]))
    ).map(({ id }) => id);
  try {
    expect((await left()).toSorted()).toEqual(
      [...written, ...others].toSorted(),
    );
    // The request role's column grants decide whether this may run at all.
    Result.unwrap(
      await memberDb(
        async (tx) =>
          await retireOwedObjectDeletionsInTransaction({
            tx: testTransaction(tx),
            intentIds: written,
          }),
      ),
    );
    expect(await left()).toEqual(others);
  } finally {
    await db
      .delete(bufferObjectCleanupIntents)
      .where(inArray(bufferObjectCleanupIntents.id, others));
  }
});

test("an organization whose id no generator made owns its objects by its row", async () => {
  const organizationId = toSafeId<"organization">(
    `fixed-id-${Bun.randomUUIDv7()}`,
  );
  const key = `${organizationId}/${ids.wsA1}/${createSafeId<"userFile">()}.pdf`;
  fake.put(envBase.S3_BUCKET, key, "content");
  expect(Result.isError(await erase(key))).toBe(true);
  expect(stored(key)).toBe(true);

  await db.insert(organization).values({
    id: organizationId,
    name: "Fixed",
    slug: organizationId,
    createdAt: new Date(clock.now()),
  });
  Result.unwrap(await erase(key));
  expect(stored(key)).toBe(false);
});
