import { Result } from "better-result";
import { and, asc, desc, eq, gt, ilike, inArray, lt, sql } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import {
  libraryCollectionWorks,
  libraryEditions,
  libraryRevisions,
  librarySections,
  libraryWorks,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { arrayOrEmpty } from "@/api/lib/array";
import type { SafeId } from "@/api/lib/branded-types";
import { readCapped } from "@/api/lib/db/read-bounded";
import { escapeLike } from "@/api/lib/escape-like";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

type LibraryRevisionSummaryRow = typeof libraryRevisions.$inferSelect;
const UNPROJECTED_REVISION_SUMMARY_COLUMNS = [
  // Catalog listing exposes only status/number; heavy TOC/manifest/error fields load in edition detail.
  "organizationId",
  "processorVersion",
  "extractorVersion",
  "toc",
  "completenessManifest",
  "errorCode",
  "errorMessage",
  "createdAt",
] as const satisfies readonly (keyof LibraryRevisionSummaryRow)[];

const REVISION_SUMMARY_COLUMNS = {
  id: libraryRevisions.id,
  editionId: libraryRevisions.editionId,
  revisionNumber: libraryRevisions.revisionNumber,
  parseStatus: libraryRevisions.parseStatus,
  citationStatus: libraryRevisions.citationStatus,
  updatedAt: libraryRevisions.updatedAt,
};

type MissingRevisionSummaryColumn = UnprojectedColumns<
  LibraryRevisionSummaryRow,
  typeof REVISION_SUMMARY_COLUMNS,
  (typeof UNPROJECTED_REVISION_SUMMARY_COLUMNS)[number]
>;
type UnexpectedRevisionSummaryColumn = UnbackedProjectionKeys<
  LibraryRevisionSummaryRow,
  typeof REVISION_SUMMARY_COLUMNS,
  (typeof UNPROJECTED_REVISION_SUMMARY_COLUMNS)[number]
>;
true satisfies MissingRevisionSummaryColumn extends never ? true : never;
true satisfies UnexpectedRevisionSummaryColumn extends never ? true : never;

const MAX_WORKS_PER_PAGE = 200;
const MAX_EDITIONS_PER_PAGE = 1000;
const MAX_REVISIONS_PER_PAGE = 2000;
const MAX_SEARCH_HITS = 40;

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

type ListLibraryWorksOptions = {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  /** Matches part of the work's title. */
  search: string | undefined;
};

/** The organization's works with their editions, most recently updated first. */
export const listLibraryWorks = async ({
  organizationId,
  safeDb,
  search,
}: ListLibraryWorksOptions) =>
  await Result.gen(async function* () {
    const worksPage = yield* Result.await(
      safeDb(async (tx) => {
        const whereClause = search
          ? and(
              eq(libraryWorks.organizationId, organizationId),
              // sql-perf-allow: bounded by organization_id index and limit(200)
              ilike(libraryWorks.title, `%${escapeLike(search)}%`),
            )
          : eq(libraryWorks.organizationId, organizationId);

        return readCapped(
          tx
            .select()
            .from(libraryWorks)
            .where(whereClause)
            .orderBy(desc(libraryWorks.updatedAt), desc(libraryWorks.id)),
          MAX_WORKS_PER_PAGE,
        );
      }),
    );

    const { rows: works, truncated } = worksPage;
    if (works.length === 0) {
      return Result.ok({ items: [], truncated: false });
    }

    const workIds = works.map((work) => work.id);
    const { editions, revisions, memberships } = yield* Result.await(
      safeDb(async (tx) => {
        const { rows: membershipRows } = await readCapped(
          tx
            .select({
              workId: libraryCollectionWorks.workId,
              collectionId: libraryCollectionWorks.collectionId,
            })
            .from(libraryCollectionWorks)
            .where(
              and(
                eq(libraryCollectionWorks.organizationId, organizationId),
                inArray(libraryCollectionWorks.workId, workIds),
              ),
            ),
          MAX_REVISIONS_PER_PAGE,
        );

        const { rows: editionRows } = await readCapped(
          tx
            .select()
            .from(libraryEditions)
            .where(
              and(
                eq(libraryEditions.organizationId, organizationId),
                inArray(libraryEditions.workId, workIds),
              ),
            )
            .orderBy(desc(libraryEditions.createdAt)),
          MAX_EDITIONS_PER_PAGE,
        );

        if (editionRows.length === 0) {
          return {
            editions: editionRows,
            revisions: [],
            memberships: membershipRows,
          };
        }

        const editionIds = editionRows.map((edition) => edition.id);
        const { rows: revisionRows } = await readCapped(
          tx
            .select(REVISION_SUMMARY_COLUMNS)
            .from(libraryRevisions)
            .where(
              and(
                eq(libraryRevisions.organizationId, organizationId),
                inArray(libraryRevisions.editionId, editionIds),
              ),
            )
            .orderBy(desc(libraryRevisions.revisionNumber)),
          MAX_REVISIONS_PER_PAGE,
        );

        return {
          editions: editionRows,
          revisions: revisionRows,
          memberships: membershipRows,
        };
      }),
    );

    const collectionIdsByWork = new Map<
      string,
      (typeof memberships)[number]["collectionId"][]
    >();
    for (const membership of memberships) {
      const bucket = arrayOrEmpty(collectionIdsByWork.get(membership.workId));
      bucket.push(membership.collectionId);
      collectionIdsByWork.set(membership.workId, bucket);
    }

    const latestRevisionByEdition = new Map<
      string,
      (typeof revisions)[number]
    >();
    for (const revision of revisions) {
      if (!latestRevisionByEdition.has(revision.editionId)) {
        latestRevisionByEdition.set(revision.editionId, revision);
      }
    }

    const editionsByWork = new Map<
      string,
      ((typeof editions)[number] & {
        latestRevision: (typeof revisions)[number] | null;
      })[]
    >();
    for (const edition of editions) {
      const bucket = arrayOrEmpty(editionsByWork.get(edition.workId));
      bucket.push({
        ...edition,
        latestRevision: latestRevisionByEdition.get(edition.id) ?? null,
      });
      editionsByWork.set(edition.workId, bucket);
    }

    return Result.ok({
      items: works.map((work) => ({
        ...work,
        editions: arrayOrEmpty(editionsByWork.get(work.id)),
        collectionIds: arrayOrEmpty(collectionIdsByWork.get(work.id)),
      })),
      truncated,
    });
  });

type SearchLibrarySectionsOptions = {
  editionId: SafeId<"libraryEdition">;
  organizationId: SafeId<"organization">;
  query: string;
};

/** Ranked full-text hits in the active revision of one edition. */
export const searchLibrarySections = async (
  tx: Transaction,
  { editionId, organizationId, query }: SearchLibrarySectionsOptions,
) => {
  const [edition] = await tx
    .select({
      id: libraryEditions.id,
      activeRevisionId: libraryEditions.activeRevisionId,
    })
    .from(libraryEditions)
    .where(
      and(
        eq(libraryEditions.id, editionId),
        eq(libraryEditions.organizationId, organizationId),
      ),
    )
    .limit(1);

  if (!edition) {
    return { type: "not_found" } as const;
  }
  if (!edition.activeRevisionId) {
    return { type: "not_ready" } as const;
  }

  const tsQuery = sql`plainto_tsquery('simple', ${query})`;
  const rankExpr = sql<number>`ts_rank(${librarySections.searchVector}, ${tsQuery})`;
  const snippetExpr = sql<string>`ts_headline('simple', ${librarySections.plainText}, ${tsQuery}, 'StartSel=, StopSel=, MaxFragments=2, MaxWords=24, MinWords=8')`;

  const hits = await readCapped(
    tx
      .select({
        sectionId: librarySections.id,
        sectionIndex: librarySections.sectionIndex,
        slug: librarySections.slug,
        title: librarySections.title,
        snippet: snippetExpr,
        rank: rankExpr,
      })
      .from(librarySections)
      .where(
        and(
          eq(librarySections.organizationId, organizationId),
          eq(librarySections.revisionId, edition.activeRevisionId),
          sql`${librarySections.searchVector} @@ ${tsQuery}`,
        ),
      )
      .orderBy(desc(rankExpr), librarySections.sectionIndex),
    MAX_SEARCH_HITS,
  );

  return {
    type: "searched",
    items: hits.rows,
    truncated: hits.truncated,
  } as const;
};

type ReadLibrarySectionOptions = {
  editionId: SafeId<"libraryEdition">;
  organizationId: SafeId<"organization">;
  sectionId: SafeId<"librarySection">;
};

/** One section with its blocks and neighbours, in the revision it belongs to. */
export const readLibrarySection = async (
  tx: Transaction,
  { editionId, organizationId, sectionId }: ReadLibrarySectionOptions,
) => {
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
};
