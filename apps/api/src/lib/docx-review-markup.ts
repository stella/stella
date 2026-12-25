const DOCX_REVIEW_INSERT_TAG = "review-insert";
const DOCX_REVIEW_DELETE_TAG = "review-delete";
const DOCX_REVIEW_COMMENT_TAG = "review-comment";
const DOCX_REVIEW_INSERT_CLOSE = `</${DOCX_REVIEW_INSERT_TAG}>`;
const DOCX_REVIEW_DELETE_CLOSE = `</${DOCX_REVIEW_DELETE_TAG}>`;
const DOCX_REVIEW_COMMENT_CLOSE = `</${DOCX_REVIEW_COMMENT_TAG}>`;
const DOCX_REVIEW_TAG_NAMES = [
  DOCX_REVIEW_INSERT_TAG,
  DOCX_REVIEW_DELETE_TAG,
  DOCX_REVIEW_COMMENT_TAG,
] as const;

type DocxReviewMetadata = {
  author?: string;
  initials?: string;
  date?: string;
  status?: "open" | "resolved";
  thread?: "root" | "reply";
};

type RenderDocxReviewMarkupOptions = {
  contentKind?: "markup" | "text";
  metadata?: DocxReviewMetadata;
  text: string;
};

export const DOCX_REVIEW_MARKUP_EXAMPLES = {
  insertion: `<${DOCX_REVIEW_INSERT_TAG} author="AUTHOR" initials="AU" date="2026-05-07">inserted text${DOCX_REVIEW_INSERT_CLOSE}`,
  deletion: `<${DOCX_REVIEW_DELETE_TAG} author="AUTHOR" initials="AU" date="2026-05-07">deleted text${DOCX_REVIEW_DELETE_CLOSE}`,
  comment: `<${DOCX_REVIEW_COMMENT_TAG} author="AUTHOR" initials="AU" date="2026-05-07" status="open">comment text${DOCX_REVIEW_COMMENT_CLOSE}`,
} as const;

const escapeReviewAttribute = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const DOCX_REVIEW_TAG_TEXT_PATTERN = new RegExp(
  `</?(?:${DOCX_REVIEW_TAG_NAMES.join("|")})(?=\\s|>)`,
  "gu",
);

const escapeDocxReviewText = (value: string): string =>
  value.replaceAll(DOCX_REVIEW_TAG_TEXT_PATTERN, (tag) =>
    tag.replaceAll("<", "&lt;"),
  );

const unescapeDocxReviewText = (value: string): string =>
  value
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");

const normalizeReviewDate = (value: string | undefined): string | undefined => {
  if (!value) {
    return undefined;
  }

  const trimmed = value.trim();
  return /^\d{4}-\d{2}-\d{2}/u.test(trimmed) ? trimmed.slice(0, 10) : trimmed;
};

const renderMetadataAttributes = (metadata: DocxReviewMetadata): string => {
  const attributes: string[] = [];
  const date = normalizeReviewDate(metadata.date);
  const entries: [string, string | undefined][] = [
    ["author", metadata.author],
    ["initials", metadata.initials],
    ["date", date],
    ["status", metadata.status],
    ["thread", metadata.thread],
  ];

  for (const [name, value] of entries) {
    if (!value) {
      continue;
    }
    attributes.push(`${name}="${escapeReviewAttribute(value)}"`);
  }

  return attributes.length === 0 ? "" : ` ${attributes.join(" ")}`;
};

export const renderDocxInsertionMarkup = ({
  contentKind = "text",
  text,
  metadata = {},
}: RenderDocxReviewMarkupOptions): string =>
  `<${DOCX_REVIEW_INSERT_TAG}${renderMetadataAttributes(metadata)}>${contentKind === "markup" ? text : escapeDocxReviewText(text)}${DOCX_REVIEW_INSERT_CLOSE}`;

export const renderDocxDeletionMarkup = ({
  contentKind = "text",
  text,
  metadata = {},
}: RenderDocxReviewMarkupOptions): string =>
  `<${DOCX_REVIEW_DELETE_TAG}${renderMetadataAttributes(metadata)}>${contentKind === "markup" ? text : escapeDocxReviewText(text)}${DOCX_REVIEW_DELETE_CLOSE}`;

export const renderDocxCommentMarkup = ({
  contentKind = "text",
  text,
  metadata = {},
}: RenderDocxReviewMarkupOptions): string =>
  `<${DOCX_REVIEW_COMMENT_TAG}${renderMetadataAttributes(metadata)}>${contentKind === "markup" ? text : escapeDocxReviewText(text)}${DOCX_REVIEW_COMMENT_CLOSE}`;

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
