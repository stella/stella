import * as v from "valibot";

import { displayNameSchema } from "./display-name.ts";
import {
  LIBRARY_WORK_AUTHOR_MAX_LENGTH,
  LIBRARY_WORK_AUTHORS_MAX_COUNT,
} from "./library.ts";

/** What a person or an organization did for a work, in menu order. */
export const LIBRARY_CONTRIBUTOR_ROLES = [
  "author",
  "editor",
  "translator",
  "contributor",
] as const;
export type LibraryContributorRole = (typeof LIBRARY_CONTRIBUTOR_ROLES)[number];

export type LibraryContributorName =
  | { type: "person"; family: string; given: string }
  | { type: "organization"; name: string }
  /** One string from a file or an older record: how it splits is not known. */
  | { type: "unsplit"; name: string };

export type LibraryContributor = {
  role: LibraryContributorRole;
  name: LibraryContributorName;
};

/** The name as it is read aloud: given name first. */
export const libraryContributorDisplayName = (
  name: LibraryContributorName,
): string =>
  name.type === "person"
    ? [name.given, name.family].filter((part) => part !== "").join(" ")
    : name.name;

const nameTextSchema = v.pipe(
  displayNameSchema({
    maxLength: LIBRARY_WORK_AUTHOR_MAX_LENGTH,
    allowEmpty: true,
  }),
  v.trim(),
);
/** A whole name, also one given as a plain string. */
const requiredNameTextSchema = v.pipe(nameTextSchema, v.minLength(1));

export const libraryAuthorNamesSchema = v.pipe(
  v.array(requiredNameTextSchema),
  v.maxLength(LIBRARY_WORK_AUTHORS_MAX_COUNT),
);

/** The names a file states that a book can carry, as they would be stored. */
export const readableAuthorNames = (names: readonly string[]): string[] =>
  names.flatMap((name) => {
    const parsed = v.safeParse(requiredNameTextSchema, name);
    return parsed.success ? [parsed.output] : [];
  });

export const libraryContributorSchema = v.strictObject({
  role: v.picklist(LIBRARY_CONTRIBUTOR_ROLES),
  name: v.pipe(
    v.variant("type", [
      v.strictObject({
        type: v.literal("person"),
        family: requiredNameTextSchema,
        /** Empty for a person known by one name. */
        given: nameTextSchema,
      }),
      v.strictObject({
        type: v.literal("organization"),
        name: requiredNameTextSchema,
      }),
      v.strictObject({
        type: v.literal("unsplit"),
        name: requiredNameTextSchema,
      }),
    ]),
    v.check(
      (name) =>
        libraryContributorDisplayName(name).length <=
        LIBRARY_WORK_AUTHOR_MAX_LENGTH,
      `A name may have at most ${String(LIBRARY_WORK_AUTHOR_MAX_LENGTH)} characters`,
    ),
  ),
});

export const libraryContributorsSchema = v.pipe(
  v.array(libraryContributorSchema),
  v.maxLength(LIBRARY_WORK_AUTHORS_MAX_COUNT),
);

/** Author names given as plain strings, each kept whole. */
export const contributorsOfAuthorNames = (
  authors: readonly string[],
): LibraryContributor[] =>
  authors.map((name) => ({ role: "author", name: { type: "unsplit", name } }));

/** The names of the authors alone, in order. */
export const authorNamesOf = (
  contributors: readonly LibraryContributor[],
): string[] =>
  contributors
    .filter(({ role }) => role === "author")
    .map(({ name }) => libraryContributorDisplayName(name));
