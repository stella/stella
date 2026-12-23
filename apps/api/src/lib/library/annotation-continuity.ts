import { panic } from "better-result";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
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

// Historical rows stay attached to their original section for editing, audit
// and deletion. Only an active section inherits marks from older ready parses.
// The revision/slug unique index gives the candidates of a revision without
// scanning a book for the words of a mark. Section identity decides alone: a
// new parse may space or read the text differently, and each mark is then
// placed by its quote or listed as unplaced.
export const libraryAnnotationSections = (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  { editionId, revisionId, sectionId }: LibrarySectionRef,
) => {
  const active = alias(librarySections, "active_section");
  const current = alias(libraryRevisions, "active_revision");
  // A second file gives every slug of an edition its part's prefix, and the
  // section is the same one with and without it.
  const partPrefix = sql`${active.logicalPartId} || ${PART_SLUG_SEPARATOR}`;
  const partSlug = sql`${partPrefix} || ${active.slug}`;
  const bareSlug = sql`CASE WHEN starts_with(${active.slug}, ${partPrefix}) THEN substr(${active.slug}, length(${partPrefix}) + 1) END`;
  const requested = and(
    eq(active.organizationId, organizationId),
    eq(active.editionId, editionId),
    eq(active.revisionId, revisionId),
    eq(active.id, sectionId),
  );
  const direct = tx.select({ id: active.id }).from(active).where(requested);
  const originals = tx
    .select({ id: librarySections.id })
    .from(active)
    .innerJoin(
      libraryEditions,
      and(
        eq(libraryEditions.organizationId, organizationId),
        eq(libraryEditions.id, active.editionId),
        eq(libraryEditions.activeRevisionId, active.revisionId),
      ),
    )
    .innerJoin(
      current,
      and(
        eq(current.organizationId, organizationId),
        eq(current.editionId, active.editionId),
        eq(current.id, active.revisionId),
      ),
    )
    .innerJoin(
      libraryRevisions,
      and(
        eq(libraryRevisions.organizationId, organizationId),
        eq(libraryRevisions.editionId, active.editionId),
        eq(libraryRevisions.parseStatus, "ready"),
        lt(libraryRevisions.revisionNumber, current.revisionNumber),
      ),
    )
    .innerJoin(
      librarySections,
      and(
        eq(librarySections.organizationId, organizationId),
        eq(librarySections.editionId, active.editionId),
        eq(librarySections.revisionId, libraryRevisions.id),
        sql`${librarySections.slug} IN (${active.slug}, ${partSlug}, ${bareSlug})`,
        sql`${librarySections.sourceFileId} IS NOT DISTINCT FROM ${active.sourceFileId}`,
        sql`${librarySections.logicalPartId} IS NOT DISTINCT FROM ${active.logicalPartId}`,
      ),
    )
    .where(requested);
  return inArray(
    legalReaderAnnotations.librarySectionId,
    direct.unionAll(originals),
  );
};

type Mark = ReaderTextQuoteSelector & {
  id: string;
  groupId: string | null;
  inherited: boolean;
};

/** Whether a mark has a place in the section's current text. */
export type LibraryMarkPlacement =
  | { status: "placed" }
  | { status: "unplaced"; reason: ReaderTextQuoteOrphanReason };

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
    marks.filter((mark) => mark.inherited),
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
    if (!mark.inherited) {
      return { ...mark, placement: { status: "placed" } };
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
