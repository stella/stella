import type { SearchDescription } from "@/features/case-law/queries/decisions";

/** How far a search's description has come, as the rail and the count read it. */
export type SearchDescriptionState =
  /** No search: the rail draws what the jurisdiction holds. */
  | { type: "browsing" }
  /** The first description is on its way: nothing to draw yet. */
  | { type: "pending" }
  /**
   * This search's description is on its way and the previous search's is
   * kept: drawn dimmed, so nothing the reader is using moves or unmounts.
   */
  | { type: "refreshing"; description: SearchDescription }
  | { type: "answered"; description: SearchDescription }
  /**
   * It could not be read. A retry starts it over: the query has no answer
   * to keep, so it is pending again until the retry lands.
   */
  | { type: "failed"; onRetry: () => void };

/** The parts of the description's query the state is read from. */
export type SearchDescriptionRead = {
  data: SearchDescription | undefined;
  /** The data answers an earlier search, kept while this one's is read. */
  isPlaceholderData: boolean;
  isError: boolean;
};

export const searchDescriptionState = ({
  searching,
  read,
  onRetry,
}: {
  /** Whether the list is a search; a browse listing describes nothing. */
  searching: boolean;
  read: SearchDescriptionRead;
  onRetry: () => void;
}): SearchDescriptionState => {
  if (!searching) {
    return { type: "browsing" };
  }
  if (read.data !== undefined && !read.isPlaceholderData) {
    return { type: "answered", description: read.data };
  }
  // A failure is this search's own, whatever an earlier one answered.
  if (read.isError) {
    return { type: "failed", onRetry };
  }
  if (read.data !== undefined) {
    return { type: "refreshing", description: read.data };
  }
  return { type: "pending" };
};
