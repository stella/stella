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

import type {
  DocxFolioCitation,
  GroundedReviewFix,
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
  targetAnchors: readonly DocxFolioCitation[];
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

const paragraphLabel = (text: string) =>
  /^(?:\p{Nd}+(?:\.\p{Nd}+)+\.?|\p{Nd}+[.)]|\([\p{L}\p{Nd}]+\))(?=\s)/u
    .exec(text)
    ?.at(0);

/**
 * Citation order is not document order. Account for unchanged paragraphs
 * verbatim, then require the remaining pair to share a unique clause label.
 * A finding carries one operation, so a second difference needs review.
 */
const buildLanguageFix = (
  anchors: readonly DocxFolioCitation[],
  text: string,
  targetLanguage: ReviewTargetLanguage,
): GroundedReviewFix | null => {
  const blocks = new Map<string, string>();
  for (const { blockId, text: original } of anchors) {
    if (blocks.has(blockId) && blocks.get(blockId) !== original) {
      return null;
    }
    blocks.set(blockId, original);
  }
  const first = anchors.at(0);
  if (!first) {
    return null;
  }
  if (blocks.size === 1) {
    return { kind: "replaceBlock", blockId: first.blockId, text };
  }

  const paragraphs = text.split(/[\r\n]+/u).map((line) => line.trim());
  const unmatched = new Set(paragraphs);
  if (
    paragraphs.length !== blocks.size ||
    unmatched.size !== blocks.size ||
    unmatched.has("")
  ) {
    return null;
  }
  let target: DocxFolioCitation | undefined;
  for (const [blockId, original] of blocks) {
    if (unmatched.delete(original.trim())) {
      continue;
    }
    if (target !== undefined) {
      return null;
    }
    target = { blockId, text: original };
  }
  const replace = unmatched.values().next().value;
  if (!target || !replace) {
    return null;
  }
  const find = target.text.trim();
  const label = paragraphLabel(find);
  if (
    !label ||
    paragraphLabel(replace) !== label ||
    paragraphs.some(
      (line) => line !== replace && paragraphLabel(line) === label,
    ) ||
    foreignLanguageOf(replace, targetLanguage) !== null
  ) {
    return null;
  }
  return { kind: "replaceInBlock", blockId: target.blockId, find, replace };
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
      return buildLanguageFix(targetAnchors, text, targetLanguage);
    default:
      delta satisfies never;
      return panic(`Unhandled delta: ${String(delta)}`);
  }
};
