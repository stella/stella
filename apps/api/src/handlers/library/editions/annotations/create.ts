import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { LIBRARY_SECTION_NOT_FOUND_CODE } from "@stll/api-contract/library";

import { librarySections } from "@/api/db/schema";
import { librarySectionParamsSchema } from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";
import { createReaderAnnotationHandler } from "@/api/lib/legal-search/reader-annotations/create";
import { createLibraryAnnotationBodySchema } from "@/api/lib/legal-search/reader-annotations/schema";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

const config = {
  effect: "write",
  contract: "patch",
  realtime: noResourceSetUpdates(
    "Internal library mutations invalidate organization-scoped library queries after a successful write.",
  ),
  aggregateMutation: {
    type: "independent",
    reason:
      "Creates a reader highlight or note scoped to one library edition section.",
  },
  idempotency: { type: "replay" },
  permissions: { legalReaderAnnotation: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  description:
    "Create a highlight or comment on a passage of an internal library section shard; private unless shared.",
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
  },
  params: librarySectionParamsSchema,
  body: createLibraryAnnotationBodySchema,
} satisfies HandlerConfig;

const createLibrarySectionAnnotation = createSafeRootHandler(
  config,
  async function* ({ body, params, recordAuditEvent, safeDb, session, user }) {
    const organizationId = session.activeOrganizationId;
    const { editionId, sectionId } = params;

    const section = yield* Result.await(
      safeDb(async (tx) => {
        const [row] = await tx
          .select({
            id: librarySections.id,
            editionId: librarySections.editionId,
            revisionId: librarySections.revisionId,
          })
          .from(librarySections)
          .where(
            and(
              eq(librarySections.organizationId, organizationId),
              eq(librarySections.editionId, editionId),
              eq(librarySections.id, sectionId),
            ),
          )
          .limit(1);
        return row ?? null;
      }),
    );

    if (section === null) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_SECTION_NOT_FOUND_CODE,
          message: "Library section not found",
        }),
      );
    }

    return yield* createReaderAnnotationHandler({
      body: {
        ...body,
        targetId: editionId,
        targetType: "library-edition",
      },
      organizationId,
      placement: {
        type: "library-edition",
        editionId: section.editionId,
        revisionId: section.revisionId,
        sectionId: section.id,
      },
      recordAuditEvent,
      replayIdentity: "spans",
      safeDb,
      userId: user.id,
    });
  },
  { authorize: authorizeOrganizationReplay },
);

export default createLibrarySectionAnnotation;
