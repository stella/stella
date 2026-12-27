import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  API_FILE_SECURITY_REJECTED_ERROR_CODE,
  CHAT_INPUT_REFUSAL_CODE,
} from "@stll/api-contract";
import { DATA_BOX_FILE_FORMAT } from "@stll/api-contract/legal-file-formats";
import {
  CSV_MIME_TYPE,
  DOCX_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
  PDF_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
  XLSX_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { sha256Hex as legacySha256Hex } from "@stll/sha256/node";
import { createTestState } from "@stll/test-state";

import type { Transaction } from "@/api/db/root";
import type { SafeDb } from "@/api/db/safe-db";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import {
  createChatAttachmentPart,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import { toDataUrl } from "@/api/lib/data-url";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import type { writeOrganizationFile } from "@/api/lib/files/organization-file-usage";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import { FIXTURE_MESSAGE, zfoFile } from "@/api/tests/fixtures/zfo";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { testFileKey } from "@/api/tests/helpers/file-key";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";
import { createSelectQueryMock } from "@/api/tests/scoped-db-mock";

import {
  canHydrateFilePartAsPlainText,
  chatObjectCleanupWorkspaceIds,
  hydrateFilePart,
  uploadMessageFiles,
  uploadUserFile,
} from "./upload-files";

const testState = createTestState({ file: import.meta.path, config: env });
const workerState = testState.forConfig(envBase);

const fileBytes = new TextEncoder().encode("Jan Novak,Acme");
const IMAGE_PNG_MIME_TYPE = "image/png";
const bucket = envBase.S3_BUCKET;
/** The key every `hydrateFilePart` case in this suite reads from. */
const ATTACHMENT_KEY = "user/file";
let fake: FakeS3;

const requestKeys = (method: "DELETE" | "GET" | "PUT"): string[] =>
  fake.requests.flatMap((request) =>
    request.method === method ? [request.key] : [],
  );

/** Minimal DOCX with a heading and a body paragraph, for extraction tests. */
const makeDocxBytes = async (): Promise<Uint8Array> => {
  const zip = new ZipArchive();
  zip.set(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>
  <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Agreement</w:t></w:r></w:p>
  <w:p><w:r><w:t>Jan Novak signs here.</w:t></w:r></w:p>
</w:body></w:document>`,
  );
  zip.set(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="xml" ContentType="application/xml"/>
</Types>`,
  );
  return new Uint8Array(await zip.generate({ compression: "store" }));
};
const organizationId = toSafeId<"organization">(
  "22222222-2222-4222-8222-222222222221",
);
const workspaceId = toSafeId<"workspace">("workspace_1");
/** An organization that never saved settings: its ZIP names read in 437. */
const SETTINGS_READ = {
  query: { organizationSettings: { findFirst: async () => undefined } },
};
const createFileDeletionTx = () =>
  transactionDouble({
    select: () => createSelectQueryMock([]),
    selectDistinct: () => createSelectQueryMock([]),
  });
const fileUsageDb = {
  transaction: async <T>(callback: (tx: Transaction) => Promise<T>) =>
    await callback(createFileDeletionTx()),
};
/** Answers a transaction that claims, then settles, one cleanup intent. */
const cleanupIntentDouble = (id: SafeId<"pendingUpload">) => {
  const settled: ("claimed" | "retired")[] = [];
  const answering = (step: "claimed" | "retired") => () => ({
    returning: async () => {
      settled.push(step);
      return await Promise.resolve([{ id }]);
    },
  });
  return {
    settled,
    members: {
      delete: () => ({ where: answering("retired") }),
      select: () => ({
        from: () => ({
          where: () => ({ for: async () => [{ id, status: "writing" }] }),
        }),
      }),
      update: () => ({ set: () => ({ where: answering("claimed") }) }),
    },
  };
};
/** Reserves every object of an upload under `intentIds`, as one call. */
const reservingAs =
  (intentIds: SafeId<"pendingUpload">[]) =>
  async ({ objectKeys }: { objectKeys: readonly string[] }) =>
    await Promise.resolve(
      Result.ok(new Map(objectKeys.map((key) => [key, intentIds]))),
    );
const uploadDependencies = {
  organizationFileUsageDb: fileUsageDb,
  reserveChatObjectCleanupIntents: reservingAs([]),
};

describe("chat attachment hydration", () => {
  beforeEach(() => {
    fake = startFakeS3();
    fake.put(bucket, ATTACHMENT_KEY, fileBytes, CSV_MIME_TYPE);
  });

  afterEach(() => {
    fake.stop();
  });

  test("classifies extractable document and text attachments", () => {
    expect(canHydrateFilePartAsPlainText(PLAIN_TEXT_MIME_TYPE)).toBe(true);
    expect(canHydrateFilePartAsPlainText(CSV_MIME_TYPE)).toBe(true);
    expect(canHydrateFilePartAsPlainText(MARKDOWN_MIME_TYPE)).toBe(true);
    expect(canHydrateFilePartAsPlainText(DOCX_MIME_TYPE)).toBe(true);
    expect(canHydrateFilePartAsPlainText(XLSX_MIME_TYPE)).toBe(true);
    expect(canHydrateFilePartAsPlainText(PDF_MIME_TYPE)).toBe(false);
  });

  test("assigns recovery ownership to every matter contributing to a chat", () => {
    const otherWorkspaceId = toSafeId<"workspace">("workspace_2");

    expect(
      chatObjectCleanupWorkspaceIds({
        dataWorkspaceIds: [otherWorkspaceId, workspaceId, otherWorkspaceId],
        workspaceId,
      }),
    ).toEqual([otherWorkspaceId, workspaceId].toSorted());
  });

  test("coerces text-like attachments to a text content part (universal, never modality-gated)", async () => {
    const result = await hydrateFilePart({
      extractedText: null,
      fileName: "contacts.csv",
      mimeType: CSV_MIME_TYPE,
      sendMode: CHAT_SEND_MODE.anonymized,
      s3Key: testFileKey(ATTACHMENT_KEY),
      zipNameCodePage: "ibm437",
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      throw result.error;
    }

    // A `text` part, not a `document` part: text needs no adapter modality
    // support, so it can never trip the document gate or crash a stream.
    expect(result.value).toMatchObject({
      type: "anonymizable",
      part: {
        type: "text",
        content: 'Attached file "contacts.csv":\n\nJan Novak,Acme',
      },
    });
  });

  test("blocks non-extractable attachments before reading bytes in anonymized mode", async () => {
    const result = await hydrateFilePart({
      extractedText: null,
      fileName: "scan.pdf",
      mimeType: PDF_MIME_TYPE,
      sendMode: CHAT_SEND_MODE.anonymized,
      s3Key: testFileKey(ATTACHMENT_KEY),
      zipNameCodePage: "ibm437",
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      throw result.error;
    }
    expect(result.value.type).toBe("blocked");
    expect(requestKeys("GET")).toEqual([]);
  });

  test("hydrates non-extractable attachments as raw override when the user allows it", async () => {
    const result = await hydrateFilePart({
      extractedText: null,
      fileName: "scan.pdf",
      mimeType: PDF_MIME_TYPE,
      sendMode: CHAT_SEND_MODE.rawOverride,
      s3Key: testFileKey(ATTACHMENT_KEY),
      zipNameCodePage: "ibm437",
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      throw result.error;
    }
    expect(result.value).toMatchObject({
      type: "rawOverride",
      part: {
        metadata: { filename: "scan.pdf" },
        source: {
          type: "data",
          value: Buffer.from(fileBytes).toBase64(),
          mimeType: PDF_MIME_TYPE,
        },
        type: "document",
      },
    });
  });

  test("keeps raw image attachments URL-backed for provider adapters", async () => {
    const result = await hydrateFilePart({
      extractedText: null,
      fileName: "scan.png",
      mimeType: IMAGE_PNG_MIME_TYPE,
      sendMode: CHAT_SEND_MODE.rawOverride,
      s3Key: testFileKey(ATTACHMENT_KEY),
      zipNameCodePage: "ibm437",
    });

    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      throw result.error;
    }
    expect(result.value).toMatchObject({
      type: "rawOverride",
      part: {
        metadata: { filename: "scan.png" },
        source: {
          type: "url",
          value: toDataUrl(fileBytes, IMAGE_PNG_MIME_TYPE),
          mimeType: IMAGE_PNG_MIME_TYPE,
        },
        type: "image",
      },
    });
  });

  // Regression: a raw docx byte stream is not a valid content part for any
  // provider adapter — the previous rawOverride short-circuit shipped it
  // anyway, crashing the stream. A docx must ALWAYS be reduced to extracted
  // text, in both send modes, never sent as raw bytes.
  test.each([CHAT_SEND_MODE.rawOverride, CHAT_SEND_MODE.anonymized])(
    "extracts DOCX to text and never ships raw bytes (%s mode)",
    async (sendMode) => {
      fake.put(bucket, ATTACHMENT_KEY, await makeDocxBytes(), DOCX_MIME_TYPE);

      const result = await hydrateFilePart({
        extractedText: null,
        fileName: "draft.docx",
        mimeType: DOCX_MIME_TYPE,
        sendMode,
        s3Key: testFileKey(ATTACHMENT_KEY),
        zipNameCodePage: "ibm437",
      });

      expect(Result.isOk(result)).toBe(true);
      if (Result.isError(result)) {
        throw result.error;
      }
      // A `text` part carrying the extracted text — never a raw docx part and
      // never a `document` part, so it is universal across provider adapters.
      expect(result.value.type).toBe("anonymizable");
      if (
        result.value.type !== "anonymizable" ||
        result.value.part.type !== "text"
      ) {
        throw new Error("Expected extracted DOCX text as a text content part");
      }
      const extracted = result.value.part.content;
      // Folio markdown extraction preserves structure (heading -> `#`).
      expect(extracted).toContain('Attached file "draft.docx":');
      expect(extracted).toContain("# Agreement");
      expect(extracted).toContain("Jan Novak signs here.");
    },
  );

  test.each([CHAT_SEND_MODE.rawOverride, CHAT_SEND_MODE.anonymized])(
    "extracts XLSX to text and never ships raw bytes (%s mode)",
    async (sendMode) => {
      fake.put(
        bucket,
        ATTACHMENT_KEY,
        new Uint8Array(
          await Bun.file(
            new URL(
              "../../lib/search/__fixtures__/schedule.xlsx",
              import.meta.url,
            ),
          ).arrayBuffer(),
        ),
        XLSX_MIME_TYPE,
      );

      const result = await hydrateFilePart({
        extractedText: null,
        fileName: "schedule.xlsx",
        mimeType: XLSX_MIME_TYPE,
        sendMode,
        s3Key: testFileKey(ATTACHMENT_KEY),
        zipNameCodePage: "ibm437",
      });

      expect(Result.isOk(result)).toBe(true);
      if (Result.isError(result)) {
        throw result.error;
      }
      expect(result.value.type).toBe("anonymizable");
      if (
        result.value.type !== "anonymizable" ||
        result.value.part.type !== "text"
      ) {
        throw new Error("Expected extracted XLSX text as a text content part");
      }
      expect(result.value.part.content).toContain(
        'Attached file "schedule.xlsx":',
      );
      expect(result.value.part.content).toContain("Counterparty");
      expect(result.value.part.content).toContain("Acme s.r.o.");
      expect(result.value.part.content).toContain(
        "Termination notice period is three months.",
      );
    },
  );

  test.each([
    {
      fileName: "schedule.xlsx",
      mimeType: XLSX_MIME_TYPE,
      bytes: async () =>
        await Bun.file(
          new URL(
            "../../lib/search/__fixtures__/schedule.xlsx",
            import.meta.url,
          ),
        ).arrayBuffer(),
      fragments: ["Acme s.r.o."],
    },
    {
      fileName: "zprava.ZFO",
      mimeType: "application/octet-stream",
      bytes: zfoFile,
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
    "persists and hydrates $fileName as readable text without fetching it again",
    async ({ fileName, mimeType, bytes, fragments }) => {
      const values = mock(
        async (_row: { extractedText: string | null }) => undefined,
      );
      const insert = mock(() => ({ values }));
      const testTx = transactionDouble({
        insert,
        ...SETTINGS_READ,
      });
      const safeDb: SafeDb = async (callback) =>
        await Result.tryPromise(async () => await callback(testTx));
      const uploadResult = await uploadUserFile({
        dependencies: uploadDependencies,
        file: {
          bytes: new Uint8Array(await bytes()),
          fileName,
          mimeType,
        },
        organizationId,
        recordAuditEvent: mock(async () => undefined),
        safeDb,
        threadId: toSafeId<"chatThread">(
          "11111111-1111-4111-8111-111111111112",
        ),
        userId: toSafeId<"user">("11111111-1111-4111-8111-111111111113"),
        workspaceId,
      });

      expect(Result.isOk(uploadResult)).toBe(true);
      const extractedText = values.mock.calls.at(0)?.at(0)?.extractedText;
      if (typeof extractedText !== "string") {
        throw new TypeError("Expected upload to persist extracted text");
      }
      for (const fragment of fragments) {
        expect(extractedText).toContain(fragment);
      }

      const hydrateResult = await hydrateFilePart({
        extractedText,
        fileName,
        mimeType,
        sendMode: CHAT_SEND_MODE.rawOverride,
        s3Key: testFileKey(ATTACHMENT_KEY),
        zipNameCodePage: "ibm437",
      });

      expect(Result.isOk(hydrateResult)).toBe(true);
      expect(hydrateResult.unwrap()).toMatchObject({
        type: "anonymizable",
        part: { type: "text", content: expect.stringContaining(extractedText) },
      });
      expect(requestKeys("GET")).toEqual([]);
    },
  );

  test("rejects a standalone envelope when an embedded document fails its upload scan", async () => {
    const bytes = new Uint8Array(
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
    );
    const result = await uploadUserFile({
      dependencies: uploadDependencies,
      file: {
        bytes,
        fileName: "notice.zfo",
        mimeType: DATA_BOX_FILE_FORMAT.mimeType,
      },
      organizationId,
      workspaceId,
      // The organization's settings are read before its text is extracted;
      // the transaction has nothing to write with.
      safeDb: async (callback) =>
        await Result.tryPromise(
          async () => await callback(transactionDouble(SETTINGS_READ)),
        ),
      recordAuditEvent: mock(async () => undefined),
      threadId: toSafeId<"chatThread">("11111111-1111-4111-8111-111111111112"),
      userId: toSafeId<"user">("11111111-1111-4111-8111-111111111113"),
    });
    expect(result.isErr() && result.error).toMatchObject({
      status: 422,
      code: API_FILE_SECURITY_REJECTED_ERROR_CODE,
    });
    expect(requestKeys("PUT")).toEqual([]);
  });

  test("cleans up already uploaded files when a later attachment fails", async () => {
    const valuesMock = mock(async () => undefined);
    const insertMock = mock(() => ({ values: valuesMock }));
    const whereMock = mock(async () => undefined);
    const deleteMock = mock(() => ({ where: whereMock }));
    const tx = {
      execute: async () => [],
      select: () => createSelectQueryMock([]),
      selectDistinctOn: () => createSelectQueryMock([]),
      query: { chatThreads: { findFirst: async () => ({ organizationId }) } },
      delete: deleteMock,
      insert: insertMock,
    };
    // The upload helper only touches `insert().values()` and
    // `delete().where()` in this regression test.
    const testTx = transactionDouble(tx);
    const safeDb: SafeDb = async (callback) =>
      await Result.tryPromise(async () => await callback(testTx));
    const message = toPersistableChatMessage({
      id: toSafeId<"chatMessage">("11111111-1111-4111-8111-111111111111"),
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
    });

    const recordAuditEvent = mock(async () => undefined);
    const result = await uploadMessageFiles({
      dependencies: uploadDependencies,
      message,
      organizationId,
      recordAuditEvent,
      safeDb,
      threadId: toSafeId<"chatThread">("thread_1"),
      userId: toSafeId<"user">("user_1"),
      workspaceId,
    });

    expect(Result.isError(result)).toBe(true);
    // Row withdrawal and durable storage cleanup are committed together;
    // the worker receives the exact stored key.
    expect(requestKeys("PUT")).toHaveLength(1);
    expect(requestKeys("DELETE")).toEqual([]);
    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({ s3Keys: requestKeys("PUT") }),
    );
    expect(whereMock).toHaveBeenCalledTimes(1);
    expect(recordAuditEvent).toHaveBeenCalledWith(
      testTx,
      expect.objectContaining({ workspaceId }),
    );
    expect(recordAuditEvent).toHaveBeenCalledWith(
      testTx,
      expect.arrayContaining([expect.objectContaining({ workspaceId })]),
    );
  });

  test("deletes the stored object when the database save fails", async () => {
    const databaseError = new DatabaseError({
      message: "user file insert failed",
    });
    const cleanupIntentId = toSafeId<"pendingUpload">(
      "11111111-1111-4111-8111-111111111114",
    );
    const intent = cleanupIntentDouble(cleanupIntentId);
    const testTx = transactionDouble({
      ...intent.members,
      insert: () => ({
        values: async () => {
          throw databaseError;
        },
      }),
    });
    const safeDb: SafeDb = async (callback) =>
      Result.mapError(
        await Result.tryPromise(async () => await callback(testTx)),
        () => databaseError,
      );
    const recordAuditEvent = mock(async () => undefined);

    const result = await uploadUserFile({
      dependencies: {
        ...uploadDependencies,
        reserveChatObjectCleanupIntents: reservingAs([cleanupIntentId]),
      },
      file: {
        bytes: new TextEncoder().encode("confidential text"),
        fileName: "notes.txt",
        mimeType: PLAIN_TEXT_MIME_TYPE,
      },
      organizationId,
      recordAuditEvent,
      safeDb,
      threadId: toSafeId<"chatThread">("11111111-1111-4111-8111-111111111112"),
      userId: toSafeId<"user">("11111111-1111-4111-8111-111111111113"),
      workspaceId,
    });

    expect(Result.isError(result)).toBe(true);
    if (Result.isOk(result)) {
      panic("Expected the database save to fail");
    }
    expect(result.error).toBe(databaseError);
    expect(requestKeys("PUT")).toHaveLength(1);
    expect(requestKeys("DELETE")).toEqual(requestKeys("PUT"));
    expect([...fake.objects.keys()]).toEqual([`${bucket}/${ATTACHMENT_KEY}`]);
    expect(recordAuditEvent).not.toHaveBeenCalled();
    expect(intent.settled).toEqual(["claimed", "retired"]);
  });

  test("keeps write-uncertain thumbnail recovery after a later save failure", async () => {
    const databaseError = new DatabaseError({
      message: "user file insert failed",
    });
    const thumbnailWriteError = new Error("thumbnail write timed out");
    const sourceCleanupIntentId = toSafeId<"pendingUpload">(
      "11111111-1111-4111-8111-111111111114",
    );
    const thumbnailCleanupIntentId = toSafeId<"pendingUpload">(
      "11111111-1111-4111-8111-111111111115",
    );
    const reserveChatObjectCleanupIntents = mock(
      async ({ objectKeys }: { objectKeys: readonly string[] }) =>
        await Promise.resolve(
          Result.ok(
            new Map(
              objectKeys.map((key, index) => [
                key,
                [
                  index === 0
                    ? sourceCleanupIntentId
                    : thumbnailCleanupIntentId,
                ],
              ]),
            ),
          ),
        ),
    );
    const settleIntents = mock(async () => Result.ok(undefined));
    let putCount = 0;
    const putS3ObjectWithSignal = mock(async () => {
      putCount += 1;
      if (putCount === 2) {
        throw thumbnailWriteError;
      }
    });
    const sourceIntent = cleanupIntentDouble(sourceCleanupIntentId);
    const testTx = transactionDouble({
      ...sourceIntent.members,
      insert: () => ({
        values: async () => {
          throw databaseError;
        },
      }),
    });
    const safeDb: SafeDb = async (callback) =>
      Result.mapError(
        await Result.tryPromise(async () => await callback(testTx)),
        () => databaseError,
      );

    const imageBytes = Uint8Array.fromBase64(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    );
    const result = await uploadUserFile({
      dependencies: {
        ...uploadDependencies,
        generateFileThumbnail: async () =>
          Result.ok({
            placeholder: "data:image/png;base64,placeholder",
            webp: new Uint8Array([1]),
          }),
        putS3ObjectWithSignal,
        reserveChatObjectCleanupIntents,
        settleObjectCleanupIntentsAfterWriter: settleIntents,
      },
      file: {
        bytes: imageBytes,
        fileName: "scan.png",
        mimeType: IMAGE_PNG_MIME_TYPE,
      },
      organizationId,
      recordAuditEvent: mock(async () => undefined),
      safeDb,
      threadId: toSafeId<"chatThread">("11111111-1111-4111-8111-111111111112"),
      userId: toSafeId<"user">("11111111-1111-4111-8111-111111111113"),
      workspaceId,
    });

    expect(Result.isError(result)).toBe(true);
    // The image and its thumbnail are reserved in one call.
    expect(reserveChatObjectCleanupIntents).toHaveBeenCalledTimes(1);
    expect(
      reserveChatObjectCleanupIntents.mock.calls.at(0)?.[0].objectKeys,
    ).toHaveLength(2);
    expect(putS3ObjectWithSignal).toHaveBeenCalledTimes(2);
    expect(settleIntents).toHaveBeenCalledWith({
      intentIds: [thumbnailCleanupIntentId],
      objectState: "write-uncertain",
      safeDb,
    });
    expect(settleIntents).toHaveBeenCalledTimes(1);
    expect(sourceIntent.settled).toEqual(["claimed", "retired"]);
  });

  test.each(["", "ordinary", "Žluťoučký kůň Łódź", "e\u0301", "\u0000\u00ff"])(
    "stores the legacy SHA-256 of the exact attachment bytes: %j",
    async (text) => {
      const bytes = new TextEncoder().encode(text);
      const values = mock(
        async (_row: { sha256Hex: string; sizeBytes: number }) => undefined,
      );
      const testTx = transactionDouble({ insert: () => ({ values }) });
      const safeDb: SafeDb = async (callback) =>
        await Result.tryPromise(async () => await callback(testTx));
      const result = await uploadUserFile({
        dependencies: uploadDependencies,
        file: { bytes, fileName: "notes.txt", mimeType: PLAIN_TEXT_MIME_TYPE },
        organizationId,
        recordAuditEvent: mock(async () => undefined),
        safeDb,
        threadId: toSafeId<"chatThread">(
          "11111111-1111-4111-8111-111111111112",
        ),
        userId: toSafeId<"user">("11111111-1111-4111-8111-111111111113"),
        workspaceId,
      });
      expect(Result.isOk(result)).toBe(true);
      expect(values.mock.calls.at(0)?.at(0)).toMatchObject({
        sha256Hex: legacySha256Hex(bytes),
        sizeBytes: bytes.byteLength,
      });
      const putKey =
        requestKeys("PUT").at(0) ?? panic("attachment was not stored");
      expect(fake.objects.get(`${bucket}/${putKey}`)?.bytes).toEqual(bytes);
    },
  );

  test("stores a sanitized filename, whatever the caller supplied", async () => {
    // SW-0009 waives `no-raw-filename-write` at `hydrateMessages` on two
    // claims: hydration names files from the stored row, and the stored row
    // was sanitized by this single writer. The hydration test pins the first;
    // this pins the second, so a writer that stopped sanitizing fails here
    // rather than surfacing as a hostile name the waiver said was impossible.
    const hostileName = '../../etc/passwd";rm -rf /';
    // Typed by what the assertion reads, so the captured row keeps its shape
    // instead of arriving as an untyped call record.
    const values = mock(async (_row: { fileName: string }) => undefined);
    const insert = mock(() => ({ values }));
    const testTx = transactionDouble({
      insert,
    });
    const safeDb: SafeDb = async (callback) =>
      await Result.tryPromise(async () => await callback(testTx));

    const result = await uploadUserFile({
      dependencies: uploadDependencies,
      file: {
        bytes: new TextEncoder().encode("confidential text"),
        fileName: hostileName,
        mimeType: PLAIN_TEXT_MIME_TYPE,
      },
      organizationId,
      recordAuditEvent: mock(async () => undefined),
      safeDb,
      threadId: toSafeId<"chatThread">("11111111-1111-4111-8111-111111111112"),
      userId: toSafeId<"user">("11111111-1111-4111-8111-111111111113"),
      workspaceId,
    });

    expect(Result.isOk(result)).toBe(true);
    // The bytes reached the store under the key the row names, typed with the
    // declared MIME type so the object is served as text, not as a download.
    const putKey =
      requestKeys("PUT").at(0) ?? panic("no PUT reached the store");
    expect(putKey.startsWith(`${organizationId}/`)).toBe(true);
    const stored = fake.objects.get(`${bucket}/${putKey}`);
    expect(stored?.bytes).toEqual(
      new TextEncoder().encode("confidential text"),
    );
    // Bun's client appends a charset to text media types.
    expect(stored?.contentType).toContain(PLAIN_TEXT_MIME_TYPE);
    const storedName = values.mock.calls.at(0)?.at(0)?.fileName;
    expect(storedName).toBe(sanitizeFilename(hostileName));
    expect(storedName).not.toBe(hostileName);
  });

  test.each([
    ["capacity_exceeded", 413],
    ["key_conflict", 409],
  ] as const)(
    "keeps the %s ledger refusal status instead of a server error",
    async (reservationStatus, expectedStatus) => {
      const testTx = transactionDouble({});
      const safeDb: SafeDb = async (callback) =>
        await Result.tryPromise(async () => await callback(testTx));
      // The ledger answers the reservation itself, so no object is written.
      const organizationFileUsageDb = asTestRaw<
        NonNullable<Parameters<typeof writeOrganizationFile>[0]["db"]>
      >({ transaction: async () => ({ status: reservationStatus }) });
      const settleIntents = mock(async () => Result.ok(undefined));

      const priorWorkerFlag = envBase.FEATURE_FILE_USAGE_LIMITS;
      testState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
      workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", true);
      try {
        const result = await uploadUserFile({
          dependencies: {
            ...uploadDependencies,
            organizationFileUsageDb,
            settleObjectCleanupIntentsAfterWriter: settleIntents,
          },
          file: {
            bytes: new TextEncoder().encode("confidential text"),
            fileName: "notes.txt",
            mimeType: PLAIN_TEXT_MIME_TYPE,
          },
          organizationId,
          recordAuditEvent: mock(async () => undefined),
          safeDb,
          threadId: toSafeId<"chatThread">(
            "11111111-1111-4111-8111-111111111112",
          ),
          userId: toSafeId<"user">("11111111-1111-4111-8111-111111111113"),
          workspaceId,
        });

        if (Result.isOk(result)) {
          panic("Expected the ledger to refuse the chat attachment");
        }
        expect(result.error).toMatchObject({ status: expectedStatus });
        expect(requestKeys("PUT")).toHaveLength(0);
      } finally {
        workerState.setConfig("FEATURE_FILE_USAGE_LIMITS", priorWorkerFlag);
      }
    },
  );
});

describe("attachment refusals", () => {
  test("an attachment type chat cannot read is refused with its code", async () => {
    const result = await uploadUserFile({
      file: {
        bytes: new TextEncoder().encode("binary"),
        fileName: "archive.bin",
        mimeType: "application/octet-stream",
      },
      organizationId: toSafeId<"organization">(
        "11111111-1111-4111-8111-111111111114",
      ),
      recordAuditEvent: mock(async () => undefined),
      safeDb: async () => panic("A refused type reaches no database"),
      threadId: toSafeId<"chatThread">("11111111-1111-4111-8111-111111111112"),
      userId: toSafeId<"user">("11111111-1111-4111-8111-111111111113"),
      workspaceId: toSafeId<"workspace">(
        "11111111-1111-4111-8111-111111111115",
      ),
    });

    if (Result.isOk(result)) {
      panic("Expected the attachment type to be refused");
    }
    expect(result.error).toMatchObject({
      code: CHAT_INPUT_REFUSAL_CODE.attachmentUnsupported,
      status: 422,
    });
  });
});
