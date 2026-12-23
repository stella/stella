/**
 * Which books one page of the library holds, and where the next one starts.
 *
 * A page is walked in the order of an index, so its cost follows the page and
 * not the library, and a cursor is the last book's own place in that order: a
 * book added or changed while somebody pages moves no other book.
 */
import { panic } from "better-result";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  isNotNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { LIBRARY_UNFILED } from "@stll/api-contract/library";
import type {
  LibraryWorkShelf,
  LibraryWorkSort,
} from "@stll/api-contract/library";

import {
  libraryCollections,
  libraryCollectionWorks,
  libraryEditions,
  libraryRevisions,
  libraryWorks,
} from "@/api/db/schema";
import {
  byteOrdered,
  libraryRevisionUnfinished,
} from "@/api/db/schema/library-keys";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  createTimestampIdCursorCodec,
  pgTimestampCursorBoundary,
  type TimestampIdCursor,
} from "@/api/lib/db-pagination";
import { escapeLikeSql } from "@/api/lib/escape-like";
import {
  decodePaginationCursor,
  encodePaginationCursor,
  isUuidPaginationCursorPart,
} from "@/api/lib/pagination";
import { brandValidatedLibraryWorkCursorId } from "@/api/lib/safe-id-boundaries";
import { searchFold } from "@/api/lib/search/search-fold";

import { libraryWorkAuthorsText } from "./library-work-authors";

type WorkId = SafeId<"libraryWork">;

const updatedCursor = createTimestampIdCursorCodec<WorkId>({
  column: libraryWorks.updatedAt,
  brandId: brandValidatedLibraryWorkCursorId,
});

/** The place of a page's last book in the order the list was asked for. */
export type LibraryWorkPlace =
  | { sort: "updated"; after: TimestampIdCursor<WorkId> }
  | { sort: "title"; key: string; id: WorkId }
  /** The last book with a year, by the edition the year is of. */
  | { sort: "year"; type: "dated"; year: number; editionId: string }
  /** Past every book with a year; null at the first book without one. */
  | { sort: "year"; type: "undated"; id: WorkId | null };

export const encodeLibraryWorkPlace = (place: LibraryWorkPlace): string => {
  switch (place.sort) {
    case "updated":
      return encodePaginationCursor([
        place.sort,
        place.after.timestamp.value,
        place.after.id,
      ]);
    case "title":
      return encodePaginationCursor([place.sort, place.key, place.id]);
    case "year":
      return place.type === "dated"
        ? encodePaginationCursor([place.sort, place.year, place.editionId])
        : encodePaginationCursor([place.sort, null, place.id]);
    default:
      place satisfies never;
      return panic("Unhandled library order");
  }
};

/** The place a cursor of this order names; null for any other text. */
export const decodeLibraryWorkCursor = (
  cursor: string,
  asked: LibraryWorkSort,
): LibraryWorkPlace | null => {
  const parts = decodePaginationCursor(cursor);
  if (parts?.length !== 3 || parts[0] !== asked) {
    return null;
  }
  const [, key, id] = parts;
  if (asked === "year" && key === null && id === null) {
    return { sort: asked, type: "undated", id: null };
  }
  if (!isUuidPaginationCursorPart(id)) {
    return null;
  }
  switch (asked) {
    case "updated": {
      const after =
        typeof key === "string"
          ? updatedCursor.decode(encodePaginationCursor([key, id]))
          : null;
      return after === null ? null : { sort: asked, after };
    }
    case "title":
      return typeof key === "string"
        ? { sort: asked, key, id: brandValidatedLibraryWorkCursorId(id) }
        : null;
    case "year":
      if (key === null) {
        return {
          sort: asked,
          type: "undated",
          id: brandValidatedLibraryWorkCursorId(id),
        };
      }
      return typeof key === "number" && Number.isSafeInteger(key)
        ? { sort: asked, type: "dated", year: key, editionId: id }
        : null;
    default:
      asked satisfies never;
      return panic("Unhandled library order");
  }
};

export type LibraryWorkFilters = {
  /** Words that must each stand in what the list shows of a book. */
  search?: string | undefined;
  shelf?: LibraryWorkShelf | undefined;
  jurisdiction?: string | undefined;
  /** A collection with everything under it, or the books in none. */
  collection?: SafeId<"libraryCollection"> | typeof LIBRARY_UNFILED | undefined;
};

