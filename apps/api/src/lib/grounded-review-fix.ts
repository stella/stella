/**
 * The one-click redline a finding carries, derived from its delta.
 *
 * The operation is never the model's choice. A changed number is a substring
 * replacement inside the block that states it; a missing limb is an insertion
 * after the block it belongs with; only a genuine wording difference replaces
 * a whole block. The vocabulary matches the folio editor's AI-edit ops
 * (`packages/folio` ai-edits/types.ts), so the frontend feeds a fix straight
 * into `applyAIEditOperations`.
 */

import { panic } from "better-result";

import type { ReviewReplacement } from "@stll/api-contract/review-replacements";

import type {
  GroundedReviewFix,
  ReviewFixAnchor,
} from "@/api/lib/document-review/contract";
import type { ReviewDelta } from "@/api/lib/document-review/review-delta";
import { foreignLanguageOf } from "@/api/lib/document-review/target-language";
import type { ReviewTargetLanguage } from "@/api/lib/document-review/target-language";

export type { GroundedReviewFix };

type BuildGroundedReviewFixArgs = {
  delta: ReviewDelta;
  /** The standard's wording for this position, when one is available. Used by
   *  every delta kind except `parameter`, which replaces only the term. */
  proposedText: string | null | undefined;
  /** Whether the standard side of the comparison was actually grounded (a
   *  verified passage, resolved ideal language). An ungrounded conclusion
   *  never becomes an executable edit. */
  supportingEvidenceVerified: boolean;
  /** Verified target citations, in the order the engine cited them. Only
   *  insertions use the first citation as their semantic anchor. */
  targetAnchors: readonly ReviewFixAnchor[];
  /** The one cited block the grader says the proposed wording stands in for;
   *  null when it named none. Only a wording difference reads it. */
  deviatingBlockId: string | null;
  /** The language the document is written in, resolved once per review. An
   *  edit in another language is a translation, not an edit, and this
   *  boundary never produces one. */
  targetLanguage: ReviewTargetLanguage;
};

/** Occurrences of `needle` in `haystack`; `needle` is never empty here. */
const countOccurrences = (haystack: string, needle: string): number => {
  let count = 0;
  let cursor = haystack.indexOf(needle);
  while (cursor !== -1) {
    count += 1;
    cursor = haystack.indexOf(needle, cursor + needle.length);
  }
  return count;
};

type BuildParameterFixArgs = {
  delta: Extract<ReviewDelta, { kind: "parameter" }>;
  proposedText: string | null | undefined;
  targetLanguage: ReviewTargetLanguage;
};

/**
 * A parameter edit rewrites the term, not the paragraph, so the term must be
 * locatable in the cited block without ambiguity: exactly one occurrence, or
 * no fix at all. Two occurrences mean the engine cannot say which one the
 * finding is about, and an editor must.
 */
const buildParameterFix = ({
  delta,
  proposedText,
  targetLanguage,
}: BuildParameterFixArgs): GroundedReviewFix | null => {
  const target = delta.target;
  if (target === null) {
    return null;
  }
  const find = target.text.trim();
  const replace = (delta.standard?.text ?? proposedText)?.trim();
  if (find.length === 0 || !replace || find === replace) {
    return null;
  }
  if (countOccurrences(target.citation.text, find) !== 1) {
    return null;
  }
  // The replacement is copied from the standard, so it carries the standard's
  // language. The term alone is too short to tell; its block is not.
  const replacementSource = delta.standard?.citation.text ?? replace;
  if (foreignLanguageOf(replacementSource, targetLanguage) !== null) {
    return null;
  }
  return {
    kind: "replaceInBlock",
    blockId: target.citation.blockId,
    find,
    replace,
  };
};

/** One typed clause number: "8.2", "3.", "(a)", "(iv)". A bracketed word such
 *  as "(Seller)" is wording. */
const TYPED_NUMBER =
  /^(?:\p{Nd}+(?:\.\p{Nd}+)+\.?|\p{Nd}+[.)]|\((?:\p{Nd}+|\p{L}{1,2}|[ivxlcdm]+)\))(?=\s)/iu;

const paragraphLabel = (text: string) => TYPED_NUMBER.exec(text)?.at(0);

/** Every number the paragraph opens with, spacing included: "8.2 (a) ". Only
 *  bracketed labels follow the first: in "(a) 1.5 times", 1.5 is wording. */
const typedNumbering = (text: string): string => {
  let end = 0;
  for (;;) {
    const rest = text.slice(end);
    const label = paragraphLabel(rest);
    if (label === undefined || (end > 0 && !label.startsWith("("))) {
      return text.slice(0, end);
    }
    const body = rest.slice(label.length).trimStart();
    end = text.length - body.length;
  }
};

/** Citation order is not document order. Only a unique shared label
 * identifies a changed paragraph. Unnumbered context must match verbatim. */
