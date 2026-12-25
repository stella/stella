import { panic } from "better-result";
import { eq, sql } from "drizzle-orm";

import type { LibraryParseStatus } from "@stll/api-contract/library";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  libraryEditions,
  libraryRevisions,
  librarySections,
  libraryWorks,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";

type LibraryBookSection = {
  title: string;
  plainText: string;
  /** One numbered page of its own when absent. */
  pages?: readonly { printedPage?: string; pdfPageIndex?: number }[];
  /** Position of the section this one is under; a top section when absent. */
  parent?: number;
};

type SeedLibraryBookOptions = {
  organizationId: SafeId<"organization">;
  scopedDb: ScopedDb;
  userId: SafeId<"user">;
  title: string;
  /** Sections by revision, oldest first; the last revision is the active one. */
  revisions: readonly (readonly LibraryBookSection[])[];
  /** How the reading of its revisions stands; only a `ready` book has text. */
  state?: LibraryParseStatus | undefined;
  /** How long ago that state was stored; just now when absent. */
  stateHoursAgo?: number | undefined;
};

/** Stores one work with one edition and the sections of its revisions. */
export const seedLibraryBook = async ({
  organizationId,
  revisions,
  scopedDb,
  state = "ready",
  stateHoursAgo = 0,
  title,
  userId,
}: SeedLibraryBookOptions) => {
  const workId = createSafeId<"libraryWork">();
  const editionId = createSafeId<"libraryEdition">();
  const stored = revisions.map((sections) => ({
    id: createSafeId<"libraryRevision">(),
    sections: sections.map((section) => ({
      ...section,
      id: createSafeId<"librarySection">(),
    })),
  }));

  await scopedDb(async (tx) => {
    await tx.insert(libraryWorks).values({
      id: workId,
      organizationId,
      title,
      authors: ["Example Author"],
      workKind: "commentary",
      language: "cs",
      jurisdiction: "CZE",
      createdBy: userId,
      updatedBy: userId,
    });
    await tx.insert(libraryEditions).values({
      id: editionId,
      organizationId,
      workId,
      editionLabel: "2nd edition",
      publicationYear: 2025,
      editorialCutoffDate: "2025-01-01",
      sourceObjectKey: `${organizationId}/library/${editionId}/book.pdf`,
      scanState: "scanned",
      sourceSha256Hex: "b".repeat(64),
      sourceMime: "application/pdf",
      sourceFilename: "book.pdf",
      sourceByteSize: 1024,
      createdBy: userId,
      updatedBy: userId,
    });
    for (const [index, revision] of stored.entries()) {
      await tx.insert(libraryRevisions).values({
        id: revision.id,
        organizationId,
        editionId,
        revisionNumber: index + 1,
        processorVersion: 1,
        extractorVersion: 1,
        parseStatus: state,
        citationStatus: state === "ready" ? "ready" : "pending",
        toc: [],
        updatedAt: sql`now() - make_interval(hours => ${stateHoursAgo})`,
      });
      if (revision.sections.length === 0) {
        continue;
      }
      await tx.insert(librarySections).values(
        revision.sections.map((section, sectionIndex) => ({
          id: section.id,
          organizationId,
          editionId,
          revisionId: revision.id,
          sectionIndex,
          slug: `section-${String(sectionIndex)}`,
          title: section.title,
          headingLevel: section.parent === undefined ? 1 : 2,
          parentSectionId:
            section.parent === undefined
              ? null
              : (revision.sections.at(section.parent)?.id ??
                panic("The parent section exists")),
          blocks: [],
          plainText: section.plainText,
          searchVector: sql`to_tsvector('simple', ${section.plainText})`,
          pageProvenance: (
            section.pages ?? [
              {
                printedPage: String(sectionIndex + 10),
                pdfPageIndex: sectionIndex + 1,
              },
            ]
          ).map((page) => ({
            startBlockAnchorId: "b-1",
            endBlockAnchorId: "b-1",
            ...page,
          })),
        })),
      );
    }
    const active = stored.at(-1);
    if (state === "ready" && active !== undefined) {
      await tx
        .update(libraryEditions)
        .set({ activeRevisionId: active.id })
        .where(eq(libraryEditions.id, editionId));
    }
  });

  return {
    workId,
    editionId,
    revisionIds: stored.map(({ id }) => id),
    sectionIds: stored.map(({ sections }) => sections.map(({ id }) => id)),
  };
};
