import { panic, Result } from "better-result";
import * as v from "valibot";

import { pushEach } from "@stll/collections";
import type { Block, HeadingBlock } from "@stll/legal-ast/document-ast";
import { lawBlockText, placeGaps } from "@stll/legal-ast/text-gap";
import type { PlacedGap } from "@stll/legal-ast/text-gap";
import {
  corpusTokens,
  corpusTokenSpans,
  normalizeCorpusText,
} from "@stll/legal-morphology/corpus-tokens";
import { documentTermMatcher } from "@stll/legal-morphology/term-matcher";
import { createSha256 } from "@stll/sha256/bun";
import { numericIndicesWithOffsets } from "@stll/text-normalize";

import { splitAtHeadings } from "@/api/lib/legal-search/statute-figure-note";
import {
  servedBlockText,
  windowWithGaps,
} from "@/api/lib/legal-search/statute-text-gaps";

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
  heading: HeadingBlock | null;
  blocks: Block[];
};

/**
 * The act cut at its headings. Wording printed before the first heading is
 * a unit of its own, addressed by its first block.
 */
const provisionUnits = (blocks: readonly Block[]): ProvisionUnit[] =>
  splitAtHeadings(blocks).map((unit) => {
    const first = unit.at(0) ?? panic("A provision unit holds a block");
    return {
      anchor: first.anchorId,
      heading: first.type === "heading" ? first : null,
      blocks: unit,
    };
  });

/** Enclosing heading blocks for each block, outermost first, excluding itself. */
const enclosingHeadingsByBlock = (
  blocks: readonly Block[],
): ReadonlyMap<Block, readonly HeadingBlock[]> => {
  const paths = new Map<Block, readonly HeadingBlock[]>();
  const stack: HeadingBlock[] = [];
  let current: readonly HeadingBlock[] = [];
  for (const block of blocks) {
    if (block.type !== "heading") {
      paths.set(block, current);
      continue;
    }
    const previousDepth = stack.length;
    while ((stack.at(-1)?.level ?? 0) >= block.level) {
      stack.pop();
    }
    if (stack.length !== previousDepth) {
      current = [...stack];
    }
    paths.set(block, current);
    stack.push(block);
    current = [...stack];
  }
  return paths;
};

type PhraseHits = { count: number; start: number; end: number };

/**
 * Where `phrase` (terms, already compared form) occurs in `text` as
 * consecutive words: how often, and the first occurrence's offsets into the
 * NFC form of `text`. Words on either side of a place where others are missing
 * are not consecutive. Null when it does not occur.
 */
const phraseHits = (
  block: Block,
  phrase: readonly string[],
  termOf: (token: string) => string,
): PhraseHits | null => {
  const { text } = lawBlockText(block);
  const normalized = normalizeCorpusText(text);
  const folded = numericIndicesWithOffsets(normalized);
  const spans = corpusTokenSpans(folded.text);
  const { gaps } = placeGaps(normalized, [block]);
  const terms = spans.map(({ value }) => termOf(value));
  let first: PhraseHits | null = null;
  let count = 0;
  for (let index = 0; index + phrase.length <= terms.length; index += 1) {
    if (!phrase.every((term, offset) => terms[index + offset] === term)) {
      continue;
    }
    const foldedStart = spans[index]?.start ?? panic("A hit starts on a token");
    const foldedEnd =
      spans[index + phrase.length - 1]?.end ?? panic("A hit ends on a token");
    // Snippets and gap locations still address the printed characters.
    const start = folded.original(foldedStart);
    const end = folded.original(foldedEnd - 1) + 1;
    if (gaps.some(({ at }) => at >= start && at < end)) {
      continue;
    }
    count += 1;
    first ??= { count: 0, start, end };
  }
  return first === null ? null : { ...first, count };
};

const MAX_BMP_CODE_POINT = 0xff_ff;
const isLowSurrogate = (code: number): boolean =>
  code >= 0xdc_00 && code <= 0xdf_ff;

