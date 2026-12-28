import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { SEARCH_PREVIEW_EXCERPT_MAX_LENGTH } from "@stll/api-contract/limits";
import {
  arabicNormalize,
  escapeRegExp,
  normalizeUnicode,
} from "@stll/text-normalize";

import { LIMITS } from "@/api/lib/limits";

export const SEARCH_PREVIEW_SOURCE_CHARACTER_LIMIT = 50_000;
export const SEARCH_PREVIEW_TITLE_CHARACTER_LIMIT = 1000;
export const SEARCH_PREVIEW_PASSAGE_OVERLAP = LIMITS.searchQueryMaxLength;

export type SearchPreviewPassage = {
  content: string;
  ordinal: number;
};

type PreviewPassageValueRowsOptions = {
  generation: string;
  leadingValues: SQL[];
  passages: readonly SearchPreviewPassage[];
  regconfig: SQL;
  useUnaccent: boolean;
};

const utf16EndForCodePoints = (
  text: string,
  start: number,
  codePointCount: number,
): number => {
  let end = start;
  let remaining = codePointCount;
  while (end < text.length && remaining > 0) {
    const codePoint = text.codePointAt(end);
    if (codePoint === undefined) {
      break;
    }
    end += codePoint > 0xff_ff ? 2 : 1;
    remaining -= 1;
  }
  return end;
};

const codePointLength = (text: string): number => {
  let count = 0;
  let index = 0;
  while (index < text.length) {
    const codePoint = text.codePointAt(index);
    if (codePoint === undefined) {
      break;
    }
    index += codePoint > 0xff_ff ? 2 : 1;
    count += 1;
  }
  return count;
};

export const buildSearchPreviewPassages = (
  title: string,
  body: string,
): SearchPreviewPassage[] => {
  const titleEnd = utf16EndForCodePoints(
    title,
    0,
    SEARCH_PREVIEW_TITLE_CHARACTER_LIMIT,
  );
  const titlePrefix = title.slice(0, titleEnd);
  const bodyCharacterLimit =
    SEARCH_PREVIEW_SOURCE_CHARACTER_LIMIT - codePointLength(titlePrefix) - 1;
  const passageStep = bodyCharacterLimit - SEARCH_PREVIEW_PASSAGE_OVERLAP;
  const passages: SearchPreviewPassage[] = [];
  let bodyStart = 0;
  let ordinal = 0;

  for (;;) {
    const bodyEnd = utf16EndForCodePoints(body, bodyStart, bodyCharacterLimit);
    passages.push({
      content: `${titlePrefix} ${body.slice(bodyStart, bodyEnd)}`,
      ordinal,
    });
    if (bodyEnd >= body.length) {
      return passages;
    }

    bodyStart = utf16EndForCodePoints(body, bodyStart, passageStep);
    ordinal += 1;
  }
};

const passageRecords = (passages: readonly SearchPreviewPassage[]): SQL =>
  sql`jsonb_to_recordset(${JSON.stringify(
    passages.map(({ content, ordinal }) => ({ ordinal, content })),
  )}::text::jsonb)`;

/**
 * The size of a passage cut from stored text at request time. Postgres parses
 * a passage whole, so its size is what one step of the search costs.
 */
export const STORED_TEXT_PASSAGE_CHARACTERS = 30_000;
/** The passages one preview may parse from the text's beginning on. */
export const STORED_TEXT_PASSAGE_LIMIT = 10;
/** How far back from its limit a passage may end to end with a sentence. */
const PASSAGE_BREAK_LOOKBACK = 2000;
/** How far back a passage's start moves to begin with a whole word. */
const WORD_LOOKBACK = 200;
/** What a passage may break after, best first; then after any white space. */
const PASSAGE_BREAKS = ["\n", ". "] as const;

const lastSpace = (text: string): number => text.search(/\s\S*$/u);

const wholeCharacterOffset = (text: string, offset: number): number => {
  // Read inside a surrogate pair, a code point is the pair's second half.
  const point = text.codePointAt(offset) ?? 0;
  return offset > 0 && point >= 0xdc_00 && point <= 0xdf_ff
    ? offset - 1
    : offset;
};

const wordStart = (text: string, offset: number): number => {
  const from = Math.max(0, offset - WORD_LOOKBACK);
  const space = lastSpace(text.slice(from, offset));
  return space === -1 ? wholeCharacterOffset(text, offset) : from + space + 1;
};

/** Where a passage that may reach `limit` ends: after a sentence or a word. */
export const passageEnd = (text: string, limit: number): number => {
  if (limit >= text.length) {
    return text.length;
  }
  const from = limit - PASSAGE_BREAK_LOOKBACK;
  const tail = text.slice(from, limit);
  for (const boundary of PASSAGE_BREAKS) {
    const at = tail.lastIndexOf(boundary);
    if (at !== -1) {
      return from + at + boundary.length;
    }
  }
  const space = lastSpace(tail);
  return space === -1 ? wholeCharacterOffset(text, limit) : from + space + 1;
};

/**
 * Where the text holds the excerpt, however either breaks its lines or
 * composes its accents. Both spellings are looked for in the text as it is,
 * so the position is one in that text.
 */
