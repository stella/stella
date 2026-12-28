import { Result } from "better-result";
import { afterAll, describe, expect, test } from "bun:test";
import { eq, sql, TransactionRollbackError } from "drizzle-orm";
import * as fc from "fast-check";

import { FINALIZE_CLAIM_TIMEOUT_MS } from "@stll/api-contract";
import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";
import { assertProperty, propertyConfig } from "@stll/property-testing";
import { createTestState } from "@stll/test-state";

import { organization, user } from "@/api/db/auth-schema";
import { safeDbFromScoped } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import {
  entities,
  entityVersions,
  fields,
  pendingUploads,
  properties,
  workspaces,
} from "@/api/db/schema";
import { env } from "@/api/env";
import uploadEntity from "@/api/handlers/entities/upload";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type {
  TestDatabase,
  TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

import {
  checkEntityCreateCapacityForInsert,
  countActiveEntityCreateReservations,
  resolveEntityCreateFileName,
  validateEntityCreateCapacity,
} from "./entity-create";

const testState = createTestState({ file: import.meta.path, config: env });

const SHA_256_HEX = "a".repeat(64);

let testDb: TestDatabase;

testState.beforeAll(async () => {
  testDb = await getTestDb();
}, 30_000);

afterAll(async () => {
  await releaseTestDb();
});

type RolledBackTxCallback<T> = (tx: TestDatabaseTransaction) => Promise<T>;

// Without a parent this rolls back a fresh transaction; inside `parent` it
// rolls back a savepoint, so shared seed data outlives each sample.
const runRolledBack = async <T>(
  callback: RolledBackTxCallback<T>,
  parent?: TestDatabaseTransaction,
): Promise<T> => {
  let value: T | undefined;
  const captureThenRollBack = async (tx: TestDatabaseTransaction) => {
    await tx.execute(sql.raw("RESET ROLE"));
    // oxlint-disable-next-line node/callback-return -- must call tx.rollback() after capturing the value
    value = await callback(tx);
    tx.rollback();
  };
  try {
    await (parent === undefined
      ? testDb.transaction(captureThenRollBack)
      : parent.transaction(captureThenRollBack));
  } catch (error) {
    if (error instanceof TransactionRollbackError && value !== undefined) {
      return value;
    }
    throw error;
  }

  if (value === undefined) {
    throw new Error("Rolled-back test transaction did not return a value");
  }
  return value;
};

type SeedFileEntityOptions = {
  tx: TestDatabaseTransaction;
  seededWorkspaceId: SafeId<"workspace">;
  seededPropertyId: SafeId<"property">;
  seededParentId: SafeId<"entity"> | null;
  fileName: string;
};

const seedFileEntity = async ({
  tx,
  seededWorkspaceId,
  seededPropertyId,
  seededParentId,
  fileName,
}: SeedFileEntityOptions) => {
  const entityId = toSafeId<"entity">(Bun.randomUUIDv7());
  const entityVersionId = toSafeId<"entityVersion">(Bun.randomUUIDv7());
  const fieldId = toSafeId<"field">(Bun.randomUUIDv7());

  await tx.insert(entities).values({
    id: entityId,
    workspaceId: seededWorkspaceId,
    parentId: seededParentId,
    name: fileName,
  });
  await tx.insert(entityVersions).values({
    id: entityVersionId,
    workspaceId: seededWorkspaceId,
    entityId,
  });
  await tx
    .update(entities)
    .set({ currentVersionId: entityVersionId })
    .where(eq(entities.id, entityId));
  await tx.insert(fields).values({
    id: fieldId,
    workspaceId: seededWorkspaceId,
    propertyId: seededPropertyId,
    entityVersionId,
    content: {
      type: "file",
      version: 1,
      id: Bun.randomUUIDv7(),
      fileName,
      mimeType: MARKDOWN_MIME_TYPE,
      sizeBytes: 8,
      encrypted: false,
      sha256Hex: SHA_256_HEX,
      pdfFileId: null,
      pdfDerivative: { status: "not-required" },
    },
  });
  return { entityId, entityVersionId, fieldId };
};

type SeedWorkspaceResult = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
  propertyId: SafeId<"property">;
  folderAId: SafeId<"entity">;
  folderBId: SafeId<"entity">;
};

