import { Result } from "better-result";

import { prepareDocumentTranslationBodySchema } from "@/api/handlers/document-translations/schemas";
import { captureError } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { workspaceParams } from "@/api/lib/custom-schema";
import { inspectDocxComments } from "@/api/lib/document-translation/docx-review";
import { loadEntityVersionDocxBuffer } from "@/api/lib/entity-versions/load-entity-version-file-buffer";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";

const config = {
  effect: "unverified",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Returns translation preparation metadata rather than stored-file bytes.",
  },
  description:
    "Inspect the current DOCX version and prepare its comment requirements for translation.",
  permissions: { entity: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "document_processing",
    consumesServices: false,
  },
  params: workspaceParams({}),
  body: prepareDocumentTranslationBodySchema,
} satisfies WorkspaceHandlerConfig;

type PrepareDocumentTranslationResult = {
  entityVersionId: SafeId<"entityVersion">;
  hasComments: boolean;
};

const prepareDocumentTranslation = createSafeHandler<
  typeof config,
  PrepareDocumentTranslationResult
>(config, async function* ({ body, safeDb, session, workspaceId }) {
  const loaded = yield* Result.await(
    loadEntityVersionDocxBuffer({
      safeDb,
      organizationId: session.activeOrganizationId,
      workspaceId,
      entityId: body.entityId,
      fileFieldId: body.fieldId,
      allowReadOnly: true,
    }),
  );

  const inspection = (
    await Result.tryPromise({
      try: async () => await inspectDocxComments(loaded.scanned),
      catch: (cause) => cause,
    })
  ).andThen((inspected) => inspected);
  if (Result.isError(inspection)) {
    captureError(
      inspection.error,
      handlerErrorContext(
        "documenttranslations.prepareDocumentTranslation.inspection_error",
        { source: "document-translation-prepare" },
      ),
    );
    return Result.err(
      new HandlerError({
        status: 422,
        message: "The document could not be inspected for translation",
      }),
    );
  }

  return Result.ok({
    entityVersionId: loaded.entityVersionId,
    hasComments: inspection.value.hasComments,
  });
});

export default prepareDocumentTranslation;
