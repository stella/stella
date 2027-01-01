const REVIEW_TAG_PREFIX = "review-";
const INSERT_TAG_NAME = `${REVIEW_TAG_PREFIX}insert`;
const INSERT_OPENER = `<${INSERT_TAG_NAME}`;

/**
 * Review tags in stored extracted text. Nothing writes them any more; text
 * extracted until 8 July 2026 may still hold them.
 */
const DOCX_REVIEW_TAG_NAMES = [
  INSERT_TAG_NAME,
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
 * The review marks of a text, outer before inner. A tag without its partner, or
 * one whose partner lies outside the mark around it, is text of the document.
 */
const findReviewMarks = (text: string): MarkedRange[] => {
  if (!text.includes("<review-")) {
    return [];
  }
  // No tag ends after the last ">".
  const tagged = text.slice(0, text.lastIndexOf(">") + 1);
  const pairs = DOCX_REVIEW_TAG_PATTERNS.flatMap((tagPattern) =>
    pairReviewTags(tagged, tagPattern),
  ).toSorted((left, right) => byStart(left.opener, right.opener));

  const marks: MarkedRange[] = [];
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
    marks.push(pair);
  }
  return marks;
};

/** Puts a space in place of each review tag. */
const stripDocxReviewMarkup = (text: string): string => {
  const tags = findReviewMarks(text).flatMap(({ opener, closer }) => [
    opener,
    closer,
  ]);
  let out = "";
  let copiedTo = 0;
  for (const { start, end } of tags.toSorted(byStart)) {
    out += `${text.slice(copiedTo, start)} `;
    copiedTo = end;
  }
  return out + text.slice(copiedTo);
};

/** A tag in the document's own words, as the writer of the tags escaped it. */
const ESCAPED_TAG_PATTERN = new RegExp(
  `&lt;(?=/?(?:${DOCX_REVIEW_TAG_NAMES.join("|")})[\\s>])`,
  "gu",
);

/**
 * Where the writer of the tags cut a longer text. It no longer runs, so this is
 * the length of texts already stored: today's extraction limit may change, this
 * may not.
 */
export const MARKED_TEXT_MAX_CHARS = 500_000;

const ANY_TAG_PATTERN = new RegExp(
  `<(/?)(${DOCX_REVIEW_TAG_NAMES.join("|")})(?:>|\\s[^>]*>)`,
  "gu",
);

/** A tag whose own end was cut off; one names an author and a date at most. */
const CUT_TAG_PATTERN =
  /<\/?review-(?:[a-z]*|(?:insert|delete|comment)\s[^>]{0,999})$/u;

/**
 * Ends the marks a cut left open. Every tag was written with its partner, so in
 * a cut text an open mark reaches to the cut. A shorter text was never cut: an
 * open tag there comes from a file whose text was not escaped, and stays.
 */
const closeCutMarks = (text: string): string => {
  if (text.length < MARKED_TEXT_MAX_CHARS) {
    return text;
  }
  const whole = text.replace(CUT_TAG_PATTERN, "");
  const tagged = whole.slice(0, whole.lastIndexOf(">") + 1);
  const open: string[] = [];
  for (const [, slash, name] of tagged.matchAll(ANY_TAG_PATTERN)) {
    if (name === undefined) {
      continue;
    }
    if (slash === "") {
      open.push(name);
    } else if (open.at(-1) === name) {
      open.pop();
    }
  }
  const closers = open.toReversed().map((name) => `</${name}>`);
  return whole + closers.join("");
};

/**
 * The wording of a marked text with every change accepted: inserted words stay,
 * deleted words and comments go. Only for text from the writer of the tags; in
 * any other text a tag is the document's own.
 */
export const acceptedWordingOfMarkedText = (stored: string): string => {
  const text = closeCutMarks(stored);
  const cuts = findReviewMarks(text).flatMap(({ opener, closer }) =>
    text.startsWith(INSERT_OPENER, opener.start)
      ? [opener, closer]
      : [{ start: opener.start, end: closer.end }],
  );
  let out = "";
  let copiedTo = 0;
  for (const { start, end } of cuts.toSorted(byStart)) {
    // A mark inside words that already went.
    if (start < copiedTo) {
      continue;
    }
    out += text.slice(copiedTo, start);
    copiedTo = end;
  }
  return (out + text.slice(copiedTo)).replaceAll(ESCAPED_TAG_PATTERN, "<");
};

/** Each tag name, and every shorter start of one a cut can leave. */
const TAG_NAME_STARTS = [
  ...new Set(
    DOCX_REVIEW_TAG_NAMES.flatMap((name) =>
      Array.from(
        { length: name.length - REVIEW_TAG_PREFIX.length + 1 },
        (_, letters) => name.slice(0, REVIEW_TAG_PREFIX.length + letters),
      ),
    ),
  ),
];

/**
 * `<` may be written as its JSON escape, itself escaped once per nesting. Only
 * the last backslash before it is matched: a run of them is read once.
 */
const SERIALIZED_TAG_PATTERN = new RegExp(
  `(?:<|\\\\u003[cC])\\\\*/?(?:${TAG_NAME_STARTS.join("|")})(?![a-z\\d-])`,
  "u",
);

/**
 * Whether a text, or JSON at any depth holding one, has a review tag: a whole
 * one, or the start of one where the text was cut.
 */
export const holdsReviewTag = (serialized: string): boolean =>
  serialized.includes(REVIEW_TAG_PREFIX) &&
  SERIALIZED_TAG_PATTERN.test(serialized);

export const docxReviewMarkupToSearchText = (text: string): string =>
  normalizeSearchWhitespace(
    unescapeDocxReviewText(stripDocxReviewMarkup(text)),
  );