/** `89/2012 Sb.` for a gazette ELI: how a reader names the act. */
const gazetteNumber = sql`regexp_replace(
  regexp_replace(${libraryWorks.primaryActEli}, '^.*eli/cz/sb/([0-9]{4})/([0-9]+).*$', ${sql.raw(String.raw`'\2/\1 Sb.'`)}),
  '^.*eli/sk/zz/([0-9]{4})/([0-9]+).*$', ${sql.raw(String.raw`'\2/\1 Z. z.'`)})`;

/** One word of the search, in the book's own text or an edition's label. */
const mentions = (word: string): SQL => {
  const pattern = sql`'%' || ${escapeLikeSql(searchFold(word))} || '%'`;
  // sql-perf-allow: bounded by the organization's own books and the page
  return sql`(
    ${searchFold(sql`concat_ws(' ', ${libraryWorks.title}, ${libraryWorkAuthorsText()}, ${libraryWorks.primaryActEli}, ${gazetteNumber})`)} LIKE ${pattern}
    OR EXISTS (
      SELECT 1 FROM ${libraryEditions} named
      WHERE named.organization_id = ${libraryWorks.organizationId}
        AND named.work_id = ${libraryWorks.id}
        AND ${searchFold(sql`named.edition_label`)} LIKE ${pattern}
    )
  )`;
};

/** Books with an edition whose latest revision is not read to the end. */
export const isLibraryWorkUnfinished = (
  organizationId: SafeId<"organization">,
): SQL => sql`${libraryWorks.id} IN (
  SELECT unfinished.work_id
  FROM ${libraryRevisions}
  JOIN ${libraryEditions} unfinished
    ON unfinished.organization_id = ${libraryRevisions.organizationId}
    AND unfinished.id = ${libraryRevisions.editionId}
  WHERE ${libraryRevisions.organizationId} = ${organizationId}
    AND ${libraryRevisionUnfinished(libraryRevisions)}
    AND NOT EXISTS (
      SELECT 1 FROM ${libraryRevisions} newer
      WHERE newer.edition_id = ${libraryRevisions.editionId}
        AND newer.revision_number > ${libraryRevisions.revisionNumber}
    )
)`;

/** Books filed in no collection. */
export const isLibraryWorkUnfiled = (): SQL => sql`NOT EXISTS (
  SELECT 1 FROM ${libraryCollectionWorks} filed
  WHERE filed.organization_id = ${libraryWorks.organizationId}
    AND filed.work_id = ${libraryWorks.id}
)`;

type InCollectionOptions = {
  organizationId: SafeId<"organization">;
  collectionId: SafeId<"libraryCollection">;
};

const isInCollection = ({
  organizationId,
  collectionId,
}: InCollectionOptions): SQL => sql`${libraryWorks.id} IN (
  WITH RECURSIVE subtree AS (
    SELECT id FROM ${libraryCollections}
    WHERE organization_id = ${organizationId} AND id = ${collectionId}
    UNION
    SELECT child.id FROM ${libraryCollections} child
    JOIN subtree ON child.parent_id = subtree.id
    WHERE child.organization_id = ${organizationId}
  )
  SELECT filed.work_id FROM ${libraryCollectionWorks} filed
  JOIN subtree ON filed.collection_id = subtree.id
  WHERE filed.organization_id = ${organizationId}
)`;

const onShelf = (
  organizationId: SafeId<"organization">,
  shelf: LibraryWorkShelf,
): SQL => {
  switch (shelf) {
    case "commentaries":
      return eq(libraryWorks.workKind, "commentary");
    case "references":
      return sql`${libraryWorks.workKind} <> 'commentary'`;
    case "processing":
      return isLibraryWorkUnfinished(organizationId);
    default:
      shelf satisfies never;
      return panic("Unhandled library shelf");
  }
};

const inPlace = (
  organizationId: SafeId<"organization">,
  collection: NonNullable<LibraryWorkFilters["collection"]>,
): SQL =>
  collection === LIBRARY_UNFILED
    ? isLibraryWorkUnfiled()
    : isInCollection({ organizationId, collectionId: collection });

