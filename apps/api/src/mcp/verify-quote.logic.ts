import { panic } from "better-result";

import { letterSpacingJoins, normalizeNumericIndices } from "@stll/text-normalize";

import { LIMITS } from "@/api/lib/limits";

import { decisionBlockDeepLink } from "./case-law-decision-link";
import type { LocatedDecisionBlock } from "./case-law-decision-outline";

export const QUOTE_FUZZY_THRESHOLD = 0.75;

const normalizeChunk = (raw: string): string => {
  if (/^č\.\s*j\.$/u.test(raw)) {
    return "č. j.";
  }
  if (raw === "\u00ad" || /^-[ \t]*\r?\n/u.test(raw)) {
    return "";
  }
  if (/^\s/u.test(raw)) {
    return " ";
  }
  if (/^[„“”«»]$/u.test(raw)) {
    return '"';
  }
  if (/^[‚‘’]$/u.test(raw)) {
    return "'";
  }
  if (/^[‐‑‒–—−]$/u.test(raw)) {
    return "-";
  }
  return raw;
};

type QuoteReading = "emphasis" | "printed";

/**
 * Offsets address UTF-16 code units in the original served text. A raised
 * index after a digit reads as the served text delimits it: "505⁹" is "505^9".
 */
export const normalizeQuote = (
  source: string,
  reading: QuoteReading = "emphasis",
) => {
  const joins =
    reading === "emphasis" ? new Set(letterSpacingJoins(source)) : undefined;
  const characters: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  for (const match of source.matchAll(
    /č\.\s*j\.|(?<=\p{L})-[ \t]*\r?\n[ \t]*(?=\p{L})|\u00ad|\s+|[„“”«»]|[‚‘’]|[‐‑‒–—−]|(?<=\p{Nd})(?<index>[⁰¹²³⁴⁵⁶⁷⁸⁹]+)(?![⁰¹²³⁴⁵⁶⁷⁸⁹\p{Nd}])|./gsu,
  )) {
    if (joins?.has(match.index)) {
      continue;
    }
    const raw = match[0];
    const { index: raisedIndex } = match.groups ?? {};
    const value =
      raisedIndex === undefined
        ? normalizeChunk(raw)
        : normalizeNumericIndices(`0${raw}`).slice(1);
    const docketSpacing = /^č\.\s*j\.$/u.test(raw);
    if (value === " " && characters.at(-1) === " ") {
      ends[ends.length - 1] = match.index + raw.length;
      continue;
    }
    for (let index = 0; index < value.length; index += 1) {
      characters.push(value[index] ?? panic("Normalized character exists"));
      const local =
        docketSpacing && index >= 3 ? raw.indexOf("j") + index - 3 : index;
      const localEnd =
        docketSpacing && index === 2 ? raw.indexOf("j") : local + 1;
      starts.push(match.index + (value === raw || docketSpacing ? local : 0));
      ends.push(
        match.index + (value === raw || docketSpacing ? localEnd : raw.length),
      );
    }
  }
  return { text: characters.join(""), starts, ends };
};

/**
 * An ellipsis splits the quote; empty pieces go. A leading or trailing ellipsis
 * only marks that the quote was cut, which is how a lawyer quotes a passage, so
 * it claims no text and leaves nothing to verify.
 */
export const rawQuoteSegments = (text: string) =>
  text
    .split(/\[\s*(?:\.{3}|…)\s*\]|\(\s*(?:\.{3}|…)\s*\)|\.{3}|…/u)
    .map((segment) => segment.trim())
    .filter((segment) => normalizeQuote(segment).text.trim().length > 0);

const quoteSegments = (text: string) =>
  rawQuoteSegments(text).map((segment) => normalizeQuote(segment).text.trim());