const seedWorkspace = async (
  tx: TestDatabaseTransaction,
): Promise<SeedWorkspaceResult> => {
  const organizationId = toSafeId<"organization">(`org_${Bun.randomUUIDv7()}`);
  const userId = toSafeId<"user">(`user_${Bun.randomUUIDv7()}`);
  const seededWorkspaceId = toSafeId<"workspace">(Bun.randomUUIDv7());
  const seededPropertyId = toSafeId<"property">(Bun.randomUUIDv7());
  const folderAId = toSafeId<"entity">(Bun.randomUUIDv7());
  const folderBId = toSafeId<"entity">(Bun.randomUUIDv7());

  await tx.insert(organization).values({
    id: organizationId,
    name: "Upload Conflict Test",
    slug: `upload-conflict-${Bun.randomUUIDv7()}`,
    createdAt: new Date(),
  });
  await tx.insert(user).values({
    id: userId,
    name: "Upload Test User",
    email: `${userId}@example.com`,
  });
  await tx.insert(workspaces).values({
    id: seededWorkspaceId,
    organizationId,
    name: "Upload conflict matter",
    reference: Bun.randomUUIDv7().slice(0, 8),
  });
  await tx.insert(properties).values({
    id: seededPropertyId,
    workspaceId: seededWorkspaceId,
    name: "File",
    content: { type: "file", version: 1 },
    tool: { type: "manual-input", version: 1 },
    status: "fresh",
  });
  await tx.insert(entities).values([
    {
      id: folderAId,
      workspaceId: seededWorkspaceId,
      kind: "folder",
      name: "Folder A",
    },
    {
      id: folderBId,
      workspaceId: seededWorkspaceId,
      kind: "folder",
      name: "Folder B",
    },
  ]);

  return {
    organizationId,
    userId,
    workspaceId: seededWorkspaceId,
    propertyId: seededPropertyId,
    folderAId,
    folderBId,
  };
};

type ResolveFileNameInTestTxOptions = {
  tx: TestDatabaseTransaction;
  seededWorkspaceId: SafeId<"workspace">;
  seededParentId: SafeId<"entity"> | null;
  fileName: string;
};

const resolveFileNameInTestTx = async ({
  tx,
  seededWorkspaceId,
  seededParentId,
  fileName,
}: ResolveFileNameInTestTxOptions) =>
  await resolveEntityCreateFileName({
    // SAFETY: the helper only uses Drizzle query-builder methods shared by
    // the production Bun SQL transaction and the PGlite test transaction.
    tx: testTransaction(tx),
    workspaceId: seededWorkspaceId,
    parentId: seededParentId,
    name: sanitizeFilename(fileName),
  });

type UploadTarget = {
  workspaceId: SafeId<"workspace">;
  propertyId: SafeId<"property">;
  parentId: SafeId<"entity"> | null;
  entityCount?: number;
};

/** Why an upload is refused before it starts, on the rows `tx` holds. */
const refusalBeforeUpload = async (
  tx: TestDatabaseTransaction,
  { entityCount = 1, ...target }: UploadTarget,
) => {
  const result = await Result.gen(() =>
    validateEntityCreateCapacity({
      ...target,
      entityCount,
      safeDb: safeDbFromScoped(async (run) => await run(testTransaction(tx))),
    }),
  );
  return Result.isError(result) ? result.error.message : null;
};

