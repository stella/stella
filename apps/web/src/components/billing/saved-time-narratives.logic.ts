/** Longest name the save popover suggests; a person can type up to the API's limit. */
export const SUGGESTED_NARRATIVE_NAME_MAX_GRAPHEMES = 60;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// A name cut at a word boundary should not end on the clause punctuation that
// followed that word.
const TRAILING_SEPARATORS = /[\s,;:–—-]+$/u;

/** The narrative on one line, whitespace runs folded to a single space. */
export const narrativeOneLine = (narrative: string) =>
  narrative.replace(/\s+/gu, " ").trim();

/**
 * The name the save popover starts with: the narrative's first non-blank line,
 * capped at {@link SUGGESTED_NARRATIVE_NAME_MAX_GRAPHEMES} user-perceived
 * characters. A longer line is cut at its last space inside the cap, or hard
 * at the cap when the line has no space there (an unbroken word, a script
 * written without spaces). Counting and cutting by grapheme keeps emoji,
 * combining marks and right-to-left text whole.
 */
export const suggestNarrativeName = (narrative: string) => {
  const firstLine =
    narrative
      .split(/\r\n|\r|\n/u)
      .map(narrativeOneLine)
      .find((line) => line.length > 0) ?? "";
  const parts = Array.from(
    graphemes.segment(firstLine),
    (part) => part.segment,
  );
  if (parts.length <= SUGGESTED_NARRATIVE_NAME_MAX_GRAPHEMES) {
    return firstLine;
  }
  const kept = parts.slice(0, SUGGESTED_NARRATIVE_NAME_MAX_GRAPHEMES);
  // A space right after the cap means the cap already ends on a whole word.
  const cutAt =
    parts[SUGGESTED_NARRATIVE_NAME_MAX_GRAPHEMES] === " "
      ? SUGGESTED_NARRATIVE_NAME_MAX_GRAPHEMES
      : kept.lastIndexOf(" ");
  const wordCut = cutAt > 0 ? kept.slice(0, cutAt).join("") : "";
  const trimmed = wordCut.replace(TRAILING_SEPARATORS, "");
  return trimmed.length > 0
    ? trimmed
    : kept.join("").replace(TRAILING_SEPARATORS, "");
};
