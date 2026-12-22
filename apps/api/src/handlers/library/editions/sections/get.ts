import { Result } from "better-result";

import { LIBRARY_SECTION_NOT_FOUND_CODE } from "@stll/api-contract/library";

import { librarySectionParamsSchema } from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { readLibrarySection } from "@/api/lib/library/library-reads";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read one bounded section shard of a library edition with its AST blocks, shard notes, page provenance, and neighbor section ids for prefetching.",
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
} satisfies HandlerConfig;

const getLibrarySection = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params }) {
    const organizationId = session.activeOrganizationId;
    const { editionId, sectionId } = params;

    const data = yield* Result.await(
      safeDb(
        async (tx) =>
          await readLibrarySection(tx, {
            editionId,
            organizationId,
            sectionId,
          }),
      ),
    );

    if (!data) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_SECTION_NOT_FOUND_CODE,
          message: "Library section not found",
        }),
      );
    }

    return Result.ok(data);
  },
);

export default getLibrarySection;
