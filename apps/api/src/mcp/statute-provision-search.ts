import { panic, Result } from "better-result";
import * as v from "valibot";

import { headingPathsByAnchor } from "@stll/legal-ast";
import type { Block } from "@stll/legal-ast/document-ast";
import {
  corpusTokens,
  corpusTokenSpans,
  normalizeCorpusText,
} from "@stll/legal-morphology/corpus-tokens";
import { documentTermMatcher } from "@stll/legal-morphology/term-matcher";
import { createSha256 } from "@stll/sha256/bun";

/**
 * A `query` inside one consolidation: which provisions hold a phrase, and
 * where each sits in the act's structure.
 *
 * The act-level search finds the act; this finds every provision of it that
 * uses a term, so a rule's counterpart in another part of the act (the same
 * institution regulated separately for each company form) is found by its
 * wording rather than by knowing its number.
 */

/** A heading and the blocks printed under it until the next heading. */
type ProvisionUnit = {
  anchor: string;
  heading: string | null;
  blocks: Block[];
};

/**
 * The act cut at its headings. Wording printed before the first heading is
 * a unit of its own, addressed by its first block.
 */
const provisionUnits = (blocks: readonly Block[]): ProvisionUnit[] => {
  const units: ProvisionUnit[] = [];
  for (const block of blocks) {
    const current = units.at(-1);
    if (block.type === "heading" || current === undefined) {
      units.push({
        anchor: block.anchorId,
        heading: block.type === "heading" ? block.plainText : null,
        blocks: [block],
      });
    } else {
      current.blocks.push(block);
    }
  }
  return units;
};

type PhraseHits = { count: number; start: number; end: number };

/**
 * Where `phrase` (terms, already compared form) occurs in `text` as
 * consecutive words: how often, and the first occurrence's offsets into the
 * NFC form of `text`. Null when it does not occur.
 */
const phraseHits = (
  text: string,
  phrase: readonly string[],
  termOf: (token: string) => string,
): PhraseHits | null => {
  const spans = corpusTokenSpans(text);
  const terms = spans.map(({ value }) => termOf(value));
  let first: PhraseHits | null = null;
  let count = 0;
  for (let index = 0; index + phrase.length <= terms.length; index += 1) {
    if (phrase.every((term, offset) => terms[index + offset] === term)) {
      count += 1;
      if (first === null) {
        const start = spans[index]?.start ?? panic("A hit starts on a token");
        const end =
          spans[index + phrase.length - 1]?.end ??
          panic("A hit ends on a token");
        first = { count: 0, start, end };
      }
    }
  }
  return first === null ? null : { ...first, count };
};

const MAX_BMP_CODE_POINT = 0xff_ff;
const isLowSurrogate = (code: number): boolean =>
  code >= 0xdc_00 && code <= 0xdf_ff;

/**
 * At most `chars` characters of `text` around the hit at `start`..`end`,
 * cut on whitespace where it can be, whitespace collapsed, and an ellipsis
 * where the snippet stops short of the text.
 */
const snippetAround = ({
  chars,
  end,
  start,
  text,
}: {
  chars: number;
  end: number;
  start: number;
  text: string;
}): string => {
  const normalized = normalizeCorpusText(text);
  let from = Math.max(0, start - Math.floor(chars / 3));
  let to = Math.min(normalized.length, from + chars);
  from = Math.max(0, Math.min(from, to - chars));
  if (from > 0) {
    const space = normalized.slice(from, start).search(/\s/u);
    if (space !== -1) {
      from += space + 1;
    }
  }
  if (to < normalized.length) {
    const space = normalized.slice(end, to).search(/\s\S*$/u);
    if (space !== -1) {
      to = end + space;
    }
  }
  // A cut that found no whitespace may fall inside a surrogate pair: at a
  // pair's second half `codePointAt` reads that half alone, and at a pair's
  // first half it reads the whole supplementary character.
  if (from > 0 && isLowSurrogate(normalized.codePointAt(from) ?? 0)) {
    from += 1;
  }
  if (
    to < normalized.length &&
    (normalized.codePointAt(to - 1) ?? 0) > MAX_BMP_CODE_POINT
  ) {
    to -= 1;
  }
  const body = normalized.slice(from, to).replaceAll(/\s+/gu, " ").trim();
  return `${from > 0 ? "… " : ""}${body}${to < normalized.length ? " …" : ""}`;
};

