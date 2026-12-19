/**
 * Which column an opinion shows once its other columns are compared with it.
 *
 * Precedence picks the most structured usable column, which proves nothing
 * about its words. Another column takes its place only where it holds every
 * word the opinion would otherwise show, holds words the decision lacks, keeps
 * the structure and fits the cluster's limits. How long a column is never
 * decides, and neither do numbers alone, which are mostly pages and lines.
 * Otherwise precedence stands and each column holding text the decision lacks
 * is reported: the stored source record keeps every column, so that text is
 * read there.
 */

import { panic } from "better-result";

import { hasDecodedMarkup } from "@stll/case-law-parsers/text-check";
import type { Block } from "@stll/legal-ast/document-ast";

import {
  COURTLISTENER_TEXT_LIMITS,
  type ParsedOpinionText,
  type TextBudget,
  type TextCandidateUnusable,
} from "./outcome";
import {
  type CourtListenerTextFormat,
  type CourtListenerTextOpinion,
  type OpinionTextSelection,
  readLowerColumns,
} from "./select";
import {
  type ComparableText,
  comparableText,
  compareColumnText,
  joinTexts,
  MISSING_TEXT_KIND,
  type MissingText,
  TEXT_COMPARISON,
} from "./text-coverage";

type ParsedSelection = Extract<OpinionTextSelection, { status: "parsed" }>;

export type SelectedOpinion<Selection = OpinionTextSelection> = {
  readonly opinion: CourtListenerTextOpinion;
  readonly selection: Selection;
  readonly spent: TextBudget;
};

export const OTHER_COLUMN_STATUS = {
  /** Holds text the decision lacks, or prints a passage more often. */
  DIFFERS: "differs",
  /** Too different from the decision to say what it holds beyond it. */
  UNALIGNED: "unaligned",
  /** Precedence chose it; the shown column holds all its words and more. */
  REPLACED: "replaced",
  /** Could not be read, so its words are not compared. */
  UNREAD: "unread",
} as const;

type UnreadReason = TextCandidateUnusable | "requires-assets" | "over-limit";

/**
 * Another text column of an opinion, reported where it adds something to
 * know. A column whose words the decision holds is left out.
 */
export type OtherTextColumn = { readonly format: CourtListenerTextFormat } & (
  | {
      readonly status: typeof OTHER_COLUMN_STATUS.DIFFERS;
      readonly missing: MissingText;
    }
  | { readonly status: typeof OTHER_COLUMN_STATUS.UNALIGNED }
  | { readonly status: typeof OTHER_COLUMN_STATUS.REPLACED }
  | {
      readonly status: typeof OTHER_COLUMN_STATUS.UNREAD;
      readonly reason: UnreadReason;
    }
);

export type SettledOpinion = SelectedOpinion<ParsedSelection> & {
  readonly otherColumns: readonly OtherTextColumn[];
};

const blocksOf = ({ units }: ParsedOpinionText): Block[] =>
  units.flatMap(({ blocks }) => blocks);

const wordsOf = (text: ParsedOpinionText): ComparableText =>
  comparableText(
    blocksOf(text)
      .map(({ plainText }) => plainText)
      .join("\n\n"),
  );

/**
 * What a reader loses when words move to a less structured column. A column
 * keeps the structure of another where it has no less of any of these.
 */
const STRUCTURE: readonly ((text: ParsedOpinionText) => number)[] = [
  ({ units }) => units.filter(({ kind }) => kind === "opinion").length,
  ({ units }) =>
    units.filter(({ boundaries }) => boundaries === "markup").length,
  ({ counts }) => counts.notes,
  ({ counts }) => counts.noteCalls.linked,
  ({ counts }) => counts.pageAnchors,
  ({ counts }) => counts.publisherLinks,
  ({ counts }) => -counts.noteSpanDefects,
  (text) => blocksOf(text).filter(({ type }) => type === "heading").length,
  (text) =>
    blocksOf(text).filter(
      (block) => block.type === "paragraph" && block.role === "quote",
    ).length,
  (text) =>
    blocksOf(text).filter(
      (block) => block.type === "paragraph" && block.listDepth !== undefined,
    ).length,
  (text) =>
    blocksOf(text)
      .flatMap((block) => (block.type === "table" ? block.rows : []))
      .reduce((cells, row) => cells + row.length, 0),
];

const keepsStructure = (
  candidate: ParsedOpinionText,
  shown: ParsedOpinionText,
): boolean => STRUCTURE.every((count) => count(candidate) >= count(shown));

/** Tags printed as text count as words, yet a decision showing them is held. */
const printsMarkup = (text: ParsedOpinionText): boolean =>
  blocksOf(text).some(({ plainText }) => hasDecodedMarkup(plainText));

type ReadColumn = {
  readonly format: CourtListenerTextFormat;
  readonly selection: ParsedSelection;
  readonly spent: TextBudget;
  readonly words: ComparableText;
};

type ComparedOpinion = {
  readonly opinion: CourtListenerTextOpinion;
  readonly first: ReadColumn;
  readonly lower: readonly ReadColumn[];
  readonly unread: readonly OtherTextColumn[];
};

