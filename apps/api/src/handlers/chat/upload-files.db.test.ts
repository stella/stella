/**
 * A chat attachment's objects are stored before the row that names them. When
 * the save fails the upload removes them, unless the save committed and only
 * its answer was lost: the row then owns them.
 */

import { Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { and, arrayOverlaps, eq, inArray, sql } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { API_FILE_SECURITY_REJECTED_ERROR_CODE } from "@stll/api-contract";
import { DATA_BOX_FILE_FORMAT } from "@stll/api-contract/legal-file-formats";
import {
  PDF_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
  XLSX_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { sha256Hex as nodeSha256Hex } from "@stll/sha256/node";
import { dbClock } from "@stll/test-kit/db";
import { createTestState } from "@stll/test-state";

import type { ScopedDb } from "@/api/db/safe-db";
import { safeDbFromScoped } from "@/api/db/safe-db";
import {
  auditLogs,
  bufferObjectCleanupIntents,
  chatThreads,
  entityDeletionCleanupRequests,
  usageEntitlements,
  usagePolicies,
  usageSeatAssignments,
  userFiles,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import {
  createChatAttachmentPart,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { toDataUrl } from "@/api/lib/data-url";
import * as cleanupQueue from "@/api/lib/entity-deletion-cleanup-queue";
import type { writeOrganizationFile } from "@/api/lib/files/organization-file-usage";
import { FIXTURE_MESSAGE, zfoFile } from "@/api/tests/fixtures/zfo";
import { memberSafeDb } from "@/api/tests/helpers/application-role-db";
import {
  COMMIT_FAULTS,
  withCommitFault,
} from "@/api/tests/helpers/commit-faults";
import type { CommitFault } from "@/api/tests/helpers/commit-faults";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type {
  TestDatabase,
  TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";

import {
  hydrateFilePart,
  uploadMessageFiles,
  uploadUserFile,
} from "./upload-files";

const testState = createTestState({ file: import.meta.path, config: env });
const workerState = testState.forConfig(envBase);

const IMAGE_PNG_MIME_TYPE = "image/png";
/** More than the storage client's own retries of one write. */
const UNANSWERED_PUT_ATTEMPTS = 10;
const imageBytes = Uint8Array.fromBase64(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
);

let testDb: TestDatabase;
let ids: TestIds;
let scopedDb: ScopedDb;
let fake: FakeS3;
let threadId: SafeId<"chatThread">;

testState.beforeAll(async () => {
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
  mock.restore();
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

test("a thumbnail whose storing stayed unanswered is still cleaned up later when the attachment is not saved", async () => {
  fake.failNext({
    method: "PUT",
    keyIncludes: ".webp",
    code: "InternalError",
    status: 500,
    appliesPut: true,
    times: UNANSWERED_PUT_ATTEMPTS,
  });
  const { result, rows, written } = await uploadUnder("write-refused");

  expect(Result.isError(result)).toBe(true);
  expect(rows).toEqual([]);
  expect([...fake.objects.keys()]).toEqual([]);
  const thumbnail = written.find((key) => key.endsWith(".webp"));
  // One instruction for each of the two contributing matters.
  const instructions = await testDb
    .select({
      objectKey: bufferObjectCleanupIntents.objectKey,
      status: bufferObjectCleanupIntents.status,
      workspaceId: bufferObjectCleanupIntents.workspaceId,
    })
    .from(bufferObjectCleanupIntents)
    .where(eq(bufferObjectCleanupIntents.chatThreadId, threadId));
  expect(instructions).toHaveLength(2);
  expect(instructions).toEqual(
    expect.arrayContaining(
      [ids.wsA1, ids.wsA2].map((workspaceId) => ({
        objectKey: thumbnail?.slice(`${envBase.S3_BUCKET}/`.length) ?? "",
        status: "recovering",
        workspaceId,
      })),
    ),
  );
});

const memberOf = (firm: TestIds) =>
  memberSafeDb(testDb, {
    organizationId: firm.orgA,
    userId: firm.userA1,
    workspaceIds: [firm.wsA1, firm.wsA2],
  });

const auditOf = (firm: TestIds) =>
  createAuditRecorder({
    organizationId: firm.orgA,
    workspaceId: firm.wsA1,
    userId: firm.userA1,
    request: new Request("https://example.test/chat"),
    server: null,
  });

const fileAudits = async () =>
  await testDb
    .select({
      action: auditLogs.action,
      resourceId: auditLogs.resourceId,
      workspaceId: auditLogs.workspaceId,
    })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.CHAT_FILE),
        sql`${auditLogs.metadata} ->> 'threadId' = ${threadId}`,
      ),
    )
    .orderBy(auditLogs.id);

type OwnFile = { bytes: Uint8Array; fileName: string; mimeType?: string };

/** The thread's owner attaches a file; plain text unless it states a type. */
const upload = async ({
  bytes,
  fileName,
  mimeType = PLAIN_TEXT_MIME_TYPE,
}: OwnFile) =>
  await uploadUserFile({
    file: { bytes, fileName, mimeType },
    organizationId: ids.orgA,
    recordAuditEvent: auditOf(ids),
    safeDb: memberOf(ids),
    threadId,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
  });

test("a message whose second attachment cannot be read takes back its first, and no other file of the thread", async () => {
  const handOver = spyOn(
    cleanupQueue,
    "enqueueEntityDeletionCleanup",
  ).mockImplementation(
    committedEnqueue("enqueueEntityDeletionCleanup", async () => {}),
  );
  const kept = (
    await upload({
      bytes: new TextEncoder().encode("kept"),
      fileName: "kept.txt",
    })
  ).unwrap();
  const result = await uploadMessageFiles({
    message: toPersistableChatMessage({
      id: createSafeId<"chatMessage">(),
      role: "user",
      parts: [
        createChatAttachmentPart({
          filename: "first.txt",
          mimeType: PLAIN_TEXT_MIME_TYPE,
          url: toDataUrl(
            new TextEncoder().encode("first"),
            PLAIN_TEXT_MIME_TYPE,
          ),
        }),
        createChatAttachmentPart({
          filename: "broken.txt",
          mimeType: PLAIN_TEXT_MIME_TYPE,
          url: "not-a-data-url",
        }),
      ],
    }),
    organizationId: ids.orgA,
    recordAuditEvent: auditOf(ids),
    safeDb: memberOf(ids),
    threadId,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
  });

  expect(result).toMatchObject({ error: { status: 400 } });
  expect(
    await testDb
      .select({ id: userFiles.id })
      .from(userFiles)
      .where(eq(userFiles.threadId, threadId)),
  ).toEqual([{ id: kept.id }]);
  const [keptKey, firstKey] = fake.requests.flatMap(({ key, method }) =>
    method === "PUT" ? [key] : [],
  );
  expect(keptKey).toBe(kept.s3Key);
  // The worker removes the object from this stored instruction, not the
  // request itself.
  expect(fake.requests.filter(({ method }) => method === "DELETE")).toEqual([]);
  const instructions = await testDb
    .select({
      id: entityDeletionCleanupRequests.id,
      s3Keys: entityDeletionCleanupRequests.s3Keys,
      workspaceId: entityDeletionCleanupRequests.workspaceId,
    })
    .from(entityDeletionCleanupRequests)
    .where(
      arrayOverlaps(entityDeletionCleanupRequests.s3Keys, [
        kept.s3Key,
        firstKey ?? "",
      ]),
    );
  expect(instructions).toEqual([
    {
      id: expect.any(String),
      s3Keys: [firstKey ?? ""],
      workspaceId: ids.wsA1,
    },
  ]);
  expect(handOver.mock.calls.map(([id]) => id)).toEqual(
    instructions.map(({ id }) => id),
  );
  const audits = await fileAudits();
  const firstId = audits.at(1)?.resourceId;
  expect(audits).toEqual(
    [
      { action: AUDIT_ACTION.CREATE, resourceId: kept.id },
      { action: AUDIT_ACTION.CREATE, resourceId: firstId ?? "" },
      { action: AUDIT_ACTION.DELETE, resourceId: firstId ?? "" },
    ].map((entry) => ({ ...entry, workspaceId: ids.wsA1 })),
  );
  expect(firstId).not.toBe(kept.id);
});

test.each(["", "ordinary", "Žluťoučký kůň Łódź", "e\u0301", "\u0000\u00ff"])(
  "an attachment is stored with the checksum and size of its exact bytes: %j",
  async (text) => {
    const bytes = new TextEncoder().encode(text);
    const { s3Key } = (await upload({ bytes, fileName: "notes.txt" })).unwrap();
    expect(
      await testDb
        .select({
          sha256Hex: userFiles.sha256Hex,
          sizeBytes: userFiles.sizeBytes,
        })
        .from(userFiles)
        .where(eq(userFiles.s3Key, s3Key)),
    ).toEqual([
      { sha256Hex: nodeSha256Hex(bytes), sizeBytes: bytes.byteLength },
    ]);
    const object = fake.objects.get(`${envBase.S3_BUCKET}/${s3Key}`);
    expect(object?.bytes).toEqual(bytes);
    // Served as text, never as a type the browser would run.
    expect(object?.contentType).toContain(PLAIN_TEXT_MIME_TYPE);
  },
);

test.each([
  {
    fileName: "schedule.xlsx",
    mimeType: XLSX_MIME_TYPE,
    read: async () =>
      await Bun.file(
        new URL("../../lib/search/__fixtures__/schedule.xlsx", import.meta.url),
      ).arrayBuffer(),
    fragments: ["Acme s.r.o."],
  },
  {
    fileName: "zprava.ZFO",
    mimeType: "application/octet-stream",
    read: zfoFile,
    fragments: [
      FIXTURE_MESSAGE.annotation,
      "dodáno",
      "doručeno",
      "unverified",
      "pouceni.txt",
      "Synthetic instructions.",
    ],
  },
])(
  "$fileName is stored with its text, which a later message reads without the file",
  async ({ fileName, fragments, mimeType, read }) => {
    const { s3Key } = (
      await upload({ bytes: new Uint8Array(await read()), fileName, mimeType })
    ).unwrap();
    const [stored] = await testDb
      .select({
        extractedText: userFiles.extractedText,
        fileName: userFiles.fileName,
        mimeType: userFiles.mimeType,
        s3Key: userFiles.s3Key,
      })
      .from(userFiles)
      .where(eq(userFiles.s3Key, s3Key));
    if (stored === undefined) {
      throw new TypeError("The attachment must be stored");
    }
    for (const fragment of fragments) {
      expect(stored.extractedText).toContain(fragment);
    }

    const hydrated = await hydrateFilePart({
      ...stored,
      sendMode: CHAT_SEND_MODE.rawOverride,
      zipNameCodePage: "ibm437",
    });
    expect(hydrated.unwrap()).toMatchObject({
      type: "anonymizable",
      part: {
        type: "text",
        content: expect.stringContaining(stored.extractedText ?? ""),
      },
    });
    expect(fake.requests.map(({ method }) => method)).toEqual(["PUT"]);
  },
);

test("an envelope holding a document that is not what it claims stores nothing", async () => {
  const result = await upload({
    bytes: new Uint8Array(
      await zfoFile({
        files: [
          {
            name: "notice.pdf",
            mimeType: PDF_MIME_TYPE,
            content: new TextEncoder().encode(
              "A text-only document incorrectly labelled PDF.",
            ),
          },
        ],
      }),
    ),
    fileName: "notice.zfo",
    mimeType: DATA_BOX_FILE_FORMAT.mimeType,
  });
  expect(result).toMatchObject({
    error: { status: 422, code: API_FILE_SECURITY_REJECTED_ERROR_CODE },
  });
  expect(fake.requests).toEqual([]);
  expect(
    await testDb
      .select({ id: userFiles.id })
      .from(userFiles)
      .where(eq(userFiles.threadId, threadId)),
  ).toEqual([]);
});

test("a stored attachment never carries a path or quotes in its name", async () => {
  // SW-0009 waives `no-raw-filename-write` at `hydrateMessages` because the
  // upload stores a sanitized name; a fork copies that stored name.
  const { s3Key } = (
    await upload({
      bytes: new TextEncoder().encode("confidential text"),
      fileName: '../../etc/passwd";rm -rf /',
    })
  ).unwrap();
  const stored = await testDb
    .select({ fileName: userFiles.fileName })
    .from(userFiles)
    .where(eq(userFiles.s3Key, s3Key));
  expect(stored).toHaveLength(1);
  expect(stored.at(0)?.fileName).toContain("passwd");
  expect(stored.at(0)?.fileName).not.toMatch(/["/\\]|\.\./u);
  expect(s3Key).toStartWith(`${ids.orgA}/`);
});

test.each([
  { room: "exactly enough", spare: 0, stored: 1 },
  { room: "one byte too little", spare: -1, stored: 0 },
])(
  "an attachment is stored only where the firm has room for it: $room",
  async ({ spare, stored }) => {
    const firm = createTestIds();
    await setupRlsTestData(testDb, firm);
    const bytes = new TextEncoder().encode("confidential text");
    const policyId = createSafeId<"usagePolicy">();
    await testDb.insert(usagePolicies).values({
      id: policyId,
      policyKey: `chat-room-${policyId}`,
      displayName: "Chat attachments",
      monthlyUsageUnits: 0,
      storageBytesPerAssignment: BigInt(bytes.byteLength + spare),
    });
    await testDb.insert(usageEntitlements).values({
      id: createSafeId<"usageEntitlement">(),
      organizationId: firm.orgA,
      usagePolicyId: policyId,
      status: "active",
      seats: 1,
      currentPeriodStart: dbClock.fromNow(-60_000),
      currentPeriodEnd: dbClock.fromNow(3_600_000),
      source: "hosted",
    });
    await testDb.insert(usageSeatAssignments).values({
      id: createSafeId<"usageSeatAssignment">(),
      organizationId: firm.orgA,
      userId: firm.userA1,
    });
    testState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
    workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);

    const result = await uploadUserFile({
      dependencies: {
        organizationFileUsageDb:
          asTestRaw<
            NonNullable<Parameters<typeof writeOrganizationFile>[0]["db"]>
          >(testDb),
      },
      file: { bytes, fileName: "notes.txt", mimeType: PLAIN_TEXT_MIME_TYPE },
      organizationId: firm.orgA,
      recordAuditEvent: auditOf(firm),
      safeDb: memberOf(firm),
      threadId: firm.chatThreadWorkspaceA1,
      userId: firm.userA1,
      workspaceId: firm.wsA1,
    });

    expect(result.isErr() ? result.error : null).toEqual(
      stored === 1 ? null : expect.objectContaining({ status: 413 }),
    );
    expect(fake.objects.size).toBe(stored);
    expect(fake.requests.filter(({ method }) => method === "PUT")).toHaveLength(
      stored,
    );
    expect(
      await testDb
        .select({ sizeBytes: userFiles.sizeBytes })
        .from(userFiles)
        .where(
          and(
            eq(userFiles.threadId, firm.chatThreadWorkspaceA1),
            eq(userFiles.fileName, "notes.txt"),
          ),
        ),
    ).toHaveLength(stored);
  },
);
