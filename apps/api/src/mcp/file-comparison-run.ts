import { Result } from "better-result";
import { eq } from "drizzle-orm";
/**
 * The `uploads` source of `compare_documents`: redline two DOCX files stella
 * does not store. The bytes arrive through `prepare_file_comparison`'s signed
 * PUTs, are verified and scanned exactly as a document upload is, compared by
 * the same buffer-level comparison the stored-version path runs, and returned
 * as one temporary link. Nothing here becomes a document, a version, or matter
 * content, and every object and row is deleted or expires.
 */

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { CompareResult } from "@stll/folio-core";
import { sha256Base64ToHex } from "@stll/sha256";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import { resultTx } from "@/api/db/safe-db";
import type { SafeDbError } from "@/api/db/safe-db";
import { fileComparisonUploads } from "@/api/db/schema";
import {
  compareDocxBuffers,
  DOCUMENT_COMPARE_READ_TIMEOUT_MS,
  redlineFileName,
} from "@/api/handlers/documents/compare";
import type {
  CompareFailure,
  CompareGranularity,
  CompareMode,
  TrackedChangeDisposition,
} from "@/api/handlers/documents/compare";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { ownerSyntheticSessionAuthorityReader } from "@/api/lib/auth";
import type { SafeId } from "@/api/lib/branded-types";
import {
  claimFileComparisonInputTransitions,
  releaseFileComparisonInputTransitions,
  settleFileComparisonInputTransitions,
} from "@/api/lib/db/file-object-transitions";
import { resolveDocxEditAuthorName } from "@/api/lib/entity-versions/resolve-docx-edit-author-name";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { DeliveryRights } from "@/api/lib/file-delivery/grant";
import {
  FileScanRejectedError,
  scanUpload,
} from "@/api/lib/file-scan/scan-upload";
import { observeScanFailures } from "@/api/lib/file-scan/scan-upload-handler";
import type { ScannedFile } from "@/api/lib/file-scan/scanned-file";
import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import {
  detectFileEncryption,
  ENCRYPTED_CONTENT_MESSAGE,
} from "@/api/lib/files/detect-file-encryption";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { readS3ArrayBuffer } from "@/api/lib/s3";
import { headObject, S3ObjectMissingError } from "@/api/lib/s3-presign";
import {
  DEFAULT_DELIVER_TEMPORARY_REDLINE_DEPENDENCIES,
  stageTemporaryRedline,
  TEMPORARY_REDLINE_FAILURE_MESSAGE,
} from "@/api/lib/uploads/file-comparison/deliver-redline";
import type {
  DeliverTemporaryRedlineDependencies,
  TemporaryRedlineDelivery,
} from "@/api/lib/uploads/file-comparison/deliver-redline";
import {
  FILE_COMPARISON_CLAIM_TTL_MS,
  fileComparisonObjectKey,
} from "@/api/lib/uploads/file-comparison/uploads";
import { withTimeout } from "@/api/lib/with-timeout";
import { refusalIssues } from "@/api/mcp/error-codes";
import type { InternalToolErrorResult } from "@/api/mcp/tool-types";
import { notFoundResult, structuredErrorResult } from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

const PREPARE_HINT =
  "Call prepare_file_comparison, PUT both files to the urls it returns, then " +
  "pass its next.source back to compare_documents.";

const DISCARD_ROW_FAILURE_SINK = failureSink({
  event: "file_comparison.discard_row_failed",
  expected: [],
});
const DELIVERY_FAILURE_SINK = failureSink({
  event: "file_comparison.deliver_failed",
  expected: [],
});
const AUDIT_FAILURE_SINK = failureSink({
  event: "file_comparison.audit_failed",
  expected: [],
});
const RELEASE_CLAIM_FAILURE_SINK = failureSink({
  event: "file_comparison.release_claim_failed",
  expected: [],
});

type DeleteObject = (
  key: string,
  signal: AbortSignal,
) => Promise<
  Awaited<ReturnType<typeof deleteOrganizationFileWithSignal>> | undefined
>;

