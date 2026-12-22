import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";
import type { Block } from "@stll/legal-ast/document-ast";
import {
  placeReaderMarks,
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

// Historical rows stay attached to their original section for editing, audit
// and deletion. Only an active section inherits marks from older ready parses.
// The revision/slug unique index gives one candidate per revision without
// scanning a book for the words of a mark.
export const libraryAnnotationSections = (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  { editionId, revisionId, sectionId }: LibrarySectionRef,
) => {
  const active = alias(librarySections, "active_section");
  const current = alias(libraryRevisions, "active_revision");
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
        eq(librarySections.slug, active.slug),
        sql`${librarySections.sourceFileId} IS NOT DISTINCT FROM ${active.sourceFileId}`,
        sql`${librarySections.logicalPartId} IS NOT DISTINCT FROM ${active.logicalPartId}`,
        eq(librarySections.plainText, active.plainText),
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

// A grouped highlight is one selection. Never make a shortened quote appear
// to be the original selection when a span has no unique home.
export const placeInheritedLibraryMarks = <T extends Mark>(
  marks: readonly T[],
  blocks: readonly Block[],
): T[] => {
  const { placed, orphaned } = placeReaderMarks(
    marks.filter((mark) => mark.inherited),
    blocks.flatMap(readerAnchorPiecesOf),
    "require-unique",
  );
  const unresolved = new Set(orphaned.map(({ mark }) => mark.groupId));
  const byId = new Map(placed.map((mark) => [mark.id, mark]));
  return marks.flatMap((mark) => {
    if (!mark.inherited) {
      return [mark];
    }
    if (mark.groupId !== null && unresolved.has(mark.groupId)) {
      return [];
    }
    const projected = byId.get(mark.id);
    return projected ? [projected] : [];
  });
};
