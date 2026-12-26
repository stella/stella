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

type RereadHonestDeltaBounds = {
  /** Largest honest non-whitespace character delta calibrated on the training half. */
  readonly maxCharDelta: number;
  /** Largest honest word-level diff hunk count calibrated on the training half. */
  readonly maxHunks: number;
};

/**
 * Calibrated strictly on the first half (37 decisions) of the local cz-ns
 * offline sample; never tuned on the held-out second half.
 */
const DEFAULT_HONEST_DELTA_BOUNDS: RereadHonestDeltaBounds = {
  maxCharDelta: 64,
  maxHunks: 40,
};

type RereadGatePreconditionSnapshot = {
  readonly rawKey: string;
  readonly rawHash: string;
  readonly oldContentHash: string | null;
  readonly oldTextS3Key: string | null;
  readonly oldNormalizedS3Key: string | null;
  readonly oldAstS3Key: string | null;
  readonly newContentHash: string;
};

type RereadHonestDiffClass =
  | "lost_leading_letter_restored"
  | "joined_words_split"
  | "letter_spacing_normalized"
  | "space_before_punctuation_removed"
  | "paragraph_marker_separated"
  | "paragraph_number_repositioned"
  | "judge_field_cleaned"
  | "whitespace_or_entity_cleaned";

type RereadGateRefusalReason =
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

/** Fallback for already-normalized old/new text in Check 4 comparison. */
const collapseLetterSpacedRuns = (text: string): string =>
  text.replace(
    /(?<![\p{L}\p{N}])(?:[\p{L}] ){2,}[\p{L}](?![\p{L}\p{N}])/gu,
    (match) => match.replaceAll(" ", ""),
  );

type OrigRawToken = {
  readonly text: string;
  readonly segmentIndex: number;
  /** Raw horizontal spaces immediately before this token (Infinity at segment start, >=2 for tab). */
  readonly gapBefore: number;
  /** Raw horizontal spaces immediately after this token (Infinity at segment end, >=2 for tab). */
  readonly gapAfter: number;
};

const measureHorizontalGap = (gap: string): number =>
  gap.includes("\t") ? Math.max(2, gap.length) : gap.length;

const tokenizeRawSegments = (
  rawSegments: readonly string[],
): OrigRawToken[] => {
  const out: OrigRawToken[] = [];
  for (let segIdx = 0; segIdx < rawSegments.length; segIdx += 1) {
    const rawSegment = rawSegments[segIdx];
    if (rawSegment === undefined || rawSegment.length === 0) {
      continue;
    }
    const matches: {
      readonly text: string;
      readonly start: number;
      readonly end: number;
    }[] = [];
    for (const match of rawSegment.matchAll(/\S+/gu)) {
      if (match.index !== undefined) {
        matches.push({
          text: match[0],
          start: match.index,
          end: match.index + match[0].length,
        });
      }
    }
    for (let m = 0; m < matches.length; m += 1) {
      const curr = matches[m];
      if (curr === undefined) {
        continue;
      }
      const prev = matches[m - 1];
      const next = matches[m + 1];
      const gapBefore =
        prev === undefined
          ? Number.POSITIVE_INFINITY
          : measureHorizontalGap(rawSegment.slice(prev.end, curr.start));
      const gapAfter =
        next === undefined
          ? Number.POSITIVE_INFINITY
          : measureHorizontalGap(rawSegment.slice(curr.end, next.start));
      out.push({
        text: curr.text,
        segmentIndex: segIdx,
        gapBefore,
        gapAfter,
      });
    }
  }
  return out;
};

type ReconstructedBlocks = {
  readonly text: string;
  readonly markers: readonly string[];
  readonly markerSeparated: boolean;
};

