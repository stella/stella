/**
 * The sentence a citation is cited for: what a citation check judges.
 */

import { CITATION_CHECK_CLAIM_MAX_CHARS } from "@stll/api-contract/citation-check";

import { decisionReferencesIn } from "@/features/case-law/citation-check/decision-reference.logic";

export type TextRange = { start: number; end: number };

const CLOSING_MARK = /[)\]"'\p{Pi}\p{Pf}]/u;
const CLOSED_WORD = /(?:\p{L}{4}|\d{2})$/u;
/** Four letters, each at most a surrogate pair. */
const CLOSED_WORD_MAX_UNITS = 8;
const STARTS_ANEW = /^(?:\s+(?:["'\p{Pi}\p{Ps}]*\p{Lu}|[([])|\s*$)/u;

/**
 * A sentence ends at `.`, `!` or `?` closing a word of at least four letters,
 * a number of at least two digits or a bracket, when what follows starts a
 * new one: a space and a capital, a bracketed citation, or the end of the
 * paragraph. Brackets and quotation marks may stand on either side of the
 * stop: `(21 Cdo 1/2020). The` ends a sentence. A closing mark in one language opens in another (`“`), so both
 * kinds count.
 *
 * Deliberately not any one language's punctuation rules. What is being kept
 * out is the abbreviation: `sp. zn. Pl. ÚS 27/09` is four full stops a
 * capital follows, and a splitter that reads them as sentence ends sends half
 * an identifier as the claim. An abbreviation is a short token in every
 * language that writes one, while a year or a docket ending a sentence is
 * not, which is what the two lengths separate. The rule fails by not
 * splitting, so a sentence closing on `art. 5.` joins the next one and the
 * claim is wider than it had to be.
 */
const sentenceEndsIn = (text: string): TextRange[] => {
  const ends: TextRange[] = [];
  // Each step reads only up to the neighbouring stops, so a long run of marks
  // costs one pass.
  for (const { 0: stop, index } of text.matchAll(/[.!?]+/gu)) {
    let wordEnd = index;
    while (wordEnd > 0 && CLOSING_MARK.test(text.charAt(wordEnd - 1))) {
      wordEnd -= 1;
    }
    const closesWord =
      /[)\]]/u.test(text.slice(wordEnd, index)) ||
      CLOSED_WORD.test(
        text.slice(Math.max(0, wordEnd - CLOSED_WORD_MAX_UNITS), wordEnd),
      );
    let end = index + stop.length;
    while (end < text.length && CLOSING_MARK.test(text.charAt(end))) {
      end += 1;
    }
    if (closesWord && STARTS_ANEW.test(text.slice(end))) {
      ends.push({ start: index, end });
    }
  }
  return ends;
};
const OPENS_SENTENCE = /^\s+["'\p{Pi}\p{Ps}]*\p{Lu}/u;

const BRACKET_PAIRS: ReadonlyMap<string, string> = new Map([
  ["(", ")"],
  ["[", "]"],
]);

/** The brackets of `text` that close, innermost first. */
const bracketsIn = (text: string): TextRange[] => {
  const brackets: TextRange[] = [];
  const open: { closing: string; start: number }[] = [];
  for (const { 0: mark, index } of text.matchAll(/[()[\]]/gu)) {
    const closing = BRACKET_PAIRS.get(mark);
    if (closing !== undefined) {
      open.push({ closing, start: index });
      continue;
    }
    // `a)` closes nothing.
    const opened = open.findLastIndex((bracket) => bracket.closing === mark);
    const bracket = open[opened];
    if (bracket !== undefined) {
      open.length = opened;
      brackets.push({ start: bracket.start, end: index + 1 });
    }
  }
  return brackets;
};

/** Where the bracket a sentence opens with closes, or null without one. */
const leadingBracketEnd = (
  text: string,
  { end, start }: TextRange,
  brackets: readonly TextRange[],
): number | null => {
  const first = start + text.slice(start, end).search(/\S/u);
  return (
    brackets.find((bracket) => bracket.start === first && bracket.end <= end)
      ?.end ?? null
  );
};

const overlaps = (range: TextRange, others: readonly TextRange[]): boolean =>
  others.some((other) => range.start < other.end && range.end > other.start);

type SentencesOptions = {
  text: string;
  /** Ranges no sentence ends inside: a link, a reference, a bracket. */
  whole: readonly TextRange[];
  brackets: readonly TextRange[];
  citations: readonly TextRange[];
};

/**
 * The sentences of `text`, end to end. A stop inside a reference ends none:
 * `Pl. ÚS 27/09` carries a full stop that a capital follows, and splitting
 * there would send half an identifier as the claim.
 */
const sentencesOf = ({
  brackets,
  citations,
  text,
  whole,
}: SentencesOptions): TextRange[] => {
  const sentences: TextRange[] = [];
  const add = (sentence: TextRange) => {
    // `… anew. (21 Cdo 1/2020) The next …`: the bracket closes the sentence
    // before it and says nothing about the one after.
    const bracketEnd =
      sentences.length === 0
        ? null
        : leadingBracketEnd(text, sentence, brackets);
    if (
      bracketEnd !== null &&
      /^\s+\p{Lu}/u.test(text.slice(bracketEnd, sentence.end)) &&
      overlaps({ start: sentence.start, end: bracketEnd }, citations)
    ) {
      sentences.push(
        { start: sentence.start, end: bracketEnd },
        { start: bracketEnd, end: sentence.end },
      );
      return;
    }
    sentences.push(sentence);
  };
  let start = 0;
  for (const stop of sentenceEndsIn(text)) {
    const { end } = stop;
    if (
      whole.some(
        (range) =>
          stop.start < range.end && end > range.start && end < range.end,
      )
    ) {
      continue;
    }
    // `odst. (2)` goes on; `… anew. (21 Cdo 1/2020)` has ended.
    const rest = { start: end, end: text.length };
    const bracketEnd = leadingBracketEnd(text, rest, brackets);
    if (
      bracketEnd !== null &&
      !OPENS_SENTENCE.test(text.slice(end)) &&
      !overlaps({ start: end, end: bracketEnd }, citations)
    ) {
      continue;
    }
    add({ start, end });
    start = end;
  }
  if (start < text.length) {
    add({ start, end: text.length });
  }
  return sentences;
};

/** `text` with each range drawn as `character`, positions unchanged. */
const filled = (
  text: string,
  ranges: readonly TextRange[],
  character: string,
): string => {
  let result = text;
  for (const { end, start } of ranges) {
    result = `${result.slice(0, start)}${character.repeat(Math.max(0, end - start))}${result.slice(end)}`;
  }
  return result;
};

/**
 * Words a sentence needs beside its citations to say something of its own.
 * Fewer only introduce a citation (`See …`, `viz rozsudek …`).
 */
const MIN_OWN_WORDS = 3;
const WORD = /\p{L}{2,}/gu;

export type CitingParagraph = {
  text: string;
  /** Every link in the paragraph. */
  links?: readonly TextRange[];
};

/**
 * The sentence the citation at `target` is cited for, or null when nothing in
 * its paragraph can be attributed to it. The one rule for a document and an
 * answer alike.
 *
 * A citation standing on its own after a sentence (`… runs anew. Pl. ÚS
 * 27/09`), or in brackets of its own (`… runs anew. (See Pl. ÚS 27/09.)`),
 * belongs to the sentence before it. A link whose words name no decision is
 * the assertion itself, so its words count; one that names a decision is a
 * citation. A bare list of citations says nothing to check, and a sentence
 * longer than a check judges is not cut: half a sentence is another claim.
 */
export const citingSentenceOf = (
  { links = [], text }: CitingParagraph,
  target: TextRange,
): string | null => {
  const references = decisionReferencesIn(text);
  const citations = [
    ...references,
    ...links.filter((link) => overlaps(link, references)),
  ];
  const brackets = bracketsIn(text);
  const sentences = sentencesOf({
    brackets,
    citations,
    text,
    whole: [...links, ...references, ...brackets],
  });
  const own = sentences.findIndex(({ end }) => target.start < end);
  const last = sentences[own];
  if (last === undefined) {
    return null;
  }
  const prose = filled(text, citations, " ");
  const saysSomething = ({ end, start }: TextRange) =>
    (prose.slice(start, end).match(WORD)?.length ?? 0) >= MIN_OWN_WORDS;
  const isBracketedCitation = (sentence: TextRange) => {
    const bracketEnd = leadingBracketEnd(text, sentence, brackets);
    return (
      bracketEnd !== null &&
      !/[\p{L}\p{N}]/u.test(text.slice(bracketEnd, sentence.end)) &&
      overlaps(sentence, citations)
    );
  };
  const first =
    sentences
      .slice(0, own + 1)
      .findLast(
        (sentence) => saysSomething(sentence) && !isBracketedCitation(sentence),
      ) ?? (saysSomething(last) ? last : undefined);
  if (first === undefined) {
    return null;
  }
  const sentence = text
    .slice(first.start, last.end)
    .replace(/\s+/gu, " ")
    .trim();
  return sentence.length <= CITATION_CHECK_CLAIM_MAX_CHARS ? sentence : null;
};
