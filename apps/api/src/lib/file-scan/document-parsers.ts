/**
 * The folio-core entry points that parse DOCX bytes, behind `ScannedFile`.
 *
 * folio-core accepts raw bytes, so without this module any caller could hand
 * it an upload the security scan never saw. The `scanned-file-boundary` lint
 * rule reports imports of these functions from folio-core anywhere else (the
 * extraction worker, which receives already scanned bytes over stdin, is the
 * one other owner). Nothing here imports the scanner, so stored-file readers
 * that parse documents do not bundle its native addon.
 *
 * folio's own re-serialization of a `ScannedFile` is returned as a derived
 * `ScannedFile`: those bytes are the parser's output for scanned input, not
 * new untrusted content.
 */

import { Panic, Result, TaggedError } from "better-result";

import { canEditDocxShapes } from "@stll/docx-authoring/grouped-shapes";
import { compareDocx, CompareDocxApplyError } from "@stll/folio-core";
import {
  compareDocxVersions,
  createBilingualDocx,
  docxToMarkdown,
  extractDocumentStyleSetFromDocx,
  extractDocxText,
  FolioDocxReviewer,
  parseDocx,
  readBilingualDocx,
} from "@stll/folio-core/server";

import {
  type DocxLightPriority,
  getDocxLightWorkerHost,
} from "@/api/lib/file-scan/docx-parser-host";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { mintScannedFile } from "@/api/lib/file-scan/scanned-file";
import { recordReadWork } from "@/api/lib/observability/request-work";
import { isDocxParserInProcessFallback } from "@/api/lib/runtime-worker-path";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";

/**
 * folio output for a `ScannedFile` input. Exported for the one other module
 * that re-serializes documents itself (`document-translation/docx-review.ts`);
 * the lint rule restricts the import to it.
 */
export const derivedScannedFile = (
  file: ScannedFile,
  bytes: ArrayBuffer | Uint8Array,
): ScannedFile =>
  mintScannedFile({
    bytes: new Uint8Array(bytes).buffer,
    fileName: sanitizeFilename(file.fileName),
    mimeType: file.mimeType,
    source: { type: "derived", from: file.source },
  });

const READ_ONLY_PARSED_DOCX: unique symbol = Symbol("read-only parsed docx");

/**
 * A parsed DOCX returned across the subprocess structured-clone boundary.
 * Cross-process cloning strips internal non-enumerable folio-core symbols
 * (`package-source-baseline`, `paragraphPropertySourceBinding`) needed for
 * lossless DOCX re-serialization, so this branded type is for read-only AST
 * inspection only — any operation that edits and saves must run whole inside
 * the worker and return bytes.
 */
export type ReadOnlyParsedDocx = Awaited<ReturnType<typeof parseDocx>> & {
  readonly [READ_ONLY_PARSED_DOCX]: true;
};

/**
 * In-process DOCX parse retained in Part 1 exclusively for court ingestion
 * adapters (`cz-uohs`, `hu-bhgy`) so scheduled dry-run replay (`replay-tick.js`)
 * is untouched until Part 2 lands court-specific parking. Product/user callers
 * must use {@link parseScannedDocxReadOnly}.
 */
export const parseScannedDocx = async (
  file: ScannedFile,
  options?: Parameters<typeof parseDocx>[1],
): Promise<Awaited<ReturnType<typeof parseDocx>>> => {
  recordReadWork("astParses");
  return await parseDocx(file.bytes, options);
};

const unwrapHostResult = <T>(result: Result<T, unknown>): T => {
  if (Result.isError(result)) {
    throw result.error;
  }
  return result.value;
};

export const parseScannedDocxReadOnly = async (
  file: ScannedFile,
  options: Parameters<typeof parseDocx>[1] | undefined,
  priority: DocxLightPriority,
  signal?: AbortSignal,
): Promise<ReadOnlyParsedDocx> => {
  recordReadWork("astParses");
  if (isDocxParserInProcessFallback()) {
    return {
      ...(await parseDocx(file.bytes, options)),
      [READ_ONLY_PARSED_DOCX]: true as const,
    };
  }
  return {
    ...unwrapHostResult(
      await getDocxLightWorkerHost().execute({
        op: "parseDocx",
        bytes: file.bytes,
        options,
        priority,
        signal,
      }),
    ),
    [READ_ONLY_PARSED_DOCX]: true as const,
  };
};