export type FileComparisonRunDependencies = {
  compareDocxBuffers: typeof compareDocxBuffers;
  deleteObject: DeleteObject;
  headObject: typeof headObject;
  readObject: typeof readS3ArrayBuffer;
  resolveDocxEditAuthorName: typeof resolveDocxEditAuthorName;
  scanUpload: typeof scanUpload;
} & DeliverTemporaryRedlineDependencies;

const DEFAULT_FILE_COMPARISON_RUN_DEPENDENCIES: FileComparisonRunDependencies =
  {
    ...DEFAULT_DELIVER_TEMPORARY_REDLINE_DEPENDENCIES,
    compareDocxBuffers,
    deleteObject: deleteOrganizationFileWithSignal,
    headObject,
    readObject: readS3ArrayBuffer,
    resolveDocxEditAuthorName,
    scanUpload,
  };

export type FileComparisonRunOptions = {
  baseTrackedChanges: TrackedChangeDisposition;
  baseUploadId: SafeId<"fileComparisonUpload">;
  context: AuthorizedMcpRequestContext;
  granularity: CompareGranularity;
  mode: CompareMode;
  includeText?: boolean | undefined;
  textCursor?: number | undefined;
  outputMode?: "preview" | "download" | undefined;
  rights: DeliveryRights;
  signal: AbortSignal;
  targetTrackedChanges: TrackedChangeDisposition;
  targetUploadId: SafeId<"fileComparisonUpload">;
};

type InputRow = {
  declaredName: string;
  declaredSha256: string | null;
  declaredSize: number;
  id: SafeId<"fileComparisonUpload">;
};

type LoadedInput = {
  file: ScannedFile;
  /** Null is the scanner's "nothing to warn about". */
  warnings: string[] | null;
};

export type FileComparisonRunResult =
  | {
      status: "upload_downloadable";
      baseUploadId: string;
      comparison: CompareResult;
      download: TemporaryRedlineDelivery;
      scanWarnings: string[];
      targetUploadId: string;
    }
  | {
      status: "upload_previewed";
      baseUploadId: string;
      comparison: CompareResult;
      scanWarnings: string[];
      targetUploadId: string;
    }
  | {
      status: "upload_failed";
      baseUploadId: string;
      error: CompareFailure;
      targetUploadId: string;
    };

export type FileComparisonRunOutcome =
  | { status: "ok"; result: FileComparisonRunResult }
  | { status: "error"; response: InternalToolErrorResult };

type ClaimSettlement = Result<true, HandlerError | SafeDbError>;

/**
 * Settle claimed inputs, all or none, while this claim still owns them. The
 * guarded write is the publication fence: a worker that slept past its lease
 * settles nothing once a retry reclaimed the pair, and a settled pair can no
 * longer be reclaimed.
 */
const settleInputs = async ({
  claimId,
  context,
  status,
  uploadIds,
}: {
  claimId: string;
  context: AuthorizedMcpRequestContext;
  status: "consumed" | "failed";
  uploadIds: readonly SafeId<"fileComparisonUpload">[];
}): Promise<ClaimSettlement> =>
  await resultTx(context.safeDb, async (tx) => {
    const settled = await settleFileComparisonInputTransitions(tx, {
      claimId,
      now: new Date(),
      organizationId: context.organizationId,
      status,
      uploadIds,
      userId: context.userId,
    });
    return settled.length === uploadIds.length
      ? Result.ok(true as const)
      : Result.err(
          new HandlerError({
            status: 409,
            code: "file_comparison_input_released",
            message: "Comparison input claim is no longer held",
          }),
        );
  });

/** The pair moved to another claim, or its settlement could not commit. */
const claimLostOutcome = (
  error: HandlerError | SafeDbError,
): FileComparisonRunOutcome => ({
  status: "error",
  response: structuredErrorResult({
    code: HandlerError.is(error) ? "conflict" : "internal_error",
    message: "The comparison input claim is no longer held",
    hint: "Retry the comparison.",
    retryable: true,
  }),
});