type StatuteProvisionMatch = {
  /** The provision's heading anchor, as read_statute_provisions takes it. */
  anchor: string;
  /** The provision's own heading, verbatim; null for wording before any. */
  heading: string | null;
  /** Verbatim titles of the headings enclosing it, outermost first. */
  headingPath: string[];
  /** How often the phrase occurs in the provision. */
  hitCount: number;
  /** Wording around the first occurrence. */
  snippet: string;
};

type StatuteProvisionSearch = {
  /** Provisions in the whole consolidation that hold the phrase. */
  hitCount: number;
  provisions: StatuteProvisionMatch[];
  /** Position to resume after, while matches remain past this answer. */
  nextAfter: number | null;
};

type SearchStatuteProvisionsOptions = {
  /** Resume past this 1-based unit position; a cursor's half of the query. */
  after: number;
  blocks: readonly Block[];
  language: string;
  limit: number;
  query: string;
  snippetChars: number;
};

/**
 * The provisions holding every word of `query` as one phrase, the words
 * consecutive and each compared in any inflection, in document order. A
 * provision is a heading and the wording under it until the next heading,
 * so a phrase in a section's title finds that section.
 */
export const searchStatuteProvisions = ({
  after,
  blocks,
  language,
  limit,
  query,
  snippetChars,
}: SearchStatuteProvisionsOptions): StatuteProvisionSearch => {
  const termOf = documentTermMatcher(language);
  const phrase = corpusTokens(query).map(termOf);
  if (phrase.length === 0) {
    return panic("A statute query must carry a word");
  }
  const paths = headingPathsByAnchor(blocks);
  const matches = provisionUnits(blocks).flatMap((unit, index) => {
    const hits = unit.blocks.flatMap((block) => {
      const found = phraseHits(block.plainText, phrase, termOf);
      return found === null ? [] : [{ block, found }];
    });
    if (hits.length === 0) {
      return [];
    }
    // The heading names the provision; the wording under it says more.
    const shown =
      hits.find(({ block }) => block.type !== "heading") ??
      hits.at(0) ??
      panic("A matched provision has a hit");
    return [
      {
        position: index + 1,
        match: {
          anchor: unit.anchor,
          heading: unit.heading,
          headingPath: (
            paths.get(unit.anchor) ??
            panic("headingPathsByAnchor maps every block anchor")
          ).map(({ title }) => title),
          hitCount: hits.reduce((sum, { found }) => sum + found.count, 0),
          snippet: snippetAround({
            chars: snippetChars,
            end: shown.found.end,
            start: shown.found.start,
            text: shown.block.plainText,
          }),
        },
      },
    ];
  });
  const remaining = matches.filter(({ position }) => position > after);
  const page = remaining.slice(0, limit);
  return {
    hitCount: matches.length,
    provisions: page.map(({ match }) => match),
    nextAfter:
      remaining.length > page.length ? (page.at(-1)?.position ?? null) : null,
  };
};

// --- matches cursor ---------------------------------------------------------

const CURSOR_BINDING_CHARS = 12;

const cursorSchema = v.tuple([v.pipe(v.number(), v.integer()), v.string()]);

type StatuteQueryCursorScope = { documentId: string; query: string };

const cursorBinding = ({ documentId, query }: StatuteQueryCursorScope) =>
  createSha256()
    .update(JSON.stringify([documentId, query]))
    .digest("base64url")
    .slice(0, CURSOR_BINDING_CHARS);

/** Continues after unit `after`, for the same consolidation and query only. */
export const encodeStatuteQueryCursor = ({
  after,
  ...scope
}: StatuteQueryCursorScope & { after: number }): string =>
  Buffer.from(JSON.stringify([after, cursorBinding(scope)])).toString(
    "base64url",
  );

/** The position a cursor resumes after, or null when it is not this query's. */
export const decodeStatuteQueryCursor = ({
  cursor,
  ...scope
}: StatuteQueryCursorScope & { cursor: string }): number | null => {
  const raw = Result.try((): unknown =>
    JSON.parse(Buffer.from(cursor, "base64url").toString()),
  );
  if (Result.isError(raw)) {
    return null;
  }
  const parsed = v.safeParse(cursorSchema, raw.value);
  if (!parsed.success) {
    return null;
  }
  const [after, binding] = parsed.output;
  return binding === cursorBinding(scope) ? after : null;
};