const tokensOf = (text: string) =>
  [
    ...text.matchAll(
      /[\p{L}\p{N}\p{M}]+(?:(?<=\p{Nd})\^\p{Nd}[\p{L}\p{N}\p{M}]*)?|[^\s]/gu,
    ),
  ].map((match) => ({
    text: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));

export const quoteInputWithinBudget = (text: string) => {
  // The schema runs this after its length check whatever that check found, so
  // an oversized body must not reach the normalization below.
  if (text.length > LIMITS.caseLawQuoteMaxChars) {
    return false;
  }
  const segments = quoteSegments(text);
  return (
    segments.length > 0 &&
    segments.length <= LIMITS.caseLawQuoteMaxSegments &&
    segments.reduce((total, segment) => total + tokensOf(segment).length, 0) <=
      LIMITS.caseLawQuoteMaxTokens
  );
};

type Span = { start: number; end: number };

// A neighbour may be a surrogate pair, beside the caret that ties a raised
// index to its number: "505^9" is one word, not "505".
const NEIGHBOUR_UNITS = 3;
const ENDS_IN_WORD = /[\p{L}\p{N}\p{M}]$/u;
const STARTS_IN_WORD = /^[\p{L}\p{N}\p{M}]/u;
const ENDS_IN_NUMBER = /\p{Nd}$/u;
const STARTS_IN_NUMBER = /^\p{Nd}/u;
const ENDS_IN_OPEN_INDEX = /\p{Nd}\^$/u;
const STARTS_IN_INDEX = /^\^\p{Nd}/u;

/** Whether the border between `left` and `right` lies inside one word. */
const cutsWord = (left: string, right: string) =>
  (ENDS_IN_WORD.test(left) && STARTS_IN_WORD.test(right)) ||
  (ENDS_IN_NUMBER.test(left) && STARTS_IN_INDEX.test(right)) ||
  (ENDS_IN_OPEN_INDEX.test(left) && STARTS_IN_NUMBER.test(right));

const isWordEdge = (text: string, border: number) =>
  !cutsWord(
    text.slice(Math.max(0, border - NEIGHBOUR_UNITS), border),
    text.slice(border, border + NEIGHBOUR_UNITS),
  );

/**
 * Whether a match stops at the edges of the words it quotes. Without this, `ne`
 * would verify inside `nesplnil`, confirming a word the decision does not use.
 */
const endsOnWordEdges = (text: string, { start, end }: Span) =>
  isWordEdge(text, start) && isWordEdge(text, end);

const exactSpans = (text: string, query: string): Span[] => {
  const spans: Span[] = [];
  let offset = 0;
  while (offset <= text.length - query.length) {
    const start = text.indexOf(query, offset);
    if (start === -1) {
      break;
    }
    const span = { start, end: start + query.length };
    if (endsOnWordEdges(text, span)) {
      spans.push(span);
    }
    offset = start + 1;
  }
  return spans;
};

const BLANK = /\s/u;
/**
 * The text without the gaps between its words, with the place of every kept
 * code unit. A gap between a digit and a digit or letter stays: "12 3" and
 * "1 23" are different numbers, and "5 a" is not "5a". Beside a sign ("§ 5",
 * "§5") it is a gap like any other.
 */
const withoutWordGaps = (text: string) => {
  const kept: string[] = [];
  const places: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const character = text.charAt(index);
    if (BLANK.test(character)) {
      const before = text.slice(Math.max(0, index - 2), index);
      const after = text.slice(index + 1, index + 3);
      const partsNumber =
        (ENDS_IN_NUMBER.test(before) && STARTS_IN_WORD.test(after)) ||
        (ENDS_IN_WORD.test(before) && STARTS_IN_NUMBER.test(after));
      if (!partsNumber) {
        continue;
      }
    }
    kept.push(character);
    places.push(index);
  }
  return { text: kept.join(""), places };
};

/**
 * The first place, for every query in order, where the text holds its letters
 * with other gaps between them; null when one of them has none.
 */
const gapOnlySpans = (
  text: string,
  queries: readonly string[],
): Span[] | null => {
  const squeezed = withoutWordGaps(text);
  const startOf = (at: number) =>
    squeezed.places[at] ?? panic("Gap match lies in the text");
  const spans: Span[] = [];
  let from = 0;
  for (const query of queries) {
    const letters = withoutWordGaps(query).text;
    let found: Span | null = null;
    let at = squeezed.text.indexOf(letters, from);
    while (at !== -1) {
      const span = {
        start: startOf(at),
        end: startOf(at + letters.length - 1) + 1,
      };
      if (endsOnWordEdges(text, span)) {
        found = span;
        break;
      }
      // Only the start of a word can open a match: skip the rest of this one.
      at += 1;
      while (at < squeezed.text.length && !isWordEdge(text, startOf(at))) {
        at += 1;
      }
      at = squeezed.text.indexOf(letters, at);
    }
    if (found === null) {
      return null;
    }
    spans.push(found);
    from = at + letters.length;
  }
  return spans;
};

