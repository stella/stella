import { Result } from "better-result";
import { TransactionRollbackError } from "drizzle-orm";
import * as v from "valibot";

import {
  type DocumentStarter,
  documentStarterSchema,
  type Stationery,
  stationerySchema,
} from "@stll/api-contract/document-design";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { renderDocumentDesign } from "@/api/lib/docx-authoring/document-design";
import { requireInternalMember } from "@/api/lib/docx-authoring/letterhead-access";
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
import { completeHandlerReceipt } from "@/api/lib/idempotency/request-receipts";
import type { HandlerRequestReceipt } from "@/api/lib/idempotency/request-receipts";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import {
  libraryUseOperationKey,
  recordLibraryUses,
} from "@/api/lib/templates/library-usage/record";
import type { LibraryStyleItem } from "@/api/lib/templates/library-usage/record";

export const blankDocumentFields = {
  applyLetterhead: v.exactOptional(v.boolean()),
  stationery: v.exactOptional(stationerySchema),
  starter: v.exactOptional(documentStarterSchema),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  parentId: v.optional(v.nullable(resourceIdSchema("entity"))),
};

export const oneStationeryChoice = ({
  stationery,
  applyLetterhead,
}: {
  stationery?: Stationery;
  applyLetterhead?: boolean;
}) => stationery === undefined || applyLetterhead === undefined;

type CreateBlankDocumentOptions = {
  memberRole: AuthorizedMemberRole;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  applyLetterhead?: boolean | undefined;
  stationery?: Stationery | undefined;
  starter?: DocumentStarter | undefined;
  name: string;
  parentId: SafeId<"entity"> | null;
  /** The style the document starts from, counted as used with it. */
  style: LibraryStyleItem;
  requestReceipt: HandlerRequestReceipt | undefined;
};

export const createBlankDocument = async ({
  scopedDb,
  organizationId,
  workspaceId,
  userId,
  recordAuditEvent,
  safeDb,
  memberRole,
  stationery,
  starter,
  applyLetterhead,
  name,
  parentId,
  style,
  requestReceipt,
}: CreateBlankDocumentOptions) => {
  if (stationery && stationery.type !== "none") {
    const access = requireInternalMember(memberRole);
    if (Result.isError(access)) {
      return Result.err(access.error);
    }
  }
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

  const design = await renderDocumentDesign({
    safeDb,
    organizationId,
    styleSetId: style.kind === "style_set" ? style.id : null,
    starter,
  });
  if (Result.isError(design)) {
    return Result.err(design.error);
  }

  const authored = await prepareAuthoredDocument({
    scopedDb,
    organizationId,
    document: design.value,
    stationery,
    kind: "generated",
    applyLetterhead,
  });
  if (Result.isError(authored)) {
    return Result.err(authored.error);
  }
  const receipt: { refusal?: HandlerError } = {};
  const created = await Result.tryPromise(
    async () =>
      await createEntityFromBuffer({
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
                operationKey: libraryUseOperationKey(
                  "entity",
                  persisted.entityId,
                ),
              },
            ],
          });
          const completed = await completeHandlerReceipt(tx, {
            requestReceipt,
            body: createdDocument(persisted),
          });
          if (completed.isErr()) {
            receipt.refusal = completed.error;
            // The document writer reclaims the rolled-back document's bytes.
            tx.rollback();
          }
        },
      }),
  );
  if (created.isErr()) {
    return Result.err(
      receipt.refusal !== undefined &&
        created.error.cause instanceof TransactionRollbackError
        ? receipt.refusal
        : created.error,
    );
  }
  return created.value.map(createdDocument).mapError(toHandlerError);
};

type CreatedDocument = {
  entityId: SafeId<"entity">;
  fieldId: SafeId<"field">;
  fileName: string;
};

/** The answer, which a repeated request reads back from its receipt. */
const createdDocument = ({
  entityId,
  fieldId,
  fileName,
}: CreatedDocument): CreatedDocument => ({ entityId, fieldId, fileName });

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
