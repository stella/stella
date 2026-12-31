import { panic, Result } from "better-result";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import { CHAT_INPUT_REFUSAL_CODE } from "@stll/api-contract";
import {
  CSV_MIME_TYPE,
  DOCX_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
  PDF_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
  XLSX_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { PdfFixture } from "@stll/pdf-engine/test-fixture";

import { envBase } from "@/api/env-base";
import { toSafeId } from "@/api/lib/branded-types";
import { toDataUrl } from "@/api/lib/data-url";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { testFileKey } from "@/api/tests/helpers/file-key";

import {
  canHydrateFilePartAsPlainText,
  chatObjectCleanupWorkspaceIds,
  hydrateFilePart,
  isRefusedChatPdf,
  uploadUserFile,
} from "./upload-files";

const fileBytes = new TextEncoder().encode("Jan Novak,Acme");
const IMAGE_PNG_MIME_TYPE = "image/png";
const bucket = envBase.S3_BUCKET;
/** The key every `hydrateFilePart` case in this suite reads from. */
const ATTACHMENT_KEY = "user/file";
let fake: FakeS3;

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
const workspaceId = toSafeId<"workspace">("workspace_1");

describe("a PDF refused for the chat", () => {
  test.each([
    { code: CHAT_INPUT_REFUSAL_CODE.pdfHiddenText, refused: true },
    { code: CHAT_INPUT_REFUSAL_CODE.pdfNotChecked, refused: true },
    { code: CHAT_INPUT_REFUSAL_CODE.attachmentNoText, refused: false },
    { code: undefined, refused: false },
  ])("$code is a refusal of the file: $refused", ({ code, refused }) => {
    const error = new HandlerError({
      status: 500,
      message: "synthetic",
      ...(code === undefined ? {} : { code }),
    });
    expect(isRefusedChatPdf(error)).toBe(refused);
  });
});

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
    expect(fake.requests).toEqual([]);
  });

  test("hydrates non-extractable attachments as raw override when the user allows it", async () => {
    const fixture = new PdfFixture();
    fixture.addPage().drawText("Agreement", { x: 72, y: 700, size: 12 });
    const pdf = fixture.bytes();
    fake.put(bucket, ATTACHMENT_KEY, pdf);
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
          value: pdf.toBase64(),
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
