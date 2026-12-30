import { Result, TaggedError } from "better-result";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  WORKSPACE_STATUS,
  workspaceAcceptsWrites,
} from "@stll/api-contract/workspace-status";

import type { documentProcessingRuns, workspaces } from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import type { SafeId } from "@/api/lib/branded-types";
import { DOCUMENT_PROCESSING_MAX_ATTEMPTS } from "@/api/lib/document-processing-contract";
import { requiresDurableNativeExtraction } from "@/api/lib/search/process-extraction";
import type { UnreadPagesMark } from "@/api/lib/search/unread-pages";
import { withTimeout } from "@/api/lib/with-timeout";

export const SEARCH_INDEX_FAILURE_CODE = "search_index_failed";
export const SEARCHABLE_PDF_FAILURE_CODE = "searchable_pdf_failed";
export const SEARCH_INDEX_ATTEMPT_TIMEOUT_MS = 30_000;

/**
 * Whether reconciliation attempts this failed run again. An index failure
 * from before its run's structure was recorded may carry no schedule, and is
 * still due.
 */
export const isDocumentProcessingRetryScheduled = ({
  attemptCount,
  errorCode,
  nextAttemptAt,
}: Pick<
  typeof documentProcessingRuns.$inferSelect,
  "attemptCount" | "errorCode" | "nextAttemptAt"
>): boolean =>
  nextAttemptAt !== null ||
  (errorCode === SEARCH_INDEX_FAILURE_CODE &&
    attemptCount < DOCUMENT_PROCESSING_MAX_ATTEMPTS);

export type CurrentDocumentSource = {
  content: FieldContent;
  currentVersionId: SafeId<"entityVersion"> | null;
  entityReadOnly: boolean;
  fieldEntityVersionId: SafeId<"entityVersion">;
  versionDeletedAt: Date | null;
};

type OcrProjectionProvenance = {
  sourceEntityVersionId: SafeId<"entityVersion"> | null;
  sourceFieldId: SafeId<"field"> | null;
  sourceFileId: string | null;
  sourceSha256Hex: string | null;
};

type ProjectionSourceField = {
  content: FieldContent;
  entityVersionId: SafeId<"entityVersion">;
  id: SafeId<"field">;
  workspaceId: SafeId<"workspace">;
};

export class DocumentProcessingJobError extends TaggedError(
  "DocumentProcessingJobError",
)<{
  code: string;
  message: string;
  cause?: unknown;
}> {}

export const indexDocumentProjection = async ({
  indexEntity,
  timeoutMs = SEARCH_INDEX_ATTEMPT_TIMEOUT_MS,
}: {
  indexEntity: () => Promise<void>;
  timeoutMs?: number;
}) => {
  const indexed = await Result.tryPromise({
    try: async () =>
      await withTimeout(indexEntity, {
        label: "document processing initial search index",
        timeoutMs,
      }),
    catch: (cause) => cause,
  });
  if (Result.isError(indexed)) {
    return Result.err(
      new DocumentProcessingJobError({
        code: SEARCH_INDEX_FAILURE_CODE,
        message: "Document text was stored but search indexing failed",
        cause: indexed.error,
      }),
    );
  }
  return Result.ok(undefined);
};

export const isCurrentOcrSource = ({
  run,
  source,
}: {
  run: {
    entityVersionId: SafeId<"entityVersion">;
    fieldId: SafeId<"field">;
    sourceFileId: string;
    sourceSha256Hex: string;
  };
  source: CurrentDocumentSource | null;
}): boolean =>
  source !== null &&
  !source.entityReadOnly &&
  source.versionDeletedAt === null &&
  source.currentVersionId === run.entityVersionId &&
  source.fieldEntityVersionId === run.entityVersionId &&
  source.content.type === "file" &&
  source.content.id === run.sourceFileId &&
  source.content.sha256Hex === run.sourceSha256Hex &&
  source.content.mimeType === PDF_MIME_TYPE &&
  !source.content.encrypted;

export const isCurrentNativeExtractionSource = (
  run: {
    entityVersionId: SafeId<"entityVersion">;
    fieldId: SafeId<"field">;
    sourceFileId: string;
    sourceSha256Hex: string;
  },
  source: CurrentDocumentSource | null,
): source is CurrentDocumentSource & {
  content: Extract<FieldContent, { type: "file" }>;
} =>
  source !== null &&
  !source.entityReadOnly &&
  source.versionDeletedAt === null &&
  source.currentVersionId === run.entityVersionId &&
  source.fieldEntityVersionId === run.entityVersionId &&
  source.content.type === "file" &&
  source.content.id === run.sourceFileId &&
  source.content.sha256Hex === run.sourceSha256Hex &&
  requiresDurableNativeExtraction(source.content);

