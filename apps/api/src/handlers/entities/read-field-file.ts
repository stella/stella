import { panic, Result } from "better-result";

import type { SafeDb } from "@/api/db/safe-db-types";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const readFieldFileParamsSchema = workspaceParams({
  entityId: resourceIdSchema("entity"),
  fieldId: resourceIdSchema("field"),
});

type ReadFieldFileHandlerProps = {
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  fieldId: SafeId<"field">;
};

// Resolve a single field's file metadata by id, for the document viewer to
// render a version whose field falls outside the paginated version-history
// page (e.g. switching to an old version then reloading). Returns the same
// `file` shape as a version row in read-versions; `null` for a non-file field.
const readFieldFileHandler = async function* ({
  safeDb,
  workspaceId,
  entityId,
  fieldId,
}: ReadFieldFileHandlerProps) {
  const field = yield* Result.await(
    safeDb((tx) =>
      tx.query.fields.findFirst({
        where: {
          id: { eq: fieldId },
          workspaceId: { eq: workspaceId },
        },
        columns: {
          id: true,
          entityVersionId: true,
          propertyId: true,
          content: true,
        },
        with: {
          // Pull the owning version's tombstone flag in the SAME query so a
          // withdrawn version's field file can never be resolved here.
          entityVersion: {
            columns: { entityId: true, deletedAt: true, versionNumber: true },
          },
        },
      }),
    ),
  );

  if (!field) {
    return Result.err(
      new HandlerError({ status: 404, message: "Field not found" }),
    );
  }
  // entityVersionId is a notNull FK, so the relation always resolves.
  if (!field.entityVersion) {
    panic("Field is missing its entityVersion relation");
  }
  // 404 (not 403) when the field belongs to another entity, so the endpoint
  // never confirms the existence of fields outside this entity.
  if (field.entityVersion.entityId !== entityId) {
    return Result.err(
      new HandlerError({ status: 404, message: "Field not found" }),
    );
  }
  // A tombstoned version's field is withdrawn: its bytes are retained under
  // legal hold but must be unreachable, even by a client holding a stale
  // fieldId from before the version was deleted.
  if (field.entityVersion.deletedAt !== null) {
    return Result.err(
      new HandlerError({ status: 404, message: "Field not found" }),
    );
  }

  const { content } = field;
  const file =
    content.type === "file"
      ? {
          fieldId: field.id,
          propertyId: field.propertyId,
          fileName: content.fileName,
          mimeType: content.mimeType,
          sizeBytes: content.sizeBytes,
          encrypted: content.encrypted,
          pdfFileId: content.pdfFileId,
        }
      : null;

  return Result.ok({
    entityVersionId: field.entityVersionId,
    versionNumber: field.entityVersion.versionNumber,
    file,
  });
};

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "document_processing" },
  access: "read",
  params: readFieldFileParamsSchema,
} satisfies WorkspaceHandlerConfig;

const readFieldFile = createSafeHandler(
  config,
  async function* ({ safeDb, workspaceId, params }) {
    return yield* readFieldFileHandler({
      safeDb,
      workspaceId,
      entityId: params.entityId,
      fieldId: params.fieldId,
    });
  },
);

export default readFieldFile;
