/**
 * Quotations an answer makes from a decision: where each one sits in the
 * decision's blocks, when it sits there word for word. The chat server checks
 * an answer's quotations with it and the answer renderer reads the same rule,
 * so a quotation verified live is the one verified after a reload.
 */

import { normalizeNumericIndices } from "@stll/text-normalize";

import { courtParagraphNumber } from "./court-paragraph-number";
import { hasBlockInlines, projectPlainText } from "./document-ast";
import type { Block } from "./document-ast";
import { flattenInlineText } from "./inline";
import type { Inline } from "./inline";
import { foldQuoteText } from "./quote-fold";
import { foldQuotedText, locateQuote } from "./quote-locate";
import type { FoldedQuotedText } from "./quote-locate";

/**
 * Where a quotation in an answer sits in a decision, when it sits there word
 * for word: the paragraph it starts in, by the anchor the reader renders and
 * the number the court printed.
 */
export type LocatedQuote = {
  anchorId: string;
  paragraph: number | null;
};

// An answer elides with "[…]", "[...]" or a bare "…"; each piece between
// elisions must be the court's words, in the court's order.
// Pieces are trimmed after the split, so the pattern needs no surrounding
// whitespace (which would make it backtrack super-linearly).
const ELISION = /\[\s*(?:…|\.\.\.)\s*\]|\(\s*(?:…|\.\.\.)\s*\)|…/u;

// The marks an answer wraps a quotation in, which the court's text lacks.
const WRAPPING_MARK = /[\s„“”"«»‚‘’']/u;

// A character scan instead of `^[…]+|[…]+$`, whose trailing alternative
// backtracks quadratically on a long run of marks. Every mark and space the
// pattern accepts is one UTF-16 unit, so a surrogate half never matches and
// the scan stops at it.
const trimWrappingMarks = (text: string): string => {
  let start = 0;
  let end = text.length;
  while (start < end && WRAPPING_MARK.test(text.charAt(start))) {
    start += 1;
  }
  while (end > start && WRAPPING_MARK.test(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(start, end);
};

/**
 * Shorter pieces prove nothing: "a to" or "podle § 237" occurs in many
 * decisions, so a quotation must carry at least one piece this long to count
 * as located at all.
 */
const MIN_EVIDENCE_LENGTH = 24;

/** The quotation's own words, split at its elisions. */
export const quotePieces = (quote: string): string[] =>
  trimWrappingMarks(quote)
    .split(ELISION)
    .map((piece) => trimWrappingMarks(piece))
    .filter((piece) => piece.length > 0);

/**
 * One key per quotation, however its text was read: from the Markdown source
 * on the server or from the rendered answer in the browser. Spacing, quote
 * marks, dashes and elision marks do not change it; any word does.
 */
export const answerQuoteKey = (quote: string): string =>
  foldQuoteText(quotePieces(quote).join(" "), "drop").folded;

/**
 * Whether a quotation holds enough text to be evidence. A shorter one can be
 * neither confirmed nor called a misquote, so it is not checked at all.
 */
export const answerQuoteHasEvidence = (quote: string): boolean =>
  quotePieces(quote).some((piece) => piece.length >= MIN_EVIDENCE_LENGTH);

// "505⁹9" is no way to write an index: read as "505^99" it would stand for
// another article.
const RAISED_INSIDE_NUMBER = /[⁰¹²³⁴⁵⁶⁷⁸⁹]\p{Nd}/u;

/**
 * The texts of a decision a quotation is copied from. Both delimit a raised
 * index ("505^9"), so "5059" never stands for it. The first keeps the letter
 * spacing the court printed; the second is the text the corpus hands to a
 * model, whose spaced words are joined.
 */
const QUOTED_TEXTS = [
  (inlines: readonly Inline[]) => flattenInlineText(inlines),
  projectPlainText,
] as const;

type OpenTextRun = {
  segments: { block: Block; start: number }[];
  text: string;
};

type TextRun = {
  segments: OpenTextRun["segments"];
  text: FoldedQuotedText;
};

/**
 * Adjacent text blocks form runs. A non-text block ends a run, so its
 * omitted contents cannot be mistaken for contiguous source text.
 */
const textRunsOf = (
  blocks: readonly Block[],
  textOf: (inlines: readonly Inline[]) => string,
): TextRun[] => {
  const runs: OpenTextRun[] = [];
  let run: OpenTextRun | undefined;
  for (const block of blocks) {
    if (!hasBlockInlines(block)) {
      run = undefined;
      continue;
    }
    if (run === undefined) {
      run = { segments: [], text: "" };
      runs.push(run);
    } else if (run.segments.length > 0) {
      run.text += "\n";
    }
    run.segments.push({ block, start: run.text.length });
    run.text += textOf(block.inlines);
  }
  return runs.map(({ segments, text }) => ({
    segments,
    text: foldQuotedText(text),
  }));
};

const runsByBlocks = new WeakMap<readonly Block[], Map<number, TextRun[]>>();

/** One decision answers many quotations, so each of its texts is built once. */
const runsOf = (
  blocks: readonly Block[],
  index: number,
  textOf: (inlines: readonly Inline[]) => string,
): readonly TextRun[] => {
  const built = runsByBlocks.get(blocks) ?? new Map<number, TextRun[]>();
  runsByBlocks.set(blocks, built);
  const runs = built.get(index) ?? textRunsOf(blocks, textOf);
  built.set(index, runs);
  return runs;
};

const locatePieces = (
  pieces: readonly string[],
  runs: readonly TextRun[],
): LocatedQuote | null => {
  let runIndex = 0;
  let from = 0;
  let first: Block | undefined;
  for (const piece of pieces) {
    let match:
      { block: Block | undefined; end: number; runIndex: number } | undefined;
    for (
      let candidateIndex = runIndex;
      candidateIndex < runs.length;
      candidateIndex += 1
    ) {
      const candidate = runs[candidateIndex];
      if (candidate === undefined) {
        continue;
      }
      const candidateFrom = candidateIndex === runIndex ? from : 0;
      const span = locateQuote(candidate.text, piece, candidateFrom);
      // `locateQuote` only prefers an occurrence after `from` and falls back
      // to an earlier one; a piece before its predecessor is out of order.
      if (span === null || span.start < candidateFrom) {
        continue;
      }
      match = {
        block: candidate.segments.findLast(({ start }) => start <= span.start)
          ?.block,
        end: span.end,
        runIndex: candidateIndex,
      };
      break;
    }
    if (match === undefined) {
      return null;
    }
    first ??= match.block;
    runIndex = match.runIndex;
    from = match.end;
  }
  return first === undefined
    ? null
    : { anchorId: first.anchorId, paragraph: courtParagraphNumber(first) };
};

/**
 * The quotation's place in a decision, or null unless every piece of it is
 * the decision's text, in order. Matching tolerates only what a faithful copy
 * changes (quote marks, dashes, spacing, the sign of a raised index; see
 * `locateQuote`), so a located quote is a verified one: any other difference
 * is a misquote.
 */
export const locateQuoteInBlocks = (
  quote: string,
  blocks: readonly Block[],
): LocatedQuote | null => {
  if (!answerQuoteHasEvidence(quote)) {
    return null;
  }
  const pieces = quotePieces(
    RAISED_INSIDE_NUMBER.test(quote) ? quote : normalizeNumericIndices(quote),
  );
  for (const [index, textOf] of QUOTED_TEXTS.entries()) {
    const located = locatePieces(pieces, runsOf(blocks, index, textOf));
    if (located !== null) {
      return located;
    }
  }
  return null;
};
