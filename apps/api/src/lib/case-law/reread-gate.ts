import { sha256Hex } from "@stll/sha256/bun";

import { extractRereadOriginal } from "@/api/lib/case-law/reread-original-extract";
import type { ExtractedOriginal } from "@/api/lib/case-law/reread-original-extract";

/**
 * Pure, deterministic, original-faithful re-read gate.
 *
 * Runs BEFORE the write transaction (zero DB/S3 I/O). Produces a typed
 * decision plus a `preconditions` snapshot of every named input so the write
 * transaction only verifies under the row lock that nothing moved in between.
 */

export type RereadGateBlock = {
  readonly type: string;
  readonly role?: string | null;
  readonly number?: string | null;
  readonly text: string;
};

export type RereadGateOldRow = {
  readonly id: string;
  readonly contentHash: string | null;
  readonly sourceRawS3Key: string | null;
  readonly textS3Key: string | null;
  readonly normalizedS3Key: string | null;
  readonly astS3Key: string | null;
  readonly caseNumber: string;
  readonly court: string;
  readonly decisionDate: string | null;
  readonly ecli: string | null;
  readonly sourceDocumentId: string | null;
  readonly decisionType: string | null;
  readonly judge: string | null;
  readonly metadata: Readonly<Record<string, unknown>> | null;
  readonly redactedAt: Date | null;
  readonly withdrawnAt: Date | null;
  readonly retiredAt: Date | null;
  readonly blocks: readonly RereadGateBlock[];
};

export type RereadGateNewDoc = {
  readonly contentHash: string;
  readonly caseNumber: string;
  readonly court: string;
  readonly decisionDate: string | null;
  readonly ecli: string | null;
  readonly sourceDocumentId: string | null;
  readonly decisionType: string | null;
  readonly judge: string | null;
  readonly metadata: Readonly<Record<string, unknown>> | null;
  readonly blocks: readonly RereadGateBlock[];
};

export type RereadHonestDeltaBounds = {
  /** Largest honest non-whitespace character delta calibrated on the training half. */
  readonly maxCharDelta: number;
  /** Largest honest word-level diff hunk count calibrated on the training half. */
  readonly maxHunks: number;
};

/**
 * Calibrated strictly on the first half (37 decisions) of the local cz-ns
 * offline sample; never tuned on the held-out second half.
 */
export const DEFAULT_HONEST_DELTA_BOUNDS: RereadHonestDeltaBounds = {
  maxCharDelta: 64,
  maxHunks: 40,
};

export type RereadGatePreconditionSnapshot = {
  readonly rawKey: string;
  readonly rawHash: string;
  readonly oldContentHash: string | null;
  readonly oldTextS3Key: string | null;
  readonly oldNormalizedS3Key: string | null;
  readonly oldAstS3Key: string | null;
  readonly newContentHash: string;
};

export type RereadHonestDiffClass =
  | "lost_leading_letter_restored"
  | "joined_words_split"
  | "letter_spacing_normalized"
  | "paragraph_number_repositioned"
  | "judge_field_cleaned"
  | "whitespace_or_entity_cleaned";

export type RereadGateRefusalReason =
  | "unsupported_original_format"
  | "unknown_page_furniture"
  | "unexpected_body_furniture"
  | "empty_original_body"
  | "decision_not_live"
  | "missing_old_corpus_keys"
  | "original_text_mismatch"
  | "original_word_boundary_mismatch"
  | "paragraph_number_mismatch"
  | "identity_changed"
  | "unattested_identity_fill"
  | "block_kind_lost"
  | "heading_lost"
  | "paragraph_flattened"
  | "metadata_key_lost"
  | "unattested_judge_or_type"
  | "unclassified_diff"
  | "delta_exceeds_honest_bound";

export type RereadGateDecision =
  | {
      readonly type: "allow";
      readonly preconditions: RereadGatePreconditionSnapshot;
      readonly diffClasses: readonly RereadHonestDiffClass[];
      readonly deltaChars: number;
    }
  | {
      readonly type: "unchanged";
      readonly preconditions: RereadGatePreconditionSnapshot;
    }
  | {
      readonly type: "refuse";
      readonly reason: RereadGateRefusalReason;
      readonly detail: string;
      readonly preconditions: RereadGatePreconditionSnapshot;
    };

