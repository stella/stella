/**
 * Extract plain text from uploaded files (PDF, DOCX, spreadsheets,
 * presentations, and the other office formats listed in
 * `extractable-mime-types.ts`).
 *
 * Extraction runs in a separate subprocess so parser crashes do
 * not directly crash the API process. A hard timeout kills the
 * subprocess if it hangs. This is process isolation, not an OS
 * security sandbox.
 */

import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  legalFileFormat,
  signatureFormatCandidate,
} from "@stll/api-contract/document-format";
import type { PST_FILE_FORMAT } from "@stll/api-contract/legal-file-formats";
import { MBOX_FILE_FORMAT } from "@stll/api-contract/legal-file-formats";
import {
  DOC_MIME_TYPE,
  EPUB_MIME_TYPE,
  PDF_MIME_TYPE,
  PPT_MIME_TYPE,
  resolveEmailMimeType,
  RTF_MIME_TYPE,
  XLS_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import { OFFICE_ARCHIVE_FORMATS } from "@stll/docx-utils/office-formats";

import { captureError } from "@/api/lib/analytics/capture";
import { headOf } from "@/api/lib/chat/text-head";
import { OCR_PAGE_SEPARATOR } from "@/api/lib/document-processing-ocr-result";
import {
  documentStructureReadingSchema,
  fileReading,
  pdfReading,
} from "@/api/lib/document-understanding/layers";
import type { DocumentStructureReading } from "@/api/lib/document-understanding/layers";
import {
  DOCUMENT_STRUCTURE_WORKER_MODE,
  hasDocumentStructureReader,
  PDF_PAGES_WORKER_MODE,
} from "@/api/lib/document-understanding/structure-protocol";
import {
  EXTRACTION_WORKER_ERROR_CODE,
  ExtractionWorkerError,
  extractionWorkerErrorCode,
  SUBPROCESS_TERMINATION_REASON,
  type SubprocessError,
} from "@/api/lib/errors/tagged-errors";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import {
  DOCUMENT_ARCHIVE_MAX_BYTES,
  isDocumentArchiveMimeType,
  MAILBOX_TEXT_WORKER_MODE,
  PST_WORKER_MODE,
  pstWorkerArguments,
} from "@/api/lib/files/archive-preview-protocol";
import {
  DARKLINE_PASSWORD_REQUIRED,
  hasNativePdfWorker,
  readDarklineInfo,
} from "@/api/lib/files/darkline";
import {
  PDF_PAGE_TEXTS_MAX_CHARS,
  PDF_WORKER_PARSE_ERROR_EXIT_CODE,
} from "@/api/lib/files/pdf-worker-protocol";
import {
  type ModelPdfCheck,
  type PdfPageTexts,
  readShownPdfText,
} from "@/api/lib/files/visible-pdf";
import {
  ZIP_NAME_CODE_PAGE_ENV,
  type ZipNameCodePage,
} from "@/api/lib/files/zip-name-code-page";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { logger } from "@/api/lib/observability/logger";
import {
  resolveRuntimeWorkerPath,
  RUNTIME_WORKER_FILES,
} from "@/api/lib/runtime-worker-path";
import {
  canExtractMimeType,
  isOfficeDocumentMimeType,
  normalizeMimeType,
} from "@/api/lib/search/extractable-mime-types";
import {
  ATTACHMENT_EXTRACTION_OUTCOME,
  parseAttachmentIssues,
  STANDALONE_ATTACHMENT_MODE,
} from "@/api/lib/search/extraction-worker-attachments";
import { parseWorkerErrorClass } from "@/api/lib/search/extraction-worker-error";
import { spawnBinaryWorker, spawnWorker } from "@/api/lib/subprocess";

const EXTRACTION_WORKER_PATH = resolveRuntimeWorkerPath({
  outputFile: RUNTIME_WORKER_FILES.extraction,
  sourceDir: import.meta.dir,
  sourceFile: "extraction-worker.ts",
});

type ExtractionWorkerRun = {
  /**
   * The code page a tie between readings of a ZIP archive's undeclared file
   * names goes to, from the organization whose file the run reads
   * (`readZipNameCodePage`). Null only for a mode that opens no ZIP archive
   * at any depth; such a run keeps the specification's.
   */
  zipNameCodePage: ZipNameCodePage | null;
};

const extractionWorkerEnv = ({ zipNameCodePage }: ExtractionWorkerRun) =>
  zipNameCodePage === null ? {} : { [ZIP_NAME_CODE_PAGE_ENV]: zipNameCodePage };

/**
 * Runs the extraction worker in one of its modes. Every run goes through
 * here or `runExtractionBinaryWorker`, so none starts without the code page
 * its archives' names are read in.
 */
const runExtractionWorker = async ({
  zipNameCodePage,
  ...options
}: Omit<Parameters<typeof spawnWorker>[0], "env" | "workerPath"> &
  ExtractionWorkerRun) =>
  await spawnWorker({
    ...options,
    workerPath: EXTRACTION_WORKER_PATH,
    env: extractionWorkerEnv({ zipNameCodePage }),
  });

/** `runExtractionWorker` for a mode that answers in bytes. */
export const runExtractionBinaryWorker = async ({
  zipNameCodePage,
  ...options
}: Omit<Parameters<typeof spawnBinaryWorker>[0], "env" | "workerPath"> &
  ExtractionWorkerRun) =>
  await spawnBinaryWorker({
    ...options,
    workerPath: EXTRACTION_WORKER_PATH,
    env: extractionWorkerEnv({ zipNameCodePage }),
  });

/**
 * Recovers a usable MIME type for files stored under a generic type
 * (browsers routinely upload office documents as
 * `application/octet-stream`). Extension is only consulted after the
 * stored MIME type has been rejected.
 */
const EXTENSION_MIME_TYPES: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(OFFICE_ARCHIVE_FORMATS)
      .filter(([, format]) => canExtractMimeType(format.mimeType))
      .map(([extension, format]) => [extension, format.mimeType]),
  ),
  csv: "text/csv",
  doc: DOC_MIME_TYPE,
  epub: EPUB_MIME_TYPE,
  htm: "text/html",
  html: "text/html",
  ics: "text/calendar",
  json: "application/json",
  md: "text/markdown",
  markdown: "text/markdown",
  pdf: PDF_MIME_TYPE,
  ppt: PPT_MIME_TYPE,
  rtf: RTF_MIME_TYPE,
  text: "text/plain",
  ts: "text/plain",
  tsx: "text/plain",
  txt: "text/plain",
  xls: XLS_MIME_TYPE,
};