export const scannedDocxToMarkdown = async (
  file: ScannedFile,
  options: Parameters<typeof docxToMarkdown>[1] | undefined,
  priority: DocxLightPriority,
  control?:
    | AbortSignal
    | {
        readonly signal?: AbortSignal | undefined;
        readonly deadlineAtMs?: number | undefined;
      },
): Promise<Awaited<ReturnType<typeof docxToMarkdown>>> => {
  recordReadWork("documentConversions");
  if (isDocxParserInProcessFallback()) {
    return await docxToMarkdown(file.bytes, options);
  }
  const signal = control instanceof AbortSignal ? control : control?.signal;
  const deadlineAtMs =
    control instanceof AbortSignal ? undefined : control?.deadlineAtMs;
  return unwrapHostResult(
    await getDocxLightWorkerHost().execute({
      op: "docxToMarkdown",
      bytes: file.bytes,
      options,
      priority,
      signal,
      deadlineAtMs,
    }),
  );
};

export const extractScannedDocxText = async (
  file: ScannedFile,
  priority: DocxLightPriority,
  signal?: AbortSignal,
  deadlineAtMs?: number,
): Promise<Awaited<ReturnType<typeof extractDocxText>>> => {
  recordReadWork("documentConversions");
  if (isDocxParserInProcessFallback()) {
    return await extractDocxText(file.bytes);
  }
  return unwrapHostResult(
    await getDocxLightWorkerHost().execute({
      op: "extractDocxText",
      bytes: file.bytes,
      priority,
      signal,
      deadlineAtMs,
    }),
  );
};

const readOnlyMessage = "This Word document can only be opened for reading.";
class ReadOnlyDocxError extends TaggedError("ReadOnlyDocxError")<{
  message: string;
}> {}
const readOnlyError = () => new ReadOnlyDocxError({ message: readOnlyMessage });

export const compareScannedDocx = async (
  base: ScannedFile,
  target: ScannedFile,
  options: Parameters<typeof compareDocx>[2],
): ReturnType<typeof compareDocx> => {
  if (
    !(await canEditDocxShapes(base.bytes)) ||
    !(await canEditDocxShapes(target.bytes))
  ) {
    return Result.err(
      new CompareDocxApplyError({ message: readOnlyMessage, skipped: [] }),
    );
  }
  return await compareDocx(base.bytes, target.bytes, options);
};

export const compareScannedDocxVersions = async (
  base: ScannedFile,
  revised: ScannedFile,
  options?: Parameters<typeof compareDocxVersions>[2],
) => await compareDocxVersions(base.bytes, revised.bytes, options);

/** The bilingual document, with its bytes also as a derived `ScannedFile`. */
export const createBilingualDocxFromScanned = async (
  file: ScannedFile,
  options: Parameters<typeof createBilingualDocx>[1],
) => {
  if (!(await canEditDocxShapes(file.bytes))) {
    return await Promise.reject(readOnlyError());
  }
  const result = await createBilingualDocx(file.bytes, options);
  return { ...result, file: derivedScannedFile(file, result.buffer) };
};

export const readScannedBilingualDocx = async (
  file: ScannedFile,
  priority: DocxLightPriority,
  signal?: AbortSignal,
  deadlineAtMs?: number,
): Promise<Awaited<ReturnType<typeof readBilingualDocx>>> => {
  if (isDocxParserInProcessFallback()) {
    return await readBilingualDocx(file.bytes);
  }
  return unwrapHostResult(
    await getDocxLightWorkerHost().execute({
      op: "readBilingualDocx",
      bytes: file.bytes,
      priority,
      signal,
      deadlineAtMs,
    }),
  );
};