/** What both checks answer to one, two and three new entries. */
const answersForOneToThree = async (
  tx: TestDatabaseTransaction,
  { folderAId, propertyId, workspaceId }: SeedWorkspaceResult,
  excludeUploadId?: SafeId<"pendingUpload">,
) => {
  const beforeUpload: (string | null)[] = [];
  const onInsert: (string | null)[] = [];
  for (const entityCount of [1, 2, 3]) {
    beforeUpload.push(
      await refusalBeforeUpload(tx, {
        workspaceId,
        propertyId,
        parentId: folderAId,
        entityCount,
      }),
    );
    const inserted = await checkEntityCreateCapacityForInsert({
      tx: testTransaction(tx),
      workspaceId,
      entityCount,
      excludeUploadId,
    });
    onInsert.push(Result.isError(inserted) ? inserted.error : null);
  }
  return { beforeUpload, onInsert };
};

const insertUploadUnderWay = async (
  tx: TestDatabaseTransaction,
  { organizationId, propertyId, userId, workspaceId }: SeedWorkspaceResult,
) => {
  const id = createSafeId<"pendingUpload">();
  await tx.insert(pendingUploads).values({
    id,
    organizationId,
    workspaceId,
    userId,
    purpose: "entity_create",
    purposeData: { type: "entity_create", propertyId },
    declaredName: "under-way.md",
    declaredMime: MARKDOWN_MIME_TYPE,
    declaredSize: 8,
    declaredSha256: SHA_256_HEX,
    status: "pending",
    expiresAt: sql<Date>`NOW() + interval '1 minute'`,
    createdAt: sql<Date>`NOW()`,
  });
  return id;
};

/** Fills a matter up to `room` entries below its limit. */
const fillMatter = async (
  tx: TestDatabaseTransaction,
  workspaceId: SafeId<"workspace">,
  { room }: { room: number },
) => {
  const stored = await tx.$count(
    entities,
    eq(entities.workspaceId, workspaceId),
  );
  // Without the per-row triggers, which only cost time here.
  await tx.execute(sql`SET LOCAL session_replication_role = replica`);
  await tx.execute(sql`
    INSERT INTO entities (id, workspace_id, kind, name, entity_feature_gate)
    SELECT gen_random_uuid(), ${workspaceId}, 'task', 'Task ' || n, 'open'
    FROM generate_series(1, ${LIMITS.entitiesCount - room - stored}::int) AS n
  `);
  await tx.execute(sql`SET LOCAL session_replication_role = origin`);
};