export const resolveExtractionMimeType = ({
  fileName,
  mimeType,
}: {
  fileName: string;
  mimeType: string;
}): string => {
  // A `.sig` or `.xml` file goes to the signature reader, which finds no
  // text in one whose bytes are not a signature.
  const legal =
    legalFileFormat(mimeType, fileName) ??
    signatureFormatCandidate(mimeType, fileName);
  if (legal) {
    return legal.mimeType;
  }
  const normalized = normalizeMimeType(mimeType);
  if (canExtractMimeType(normalized)) {
    return normalized;
  }

  const emailMimeType = resolveEmailMimeType({ fileName, mimeType });
  if (emailMimeType) {
    return emailMimeType;
  }

  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex === -1) {
    return normalized;
  }
  const extension = fileName.slice(dotIndex + 1).toLowerCase();
  return EXTENSION_MIME_TYPES[extension] ?? normalized;
};

/**
 * Record the email attachments the worker could not read. The email itself
 * still extracts; these lines are how its missing attachment text stays
 * visible. An attachment in a form the parsers do not read is expected and
 * logged at info; a parser failing on one it should read is a warning.
 */
const reportAttachmentIssues = (stderr: string, mimeType: string): void => {
  for (const issue of parseAttachmentIssues(stderr)) {
    const attributes = {
      mimeType,
      "attachment.mimeType": issue.mimeType,
      "attachment.errorType": issue.errorType,
      "attachment.errorCode": issue.errorCode ?? "",
    };
    if (issue.outcome === ATTACHMENT_EXTRACTION_OUTCOME.skipped) {
      logger.info("search.extraction.attachment_skipped", attributes);
    } else {
      logger.warn("search.extraction.attachment_failed", attributes);
    }
  }
};

