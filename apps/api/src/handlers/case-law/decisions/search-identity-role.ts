import {
  type DecisionQueryIntent,
  isWholeEntryIdentifier,
} from "@stll/api-contract/decision-query-intent";

/**
 * What a search entry's identifier does to the answer.
 *
 * - `answer`: the entry is a reference and nothing else, so the decisions it
 *   names are the answer, and the text index is read only when none does.
 * - `pin`: the entry carries a reference among other words. The words are a
 *   text search like any other, with its facets, total and pages, and up to
 *   a page of the decisions the reference names are shown above its first
 *   page rather than instead of its results. The text search leaves out the
 *   works pinned, and only those: a named decision past the pins stays a
 *   text result wherever its words rank it.
 * - `none`: no reference, or a continuation page. A cursor carries the works
 *   its first page pinned, and an entry answered by identity has no text
 *   search to continue.
 */
export type SearchIdentityRole = "answer" | "pin" | "none";

export const searchIdentityRole = (
  intent: DecisionQueryIntent,
  { paging }: { paging: boolean },
): SearchIdentityRole => {
  if (intent.type !== "identifier" || paging) {
    return "none";
  }
  return isWholeEntryIdentifier(intent) ? "answer" : "pin";
};

type IdentityAnswerPageInput<THit> = {
  /** The decisions the reference names, in the order they are shown. */
  ranked: readonly THit[];
  offset: number;
  limit: number;
};

/** What a page of an entry answered by identity holds. */
type IdentityAnswerPage<THit> =
  /** The lookup answered: this page is a slice of it, empty past its end. */
  | { type: "answer"; page: THit[] }
  /** Nothing answers to the reference: the entry is searched as text. */
  | { type: "none" };

/**
 * A page of an identity answer. Once the reference names decisions, every
 * page of the request is a page of that answer, so a page past them is the
 * answer's end and never the text search's rows in its place: a reader
 * paging a lookup must not land in a different result set.
 */
export const identityAnswerPage = <THit>({
  limit,
  offset,
  ranked,
}: IdentityAnswerPageInput<THit>): IdentityAnswerPage<THit> =>
  ranked.length === 0
    ? { type: "none" }
    : { type: "answer", page: ranked.slice(offset, offset + limit) };

/**
 * A first page of text results with the decisions a reference pins above it.
 * The text scan leaves the pinned works out on every page, so the ranking
 * holds none of them; the identity read and the scan are separate
 * statements, though, and a decision whose work changed between them is
 * still shown once.
 */
export const withPinnedDecisions = <THit extends { id: string }>({
  pinned,
  ranked,
}: {
  /** The named decisions shown on this page, in their own order. */
  pinned: readonly THit[];
  ranked: readonly THit[];
}): THit[] => [
  ...pinned,
  ...ranked.filter((hit) => !pinned.some((shown) => shown.id === hit.id)),
];
