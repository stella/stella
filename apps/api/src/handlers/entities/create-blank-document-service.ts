import { Result } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { prepareAuthoredDocument } from "@/api/lib/docx-authoring/organization-letterhead";
import {
  documentWriteRefusalHandlerError,
  DocumentWriteRefusedError,
} from "@/api/lib/entities/authorize-document-write";
import { CALLER_AUTHORIZED } from "@/api/lib/entities/buffer-write-authority";
import { createEntityFromBuffer } from "@/api/lib/entities/create-from-buffer";
import { validateParentId } from "@/api/lib/entities/validate-parent-id";
import { HandlerError, unreachable } from "@/api/lib/errors/tagged-errors";
import { serverBuiltFileEncryption } from "@/api/lib/files/detect-file-encryption";
import {
  OrganizationFileUsageError,
  organizationFileUsageHandlerError,
} from "@/api/lib/files/organization-file-usage";
import {
  libraryUseOperationKey,
  recordLibraryUses,
} from "@/api/lib/templates/library-usage/record";
import type { LibraryStyleItem } from "@/api/lib/templates/library-usage/record";

type CreateBlankDocumentOptions = {
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  applyLetterhead?: boolean | undefined;
  buffer: Uint8Array | ArrayBuffer;
  name: string;
  parentId: SafeId<"entity"> | null;
  /** The style the document starts from, counted as used with it. */
  style: LibraryStyleItem;
};

export const createBlankDocument = async ({
  scopedDb,
  organizationId,
  workspaceId,
  userId,
  recordAuditEvent,
  buffer,
  applyLetterhead,
  name,
  parentId,
  style,
}: CreateBlankDocumentOptions) => {
  if (parentId) {
    const parentError = await scopedDb(
      async (tx) => await validateParentId({ tx, parentId, workspaceId }),
    );
    if (parentError) {
      return Result.err(
        new HandlerError({ status: 400, message: parentError }),
      );
    }
  }

  const authored = await prepareAuthoredDocument({
    scopedDb,
    organizationId,
    document: buffer,
    kind: "generated",
    applyLetterhead,
  });
  if (Result.isError(authored)) {
    return Result.err(authored.error);
  }
  return await createEntityFromBuffer({
    authority: CALLER_AUTHORIZED,
    scopedDb,
    organizationId,
    workspaceId,
    userId,
    recordAuditEvent,
    buffer: authored.value,
    fileName: `${name}.docx`,
    mimeType: DOCX_MIME_TYPE,
    encryption: serverBuiltFileEncryption(),
    parentId,
    afterCreate: async (tx, persisted) => {
      await recordLibraryUses({
        tx,
        organizationId,
        userId,
        uses: [
          {
            item: style,
            operationKey: libraryUseOperationKey("entity", persisted.entityId),
          },
        ],
      });
    },
  }).then((result) => Result.mapError(result, toHandlerError));
};

const toHandlerError = (
  error:
    | OrganizationFileUsageError
    | { _tag: "DocumentTooLargeError" }
    | { _tag: "EntityLimitError" }
    | { _tag: "InvalidParentError"; message: string }
    | { _tag: "MissingFilePropertyError" }
    | DocumentWriteRefusedError,
): HandlerError => {
  if (error instanceof OrganizationFileUsageError) {
    return organizationFileUsageHandlerError(error);
  }
  if (DocumentWriteRefusedError.is(error)) {
    return documentWriteRefusalHandlerError(error);
  }
  switch (error._tag) {
    case "DocumentTooLargeError":
      return new HandlerError({
        status: 413,
        message: "The generated document exceeds the document size limit.",
      });
    case "EntityLimitError":
      return new HandlerError({
        status: 409,
        message: "This matter has reached the document limit.",
      });
    case "MissingFilePropertyError":
      return new HandlerError({
        status: 422,
        message: "This matter is missing a file property.",
      });
    case "InvalidParentError":
      return new HandlerError({ status: 400, message: error.message });
    default:
      return unreachable("Unhandled createEntityFromBuffer error tag");
  }
};