type ExtractFileTextResultOptions = {
  /**
   * Characters of text the worker keeps; the rest is cut. A caller that must
   * refuse an over-long text instead of storing it cut short asks for one
   * character past its own limit and refuses when it gets that many.
   */
  maxChars?: number;
  maxRssBytes?: number;
  /** Standalone chat uploads have no separately filed attachment documents. */
  includeContainerAttachments?: boolean;
  /** Told what the hidden-text check found, for a file that is a PDF. */
  onPdfCheck?: (check: ModelPdfCheck) => void;
  /**
   * Told the 1-based pages of a PDF whose text is missing. A caller that does
   * not ask gets no text for a file that has such pages.
   */
  onUnreadPages?: (pages: readonly number[]) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** The reading organization's (`readZipNameCodePage`). */
  zipNameCodePage: ZipNameCodePage;
};

// A `.sig` file goes to the signature reader, which finds no text in one
// whose bytes are not a signature.
const extractionMimeTypeOf = ({ mimeType, fileName }: ScannedFile) =>
  legalFileFormat(mimeType, fileName)?.mimeType ??
  signatureFormatCandidate(mimeType, fileName)?.mimeType ??
  normalizeMimeType(mimeType);

export const extractFileTextResult = async (
  file: ScannedFile,
  options: ExtractFileTextResultOptions,
): Promise<Result<string | null, ExtractionWorkerError>> =>
  await extractTextInWorker(file, options);

/**
 * An Office document's text, which the worker reads with the Office reader:
 * it opens no ZIP archive's names, so it needs no organization's code page.
 * Any other type is a caller's defect, never read without one.
 */
export const extractOfficeDocumentTextResult = async (
  file: ScannedFile,
  options: Omit<ExtractFileTextResultOptions, "zipNameCodePage">,
): Promise<Result<string | null, ExtractionWorkerError>> =>
  isOfficeDocumentMimeType(extractionMimeTypeOf(file))
    ? await extractTextInWorker(file, { ...options, zipNameCodePage: null })
    : panic("Only an Office document is read without a ZIP name code page");

/**
 * A file's structural reading (pages, sheets, headings, block ids), read in
 * the extraction worker; null when its format has no structural reading.
 * Output that does not match the reading's schema is a parser failure.
 */