describe("entity-create presigned upload validation", () => {
  test("an upload goes to the root or a folder of its own matter, into a file column", async () => {
    const refusals = await runRolledBack(async (tx) => {
      const matter = await seedWorkspace(tx);
      const other = await seedWorkspace(tx);
      const { entityId: documentId } = await seedFileEntity({
        tx,
        seededWorkspaceId: matter.workspaceId,
        seededPropertyId: matter.propertyId,
        seededParentId: null,
        fileName: "brief.md",
      });
      const textColumnId = createSafeId<"property">();
      await tx.insert(properties).values({
        id: textColumnId,
        workspaceId: matter.workspaceId,
        name: "Notes",
        content: { type: "text", version: 1 },
        tool: { type: "manual-input", version: 1 },
        status: "fresh",
      });
      const refusal = async (
        target: Partial<Pick<UploadTarget, "parentId" | "propertyId">>,
      ) =>
        await refusalBeforeUpload(tx, {
          workspaceId: matter.workspaceId,
          propertyId: matter.propertyId,
          parentId: matter.folderAId,
          ...target,
        });
      return {
        folder: await refusal({}),
        root: await refusal({ parentId: null }),
        document: await refusal({ parentId: documentId }),
        folderElsewhere: await refusal({ parentId: other.folderAId }),
        textColumn: await refusal({ propertyId: textColumnId }),
        columnElsewhere: await refusal({ propertyId: other.propertyId }),
      };
    });

    expect(refusals).toEqual({
      folder: null,
      root: null,
      document: "Parent entity must be a folder",
      folderElsewhere: "Parent entity not found in this workspace",
      textColumn: "Property isn't of type file",
      columnElsewhere: "Property not found in workspace",
    });
  });

  test("a matter with room for two entries takes two, one of them held by an upload under way", async () => {
    const answers = await runRolledBack(async (tx) => {
      const matter = await seedWorkspace(tx);
      const other = await seedWorkspace(tx);
      await insertUploadUnderWay(tx, other);
      await fillMatter(tx, matter.workspaceId, { room: 2 });

      const untouched = await answersForOneToThree(tx, matter);
      const uploadId = await insertUploadUnderWay(tx, matter);
      const withUpload = await answersForOneToThree(tx, matter);
      const forThatUpload = await answersForOneToThree(tx, matter, uploadId);
      await insertUploadUnderWay(tx, matter);
      return {
        untouched,
        withUpload,
        forThatUpload,
        full: await answersForOneToThree(tx, matter),
      };
    });

    const beforeUpload = "Entities limit reached";
    const onInsert = "entities-limit-reached";
    expect(answers).toEqual({
      untouched: {
        beforeUpload: [null, null, beforeUpload],
        onInsert: [null, null, onInsert],
      },
      withUpload: {
        beforeUpload: [null, beforeUpload, beforeUpload],
        onInsert: [null, onInsert, onInsert],
      },
      // Its own place is not counted against it when it is stored.
      forThatUpload: {
        beforeUpload: [null, beforeUpload, beforeUpload],
        onInsert: [null, null, onInsert],
      },
      full: {
        beforeUpload: [beforeUpload, beforeUpload, beforeUpload],
        onInsert: [onInsert, onInsert, onInsert],
      },
    });
  });

  test("counts only active entity-create reservations", async () => {
    const result = await runRolledBack(async (tx) => {
      const seeded = await seedWorkspace(tx);
      const currentUploadId = toSafeId<"pendingUpload">(Bun.randomUUIDv7());
      const future = sql<Date>`NOW() + interval '1 minute'`;
      const past = sql<Date>`NOW() - interval '1 minute'`;
      const recentClaim = sql<Date>`NOW() - interval '1 second'`;
      const staleClaimSeconds =
        Math.floor(FINALIZE_CLAIM_TIMEOUT_MS / 1000) + 1;
      const staleClaim = sql<Date>`NOW() - ${staleClaimSeconds} * interval '1 second'`;
      const createdAt = sql<Date>`NOW()`;

      await tx.insert(pendingUploads).values([
        {
          id: toSafeId<"pendingUpload">(Bun.randomUUIDv7()),
          organizationId: seeded.organizationId,
          workspaceId: seeded.workspaceId,
          userId: seeded.userId,
          purpose: "entity_create",
          purposeData: {
            type: "entity_create",
            propertyId: seeded.propertyId,
          },
          declaredName: "pending.md",
          declaredMime: MARKDOWN_MIME_TYPE,
          declaredSize: 8,
          declaredSha256: SHA_256_HEX,
          status: "pending",
          expiresAt: future,
          createdAt,
        },
        {
          id: toSafeId<"pendingUpload">(Bun.randomUUIDv7()),
          organizationId: seeded.organizationId,
          workspaceId: seeded.workspaceId,
          userId: seeded.userId,
          purpose: "entity_create",
          purposeData: {
            type: "entity_create",
            propertyId: seeded.propertyId,
          },
          declaredName: "failed.md",
          declaredMime: MARKDOWN_MIME_TYPE,
          declaredSize: 8,
          declaredSha256: SHA_256_HEX,
          status: "failed",
          expiresAt: future,
          claimedAt: recentClaim,
          createdAt,
        },
        {
          id: toSafeId<"pendingUpload">(Bun.randomUUIDv7()),
          organizationId: seeded.organizationId,
          workspaceId: seeded.workspaceId,
          userId: seeded.userId,
          purpose: "entity_create",
          purposeData: {
            type: "entity_create",
            propertyId: seeded.propertyId,
          },
          declaredName: "scanning.md",
          declaredMime: MARKDOWN_MIME_TYPE,
          declaredSize: 8,
          declaredSha256: SHA_256_HEX,
          status: "scanning",
          expiresAt: past,
          claimedAt: recentClaim,
          createdAt,
        },
        {
          id: currentUploadId,
          organizationId: seeded.organizationId,
          workspaceId: seeded.workspaceId,
          userId: seeded.userId,
          purpose: "entity_create",
          purposeData: {
            type: "entity_create",
            propertyId: seeded.propertyId,
          },
          declaredName: "current.md",
          declaredMime: MARKDOWN_MIME_TYPE,
          declaredSize: 8,
          declaredSha256: SHA_256_HEX,
          status: "pending",
          expiresAt: future,
          createdAt,
        },
        {
          id: toSafeId<"pendingUpload">(Bun.randomUUIDv7()),
          organizationId: seeded.organizationId,
          workspaceId: seeded.workspaceId,
          userId: seeded.userId,
          purpose: "entity_create",
          purposeData: {
            type: "entity_create",
            propertyId: seeded.propertyId,
          },
          declaredName: "expired.md",
          declaredMime: MARKDOWN_MIME_TYPE,
          declaredSize: 8,
          declaredSha256: SHA_256_HEX,
          status: "pending",
          expiresAt: past,
          createdAt,
        },
        {
          id: toSafeId<"pendingUpload">(Bun.randomUUIDv7()),
          organizationId: seeded.organizationId,
          workspaceId: seeded.workspaceId,
          userId: seeded.userId,
          purpose: "entity_create",
          purposeData: {
            type: "entity_create",
            propertyId: seeded.propertyId,
          },
          declaredName: "stale-scanning.md",
          declaredMime: MARKDOWN_MIME_TYPE,
          declaredSize: 8,
          declaredSha256: SHA_256_HEX,
          status: "scanning",
          expiresAt: past,
          claimedAt: staleClaim,
          createdAt,
        },
        {
          id: toSafeId<"pendingUpload">(Bun.randomUUIDv7()),
          organizationId: seeded.organizationId,
          workspaceId: seeded.workspaceId,
          userId: seeded.userId,
          purpose: "entity_version",
          purposeData: {
            type: "entity_version",
            entityId: seeded.folderAId,
          },
          declaredName: "version.md",
          declaredMime: MARKDOWN_MIME_TYPE,
          declaredSize: 8,
          declaredSha256: SHA_256_HEX,
          status: "pending",
          expiresAt: future,
          createdAt,
        },
      ]);

      return {
        all: await countActiveEntityCreateReservations({
          tx: testTransaction(tx),
          workspaceId: seeded.workspaceId,
        }),
        withoutCurrent: await countActiveEntityCreateReservations({
          tx: testTransaction(tx),
          workspaceId: seeded.workspaceId,
          excludeUploadId: currentUploadId,
        }),
      };
    });

    expect(result.all).toBe(4);
    expect(result.withoutCurrent).toBe(3);
  });
});

