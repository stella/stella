import { libraryContributorDisplayName } from "@stll/api-contract/library-contributors";
import type {
  LibraryContributor,
  LibraryContributorName,
} from "@stll/api-contract/library-contributors";

/** One row of the people field; the id follows it through a move. */
export type ContributorRow = LibraryContributor & { id: string };

export type NameSplit = {
  family: string;
  given: string;
  /** Academic titles, which no citation prints. */
  titles: readonly string[];
};

const TITLES: readonly string[] = [
  "Bc.",
  "CSc.",
  "doc.",
  "Dr.",
  "DrSc.",
  "Ing.",
  "JUDr.",
  "LL.M.",
  "MBA",
  "Mgr.",
  "Ph.D.",
  "PhDr.",
  "prof.",
];

/** Small words that belong to the surname after them. */
const PARTICLES: readonly string[] = [
  "da",
  "de",
  "del",
  "den",
  "der",
  "di",
  "du",
  "la",
  "van",
  "von",
];

const WORD_SEPARATOR_RE = /[\s,]+/u;
const MOST_WORDS_OF_A_PERSON = 4;
const CAPITAL_RE = /^\p{Lu}/u;

/**
 * Where a name most likely splits, for the reader to confirm; null for a name
 * that does not look like a person's.
 */
export const proposedSplit = (name: string): NameSplit | null => {
  const all = name.split(WORD_SEPARATOR_RE).filter((word) => word !== "");
  const titles = all.filter((word) => TITLES.includes(word));
  const words = all.filter((word) => !TITLES.includes(word));
  if (
    words.length < 2 ||
    words.length > MOST_WORDS_OF_A_PERSON ||
    words.some((word) => !CAPITAL_RE.test(word) && !PARTICLES.includes(word))
  ) {
    return null;
  }
  const particle = words.findIndex(
    (word, index) => index > 0 && PARTICLES.includes(word),
  );
  const from = particle === -1 ? words.length - 1 : particle;
  return {
    family: words.slice(from).join(" "),
    given: words.slice(0, from).join(" "),
    titles,
  };
};

const PASTED_PEOPLE_RE = /[;\n\r]+/u;

/** "Surname, First" and a tab state the split; anything else is kept whole. */
const pastedName = (line: string): LibraryContributorName => {
  const parts = line.split(line.includes("\t") ? "\t" : ",");
  const [family, given] = parts;
  return parts.length === 2 && family !== undefined && given !== undefined
    ? { type: "person", family: family.trim(), given: given.trim() }
    : { type: "unsplit", name: line };
};

/** The people of a pasted list; empty for a paste that is a single name. */
export const pastedNames = (text: string): LibraryContributorName[] => {
  const lines = text
    .split(PASTED_PEOPLE_RE)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return lines.length < 2 ? [] : lines.map(pastedName);
};

export const isEmptyName = (name: LibraryContributorName): boolean =>
  name.type === "person"
    ? name.family.trim() === "" && name.given.trim() === ""
    : name.name.trim() === "";

const newId = (() => {
  let last = 0;
  return () => {
    last += 1;
    return `contributor-${String(last)}`;
  };
})();

export const newRow = (contributor: LibraryContributor): ContributorRow => ({
  ...contributor,
  id: newId(),
});

export const EMPTY_PERSON = {
  type: "person",
  family: "",
  given: "",
} as const satisfies LibraryContributorName;

/** The rows a field opens with: one to fill in where nobody is stated. */
export const rowsOf = (
  contributors: readonly LibraryContributor[],
): ContributorRow[] =>
  contributors.length === 0
    ? [newRow({ role: "author", name: EMPTY_PERSON })]
    : contributors.map(newRow);

const trimmedName = (name: LibraryContributorName): LibraryContributorName => {
  if (name.type !== "person") {
    return { type: name.type, name: name.name.trim() };
  }
  const family = name.family.trim();
  const given = name.given.trim();
  // A person known by one name is filed under it, whichever field took it.
  return family === ""
    ? { type: "person", family: given, given: "" }
    : { type: "person", family, given };
};

/** The people to save: the filled-in rows, in their order. */
export const contributorsOfRows = (
  rows: readonly ContributorRow[],
): LibraryContributor[] =>
  rows
    .filter(({ name }) => !isEmptyName(name))
    .map(({ name, role }) => ({ role, name: trimmedName(name) }));

export const displayName = libraryContributorDisplayName;
