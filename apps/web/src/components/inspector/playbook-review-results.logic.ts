/**
 * The findings list a reviewer reads: one card per confirmed position, in one
 * order, under one of two filters.
 *
 * A run holds exactly one finding per position, so there is no join to
 * reconcile here — only the position each finding was graded against (for the
 * standard the card quotes) and the order the list is read in.
 */

import type { ReviewFlag } from "@stll/api-contract";
import { compareReviewFindingOrder } from "@stll/api-contract/document-review-order";

import type { ReferenceFile } from "@/components/ai-suggestions/document-review-basis.logic";
import type { DecidedReviewDecision } from "@/components/ai-suggestions/document-review-queries";
import { isDecisionSettled } from "@/components/ai-suggestions/document-review-run.logic";
import type {
  PinnedPosition,
  RestoredReviewFinding,
} from "@/components/ai-suggestions/document-review-run.logic";
import {
  isDealBreakingSeverity,
  isFlaggedVerdict,
} from "@/components/ai-suggestions/review-verdict";
import type { TranslationKey } from "@/i18n/types";
import { keysOf } from "@/lib/arrays";

export type ReviewResultItem = RestoredReviewFinding & {
  /** The position this finding was graded against, or `null` when the run's
   *  snapshot no longer names it (a finding the plan dropped). */
  position: PinnedPosition | null;
  /** Where the position sits in the confirmed list; the stable tie-break. */
  order: number;
};

type BuildReviewResultItemsArgs = {
  positions: readonly PinnedPosition[];
  findings: readonly RestoredReviewFinding[];
};

export const buildReviewResultItems = ({
  positions,
  findings,
}: BuildReviewResultItemsArgs): ReviewResultItem[] => {
  const byPositionId = new Map(
    positions.map((position, index) => [
      position.sourceId,
      { position, index },
    ]),
  );
  return findings.map((row) => {
    const match = byPositionId.get(row.positionId);
    return {
      ...row,
      position: match?.position ?? null,
      order: match?.index ?? positions.length,
    };
  });
};

/**
 * Whether the finding itself is one a reviewer has to answer, before any
 * disposition is taken. Kept separate from the decision so the two questions —
 * "is this a problem?" and "has someone dealt with it?" — never merge.
 *
 * A comparison judged for a side answers the question directly: a difference
 * that leaves that side worse off needs the reviewer whatever its verdict.
 * Otherwise the verdict decides.
 */
/** How a recorded decision reads on the card. Total over the decisions a
 *  reviewer can take, so a new disposition must state its label here rather
 *  than rendering as nothing. */
const DECISION_LABEL = {
  accepted: "inspector.review.answered.issue",
  dismissed: "inspector.review.dismissFinding",
} as const satisfies Record<DecidedReviewDecision, TranslationKey>;

export const decisionLabel = (decision: DecidedReviewDecision) =>
  DECISION_LABEL[decision];

export const isReviewDeviation = ({ finding }: ReviewResultItem): boolean => {
  if (finding.impact === "unfavourable") {
    return true;
  }
  return finding.verdict !== null && isFlaggedVerdict(finding.verdict);
};

/** What the "Deviations" filter shows: a deviation nobody has disposed of. */
export const isUndecidedDeviation = (item: ReviewResultItem): boolean =>
  !isDecisionSettled(item.decision) && isReviewDeviation(item);

export type ReviewVerdictSummary = {
  /** Findings that needed an answer, answered or not. */
  flagged: number;
  answered: number;
  /** Still waiting for an answer. */
  open: number;
  /** The open ones whose severity can stop a deal. */
  serious: number;
  /** Positions the document meets. */
  matching: number;
  /** Positions the run could not judge, which is not the same as meeting
   *  them: the verdict has to say so. */
  unjudged: number;
};

/** What a settled run came to, counted from the findings themselves. */
export const summarizeReviewVerdict = (
  items: readonly ReviewResultItem[],
): ReviewVerdictSummary => {
  const flagged = items.filter(isReviewDeviation);
  const open = flagged.filter(isUndecidedDeviation);
  return {
    flagged: flagged.length,
    answered: flagged.length - open.length,
    open: open.length,
    serious: open.filter(({ finding }) =>
      isDealBreakingSeverity(finding.severity),
    ).length,
    matching: items.filter(
      (item) =>
        item.finding.verdict === "compliant" && !isReviewDeviation(item),
    ).length,
    unjudged: items.filter(
      (item) => item.finding.verdict === null && !isReviewDeviation(item),
    ).length,
  };
};