const readColumns = ({
  opinion,
  selection,
  spent,
}: SelectedOpinion<ParsedSelection>): ComparedOpinion => {
  const lower: ReadColumn[] = [];
  const unread: OtherTextColumn[] = [];
  const leaveOut = (format: CourtListenerTextFormat, reason: UnreadReason) => {
    unread.push({ format, status: OTHER_COLUMN_STATUS.UNREAD, reason });
  };
  for (const { budget, format, reading } of readLowerColumns({
    ...opinion,
    selected: selection.format,
  })) {
    switch (reading.status) {
      case "accepted":
        lower.push({
          format,
          selection: {
            status: "parsed",
            format,
            structure: reading.structure,
            text: reading.text,
            sourceDefects: reading.sourceDefects,
            attempts: [],
          },
          spent: budget,
          words: wordsOf(reading.text),
        });
        break;
      case "unusable":
        leaveOut(format, reading.reason);
        break;
      case "requires-assets":
      case "over-limit":
        leaveOut(format, reading.status);
        break;
      default:
        reading satisfies never;
        panic("Unhandled column reading");
    }
  }
  return {
    opinion,
    first: {
      format: selection.format,
      selection,
      spent,
      words: wordsOf(selection.text),
    },
    lower,
    unread,
  };
};

/** The cluster's budget with `candidate` shown in place of `shown`. */
const budgetAfter = (
  cluster: TextBudget,
  shown: ReadColumn,
  candidate: ReadColumn,
): TextBudget => ({
  blocks: cluster.blocks - shown.spent.blocks + candidate.spent.blocks,
  domNodes: cluster.domNodes - shown.spent.domNodes + candidate.spent.domNodes,
});

const isWithinLimits = ({ blocks, domNodes }: TextBudget): boolean =>
  blocks <= COURTLISTENER_TEXT_LIMITS.BLOCKS &&
  domNodes <= COURTLISTENER_TEXT_LIMITS.DOM_NODES;

type ReplacesOptions = {
  readonly candidate: ReadColumn;
  readonly shown: ReadColumn;
  /** The front matter and the shown text, as the decision prints them. */
  readonly holder: ComparableText;
  /** The texts of the decision's other opinions. */
  readonly siblings: readonly ComparableText[];
};

const replaces = ({
  candidate,
  holder,
  shown,
  siblings,
}: ReplacesOptions): boolean => {
  if (
    candidate.words.spelling() === shown.words.spelling() ||
    !keepsStructure(candidate.selection.text, shown.selection.text) ||
    printsMarkup(candidate.selection.text) ||
    compareColumnText(candidate.words, shown.words).status !==
      TEXT_COMPARISON.HELD
  ) {
    return false;
  }
  const added = compareColumnText(holder, candidate.words, siblings);
  return (
    added.status === TEXT_COMPARISON.DIFFERS &&
    added.missing.kind === MISSING_TEXT_KIND.WORDS
  );
};

type SettleColumnsOptions = {
  readonly selected: readonly SelectedOpinion<ParsedSelection>[];
  /** The cluster's own text above the opinions. */
  readonly frontMatter: string;
  /** What precedence's columns and the front matter spend together. */
  readonly budget: TextBudget;
};

/** Settles the column of every opinion of one decision. */
export const settleColumns = ({
  budget,
  frontMatter,
  selected,
}: SettleColumnsOptions): SettledOpinion[] => {
  const front = comparableText(frontMatter);
  const compared = selected.map(readColumns);
  let cluster = budget;
  const settled = compared.map((opinion, index) => {
    const siblings = compared
      .toSpliced(index, 1)
      .map(({ first }) => first.words);
    let shown = opinion.first;
    // Kept through the report below, so its passages are read once.
    let holder = joinTexts(front, shown.words);
    for (const candidate of opinion.lower) {
      const after = budgetAfter(cluster, shown, candidate);
      if (
        isWithinLimits(after) &&
        replaces({ candidate, holder, shown, siblings })
      ) {
        cluster = after;
        shown = candidate;
        holder = joinTexts(front, shown.words);
      }
    }
    return { ...opinion, holder, shown };
  });
  return settled.map((settledOpinion, index) => {
    const { first, holder, lower, opinion, shown, unread } = settledOpinion;
    const siblings = settled
      .toSpliced(index, 1)
      .map((sibling) => sibling.shown.words);
    const reportOf = (column: ReadColumn): OtherTextColumn[] => {
      const { format, words } = column;
      if (column === shown || words.spelling() === shown.words.spelling()) {
        return [];
      }
      const comparison = compareColumnText(holder, words, siblings);
      switch (comparison.status) {
        case TEXT_COMPARISON.HELD:
          return column === first
            ? [{ format, status: OTHER_COLUMN_STATUS.REPLACED }]
            : [];
        case TEXT_COMPARISON.DIFFERS:
          return [
            {
              format,
              status: OTHER_COLUMN_STATUS.DIFFERS,
              missing: comparison.missing,
            },
          ];
        case TEXT_COMPARISON.UNALIGNED:
          return [{ format, status: OTHER_COLUMN_STATUS.UNALIGNED }];
        default:
          comparison satisfies never;
          return panic("Unhandled text comparison");
      }
    };
    return {
      opinion,
      spent: shown.spent,
      // The columns precedence refused stay named, whichever column is shown.
      selection: { ...shown.selection, attempts: first.selection.attempts },
      otherColumns: [...[first, ...lower].flatMap(reportOf), ...unread],
    };
  });
};