export type EvaluateRereadGateInput = {
  readonly rawKey: string;
  readonly rawBytes: Uint8Array;
  readonly oldRow: RereadGateOldRow;
  readonly newDoc: RereadGateNewDoc;
  readonly bounds?: RereadHonestDeltaBounds;
};

const normalizeSpace = (text: string): string =>
  text
    .replaceAll("\u00a0", " ")
    .replaceAll("\u200b", "")
    .replace(/\s+/gu, " ")
    .trim();

const stripAllWhitespace = (text: string): string =>
  text.replace(/\s+/gu, "").toLowerCase();

/** Collapse letter-spaced Czech headings (e.g. `R O Z S U D E K` -> `ROZSUDEK`). */
const collapseLetterSpacedRuns = (text: string): string =>
  text.replace(
    /(?<![\p{L}\p{N}])(?:[\p{L}]\s){3,}[\p{L}](?![\p{L}\p{N}])/gu,
    (match) => match.replace(/\s+/gu, ""),
  );

const blockTextWithNumber = (block: RereadGateBlock): string => {
  const body = normalizeSpace(block.text);
  const num = block.number ? normalizeSpace(block.number) : "";
  if (num.length === 0) {
    return body;
  }
  if (body.startsWith(num)) {
    return body;
  }
  return normalizeSpace(`${num} ${body}`);
};

const blocksVisibleText = (blocks: readonly RereadGateBlock[]): string =>
  normalizeSpace(blocks.map(blockTextWithNumber).filter(Boolean).join(" "));

const extractParagraphNumbers = (
  blocks: readonly RereadGateBlock[],
): string[] => {
  const out: string[] = [];
  for (const block of blocks) {
    if (block.number) {
      const n = normalizeSpace(block.number);
      if (n.length > 0) {
        out.push(n);
      }
      continue;
    }
    const lead = /^(\[\d+\]|\d{1,3}\.)(?=\s)/u.exec(normalizeSpace(block.text));
    if (lead?.[1] !== undefined) {
      out.push(lead[1]);
    }
  }
  return out;
};

const tokenizeWords = (text: string): string[] =>
  normalizeSpace(collapseLetterSpacedRuns(text))
    .split(/\s+/u)
    .filter((token) => token.length > 0);

const isHeadingBlock = (block: RereadGateBlock): boolean =>
  block.type === "heading" || block.role === "heading";

const isParagraphBlock = (block: RereadGateBlock): boolean =>
  block.type === "paragraph";

const checkOriginalFaithfulness = (
  original: ExtractedOriginal,
  newDoc: RereadGateNewDoc,
): {
  readonly reason: RereadGateRefusalReason;
  readonly detail: string;
} | null => {
  const origNormalized = normalizeSpace(original.bodyText);
  const newNormalized = blocksVisibleText(newDoc.blocks);

  // 1a. Exact visible character stream (case-insensitive, whitespace ignored).
  // Any inserted/deleted/changed letter, digit, negation, decimal comma, or
  // appended second decision breaks exact character equality immediately.
  const origChars = stripAllWhitespace(origNormalized);
  const newChars = stripAllWhitespace(newNormalized);
  if (origChars !== newChars) {
    let idx = 0;
    while (
      idx < origChars.length &&
      idx < newChars.length &&
      origChars[idx] === newChars[idx]
    ) {
      idx += 1;
    }
    return {
      reason: "original_text_mismatch",
      detail: `Visible character stream differs at offset ${idx} (orig=${origChars.length}, new=${newChars.length})`,
    };
  }

  // 1b. Word boundary check (after collapsing explicit letter-spaced runs like
  // "U S N E S E N Í" -> "USNESENÍ"). Catches joined words ("k soudu" -> "ksoudu")
  // and split words.
  const origWords = tokenizeWords(origNormalized);
  const newWords = tokenizeWords(newNormalized);
  if (origWords.length !== newWords.length) {
    return {
      reason: "original_word_boundary_mismatch",
      detail: `Word boundary count differs (orig=${origWords.length}, new=${newWords.length})`,
    };
  }
  for (let i = 0; i < origWords.length; i += 1) {
    const origWord = origWords[i];
    const newWord = newWords[i];
    if (
      origWord === undefined ||
      newWord === undefined ||
      origWord.toLowerCase() !== newWord.toLowerCase()
    ) {
      return {
        reason: "original_word_boundary_mismatch",
        detail: `Word ${i} differs ("${origWord}" vs "${newWord}")`,
      };
    }
  }

  // 1c. Paragraph numbers appear in order in the original body.
  const newNums = extractParagraphNumbers(newDoc.blocks);
  let cursor = 0;
  for (const num of newNums) {
    const found = origNormalized.indexOf(num, cursor);
    if (found === -1) {
      return {
        reason: "paragraph_number_mismatch",
        detail: `Paragraph number "${num}" not found in order in original`,
      };
    }
    cursor = found + num.length;
  }

  return null;
};