/**
 * Drop one staged object and its row. The object goes first: a row removed
 * before its object leaves bytes nothing can name, while an object removed
 * before its row leaves a row the expiry sweep clears on its next tick, which
 * is why a settled input is expired at once rather than left on its deadline.
 */
const discardInput = async ({
  context,
  deleteObject,
  signal,
  uploadId,
}: {
  context: AuthorizedMcpRequestContext;
  deleteObject: FileComparisonRunDependencies["deleteObject"];
  signal: AbortSignal;
  uploadId: SafeId<"fileComparisonUpload">;
}): Promise<void> => {
  const key = fileComparisonObjectKey({
    organizationId: context.organizationId,
    uploadId,
  });
  const deleted = await Result.tryPromise(
    async () => await deleteObject(key, signal),
  );
  if (
    Result.isError(deleted) ||
    (deleted.value && Result.isError(deleted.value))
  ) {
    // The row stays behind on purpose, so the sweep retries the key.
    return;
  }
  const removed = await Result.tryPromise(
    async () =>
      await context.scopedDb(async (tx) => {
        await tx
          .delete(fileComparisonUploads)
          .where(eq(fileComparisonUploads.id, uploadId));
      }),
  );
  if (Result.isError(removed)) {
    // The object is gone and the row is expiring, so the sweep removes it.
    observeFailure(removed.error, {
      sink: DISCARD_ROW_FAILURE_SINK,
      ctx: { stage: "discard-row" },
    });
  }
};

/** Fail one claimed input and drop its bytes. */
const failInput = async ({
  claimId,
  context,
  deleteObject,
  signal,
  uploadId,
}: {
  claimId: string;
  context: AuthorizedMcpRequestContext;
  deleteObject: FileComparisonRunDependencies["deleteObject"];
  signal: AbortSignal;
  uploadId: SafeId<"fileComparisonUpload">;
}): Promise<void> => {
  const settled = await settleInputs({
    claimId,
    context,
    status: "failed",
    uploadIds: [uploadId],
  });
  if (Result.isError(settled)) {
    return;
  }
  await discardInput({ context, deleteObject, signal, uploadId });
};

type LoadOutcome =
  | { status: "ok"; loaded: LoadedInput }
  | { status: "error"; response: InternalToolErrorResult };

/**
 * What the object store actually holds, against what the row declared, then
 * the security scan. Both are the checks `uploads/update.ts` runs when it
 * finalizes a document upload: a comparison reads client bytes on the same
 * terms a stored version does.
 */
