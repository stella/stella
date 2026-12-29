import { panic } from "better-result";

export type CitationRun = { text: string; style: "italic" | "plain" };

/** One citation in both forms a clipboard takes, written from the same runs. */
export type CitationText = {
  html: string;
  plain: string;
  runs: readonly CitationRun[];
};

export const escapeHtml = (text: string): string =>
  text.replaceAll(/[&<>"']/gu, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return panic(`Unhandled HTML character: ${character}`);
    }
  });

/** A part of a citation; null for a detail the source has none of. */
export type CitationPart = CitationRun | string | null;

export const italic = (text: string): CitationRun => ({
  style: "italic",
  text,
});

/** Marks after which a period is already said: "Kdo ručí?", "J.", "…". */
const CLOSING_MARKS = new Set([".", "?", "!", "…"]);

/** Marks and the space that one place in a citation carries once. */
const REPEATABLE_MARKS = new Set([",", ";", ":", " "]);

/** A separator belongs between two details, never before the first or after the last. */
const LEADING_SEPARATORS_RE = /^[\s,;:]+/u;
const SEPARATOR_RE = /[\s,;:]/u;

/** Scanned from the end: a pattern anchored there retries at every separator. */
const withoutSeparatorsAtEnd = (text: string): string => {
  let end = text.length;
  while (end > 0 && SEPARATOR_RE.test(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(0, end);
};

/**
 * The marks `text` opens on that the citation before it already carries: an
 * initial's or an abbreviation's own period is also the period of the rule
 * that follows it.
 */
const withoutRepeatedMark = (previous: string, text: string): string => {
  if (previous === "") {
    return text.replace(LEADING_SEPARATORS_RE, "");
  }
  const last = previous.at(-1) ?? "";
  const first = text.at(0) ?? "";
  if (first === ".") {
    return CLOSING_MARKS.has(last) ? text.slice(1) : text;
  }
  return first === last && REPEATABLE_MARKS.has(first) ? text.slice(1) : text;
};

const withoutTrailingSeparators = (
  runs: readonly CitationRun[],
): CitationRun[] => {
  const kept = [...runs];
  for (let last = kept.pop(); last !== undefined; last = kept.pop()) {
    const text = withoutSeparatorsAtEnd(last.text);
    if (text !== "") {
      return [...kept, { style: last.style, text }];
    }
  }
  return [];
};

/** The parts in order, with neighbours of one style in one run. */
export const citationRuns = (parts: readonly CitationPart[]): CitationRun[] => {
  const runs: CitationRun[] = [];
  for (const part of parts) {
    if (part === null) {
      continue;
    }
    const run =
      typeof part === "string"
        ? ({ style: "plain", text: part } as const)
        : part;
    const previous = runs.at(-1);
    const text = withoutRepeatedMark(previous?.text ?? "", run.text);
    if (text === "") {
      continue;
    }
    if (previous?.style === run.style) {
      runs[runs.length - 1] = {
        style: run.style,
        text: `${previous.text}${text}`,
      };
    } else {
      runs.push({ style: run.style, text });
    }
  }
  return withoutTrailingSeparators(runs);
};

export const citationText = (parts: readonly CitationPart[]): CitationText => {
  const runs = citationRuns(parts);
  return {
    html: runs
      .map(({ style, text }) =>
        style === "italic" ? `<i>${escapeHtml(text)}</i>` : escapeHtml(text),
      )
      .join(""),
    plain: runs.map(({ text }) => text).join(""),
    runs,
  };
};

/** The citation as it closes a sentence or a footnote. */
export const closedCitation = ({ runs }: CitationText): CitationText =>
  citationText([...runs, "."]);

/** `parts` with `separator` between those the source has. */
export const joinPresent = (
  parts: readonly (string | null)[],
  separator: string,
): string =>
  parts.filter((part) => part !== null && part !== "").join(separator);