export const isPreservableAutomaticProjection = ({
  currentEntityVersionId,
  currentWorkspaceId,
  provenance,
  sourceField,
}: {
  currentEntityVersionId: SafeId<"entityVersion">;
  currentWorkspaceId: SafeId<"workspace">;
  provenance: OcrProjectionProvenance;
  sourceField: ProjectionSourceField | null;
}): boolean => {
  const isLegacyProjection =
    provenance.sourceEntityVersionId === null &&
    provenance.sourceFieldId === null &&
    provenance.sourceFileId === null &&
    provenance.sourceSha256Hex === null;
  return (
    isLegacyProjection ||
    (provenance.sourceEntityVersionId === currentEntityVersionId &&
      provenance.sourceFieldId !== null &&
      provenance.sourceFileId !== null &&
      provenance.sourceSha256Hex !== null &&
      sourceField !== null &&
      sourceField.id === provenance.sourceFieldId &&
      sourceField.entityVersionId === currentEntityVersionId &&
      sourceField.workspaceId === currentWorkspaceId &&
      sourceField.content.type === "file" &&
      sourceField.content.id === provenance.sourceFileId &&
      sourceField.content.sha256Hex === provenance.sourceSha256Hex)
  );
};

/**
 * A text of the run's own file that lacks pages. Those are what recognition was
 * asked to fill. A text without a mark lacks them when native extraction found
 * none at all.
 */
export const isIncompleteTextOfRun = (
  run: {
    fieldId: SafeId<"field">;
    sourceFileId: string;
    sourceSha256Hex: string;
  },
  projection: OcrProjectionProvenance & {
    charCount: number;
    ocrRunId: SafeId<"documentProcessingRun"> | null;
    unreadPages: UnreadPagesMark | null;
  },
): boolean =>
  (projection.unreadPages === null
    ? projection.charCount === 0 && projection.ocrRunId === null
    : projection.unreadPages.pages.length > 0) &&
  projection.sourceFieldId === run.fieldId &&
  projection.sourceFileId === run.sourceFileId &&
  projection.sourceSha256Hex === run.sourceSha256Hex;

export const shouldPreserveCurrentProjection = (
  requestSource: (typeof documentProcessingRuns.$inferSelect)["requestSource"],
): boolean => requestSource !== "manual";

export const classifyOcrProjectionSource = ({
  run,
  source,
  workspaceStatus,
}: {
  run: {
    entityVersionId: SafeId<"entityVersion">;
    fieldId: SafeId<"field">;
    sourceFileId: string;
    sourceSha256Hex: string;
  };
  source: CurrentDocumentSource | null;
  workspaceStatus: (typeof workspaces.$inferSelect)["status"] | undefined;
}): "current" | "source_superseded" | "workspace_unavailable" => {
  if (!workspaceAcceptsWrites(workspaceStatus)) {
    return "workspace_unavailable";
  }
  return isCurrentOcrSource({ run, source }) ? "current" : "source_superseded";
};

export const classifyOcrWorkspaceDispatch = ({
  requestSource,
  workspaceStatus,
}: {
  requestSource: (typeof documentProcessingRuns.$inferSelect)["requestSource"];
  workspaceStatus: (typeof workspaces.$inferSelect)["status"] | undefined;
}): "available" | "deferred" | "workspace_unavailable" => {
  if (workspaceAcceptsWrites(workspaceStatus)) {
    return "available";
  }
  if (
    workspaceStatus === WORKSPACE_STATUS.deleting &&
    requestSource === "manual"
  ) {
    return "deferred";
  }
  return "workspace_unavailable";
};

export const requiresOcrPolicy = (
  requestSource: (typeof documentProcessingRuns.$inferSelect)["requestSource"],
): boolean => requestSource !== "manual";

export const ownsPromotedManualOcrClaim = ({
  claimToken,
  run,
}: {
  claimToken: string;
  run:
    | Pick<
        typeof documentProcessingRuns.$inferSelect,
        "claimedBy" | "requestSource" | "status"
      >
    | undefined;
}): boolean =>
  run?.claimedBy === claimToken &&
  run.requestSource === "manual" &&
  run.status === "running";
