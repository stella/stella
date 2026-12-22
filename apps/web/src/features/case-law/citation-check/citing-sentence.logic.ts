/**
 * The sentence a citation is cited for: what a citation check judges.
 */

import { CITATION_CHECK_CLAIM_MAX_CHARS } from "@stll/api-contract/citation-check";

import { decisionReferencesIn } from "@/features/case-law/citation-check/decision-reference.logic";

export type TextRange = { start: number; end: number };

/**
 * A sentence ends at `.`, `!` or `?` closing a word of at least four letters
 * or a number of at least two digits, when what follows starts a new one: a
 * space and a capital, a bracketed citation, or the end of the paragraph.
 * Brackets and quotation
 * marks may stand on either side of the stop: `(21 Cdo 1/2020). The` ends a
 * sentence. A closing mark in one language opens in another (`“`), so both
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
const SENTENCE_BOUNDARY =
  /(?<=(?:\p{L}{4}|\d{2})[)\]"'\p{Pi}\p{Pf}]*)[.!?]+[)\]"'\p{Pi}\p{Pf}]*(?=\s+(?:["'\p{Pi}\p{Ps}]*\p{Lu}|[([])|\s*$)/gu;
const OPENS_SENTENCE = /^\s+["'\p{Pi}\p{Ps}]*\p{Lu}/u;

const BRACKET_PAIRS: ReadonlyMap<string, string> = new Map([
  ["(", ")"],
  ["[", "]"],
]);

/**
 * Where the bracket a sentence opens with closes, or null when it opens with
 * none.
 */
const leadingBracketEnd = (
  text: string,
  { start, end }: TextRange,
): number | null => {
  let at = start;
  while (at < end && /\s/u.test(text.charAt(at))) {
    at += 1;
  }
  const open = text.charAt(at);
  const close = BRACKET_PAIRS.get(open);
  if (close === undefined) {
    return null;
  }
  let depth = 0;
  for (; at < end; at += 1) {
    const character = text.charAt(at);
    if (character === open) {
      depth += 1;
    } else if (character === close) {
      depth -= 1;
      if (depth === 0) {
        return at + 1;
      }
    }
  }
  return null;
};

const overlaps = (range: TextRange, others: readonly TextRange[]): boolean =>
  others.some((other) => range.start < other.end && range.end > other.start);

type SentencesOptions = {
  text: string;
  /** Ranges no sentence ends inside: a link, a reference. */
  whole: readonly TextRange[];
  citations: readonly TextRange[];
};

/**
 * The sentences of `text`, end to end. A stop inside a reference ends none:
 * `Pl. ÚS 27/09` carries a full stop that a capital follows, and splitting
 * there would send half an identifier as the claim.
 */
const sentencesOf = ({
  citations,
  text,
  whole,
}: SentencesOptions): TextRange[] => {
  const sentences: TextRange[] = [];
  const add = (sentence: TextRange) => {
    // `… anew. (21 Cdo 1/2020) The next …`: the bracket closes the sentence
    // before it and says nothing about the one after.
    const bracketEnd =
      sentences.length === 0 ? null : leadingBracketEnd(text, sentence);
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
  for (const match of text.matchAll(SENTENCE_BOUNDARY)) {
    const end = match.index + match[0].length;
    if (
      whole.some(
        (range) =>
          match.index < range.end && end > range.start && end < range.end,
      )
    ) {
      continue;
    }
    // `odst. (2)` goes on; `… anew. (21 Cdo 1/2020)` has ended.
    const rest = { start: end, end: text.length };
    const bracketEnd = leadingBracketEnd(text, rest);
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
  /** Tokens standing for a withheld value: each reads as one name. */
  placeholders?: readonly TextRange[];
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
  { links = [], placeholders = [], text }: CitingParagraph,
  target: TextRange,
): string | null => {
  const read = filled(text, placeholders, "X");
  const references = decisionReferencesIn(read);
  const citations = [
    ...references,
    ...links.filter((link) => overlaps(link, references)),
  ];
  const sentences = sentencesOf({
    citations,
    text: read,
    whole: [...links, ...references],
  });
  const own = sentences.findIndex(({ end }) => target.start < end);
  const last = sentences[own];
  if (last === undefined) {
    return null;
  }
  const prose = filled(read, citations, " ");
  const saysSomething = ({ end, start }: TextRange) =>
    (prose.slice(start, end).match(WORD)?.length ?? 0) >= MIN_OWN_WORDS;
  const isBracketedCitation = (sentence: TextRange) => {
    const bracketEnd = leadingBracketEnd(read, sentence);
    return (
      bracketEnd !== null &&
      !/[\p{L}\p{N}]/u.test(read.slice(bracketEnd, sentence.end)) &&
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