const reconstructBlocksVisibleText = (
  blocks: readonly RereadGateBlock[],
  originalSegments: readonly string[],
): ReconstructedBlocks => {
  const parts: string[] = [];
  const markers: string[] = [];
  let segCursor = 0;
  let markerSeparated = false;

  for (const block of blocks) {
    const body = normalizeSpace(block.text);
    const num = block.number ? normalizeSpace(block.number) : "";
    if (num.length === 0) {
      if (body.length > 0) {
        parts.push(body);
        const lead = /^(\[\d+\]|\d{1,3}\.)(?=\s)/u.exec(body);
        if (lead?.[1] !== undefined) {
          markers.push(lead[1]);
        }
      }
      continue;
    }

    if (body.startsWith(num)) {
      parts.push(body);
      markers.push(num);
      continue;
    }

    // Pure numeric `block.number` (e.g. "1"): prove from the original segments
    // in order whether the original printed "1." or "[1]" at a segment start.
    let marker = num;
    if (/^\d+$/u.test(num)) {
      const dotPrefix = `${num}.`;
      const bracketPrefix = `[${num}]`;
      for (let i = segCursor; i < originalSegments.length; i += 1) {
        const seg = originalSegments[i];
        if (seg === undefined) {
          continue;
        }
        if (seg === dotPrefix || seg.startsWith(`${dotPrefix} `)) {
          marker = dotPrefix;
          segCursor = i + 1;
          markerSeparated = true;
          break;
        }
        if (seg === bracketPrefix || seg.startsWith(`${bracketPrefix} `)) {
          marker = bracketPrefix;
          segCursor = i + 1;
          markerSeparated = true;
          break;
        }
      }
    }

    markers.push(marker);
    parts.push(body.length > 0 ? `${marker} ${body}` : marker);
  }

  return {
    text: normalizeSpace(parts.join(" ")),
    markers,
    markerSeparated,
  };
};

const tokenizeWords = (text: string): string[] =>
  normalizeSpace(text)
    .split(/\s+/u)
    .filter((token) => token.length > 0);

const SPACE_REMOVABLE_PUNCTUATION = /^[:.,;?!]+$/u;
const SINGLE_LETTER = /^\p{L}$/u;
const SINGLE_LETTER_OPT_PUNCT = /^\p{L}[:.,;?!]*$/u;

type WordAlignmentResult =
  | {
      readonly ok: true;
      readonly letterSpacingNormalized: boolean;
      readonly spaceBeforePunctRemoved: boolean;
    }
  | {
      readonly ok: false;
      readonly detail: string;
    };

/**
 * Lazy token-by-token alignment proved strictly from the original's raw
 * segments. Allows only:
 * 1. Exact case-insensitive token match.
 * 2. Removing a space that stood immediately before punctuation in the original
 *    bytes (`Odůvodnění :` -> `Odůvodnění:`), never losing or changing the mark.
 * 3. Collapsing single-space letter-spaced letters inside ONE raw segment
 *    (never crossing 2+ spaces, tabs, or element/line breaks; 2-letter runs
 *    only when explicitly set off by 2+ spaces/tab/edge on both sides).
 */
