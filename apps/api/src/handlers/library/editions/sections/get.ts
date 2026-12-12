import { Result } from "better-result";
import { and, asc, desc, eq, gt, lt } from "drizzle-orm";

import { LIBRARY_SECTION_NOT_FOUND_CODE } from "@stll/api-contract/library";

import { librarySections } from "@/api/db/schema";
import { librarySectionParamsSchema } from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

type LibrarySectionRow = typeof librarySections.$inferSelect;
const UNPROJECTED_SECTION_COLUMNS = [
  // Tenant scope is fixed by activeOrganizationId; parent/part/plainText are internal indexing fields.
  "organizationId",
  "parentSectionId",
  "logicalPartId",
  "plainText",
  "searchVector",
  "scopeActEli",
  "sourceFileId",
  "createdAt",
  "updatedAt",
] as const satisfies readonly (keyof LibrarySectionRow)[];

const SECTION_COLUMNS = {
  id: librarySections.id,
  editionId: librarySections.editionId,
  revisionId: librarySections.revisionId,
  sectionIndex: librarySections.sectionIndex,
  slug: librarySections.slug,
  title: librarySections.title,
  headingLevel: librarySections.headingLevel,
  blocks: librarySections.blocks,
  notes: librarySections.notes,
  pageProvenance: librarySections.pageProvenance,
};

type MissingSectionColumn = UnprojectedColumns<
  LibrarySectionRow,
  typeof SECTION_COLUMNS,
  (typeof UNPROJECTED_SECTION_COLUMNS)[number]
>;
type UnexpectedSectionColumn = UnbackedProjectionKeys<
  LibrarySectionRow,
  typeof SECTION_COLUMNS,
  (typeof UNPROJECTED_SECTION_COLUMNS)[number]
>;
true satisfies MissingSectionColumn extends never ? true : never;
true satisfies UnexpectedSectionColumn extends never ? true : never;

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
      safeDb(async (tx) => {
        const [section] = await tx
          .select(SECTION_COLUMNS)
          .from(librarySections)
          .where(
            and(
              eq(librarySections.id, sectionId),
              eq(librarySections.editionId, editionId),
              eq(librarySections.organizationId, organizationId),
            ),
          )
          .limit(1);

        if (!section) {
          return null;
        }

        const [prev] = await tx
          .select({ id: librarySections.id, title: librarySections.title })
          .from(librarySections)
          .where(
            and(
              eq(librarySections.revisionId, section.revisionId),
              eq(librarySections.organizationId, organizationId),
              lt(librarySections.sectionIndex, section.sectionIndex),
            ),
          )
          .orderBy(desc(librarySections.sectionIndex))
          .limit(1);

        const [next] = await tx
          .select({ id: librarySections.id, title: librarySections.title })
          .from(librarySections)
          .where(
            and(
              eq(librarySections.revisionId, section.revisionId),
              eq(librarySections.organizationId, organizationId),
              gt(librarySections.sectionIndex, section.sectionIndex),
            ),
          )
          .orderBy(asc(librarySections.sectionIndex))
          .limit(1);

        return {
          ...section,
          prevSection: prev ?? null,
          nextSection: next ?? null,
        };
      }),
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