describe("entity-create filename conflicts", () => {
  test("does not rename when the same filename exists in another folder", async () => {
    const result = await runRolledBack(async (tx) => {
      const seeded = await seedWorkspace(tx);
      await seedFileEntity({
        tx,
        seededWorkspaceId: seeded.workspaceId,
        seededPropertyId: seeded.propertyId,
        seededParentId: seeded.folderAId,
        fileName: "brief.md",
      });

      return await resolveFileNameInTestTx({
        tx,
        seededWorkspaceId: seeded.workspaceId,
        seededParentId: seeded.folderBId,
        fileName: "brief.md",
      });
    });

    expect(result.renamed).toBe(false);
    expect(String(result.value)).toBe("brief.md");
  });

  test("renames when the same filename exists in the target folder", async () => {
    const result = await runRolledBack(async (tx) => {
      const seeded = await seedWorkspace(tx);
      await seedFileEntity({
        tx,
        seededWorkspaceId: seeded.workspaceId,
        seededPropertyId: seeded.propertyId,
        seededParentId: seeded.folderAId,
        fileName: "brief.md",
      });

      return await resolveFileNameInTestTx({
        tx,
        seededWorkspaceId: seeded.workspaceId,
        seededParentId: seeded.folderAId,
        fileName: "brief.md",
      });
    });

    expect(result.renamed).toBe(true);
    expect(String(result.value)).toBe("brief_1.md");
  });
});