export const readDocumentStructureResult = async ({
  bytes,
  mimeType,
  signal,
  timeoutMs = LIMITS.extractionTimeoutMs,
}: {
  bytes: ArrayBuffer;
  mimeType: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<Result<DocumentStructureReading | null, ExtractionWorkerError>> => {
  const normalizedMimeType = normalizeMimeType(mimeType);
  if (!hasDocumentStructureReader(normalizedMimeType)) {
    return Result.ok(null);
  }
  if (normalizedMimeType === PDF_MIME_TYPE && hasNativePdfWorker()) {
    const info = await readDarklineInfo({
      stdin: new Blob([bytes]),
      timeoutMs,
      ...(signal ? { signal } : {}),
    });
    if (info.isErr()) {
      if (info.error.exitCode === DARKLINE_PASSWORD_REQUIRED) {
        return Result.ok(fileReading("encrypted"));
      }
      if (info.error.exitCode === PDF_WORKER_PARSE_ERROR_EXIT_CODE) {
        return Result.ok(null);
      }
      return Result.err(
        extractionWorkerError(info.error, {
          mimeType: normalizedMimeType,
          sizeBytes: bytes.byteLength,
        }),
      );
    }
    const { pages } = info.value;
    return Result.ok(
      pdfReading({
        pageCount: pages.length,
        pageHasText: (index) => pages.at(index)?.has_text ?? false,
      }),
    );
  }
  const result = await runExtractionWorker({
    // Office documents are read by the Office reader, which opens no ZIP
    // archive's names.
    zipNameCodePage: null,
    args: [
      DOCUMENT_STRUCTURE_WORKER_MODE,
      String(LIMITS.extractedContentMaxChars),
      normalizedMimeType,
    ],
    ...(signal ? { signal } : {}),
    stdin: new Blob([bytes]),
    timeoutMs,
  });
  if (Result.isError(result)) {
    return Result.err(
      extractionWorkerError(result.error, {
        mimeType: normalizedMimeType,
        sizeBytes: bytes.byteLength,
      }),
    );
  }
  const parsed = Result.try((): unknown => JSON.parse(result.value));
  const reading = parsed.isOk()
    ? v.safeParse(v.nullable(documentStructureReadingSchema), parsed.value)
    : null;
  if (!reading?.success) {
    return Result.err(
      new ExtractionWorkerError({
        code: EXTRACTION_WORKER_ERROR_CODE.parser,
        message: "The structure reading did not match its schema",
        exitCode: 0,
        mimeType: normalizedMimeType,
        sizeBytes: bytes.byteLength,
        termination: null,
        workerErrorClass: null,
      }),
    );
  }
  return Result.ok(reading.output);
};

/**
 * Joins as `assembleDocumentOcrResult` does: the place of a text among the
 * separators is its page number, so an empty page keeps its own.
 */
const joinPdfPages = (
  texts: readonly string[],
  maxChars: number,
): string | null =>
  texts.every((text) => text === "")
    ? null
    : headOf(texts.join(OCR_PAGE_SEPARATOR), maxChars);

/**
 * A page's text never holds the character that separates pages. Its length
 * stays: the workers trim before they cut, and a text trimmed after its cut
 * could pass for a whole one.
 */
const withPlainPages = ({
  texts,
  unreadPages,
}: PdfPageTexts): PdfPageTexts => ({
  texts: texts.map((text) => text.replaceAll("\f", "\n")),
  unreadPages,
});

const pdfPageTextsSchema = v.strictObject({
  texts: v.array(v.string()),
  unreadPages: v.array(v.pipe(v.number(), v.integer(), v.minValue(1))),
});

/**
 * What the pages of a PDF show, page by page; null for a file whose check for
 * hidden text did not finish. Recognition fills the pages without a text and
 * sees only what is drawn, so it takes no text that was not checked.
 */
export const readShownPdfPageTextsResult = async (
  bytes: ArrayBuffer,
  { signal, timeoutMs }: { signal: AbortSignal; timeoutMs: number },
): Promise<Result<PdfPageTexts | null, ExtractionWorkerError>> =>
  (
    await readShownPdfText(new Uint8Array(bytes), timeoutMs, {
      everyPage: true,
      signal,
    })
  )
    .map(({ pages }) => (pages === null ? null : withPlainPages(pages)))
    .mapError((error) =>
      extractionWorkerError(error, {
        mimeType: PDF_MIME_TYPE,
        sizeBytes: bytes.byteLength,
      }),
    );

/**
 * A PDF's own text page by page and the pages it lacks one for. The same bytes
 * give the same answer, so every run of a file agrees on its unread pages.
 */
const readPdfPageTextsResult = async (
  bytes: ArrayBuffer,
  {
    maxRssBytes,
    onPdfCheck,
    signal,
    timeoutMs = LIMITS.extractionTimeoutMs,
  }: Pick<
    ExtractFileTextResultOptions,
    "maxRssBytes" | "onPdfCheck" | "signal" | "timeoutMs"
  >,
): Promise<Result<PdfPageTexts, ExtractionWorkerError>> => {
  const file = { mimeType: PDF_MIME_TYPE, sizeBytes: bytes.byteLength };
  const checked = await readShownPdfText(new Uint8Array(bytes), timeoutMs, {
    everyPage: true,
    maxRssBytes,
    ...(signal ? { signal } : {}),
  });
  if (checked.isErr()) {
    return Result.err(extractionWorkerError(checked.error, file));
  }
  const { check, pages, remainingMs } = checked.value;
  onPdfCheck?.(check);
  if (pages !== null) {
    return Result.ok(withPlainPages(pages));
  }
  const read = await runExtractionWorker({
    zipNameCodePage: null,
    args: [PDF_PAGES_WORKER_MODE, String(PDF_PAGE_TEXTS_MAX_CHARS)],
    stdin: new Blob([bytes]),
    maxRssBytes,
    timeoutMs: remainingMs,
    ...(signal ? { signal } : {}),
  });
  if (read.isErr()) {
    return Result.err(extractionWorkerError(read.error, file));
  }
  const parsed = Result.try((): unknown => JSON.parse(read.value));
  const answer = parsed.isOk()
    ? v.safeParse(pdfPageTextsSchema, parsed.value)
    : null;
  return answer?.success
    ? Result.ok(withPlainPages(answer.output))
    : Result.err(
        new ExtractionWorkerError({
          code: EXTRACTION_WORKER_ERROR_CODE.parser,
          message: "The page texts did not match their schema",
          exitCode: 0,
          ...file,
          termination: null,
          workerErrorClass: null,
        }),
      );
};

const extractTextInWorker = async (
  file: ScannedFile,
  {
    maxChars = LIMITS.extractedContentMaxChars,
    maxRssBytes,
    includeContainerAttachments = false,
    onPdfCheck,
    onUnreadPages,
    signal,
    timeoutMs = LIMITS.extractionTimeoutMs,
    zipNameCodePage,
  }: Omit<ExtractFileTextResultOptions, "zipNameCodePage"> &
    ExtractionWorkerRun,
): Promise<Result<string | null, ExtractionWorkerError>> => {
  const { bytes: buffer } = file;
  const normalizedMimeType = extractionMimeTypeOf(file);
  if (!canExtractMimeType(normalizedMimeType)) {
    return Result.ok(null);
  }

  if (normalizedMimeType === PDF_MIME_TYPE) {
    const read = await readPdfPageTextsResult(buffer, {
      ...(maxRssBytes === undefined ? {} : { maxRssBytes }),
      timeoutMs,
      ...(onPdfCheck ? { onPdfCheck } : {}),
      ...(signal ? { signal } : {}),
    });
    return read.map(({ texts, unreadPages }) => {
      onUnreadPages?.(unreadPages);
      return unreadPages.length > 0 && !onUnreadPages
        ? null
        : joinPdfPages(texts, maxChars);
    });
  }

  if (
    isDocumentArchiveMimeType(normalizedMimeType) &&
    buffer.byteLength > DOCUMENT_ARCHIVE_MAX_BYTES
  ) {
    return Result.err(
      new ExtractionWorkerError({
        code: EXTRACTION_WORKER_ERROR_CODE.parser,
        message: "The document exceeds the archive reading limit",
        exitCode: null,
        mimeType: normalizedMimeType,
        sizeBytes: buffer.byteLength,
        termination: null,
        workerErrorClass: null,
      }),
    );
  }

  const result = await runExtractionWorker({
    zipNameCodePage,
    args: [
      normalizedMimeType,
      String(maxChars),
      ...(includeContainerAttachments ? [STANDALONE_ATTACHMENT_MODE] : []),
    ],
    ...(signal ? { signal } : {}),
    stdin: new Blob([buffer]),
    maxRssBytes,
    timeoutMs,
    onStderr: (stderr) => {
      reportAttachmentIssues(stderr, normalizedMimeType);
    },
  });

  if (Result.isError(result)) {
    return Result.err(
      extractionWorkerError(result.error, {
        mimeType: normalizedMimeType,
        sizeBytes: buffer.byteLength,
      }),
    );
  }

  return Result.ok(result.value || null);
};

const extractionWorkerError = (
  error: SubprocessError,
  { mimeType, sizeBytes }: { mimeType: string; sizeBytes: number },
) => {
  const termination =
    error.termination === null
      ? null
      : {
          reason: error.termination.reason,
          signalCode: error.termination.signalCode,
        };
  return new ExtractionWorkerError({
    code: extractionWorkerErrorCode({ exitCode: error.exitCode, termination }),
    message: error.message,
    exitCode: error.exitCode,
    mimeType,
    sizeBytes,
    termination,
    workerErrorClass: parseWorkerErrorClass(error.message),
  });
};

/** A mailbox format whose stored files are streamed into the worker. */
export type StreamedMailboxFormat =
  typeof MBOX_FILE_FORMAT | typeof PST_FILE_FORMAT;

/**
 * A stored mailbox's text, streamed from the store into the worker: a
 * `.mbox` is read one message at a time as it streams in, a `.pst` is
 * written to a temporary file the worker reads at an offset. The mailbox is
 * never held whole in memory on either side, whatever its size.
 */
export const extractMailboxStreamText = async ({
  stream,
  sizeBytes,
  fileName,
  format = MBOX_FILE_FORMAT,
  maxChars = LIMITS.extractedContentMaxChars,
  signal,
  timeoutMs = LIMITS.extractionTimeoutMs,
}: {
  stream: ReadableStream<Uint8Array>;
  sizeBytes: number;
  fileName: string;
  format?: StreamedMailboxFormat;
  maxChars?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<Result<string | null, ExtractionWorkerError>> => {
  const result = await runExtractionWorker({
    // A mailbox's text is its messages' own text; no attachment is opened.
    zipNameCodePage: null,
    args:
      format.kind === "pst"
        ? [
            PST_WORKER_MODE.text,
            String(maxChars),
            ...pstWorkerArguments({ mailboxName: fileName, timeoutMs }),
          ]
        : [MAILBOX_TEXT_WORKER_MODE, String(maxChars), fileName],
    ...(signal ? { signal } : {}),
    stdin: stream,
    timeoutMs,
  });
  return Result.isError(result)
    ? Result.err(
        extractionWorkerError(result.error, {
          mimeType: format.mimeType,
          sizeBytes,
        }),
      )
    : Result.ok(result.value || null);
};

/**
 * Best-effort extraction for request paths where an empty fallback is valid.
 * Durable document processing uses `extractFileTextResult` so a worker crash
 * can never be mistaken for a successfully empty document.
 */
export const extractFileText = async (
  file: ScannedFile,
  context: Record<string, string> | undefined,
  options: Pick<
    ExtractFileTextResultOptions,
    "maxChars" | "signal" | "zipNameCodePage"
  >,
): Promise<string | null> => {
  const first = await extractFileTextResult(file, options);
  if (!Result.isError(first)) {
    return first.value;
  }

  // An externally killed worker (deploy restart, OOM reaper) says
  // nothing about the document, so this path gets one more attempt
  // before giving up; there is no queue behind it to requeue into.
  const retryable =
    first.error.termination?.reason === SUBPROCESS_TERMINATION_REASON.external;
  const result = retryable ? await extractFileTextResult(file, options) : first;
  if (!Result.isError(result)) {
    return result.value;
  }

  captureError(
    result.error,
    handlerErrorContext("search.extractFileText.result_error", context),
  );
  return null;
};
