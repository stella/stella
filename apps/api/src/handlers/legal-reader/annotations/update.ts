import type { HandlerConfig } from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import {
  annotationParamsSchema,
  replaceAnnotationBodySchema,
} from "@/api/lib/legal-search/reader-annotations/schema";
import { DOCUMENT_ANNOTATION_REACH } from "@/api/lib/legal-search/reader-annotations/target";
import { updateReaderAnnotationHandler } from "@/api/lib/legal-search/reader-annotations/update";

const config = {
  effect: "write",
  contract: "replace",
  precondition: { type: "updatedAt", field: "expectedUpdatedAt" },
  permissions: { legalReaderAnnotation: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  description:
    "Pass expectedUpdatedAt from the annotation you read. Change one of the caller's highlights or comments: its words, colour, style, or visibility.",
  mcp: { type: "tool", name: "update_reader_annotation" },
  params: annotationParamsSchema,
  body: replaceAnnotationBodySchema,
} satisfies HandlerConfig;

const updateReaderAnnotation = createSafeRootHandler(
  config,
  async function* ({
    body,
    params: { annotationId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    return yield* updateReaderAnnotationHandler({
      annotationId,
      change: body,
      expectedUpdatedAt: body.expectedUpdatedAt,
      organizationId: session.activeOrganizationId,
      reach: DOCUMENT_ANNOTATION_REACH,
      recordAuditEvent,
      safeDb,
      userId: user.id,
    });
  },
);

export default updateReaderAnnotation;
