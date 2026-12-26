/**
 * The books of the library that files about to be imported may belong to. Each
 * question is asked of an index, so the answer does not depend on how many
 * books there are or when they last changed.
 */
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";

import type { LibraryImportSuggestedTarget } from "@stll/api-contract/library-import-plan";

import { libraryEditions, libraryWorks } from "@/api/db/schema";
import {
  byteOrdered,
  foldedLibraryTitle,
  libraryTitleKey,
} from "@/api/db/schema/library-keys";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { jsonbParameter } from "@/api/lib/db/incoming-rows";

import type { LibraryImportMatches } from "./derive-metadata";

/** A shorter title says too little to tell a book by. */
const MIN_TITLE_KEY_CHARS = 4;

type ImportedBook = {
  suggestedTitle: string;
  /** Bare digits, checked. */
  isbn: string | null;
  primaryActEli: string | null;
};

type ImportMatchesOptions = {
  organizationId: SafeId<"organization">;
  books: readonly ImportedBook[];
  sha256Hexes: readonly string[];
};

type BooksOptions = Omit<ImportMatchesOptions, "sha256Hexes">;

/** The edition with a book's ISBN, for each book that states one. */
export const editionsByIsbnQuery = (
  tx: Transaction,
  { organizationId, books }: BooksOptions,
) => {
  const held = tx
    .select({
      editionId: libraryEditions.id,
      editionLabel: libraryEditions.editionLabel,
      workId: libraryEditions.workId,
      workTitle: libraryWorks.title,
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
        eq(libraryEditions.organizationId, organizationId),
        isNotNull(libraryEditions.isbnKey),
        sql`${libraryEditions.isbnKey} = wanted.isbn`,
      ),
    )
    .orderBy(desc(libraryWorks.updatedAt), desc(libraryEditions.createdAt))
    .limit(1)
    .as("held");
  const asked = books.flatMap(({ isbn }, position) =>
    isbn === null ? [] : [{ position, isbn }],
  );
  return tx
    .select({
      position: sql<number>`wanted.position`,
      editionId: held.editionId,
      editionLabel: held.editionLabel,
      workId: held.workId,
      workTitle: held.workTitle,
    })
    .from(
      sql`jsonb_to_recordset(${jsonbParameter(asked)}) AS wanted(position int, isbn text)`,
    )
    .innerJoinLateral(held, sql`true`)
    .limit(books.length);
};

/**
 * The book with the same title, or one on the same act whose title holds the
 * other's, that was changed last; only a book that has an edition.
 */
export const worksByTitleQuery = (
  tx: Transaction,
  { organizationId, books }: BooksOptions,
) => {
  const columns = {
    workId: libraryWorks.id,
    workTitle: libraryWorks.title,
    updatedAt: libraryWorks.updatedAt,
  };
  const ofOrganization = and(
    eq(libraryWorks.organizationId, organizationId),
    sql`EXISTS (
      SELECT 1 FROM ${libraryEditions} edition
      WHERE edition.organization_id = ${libraryWorks.organizationId}
        AND edition.work_id = ${libraryWorks.id}
    )`,
  );
  const heldTitle = foldedLibraryTitle(libraryWorks.title);
  const wantedTitle = sql`wanted.title`;
  const sameTitle = tx
    .select(columns)
    .from(libraryWorks)
    .where(
      and(
        ofOrganization,
        sql`${byteOrdered(libraryWorks.titleKey)} = wanted.title_key`,
        sql`${heldTitle} = ${wantedTitle}`,
      ),
    );
  const sameAct = tx
    .select(columns)
    .from(libraryWorks)
    .where(
      and(
        ofOrganization,
        sql`${libraryWorks.primaryActEli} = wanted.eli`,
        sql`${heldTitle} <> ''`,
        sql`(position(${heldTitle} IN ${wantedTitle}) > 0 OR position(${wantedTitle} IN ${heldTitle}) > 0)`,
      ),
    );
  const either = sameTitle.unionAll(sameAct).as("either");
  const held = tx
    .select({ workId: either.workId, workTitle: either.workTitle })
    .from(either)
    .orderBy(desc(either.updatedAt))
    .limit(1)
    .as("held");
  const asked = books.map(({ suggestedTitle, primaryActEli }, position) => ({
    position,
    title: suggestedTitle,
    eli: primaryActEli,
  }));
  // Computed apart (OFFSET 0 keeps it so): under row security an index answers
  // a comparison with a column, not with an expression over one.
  const wanted = sql`(
    SELECT position, eli,
      ${libraryTitleKey(sql`title`)} AS title_key,
      ${foldedLibraryTitle(sql`title`)} AS title
    FROM jsonb_to_recordset(${jsonbParameter(asked)})
      AS asked(position int, title text, eli text)
    OFFSET 0
  ) wanted`;
  return tx
    .select({
      position: sql<number>`wanted.position`,
      workId: held.workId,
      workTitle: held.workTitle,
    })
    .from(wanted)
    .innerJoinLateral(held, sql`true`)
    .where(
      sql`length(${wantedTitle}) >= ${sql.raw(String(MIN_TITLE_KEY_CHARS))}`,
    )
    .limit(books.length);
};

/** The book that holds each of the files already. */
export const worksBySha256Query = (
  tx: Transaction,
  { organizationId, sha256Hexes }: Omit<ImportMatchesOptions, "books">,
) =>
  tx
    .selectDistinctOn([libraryEditions.sourceSha256Hex], {
      sha256Hex: libraryEditions.sourceSha256Hex,
      workTitle: libraryWorks.title,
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
        eq(libraryEditions.organizationId, organizationId),
        inArray(libraryEditions.sourceSha256Hex, [...new Set(sha256Hexes)]),
      ),
    )
    .orderBy(libraryEditions.sourceSha256Hex, desc(libraryWorks.updatedAt))
    .limit(sha256Hexes.length);

export const readLibraryImportMatches = async (
  tx: Transaction,
  { organizationId, books, sha256Hexes }: ImportMatchesOptions,
): Promise<LibraryImportMatches> => {
  const byIsbn = books.some(({ isbn }) => isbn !== null)
    ? await editionsByIsbnQuery(tx, { organizationId, books })
    : [];
  const byTitle =
    books.length === 0
      ? []
      : await worksByTitleQuery(tx, { organizationId, books });
  const bySha256 =
    sha256Hexes.length === 0
      ? []
      : await worksBySha256Query(tx, { organizationId, sha256Hexes });

  const suggestedTargets = books.map(
    ({ isbn }, index): LibraryImportSuggestedTarget => {
      const edition = byIsbn.find(({ position }) => position === index);
      if (edition !== undefined) {
        const { position: _, ...held } = edition;
        return {
          kind: "append_parts",
          ...held,
          reason: `Matched ISBN ${String(isbn)}`,
          confidence: "high",
        };
      }
      const work = byTitle.find(({ position }) => position === index);
      return work === undefined
        ? { kind: "new_work" }
        : {
            kind: "new_edition",
            workId: work.workId,
            workTitle: work.workTitle,
            reason: `Matched existing work "${work.workTitle}"`,
            confidence: "medium",
          };
    },
  );
  return {
    suggestedTargets,
    workTitleBySha256: new Map(
      bySha256.map(({ sha256Hex, workTitle }) => [sha256Hex, workTitle]),
    ),
  };
};
