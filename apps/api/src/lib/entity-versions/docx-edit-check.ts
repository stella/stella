import { Result } from "better-result";

import { canEditDocxShapes } from "@stll/docx-authoring/grouped-shapes";
import { DOCX_MAX_INPUT_BYTES } from "@stll/docx-core/zip";

import type { FieldContent } from "@/api/db/schema-validators";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createFileKey } from "@/api/lib/file-key";
import { DocumentParserLimitError } from "@/api/lib/file-scan/docx-parser-errors";
import {
  type DocxLightPriority,
  getDocxLightWorkerHost,
} from "@/api/lib/file-scan/docx-parser-host";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { isDocxParserInProcessFallback } from "@/api/lib/runtime-worker-path";
import {
  isNoSuchS3KeyError,
  OBJECT_READ_TIMEOUT_MS,
  S3ObjectBudgetError,
} from "@/api/lib/s3";
import { brandPersistedUserFileId } from "@/api/lib/safe-id-boundaries";

export const READ_ONLY_DOCX_MESSAGE =
  "This Word document can only be opened for reading.";

const CHECK_RETRY_AFTER_MS = 2000;

type StoredDocxOptions = {
  fileContent: Pick<Extract<FieldContent, { type: "file" }>, "id" | "mimeType">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  priority: DocxLightPriority;
};

/**
 * What stella's own editors may do with a stored Word document: `unavailable`
 * is a file that is gone or larger than can be read here, which no later try
 * changes.
 */
export type StoredDocxUse = "editable" | "read-only" | "unavailable";

const needsMoreMemoryThanWorker = (error: unknown) =>
  DocumentParserLimitError.is(error) && error.reason === "memory";

const isUnavailable = (cause: unknown) =>
  isNoSuchS3KeyError(cause) ||
  S3ObjectBudgetError.is(cause) ||
  needsMoreMemoryThanWorker(cause);

/** Whether stella's own editors may write this document. */
export const checkScannedDocx = async (
  file: ScannedFile,
  priority: DocxLightPriority,
): Promise<Result<boolean, unknown>> => {
  if (isDocxParserInProcessFallback()) {
    return Result.ok(await canEditDocxShapes(file.bytes));
  }
  const check = async () =>
    await getDocxLightWorkerHost().execute({
      op: "editCheck",
      bytes: file.bytes,
      priority,
    });
  const first = await check();
  // That worker may still have held earlier documents; the next is a new one.
  const checked =
    Result.isError(first) && needsMoreMemoryThanWorker(first.error)
      ? await check()
      : first;
  return checked.map(({ editable }) => editable);
};

/**
 * How stella's own editors may open this stored Word document. A damaged file
 * may only be read. A check that could not run now is an error: the caller
 * neither opens the document for editing nor calls it read-only.
 */
export const readStoredDocxUse = async ({
  fileContent: { id, mimeType },
  organizationId,
  workspaceId,
  priority,
}: StoredDocxOptions): Promise<Result<StoredDocxUse, HandlerError<503>>> => {
  const file = await Result.tryPromise({
    try: async () =>
      await readStoredFile({
        key: createFileKey({
          organizationId,
          workspaceId,
          fileId: brandPersistedUserFileId(id),
          mimeType,
        }),
        mimeType,
        maxBytes: DOCX_MAX_INPUT_BYTES,
        signal: AbortSignal.timeout(OBJECT_READ_TIMEOUT_MS),
      }),
    catch: (cause) => cause,
  });
  const checked = await file.andThenAsync(
    async (scanned) => await checkScannedDocx(scanned, priority),
  );
  if (!checked.isErr()) {
    return Result.ok(checked.value ? "editable" : "read-only");
  }
  return isUnavailable(checked.error)
    ? Result.ok("unavailable")
    : Result.err(
        new HandlerError({
          status: 503,
          code: "service_busy",
          retryable: true,
          retryAfterMs: CHECK_RETRY_AFTER_MS,
          message: "The document could not be checked. Try again.",
          cause: checked.error,
        }),
      );
};
