import * as v from "valibot";

import {
  LIBRARY_PUBLICATION_PLACE_MAX_LENGTH,
  LIBRARY_WORK_AUTHORS_MAX_COUNT,
} from "@stll/api-contract/library";
import {
  LIBRARY_CONTRIBUTOR_ROLES,
  libraryContributorSchema,
} from "@stll/api-contract/library-contributors";
import type { LibraryContributor } from "@stll/api-contract/library-contributors";
import { normalizeUnicode } from "@stll/text-normalize";

// strictObject with nullable members: strict structured output rejects
// optional properties.
/** Read by the structured-output role contract test. @public */
export const titlePageOutputSchema = v.strictObject({
  people: v.array(
    v.strictObject({
      kind: v.picklist(["person", "organization"]),
      role: v.picklist(LIBRARY_CONTRIBUTOR_ROLES),
      /** The surname, or the whole name of an organization. */
      surnameOrName: v.string(),
      givenName: v.nullable(v.string()),
    }),
  ),
  placeOfPublication: v.nullable(v.string()),
});
type TitlePageOutput = v.InferOutput<typeof titlePageOutputSchema>;

export type TitlePageProposal = {
  contributors: LibraryContributor[];
  publicationPlace: string | null;
};

/**
 * The words alone, each between spaces: title pages print names in capitals,
 * break them across lines and set commas and dots between them.
 */
const wordsOf = (text: string): string =>
  ` ${normalizeUnicode(text, "NFC")
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim()} `;

/**
 * What the model found, less anything the pages do not say: a name or a place
 * is kept only where the opening text has those very words.
 */
export const statedOnTitlePage = (
  output: TitlePageOutput,
  openingText: string,
): TitlePageProposal => {
  const pages = wordsOf(openingText);
  // Whole words: a short surname also stands inside longer ones.
  const isStated = (text: string): boolean =>
    wordsOf(text).trim() !== "" && pages.includes(wordsOf(text));
  const contributors = output.people.flatMap(
    ({ givenName, kind, role, surnameOrName }): LibraryContributor[] => {
      const given = givenName ?? "";
      if (
        !isStated(surnameOrName) ||
        (kind === "person" && given.trim() !== "" && !isStated(given))
      ) {
        return [];
      }
      const parsed = v.safeParse(libraryContributorSchema, {
        role,
        name:
          kind === "person"
            ? { type: "person", family: surnameOrName, given }
            : { type: "organization", name: surnameOrName },
      });
      return parsed.success ? [parsed.output] : [];
    },
  );
  const place = output.placeOfPublication?.trim() ?? "";
  return {
    contributors: contributors.slice(0, LIBRARY_WORK_AUTHORS_MAX_COUNT),
    publicationPlace:
      place.length <= LIBRARY_PUBLICATION_PLACE_MAX_LENGTH && isStated(place)
        ? place
        : null,
  };
};
