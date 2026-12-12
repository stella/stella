import { libraryEditionAnnotationParamsSchema } from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { deleteReaderAnnotationHandler } from "@/api/lib/legal-search/reader-annotations/delete";

const config = {
  effect: "write",
  contract: "patch",
  aggregateMutation: {
    type: "independent",
    reason: "Deletes the caller's own reader annotation on a library edition.",
  },
  permissions: { legalReaderAnnotation: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  description:
    "Delete one of the caller's highlights or comments on a library edition.",
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  params: libraryEditionAnnotationParamsSchema,
} satisfies HandlerConfig;

const deleteLibraryEditionAnnotation = createSafeRootHandler(
  config,
  async function* ({
    params: { annotationId, editionId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    return yield* deleteReaderAnnotationHandler({
      annotationId,
      organizationId: session.activeOrganizationId,
      reach: { type: "library-edition", editionId },
      recordAuditEvent,
      safeDb,
      userId: user.id,
    });
  },
);

export default deleteLibraryEditionAnnotation;
