/**
 * Longest saved narrative name the API takes, in UTF-16 code units: the
 * create route's `displayNameSchema({ maxLength: 128 })` is a valibot
 * `maxLength`, which counts `string.length`, and so does the input's
 * `maxLength` attribute.
 */
export const SAVED_NARRATIVE_NAME_MAX_LENGTH = 128;

/** Longest name the save popover suggests; a person can type up to the API's limit. */
export const SUGGESTED_NARRATIVE_NAME_MAX_GRAPHEMES = 60;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// A name cut at a word boundary should not end on the clause punctuation that
// followed that word. Trimmed by a backwards scan: an end-anchored character
// class run backtracks quadratically on a long separator run mid-string.
const SEPARATOR = /^[\s,;:–—-]$/u;
const trimTrailingSeparators = (text: string) => {
  let end = text.length;
  while (end > 0 && SEPARATOR.test(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(0, end);
};

/** The narrative on one line, whitespace runs folded to a single space. */
export const narrativeOneLine = (narrative: string) =>
  narrative.replace(/\s+/gu, " ").trim();

/** The leading pieces whose joined length stays within the API's limit. */
const withinNameLength = (pieces: readonly string[]) => {
  const kept: string[] = [];
  let length = 0;
  for (const piece of pieces) {
    if (length + piece.length > SAVED_NARRATIVE_NAME_MAX_LENGTH) {
      break;
    }
    kept.push(piece);
    length += piece.length;
  }
  return kept;
};

/**
 * The name the save popover starts with: the narrative's first non-blank line,
 * capped at {@link SUGGESTED_NARRATIVE_NAME_MAX_GRAPHEMES} user-perceived
 * characters and at the API's {@link SAVED_NARRATIVE_NAME_MAX_LENGTH} code
 * units, whichever is reached first. A longer line is cut at its last space
 * inside the cap, or hard at the cap when the line has no space there (an
 * unbroken word, a script written without spaces). Cutting by whole graphemes
 * keeps emoji, combining marks and right-to-left text intact. A narrative with
 * content never gets a blank name: a line of separators alone is kept as it
 * is, cut at the cap.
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
  if (
    parts.length <= SUGGESTED_NARRATIVE_NAME_MAX_GRAPHEMES &&
    firstLine.length <= SAVED_NARRATIVE_NAME_MAX_LENGTH
  ) {
    return firstLine;
  }
  const kept = withinNameLength(
    parts.slice(0, SUGGESTED_NARRATIVE_NAME_MAX_GRAPHEMES),
  );
  if (kept.length === 0) {
    // One grapheme longer than the whole limit: whole code points, so no
    // surrogate half reaches the server.
    return withinNameLength(Array.from(firstLine)).join("");
  }
  // A space right after the cap means the cap already ends on a whole word.
  const cutAt =
    parts[kept.length] === " " ? kept.length : kept.lastIndexOf(" ");
  const wordCut = cutAt > 0 ? kept.slice(0, cutAt).join("") : "";
  const hardCut = kept.join("");
  // `firstLine` is trimmed, so `hardCut` starts with a non-space and the last
  // fallback is never blank.
  return (
    [wordCut, hardCut]
      .map(trimTrailingSeparators)
      .find((cut) => cut.length > 0) ?? hardCut.trimEnd()
  );
};