export const extractScannedDocumentStyleSet = async (
  file: ScannedFile,
  options: Parameters<typeof extractDocumentStyleSetFromDocx>[1],
  priority: DocxLightPriority,
  control?:
    | AbortSignal
    | {
        readonly signal?: AbortSignal | undefined;
        readonly deadlineAtMs?: number | undefined;
      },
): Promise<Awaited<ReturnType<typeof extractDocumentStyleSetFromDocx>>> => {
  if (isDocxParserInProcessFallback()) {
    return await extractDocumentStyleSetFromDocx(file.bytes, options);
  }
  const signal = control instanceof AbortSignal ? control : control?.signal;
  const deadlineAtMs =
    control instanceof AbortSignal ? undefined : control?.deadlineAtMs;
  return unwrapHostResult(
    await getDocxLightWorkerHost().execute({
      op: "extractDocumentStyleSet",
      bytes: file.bytes,
      options,
      priority,
      signal,
      deadlineAtMs,
    }),
  );
};

/**
 * Bounded pre-check in the light worker before opening a DOCX in-process for
 * a live collaboration room. Cached per `${parserVersion}:${sha256}`.
 */
export const verifyScannedDocxSafeToOpen = async (
  file: ScannedFile,
  signal?: AbortSignal,
): Promise<void> => {
  if (isDocxParserInProcessFallback()) {
    return;
  }
  unwrapHostResult(
    await getDocxLightWorkerHost().verifySafeToOpen(file.bytes, signal),
  );
};

export const openScannedDocxReviewer = async (
  file: ScannedFile,
  options?: Parameters<typeof FolioDocxReviewer.fromBuffer>[1],
) => await FolioDocxReviewer.fromBuffer(file.bytes, options);

export const openScannedRoomBase = async (
  file: ScannedFile,
): ReturnType<typeof FolioDocxReviewer.openRoomBase> => {
  await verifyScannedDocxSafeToOpen(file);
  return await FolioDocxReviewer.openRoomBase(file.bytes);
};

// A decision may succeed in memory while its mark remains in a saved part.
// Count the changes in the bytes that actually enter the comparison.
const savedComparisonInput = async (
  file: ScannedFile,
  reviewer: FolioDocxReviewer,
) => {
  const output = derivedScannedFile(file, await reviewer.toBuffer());
  const saved = await openScannedDocxReviewer(output);
  return { file: output, saved, unresolved: saved.getChanges() };
};

// Remove this fallback after upgrading to a release containing folio PR #5155.
// The engine exposes this specific batch refusal only by its message.
const JOINED_INSERTION = "A facing insertion is a pending change with joins.";

const rejectIndividually = async (file: ScannedFile, failure: Error) => {
  // Start afresh because the failed batch may have changed the session.
  const fresh = await openScannedDocxReviewer(file);
  for (const change of fresh.getChanges()) {
    if (change.type !== "unsupported") {
      fresh.rejectChange(change);
    }
  }
  const {
    file: output,
    saved,
    unresolved,
  } = await savedComparisonInput(file, fresh);
  if (unresolved.length > 0) {
    // Ask the engine on a disposable copy which remaining changes are
    // intentionally kept (including locked controls). Never save that probe.
    const { resolved, skipped } = saved.rejectAll();
    if (resolved !== 0 || skipped.length !== unresolved.length) {
      return Result.err(failure);
    }
  }
  return Result.ok({ file: output, unresolved });
};

/**
 * Apply the requested decisions and list any tracked changes still present
 * in the saved document.
 */
export const resolveScannedTrackedChanges = async (
  file: ScannedFile,
  resolution: "accept" | "reject",
  onIndividualRejection?: () => void,
) => {
  if (!(await canEditDocxShapes(file.bytes))) {
    return Result.err(readOnlyError());
  }
  const reviewer = await openScannedDocxReviewer(file);
  const result = Result.try({
    try: () =>
      resolution === "accept" ? reviewer.acceptAll() : reviewer.rejectAll(),
    catch: (cause) => cause,
  });
  if (Result.isError(result)) {
    const { error } = result;
    if (
      resolution !== "reject" ||
      !Panic.is(error) ||
      error.message !== JOINED_INSERTION
    ) {
      return Result.err(error);
    }
    onIndividualRejection?.();
    // If even the single decisions fail, preserve the original refusal for
    // the comparison boundary, regardless of which retry step stopped.
    const retry = await Result.tryPromise({
      try: async () => await rejectIndividually(file, error),
      catch: () => error,
    });
    return Result.isError(retry) ? Result.err(retry.error) : retry.value;
  }
  const { file: output, unresolved } = await savedComparisonInput(
    file,
    reviewer,
  );
  return Result.ok({ file: output, unresolved });
};