const loadInput = async ({
  claimId,
  context,
  dependencies,
  path,
  row,
  signal,
}: {
  claimId: string;
  context: AuthorizedMcpRequestContext;
  dependencies: FileComparisonRunDependencies;
  path: string;
  row: InputRow;
  signal: AbortSignal;
}): Promise<LoadOutcome> => {
  const key = fileComparisonObjectKey({
    organizationId: context.organizationId,
    uploadId: row.id,
  });
  const refuse = async (
    message: string,
    hint: string,
  ): Promise<LoadOutcome> => {
    await failInput({
      claimId,
      context,
      deleteObject: dependencies.deleteObject,
      signal,
      uploadId: row.id,
    });
    return {
      status: "error",
      response: structuredErrorResult({
        code: "validation_error",
        message,
        hint,
        issues: [
          { path, message, reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted },
        ],
      }),
    };
  };

  const head = await dependencies.headObject(key);
  if (Result.isError(head)) {
    return {
      status: "error",
      response: S3ObjectMissingError.is(head.error)
        ? notFoundResult(
            "One of the files to compare was never uploaded",
            `PUT the bytes to the url prepare_file_comparison returned before comparing. ${PREPARE_HINT}`,
          )
        : structuredErrorResult({
            code: "internal_error",
            message: "One of the files to compare could not be read",
            hint: "Retry the comparison; if it repeats, stage the files again.",
            retryable: true,
          }),
    };
  }
  if (head.value.contentLength !== row.declaredSize) {
    return await refuse(
      `The uploaded file is ${head.value.contentLength} bytes, not the ${row.declaredSize} that were declared`,
      "Reserve the comparison again with this file's real size and checksum, then upload it.",
    );
  }
  const storedSha256 = head.value.checksumSHA256;
  if (
    storedSha256 !== null &&
    sha256Base64ToHex(storedSha256) !== row.declaredSha256
  ) {
    return await refuse(
      "The uploaded file's SHA-256 does not match the one that was declared",
      "Reserve the comparison again with this file's real size and checksum, then upload it.",
    );
  }

  const read = await Result.tryPromise(
    async () =>
      await withTimeout(
        async (operationSignal) =>
          await dependencies.readObject(key, operationSignal),
        {
          label: "file-comparison.read",
          signal,
          timeoutMs: DOCUMENT_COMPARE_READ_TIMEOUT_MS,
        },
      ),
  );
  if (Result.isError(read)) {
    return {
      status: "error",
      response: structuredErrorResult({
        code: "internal_error",
        message: "One of the files to compare could not be read",
        hint: "Retry the comparison; if it repeats, stage the files again.",
        retryable: true,
      }),
    };
  }
  const buffer = read.value;

  // S3 records a checksum only for an upload that sent one. The presign forces
  // that header, so this covers a store that does not return it rather than a
  // client that skipped it.
  if (storedSha256 === null) {
    const uploadedSha256 = hashSha256Hex(new Uint8Array(buffer));
    if (uploadedSha256 !== row.declaredSha256) {
      return await refuse(
        "The uploaded file's SHA-256 does not match the one that was declared",
        "Reserve the comparison again with this file's real size and checksum, then upload it.",
      );
    }
  }

  const scanned = await dependencies.scanUpload({
    bytes: buffer,
    declaredMimeType: DOCX_MIME_TYPE,
    fileName: row.declaredName,
  });
  if (Result.isError(scanned)) {
    const scanError = scanned.error;
    observeScanFailures(scanError);
    // A scanner failure says nothing about the bytes: keep the staged input
    // so the retry the hint suggests can still find it.
    if (!FileScanRejectedError.is(scanError)) {
      return {
        status: "error",
        response: structuredErrorResult({
          code: "internal_error",
          message: "One of the files to compare could not be scanned",
          hint: "Retry the comparison; if it repeats, stage the files again.",
          retryable: true,
        }),
      };
    }
    const { rejection } = scanError;
    await failInput({
      claimId,
      context,
      deleteObject: dependencies.deleteObject,
      signal,
      uploadId: row.id,
    });
    return {
      status: "error",
      response: structuredErrorResult({
        code: "validation_error",
        message: rejection.message,
        hint: rejection.hint,
        issues: refusalIssues(
          rejection.issues.map(({ code, message }) => ({
            path,
            message: `${code}: ${message}`,
            reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
          })),
        ),
      }),
    };
  }

  const detection = await detectFileEncryption({
    mimeType: DOCX_MIME_TYPE,
    scanned: scanned.value,
  });
  if (detection.encryption.encrypted) {
    return await refuse(
      ENCRYPTED_CONTENT_MESSAGE,
      "Remove the password from the document, then stage it again.",
    );
  }

  return {
    status: "ok",
    loaded: { file: scanned.value, warnings: scanned.value.scanWarnings },
  };
};

/** Stage the file before settling the inputs. Publish its link only after the claim commits. */
const deliver = async ({
  compared,
  context,
  dependencies,
  includeText,
  textCursor,
  rights,
  signal,
  targetName,
}: {
  compared: CompareResult;
  context: AuthorizedMcpRequestContext;
  dependencies: FileComparisonRunDependencies;
  includeText: boolean | undefined;
  textCursor: number | undefined;
  rights: DeliveryRights;
  signal: AbortSignal;
  targetName: string;
}) => {
  const fileName = redlineFileName(targetName);
  const delivered = await stageTemporaryRedline(
    {
      bytes: new Uint8Array(compared.buffer),
      fileName,
      organizationId: context.organizationId,
      readSessionAuthority: ownerSyntheticSessionAuthorityReader,
      rights,
      scopedDb: context.scopedDb,
      signal,
      source: { kind: "background", reason: "MCP credential request" },
      userId: context.userId,
      includeText,
      textCursor,
    },
    dependencies,
  );
  if (Result.isError(delivered)) {
    observeFailure(delivered.error.cause, {
      sink: DELIVERY_FAILURE_SINK,
      ctx: { stage: "deliver", step: delivered.error.step },
    });
    return {
      status: "error" as const,
      response: structuredErrorResult({
        code: "internal_error",
        message: TEMPORARY_REDLINE_FAILURE_MESSAGE[delivered.error.step],
        hint: "Retry the comparison.",
        retryable: true,
      }),
    };
  }

  return {
    status: "ok" as const,
    staged: delivered.value,
  };
};

