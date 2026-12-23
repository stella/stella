/**
 * A chat attachment's objects are stored before the row that names them. When
 * the save fails the upload removes them, unless the save committed and only
 * its answer was lost: the row then owns them.
 */

import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { eq, inArray } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db";
import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  bufferObjectCleanupIntents,
  chatThreads,
  userFiles,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  COMMIT_FAULTS,
  withCommitFault,
} from "@/api/tests/helpers/commit-faults";
import type { CommitFault } from "@/api/tests/helpers/commit-faults";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type {
  TestDatabase,
  TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

import { uploadUserFile } from "./upload-files";

const IMAGE_PNG_MIME_TYPE = "image/png";
const imageBytes = Uint8Array.fromBase64(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
);

let testDb: TestDatabase;
let ids: TestIds;
let scopedDb: ScopedDb;
let fake: FakeS3;
let threadId: SafeId<"chatThread">;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
  // Two matters contribute, so each object carries two cleanup intents.
  scopedDb = driverScopedDb(
    async <T>(run: (tx: TestDatabaseTransaction) => Promise<T>) =>
      await fixture.scopedQuery(
        [ids.wsA1, ids.wsA2],
        ids.orgA,
        run,
        ids.userA1,
      ),
  );
});

beforeEach(async () => {
  fake = startFakeS3();
  threadId = createSafeId<"chatThread">();
  await testDb.insert(chatThreads).values({
    id: threadId,
    organizationId: ids.orgA,
    userId: ids.userA1,
    title: "Attachment chat",
    workspaceId: ids.wsA1,
    dataWorkspaceIds: [ids.wsA2],
  });
});

afterEach(async () => {
  fake.stop();
  await testDb
    .delete(bufferObjectCleanupIntents)
    .where(eq(bufferObjectCleanupIntents.chatThreadId, threadId));
  await testDb.delete(userFiles).where(eq(userFiles.threadId, threadId));
  await testDb.delete(chatThreads).where(inArray(chatThreads.id, [threadId]));
});

afterAll(async () => {
  await releaseRlsFixture();
});

const uploadUnder = async (fault: CommitFault) => {
  const faulty = withCommitFault(scopedDb, fault);
  const result = await uploadUserFile({
    dependencies: {
      generateFileThumbnail: async () =>
        await Promise.resolve(
          Result.ok({
            placeholder: "data:image/png;base64,placeholder",
            webp: new Uint8Array([1]),
          }),
        ),
    },
    file: {
      bytes: imageBytes,
      fileName: "scan.png",
      mimeType: IMAGE_PNG_MIME_TYPE,
    },
    organizationId: ids.orgA,
    recordAuditEvent: faulty.insideWrite,
    safeDb: safeDbFromScoped(faulty.scopedDb),
    threadId,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
  });
  const rows = await testDb
    .select({
      s3Key: userFiles.s3Key,
      thumbnailFileId: userFiles.thumbnailFileId,
    })
    .from(userFiles)
    .where(eq(userFiles.threadId, threadId));
  const intents = await testDb
    .select({ id: bufferObjectCleanupIntents.id })
    .from(bufferObjectCleanupIntents)
    .where(eq(bufferObjectCleanupIntents.chatThreadId, threadId));
  const written = fake.requests.flatMap(({ key, method }) =>
    method === "PUT" ? [`${envBase.S3_BUCKET}/${key}`] : [],
  );
  return { intents, result, rows, written };
};

/** Whether the file row is stored in the end, whatever the upload was told. */
const ROW_IS_STORED = {
  "write-refused": false,
  "commit-answer-lost": true,
  "commit-answer-and-read-lost": true,
  "commit-lost": false,
} as const satisfies Record<CommitFault, boolean>;

test.each(COMMIT_FAULTS.filter((fault) => ROW_IS_STORED[fault]))(
  "a saved attachment keeps its file and thumbnail after %s",
  async (fault) => {
    const { intents, result, rows, written } = await uploadUnder(fault);

    expect(Result.isError(result)).toBe(true);
    expect(written).toHaveLength(2);
    expect(rows).toEqual([
      { s3Key: expect.any(String), thumbnailFileId: expect.any(String) },
    ]);
    expect(written.at(0)).toBe(
      `${envBase.S3_BUCKET}/${rows.at(0)?.s3Key ?? ""}`,
    );
    expect([...fake.objects.keys()].toSorted()).toEqual(written.toSorted());
    expect(intents).toEqual([]);
  },
);

test.each(COMMIT_FAULTS.filter((fault) => !ROW_IS_STORED[fault]))(
  "an attachment that was not saved leaves nothing after %s",
  async (fault) => {
    const { intents, result, rows, written } = await uploadUnder(fault);

    expect(Result.isError(result)).toBe(true);
    expect(written).toHaveLength(2);
    expect(rows).toEqual([]);
    expect([...fake.objects.keys()]).toEqual([]);
    expect(intents).toEqual([]);
  },
);
