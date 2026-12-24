import { panic, Result } from "better-result";
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  lt,
  sql,
} from "drizzle-orm";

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
import { boundedAll } from "@/api/lib/db/bounded-all";
import { readCapped } from "@/api/lib/db/read-bounded";
import { withContributors } from "@/api/lib/library/contributors";
import {
  LIBRARY_EDITION_COLUMNS,
  LIBRARY_WORK_COLUMNS,
} from "@/api/lib/library/library-columns";
import {
  listLibraryWorkIds,
  type ListLibraryWorkIdsOptions,
} from "@/api/lib/library/library-work-page";
import { libraryRevisionBeingRead } from "@/api/lib/library/revision-reading";
import { LIMITS } from "@/api/lib/limits";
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

type ListLibraryWorksOptions = ListLibraryWorkIdsOptions & {
  safeDb: SafeDb;
};

/** One page of the organization's works with their editions. */
export const listLibraryWorks = async ({
  safeDb,
  ...page
}: ListLibraryWorksOptions) =>
  await Result.gen(async function* () {
    const { organizationId } = page;
    const { works, nextCursor } = yield* Result.await(
      safeDb(async (tx) => {
        const { ids, nextCursor: next } = await listLibraryWorkIds(tx, page);
        const rows =
          ids.length === 0
            ? []
            : await boundedAll({
                invariant: "library_works primary key, one row per asked id",
                max: ids.length,
                table: "library_works",
                query: (limit) =>
                  tx
                    .select(LIBRARY_WORK_COLUMNS)
                    .from(libraryWorks)
                    .where(
                      and(
                        eq(libraryWorks.organizationId, organizationId),
                        inArray(libraryWorks.id, ids),
                      ),
                    )
                    .limit(limit),
              });
        const workById = new Map(rows.map((work) => [work.id, work]));
        return {
          works: ids.flatMap((id) => {
            const work = workById.get(id);
            // Deleted between the two reads.
            return work === undefined ? [] : [work];
          }),
          nextCursor: next,
        };
      }),
    );
    if (works.length === 0) {
      return Result.ok({ editionsTruncated: false, items: [], nextCursor });
    }

    const workIds = works.map((work) => work.id);
    const { editions, editionsTruncated, revisions, memberships } =
      yield* Result.await(
        safeDb(async (tx) => {
          const membershipRows = await boundedAll({
            invariant: "LIMITS.libraryCollectionsPerWork",
            max: workIds.length * LIMITS.libraryCollectionsPerWork,
            table: "library_collection_works",
            query: (limit) =>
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
                )
                .limit(limit),
          });

          const editionPage = await readCapped(
            tx
              .select(LIBRARY_EDITION_COLUMNS)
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

          const editionRows =
            editionPage.type === "complete"
              ? editionPage.rows
              : editionPage.shown;
          if (editionRows.length === 0) {
            return {
              editions: editionRows,
              editionsTruncated: false,
              revisions: [],
              memberships: membershipRows,
            };
          }

          const editionIds = editionRows.map((edition) => edition.id);
          const revisionPage = await readCapped(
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
            editionsTruncated:
              editionPage.type === "partial" || revisionPage.type === "partial",
            revisions:
              revisionPage.type === "complete"
                ? revisionPage.rows
                : revisionPage.shown,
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
      /** Whether a listed work has editions or revisions beyond the read. */
      editionsTruncated,
      items: works.map((work) => ({
        ...withContributors(work),
        editions: arrayOrEmpty(editionsByWork.get(work.id)),
        collectionIds: arrayOrEmpty(collectionIdsByWork.get(work.id)),
      })),
      nextCursor,
    });
  });

type LibrarySectionHitsOptions = {
  /** Every edition of the organization when omitted. */
  editionId?: SafeId<"libraryEdition"> | undefined;
  organizationId: SafeId<"organization">;
  query: string;
};

/** Ranked full-text hits in the active revisions, with the book each is in. */
const librarySectionHits = async (
  tx: Transaction,
  { editionId, organizationId, query }: LibrarySectionHitsOptions,
) => {
  const tsQuery = sql`plainto_tsquery('simple', ${query})`;
  const rankExpr = sql<number>`ts_rank(${librarySections.searchVector}, ${tsQuery})`;
  const snippetExpr = sql<string>`ts_headline('simple', ${librarySections.plainText}, ${tsQuery}, 'StartSel="", StopSel="", MaxFragments=2, MaxWords=24, MinWords=8')`;

  const read = await readCapped(
    tx
      .select({
        sectionId: librarySections.id,
        sectionIndex: librarySections.sectionIndex,
        slug: librarySections.slug,
        title: librarySections.title,
        snippet: snippetExpr,
        rank: rankExpr,
        editionId: libraryEditions.id,
        editionLabel: libraryEditions.editionLabel,
        workTitle: libraryWorks.title,
      })
      .from(librarySections)
      .innerJoin(
        libraryEditions,
        and(
          eq(libraryEditions.organizationId, organizationId),
          eq(libraryEditions.id, librarySections.editionId),
          eq(libraryEditions.activeRevisionId, librarySections.revisionId),
        ),
      )
      .innerJoin(
        libraryWorks,
        and(
          eq(libraryWorks.organizationId, organizationId),
          eq(libraryWorks.id, libraryEditions.workId),
        ),
      )
      .where(
        and(
          eq(librarySections.organizationId, organizationId),
          editionId ? eq(libraryEditions.id, editionId) : undefined,
          sql`${librarySections.searchVector} @@ ${tsQuery}`,
        ),
      )
      .orderBy(
        desc(rankExpr),
        librarySections.sectionIndex,
        librarySections.id,
      ),
    MAX_SEARCH_HITS,
  );
  return read.type === "complete"
    ? { items: read.rows, truncated: false }
    : { items: read.shown, truncated: true };
};

/** Headings nest six levels deep, so a section has at most five above it. */
const MAX_SECTION_ANCESTORS = 5;
/** What `ts_headline` prints between the fragments of a snippet. */
const HEADLINE_FRAGMENT_DELIMITER = " ... ";

type LibraryHitPlacesOptions = {
  hits: readonly {
    sectionId: SafeId<"librarySection">;
    snippet: string;
  }[];
  organizationId: SafeId<"organization">;
};

type LibraryHitPlace = {
  /** The headings above the section, outermost first. */
  path: string[];
  pageProvenance: LibrarySectionRow["pageProvenance"];
  /** Characters before the snippet in the section's text; null if not found. */
  matchOffset: number | null;
};

/** Where search hits are in their books: heading path, pages and text offset. */
export const readLibraryHitPlaces = async (
  tx: Transaction,
  { hits, organizationId }: LibraryHitPlacesOptions,
): Promise<ReadonlyMap<SafeId<"librarySection">, LibraryHitPlace>> => {
  if (hits.length === 0) {
    return new Map();
  }
  const fragments = JSON.stringify(
    hits.map(({ sectionId, snippet }) => ({
      id: sectionId,
      fragment: snippet.split(HEADLINE_FRAGMENT_DELIMITER, 1).at(0) ?? "",
    })),
  );
  const sections = await tx
    .select({
      id: librarySections.id,
      parentSectionId: librarySections.parentSectionId,
      pageProvenance: librarySections.pageProvenance,
      // Zero where the snippet is not a verbatim part of the text.
      matchPosition: sql<number>`strpos(${librarySections.plainText}, hit.fragment)`,
    })
    .from(librarySections)
    .innerJoin(
      sql`jsonb_to_recordset(${fragments}::text::jsonb) AS hit(id uuid, fragment text)`,
      sql`hit.id = ${librarySections.id}`,
    )
    .where(eq(librarySections.organizationId, organizationId))
    .limit(hits.length);

  const ancestors = new Map<
    SafeId<"librarySection">,
    { title: string; parentSectionId: SafeId<"librarySection"> | null }
  >();
  let wanted = sections.map(({ parentSectionId }) => parentSectionId);
  for (let depth = 0; depth < MAX_SECTION_ANCESTORS; depth += 1) {
    const missing = [...new Set(wanted)].filter(
      (id): id is SafeId<"librarySection"> => id !== null && !ancestors.has(id),
    );
    if (missing.length === 0) {
      break;
    }
    const parents = await tx
      .select({
        id: librarySections.id,
        title: librarySections.title,
        parentSectionId: librarySections.parentSectionId,
      })
      .from(librarySections)
      .where(
        and(
          eq(librarySections.organizationId, organizationId),
          inArray(librarySections.id, missing),
        ),
      )
      .limit(missing.length);
    for (const { id, ...parent } of parents) {
      ancestors.set(id, parent);
    }
    wanted = parents.map(({ parentSectionId }) => parentSectionId);
  }

  return new Map(
    sections.map(({ id, parentSectionId, pageProvenance, matchPosition }) => {
      const path: string[] = [];
      let above =
        parentSectionId === null ? undefined : ancestors.get(parentSectionId);
      while (above !== undefined && path.length < MAX_SECTION_ANCESTORS) {
        path.unshift(above.title);
        above =
          above.parentSectionId === null
            ? undefined
            : ancestors.get(above.parentSectionId);
      }
      return [
        id,
        {
          path,
          pageProvenance,
          matchOffset: matchPosition > 0 ? matchPosition - 1 : null,
        },
      ];
    }),
  );
};

type SearchLibraryEditionOptions = LibrarySectionHitsOptions & {
  editionId: SafeId<"libraryEdition">;
};

/**
 * Whether the edition of the query this is part of is being read now. Asked in
 * that same statement: between two, a reading may end, and its book would look
 * like one without text.
 */
const editionBeingRead = (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) =>
  exists(
    tx
      .select({ id: libraryRevisions.id })
      .from(libraryRevisions)
      .where(
        libraryRevisionBeingRead({
          editionId: libraryEditions.id,
          organizationId,
        }),
      ),
  );

/**
 * Searches one edition, saying when it is unknown and when it has no text:
 * `being_read` ends by itself, `without_text` only when somebody has the book
 * read again or imports it anew.
 */
export const searchLibraryEditionSections = async (
  tx: Transaction,
  options: SearchLibraryEditionOptions,
) => {
  const [edition] = await tx
    .select({
      activeRevisionId: libraryEditions.activeRevisionId,
      isBeingRead: sql<boolean>`${editionBeingRead(tx, options.organizationId)}`,
    })
    .from(libraryEditions)
    .where(
      and(
        eq(libraryEditions.id, options.editionId),
        eq(libraryEditions.organizationId, options.organizationId),
      ),
    )
    .limit(1);

  if (!edition) {
    return { type: "not_found" } as const;
  }
  if (edition.activeRevisionId === null) {
    return {
      type: edition.isBeingRead ? "being_read" : "without_text",
    } as const;
  }
  return {
    type: "searched",
    ...(await librarySectionHits(tx, options)),
  } as const;
};

/** Searches every readable edition and counts the others by why they are not. */
export const searchLibrary = async (
  tx: Transaction,
  options: Omit<LibrarySectionHitsOptions, "editionId">,
) => {
  const hits = await librarySectionHits(tx, options);
  const [unread] = await tx
    .select({
      total: count(),
      beingRead:
        sql`count(*) filter (where ${editionBeingRead(tx, options.organizationId)})`.mapWith(
          Number,
        ),
    })
    .from(libraryEditions)
    .where(
      and(
        eq(libraryEditions.organizationId, options.organizationId),
        isNull(libraryEditions.activeRevisionId),
      ),
    );
  const { beingRead, total } = unread ?? panic("A count returns one row");
  return {
    ...hits,
    unreadEditions: { beingRead, withoutText: total - beingRead },
  };
};

/** An edition of the organization somebody can read, if it has one. */
export const readableLibraryEdition = (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) =>
  tx
    .select({ id: libraryEditions.id })
    .from(libraryEditions)
    .innerJoin(
      libraryRevisions,
      and(
        eq(libraryRevisions.organizationId, organizationId),
        eq(libraryRevisions.id, libraryEditions.activeRevisionId),
        eq(libraryRevisions.parseStatus, "ready"),
      ),
    )
    .where(eq(libraryEditions.organizationId, organizationId))
    .limit(1);

/** Whether the organization has an edition somebody can read. */
export const hasReadableLibraryEdition = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
): Promise<boolean> =>
  (await readableLibraryEdition(tx, organizationId)).length > 0;

type LibrarySectionPosition = {
  organizationId: SafeId<"organization">;
  revisionId: SafeId<"libraryRevision">;
  sectionIndex: number;
};

const readLibrarySectionNeighbours = async (
  tx: Transaction,
  { organizationId, revisionId, sectionIndex }: LibrarySectionPosition,
) => {
  const [prev] = await tx
    .select({ id: librarySections.id, title: librarySections.title })
    .from(librarySections)
    .where(
      and(
        eq(librarySections.revisionId, revisionId),
        eq(librarySections.organizationId, organizationId),
        lt(librarySections.sectionIndex, sectionIndex),
      ),
    )
    .orderBy(desc(librarySections.sectionIndex))
    .limit(1);

  const [next] = await tx
    .select({ id: librarySections.id, title: librarySections.title })
    .from(librarySections)
    .where(
      and(
        eq(librarySections.revisionId, revisionId),
        eq(librarySections.organizationId, organizationId),
        gt(librarySections.sectionIndex, sectionIndex),
      ),
    )
    .orderBy(asc(librarySections.sectionIndex))
    .limit(1);

  return { prevSection: prev ?? null, nextSection: next ?? null };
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

  return {
    ...section,
    ...(await readLibrarySectionNeighbours(tx, {
      organizationId,
      revisionId: section.revisionId,
      sectionIndex: section.sectionIndex,
    })),
  };
};

type ReadLibrarySectionTextOptions = {
  organizationId: SafeId<"organization">;
  sectionId: SafeId<"librarySection">;
};

/** A section's text and book, read only from the edition's active revision. */
export const readActiveLibrarySectionText = async (
  tx: Transaction,
  { organizationId, sectionId }: ReadLibrarySectionTextOptions,
) => {
  const ownSection = and(
    eq(librarySections.id, sectionId),
    eq(librarySections.organizationId, organizationId),
  );
  const [section] = await tx
    .select({
      title: librarySections.title,
      plainText: librarySections.plainText,
      pageProvenance: librarySections.pageProvenance,
      revisionId: librarySections.revisionId,
      sectionIndex: librarySections.sectionIndex,
      editionId: libraryEditions.id,
      editionLabel: libraryEditions.editionLabel,
      editorialCutoffDate: libraryEditions.editorialCutoffDate,
      workTitle: libraryWorks.title,
    })
    .from(librarySections)
    .innerJoin(
      libraryEditions,
      and(
        eq(libraryEditions.organizationId, organizationId),
        eq(libraryEditions.id, librarySections.editionId),
        eq(libraryEditions.activeRevisionId, librarySections.revisionId),
      ),
    )
    .innerJoin(
      libraryWorks,
      and(
        eq(libraryWorks.organizationId, organizationId),
        eq(libraryWorks.id, libraryEditions.workId),
      ),
    )
    .where(ownSection)
    .limit(1);

  if (!section) {
    const [superseded] = await tx
      .select({ id: librarySections.id })
      .from(librarySections)
      .where(ownSection)
      .limit(1);
    return superseded
      ? ({ type: "superseded" } as const)
      : ({ type: "not_found" } as const);
  }

  return {
    type: "found",
    ...section,
    ...(await readLibrarySectionNeighbours(tx, {
      organizationId,
      revisionId: section.revisionId,
      sectionIndex: section.sectionIndex,
    })),
  } as const;
};
