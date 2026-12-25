import { Result } from "better-result";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { entityVersions, fields } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { createSafeId } from "@/api/lib/branded-types";
import { computeVersionDiffStats } from "@/api/lib/entity-versions/compute-version-diff";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import * as storedFiles from "@/api/lib/file-scan/stored-file";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { testDocxFile } from "@/api/tests/helpers/scanned-file";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const paragraph = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

const versionId = createSafeId<"entityVersion">();
const revisedFileId = Bun.randomUUIDv7();
let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  ({ testDb, ids } = await getRlsFixture());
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

afterAll(async () => {
  await testDb.delete(entityVersions).where(eq(entityVersions.id, versionId));
  await releaseRlsFixture();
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

test("the count is stored although a file read and the write fail once", async () => {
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
    expect(await storedCount()).toEqual({ added: null, removed: null });
    const counted = await computeVersionDiffStats({
      versionId,
      entityId: ids.entityA1,
      scopedDb: interrupted,
      workspaceId: ids.wsA1,
      organizationId: ids.orgA,
    });
    expect(Result.isOk(counted)).toBe(true);
  } finally {
    readFile.mockRestore();
  }

  expect(failures).toEqual({ read: 1, write: 1 });
  expect(await storedCount()).toEqual({ added: 2, removed: 0 });
});