const recordComparisonAudit = async ({
  base,
  changeCount,
  context,
  target,
}: {
  base: InputRow;
  changeCount: number | null;
  context: AuthorizedMcpRequestContext;
  target: InputRow;
}): Promise<void> => {
  const recorded = await Result.tryPromise(
    async () =>
      await context.scopedDb(async (tx) => {
        // Sizes and a count: the file names are the caller's, and the bytes
        // were never this organization's stored content.
        await context.recordAuditEvent(tx, {
          action: AUDIT_ACTION.EXECUTE,
          resourceType: AUDIT_RESOURCE_TYPE.FILE_COMPARISON,
          resourceId: base.id,
          metadata: {
            baseSizeBytes: base.declaredSize,
            baseUploadId: base.id,
            changeCount,
            targetSizeBytes: target.declaredSize,
            targetUploadId: target.id,
          },
          workspaceId: null,
        });
      }),
  );
  if (Result.isError(recorded)) {
    observeFailure(recorded.error, {
      sink: AUDIT_FAILURE_SINK,
      ctx: { stage: "audit" },
    });
  }
};

const claimInputRows = async ({
  baseUploadId,
  claimId,
  context,
  renew,
  targetUploadId,
}: {
  baseUploadId: SafeId<"fileComparisonUpload">;
  claimId: string;
  context: AuthorizedMcpRequestContext;
  renew: boolean;
  targetUploadId: SafeId<"fileComparisonUpload">;
}) => {
  const now = new Date();
  return await resultTx(context.safeDb, async (tx) => {
    // RLS pins the same organization and user. Repeating them in the
    // transition keeps a policy change from widening this claim.
    const rows = await claimFileComparisonInputTransitions(tx, {
      baseUploadId,
      claimId,
      now,
      organizationId: context.organizationId,
      renew,
      targetUploadId,
      ttlMs: FILE_COMPARISON_CLAIM_TTL_MS,
      userId: context.userId,
    });
    if (rows.length !== 2) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Comparison input pair is unavailable",
        }),
      );
    }
    return Result.ok(rows);
  });
};

const releaseInputClaim = async ({
  baseUploadId,
  claimId,
  context,
  targetUploadId,
}: {
  baseUploadId: SafeId<"fileComparisonUpload">;
  claimId: string;
  context: AuthorizedMcpRequestContext;
  targetUploadId: SafeId<"fileComparisonUpload">;
}): Promise<void> => {
  const released = await context.safeDb(
    async (tx) =>
      await releaseFileComparisonInputTransitions(tx, {
        baseUploadId,
        claimId,
        organizationId: context.organizationId,
        targetUploadId,
        userId: context.userId,
      }),
  );
  if (Result.isError(released)) {
    observeFailure(released.error, {
      sink: RELEASE_CLAIM_FAILURE_SINK,
      ctx: { stage: "release-claim" },
    });
  }
};

type CompareClaimedInputsOptions = {
  author: string;
  base: InputRow;
  claimId: string;
  dependencies: FileComparisonRunDependencies;
  loadedBase: LoadedInput;
  loadedTarget: LoadedInput;
  options: FileComparisonRunOptions;
  target: InputRow;
};