const isAttestedInOriginal = (
  value: string,
  original: ExtractedOriginal,
  envelopeValue?: string,
): boolean => {
  const needle = normalizeSpace(value).toLowerCase();
  if (needle.length === 0) {
    return false;
  }
  if (
    envelopeValue !== undefined &&
    normalizeSpace(envelopeValue).toLowerCase() === needle
  ) {
    return true;
  }
  return normalizeSpace(original.bodyText).toLowerCase().includes(needle);
};

const checkSameDecision = (
  oldRow: RereadGateOldRow,
  newDoc: RereadGateNewDoc,
  original: ExtractedOriginal,
): {
  readonly reason: RereadGateRefusalReason;
  readonly detail: string;
} | null => {
  const fields: readonly {
    readonly name: string;
    readonly oldVal: string | null;
    readonly newVal: string | null;
    readonly envelopeVal: string | undefined;
  }[] = [
    {
      name: "caseNumber",
      oldVal: oldRow.caseNumber,
      newVal: newDoc.caseNumber,
      envelopeVal: original.envelopeFields.caseNumber?.value,
    },
    {
      name: "court",
      oldVal: oldRow.court,
      newVal: newDoc.court,
      envelopeVal: original.envelopeFields.court?.value,
    },
    {
      name: "decisionDate",
      oldVal: oldRow.decisionDate,
      newVal: newDoc.decisionDate,
      envelopeVal: original.envelopeFields.decisionDate?.value,
    },
    {
      name: "ecli",
      oldVal: oldRow.ecli,
      newVal: newDoc.ecli,
      envelopeVal: original.envelopeFields.ecli?.value,
    },
    {
      name: "sourceDocumentId",
      oldVal: oldRow.sourceDocumentId,
      newVal: newDoc.sourceDocumentId,
      envelopeVal: undefined,
    },
  ];

  for (const { name, oldVal, newVal, envelopeVal } of fields) {
    if (oldVal === newVal) {
      continue;
    }
    if (oldVal === null && newVal !== null) {
      if (!isAttestedInOriginal(newVal, original, envelopeVal)) {
        return {
          reason: "unattested_identity_fill",
          detail: `${name} null -> "${newVal}" is not attested in original`,
        };
      }
      continue;
    }
    return {
      reason: "identity_changed",
      detail: `${name} changed ("${oldVal}" -> "${newVal}")`,
    };
  }
  return null;
};