const filtersOf = (
  organizationId: SafeId<"organization">,
  { search = "", shelf, jurisdiction, collection }: LibraryWorkFilters,
): SQL => {
  const conditions = [
    sql`${libraryWorks.organizationId} = ${organizationId}`,
    ...(shelf === undefined ? [] : [onShelf(organizationId, shelf)]),
    ...(jurisdiction === undefined
      ? []
      : [sql`${libraryWorks.jurisdiction} = ${jurisdiction}`]),
    ...(collection === undefined ? [] : [inPlace(organizationId, collection)]),
    ...search
      .split(/\s+/u)
      .filter((word) => word !== "")
      .map(mentions),
  ];
  return sql.join(conditions, sql` AND `);
};

const later = alias(libraryEditions, "later");

type PageStatementOptions = {
  organizationId: SafeId<"organization">;
  filters: LibraryWorkFilters;
  /** Rows to read: a page and the one that says more follow. */
  limit: number;
};

export const updatedPageQuery = (
  tx: Transaction,
  {
    after,
    organizationId,
    filters,
    limit,
  }: PageStatementOptions & { after: TimestampIdCursor<WorkId> | undefined },
) =>
  tx
    .select({ id: libraryWorks.id, key: updatedCursor.cursorValue })
    .from(libraryWorks)
    .where(
      and(
        filtersOf(organizationId, filters),
        after === undefined
          ? undefined
          : and(
              // The bound the index is entered at; the cursor's own condition
              // is a disjunction, which only filters what the walk passes.
              lte(
                libraryWorks.updatedAt,
                pgTimestampCursorBoundary(after.timestamp),
              ),
              updatedCursor.keysetAfter({
                cursor: after,
                idColumn: libraryWorks.id,
                direction: "descending",
              }),
            ),
      ),
    )
    .orderBy(desc(libraryWorks.updatedAt), desc(libraryWorks.id))
    .limit(limit);

export const titlePageQuery = (
  tx: Transaction,
  {
    after,
    organizationId,
    filters,
    limit,
  }: PageStatementOptions & {
    after: { key: string; id: WorkId } | undefined;
  },
) => {
  const key = byteOrdered(libraryWorks.titleKey);
  return tx
    .select({ id: libraryWorks.id, key: libraryWorks.titleKey })
    .from(libraryWorks)
    .where(
      and(
        filtersOf(organizationId, filters),
        after === undefined
          ? undefined
          : sql`(${key}, ${libraryWorks.id}) > (${after.key}, ${after.id})`,
      ),
    )
    .orderBy(asc(key), asc(libraryWorks.id))
    .limit(limit);
};

/** Books by the year of their latest edition, each once. */
export const datedPageQuery = (
  tx: Transaction,
  {
    after,
    organizationId,
    filters,
    limit,
  }: PageStatementOptions & {
    after: { year: number; editionId: string } | undefined;
  },
) =>
  tx
    .select({
      id: libraryWorks.id,
      year: sql<number>`${libraryEditions.publicationYear}`,
      editionId: libraryEditions.id,
    })
    .from(libraryEditions)
    .innerJoin(
      libraryWorks,
      and(
        eq(libraryWorks.organizationId, libraryEditions.organizationId),
        eq(libraryWorks.id, libraryEditions.workId),
      ),
    )
    .where(
      and(
        filtersOf(organizationId, filters),
        eq(libraryEditions.organizationId, organizationId),
        isNotNull(libraryEditions.publicationYear),
        after === undefined
          ? undefined
          : sql`(${libraryEditions.publicationYear}, ${libraryEditions.id}) < (${after.year}, ${after.editionId})`,
        sql`NOT EXISTS (${tx
          .select({ found: sql`1` })
          .from(later)
          .where(
            and(
              eq(later.organizationId, libraryEditions.organizationId),
              eq(later.workId, libraryEditions.workId),
              or(
                gt(later.publicationYear, libraryEditions.publicationYear),
                and(
                  eq(later.publicationYear, libraryEditions.publicationYear),
                  gt(later.id, libraryEditions.id),
                ),
              ),
            ),
          )})`,
      ),
    )
    .orderBy(desc(libraryEditions.publicationYear), desc(libraryEditions.id))
    .limit(limit);

