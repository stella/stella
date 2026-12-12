import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { acceptsDocumentOcrRequests } from "@stll/api-contract/document-ocr-availability";
import type {
  AcceptingDocumentOcrAvailability,
  DocumentOcrAvailability,
} from "@stll/api-contract/document-ocr-availability";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
import { classifyFailure } from "@stll/errors";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { entities, entityVersions, fields } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type {
  SafeHandlerGenerator,
  WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { getDocumentOcrAvailability } from "@/api/lib/document-processing-readiness";
import type {
  ManualOcrSource,
  PersistedDocumentProcessingRun,
} from "@/api/lib/document-processing-request";
import { persistRequestedManualOcrRun } from "@/api/lib/entity-versions/manual-ocr-request-run";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { resolveExtractionMimeType } from "@/api/lib/search/extract-content";

const createOcrParams = workspaceParams({
  entityId: resourceIdSchema("entity"),
});

const createOcrBody = v.object({ fieldId: resourceIdSchema("field") });

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Queue an unencrypted PDF field for the next searchable-text " +
    "recognition batch. Returns the durable run and the OCR availability " +
    "it was accepted under (`live` or `batched`), and reports when that " +
    "source was already processed. Refused when the deployment would not " +
    "process it.",
  permissions: { entity: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "document_processing",
    consumesServices: true,
  },
  access: "write",
  body: createOcrBody,
  params: createOcrParams,
} satisfies WorkspaceHandlerConfig;

type FindManualOcrSourceResult = Result<
  ManualOcrSource,
  HandlerError<400 | 404 | 409> | SafeDbError
>;

type ManualOcrResponse =
  | {
      outcome: "already_processed";
      runId: SafeId<"documentProcessingRun">;
    }
  | {
      outcome: "queued";
      runId: SafeId<"documentProcessingRun">;
      availability: AcceptingDocumentOcrAvailability;
    };

type RequestManualOcrProps = {
  entityId: SafeId<"entity">;
  fieldId: SafeId<"field">;
  organizationId: SafeId<"organization">;
  persistRun: typeof persistRequestedManualOcrRun;
  readAvailability: () => Promise<DocumentOcrAvailability>;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

const manualOcrResponse = (
  { id, status }: PersistedDocumentProcessingRun,
  availability: AcceptingDocumentOcrAvailability,
): ManualOcrResponse =>
  status === "succeeded"
    ? { outcome: "already_processed", runId: id }
    : { outcome: "queued", runId: id, availability };

const findManualOcrSource = async ({
  entityId,
  fieldId,
  safeDb,
  workspaceId,
}: Pick<
  RequestManualOcrProps,
  "entityId" | "fieldId" | "safeDb" | "workspaceId"
>): Promise<FindManualOcrSourceResult> => {
  const rows = await safeDb((tx) =>
    tx
      .select({
        content: fields.content,
        entityId: entities.id,
        entityVersionId: entityVersions.id,
        fieldId: fields.id,
        readOnly: entities.readOnly,
        versionDeletedAt: entityVersions.deletedAt,
      })
      .from(entities)
      .innerJoin(
        entityVersions,
        and(
          eq(entityVersions.id, entities.currentVersionId),
          eq(entityVersions.entityId, entities.id),
          eq(entityVersions.workspaceId, workspaceId),
        ),
      )
      .innerJoin(
        fields,
        and(
          eq(fields.id, fieldId),
          eq(fields.entityVersionId, entityVersions.id),
          eq(fields.workspaceId, workspaceId),
        ),
      )
      .where(
        and(eq(entities.id, entityId), eq(entities.workspaceId, workspaceId)),
      )
      .limit(1),
  );
  if (Result.isError(rows)) {
    return Result.err(rows.error);
  }

  const row = rows.value.at(0);
  if (!row || row.versionDeletedAt !== null) {
    return Result.err(
      new HandlerError({ status: 404, message: "Document file not found" }),
    );
  }
  if (row.readOnly) {
    return Result.err(
      new HandlerError({ status: 409, message: "Entity is read-only" }),
    );
  }
  if (row.content.type !== "file") {
    return Result.err(
      new HandlerError({ status: 400, message: "Field is not a file" }),
    );
  }
  if (
    resolveExtractionMimeType({
      fileName: row.content.fileName,
      mimeType: row.content.mimeType,
    }) !== PDF_MIME_TYPE
  ) {
    return Result.err(
      new HandlerError({ status: 400, message: "File must be a PDF" }),
    );
  }
  if (row.content.encrypted) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Encrypted PDFs cannot be processed",
      }),
    );
  }

  return Result.ok({
    entityId: row.entityId,
    entityVersionId: row.entityVersionId,
    fieldId: row.fieldId,
    sourceFileId: row.content.id,
    sourceSha256Hex: row.content.sha256Hex,
  } satisfies ManualOcrSource);
};

export const requestManualOcrHandler = async function* ({
  entityId,
  fieldId,
  organizationId,
  persistRun,
  readAvailability,
  recordAuditEvent,
  safeDb,
  userId,
  workspaceId,
}: RequestManualOcrProps): SafeHandlerGenerator<ManualOcrResponse> {
  const availability = await readAvailability();
  if (!acceptsDocumentOcrRequests(availability)) {
    return Result.err(
      classifyFailure(
        new HandlerError({
          status: 503,
          code: "internal_error",
          message:
            "Searchable-text recognition is not available on this deployment",
          hint:
            "Call organization-settings.document-ocr-availability.get and " +
            "retry once it reports live or batched.",
          retryable: true,
        }),
        "document_ocr_unconfigured",
      ),
    );
  }
  const source = yield* Result.await(
    findManualOcrSource({ entityId, fieldId, safeDb, workspaceId }),
  );
  const run = yield* Result.await(
    Result.tryPromise({
      try: async () =>
        await persistRun({
          organizationId,
          recordAuditEvent,
          source,
          userId,
          workspaceId,
        }),
      catch: (cause) =>
        new HandlerError({
          status: 500,
          message: "Could not queue document processing",
          cause,
        }),
    }),
  );
  if (!run) {
    return Result.err(
      new HandlerError({
        status: 409,
        message: "Document version changed; retry the request",
      }),
    );
  }

  return Result.ok(manualOcrResponse(run, availability));
};

const requestOcr = createSafeHandler(
  config,
  async function* ({
    safeDb,
    session,
    workspaceId,
    params,
    body,
    user,
    recordAuditEvent,
  }) {
    return yield* requestManualOcrHandler({
      entityId: params.entityId,
      fieldId: body.fieldId,
      organizationId: session.activeOrganizationId,
      persistRun: persistRequestedManualOcrRun,
      readAvailability: getDocumentOcrAvailability,
      recordAuditEvent,
      safeDb,
      userId: user.id,
      workspaceId,
    });
  },
);

export default requestOcr;