/** Remove occurrences that cannot participate in any ordered segment chain. */
const orderedSpans = (segments: Span[][]): Span[][] | null => {
  let earliestEnd = 0;
  const forward: Span[][] = [];
  for (const occurrences of segments) {
    const minimumEnd = earliestEnd;
    const eligible = occurrences.filter(({ start }) => start >= minimumEnd);
    const first = eligible.at(0);
    if (first === undefined) {
      return null;
    }
    forward.push(eligible);
    earliestEnd = first.end;
  }
  let latestStart = Infinity;
  const backward: Span[][] = [];
  for (const occurrences of forward.toReversed()) {
    const maximumStart = latestStart;
    const eligible = occurrences.filter(({ end }) => end <= maximumStart);
    latestStart =
      eligible.at(-1)?.start ??
      panic("Forward chain remains possible backward");
    backward.push(eligible);
  }
  return backward.toReversed();
};

// Direction is stored passage -> supplied quote: removed means dropped by the quote.
const wordDifferences = (passage: string[], quote: string[]) =>
  Bun.diff.arrays(passage, quote).map((change) => {
    if (change.added) {
      return { type: "added" as const, words: change.value };
    }
    if (change.removed) {
      return { type: "dropped" as const, words: change.value };
    }
    return { type: "equal" as const, words: change.value };
  });

/** Semiglobal token edit distance: free document prefix, bounded query width. */
const closestSpan = (text: string, query: string) => {
  const document = tokensOf(text);
  const quote = tokensOf(query).map(({ text: word }) => word);
  const width = quote.length;
  let previous = Array.from({ length: width + 1 }, (_, index) => index);
  let previousStarts = Array.from({ length: width + 1 }, () => 0);
  let best = { distance: Infinity, start: 0, end: 0 };
  for (const [index, token] of document.entries()) {
    const current = [0];
    const starts = [index + 1];
    for (let column = 1; column <= width; column += 1) {
      const substitution =
        (previous[column - 1] ?? panic("DP cell exists")) +
        (quote[column - 1] === token.text ? 0 : 1);
      const insertion = (previous[column] ?? panic("DP cell exists")) + 1;
      const deletion = (current[column - 1] ?? panic("DP cell exists")) + 1;
      const cost = Math.min(substitution, insertion, deletion);
      current.push(cost);
      let alignmentStart = starts[column - 1];
      if (cost === substitution) {
        alignmentStart = previousStarts[column - 1];
      } else if (cost === insertion) {
        alignmentStart = previousStarts[column];
      }
      starts.push(alignmentStart ?? panic("DP start exists"));
    }
    const distance = current[width] ?? panic("Query column exists");
    const start = starts[width] ?? panic("Query start exists");
    if (start <= index && distance < best.distance) {
      best = { distance, start, end: index + 1 };
    }
    previous = current;
    previousStarts = starts;
  }
  const first = document.at(best.start);
  const last = document.at(best.end - 1);
  if (first === undefined || last === undefined) {
    return null;
  }
  const passageWords = document
    .slice(best.start, best.end)
    .map(({ text: word }) => word);
  return {
    start: first.start,
    end: last.end,
    similarity: Math.max(
      0,
      1 - best.distance / Math.max(width, passageWords.length),
    ),
    differences: wordDifferences(passageWords, quote),
  };
};

const ONLY_GAPS_DIFFER_NOTE =
  "The stored text has the same letters; only the gaps between words differ. This does not verify the quote: compare both texts with the publisher's page.";