const alignWordStreams = (
  origTokens: readonly OrigRawToken[],
  newWords: readonly string[],
): WordAlignmentResult => {
  let i = 0;
  let j = 0;
  let letterSpacingNormalized = false;
  let spaceBeforePunctRemoved = false;

  while (i < origTokens.length && j < newWords.length) {
    const origTok = origTokens[i];
    const newWord = newWords[j];
    if (origTok === undefined || newWord === undefined) {
      break;
    }
    const newLower = newWord.toLowerCase();
    if (origTok.text.toLowerCase() === newLower) {
      i += 1;
      j += 1;
      continue;
    }

    // Space before punctuation in original bytes: `["Odůvodnění", ":"]` -> `["Odůvodnění:"]`
    const nextOrig = origTokens[i + 1];
    if (
      nextOrig !== undefined &&
      SPACE_REMOVABLE_PUNCTUATION.test(nextOrig.text) &&
      `${origTok.text}${nextOrig.text}`.toLowerCase() === newLower
    ) {
      spaceBeforePunctRemoved = true;
      i += 2;
      j += 1;
      continue;
    }

    // Per-segment single-space letter-spaced run proved from raw segment bytes.
    if (SINGLE_LETTER.test(origTok.text) && newLower.length >= 2) {
      let joined = origTok.text;
      let endIdx = i;
      let matched = false;
      let consumedPunct = false;

      while (endIdx + 1 < origTokens.length) {
        const cur = origTokens[endIdx];
        const nxt = origTokens[endIdx + 1];
        if (
          cur === undefined ||
          nxt === undefined ||
          nxt.segmentIndex !== origTok.segmentIndex ||
          cur.gapAfter !== 1 ||
          !SINGLE_LETTER_OPT_PUNCT.test(nxt.text)
        ) {
          break;
        }
        endIdx += 1;
        joined += nxt.text;
        const runLen = endIdx - i + 1;
        const twoLetterBounded =
          runLen > 2 || (origTok.gapBefore >= 2 && nxt.gapAfter >= 2);
        if (twoLetterBounded) {
          if (joined.toLowerCase() === newLower) {
            matched = true;
            break;
          }
          const afterRun = origTokens[endIdx + 1];
          if (
            afterRun !== undefined &&
            SPACE_REMOVABLE_PUNCTUATION.test(afterRun.text) &&
            `${joined}${afterRun.text}`.toLowerCase() === newLower
          ) {
            matched = true;
            consumedPunct = true;
            break;
          }
        }
        if (!SINGLE_LETTER.test(nxt.text)) {
          break;
        }
      }

      if (matched) {
        letterSpacingNormalized = true;
        if (consumedPunct) {
          spaceBeforePunctRemoved = true;
        }
        i = endIdx + 1 + (consumedPunct ? 1 : 0);
        j += 1;
        continue;
      }
    }

    return {
      ok: false,
      detail: `Word ${j} differs ("${origTok.text}" vs "${newWord}")`,
    };
  }

  if (i !== origTokens.length || j !== newWords.length) {
    return {
      ok: false,
      detail: `Word boundary count differs (orig=${origTokens.length}, new=${newWords.length})`,
    };
  }

  return { ok: true, letterSpacingNormalized, spaceBeforePunctRemoved };
};

const isHeadingBlock = (block: RereadGateBlock): boolean =>
  block.type === "heading" || block.role === "heading";

const isParagraphBlock = (block: RereadGateBlock): boolean =>
  block.type === "paragraph";

type FaithfulnessResult =
  | {
      readonly ok: true;
      readonly classes: readonly RereadHonestDiffClass[];
    }
  | {
      readonly ok: false;
      readonly reason: RereadGateRefusalReason;
      readonly detail: string;
    };