/** Wording around a hit, and the block's gaps inside and outside of it. */
type Snippet = {
  text: string;
  here: readonly PlacedGap[];
  elsewhere: readonly PlacedGap[];
};

/**
 * At most `chars` characters of the block's text around the hit at
 * `start`..`end`, cut on whitespace where it can be, whitespace collapsed, and
 * an ellipsis where the snippet stops short of the text.
 */
const snippetAround = ({
  block,
  chars,
  end,
  start,
}: {
  block: Block;
  chars: number;
  end: number;
  start: number;
}): Snippet => {
  const marked = placeGaps(normalizeCorpusText(lawBlockText(block).text), [
    block,
  ]);
  const normalized = marked.text;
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
  const { elsewhere, here, text } = windowWithGaps(marked, {
    start: from,
    text: normalized.slice(from, to),
  });
  const body = text.replaceAll(/\s+/gu, " ").trim();
  return {
    text: `${from > 0 ? "… " : ""}${body}${to < normalized.length ? " …" : ""}`,
    here,
    elsewhere,
  };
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
  /** Where the act lacks words: in the snippets of this answer, or elsewhere. */
  gaps: { here: readonly PlacedGap[]; elsewhere: readonly PlacedGap[] };
  /** Each provision of this answer, whole, and the headings enclosing it. */
  shownBlocks: readonly (readonly Block[])[];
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
  const phrase = corpusTokens(
    numericIndicesWithOffsets(normalizeCorpusText(query)).text,
  ).map(termOf);
  if (phrase.length === 0) {
    return panic("A statute query must carry a word");
  }
  const paths = enclosingHeadingsByBlock(blocks);
  const matches = provisionUnits(blocks).flatMap((unit, index) => {
    const hits = unit.blocks.flatMap((block) => {
      const found = phraseHits(block, phrase, termOf);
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
    const snippet = snippetAround({
      block: shown.block,
      chars: snippetChars,
      end: shown.found.end,
      start: shown.found.start,
    });
    const first =
      unit.blocks.at(0) ?? panic("A provision unit holds at least one block");
    const path =
      paths.get(first) ?? panic("enclosingHeadingsByBlock maps every block");
    return [
      {
        position: index + 1,
        shown: { block: shown.block, snippet },
        blocks: [...path, ...unit.blocks],
        headingBlocks: [
          ...path,
          ...(unit.heading === null ? [] : [unit.heading]),
        ],
        match: {
          anchor: unit.anchor,
          heading: unit.heading === null ? null : servedBlockText(unit.heading),
          headingPath: path.map((heading) => servedBlockText(heading)),
          hitCount: hits.reduce((sum, { found }) => sum + found.count, 0),
          snippet: snippet.text,
        },
      },
    ];
  });
  const remaining = matches.filter(({ position }) => position > after);
  const page = remaining.slice(0, limit);
  const shownHeadings = new Set<Block>(
    page.flatMap(({ headingBlocks }) => headingBlocks),
  );
  // A block is shown at most once: its unit is matched once.
  const snippets = new Map(
    page.map(({ shown }) => [shown.block, shown.snippet]),
  );
  const here: PlacedGap[] = [];
  const elsewhere: PlacedGap[] = [];
  for (const block of blocks) {
    if (shownHeadings.has(block)) {
      pushEach(here, lawBlockText(block).gaps);
      continue;
    }
    const snippet = snippets.get(block);
    if (snippet === undefined) {
      pushEach(elsewhere, lawBlockText(block).gaps);
    } else {
      pushEach(here, snippet.here);
      pushEach(elsewhere, snippet.elsewhere);
    }
  }
  return {
    gaps: { here, elsewhere },
    hitCount: matches.length,
    provisions: page.map(({ match }) => match),
    shownBlocks: page.map(({ blocks: whole }) => whole),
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
