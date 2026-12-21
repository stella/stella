import { Result } from "better-result";
import * as v from "valibot";

import { createBlankDocument } from "@/api/handlers/entities/create-blank-document-service";
import { entityFileRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { createTemplateBuffer } from "@/api/lib/docx-authoring/create-template-buffer";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const bodySchema = v.object({
  applyLetterhead: v.exactOptional(v.boolean()),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  parentId: v.optional(v.nullable(resourceIdSchema("entity"))),
});

export default createSafeHandler(
  {
    effect: "write",
    contract: "patch",
    contentDelivery: {
      type: "none",
      reason:
        "Stores document content and returns operation metadata rather than stored-file bytes.",
    },
    description:
      "Create a document in a matter whose file is a fresh empty DOCX built " +
      "from the stella template, optionally inside a parent folder. Returns " +
      "the entity, its file field, and the file name, so it can be opened in " +
      "the editor straight away. Use entities.create for a document with no " +
      "file at all.",
    body: bodySchema,
    permissions: { entity: ["create"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    realtime: entityFileRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "document_processing",
      consumesServices: true,
    },
  },
  async function* ({
    scopedDb,
    session,
    user,
    workspaceId,
    body,
    recordAuditEvent,
  }) {
    const buffer = yield* Result.await(
      Result.tryPromise({
        try: async () => await createTemplateBuffer({ type: "stella" }),
        catch: (cause) =>
          new HandlerError({
            status: 500,
            message: "Could not create the document.",
            cause,
          }),
      }),
    );

    const created = yield* Result.await(
      createBlankDocument({
        scopedDb,
        organizationId: session.activeOrganizationId,
        workspaceId,
        userId: user.id,
        recordAuditEvent,
        buffer,
        applyLetterhead: body.applyLetterhead,
        name: body.name,
        parentId: body.parentId ?? null,
        style: { kind: "built_in_style" },
      }),
    );

    return Result.ok({
      entityId: created.entityId,
      fieldId: created.fieldId,
      fileName: created.fileName,
    });
  },
);