const checkOriginalFaithfulness = (
  original: ExtractedOriginal,
  newDoc: RereadGateNewDoc,
): FaithfulnessResult => {
  const origNormalized = normalizeSpace(original.bodyText);
  const reconstructed = reconstructBlocksVisibleText(
    newDoc.blocks,
    original.bodySegments,
  );
  const newNormalized = reconstructed.text;

  // 1a. Exact visible character stream (case-insensitive, whitespace ignored).
  // Any inserted/deleted/changed letter, digit, negation, decimal comma, lost
  // punctuation, moved table cell, or website metadata table leaked into the
  // body breaks exact character equality immediately.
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
      ok: false,
      reason: "original_text_mismatch",
      detail: `Visible character stream differs at offset ${idx} (orig=${origChars.length}, new=${newChars.length})`,
    };
  }

  // 1b. Word boundary check, proved strictly from the original's raw segments.
  const classes: RereadHonestDiffClass[] = [];
  if (reconstructed.markerSeparated) {
    classes.push("paragraph_marker_separated");
  }

  const origTokens = tokenizeRawSegments(original.rawBodySegments);
  const newWords = tokenizeWords(newNormalized);
  const aligned = alignWordStreams(origTokens, newWords);
  if (!aligned.ok) {
    return {
      ok: false,
      reason: "original_word_boundary_mismatch",
      detail: aligned.detail,
    };
  }
  if (aligned.letterSpacingNormalized) {
    classes.push("letter_spacing_normalized");
  }
  if (aligned.spaceBeforePunctRemoved) {
    classes.push("space_before_punctuation_removed");
  }

  // 1c. Paragraph numbers appear in order in the original body.
  let cursor = 0;
  for (const num of reconstructed.markers) {
    const found = origNormalized.indexOf(num, cursor);
    if (found === -1) {
      return {
        ok: false,
        reason: "paragraph_number_mismatch",
        detail: `Paragraph number "${num}" not found in order in original`,
      };
    }
    cursor = found + num.length;
  }

  return { ok: true, classes };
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

  // 3b. Every old heading remains a heading in newDoc (exact match, suffix
  // when a truncated leading word/letter was restored, or a contiguous sequence
  // of headings when a merged old heading was split into separate headings).
  const newHeadings = newDoc.blocks
    .filter(isHeadingBlock)
    .map((block) => stripAllWhitespace(block.text));
  const headingCovered = (key: string): boolean => {
    for (let start = 0; start < newHeadings.length; start += 1) {
      let acc = "";
      for (let end = start; end < newHeadings.length; end += 1) {
        const part = newHeadings[end];
        if (part === undefined) {
          break;
        }
        acc += part;
        if (acc === key || acc.endsWith(key)) {
          return true;
        }
        if (acc.length > key.length + 32) {
          break;
        }
      }
    }
    return false;
  };
  for (const block of oldRow.blocks) {
    if (isHeadingBlock(block)) {
      const key = stripAllWhitespace(block.text);
      if (key.length > 0 && !headingCovered(key)) {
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
  const newNumSet = new Set(
    reconstructBlocksVisibleText(newDoc.blocks, original.bodySegments).markers,
  );
  for (const num of reconstructBlocksVisibleText(
    oldRow.blocks,
    original.bodySegments,
  ).markers) {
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

type ClassifyOldVsNewOptions = {
  readonly oldRow: RereadGateOldRow;
  readonly newDoc: RereadGateNewDoc;
  readonly original: ExtractedOriginal;
  readonly faithfulnessClasses: readonly RereadHonestDiffClass[];
  readonly bounds: RereadHonestDeltaBounds;
};

const classifyOldVsNew = ({
  oldRow,
  newDoc,
  original,
  faithfulnessClasses,
  bounds,
}: ClassifyOldVsNewOptions):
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
  const oldText = reconstructBlocksVisibleText(
    oldRow.blocks,
    original.bodySegments,
  ).text;
  const newText = reconstructBlocksVisibleText(
    newDoc.blocks,
    original.bodySegments,
  ).text;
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

  const diffClasses = new Set<RereadHonestDiffClass>(faithfulnessClasses);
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

  const faithful = checkOriginalFaithfulness(extracted.original, newDoc);
  if (!faithful.ok) {
    return {
      type: "refuse",
      reason: faithful.reason,
      detail: faithful.detail,
      preconditions,
    };
  }

  const sameErr = checkSameDecision(oldRow, newDoc, extracted.original);
  if (sameErr !== null) {
    return { type: "refuse", ...sameErr, preconditions };
  }

  const poorerErr = checkNotPoorer(oldRow, newDoc, extracted.original);
  if (poorerErr !== null) {
    return { type: "refuse", ...poorerErr, preconditions };
  }

  const secondLook = classifyOldVsNew({
    oldRow,
    newDoc,
    original: extracted.original,
    faithfulnessClasses: faithful.classes,
    bounds,
  });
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