const compareClaimedInputs = async ({
  author,
  base,
  claimId,
  dependencies,
  loadedBase,
  loadedTarget,
  options: {
    baseTrackedChanges,
    baseUploadId,
    context,
    granularity,
    mode,
    includeText,
    textCursor,
    outputMode,
    rights,
    signal,
    targetTrackedChanges,
    targetUploadId,
  },
  target,
}: CompareClaimedInputsOptions): Promise<FileComparisonRunOutcome> => {
  const compared = await dependencies.compareDocxBuffers({
    author,
    base: { file: loadedBase.file, trackedChanges: baseTrackedChanges },
    granularity,
    mode,
    signal,
    target: { file: loadedTarget.file, trackedChanges: targetTrackedChanges },
    // The files are not versions, so there is no stored timestamp to stamp the
    // revisions with; the comparison itself is when they were written.
    timestamp: Temporal.Now.instant().toString(),
  });

  const removeUpload = async (uploadId: SafeId<"fileComparisonUpload">) => {
    await discardInput({
      context,
      deleteObject: dependencies.deleteObject,
      signal,
      uploadId,
    });
  };
  // Publication point: only the claim that still owns the pair settles it.
  const consumeInputs = async (): Promise<ClaimSettlement> => {
    const settled = await settleInputs({
      claimId,
      context,
      status: "consumed",
      uploadIds: [base.id, target.id],
    });
    if (Result.isOk(settled)) {
      await Promise.all([removeUpload(base.id), removeUpload(target.id)]);
    }
    return settled;
  };

  if (Result.isError(compared)) {
    const consumed = await consumeInputs();
    if (Result.isError(consumed)) {
      return claimLostOutcome(consumed.error);
    }
    await recordComparisonAudit({ base, changeCount: null, context, target });
    return {
      status: "ok",
      result: {
        status: "upload_failed",
        baseUploadId,
        error: compared.error,
        targetUploadId,
      },
    };
  }

  // A fresh lease covers staging the redline. It is not the fence: the
  // settlement below is, so a pause after this renewal publishes nothing once
  // a retry reclaimed the pair.
  const renewed = await claimInputRows({
    baseUploadId,
    claimId,
    context,
    renew: true,
    targetUploadId,
  });
  if (Result.isError(renewed)) {
    await releaseInputClaim({
      baseUploadId,
      claimId,
      context,
      targetUploadId,
    });
    return {
      status: "error",
      response: structuredErrorResult({
        code: HandlerError.is(renewed.error) ? "conflict" : "internal_error",
        message: "The comparison input claim could not be renewed",
        hint: "Retry the comparison.",
        retryable: true,
      }),
    };
  }

  const delivered =
    outputMode === "preview"
      ? null
      : await deliver({
          compared: compared.value,
          context,
          dependencies,
          includeText,
          textCursor,
          rights,
          signal,
          targetName: target.declaredName,
        });
  const changeCount = compared.value.changes.length;
  const audit = async () => {
    await recordComparisonAudit({ base, changeCount, context, target });
  };
  if (delivered?.status === "error") {
    await audit();
    await releaseInputClaim({
      baseUploadId,
      claimId,
      context,
      targetUploadId,
    });
    return delivered;
  }
  const consumed = await consumeInputs();
  if (Result.isError(consumed)) {
    // The claim that settled the pair answers for it; withdraw this copy.
    if (delivered !== null) {
      await removeUpload(delivered.staged.uploadId);
    }
    return claimLostOutcome(consumed.error);
  }
  await audit();

  const scanWarnings = [loadedBase.warnings, loadedTarget.warnings]
    .filter((warnings): warnings is string[] => warnings !== null)
    .flat();
  return {
    status: "ok",
    result:
      delivered === null
        ? {
            status: "upload_previewed",
            baseUploadId,
            comparison: compared.value,
            scanWarnings,
            targetUploadId,
          }
        : {
            status: "upload_downloadable",
            baseUploadId,
            comparison: compared.value,
            download: delivered.staged.delivery,
            scanWarnings,
            targetUploadId,
          },
  };
};

