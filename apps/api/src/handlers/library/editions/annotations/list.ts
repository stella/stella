import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { LIBRARY_SECTION_NOT_FOUND_CODE } from "@stll/api-contract/library";

import { librarySections } from "@/api/db/schema";
import {
  librarySectionParamsSchema,
  listLibraryAnnotationsQuerySchema,
} from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { listReaderAnnotationsHandler } from "@/api/lib/legal-search/reader-annotations/list";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the caller's private and shared highlights and comments on one library section shard, oldest first.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
    readClass: "tenant",
  },
  access: "read",
  params: librarySectionParamsSchema,
  query: listLibraryAnnotationsQuerySchema,
} satisfies HandlerConfig;

const listLibrarySectionAnnotations = createSafeRootHandler(
  config,
  async function* ({ params, query, safeDb, session, user }) {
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

    return yield* listReaderAnnotationsHandler({
      librarySection: {
        editionId: section.editionId,
        revisionId: section.revisionId,
        sectionId: section.id,
      },
      organizationId,
      query: {
        cursor: query.cursor,
        limit: query.limit,
        targetId: editionId,
        targetType: "library-edition",
      },
      safeDb,
      userId: user.id,
    });
  },
);

export default listLibrarySectionAnnotations;