const excerptOffset = (text: string, excerpt: string): number | null => {
  const fragment = excerpt
    .split(/…|\.{3}/u)
    .map((part) => part.trim())
    .toSorted((left, right) => right.length - left.length)
    .at(0);
  if (fragment === undefined || fragment.length === 0) {
    return null;
  }
  const pattern = fragment
    .split(/\s+/u)
    .map((word) => {
      const spellings = new Set([
        word,
        normalizeUnicode(word, "NFC"),
        normalizeUnicode(word, "NFD"),
      ]);
      return `(?:${[...spellings].map((spelling) => escapeRegExp(spelling)).join("|")})`;
    })
    .join(String.raw`\s+`);
  const offset = text.search(new RegExp(pattern, "u"));
  return offset === -1 ? null : offset;
};

type StoredTextPassages = {
  passages: SearchPreviewPassage[];
  /** Whether the passages hold the whole text or only its beginning. */
  coverage: "beginning" | "whole";
};

type CutStoredTextPassagesOptions = {
  title: string;
  text: string;
  /** What the client says the search showed: untrusted, only looked up here. */
  excerpt?: string | undefined;
};

/**
 * Cuts stored text into the passages a preview searches, in the order it
 * searches them: the one around the search's own excerpt, then the text from
 * its beginning. Neighbours overlap by a query's length, so no phrase is lost
 * between two, and each opens with the title, as an indexed passage does.
 *
 * The excerpt's passage comes on top of the others and holds no title, so it
 * matches only where the text itself does: an excerpt that is wrong costs one
 * more passage and leaves the search of all the others as it was.
 */
export const cutStoredTextPassages = ({
  excerpt,
  text,
  title,
}: CutStoredTextPassagesOptions): StoredTextPassages => {
  const titleEnd = wholeCharacterOffset(
    title,
    SEARCH_PREVIEW_TITLE_CHARACTER_LIMIT,
  );
  const heading = `${title.slice(0, titleEnd)} `;
  const size = STORED_TEXT_PASSAGE_CHARACTERS - heading.length;
  const contents: string[] = [];
  let end = 0;
  while (contents.length < STORED_TEXT_PASSAGE_LIMIT) {
    const start =
      end === 0 ? 0 : wordStart(text, end - SEARCH_PREVIEW_PASSAGE_OVERLAP);
    end = passageEnd(text, start + size);
    contents.push(`${heading}${text.slice(start, end)}`);
    if (end >= text.length) {
      break;
    }
  }

  const excerptAt = excerpt === undefined ? null : excerptOffset(text, excerpt);
  // An excerpt the first passage surely holds needs none of its own.
  const surelyInFirst =
    size - PASSAGE_BREAK_LOOKBACK - SEARCH_PREVIEW_EXCERPT_MAX_LENGTH;
  if (excerptAt !== null && excerptAt > surelyInFirst) {
    const start = wordStart(text, excerptAt - Math.floor(size / 2));
    contents.unshift(text.slice(start, passageEnd(text, start + size)));
  }
  return {
    passages: contents.map((content, ordinal) => ({ content, ordinal })),
    coverage: end < text.length ? "beginning" : "whole",
  };
};

type StoredTextPassageJoinOptions = {
  locatorTsQuery: SQL;
  passages: readonly SearchPreviewPassage[];
};

/**
 * The first passage that matches the locator query, or no row, as its ordinal
 * and its index-normalized text. Passages are parsed as the locator query is
 * (`buildSearchPreviewLocatorTsQuery`: 'simple', unaccented), whatever the
 * text's language, so a word the reader typed is found as it was typed. The
 * folding `arabic_normalize` does in SQL
 * for an indexed passage is done here by its mirror: in Postgres it costs
 * several times the parsing it prepares. `OFFSET 0` keeps the match above the
 * sort, so passages are parsed one by one and the search ends with the first
 * match.
 */
export const storedTextPassageJoin = ({
  locatorTsQuery,
  passages,
}: StoredTextPassageJoinOptions): SQL => sql`
  CROSS JOIN LATERAL (
    SELECT ordered_passage.ordinal, normalized_passage.content
    FROM (
      SELECT passage.ordinal, passage.content
      FROM ${passageRecords(
        passages.map(({ content, ordinal }) => ({
          ordinal,
          content: arabicNormalize(content),
        })),
      )} AS passage(ordinal integer, content text)
      ORDER BY passage.ordinal
      OFFSET 0
    ) ordered_passage
    CROSS JOIN LATERAL (
      SELECT unaccent(ordered_passage.content) AS content
      OFFSET 0
    ) normalized_passage
    WHERE to_tsvector('simple', normalized_passage.content)
      @@ ${locatorTsQuery}
    LIMIT 1
  ) preview_passage
`;

export const buildSearchPreviewPassageSelect = ({
  generation,
  leadingValues,
  passages,
  regconfig,
  useUnaccent,
}: PreviewPassageValueRowsOptions): SQL => {
  const normalized = useUnaccent
    ? sql`unaccent(arabic_normalize(p.content))`
    : sql`arabic_normalize(p.content)`;
  return sql`SELECT
    ${sql.join(leadingValues, sql`, `)},
    ${generation}::uuid,
    p.ordinal,
    p.content,
    to_tsvector(${regconfig}::regconfig, ${normalized})
  FROM ${passageRecords(passages)} AS p(ordinal integer, content text)`;
};
