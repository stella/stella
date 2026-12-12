import { Result } from "better-result";
import { and, asc, desc, eq } from "drizzle-orm";

import { LIBRARY_EDITION_NOT_FOUND_CODE } from "@stll/api-contract/library";

import {
  libraryEditions,
  libraryRevisionParts,
  libraryRevisions,
  librarySections,
  librarySourceFiles,
  libraryWorks,
} from "@/api/db/schema";
import { libraryEditionParamsSchema } from "@/api/handlers/library/schemas";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

type LibrarySectionOutlineRow = typeof librarySections.$inferSelect;
const UNPROJECTED_OUTLINE_SECTION_COLUMNS = [
  // Outline response intentionally omits heavy section body/note/search payloads loaded per-shard.
  "organizationId",
  "editionId",
  "revisionId",
  "parentSectionId",
  "logicalPartId",
  "blocks",
  "notes",
  "pageProvenance",
  "plainText",
  "searchVector",
  "scopeActEli",
  "sourceFileId",
  "createdAt",
  "updatedAt",
] as const satisfies readonly (keyof LibrarySectionOutlineRow)[];

const OUTLINE_SECTION_COLUMNS = {
  id: librarySections.id,
  sectionIndex: librarySections.sectionIndex,
  slug: librarySections.slug,
  title: librarySections.title,
  headingLevel: librarySections.headingLevel,
};

type MissingOutlineSectionColumn = UnprojectedColumns<
  LibrarySectionOutlineRow,
  typeof OUTLINE_SECTION_COLUMNS,
  (typeof UNPROJECTED_OUTLINE_SECTION_COLUMNS)[number]
>;
type UnexpectedOutlineSectionColumn = UnbackedProjectionKeys<
  LibrarySectionOutlineRow,
  typeof OUTLINE_SECTION_COLUMNS,
  (typeof UNPROJECTED_OUTLINE_SECTION_COLUMNS)[number]
>;
true satisfies MissingOutlineSectionColumn extends never ? true : never;
true satisfies UnexpectedOutlineSectionColumn extends never ? true : never;

const MAX_SECTIONS_PER_EDITION_OUTLINE = 5000;

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read a library edition's work metadata, active revision outline (TOC), completeness manifest, and ordered section summaries without loading section bodies.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "knowledge_library_admin",
    consumesServices: false,
    readClass: "tenant",
  },
  access: "read",
  params: libraryEditionParamsSchema,
} satisfies HandlerConfig;

const getLibraryEdition = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, params }) {
    const organizationId = session.activeOrganizationId;
    const { editionId } = params;

    const data = yield* Result.await(
      safeDb(async (tx) => {
        const [edition] = await tx
          .select()
          .from(libraryEditions)
          .where(
            and(
              eq(libraryEditions.id, editionId),
              eq(libraryEditions.organizationId, organizationId),
            ),
          )
          .limit(1);

        if (!edition) {
          return null;
        }

        const [work] = await tx
          .select()
          .from(libraryWorks)
          .where(
            and(
              eq(libraryWorks.id, edition.workId),
              eq(libraryWorks.organizationId, organizationId),
            ),
          )
          .limit(1);

        if (!work) {
          return null;
        }

        const revisionRows = edition.activeRevisionId
          ? await tx
              .select()
              .from(libraryRevisions)
              .where(
                and(
                  eq(libraryRevisions.id, edition.activeRevisionId),
                  eq(libraryRevisions.organizationId, organizationId),
                ),
              )
              .limit(1)
          : await tx
              .select()
              .from(libraryRevisions)
              .where(
                and(
                  eq(libraryRevisions.editionId, edition.id),
                  eq(libraryRevisions.organizationId, organizationId),
                ),
              )
              .orderBy(desc(libraryRevisions.revisionNumber))
              .limit(1);

        const revision = revisionRows.at(0) ?? null;

        const sections = revision
          ? await tx
              .select(OUTLINE_SECTION_COLUMNS)
              .from(librarySections)
              .where(
                and(
                  eq(librarySections.revisionId, revision.id),
                  eq(librarySections.organizationId, organizationId),
                ),
              )
              .orderBy(asc(librarySections.sectionIndex))
              .limit(MAX_SECTIONS_PER_EDITION_OUTLINE)
          : [];

        const parts = revision
          ? await tx
              .select({
                id: libraryRevisionParts.id,
                logicalPartId: libraryRevisionParts.logicalPartId,
                ordinal: libraryRevisionParts.ordinal,
                partLabel: libraryRevisionParts.partLabel,
                volumeLabel: libraryRevisionParts.volumeLabel,
                filename: librarySourceFiles.filename,
                mime: librarySourceFiles.mime,
                byteSize: librarySourceFiles.byteSize,
              })
              .from(libraryRevisionParts)
              .innerJoin(
                librarySourceFiles,
                and(
                  eq(librarySourceFiles.id, libraryRevisionParts.sourceFileId),
                  eq(
                    librarySourceFiles.organizationId,
                    libraryRevisionParts.organizationId,
                  ),
                ),
              )
              .where(
                and(
                  eq(libraryRevisionParts.revisionId, revision.id),
                  eq(libraryRevisionParts.organizationId, organizationId),
                ),
              )
              .orderBy(asc(libraryRevisionParts.ordinal))
              .limit(200)
          : [];

        return { work, edition, revision, sections, parts };
      }),
    );

    if (!data) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: LIBRARY_EDITION_NOT_FOUND_CODE,
          message: "Library edition not found",
        }),
      );
    }

    return Result.ok(data);
  },
);

export default getLibraryEdition;
