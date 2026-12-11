import { getSearchTextCandidates } from "@/lib/search-text";
import type { SearchTextQuery } from "@/lib/search-text";

/**
 * What the viewer finds: the words of a find field or a search, or one
 * passage a chat citation quotes. A passage is located the way the server
 * verified it (`locateDocumentPassage`), so line breaks, a word hyphenated at
 * a line end and extraction spacing do not hide it.
 */
export type PDFSearchQuery =
  SearchTextQuery | { type: "passage"; text: string };

/** Whether `query` can find anything at all. */
export const hasPDFSearchQuery = (query: PDFSearchQuery): boolean =>
  typeof query !== "string" && query.type === "passage"
    ? query.text.trim().length > 0
    : getSearchTextCandidates(query).length > 0;
