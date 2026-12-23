import { panic } from "better-result";
import { and, eq, lt, notInArray, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";
import type { Block } from "@stll/legal-ast/document-ast";
import {
  placeReaderMarks,
  type ReaderTextQuoteOrphanReason,
  type ReaderTextQuoteSelector,
} from "@stll/legal-ast/reader-text-quote";

import {
  legalReaderAnnotations,
  libraryEditions,
  libraryRevisions,
  librarySections,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import type { LibrarySectionRef } from "@/api/lib/legal-search/reader-annotations/target";
import { PART_SLUG_SEPARATOR } from "@/api/lib/library/bind-book-sections";

/** Past any position a section can have in its file. */
const POSITION_MAX = 2_147_483_647;

const sectionsAs = (name: string) => alias(librarySections, name);
type SectionTable = ReturnType<typeof sectionsAs>;

/**
 * What makes a section the same one in another reading: its file, its part
 * and its slug. A second file gives every slug of an edition its part's
 * prefix, and the section is the same one with and without it. The words do
 * not count: a new reading may space or read them differently.
 */
const identityOf = ({ sourceFileId, logicalPartId, slug }: SectionTable) => {
  const partPrefix = sql`${logicalPartId} || ${PART_SLUG_SEPARATOR}`;
  return {
    file: sql<string>`coalesce(${sourceFileId}::text, '')`,
    part: sql<string>`coalesce(${logicalPartId}, '')`,
    slug: sql<string>`CASE WHEN starts_with(${slug}, ${partPrefix}) THEN substr(${slug}, length(${partPrefix}) + 1) ELSE ${slug} END`,
  };
};

/** The sections of an edition with their identity and place in a reading. */
const placesAs = (
  tx: Transaction,
  name: string,
  where: (section: SectionTable) => SQL | undefined,
) => {
  const section = sectionsAs(`${name}_section`);
  const { file, part, slug } = identityOf(section);
  const { id, revisionId: reading, sectionIndex } = section;
  const inFile = sql`(PARTITION BY ${reading}, ${file} ORDER BY ${sectionIndex})`;
  return tx
    .select({
      id,
      file: file.as("file"),
      part: part.as("part"),
      slug: slug.as("bare_slug"),
      position: sql<number>`row_number() OVER ${inFile}`.as("position"),
      isLastInFile: sql<boolean>`lead(${id}) OVER ${inFile} IS NULL`.as(
        "is_last_in_file",
      ),
      isFirst:
        sql<boolean>`lag(${id}) OVER (PARTITION BY ${reading} ORDER BY ${sectionIndex}) IS NULL`.as(
          "is_first",
        ),
      // One section answers for an identity, should two ever share it.
      isNamesake:
        sql<boolean>`lag(${id}) OVER (PARTITION BY ${reading}, ${file}, ${part}, ${slug} ORDER BY ${sectionIndex}) IS NOT NULL`.as(
          "is_namesake",
        ),
    })
    .from(section)
    .where(where(section))
    .as(name);
};

/**
 * Whether a mark belongs to the requested section: made on it, or, when its
 * reading is the active one, on a section of an earlier reading that it lists.
 * That is the same section; when no section of the active reading is, the one
 * now at its position in the file, or the last of the file; when the file is
 * gone, the first section of the book. So every mark of an edition belongs to
 * exactly one section of the active reading. Marks stay stored on their
 * original section for editing, audit and deletion, and a section that a later
 * reading brings back has them again.
 *
 * Every step is a set or a row read once, never a join: a book just read has
 * no statistics yet, and a join could then compare each section with each.
 */
export const libraryAnnotationSections = (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  { editionId, revisionId, sectionId }: LibrarySectionRef,
) => {
  const requested = sectionsAs("requested_section");
  const current = alias(libraryRevisions, "active_revision");
  const mark = alias(legalReaderAnnotations, "section_mark");
  const inEdition = (section: SectionTable, reading: SQL) =>
    and(
      eq(section.organizationId, organizationId),
      eq(section.editionId, editionId),
      reading,
    );
  const active = placesAs(tx, "active", (section) =>
    inEdition(section, eq(section.revisionId, revisionId)),
  );
  // Nothing is earlier than a reading that is not the active one.
  const earlierReadings = tx
    .select({ id: libraryRevisions.id })
    .from(libraryRevisions)
    .innerJoin(
      current,
      and(
        eq(current.organizationId, organizationId),
        eq(current.editionId, editionId),
        eq(current.id, revisionId),
      ),
    )
    .innerJoin(
      libraryEditions,
      and(
        eq(libraryEditions.organizationId, organizationId),
        eq(libraryEditions.id, editionId),
        eq(libraryEditions.activeRevisionId, revisionId),
      ),
    )
    .where(
      and(
        eq(libraryRevisions.organizationId, organizationId),
        eq(libraryRevisions.editionId, editionId),
        eq(libraryRevisions.parseStatus, "ready"),
        lt(libraryRevisions.revisionNumber, current.revisionNumber),
      ),
    );
  const marked = placesAs(tx, "marked", (section) =>
    inEdition(
      section,
      sql`${section.revisionId} = ANY(ARRAY${earlierReadings})`,
    ),
  );
  const carriesMark = sql`${marked.id} = ANY(ARRAY${tx
    .select({ id: mark.librarySectionId })
    .from(mark)
    .where(
      and(
        eq(mark.organizationId, organizationId),
        eq(mark.targetType, "library-edition"),
        eq(mark.targetId, editionId),
      ),
    )})`;
  const isRequested = eq(active.id, sectionId);
  const isSameSection = sql`(${marked.file}, ${marked.part}, ${marked.slug}) = ${tx
    .select({ file: active.file, part: active.part, slug: active.slug })
    .from(active)
    .where(and(isRequested, eq(active.isNamesake, false)))}`;
  const isGone = sql`(${marked.file}, ${marked.part}, ${marked.slug}) NOT IN ${tx
    .select({ file: active.file, part: active.part, slug: active.slug })
    .from(active)}`;
  const requestedPlace = (value: SQL) =>
    tx.select({ value }).from(active).where(isRequested);
  // The last section of a file stands for every position after it too.
  const stoodHere = and(
    sql`${marked.file} = ${requestedPlace(sql`${active.file}`)}`,
    sql`${marked.position} >= ${requestedPlace(sql`${active.position}`)}`,
    sql`${marked.position} <= ${requestedPlace(sql`CASE WHEN ${active.isLastInFile} THEN ${POSITION_MAX} ELSE ${active.position} END`)}`,
  );
  const hasNoFile = and(
    sql`${requestedPlace(sql`${active.isFirst}`)}`,
    notInArray(marked.file, tx.select({ file: active.file }).from(active)),
  );
  // No two of these find the same section.
  const earlier = (belongs: SQL | undefined) =>
    tx.select({ id: marked.id }).from(marked).where(and(carriesMark, belongs));
  const sections = tx
    .select({ id: requested.id })
    .from(requested)
    .where(
      and(
        inEdition(requested, eq(requested.revisionId, revisionId)),
        eq(requested.id, sectionId),
      ),
    )
    .unionAll(earlier(isSameSection))
    .unionAll(earlier(and(isGone, stoodHere)))
    .unionAll(earlier(hasNoFile));
  return sql`${legalReaderAnnotations.librarySectionId} = ANY(ARRAY(${sections}))`;
};

/** What the section a mark was made on is to the one that lists it. */
type LibraryMarkOrigin = "same_reading" | "earlier_reading" | "removed_section";

/**
 * The origin of a mark `libraryAnnotationSections` lists: without a section
 * of the same identity, its own was removed.
 */
export const libraryMarkOrigin = (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  { revisionId, sectionId }: LibrarySectionRef,
) => {
  const identityById = (name: string, id: SQL) => {
    const section = sectionsAs(name);
    const { file, part, slug } = identityOf(section);
    return tx
      .select({ identity: sql`jsonb_build_array(${file}, ${part}, ${slug})` })
      .from(section)
      .where(
        and(eq(section.organizationId, organizationId), eq(section.id, id)),
      );
  };
  return sql<LibraryMarkOrigin>`CASE
    WHEN ${legalReaderAnnotations.libraryRevisionId} = ${revisionId} THEN 'same_reading'
    WHEN ${identityById("origin_section", sql`${legalReaderAnnotations.librarySectionId}`)} = ${identityById("listing_section", sql`${sectionId}`)} THEN 'earlier_reading'
    ELSE 'removed_section'
  END`;
};

type Mark = ReaderTextQuoteSelector & {
  id: string;
  groupId: string | null;
  origin: LibraryMarkOrigin;
};

/** Whether a mark has a place in the section's current text. */
export type LibraryMarkPlacement =
  | { status: "placed" }
  | {
      status: "unplaced";
      reason: ReaderTextQuoteOrphanReason | "section_removed";
    };

/**
 * Every mark with its placement, in order and none left out. A grouped
 * highlight is one selection: when a span has no unique home the whole group
 * is unplaced, so a shortened quote never appears to be the original.
 */
export const placeInheritedLibraryMarks = <T extends Mark>(
  marks: readonly T[],
  blocks: readonly Block[],
): (T & { placement: LibraryMarkPlacement })[] => {
  const { placed, orphaned } = placeReaderMarks(
    marks.filter((mark) => mark.origin === "earlier_reading"),
    blocks.flatMap(readerAnchorPiecesOf),
    "require-unique",
  );
  const reasonById = new Map(
    orphaned.map(({ mark, reason }) => [mark.id, reason]),
  );
  const reasonByGroup = new Map(
    orphaned.flatMap(({ mark: { groupId }, reason }) =>
      groupId === null ? [] : [[groupId, reason] as const],
    ),
  );
  const byId = new Map(placed.map((mark) => [mark.id, mark]));
  return marks.map((mark) => {
    if (mark.origin === "same_reading") {
      return { ...mark, placement: { status: "placed" } };
    }
    if (mark.origin === "removed_section") {
      return {
        ...mark,
        placement: { status: "unplaced", reason: "section_removed" },
      };
    }
    const reason =
      reasonById.get(mark.id) ??
      (mark.groupId === null ? undefined : reasonByGroup.get(mark.groupId));
    if (reason !== undefined) {
      return { ...mark, placement: { status: "unplaced", reason } };
    }
    const current =
      byId.get(mark.id) ?? panic("A mark was neither placed nor orphaned");
    return { ...current, placement: { status: "placed" } };
  });
};