const paragraphReplacements = (
  blocks: ReadonlyMap<string, string>,
  paragraphs: readonly string[],
  targetLanguage: ReviewTargetLanguage,
) => {
  const unmatched = new Set(paragraphs);
  if (unmatched.size !== blocks.size) {
    return null;
  }
  // An unchanged paragraph still reserves its label. Two local "(a)"
  // paragraphs must never make either one a candidate for the other's edit.
  const sources = new Map<string, { blockId: string; find: string } | null>();
  for (const [blockId, find] of blocks) {
    const label = paragraphLabel(find);
    const unchanged = unmatched.delete(find);
    if (label) {
      sources.set(
        label,
        unchanged || sources.has(label) ? null : { blockId, find },
      );
    } else if (!unchanged) {
      return null;
    }
  }
  const replacements: ReviewReplacement[] = [];
  for (const replace of unmatched) {
    const label = paragraphLabel(replace);
    if (!label) {
      return null;
    }
    const source = sources.get(label);
    if (!source || foreignLanguageOf(replace, targetLanguage) !== null) {
      return null;
    }
    sources.delete(label);
    replacements.push({ blockId: source.blockId, find: source.find, replace });
  }
  return replacements;
};

const numberingKey = (text: string): string =>
  typedNumbering(text).trim().replaceAll(/\s+/gu, " ");

/** Wording that opens with no number keeps the one typed into the paragraph it
 *  replaces. Nothing is ever removed from the wording: "1.5 Millionen" and
 *  "30. Juni" open like clause numbers, and no rule tells them apart. */
const keepTypedNumbering = (original: string, text: string): string =>
  paragraphLabel(text) === undefined
    ? `${typedNumbering(original)}${text}`
    : text;

const replaceWholeBlock = (
  { blockId, blockContentHash, text: cited }: ReviewFixAnchor,
  proposed: string,
): GroundedReviewFix | null => {
  const original = cited.trim();
  const text = keepTypedNumbering(original, proposed);
  return blockContentHash === null || text === original
    ? null
    : { kind: "replaceBlock", blockId, text, blockContentHash };
};

/**
 * One paragraph of wording for a clause cited across several: only the grader
 * can say which of them it stands in for. A block it did not cite, or wording
 * that opens with another number than that block, yields no fix.
 */
const buildNamedBlockFix = (
  anchors: readonly ReviewFixAnchor[],
  text: string,
  deviatingBlockId: string | null,
): GroundedReviewFix | null => {
  const named = anchors.find(({ blockId }) => blockId === deviatingBlockId);
  if (named === undefined) {
    return null;
  }
  const key = numberingKey(text);
  return key === "" || key === numberingKey(named.text.trim())
    ? replaceWholeBlock(named, text)
    : null;
};

type BuildLanguageFixArgs = {
  anchors: readonly ReviewFixAnchor[];
  text: string;
  deviatingBlockId: string | null;
  targetLanguage: ReviewTargetLanguage;
};

const buildLanguageFix = ({
  anchors,
  text,
  deviatingBlockId,
  targetLanguage,
}: BuildLanguageFixArgs): GroundedReviewFix | null => {
  const blocks = new Map<string, string>();
  for (const { blockId, text: original } of anchors) {
    const find = original.trim();
    if (blocks.has(blockId) && blocks.get(blockId) !== find) {
      return null;
    }
    blocks.set(blockId, find);
  }
  const paragraphs = text
    .split(/[\r\n\u2028\u2029]+/u)
    .map((line) => line.trim());
  const first = anchors.at(0);
  if (paragraphs.length === 1 && first) {
    // One cited block needs no naming, but naming another contradicts it.
    return blocks.size === 1 &&
      (deviatingBlockId === null || deviatingBlockId === first.blockId)
      ? replaceWholeBlock(first, text)
      : buildNamedBlockFix(anchors, text, deviatingBlockId);
  }
  if (paragraphs.length !== blocks.size) {
    return null;
  }
  const replacements = paragraphReplacements(
    blocks,
    paragraphs,
    targetLanguage,
  );
  const only = replacements?.at(0);
  if (!replacements || !only) {
    return null;
  }
  return replacements.length === 1
    ? { kind: "replaceInBlock", ...only }
    : { kind: "replaceParagraphs", replacements };
};

/**
 * Build an executable document edit from verified evidence and a verified
 * target anchor, with the operation fixed by the delta's kind.
 */
export const buildGroundedReviewFix = ({
  delta,
  proposedText,
  supportingEvidenceVerified,
  targetAnchors,
  deviatingBlockId,
  targetLanguage,
}: BuildGroundedReviewFixArgs): GroundedReviewFix | null => {
  if (!supportingEvidenceVerified) {
    return null;
  }
  if (delta.kind === "parameter") {
    return buildParameterFix({ delta, proposedText, targetLanguage });
  }

  const text = proposedText?.trim();
  const blockId = targetAnchors.at(0)?.blockId;
  if (!text || blockId === undefined) {
    return null;
  }
  if (foreignLanguageOf(text, targetLanguage) !== null) {
    return null;
  }
  switch (delta.kind) {
    // A limb the document does not have, and a term it never states, are both
    // additions: the surrounding wording stays and the new text follows the
    // block it belongs with.
    case "enumeration":
    case "presence":
      return { kind: "insertAfterBlock", blockId, text };
    case "language":
      return buildLanguageFix({
        anchors: targetAnchors,
        text,
        deviatingBlockId,
        targetLanguage,
      });
    default:
      delta satisfies never;
      return panic(`Unhandled delta: ${String(delta)}`);
  }
};
