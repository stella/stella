import { extractedContent } from "@/api/db/schema";
import { DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION } from "@/api/lib/document-processing-contract";

/** The pages a PDF's stored text lacks, as one reader version found them. */
export type UnreadPagesMark = {
  /** 1-based; empty when the text has every page. */
  pages: readonly number[];
  readerVersion: number;
};

/** The mark native extraction and recognition of this release write. */
export const currentReaderMark = (
  pages: readonly number[] | null,
): UnreadPagesMark | null =>
  pages === null
    ? null
    : { pages, readerVersion: DOCUMENT_NATIVE_EXTRACTION_PROCESSOR_VERSION };

/** The mark's columns, all but the time, which is that of the text. */
export const unreadPagesColumns = (mark: UnreadPagesMark | null) => ({
  unreadPages: mark === null ? null : Array.from(mark.pages),
  unreadPagesReaderVersion: mark?.readerVersion ?? null,
});

/** What `unreadPagesMarkOf` needs of a row. */
export const unreadPagesSelection = {
  extractedAt: extractedContent.extractedAt,
  unreadPages: extractedContent.unreadPages,
  unreadPagesExtractedAt: extractedContent.unreadPagesExtractedAt,
  unreadPagesReaderVersion: extractedContent.unreadPagesReaderVersion,
};

export type UnreadPagesRow = Pick<
  typeof extractedContent.$inferSelect,
  keyof typeof unreadPagesSelection
>;

/**
 * The mark of a stored text, null when nothing is known of its pages. A mark
 * describes the text written at its time only: a writer that knows no marks
 * leaves the last one beside a new text.
 */
export const unreadPagesMarkOf = ({
  extractedAt,
  unreadPages,
  unreadPagesExtractedAt,
  unreadPagesReaderVersion,
}: UnreadPagesRow): UnreadPagesMark | null =>
  unreadPages === null ||
  unreadPagesReaderVersion === null ||
  unreadPagesExtractedAt?.getTime() !== extractedAt.getTime()
    ? null
    : { pages: unreadPages, readerVersion: unreadPagesReaderVersion };

/** The pages a stored text is known to lack; none when nothing is known. */
export const unreadPagesOf = (row: UnreadPagesRow): readonly number[] => {
  const mark = unreadPagesMarkOf(row);
  return mark === null ? [] : mark.pages;
};

type NativeText = { charCount: number; mark: UnreadPagesMark | null };

/**
 * Whether a file's stored text stays when native extraction reads the same
 * bytes again. An empty text never replaces a recognized one, nor does a text
 * that lacks pages replace a recognized one without a mark. Between two marked
 * texts the one that lacks fewer pages stays, unless a newer reader version
 * read the other: its unread pages are recognized anew.
 */
export const keepsStoredText = (
  stored: NativeText & { isRecognized: boolean },
  next: NativeText,
): boolean => {
  if (stored.isRecognized && stored.charCount > 0) {
    const nextLacksPages = next.mark !== null && next.mark.pages.length > 0;
    if (next.charCount === 0 || (stored.mark === null && nextLacksPages)) {
      return true;
    }
  }
  return (
    stored.mark !== null &&
    next.mark !== null &&
    next.mark.readerVersion <= stored.mark.readerVersion &&
    next.mark.pages.length > stored.mark.pages.length
  );
};
