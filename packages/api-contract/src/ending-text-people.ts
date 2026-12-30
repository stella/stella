import type { TextAuthors } from "./handler-refusal";

/** The person asking counts as one of them. */
const PEOPLE_SHOWN_FIRST = 2;

type EndingTextPeopleOptions = {
  /** The reader asked for the names behind "and 3 more". */
  unfolded: boolean;
};

export type EndingTextPeople =
  | { type: "own" }
  /** Nobody among them may be named. */
  | { type: "unnamed"; count: number }
  | {
      type: "people";
      own: boolean;
      names: string[];
      /** Everyone left out, named or not. */
      more: number;
      /** Some of those left out have a name to unfold. */
      canUnfold: boolean;
    };

/** All names as one text; `append` holds the reader's language's separator. */
export const joinNames = (
  names: readonly string[],
  append: (before: string, name: string) => string,
): string => {
  let joined = "";
  for (const [place, name] of names.entries()) {
    joined = place === 0 ? name : append(joined, name);
  }
  return joined;
};

/** Whom the one line of a matter's delete question names; null for nobody. */
export const endingTextPeople = (
  { own, names, others }: TextAuthors,
  { unfolded }: EndingTextPeopleOptions,
): EndingTextPeople | null => {
  if (names.length === 0) {
    if (others === 0) {
      return own ? { type: "own" } : null;
    }
    if (!own) {
      return { type: "unnamed", count: others };
    }
  }
  const known = names.length + (own ? 1 : 0);
  // "And 1 more" is no shorter than the last person's name.
  const showsAll =
    unfolded || (others === 0 && known <= PEOPLE_SHOWN_FIRST + 1);
  const shown = showsAll
    ? names
    : names.slice(0, PEOPLE_SHOWN_FIRST - (own ? 1 : 0));
  const hidden = names.length - shown.length;
  return {
    type: "people",
    own,
    names: shown,
    more: hidden + others,
    canUnfold: hidden > 0,
  };
};
