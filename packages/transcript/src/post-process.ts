/**
 * Strips isolated trailing video/subtitle credit hallucinations that speech
 * recognition models occasionally emit after trailing silence.
 *
 * Only unmistakable subtitle/video artifacts are removed, and only when they
 * stand alone as the whole transcript or as a trailing sentence or line.
 * Implementation scans linearly without backtracking regexes.
 */

const EXACT_TRAILING_CREDITS = new Set([
  "thank you for watching",
  "thanks for watching",
]);

const PREFIX_TRAILING_CREDITS: readonly string[] = [
  "subtitles by ",
  "subtitles provided by ",
  "subtitles created by ",
  "subtitle by ",
  "captions by ",
  "captions provided by ",
  "caption by ",
  "titulky vytvořil",
  "titulky přeložil",
  "titulky by ",
  "untertitel von ",
  "untertitel der ",
  "napisy stworzone przez ",
  "napisy opracowane przez ",
  "sous-titres réalisés par ",
  "subtítulos realizados ",
  "subtítulos por ",
  "legendas pela comunidade",
  "legendas por ",
];

const AMARA_PREFIXES: readonly string[] = [
  "subtitles",
  "subtitle",
  "titulky",
  "untertitel",
  "napisy",
  "sous-titres",
  "subtítulos",
  "legendas",
];

const isTrailingPunctuation = (ch: string | undefined): boolean =>
  ch === "." || ch === "!" || ch === "?" || ch === "…";

const isWhitespace = (ch: string | undefined): boolean =>
  ch === " " || ch === "\t" || ch === "\r" || ch === "\n";

const collapseSpaces = (value: string): string => {
  let out = "";
  let inSpace = false;
  for (const ch of value) {
    if (isWhitespace(ch)) {
      if (!inSpace && out.length > 0) {
        out += " ";
        inSpace = true;
      }
    } else {
      out += ch;
      inSpace = false;
    }
  }
  return out.endsWith(" ") ? out.slice(0, -1) : out;
};

const isSubtitleCreditSegment = (segment: string): boolean => {
  let end = segment.length;
  while (end > 0 && isTrailingPunctuation(segment.at(end - 1))) {
    end -= 1;
  }
  const normalized = collapseSpaces(segment.slice(0, end).toLowerCase());
  if (normalized === "") {
    return false;
  }
  if (EXACT_TRAILING_CREDITS.has(normalized)) {
    return true;
  }
  if (PREFIX_TRAILING_CREDITS.some((prefix) => normalized.startsWith(prefix))) {
    return true;
  }
  if (
    normalized.includes("amara.org") &&
    AMARA_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  ) {
    return true;
  }
  return false;
};

/**
 * Finds the start index of the final sentence or line in `text` (which must
 * already be trimmed at the end).
 */
const lastSegmentStart = (text: string): number => {
  // Ignore trailing punctuation at the very end of the final segment.
  let cursor = text.length - 1;
  while (cursor >= 0 && isTrailingPunctuation(text.at(cursor))) {
    cursor -= 1;
  }
  while (cursor >= 0) {
    const ch = text.at(cursor);
    const isSentenceBreak =
      ch === "\n" ||
      (isTrailingPunctuation(ch) && isWhitespace(text.at(cursor + 1)));
    if (isSentenceBreak) {
      let start = cursor + 1;
      while (start < text.length && isWhitespace(text.at(start))) {
        start += 1;
      }
      return start;
    }
    cursor -= 1;
  }
  return 0;
};

/**
 * Removes trailing subtitle/video credit hallucinations while preserving all
 * substantive dictated text.
 */
export const stripTrailingSubtitleCredits = (text: string): string => {
  let current = text.trimEnd();
  while (current.length > 0) {
    const start = lastSegmentStart(current);
    const segment = current.slice(start);
    if (!isSubtitleCreditSegment(segment)) {
      break;
    }
    current = current.slice(0, start).trimEnd();
  }
  return current;
};
