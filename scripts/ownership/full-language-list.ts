import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "full-language-list",
  capability:
    "Reading the full ISO 639-1 language list that language codes are checked against",
  owner: ["packages/locales/src/"],
  summary:
    "`LANGUAGES` holds every living ISO 639-1 language, so it is the right " +
    "table for checking and normalising a code and the wrong one for a " +
    "picker: a person choosing a language would scroll past Afar and " +
    "Avestan to find their own. A picker offers a bounded list it can act " +
    "on: `languagePickerOptions` in " +
    "`apps/web/src/i18n/language-picker-options.logic.ts` (the languages " +
    "stella ships, from `UI_LANGUAGES`), a provider's supported targets, or " +
    "the languages a record actually has. The rule below keeps the full " +
    "list out of the interface; servers and parsers that validate codes " +
    "are listed with their reason.",
  enforcement: {
    kind: "import",
    // Both spellings of one module: the package entry point (and its
    // `./languages` subpath), and the defining file as a repository path, so
    // a deep relative import of the source file is confined too.
    specifiers: ["@stll/locales", "packages/locales/src/languages.ts"],
    names: ["LANGUAGES"],
    allowed: [
      {
        path: "apps/api/",
        reason:
          "The API validates and normalises incoming language codes against the full list; it renders no picker.",
      },
      {
        path: "packages/legal-atlas/src/provision-extraction-admission.ts",
        reason:
          "Enumerates every language a provision extraction may be admitted for; no person picks from it.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
