import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

/**
 * What the library's stored keys are made of. The keys are generated columns
 * and not index expressions: under row security an index answers only a
 * comparison of a plain column, never one of these functions' results.
 */

/**
 * Characters of a title books are sorted by. A page cursor carries the key, and
 * at four bytes a character this is the most that fits one.
 */
const TITLE_KEY_CHARS = 80;

/** A title without case, accents, spacing and punctuation. */
export const foldedLibraryTitle = (title: SQLWrapper): SQL<string> =>
  sql<string>`btrim(regexp_replace(search_fold(${title}), '[[:space:][:punct:]]+', '-', 'g'), '-')`;

/** The start of a folded title. */
export const libraryTitleKey = (title: SQLWrapper): SQL<string> =>
  sql<string>`left(${foldedLibraryTitle(title)}, ${sql.raw(String(TITLE_KEY_CHARS))})`;

/** An ISBN without spaces and hyphens, as `validateIsbnChecksum` gives it. */
export const libraryIsbnKey = (isbn: SQLWrapper): SQL<string> =>
  sql<string>`upper(regexp_replace(${isbn}, '[-[:space:]]', '', 'g'))`;

/** A stored key in the one order and equality its index is built in. */
export const byteOrdered = (key: SQLWrapper): SQL<string> =>
  sql<string>`${key} COLLATE "C"`;

type RevisionStatusColumns = {
  parseStatus: SQLWrapper;
  citationStatus: SQLWrapper;
};

/** A revision whose text or citations are not read to the end. */
export const libraryRevisionUnfinished = ({
  parseStatus,
  citationStatus,
}: RevisionStatusColumns): SQL =>
  sql`(${parseStatus} <> 'ready' OR ${citationStatus} <> 'ready')`;
