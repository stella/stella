import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq, sql, TransactionRollbackError } from "drizzle-orm";
import * as fc from "fast-check";

import { assertProperty, propertyConfig } from "@stll/property-testing";
import { dbClock } from "@stll/test-kit/db";

import { organization } from "@/api/db/auth-schema";
import {
  bufferObjectCleanupIntents,
  entities,
  workspaces,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import { envBase } from "@/api/env-base";
import { toSafeId } from "@/api/lib/branded-types";
import { createSiblingNamePlan } from "@/api/lib/entities/sibling-name-insert";
import { createFileKey } from "@/api/lib/file-key";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type {
  TestDatabase,
  TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

import { copyFileObject, resolveEntityName } from "./copy-utils";

type FileUsageDb = NonNullable<
  Parameters<typeof copyFileObject>[0]["fileUsageDb"]
>;
const testFileUsageDb = (): FileUsageDb => asTestRaw<FileUsageDb>(fileUsageDb);

const workspaceId = toSafeId<"workspace">(
  "00000000-0000-4000-8000-000000000001",
);
const organizationId = toSafeId<"organization">(
  "00000000-0000-4000-8000-000000000002",
);
const documentId = toSafeId<"entity">("document_child");

const fileContent = {
  type: "file",
  version: 1,
  id: Bun.randomUUIDv7(),
  fileName: "Child.docx",
  mimeType:
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  sizeBytes: 123,
  encrypted: false,
  sha256Hex: "a".repeat(64),
  pdfFileId: null,
} satisfies FieldContent;

const sourceBytes = new TextEncoder().encode("child docx bytes");
const sourceKey = createFileKey({
  organizationId,
  workspaceId,
  fileId: fileContent.id,
  mimeType: fileContent.mimeType,
});

let fake: FakeS3;
let fileUsageDb: TestDatabase;

beforeAll(
  async () => {
    fileUsageDb = await getTestDb();
  },
  { timeout: 30_000 },
);

afterAll(async () => {
  await releaseTestDb();
});

beforeEach(() => {
  fake = startFakeS3();
  fake.put(envBase.S3_BUCKET, sourceKey, sourceBytes, fileContent.mimeType);
});

afterEach(() => {
  fake.stop();
});

// timeout: Writes through a real database and the fake object store around an ambiguous copy.
test("reserves a copy destination before an ambiguous S3 failure", async () => {
  // A rejected copy is ambiguous: the object may still have landed, so the
  // destination has to be reserved before the request goes out.
  fake.failNext({ method: "COPY", code: "AccessDenied", status: 403 });
  const copyDb = fileUsageDb;
  const copyOrganizationId = mintAuthProviderId<"organization">();
  const copyWorkspaceId = toSafeId<"workspace">(Bun.randomUUIDv7());
  await copyDb.insert(organization).values({
    createdAt: dbClock.now(),
    id: copyOrganizationId,
    name: "Ambiguous copy test",
    slug: `ambiguous-copy-${Bun.randomUUIDv7()}`,
  });
  await copyDb.insert(workspaces).values({
    id: copyWorkspaceId,
    organizationId: copyOrganizationId,
    name: "Ambiguous copy matter",
    reference: `ambiguous-${Bun.randomUUIDv7()}`,
  });
  try {
    const copiedS3Keys: string[] = [];
    const copied = await copyFileObject({
      sourceEntityId: documentId,
      sourceFileId: fileContent.id,
      sourceKey,
      mimeType: fileContent.mimeType,
      organizationId: copyOrganizationId,
      targetWorkspaceId: copyWorkspaceId,
      copiedS3Keys,
      fileUsageDb: testFileUsageDb(),
    });

    if (!Result.isError(copied)) {
      throw new TypeError("Expected the ambiguous copy to fail");
    }
    expect(copied.error).toMatchObject({ message: "Failed to copy object" });
    const attempted = fake.requests.filter(({ method }) => method === "COPY");
    expect(attempted).toHaveLength(1);
    // The reserved key is the key the copy actually addressed, not a guess.
    expect(copiedS3Keys).toEqual(attempted.map(({ key }) => key));
    expect(attempted.at(0)?.copySourceKey).toBe(sourceKey);
  } finally {
    await copyDb
      .delete(bufferObjectCleanupIntents)
      .where(eq(bufferObjectCleanupIntents.organizationId, copyOrganizationId));
    await deleteOrganizationsForTest(copyDb, [copyOrganizationId]);
  }
}, 30_000);

describe("duplicate name collisions", () => {
  let nameDb: TestDatabase;

  // timeout: Boot a migrated test database before the collision cases.
  beforeAll(
    async () => {
      nameDb = await getTestDb();
    },
    { timeout: 30_000 },
  );

  afterAll(async () => {
    await releaseTestDb();
  });

  const withNameTransaction = async (
    check: (tx: TestDatabaseTransaction) => Promise<void>,
  ) => {
    const result = await Result.tryPromise({
      try: async () =>
        await nameDb.transaction(async (tx) => {
          await tx.execute(sql.raw("RESET ROLE"));
          await check(tx);
          return tx.rollback();
        }),
      catch: (error) => error,
    });
    if (Result.isOk(result)) {
      throw new TypeError("Expected the name fixture transaction to roll back");
    }
    if (!(result.error instanceof TransactionRollbackError)) {
      throw result.error;
    }
  };

  const seedNameScope = async (tx: TestDatabaseTransaction) => {
    const seededOrganizationId = mintAuthProviderId<"organization">();
    const targetWorkspaceId = toSafeId<"workspace">(Bun.randomUUIDv7());
    const otherWorkspaceId = toSafeId<"workspace">(Bun.randomUUIDv7());
    const targetParentId = toSafeId<"entity">(Bun.randomUUIDv7());
    const otherParentId = toSafeId<"entity">(Bun.randomUUIDv7());
    const otherMatterParentId = toSafeId<"entity">(Bun.randomUUIDv7());
    await tx.insert(organization).values({
      id: seededOrganizationId,
      name: "Copy name test",
      slug: `copy-name-${Bun.randomUUIDv7()}`,
      createdAt: new Date(),
    });
    await tx.insert(workspaces).values([
      {
        id: targetWorkspaceId,
        organizationId: seededOrganizationId,
        name: "Target matter",
        reference: "copy-target",
      },
      {
        id: otherWorkspaceId,
        organizationId: seededOrganizationId,
        name: "Other matter",
        reference: "copy-other",
      },
    ]);
    await tx.insert(entities).values([
      {
        id: targetParentId,
        workspaceId: targetWorkspaceId,
        name: "Target folder",
        kind: "folder",
      },
      {
        id: otherParentId,
        workspaceId: targetWorkspaceId,
        name: "Other folder",
        kind: "folder",
      },
    ]);
    await tx.insert(entities).values({
      id: otherMatterParentId,
      workspaceId: otherWorkspaceId,
      name: "Other matter folder",
      kind: "folder",
    });
    return {
      targetWorkspaceId,
      otherWorkspaceId,
      otherMatterParentId,
      targetParentId,
      otherParentId,
    };
  };

  test("keeps free names across parent and matter boundaries", async () => {
    await withNameTransaction(async (tx) => {
      const scope = await seedNameScope(tx);
      await tx.insert(entities).values([
        {
          workspaceId: scope.targetWorkspaceId,
          parentId: scope.otherParentId,
          name: "contract.md",
        },
        {
          workspaceId: scope.otherWorkspaceId,
          parentId: null,
          name: "contract.md",
        },
        {
          workspaceId: scope.otherWorkspaceId,
          parentId: scope.otherMatterParentId,
          name: "contract.md",
        },
        {
          workspaceId: scope.targetWorkspaceId,
          parentId: scope.targetParentId,
          name: "contract_final.md",
        },
        {
          workspaceId: scope.targetWorkspaceId,
          parentId: null,
          name: "contract_final.md",
        },
      ]);
      for (const parentId of [null, scope.targetParentId]) {
        const resolved = await resolveEntityName({
          tx: testTransaction(tx),
          workspaceId: scope.targetWorkspaceId,
          parentId,
          name: "contract.md",
          kind: "document",
        });
        expect(String(resolved.name)).toBe("contract.md");
      }
    });
  });

  test("uses the lowest free copy suffix among all sibling kinds", async () => {
    await withNameTransaction(async (tx) => {
      const scope = await seedNameScope(tx);
      await tx.insert(entities).values([
        {
          workspaceId: scope.targetWorkspaceId,
          parentId: scope.targetParentId,
          name: "contract.md",
          kind: "folder",
        },
        {
          workspaceId: scope.targetWorkspaceId,
          parentId: scope.targetParentId,
          name: "contract_2.md",
          kind: "task",
        },
        {
          workspaceId: scope.targetWorkspaceId,
          parentId: scope.otherParentId,
          name: "contract_1.md",
        },
        {
          workspaceId: scope.otherWorkspaceId,
          parentId: scope.otherMatterParentId,
          name: "contract_1.md",
        },
      ]);
      const resolved = await resolveEntityName({
        tx: testTransaction(tx),
        workspaceId: scope.targetWorkspaceId,
        parentId: scope.targetParentId,
        name: "contract.md",
        kind: "document",
      });
      expect(String(resolved.name)).toBe("contract_1.md");
    });
  });

  test("retains numeric names when copying", async () => {
    await withNameTransaction(async (tx) => {
      const scope = await seedNameScope(tx);
      await tx.insert(entities).values([
        { workspaceId: scope.targetWorkspaceId, name: "report_2024.docx" },
        { workspaceId: scope.targetWorkspaceId, name: "x_1", kind: "folder" },
      ]);
      const cases = [
        {
          name: "report_2024.docx",
          kind: "document",
          expected: "report_2024_1.docx",
        },
        { name: "x_1", kind: "folder", expected: "x_1_1" },
      ] as const;
      for (const { name, kind, expected } of cases) {
        const resolved = await resolveEntityName({
          tx: testTransaction(tx),
          workspaceId: scope.targetWorkspaceId,
          parentId: null,
          name,
          kind,
        });
        expect(String(resolved.name)).toBe(expected);
      }
    });
  });

  test("appends the copy suffix after a dotted folder name", async () => {
    await withNameTransaction(async (tx) => {
      const scope = await seedNameScope(tx);
      await tx.insert(entities).values({
        workspaceId: scope.targetWorkspaceId,
        name: "v1.2",
        kind: "folder",
      });
      const resolved = await resolveEntityName({
        tx: testTransaction(tx),
        workspaceId: scope.targetWorkspaceId,
        parentId: null,
        name: "v1.2",
        kind: "folder",
      });
      expect(String(resolved.name)).toBe("v1.2_1");
    });
  });

  test("copy batches reserve exact display labels within each target parent", async () => {
    await withNameTransaction(async (tx) => {
      const scope = await seedNameScope(tx);
      await tx.insert(entities).values([
        {
          workspaceId: scope.targetWorkspaceId,
          parentId: scope.targetParentId,
          name: "a_.docx",
        },
        {
          workspaceId: scope.targetWorkspaceId,
          parentId: scope.targetParentId,
          name: "a__2.docx",
        },
        {
          workspaceId: scope.otherWorkspaceId,
          parentId: scope.otherMatterParentId,
          name: "a_.docx",
        },
      ]);
      const resolvePlannedName = await createSiblingNamePlan({
        tx: testTransaction(tx),
        workspaceId: scope.targetWorkspaceId,
      });
      const first = resolvePlannedName({
        parentId: scope.targetParentId,
        name: "a?.docx",
        kind: "document",
      });
      const second = resolvePlannedName({
        parentId: scope.targetParentId,
        name: "a*.docx",
        kind: "document",
      });
      const otherParent = resolvePlannedName({
        parentId: scope.otherParentId,
        name: "a*.docx",
        kind: "document",
      });
      const otherParentPending = resolvePlannedName({
        parentId: scope.otherParentId,
        name: "a?.docx",
        kind: "document",
      });
      expect([
        String(first.name),
        String(second.name),
        String(otherParent.name),
        String(otherParentPending.name),
      ]).toEqual(["a?.docx", "a*.docx", "a*.docx", "a?.docx"]);
    });
  });

  test("reserves room for suffixes and finds truncated-extension collisions", async () => {
    await withNameTransaction(async (tx) => {
      const scope = await seedNameScope(tx);
      const extension = `.${"x".repeat(253)}`;
      const boundedExtension = extension.slice(0, 253);
      await tx.insert(entities).values([
        {
          workspaceId: scope.targetWorkspaceId,
          name: `${"a".repeat(250)}.docx`,
        },
        {
          workspaceId: scope.targetWorkspaceId,
          name: `${"a".repeat(248)}_1.docx`,
        },
        { workspaceId: scope.targetWorkspaceId, name: `a${extension}` },
        { workspaceId: scope.targetWorkspaceId, name: `_1${boundedExtension}` },
      ]);
      const cases = [
        {
          name: `${"a".repeat(250)}.docx`,
          expected: `${"a".repeat(248)}_2.docx`,
        },
        { name: `a${extension}`, expected: `_2${boundedExtension}` },
      ];
      for (const { name, expected } of cases) {
        const resolved = await resolveEntityName({
          tx: testTransaction(tx),
          workspaceId: scope.targetWorkspaceId,
          parentId: null,
          name,
          kind: "document",
        });
        expect(String(resolved.name)).toBe(expected);
        expect(String(resolved.name)).toHaveLength(255);
      }
    });
  });
  test("insertion plans preserve arbitrary display labels and derive both file names", async () => {
    await assertProperty(
      "insertion plans preserve arbitrary display labels and derive both file names",
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 80 }),
        async (label) => {
          await withNameTransaction(async (tx) => {
            const scope = await seedNameScope(tx);
            // Copy/move/duplicate submit display labels; uploads normalize before this owner.
            for (const requested of [
              `${label}:?.docx`,
              sanitizeFilename(`${label}:?.docx`),
            ]) {
              const plan = await createSiblingNamePlan({
                tx: testTransaction(tx),
                workspaceId: scope.targetWorkspaceId,
              });
              const first = plan({
                parentId: scope.targetParentId,
                name: requested,
                kind: "document",
              });
              const second = plan({
                parentId: scope.targetParentId,
                name: requested,
                kind: "document",
              });
              expect(String(first.name)).toBe(requested);
              expect(second.name).not.toBe(first.name);
              expect(first.fileName).toBe(sanitizeFilename(first.name));
              expect(second.fileName).toBe(sanitizeFilename(second.name));
              expect(second.fileName).not.toBe(first.fileName);
            }
          });
        },
      ),
      propertyConfig({ numRuns: 24 }),
    );
  });
});
