import {
  authorNamesOf,
  contributorsOfAuthorNames,
} from "@stll/api-contract/library-contributors";
import type { LibraryContributor } from "@stll/api-contract/library-contributors";

/** A request names the people once: with roles, or as plain author names. */
export type LibraryPeopleInput = {
  authors?: readonly string[] | undefined;
  contributors?: readonly LibraryContributor[] | undefined;
};

export const PEOPLE_GIVEN_TWICE_MESSAGE =
  "Send either contributors or authors, not both";

export const namesPeopleOnce = ({
  authors,
  contributors,
}: LibraryPeopleInput): boolean =>
  authors === undefined || contributors === undefined;

type LibraryPeopleColumns = {
  authors: string[];
  contributors: LibraryContributor[] | null;
};

/**
 * The columns that hold a work's people, for the one place each write takes
 * them from; null where the request does not touch them. Plain author names
 * replace people stated earlier, so the two columns never describe different
 * books.
 */
export const libraryPeopleColumns = ({
  authors,
  contributors,
}: LibraryPeopleInput): LibraryPeopleColumns | null => {
  if (contributors !== undefined) {
    return {
      authors: authorNamesOf(contributors),
      contributors: [...contributors],
    };
  }
  return authors === undefined
    ? null
    : { authors: [...authors], contributors: null };
};

/** A stored work with its people always stated, each old name kept whole. */
export const withContributors = <T extends LibraryPeopleColumns>(
  work: T,
): T & { contributors: LibraryContributor[] } => ({
  ...work,
  contributors: work.contributors ?? contributorsOfAuthorNames(work.authors),
});
