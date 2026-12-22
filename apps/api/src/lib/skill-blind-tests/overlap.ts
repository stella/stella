import { normalizeUnicode } from "@stll/text-normalize";

import {
  estimateSimilarity,
  minHashSeeds,
  minHashSignature,
  NEAR_DUPLICATE_THRESHOLD,
} from "@/api/lib/uploads/near-duplicates/minhash";

/**
 * Text comparisons a blind test makes before any model call. A document that
 * is the outcome in another form must not reach the run, and a skill written
 * from the outcome is not tested blind.
 *
 * A judgment quotes the contract it decides on, so one quoted clause is no
 * sign of the outcome: a document is refused for being nearly the outcome,
 * for holding a good part of it, or for sharing a passage far longer than a
 * quotation.
 */

const SHINGLE_WORDS = 12;
/** The part of the outcome a document may hold before it is refused. */
const OUTCOME_SHARE_LIMIT = 0.2;
const DOCUMENT_PASSAGE_WORDS = 150;
const SKILL_PASSAGE_WORDS = 40;
/** What the author is shown of a shared passage. */
const EXCERPT_CHARS = 300;

const WORD_RE = /[\p{L}\p{N}]+/gu;

// One comparison in one process: nothing here is stored, so the seeds need no
// organization key.
const COMPARISON_SEEDS = minHashSeeds("skill-blind-test");

type Word = { text: string; start: number; end: number };

const wordsOf = (text: string): Word[] =>
  Array.from(text.matchAll(WORD_RE), (match) => ({
    text: normalizeUnicode(match[0], "NFC").toLowerCase(),
    start: match.index,
    end: match.index + match[0].length,
  }));

const shinglesOf = (words: readonly Word[]): string[] =>
  Array.from(
    { length: Math.max(0, words.length - SHINGLE_WORDS + 1) },
    (_, i) =>
      words
        .slice(i, i + SHINGLE_WORDS)
        .map(({ text }) => text)
        .join(" "),
  );

type SharedText = {
  /** The part of the reference's word sequences the other text holds. */
  share: number;
  /** The longest run of words both texts hold. */
  passage: { words: number; excerpt: string } | null;
};

const sharedText = (reference: string, other: string): SharedText => {
  const referenceShingles = new Set(shinglesOf(wordsOf(reference)));
  if (referenceShingles.size === 0) {
    return { share: 0, passage: null };
  }
  const words = wordsOf(other);
  const held = new Set<string>();
  let runStart = 0;
  let longest = { start: 0, length: 0 };
  for (const [index, shingle] of shinglesOf(words).entries()) {
    if (!referenceShingles.has(shingle)) {
      runStart = index + 1;
      continue;
    }
    held.add(shingle);
    const length = index - runStart + 1;
    if (length > longest.length) {
      longest = { start: runStart, length };
    }
  }
  if (longest.length === 0) {
    return { share: 0, passage: null };
  }
  const wordCount = longest.length + SHINGLE_WORDS - 1;
  const from = words.at(longest.start)?.start ?? 0;
  const to = words.at(longest.start + wordCount - 1)?.end ?? from;
  return {
    share: held.size / referenceShingles.size,
    passage: {
      words: wordCount,
      excerpt: other.slice(from, Math.min(to, from + EXCERPT_CHARS)),
    },
  };
};

/** A text as one comparable value, whatever its case, spacing or marks. */
const normalizedText = (text: string): string => {
  const words = wordsOf(text)
    .map((word) => word.text)
    .join(" ");
  return words === "" ? text.trim() : words;
};

/** Why a document of the packet gives the outcome away, or null. */
export const outcomeOverlap = (
  outcome: string,
  document: string,
): "near_duplicate" | "shared_passage" | null => {
  // A text too short for the comparisons below can still be the same text.
  const normalizedOutcome = normalizedText(outcome);
  if (
    normalizedOutcome !== "" &&
    normalizedOutcome === normalizedText(document)
  ) {
    return "near_duplicate";
  }
  const outcomeSignature = minHashSignature(outcome, COMPARISON_SEEDS);
  const signature = minHashSignature(document, COMPARISON_SEEDS);
  if (
    outcomeSignature !== null &&
    signature !== null &&
    estimateSimilarity(outcomeSignature, signature) >= NEAR_DUPLICATE_THRESHOLD
  ) {
    return "near_duplicate";
  }
  const { passage, share } = sharedText(outcome, document);
  return share >= OUTCOME_SHARE_LIMIT ||
    (passage !== null && passage.words >= DOCUMENT_PASSAGE_WORDS)
    ? "shared_passage"
    : null;
};

/** The first skill file that repeats a long passage of the outcome. */
export const skillPassageFromOutcome = (
  outcome: string,
  files: readonly { path: string; content: string }[],
): { path: string; excerpt: string } | null => {
  for (const { content, path } of files) {
    const { passage } = sharedText(outcome, content);
    if (passage !== null && passage.words >= SKILL_PASSAGE_WORDS) {
      return { path, excerpt: passage.excerpt };
    }
  }
  return null;
};