export const runFileComparison = async (
  {
    baseTrackedChanges,
    baseUploadId,
    context,
    granularity,
    mode,
    includeText,
    textCursor,
    outputMode,
    rights,
    signal,
    targetTrackedChanges,
    targetUploadId,
  }: FileComparisonRunOptions,
  dependencies: FileComparisonRunDependencies = DEFAULT_FILE_COMPARISON_RUN_DEPENDENCIES,
): Promise<FileComparisonRunOutcome> => {
  if (baseUploadId === targetUploadId) {
    return {
      status: "error",
      response: structuredErrorResult({
        code: "validation_error",
        message: "The two files to compare must be different uploads",
        hint: PREPARE_HINT,
        issues: [
          {
            path: "source.target_upload_id",
            message: "Must differ from source.base_upload_id",
            reason: AGENT_INPUT_REFUSAL_REASON.conflict,
          },
        ],
      }),
    };
  }

  const authorResult = await dependencies.resolveDocxEditAuthorName({
    safeDb: context.safeDb,
    userId: context.userId,
  });
  if (Result.isError(authorResult)) {
    return {
      status: "error",
      response: structuredErrorResult({
        code: "internal_error",
        message: "Failed to load user profile for document comparison",
        hint: "Retry the comparison.",
        retryable: true,
      }),
    };
  }
  const author = authorResult.value;
  if (author === null) {
    return {
      status: "error",
      response: structuredErrorResult({
        code: "validation_error",
        message: "Add a profile name before creating a document comparison",
        hint: "Set your display name in stella, then retry the comparison.",
        issues: [
          {
            path: "",
            message: "Add a profile name before creating a document comparison",
            reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
          },
        ],
      }),
    };
  }

  const claimId = Bun.randomUUIDv7();
  const rows = await claimInputRows({
    baseUploadId,
    claimId,
    context,
    renew: false,
    targetUploadId,
  });
  if (Result.isError(rows)) {
    return {
      status: "error",
      response: HandlerError.is(rows.error)
        ? notFoundResult(
            "One of these comparison uploads is unknown, already used, or expired",
            PREPARE_HINT,
          )
        : structuredErrorResult({
            code: "internal_error",
            message: "The staged comparison could not be claimed",
            hint: "Retry the comparison.",
            retryable: true,
          }),
    };
  }

  const byId = new Map(rows.value.map((row) => [String(row.id), row]));
  const base =
    byId.get(baseUploadId) ??
    // The two-row transaction proves this map lookup; keep a refusal instead
    // of letting a future projection edit turn the proof into a crash.
    null;
  const target = byId.get(targetUploadId) ?? null;
  if (base === null || target === null) {
    await releaseInputClaim({
      baseUploadId,
      claimId,
      context,
      targetUploadId,
    });
    return {
      status: "error",
      response: structuredErrorResult({
        code: "internal_error",
        message: "The claimed comparison inputs could not be read",
        hint: "Retry the comparison.",
        retryable: true,
      }),
    };
  }

  const [loadedBase, loadedTarget] = await Promise.all([
    loadInput({
      claimId,
      context,
      dependencies,
      path: "source.base_upload_id",
      row: base,
      signal,
    }),
    loadInput({
      claimId,
      context,
      dependencies,
      path: "source.target_upload_id",
      row: target,
      signal,
    }),
  ]);
  if (loadedBase.status === "error") {
    await releaseInputClaim({
      baseUploadId,
      claimId,
      context,
      targetUploadId,
    });
    return loadedBase;
  }
  if (loadedTarget.status === "error") {
    await releaseInputClaim({
      baseUploadId,
      claimId,
      context,
      targetUploadId,
    });
    return loadedTarget;
  }

  return await compareClaimedInputs({
    author,
    base,
    claimId,
    dependencies,
    loadedBase: loadedBase.loaded,
    loadedTarget: loadedTarget.loaded,
    options: {
      baseTrackedChanges,
      baseUploadId,
      context,
      granularity,
      mode,
      includeText,
      textCursor,
      outputMode,
      rights,
      signal,
      targetTrackedChanges,
      targetUploadId,
    },
    target,
  });
};