type UnflaggedGroups = {
  /** The document meets the standard. */
  matching: ReviewResultItem[];
  /** No pass and no gap: the standard is silent, or does not pertain. */
  other: ReviewResultItem[];
  /** The check could not answer. */
  unjudged: ReviewResultItem[];
};

/** Points that need no answer, by what the check found. */
export const groupUnflagged = (
  items: readonly ReviewResultItem[],
): UnflaggedGroups => ({
  matching: items.filter(({ finding }) => finding.verdict === "compliant"),
  other: items.filter(
    ({ finding }) =>
      finding.verdict !== null && finding.verdict !== "compliant",
  ),
  unjudged: items.filter(({ finding }) => finding.verdict === null),
});

/** How much a finding weighs on the reviewer, in the order the list reads. */
const REVIEW_WEIGHT_ORDER = { serious: 0, smaller: 1, unflagged: 2 } as const;
export type ReviewWeight = keyof typeof REVIEW_WEIGHT_ORDER;

const reviewWeight = (item: ReviewResultItem): ReviewWeight => {
  if (!isReviewDeviation(item)) {
    return "unflagged";
  }
  return isDealBreakingSeverity(item.finding.severity) ? "serious" : "smaller";
};

export type ReviewWeightGroup = {
  weight: ReviewWeight;
  items: readonly ReviewResultItem[];
};

/** The list under its headings, each group keeping the order it was given. */
export const groupByWeight = (
  items: readonly ReviewResultItem[],
): ReviewWeightGroup[] =>
  keysOf(REVIEW_WEIGHT_ORDER)
    .toSorted((a, b) => REVIEW_WEIGHT_ORDER[a] - REVIEW_WEIGHT_ORDER[b])
    .map((weight) => ({
      weight,
      items: items.filter((item) => reviewWeight(item) === weight),
    }))
    .filter((group) => group.items.length > 0);

/** The open finding to read after `answeredId`: the next one down the list,
 *  or the first one skipped above it. */
export const nextOpenFinding = (
  items: readonly ReviewResultItem[],
  answeredId: ReviewResultItem["id"],
): ReviewResultItem | null => {
  const index = items.findIndex((item) => item.id === answeredId);
  const following = [...items.slice(index + 1), ...items.slice(0, index + 1)];
  return (
    following.find(
      (item) => item.id !== answeredId && isUndecidedDeviation(item),
    ) ?? null
  );
};

export type ReviewFlagTally = Record<ReviewFlag, number>;

/** Written out per member rather than built from the list, for the same reason
 *  the decision tally is: a flag added to the vocabulary fails typecheck here
 *  instead of quietly counting nothing. */
const emptyFlagTally = (): ReviewFlagTally => ({
  "needs-review": 0,
  important: 0,
  "follow-up": 0,
  contradiction: 0,
  verified: 0,
});

/** How many of the listed findings carry each flag. Total over the vocabulary,
 *  so a chip exists for every flag whether or not anything wears it. */
export const tallyReviewFlags = (
  items: readonly ReviewResultItem[],
): ReviewFlagTally => {
  const counts = emptyFlagTally();
  for (const item of items) {
    for (const flag of item.flags) {
      counts[flag] += 1;
    }
  }
  return counts;
};

/**
 * Tokens that end in a period without ending a sentence.
 *
 * Deliberately short, and the split is deliberately conservative: the full
 * text is one click away under "Why", so a missed split costs a caption a line,
 * never a reader a sentence.
 */
const NON_TERMINAL_ABBREVIATION =
  /^(?:e\.g|i\.e|cf|vs|nos?|arts?|cl|paras?|secs?|approx)$/iu;