type VerifyQuoteOptions = {
  text: string;
  quote: string;
  located: readonly LocatedDecisionBlock[];
  url: string | null;
  startOffset?: number;
  positionOffset?: number;
  otherEdition?: string | null;
};
export const verifyQuote = ({
  text,
  quote,
  located,
  url,
  startOffset = 0,
  positionOffset = 0,
  otherEdition = null,
}: VerifyQuoteOptions) => {
  if (!quoteInputWithinBudget(quote)) {
    return panic("Quote must pass the shared input schema");
  }
  const raw = rawQuoteSegments(quote);
  const read = (reading: QuoteReading) => {
    const normalized = normalizeQuote(text, reading);
    const queries = raw.map((segment) =>
      normalizeQuote(segment, reading).text.trim(),
    );
    const originalSpan = ({ start, end }: Span) => ({
      start: normalized.starts[start] ?? panic("Match starts in stored text"),
      end: normalized.ends[end - 1] ?? panic("Match ends in stored text"),
    });
    const exact = orderedSpans(
      queries.map((query, index) => {
        const printed = raw.at(index) ?? panic("Raw segment exists");
        const spans = new Map<string, Span>();
        // A literal copy remains exact even at a line-end hyphen.
        for (const span of [
          ...exactSpans(normalized.text, query).map(originalSpan),
          ...exactSpans(text, printed),
        ]) {
          spans.set(`${span.start}:${span.end}`, span);
        }
        return [...spans.values()].toSorted(
          (left, right) => left.start - right.start || left.end - right.end,
        );
      }),
    );
    return { normalized, queries, originalSpan, exact };
  };
  const primary = read("emphasis");
  // Retry the entire chain on one axis. A word cut from a paragraph
  // can look like a heading when read in isolation.
  const match = primary.exact === null ? read("printed") : primary;
  const locate = ({ start: originalStart, end: originalEnd }: Span) => {
    let low = 0;
    let high = located.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const block = located.at(middle) ?? panic("Located block exists");
      if (block.end <= originalStart) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    const paragraphs = [];
    for (let index = low; index < located.length; index += 1) {
      const block = located.at(index) ?? panic("Located block exists");
      if (
        block.start >= originalEnd ||
        paragraphs.length >= LIMITS.caseLawQuoteMaxPassageParagraphs
      ) {
        break;
      }
      paragraphs.push({
        position: positionOffset + index + 1,
        label: block.label,
        headingPath: block.headingPath.slice(
          -LIMITS.caseLawQuoteMaxHeadingDepth,
        ),
        ...decisionBlockDeepLink({
          url,
          ...block,
          ...(otherEdition !== null && { number: undefined }),
        }),
      });
    }
    return {
      start: startOffset + originalStart,
      end: startOffset + originalEnd,
      ...(otherEdition !== null && { otherEdition }),
      text: text.slice(originalStart, originalEnd),
      paragraphs,
    };
  };
  const { exact } = match;
  if (exact !== null) {
    return {
      status: "exact" as const,
      verified: true as const,
      segments: match.queries.map((query, index) => {
        const all = exact[index] ?? panic("Segment occurrences exist");
        return {
          text: query,
          occurrenceCount: all.length,
          occurrences: all
            .slice(0, LIMITS.caseLawQuoteMaxOccurrences)
            .map(locate),
        };
      }),
    };
  }
  const { normalized, queries, originalSpan } = primary;
  const sameLetters = gapOnlySpans(normalized.text, queries);
  if (sameLetters !== null) {
    const answer = {
      verified: false as const,
      status: "fuzzy" as const,
      onlyGapsDiffer: true as const,
      note: ONLY_GAPS_DIFFER_NOTE,
      segments: queries.map((query, index) => {
        const span = sameLetters[index] ?? panic("Segment occurrences exist");
        const letters = withoutWordGaps(query).text.length;
        return {
          text: query,
          closest: {
            ...locate(originalSpan(span)),
            // No word is missing or changed: only the gaps lower the ratio.
            similarity: letters / Math.max(span.end - span.start, query.length),
            differences: [],
          },
        };
      }),
    };
    return answer;
  }
  let after = 0;
  const segments = queries.map((query) => {
    const closest = closestSpan(normalized.text.slice(after), query);
    if (closest === null) {
      return { text: query, closest: null };
    }
    const span = { start: closest.start + after, end: closest.end + after };
    after = span.end;
    return {
      text: query,
      closest: {
        ...locate(originalSpan(span)),
        similarity: closest.similarity,
        differences: closest.differences,
      },
    };
  });
  return {
    verified: false as const,
    status: segments.every(
      ({ closest }) =>
        closest !== null && closest.similarity >= QUOTE_FUZZY_THRESHOLD,
    )
      ? ("fuzzy" as const)
      : ("not_found" as const),
    segments,
  };
};

/** How much an answer says for the quote: exact, same letters, near, none. */
export const quoteAnswerRank = (
  answer: ReturnType<typeof verifyQuote>,
): number => {
  switch (answer.status) {
    case "exact":
      return 3;
    case "fuzzy":
      return "onlyGapsDiffer" in answer ? 2 : 1;
    case "not_found":
      return 0;
    default:
      answer satisfies never;
      return panic("Unhandled quote answer");
  }
};