test("upload names are free among exact current siblings", async () => {
  await runRolledBack(async (propertyTx) => {
    const seeded = await seedWorkspace(propertyTx);
    const other = await seedWorkspace(propertyTx);
    await assertProperty(
      "upload names are free among exact current siblings",
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 80 }),
        fc.array(fc.string({ minLength: 1, maxLength: 80 }), { maxLength: 8 }),
        fc.boolean(),
        async (rawRequested, arbitraryNames, occupied) => {
          for (const scope of ["root", "folder"] as const) {
            await runRolledBack(async (tx) => {
              const targetParentId = scope === "root" ? null : seeded.folderAId;
              const otherMatterParentId =
                scope === "root" ? null : other.folderAId;
              const requested = sanitizeFilename(rawRequested);
              const siblings = new Set<string>(
                arbitraryNames.map(sanitizeFilename),
              );
              if (occupied) {
                siblings.add(requested);
              }
              for (const name of siblings) {
                await tx.insert(entities).values({
                  id: toSafeId<"entity">(Bun.randomUUIDv7()),
                  workspaceId: seeded.workspaceId,
                  parentId: targetParentId,
                  kind: "task",
                  name,
                });
              }
              await seedFileEntity({
                tx,
                seededWorkspaceId: seeded.workspaceId,
                seededPropertyId: seeded.propertyId,
                seededParentId: seeded.folderBId,
                fileName: requested,
              });
              await seedFileEntity({
                tx,
                seededWorkspaceId: other.workspaceId,
                seededPropertyId: other.propertyId,
                seededParentId: otherMatterParentId,
                fileName: requested,
              });
              const resolved = await resolveFileNameInTestTx({
                tx,
                seededWorkspaceId: seeded.workspaceId,
                seededParentId: targetParentId,
                fileName: requested,
              });
              expect(siblings.has(resolved.value)).toBe(false);
              expect(resolved.value.length).toBeLessThanOrEqual(255);
              if (!siblings.has(requested)) {
                expect(String(resolved.value)).toBe(String(requested));
              }
              return true;
            }, propertyTx);
          }
        },
      ),
      propertyConfig({
        numRuns: 8,
        examples: [
          [" ", [], false],
          [" ", [" "], true],
        ],
      }),
    );
    return true;
  });
}, 30_000);

test("entity names collide across properties and absent current fields", async () => {
  await runRolledBack(async (tx) => {
    const seeded = await seedWorkspace(tx);
    const otherPropertyId = toSafeId<"property">(Bun.randomUUIDv7());
    await tx.insert(properties).values({
      id: otherPropertyId,
      workspaceId: seeded.workspaceId,
      name: "Other file",
      content: { type: "file", version: 1 },
      tool: { type: "manual-input", version: 1 },
      status: "fresh",
    });
    const historic = await seedFileEntity({
      tx,
      seededWorkspaceId: seeded.workspaceId,
      seededPropertyId: otherPropertyId,
      seededParentId: seeded.folderAId,
      fileName: "brief.md",
    });
    const currentId = toSafeId<"entityVersion">(Bun.randomUUIDv7());
    await tx.insert(entityVersions).values({
      id: currentId,
      entityId: historic.entityId,
      workspaceId: seeded.workspaceId,
      versionNumber: 2,
    });
    await tx
      .update(entities)
      .set({ currentVersionId: currentId })
      .where(eq(entities.id, historic.entityId));
    await tx.insert(entities).values({
      id: toSafeId<"entity">(Bun.randomUUIDv7()),
      workspaceId: seeded.workspaceId,
      parentId: seeded.folderAId,
      kind: "folder",
      name: "brief_1.md",
    });
    const resolved = await resolveFileNameInTestTx({
      tx,
      seededWorkspaceId: seeded.workspaceId,
      seededParentId: seeded.folderAId,
      fileName: "brief.md",
    });
    expect(String(resolved.value)).toBe("brief_2.md");
    return true;
  });
});