const SENTENCE_END = /[.!?]["'”’)\]]?(?=\s|$)/gu;

/**
 * The first sentence of a caption, which is all the collapsed card shows.
 *
 * Punctuation-based rather than locale-aware `Intl.Segmenter`: the caption is
 * model-written prose whose language follows the document, and a segmenter
 * keyed to the UI locale would be no more right about it. Initials, decimals,
 * and the abbreviations above do not end a sentence.
 */
export const firstSentence = (text: string): string => {
  const trimmed = text.trim();
  for (const match of trimmed.matchAll(SENTENCE_END)) {
    const end = match.index + match[0].length;
    if (end >= trimmed.length) {
      break;
    }
    const preceding = trimmed.slice(0, match.index).split(/\s+/u).at(-1) ?? "";
    if (preceding.length <= 1) {
      continue;
    }
    if (NON_TERMINAL_ABBREVIATION.test(preceding)) {
      continue;
    }
    // A decimal ("Net 30.5 days"), not a full stop.
    if (/\d$/u.test(preceding) && /^\d/u.test(trimmed.slice(end))) {
      continue;
    }
    return trimmed.slice(0, end);
  }
  return trimmed;
};

/**
 * The list a reviewer reads top to bottom: the most severe positions first,
 * then the order the positions were confirmed in. Direction and verdict are
 * not sorted on — the card header's judgment carries those — so the same
 * position keeps the same place across runs.
 */
export const sortReviewResultItems = (
  items: readonly ReviewResultItem[],
): ReviewResultItem[] => items.toSorted(compareReviewFindingOrder);

export const SUMMARY_SEPARATOR = " · ";

/** The two phrases a basis sentence does not read out of the run, already in
 *  the reader's language: where the positions came from when no playbook is
 *  named, and the side the run was judged for. */
type RunBasisLabels = {
  /** "positions proposed from the references". */
  proposedFromReferencesLabel: string;
  /** "for the Purchaser", or the phrase for a run judged for no side. */
  sideLabel: string;
  /** "2 reference documents": references listed without a name. */
  unnamedReferencesLabel: (count: number) => string;
};

type RunSummaryArgs = RunBasisLabels & {
  /** The reviewed document's name, or `""` while it is not known yet. */
  targetName: string;
  /** Its version number at the moment the run pinned it, when resolvable. */
  targetVersionNumber: number | null;
  references: readonly ReferenceFile[];
  /** The pinned playbook's name; ignored for a run whose positions were only
   *  ever confirmed for it. */
  playbookName: string;
  playbookProposed: boolean;
};

/**
 * What the run actually read, in one line: the document and version it
 * measured, the references it was compared against, where its positions came
 * from, and the side it was judged for.
 *
 * Built here rather than in JSX so the sentence is one testable value — a
 * completed run has to keep describing itself after every one of those has
 * moved on.
 */
export const buildRunSummarySentence = ({
  targetName,
  targetVersionNumber,
  references,
  playbookName,
  playbookProposed,
  proposedFromReferencesLabel,
  sideLabel,
  unnamedReferencesLabel,
}: RunSummaryArgs): string => {
  const parts: string[] = [];
  if (targetName.length > 0) {
    parts.push(
      targetVersionNumber === null
        ? targetName
        : `${targetName} v${String(targetVersionNumber)}`,
    );
  }
  if (references.length > 0) {
    const names = references.flatMap(({ name }) =>
      name.length > 0 ? [name] : [],
    );
    const unnamed = references.length - names.length;
    parts.push(
      [
        ...names,
        ...(unnamed > 0 ? [unnamedReferencesLabel(unnamed)] : []),
      ].join(", "),
    );
  }
  parts.push(
    playbookProposed || playbookName.length === 0
      ? proposedFromReferencesLabel
      : playbookName,
  );
  parts.push(sideLabel);
  return parts.join(SUMMARY_SEPARATOR);
};

type RunHistoryBasisArgs = RunBasisLabels & {
  /** Where the run was started from when that changes what its findings
   *  hold, already in the caller's locale; `null` for a panel review. */
  originLabel: string | null;
  /** The pinned playbook's name, as the list endpoint read it out of the
   *  basis; `null` for a run that pinned no snapshot name. */
  playbookName: string | null;
  playbookProposed: boolean;
  /** `"3 references"`, already formatted in the caller's locale, or `null`
   *  when the run compared against no document. */
  references: string | null;
};

/**
 * What one history row says the run was measured against. The same three facts
 * as the header's summary sentence, minus the target: every row in the list
 * belongs to the same document.
 */
export const buildRunHistoryBasisSentence = ({
  originLabel,
  playbookName,
  playbookProposed,
  references,
  proposedFromReferencesLabel,
  sideLabel,
}: RunHistoryBasisArgs): string => {
  const parts: string[] = [];
  if (originLabel !== null) {
    parts.push(originLabel);
  }
  if (references !== null) {
    parts.push(references);
  }
  if (!playbookProposed && playbookName !== null && playbookName.length > 0) {
    parts.push(playbookName);
  }
  if (parts.length === 0) {
    parts.push(proposedFromReferencesLabel);
  }
  parts.push(sideLabel);
  return parts.join(SUMMARY_SEPARATOR);
};
