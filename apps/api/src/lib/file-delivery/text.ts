import { Result } from "better-result";
import * as v from "valibot";

import { DOCX_MIME_TYPE, PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import type {
  ExtractionWorkerError,
  SubprocessError,
} from "@/api/lib/errors/tagged-errors";
import { readPdfTextLines } from "@/api/lib/files/pdf-text-lines";
import { zipNameCodePageFor } from "@/api/lib/files/zip-name-code-page";
import { LIMITS } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";
import { extractFileTextResult } from "@/api/lib/search/extract-content";
import { normalizeMimeType } from "@/api/lib/search/extractable-mime-types";

export const FILE_DELIVERY_TEXT_MAX_BYTES =
  LIMITS.documentProcessingInlineMaxBytes;
const FILE_DELIVERY_TEXT_MAX_CHARS = LIMITS.extractedContentMaxChars;
const FILE_DELIVERY_TEXT_WORKER_RSS_BYTES = 512 * 1024 * 1024;
const FILE_DELIVERY_TEXT_PAGE_CHARS = 20_000;
const FILE_DELIVERY_TEXT_DEFERRED_HINT =
  "The text is not read yet. After retryAfterMs, call read_file_delivery_text with this downloadUrl.";

export const fileDeliveryTextCursorSchema = v.pipe(
  v.number(),
  v.safeInteger(),
  v.minValue(0),
);

export const fileDeliveryTextSchema = v.variant("status", [
  v.strictObject({
    status: v.literal("available"),
    content: v.string(),
    nextCursor: v.nullable(fileDeliveryTextCursorSchema),
  }),
  v.strictObject({
    status: v.literal("no_text_layer"),
    hint: v.string(),
  }),
  v.strictObject({ status: v.literal("unsupported_format") }),
  v.strictObject({ status: v.literal("too_large") }),
  v.strictObject({ status: v.literal("not_requested") }),
  v.strictObject({ status: v.literal("extraction_failed") }),
  v.strictObject({ status: v.literal("invalid_cursor"), hint: v.string() }),
  // The server had no capacity to read the text yet; the file is fine.
  // read_file_delivery_text with the same downloadUrl reads it later.
  v.strictObject({
    status: v.literal("deferred"),
    hint: v.string(),
    retryAfterMs: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  }),
]);

type FileDeliveryText = v.InferOutput<typeof fileDeliveryTextSchema>;

type TextEligibilityOptions = {
  sizeBytes: number;
  contentType: string;
  includeText?: boolean | undefined;
};

export const fileDeliveryTextUnavailable = ({
  sizeBytes,
  contentType,
  includeText,
}: TextEligibilityOptions): Extract<
  FileDeliveryText,
  { status: "not_requested" | "unsupported_format" | "too_large" }
> | null => {
  if (!includeText) {
    return { status: "not_requested" };
  }
  const mimeType = normalizeMimeType(contentType);
  if (mimeType !== PDF_MIME_TYPE && mimeType !== DOCX_MIME_TYPE) {
    return { status: "unsupported_format" };
  }
  return sizeBytes > FILE_DELIVERY_TEXT_MAX_BYTES
    ? { status: "too_large" }
    : null;
};

const splitsSurrogate = (content: string, offset: number): boolean =>
  (content.codePointAt(offset - 1) ?? 0) > 0xff_ff;

export const pageFileDeliveryText = (
  content: string,
  cursor: number,
): FileDeliveryText => {
  if (content.length > FILE_DELIVERY_TEXT_MAX_CHARS) {
    return { status: "too_large" };
  }
  const text = content.trim();
  if (
    !Number.isSafeInteger(cursor) ||
    cursor < 0 ||
    cursor > text.length ||
    splitsSurrogate(text, cursor)
  ) {
    return {
      status: "invalid_cursor",
      hint: "Pass 0 as the text cursor to start again at the beginning of the file.",
    };
  }
  if (text.length === 0) {
    return {
      status: "no_text_layer",
      hint: "Save the file to a matter to make it available for document processing and OCR where supported.",
    };
  }

  const pageEnd = Math.min(cursor + FILE_DELIVERY_TEXT_PAGE_CHARS, text.length);
  const end = splitsSurrogate(text, pageEnd) ? pageEnd - 1 : pageEnd;
  return {
    status: "available",
    content: text.slice(cursor, end),
    nextCursor: end < text.length ? end : null,
  };
};

type ExtractFileDeliveryTextOptions = Omit<
  TextEligibilityOptions,
  "sizeBytes"
> & {
  bytes: Uint8Array;
  fileName?: string | undefined;
  cursor?: number | undefined;
};

export const extractFileDeliveryText = async ({
  bytes,
  contentType,
  fileName,
  includeText,
  cursor = 0,
}: ExtractFileDeliveryTextOptions): Promise<FileDeliveryText> => {
  const sizeBytes = bytes.byteLength;
  const unavailable = fileDeliveryTextUnavailable({
    sizeBytes,
    contentType,
    includeText,
  });
  if (unavailable !== null) {
    return unavailable;
  }
  const mimeType = normalizeMimeType(contentType);
  const extracted = await Result.tryPromise(
    async (): Promise<FileDeliveryText> => {
      const { scanUpload } = await import("@/api/lib/file-scan/scan-upload");
      // Loaded on use, like the scan: admission reads the server environment.
      const { admitWork, WorkRefusal } =
        await import("@/api/lib/load/work-admission");
      const deferred = (refusal: unknown): FileDeliveryText | null => {
        if (!WorkRefusal.is(refusal) || refusal.reason === "aborted") {
          return null;
        }
        logger.warn("file_delivery.text_extraction_deferred", {
          mimeType,
          sizeBytes,
          reason: refusal.reason,
        });
        return {
          status: "deferred",
          hint: FILE_DELIVERY_TEXT_DEFERRED_HINT,
          retryAfterMs: refusal.retryAfterMs,
        };
      };
      const scanned = await scanUpload({
        bytes,
        declaredMimeType: mimeType,
        fileName:
          fileName ??
          (mimeType === PDF_MIME_TYPE ? "document.pdf" : "document.docx"),
      });
      if (scanned.isErr()) {
        const scanDeferred = deferred(scanned.error.cause);
        if (scanDeferred !== null) {
          return scanDeferred;
        }
        logger.warn("file_delivery.text_scan_failed", { mimeType, sizeBytes });
        return { status: "extraction_failed" };
      }
      const worker = await admitWork({
        pool: "heavy-sidecar",
        kind: "file-delivery-text",
        bytes: sizeBytes,
        run: async ({
          signal,
        }): Promise<
          Result<string | null, ExtractionWorkerError | SubprocessError>
        > => {
          const workerOptions = {
            signal,
            maxRssBytes: FILE_DELIVERY_TEXT_WORKER_RSS_BYTES,
          };
          return mimeType === PDF_MIME_TYPE
            ? (
                await readPdfTextLines(
                  new Uint8Array(scanned.value.bytes),
                  LIMITS.extractionTimeoutMs,
                  workerOptions,
                )
              ).map((lines) => lines.join("\n"))
            : await extractFileTextResult(scanned.value, {
                ...workerOptions,
                maxChars: FILE_DELIVERY_TEXT_MAX_CHARS + 1,
                zipNameCodePage: zipNameCodePageFor([]),
              });
        },
      });
      // A refusal for load is not a failure of the file: the read is put off.
      const workDeferred = worker.isErr() ? deferred(worker.error) : null;
      if (workDeferred !== null) {
        return workDeferred;
      }
      if (worker.isErr() || worker.value.isErr()) {
        logger.warn("file_delivery.text_extraction_failed", {
          mimeType,
          sizeBytes,
        });
        return { status: "extraction_failed" };
      }
      return pageFileDeliveryText(worker.value.value ?? "", cursor);
    },
  );
  if (extracted.isErr()) {
    logger.warn("file_delivery.text_extraction_failed", {
      mimeType,
      sizeBytes,
    });
    return { status: "extraction_failed" };
  }
  return extracted.value;
};