const checkNotPoorer = (
  oldRow: RereadGateOldRow,
  newDoc: RereadGateNewDoc,
  original: ExtractedOriginal,
): {
  readonly reason: RereadGateRefusalReason;
  readonly detail: string;
} | null => {
  // 3a. Every block kind present in oldRow must remain in newDoc.
  const newKinds = new Set(newDoc.blocks.map((block) => block.type));
  for (const block of oldRow.blocks) {
    if (!newKinds.has(block.type)) {
      return {
        reason: "block_kind_lost",
        detail: `Block kind "${block.type}" present in old row is absent in new document`,
      };
    }
  }

  // 3b. Every old heading remains a heading in newDoc (exact match or suffix
  // when a truncated leading word/letter was restored from the original).
  const newHeadings = newDoc.blocks
    .filter(isHeadingBlock)
    .map((block) => stripAllWhitespace(block.text));
  for (const block of oldRow.blocks) {
    if (isHeadingBlock(block)) {
      const key = stripAllWhitespace(block.text);
      if (
        key.length > 0 &&
        !newHeadings.some((next) => next === key || next.endsWith(key))
      ) {
        return {
          reason: "heading_lost",
          detail: `Heading "${normalizeSpace(block.text).slice(0, 40)}" lost in new document`,
        };
      }
    }
  }

  // 3c. Paragraph structure not flattened when old row has multiple paragraphs.
  const oldParaCount = oldRow.blocks.filter(isParagraphBlock).length;
  const newParaCount = newDoc.blocks.filter(isParagraphBlock).length;
  if (oldParaCount > 1 && newParaCount < oldParaCount) {
    return {
      reason: "paragraph_flattened",
      detail: `Paragraph count dropped (${oldParaCount} -> ${newParaCount})`,
    };
  }

  // 3d. Every old paragraph number preserved.
  const newNumSet = new Set(extractParagraphNumbers(newDoc.blocks));
  for (const num of extractParagraphNumbers(oldRow.blocks)) {
    if (!newNumSet.has(num)) {
      return {
        reason: "paragraph_number_mismatch",
        detail: `Paragraph number "${num}" present in old row is missing in new document`,
      };
    }
  }

  // 3e. Every non-null metadata key present in oldRow remains non-null in newDoc.
  if (oldRow.metadata !== null) {
    for (const [key, value] of Object.entries(oldRow.metadata)) {
      if (value === null || value === undefined) {
        continue;
      }
      const next = newDoc.metadata?.[key];
      if (next === null || next === undefined) {
        return {
          reason: "metadata_key_lost",
          detail: `Metadata key "${key}" present in old row was dropped`,
        };
      }
    }
  }

  // 3f. Judge and decisionType, if changed or filled, must stand in the original.
  if (
    newDoc.judge !== oldRow.judge &&
    (newDoc.judge === null || !isAttestedInOriginal(newDoc.judge, original))
  ) {
    return {
      reason: "unattested_judge_or_type",
      detail: `Judge "${newDoc.judge}" is not attested in original`,
    };
  }
  if (
    newDoc.decisionType !== oldRow.decisionType &&
    (newDoc.decisionType === null ||
      !isAttestedInOriginal(
        newDoc.decisionType,
        original,
        original.envelopeFields.decisionType?.value,
      ))
  ) {
    return {
      reason: "unattested_judge_or_type",
      detail: `decisionType "${newDoc.decisionType}" is not attested in original`,
    };
  }

  return null;
};

const classifyOldVsNew = (
  oldRow: RereadGateOldRow,
  newDoc: RereadGateNewDoc,
  bounds: RereadHonestDeltaBounds,
):
  | { readonly type: "unchanged" }
  | {
      readonly type: "allow";
      readonly diffClasses: readonly RereadHonestDiffClass[];
      readonly deltaChars: number;
    }
  | {
      readonly type: "refuse";
      readonly reason: RereadGateRefusalReason;
      readonly detail: string;
    } => {
  const oldText = blocksVisibleText(oldRow.blocks);
  const newText = blocksVisibleText(newDoc.blocks);
  const oldNoSpace = stripAllWhitespace(oldText);
  const newNoSpace = stripAllWhitespace(newText);

  const sameMetadata =
    oldRow.judge === newDoc.judge &&
    oldRow.decisionType === newDoc.decisionType &&
    oldRow.ecli === newDoc.ecli &&
    oldRow.decisionDate === newDoc.decisionDate &&
    oldRow.sourceDocumentId === newDoc.sourceDocumentId &&
    Bun.deepEquals(oldRow.metadata ?? {}, newDoc.metadata ?? {});

  const sameBlocks =
    oldRow.blocks.length === newDoc.blocks.length &&
    oldRow.blocks.every((b, idx) => {
      const next = newDoc.blocks[idx];
      return (
        next !== undefined &&
        b.type === next.type &&
        (b.number ?? null) === (next.number ?? null) &&
        normalizeSpace(b.text) === normalizeSpace(next.text)
      );
    });

  if (oldText === newText && sameMetadata && sameBlocks) {
    return { type: "unchanged" };
  }

  const diffClasses = new Set<RereadHonestDiffClass>();
  let deltaChars = 0;

  if (oldRow.judge !== newDoc.judge) {
    diffClasses.add("judge_field_cleaned");
  }

  if (oldText !== newText) {
    if (oldNoSpace === newNoSpace) {
      // Exact same non-whitespace characters: spacing-only change
      // (joined words split, letter-spaced heading normalized, or whitespace cleaned).
      const oldCollapsed = normalizeSpace(collapseLetterSpacedRuns(oldText));
      const newCollapsed = normalizeSpace(collapseLetterSpacedRuns(newText));
      if (oldCollapsed !== oldText && oldCollapsed === newCollapsed) {
        diffClasses.add("letter_spacing_normalized");
      } else if (
        tokenizeWords(oldText).length < tokenizeWords(newText).length
      ) {
        diffClasses.add("joined_words_split");
      } else {
        diffClasses.add("whitespace_or_entity_cleaned");
      }
      deltaChars = Math.abs(newText.length - oldText.length);
    } else if (
      newNoSpace.endsWith(oldNoSpace) &&
      newNoSpace.length - oldNoSpace.length <= bounds.maxCharDelta
    ) {
      // Lost leading text restored (e.g. "ČESKÁ " before "REPUBLIKA").
      diffClasses.add("lost_leading_letter_restored");
      deltaChars = newNoSpace.length - oldNoSpace.length;
    } else {
      return {
        type: "refuse",
        reason: "unclassified_diff",
        detail: `Old vs new text differs outside fixed honest classes (oldChars=${oldNoSpace.length}, newChars=${newNoSpace.length})`,
      };
    }
  } else if (!sameBlocks) {
    diffClasses.add("paragraph_number_repositioned");
  }

  if (deltaChars > bounds.maxCharDelta) {
    return {
      type: "refuse",
      reason: "delta_exceeds_honest_bound",
      detail: `Character delta ${deltaChars} exceeds calibrated bound ${bounds.maxCharDelta}`,
    };
  }

  return {
    type: "allow",
    diffClasses: [...diffClasses],
    deltaChars,
  };
};

