/** Languages written right to left, by their primary subtag. */
const RTL_LANGUAGES: ReadonlySet<string> = new Set([
  "ar",
  "dv",
  "fa",
  "he",
  "ps",
  "ur",
  "yi",
]);

/**
 * The language and direction a legal text is set in. Both are the
 * document's: the interface around it may run the other way, and a text that
 * took its direction from there would move its full stops to the front and
 * read "§ 1" as "1 §". Every element that holds a document's text spreads
 * this instead of stating `lang` alone.
 */
export const documentLanguageProps = (
  language: string,
): { dir: "ltr" | "rtl"; lang: string } => ({
  dir: RTL_LANGUAGES.has(language.split("-")[0]?.toLowerCase() ?? "")
    ? "rtl"
    : "ltr",
  lang: language,
});
