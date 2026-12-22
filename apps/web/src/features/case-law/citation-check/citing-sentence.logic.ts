/**
 * The sentence a citation is cited for: what a citation check judges.
 */

import { CITATION_CHECK_CLAIM_MAX_CHARS } from "@stll/api-contract/citation-check";

export type TextRange = { start: number; end: number };

/**
 * A sentence ends at `.`, `!` or `?` closing a word of at least four letters
 * or a number of at least two digits, when what follows starts a new one: a
 * space and a capital, or the end of the paragraph. Brackets and quotation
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
  /(?<=(?:\p{L}{4}|\d{2})[)\]"'\p{Pi}\p{Pf}]*)[.!?]+[)\]"'\p{Pi}\p{Pf}]*(?=\s+["'\p{Pi}\p{Ps}]*\p{Lu}|\s*$)/gu;

/**
 * The sentences of `text`, end to end. A boundary inside a reference is not a
 * boundary: `Pl. ÚS 27/09` carries a full stop that a capital follows, and
 * splitting there would send half an identifier as the claim.
 */
const sentencesOf = (
  text: string,
  references: readonly TextRange[],
): TextRange[] => {
  const sentences: TextRange[] = [];
  let start = 0;
  for (const match of text.matchAll(SENTENCE_BOUNDARY)) {
    const end = match.index + match[0].length;
    if (
      references.some(
        (reference) => match.index < reference.end && end > reference.start,
      )
    ) {
      continue;
    }
    sentences.push({ start, end });
    start = end;
  }
  if (start < text.length) {
    sentences.push({ start, end: text.length });
  }
  return sentences;
};

/**
 * The sentence of `text` that names `reference`, as the writer typed it. The
 * whole paragraph is the answer when it holds no boundary outside the
 * reference.
 */
export const sentenceContaining = (text: string, reference: string): string => {
  const start = text.indexOf(reference);
  if (start === -1) {
    return text.trim();
  }
  const sentence = sentencesOf(text, [
    { start, end: start + reference.length },
  ]).find((candidate) => start < candidate.end);
  return text.slice(sentence?.start, sentence?.end).trim();
};

/**
 * Words a sentence needs beside its citations to say something of its own.
 * Fewer only introduce a citation (`See …`, `viz rozsudek …`).
 */
const MIN_OWN_WORDS = 3;
const WORD = /\p{L}{2,}/gu;

const ownWordCount = (
  text: string,
  { start, end }: TextRange,
  links: readonly TextRange[],
): number => {
  let words = 0;
  let at = start;
  const count = (to: number) => {
    words += text.slice(at, to).match(WORD)?.length ?? 0;
  };
  for (const link of links) {
    if (link.start < start || link.start >= end) {
      continue;
    }
    count(link.start);
    at = link.end;
  }
  count(end);
  return words;
};

/**
 * The sentence the link at `linkIndex` is cited for, or null when nothing in
 * its paragraph can be attributed to it.
 *
 * A citation standing on its own after a sentence (`… runs anew. Pl. ÚS
 * 27/09`) belongs to the sentence before it. A bare list of citations says
 * nothing to check, and a sentence longer than a check judges is not cut:
 * half a sentence is another claim.
 */
export const citingSentenceOf = ({
  linkIndex,
  links,
  text,
}: {
  text: string;
  /** Every link in the paragraph, in order. */
  links: readonly TextRange[];
  linkIndex: number;
}): string | null => {
  const link = links[linkIndex];
  if (link === undefined) {
    return null;
  }
  const sentences = sentencesOf(text, links);
  const own = sentences.findIndex(({ end }) => link.start < end);
  const last = sentences[own];
  if (last === undefined) {
    return null;
  }
  for (let index = own; index >= 0; index -= 1) {
    const first = sentences[index];
    if (first === undefined) {
      return null;
    }
    if (ownWordCount(text, first, links) >= MIN_OWN_WORDS) {
      const sentence = text
        .slice(first.start, last.end)
        .replace(/\s+/gu, " ")
        .trim();
      return sentence.length <= CITATION_CHECK_CLAIM_MAX_CHARS
        ? sentence
        : null;
    }
  }
  return null;
};