/**
 * Evaluate all four re-read gate checks against the exact raw original bytes
 * read by the parser. Pure function: zero DB or S3 I/O.
 */
export const evaluateRereadGate = ({
  rawKey,
  rawBytes,
  oldRow,
  newDoc,
  bounds = DEFAULT_HONEST_DELTA_BOUNDS,
}: EvaluateRereadGateInput): RereadGateDecision => {
  const preconditions: RereadGatePreconditionSnapshot = {
    rawKey,
    rawHash: sha256Hex(rawBytes),
    oldContentHash: oldRow.contentHash,
    oldTextS3Key: oldRow.textS3Key,
    oldNormalizedS3Key: oldRow.normalizedS3Key,
    oldAstS3Key: oldRow.astS3Key,
    newContentHash: newDoc.contentHash,
  };

  if (
    oldRow.redactedAt !== null ||
    oldRow.withdrawnAt !== null ||
    oldRow.retiredAt !== null
  ) {
    return {
      type: "refuse",
      reason: "decision_not_live",
      detail: "Decision is redacted, withdrawn, or retired",
      preconditions,
    };
  }

  if (
    oldRow.textS3Key === null ||
    oldRow.normalizedS3Key === null ||
    oldRow.astS3Key === null
  ) {
    return {
      type: "refuse",
      reason: "missing_old_corpus_keys",
      detail: "Old row lacks standalone/packed corpus object keys",
      preconditions,
    };
  }

  const extracted = extractRereadOriginal(rawBytes);
  if (extracted.type === "refused") {
    return {
      type: "refuse",
      reason: extracted.reason,
      detail: extracted.detail,
      preconditions,
    };
  }

  const faithfulErr = checkOriginalFaithfulness(extracted.original, newDoc);
  if (faithfulErr !== null) {
    return { type: "refuse", ...faithfulErr, preconditions };
  }

  const sameErr = checkSameDecision(oldRow, newDoc, extracted.original);
  if (sameErr !== null) {
    return { type: "refuse", ...sameErr, preconditions };
  }

  const poorerErr = checkNotPoorer(oldRow, newDoc, extracted.original);
  if (poorerErr !== null) {
    return { type: "refuse", ...poorerErr, preconditions };
  }

  const secondLook = classifyOldVsNew(oldRow, newDoc, bounds);
  switch (secondLook.type) {
    case "unchanged":
      return { type: "unchanged", preconditions };
    case "allow":
      return {
        type: "allow",
        preconditions,
        diffClasses: secondLook.diffClasses,
        deltaChars: secondLook.deltaChars,
      };
    case "refuse":
      return {
        type: "refuse",
        reason: secondLook.reason,
        detail: secondLook.detail,
        preconditions,
      };
  }
};
