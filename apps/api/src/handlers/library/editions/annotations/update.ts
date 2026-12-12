import { libraryEditionAnnotationParamsSchema } from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { updateLibraryAnnotationBodySchema } from "@/api/lib/legal-search/reader-annotations/schema";
import { updateReaderAnnotationHandler } from "@/api/lib/legal-search/reader-annotations/update";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Internal library mutations invalidate organization-scoped library queries after a successful write.",
  ),
  aggregateMutation: {
    type: "independent",
    reason: "Updates the caller's own reader annotation on a library edition.",
  },
  permissions: { legalReaderAnnotation: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  description:
    "Update one of the caller's highlights or comments on a library edition: its body, colour, style, or visibility.",
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  params: libraryEditionAnnotationParamsSchema,
  body: updateLibraryAnnotationBodySchema,
} satisfies HandlerConfig;

const updateLibraryEditionAnnotation = createSafeRootHandler(
  config,
  async function* ({
    body,
    params: { annotationId, editionId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    return yield* updateReaderAnnotationHandler({
      annotationId,
      change: body,
      organizationId: session.activeOrganizationId,
      reach: { type: "library-edition", editionId },
      recordAuditEvent,
      safeDb,
      userId: user.id,
    });
  },
);

export default updateLibraryEditionAnnotation;
