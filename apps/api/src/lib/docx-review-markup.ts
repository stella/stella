/**
 * Review tags in stored extracted text. Nothing writes them any more; text
 * extracted before July 2026 may still hold them, so search reads past them.
 */
const DOCX_REVIEW_TAG_NAMES = [
  "review-insert",
  "review-delete",
  "review-comment",
] as const;

const unescapeDocxReviewText = (value: string): string =>
  value
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");

/** Whitespace other than one plain space before a word, and what it runs into. */
const UNEVEN_SPACING_PATTERN = /(?:[^\S ]| (?=[\s,.;:!?]))[\s,.;:!?]*/gu;

const normalizeSearchWhitespace = (text: string): string => {
  const trimmed = text.trim();
  return trimmed.replaceAll(
    UNEVEN_SPACING_PATTERN,
    (spacing: string, offset: number) => {
      const punctuation = spacing.replaceAll(/\s+/gu, "");
      return offset + spacing.length === trimmed.length
        ? punctuation
        : `${punctuation} `;
    },
  );
};

type TextSpan = { start: number; end: number };
type MarkedRange = { opener: TextSpan; closer: TextSpan };

const DOCX_REVIEW_TAG_PATTERNS = DOCX_REVIEW_TAG_NAMES.map(
  (name) => new RegExp(`<${name}(?=[\\s>])[^>]*>|</${name}>`, "gu"),
);

/** The openers and closers of one tag that belong together. */
const pairReviewTags = (text: string, tagPattern: RegExp): MarkedRange[] => {
  const pairs: MarkedRange[] = [];
  const unclosed: TextSpan[] = [];
  for (const { 0: tag, index } of text.matchAll(tagPattern)) {
    const span = { start: index, end: index + tag.length };
    if (!tag.startsWith("</")) {
      unclosed.push(span);
      continue;
    }
    const opener = unclosed.pop();
    if (opener !== undefined) {
      pairs.push({ opener, closer: span });
    }
  }
  return pairs;
};

const byStart = (left: TextSpan, right: TextSpan): number =>
  left.start - right.start;

/**
 * Puts a space in place of each review tag. A tag without its partner, or one
 * whose partner lies outside the mark around it, is text of the document.
 */
const stripDocxReviewMarkup = (text: string): string => {
  if (!text.includes("<review-")) {
    return text;
  }
  // No tag ends after the last ">".
  const tagged = text.slice(0, text.lastIndexOf(">") + 1);
  const pairs = DOCX_REVIEW_TAG_PATTERNS.flatMap((tagPattern) =>
    pairReviewTags(tagged, tagPattern),
  ).toSorted((left, right) => byStart(left.opener, right.opener));

  const tags: TextSpan[] = [];
  const enclosing: MarkedRange[] = [];
  for (const pair of pairs) {
    const { opener, closer } = pair;
    let outer = enclosing.at(-1);
    while (outer !== undefined && outer.closer.end <= opener.start) {
      enclosing.pop();
      outer = enclosing.at(-1);
    }
    if (
      outer !== undefined &&
      (opener.start < outer.opener.end || closer.end > outer.closer.start)
    ) {
      continue;
    }
    enclosing.push(pair);
    tags.push(opener, closer);
  }

  let out = "";
  let copiedTo = 0;
  for (const { start, end } of tags.toSorted(byStart)) {
    out += `${text.slice(copiedTo, start)} `;
    copiedTo = end;
  }
  return out + text.slice(copiedTo);
};

export const docxReviewMarkupToSearchText = (text: string): string =>
  normalizeSearchWhitespace(
    unescapeDocxReviewText(stripDocxReviewMarkup(text)),
  );
