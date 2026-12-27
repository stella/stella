import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  spyOn,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { entityVersions, fields, owedWork } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createVersionDiffWork } from "@/api/lib/entity-versions/version-diff-work";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import * as storedFiles from "@/api/lib/file-scan/stored-file";
import { drainOwedWork } from "@/api/lib/idempotency/owed-work";
import { OWED_WORKS } from "@/api/lib/scheduler/tasks/owed-work";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const paragraph = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

let versionId: SafeId<"entityVersion">;
let revisedFileId: string;
let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  testDb = await getTestDb();
});

beforeEach(async () => {
  // Organizations, people and matters of its own for every test.
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  versionId = createSafeId<"entityVersion">();
  revisedFileId = Bun.randomUUIDv7();
  await testDb.insert(entityVersions).values({
    id: versionId,
    workspaceId: ids.wsA1,
    entityId: ids.entityA1,
    versionNumber: 1000,
  });
  await testDb.insert(fields).values({
    id: createSafeId<"field">(),
    workspaceId: ids.wsA1,
    propertyId: ids.filePropertyA1,
    entityVersionId: versionId,
    content: {
      version: 1,
      type: "file",
      id: revisedFileId,
      fileName: "agreement-a.docx",
      mimeType: DOCX_MIME_TYPE,
      sizeBytes: 1024,
      encrypted: false,
      sha256Hex: "c".repeat(64),
      pdfFileId: null,
    },
  });
});

// A run of the queue takes any organization's work, so none is left behind.
afterEach(async () => {
  await testDb.delete(owedWork);
});

afterAll(async () => {
  await releaseTestDb();
});

const storedCount = async () =>
  (
    await testDb
      .select({
        added: entityVersions.diffWordsAdded,
        removed: entityVersions.diffWordsRemoved,
      })
      .from(entityVersions)
      .where(eq(entityVersions.id, versionId))
  ).at(0);

const waiting = async () =>
  await testDb
    .select({ attempts: owedWork.attempts })
    .from(owedWork)
    .where(eq(owedWork.sourceId, versionId));

/** One later run of the queue, once the row is due again. */
const runDue = async (scopedDb: ScopedDb) => {
  await testDb
    .update(owedWork)
    .set({ runAt: sql`now()` })
    .where(eq(owedWork.sourceId, versionId));
  return await drainOwedWork({
    db: executeRowsDatabase(testDb),
    works: {
      ...OWED_WORKS,
      version_diff: createVersionDiffWork(() => scopedDb),
    },
    limit: 1,
    signal: new AbortController().signal,
  });
};

test("a count that fails stays owed until a later run stores it", async () => {
  const base = testDocxFile(await minimalDocx(paragraph("Rent is due")));
  const revised = testDocxFile(
    await minimalDocx(paragraph("Rent is due every month")),
  );
  const failures = { read: 0, write: 0 };
  let filesRead = 0;
  const readFile = spyOn(storedFiles, "readStoredFile").mockImplementation(
    async ({ key }) => {
      if (failures.read === 0) {
        failures.read += 1;
        return await Promise.reject(
          new DatabaseError({ message: "The store did not answer" }),
        );
      }
      filesRead += 1;
      return await Promise.resolve(
        key.includes(revisedFileId) ? revised : base,
      );
    },
  );
  const scopedDb = driverScopedDb(
    createScopedDb(testDb, [ids.wsA1], ids.orgA, ids.userA1),
  );
  // Both files are read before the count is written.
  const interrupted: ScopedDb = async (run) => {
    if (filesRead >= 2 && failures.write === 0) {
      failures.write += 1;
      return await Promise.reject(
        new DatabaseError({ message: "The write was interrupted" }),
      );
    }
    return await scopedDb(run);
  };
  try {
    await testDb.insert(owedWork).values({
      kind: "version_diff",
      sourceId: versionId,
      organizationId: ids.orgA,
      payload: {
        entityId: ids.entityA1,
        versionId,
        workspaceId: ids.wsA1,
        userId: ids.userA1,
      },
      runAt: sql`now()`,
    });

    expect(await runDue(interrupted)).toMatchObject({ done: 0, retried: 1 });
    expect(failures).toEqual({ read: 1, write: 0 });
    expect(await waiting()).toEqual([{ attempts: 1 }]);

    filesRead = 0;
    expect(await runDue(interrupted)).toMatchObject({ done: 0, retried: 1 });
    expect(failures).toEqual({ read: 1, write: 1 });
    expect(await waiting()).toEqual([{ attempts: 2 }]);
    expect(await storedCount()).toEqual({ added: null, removed: null });

    expect(await runDue(interrupted)).toMatchObject({ done: 1, retried: 0 });
  } finally {
    readFile.mockRestore();
  }

  expect(await waiting()).toEqual([]);
  expect(await storedCount()).toEqual({ added: 2, removed: 0 });
});
