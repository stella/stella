import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { DOCUMENT_PROPERTIES_MAX_BYTES } from "@stll/api-contract";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { BodyByteLimitError } from "@stll/fetch/body-reader";
import { rejectionOf } from "@stll/property-testing/rejection";

import { auditLogs, entities, entityVersions, fields } from "@/api/db/schema";
import { createScopedDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import { HttpStatusResponse } from "@/api/http/status";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { generateVerificationCode } from "@/api/lib/document-reference";
import { allocateFileObject } from "@/api/lib/files/file-object-ids";
import { createFileKey } from "@/api/lib/files/utils";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import type {
  RecordingAnalytics,
  RecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { responseByteStream } from "@/api/tests/helpers/response-byte-stream";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { stampedDownloadHandler } from "./get";

const ids = createTestIds();
const testFetch = createTestFetch();
const originalFetch = globalThis.fetch;

let database: TestDatabase;
let fake: FakeS3;
let analytics: RecordingAnalytics;
let logs: RecordingLogger;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  await setupRlsTestData(database, ids);
}, 30_000);

afterAll(async () => {
  await releaseTestDb();
});

beforeEach(() => {
  fake = startFakeS3();
  analytics = installRecordingAnalytics();
  logs = installRecordingLogger();
});

afterEach(() => {
  fake.stop();
  analytics.restore();
  logs.restore();
});

/** A document with a printed reference; `bytes` are what the store holds. */
const newDocument = async (bytes: Uint8Array) => {
  const workspaceId = ids.wsA1;
  const entityId = createSafeId<"entity">();
  const entityVersionId = createSafeId<"entityVersion">();
  const fieldId = createSafeId<"field">();
  const fileId = allocateFileObject();
  await database.insert(entities).values({
    id: entityId,
    workspaceId,
    kind: "document",
    name: "smlouva.docx",
  });
  await database.insert(entityVersions).values({
    id: entityVersionId,
    workspaceId,
    entityId,
    stamp: `DOC-${entityVersionId.slice(-8)}.v1`,
    verificationCode: generateVerificationCode(),
  });
  await database.insert(fields).values({
    id: fieldId,
    workspaceId,
    propertyId: ids.filePropertyA1,
    entityVersionId,
    content: {
      type: "file",
      version: 1,
      id: fileId,
      fileName: "smlouva.docx",
      mimeType: DOCX_MIME_TYPE,
      sizeBytes: bytes.byteLength,
      encrypted: false,
      sha256Hex: "a".repeat(64),
      pdfFileId: null,
    },
  });
  fake.put(
    envBase.S3_BUCKET,
    createFileKey({
      organizationId: ids.orgA,
      workspaceId,
      fileId,
      mimeType: DOCX_MIME_TYPE,
    }),
    bytes,
    DOCX_MIME_TYPE,
  );
  return { entityId, fieldId };
};

type NewDocument = Awaited<ReturnType<typeof newDocument>>;

const download = async (
  { fieldId }: NewDocument,
  metadata: "keep" | "strip" = "keep",
) =>
  await stampedDownloadHandler({
    fieldId,
    metadata,
    organizationId: ids.orgA,
    recordAuditEvent: createAuditRecorder({
      organizationId: ids.orgA,
      workspaceId: ids.wsA1,
      userId: ids.userA1,
      request: new Request("https://api.example.test/v1/files"),
      server: null,
    }),
    scopedDb: driverScopedDb(
      createScopedDb(database, [ids.wsA1], ids.orgA, ids.userA1),
    ),
    workspaceId: ids.wsA1,
  });

const historyOf = async ({ entityId }: NewDocument) =>
  await database
    .select({ action: auditLogs.action, userId: auditLogs.userId })
    .from(auditLogs)
    .where(eq(auditLogs.resourceId, entityId));

const docx = async (documentXml: string) => {
  const zip = new ZipArchive();
  zip.set("word/document.xml", documentXml);
  return await zip.generate();
};

describe("stamped DOCX download", () => {
  test.each([
    [
      "is not a readable archive",
      async () =>
        await Promise.resolve(new TextEncoder().encode("not a zip archive")),
    ],
    [
      "has a part that is not XML",
      async () => await docx("<w:document><w:body>"),
    ],
  ])(
    "answers 422 and records no download when the stored document %s",
    async (_condition, storedBytes) => {
      const document = await newDocument(await storedBytes());

      const response = await download(document);

      // The stored bytes were read: the request reached the stamp step.
      expect(fake.requests.some(({ method }) => method === "GET")).toBe(true);
      expect(response).toBeInstanceOf(HttpStatusResponse);
      expect(response).toMatchObject({ code: 422 });
      expect(await historyOf(document)).toEqual([]);
      // The unreadable archive is the stored upload's own condition: a warning
      // without an exception capture.
      expect(logs.at("WARN").map(({ message }) => message)).toContain(
        "files.stamped_download_unreadable",
      );
      expect(logs.at("ERROR")).toEqual([]);
      expect(analytics.exceptions()).toEqual([]);
    },
  );
});

describe("stamped downloads bound the received body", () => {
  test.each([
    ["keep", "overflow"],
    ["strip", "overflow"],
    ["keep", "broken-stream"],
  ] as const)(
    "a %s metadata download that ends in %s is refused and not recorded",
    async (metadata, fault) => {
      const maxBytes =
        metadata === "strip"
          ? DOCUMENT_PROPERTIES_MAX_BYTES
          : FILE_SIZE_LIMIT_BYTES.document;
      const streamFailure = new Error("Stored object transfer broke");
      // Keep unread bytes after the overflow so cancellation has a live source.
      const stream = responseByteStream(maxBytes * 2);
      const document = await newDocument(new Uint8Array([1]));
      let requested = 0;
      testFetch.set(
        Object.assign(
          async (input: string | URL | Request) => {
            const url = input instanceof Request ? input.url : String(input);
            expect(url.startsWith(fake.endpoint)).toBe(true);
            requested += 1;
            return new Response(
              fault === "overflow"
                ? stream.body
                : new ReadableStream({
                    start(controller) {
                      controller.error(streamFailure);
                    },
                  }),
            );
          },
          { preconnect: originalFetch.preconnect },
        ),
      );

      const refused = await rejectionOf(download(document, metadata));

      if (fault === "overflow") {
        expect(refused).toBeInstanceOf(BodyByteLimitError);
        expect(refused).toMatchObject({ limit: maxBytes });
        expect(stream.wasCancelled()).toBe(true);
      } else {
        expect(refused).toBe(streamFailure);
      }
      expect(requested).toBe(1);
      expect(await historyOf(document)).toEqual([]);
    },
  );
});