test("root names exclude entities from another matter", async () => {
  await runRolledBack(async (tx) => {
    const seeded = await seedWorkspace(tx);
    const other = await seedWorkspace(tx);
    await seedFileEntity({
      tx,
      seededWorkspaceId: other.workspaceId,
      seededPropertyId: other.propertyId,
      seededParentId: null,
      fileName: "brief.md",
    });
    const resolved = await resolveFileNameInTestTx({
      tx,
      seededWorkspaceId: seeded.workspaceId,
      seededParentId: null,
      fileName: "brief.md",
    });
    expect(String(resolved.value)).toBe("brief.md");
    return true;
  });
});

test("multipart upload resolves names against current root siblings", async () => {
  const fake = startFakeS3();

  testState.setConfig("FEATURE_FILE_USAGE_LIMITS", false);
  try {
    const seeded = await testDb.transaction(async (tx) => {
      await tx.execute(sql.raw("RESET ROLE"));
      const setup = await seedWorkspace(tx);
      for (const fileName of [
        "contract.md",
        "contract_1.md",
        "contract_3.md",
        "contract_final.md",
      ]) {
        await seedFileEntity({
          tx,
          seededWorkspaceId: setup.workspaceId,
          seededPropertyId: setup.propertyId,
          seededParentId: null,
          fileName,
        });
      }
      return setup;
    });
    const safeDb: SafeDb = async (callback) =>
      await Result.tryPromise(
        async () =>
          await testDb.transaction(async (tx) => {
            await tx.execute(sql.raw("RESET ROLE"));
            return await callback(testTransaction(tx));
          }),
      );
    const recorded = new Map<string, string | null>();
    const refusePublication: AuditRecorder = async (tx) => {
      const uploaded = await tx
        .select({ content: fields.content, author: entityVersions.createdBy })
        .from(fields)
        .innerJoin(
          entityVersions,
          eq(entityVersions.id, fields.entityVersionId),
        )
        .where(eq(fields.workspaceId, seeded.workspaceId));
      for (const field of uploaded) {
        if (field.content.type === "file") {
          recorded.set(field.content.fileName, field.author);
        }
      }
      throw new HandlerError({
        status: 500,
        message: "Publication refused by test",
      });
    };
    const result = await uploadEntity.handler(
      createTestHandlerContext<Parameters<typeof uploadEntity.handler>[0]>({
        audit: refusePublication,
        scopedDb: NO_DB,
        workspaceId: seeded.workspaceId,
        session: { activeOrganizationId: seeded.organizationId },
        user: { id: seeded.userId },
        safeDb,
        body: {
          file: new File(["plain text"], "contract.md", {
            type: MARKDOWN_MIME_TYPE,
          }),
          name: "contract.md",
          propertyId: seeded.propertyId,
        },
        createAuditRecorder: () => refusePublication,
      }),
    );
    expect(result).toMatchObject({ code: 500 });
    expect(recorded.get("contract_2.md")).toBe(seeded.userId);
    expect(recorded.has("contract_4.md")).toBe(false);
  } finally {
    fake.stop();
  }
});