/** Books no edition of which states a year, last added first. */
export const undatedPageQuery = (
  tx: Transaction,
  {
    after,
    organizationId,
    filters,
    limit,
  }: PageStatementOptions & {
    after: WorkId | null;
  },
) =>
  tx
    .select({ id: libraryWorks.id })
    .from(libraryWorks)
    .where(
      and(
        filtersOf(organizationId, filters),
        after === null ? undefined : lt(libraryWorks.id, after),
        sql`NOT EXISTS (${tx
          .select({ found: sql`1` })
          .from(later)
          .where(
            and(
              eq(later.organizationId, libraryWorks.organizationId),
              eq(later.workId, libraryWorks.id),
              isNotNull(later.publicationYear),
            ),
          )})`,
      ),
    )
    .orderBy(desc(libraryWorks.id))
    .limit(limit);

export type ListLibraryWorkIdsOptions = PageStatementOptions & {
  sort: LibraryWorkSort;
  /** The last book of the page before; its order is the one asked for. */
  after: LibraryWorkPlace | undefined;
};

type LibraryWorkIdPage = { ids: WorkId[]; nextCursor: string | null };

const cutAt = <TRow>(rows: readonly TRow[], limit: number) => ({
  rows: rows.slice(0, limit),
  truncated: rows.length > limit,
});

const pageOf = <TRow extends { id: WorkId }>(
  { rows, truncated }: { rows: TRow[]; truncated: boolean },
  placeOf: (row: TRow) => LibraryWorkPlace,
): LibraryWorkIdPage => {
  const last = rows.at(-1);
  return {
    ids: rows.map(({ id }) => id),
    nextCursor:
      truncated && last !== undefined
        ? encodeLibraryWorkPlace(placeOf(last))
        : null,
  };
};

const readYearPage = async (
  tx: Transaction,
  { after, limit, ...statement }: Omit<ListLibraryWorkIdsOptions, "sort">,
): Promise<LibraryWorkIdPage> => {
  const place = after?.sort === "year" ? after : undefined;
  const dated =
    place?.type === "undated"
      ? { rows: [], truncated: false }
      : cutAt(
          await datedPageQuery(tx, {
            ...statement,
            after: place,
            limit: limit + 1,
          }),
          limit,
        );
  if (dated.truncated) {
    return pageOf(dated, ({ year, editionId }) => ({
      sort: "year",
      type: "dated",
      year,
      editionId,
    }));
  }
  const datedIds = dated.rows.map(({ id }) => id);
  const room = limit - datedIds.length;
  const undatedRows = await undatedPageQuery(tx, {
    ...statement,
    after: place?.type === "undated" ? place.id : null,
    limit: room + 1,
  });
  if (room === 0) {
    const [next] = undatedRows;
    return {
      ids: datedIds,
      nextCursor:
        next === undefined
          ? null
          : encodeLibraryWorkPlace({ sort: "year", type: "undated", id: null }),
    };
  }
  const undated = pageOf(cutAt(undatedRows, room), ({ id }) => ({
    sort: "year",
    type: "undated",
    id,
  }));
  return {
    ids: [...datedIds, ...undated.ids],
    nextCursor: undated.nextCursor,
  };
};

/** The books of one page, in the order asked for. */
export const listLibraryWorkIds = async (
  tx: Transaction,
  { sort, after, limit, ...statement }: ListLibraryWorkIdsOptions,
): Promise<LibraryWorkIdPage> => {
  if (after !== undefined && after.sort !== sort) {
    return panic("A library cursor belongs to one order");
  }
  switch (sort) {
    case "updated":
      return pageOf(
        cutAt(
          await updatedPageQuery(tx, {
            ...statement,
            limit: limit + 1,
            after: after?.sort === "updated" ? after.after : undefined,
          }),
          limit,
        ),
        ({ id, key }) => ({
          sort,
          after: {
            timestamp: {
              type: "pgTimestampCursor",
              value: key,
              precision: "microseconds",
            },
            id,
          },
        }),
      );
    case "title":
      return pageOf(
        cutAt(
          await titlePageQuery(tx, {
            ...statement,
            limit: limit + 1,
            after: after?.sort === "title" ? after : undefined,
          }),
          limit,
        ),
        ({ id, key }) => ({ sort, key, id }),
      );
    case "year":
      return await readYearPage(tx, { ...statement, after, limit });
    default:
      sort satisfies never;
      return panic("Unhandled library order");
  }
};
