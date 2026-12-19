/**
 * What the other text columns of an opinion hold beyond the decision.
 *
 * Precedence picks the column an opinion shows, the most structured usable
 * one, which proves nothing about its words. Every later column is compared
 * with the whole decision, and one that holds more is reported by kind and
 * size. It is never shown instead: the stored source record keeps every
 * column, so that text is read there.
 */

import { panic } from "better-result";

import { type ColumnWork, spendWork, workLeft } from "./column-work";
import type { ParsedOpinionText, TextCandidateUnusable } from "./outcome";
import { printedStructure } from "./printed-structure";
import {
  type CourtListenerTextFormat,
  type CourtListenerTextOpinion,
  lowerColumnFormats,
  type OpinionTextSelection,
  readLowerColumn,
} from "./select";
import {
  type ComparableText,
  comparableText,
  compareColumnText,
  isSameText,
  joinTexts,
  type MissingText,
  TEXT_COMPARISON,
} from "./text-coverage";

export const OTHER_COLUMN_STATUS = {
  /** Holds text the decision lacks, or prints a passage more often. */
  DIFFERS: "differs",
  /** Too different or too costly to say what it holds beyond the decision. */
  UNALIGNED: "unaligned",
  /** Could not be read, so its words are not compared. */
  UNREAD: "unread",
} as const;

/** Counted over a replay: how often a fuller column prints one structure. */
export const OTHER_COLUMN_STRUCTURE = {
  /** The opinions, notes, pages, headings and tables of the shown column. */
  SAME: "same",
  OTHER: "other",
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
      readonly structure: (typeof OTHER_COLUMN_STRUCTURE)[keyof typeof OTHER_COLUMN_STRUCTURE];
    }
  | { readonly status: typeof OTHER_COLUMN_STATUS.UNALIGNED }
  | {
      readonly status: typeof OTHER_COLUMN_STATUS.UNREAD;
      readonly reason: UnreadReason;
    }
);

type ShownOpinion = {
  readonly opinion: CourtListenerTextOpinion;
  readonly selection: Extract<OpinionTextSelection, { status: "parsed" }>;
};

const wordsOf = ({ units }: ParsedOpinionText): ComparableText =>
  comparableText(
    units
      .flatMap(({ blocks }) => blocks.map(({ plainText }) => plainText))
      .join("\n\n"),
  );

const isSameStructure = (
  left: ParsedOpinionText,
  right: ParsedOpinionText,
): boolean => {
  const printed = printedStructure(right);
  const shown = printedStructure(left);
  return (
    shown.length === printed.length &&
    shown.every((mark, at) => mark === printed[at])
  );
};

type ReadOtherColumnOptions = ShownOpinion & {
  readonly format: CourtListenerTextFormat;
  readonly words: ComparableText;
  /** The front matter and the shown text, as the decision prints them. */
  readonly holder: ComparableText;
  /** The words of the decision's other opinions. */
  readonly siblings: readonly ComparableText[];
  readonly work: ColumnWork;
};

/** One later column, or null where the decision holds all it prints. */
const readOtherColumn = ({
  format,
  holder,
  opinion,
  selection,
  siblings,
  words,
  work,
}: ReadOtherColumnOptions): OtherTextColumn | null => {
  if (workLeft(work) === 0) {
    return { format, status: OTHER_COLUMN_STATUS.UNALIGNED };
  }
  const { budget, reading } = readLowerColumn(opinion, format);
  spendWork(work, budget.domNodes);
  switch (reading.status) {
    case "accepted":
      break;
    case "unusable":
      return {
        format,
        status: OTHER_COLUMN_STATUS.UNREAD,
        reason: reading.reason,
      };
    case "requires-assets":
    case "over-limit":
      return {
        format,
        status: OTHER_COLUMN_STATUS.UNREAD,
        reason: reading.status,
      };
    default:
      reading satisfies never;
      return panic("Unhandled column reading");
  }
  const text = wordsOf(reading.text);
  spendWork(work, text.tokens.length);
  if (isSameText(text, words)) {
    return null;
  }
  const comparison = compareColumnText({
    elsewhere: siblings,
    holder,
    text,
    work,
  });
  switch (comparison.status) {
    case TEXT_COMPARISON.HELD:
      return null;
    case TEXT_COMPARISON.DIFFERS:
      return {
        format,
        status: OTHER_COLUMN_STATUS.DIFFERS,
        missing: comparison.missing,
        structure: isSameStructure(selection.text, reading.text)
          ? OTHER_COLUMN_STRUCTURE.SAME
          : OTHER_COLUMN_STRUCTURE.OTHER,
      };
    case TEXT_COMPARISON.UNALIGNED:
      return { format, status: OTHER_COLUMN_STATUS.UNALIGNED };
    default:
      comparison satisfies never;
      return panic("Unhandled text comparison");
  }
};

type OtherColumnsOptions = {
  readonly selected: readonly ShownOpinion[];
  /** The cluster's own text above the opinions. */
  readonly frontMatter: string;
  /** What the comparisons of the whole cluster spend together. */
  readonly work: ColumnWork;
};

/** What the later columns of every opinion hold, by opinion row. */
export const otherColumnsOf = ({
  frontMatter,
  selected,
  work,
}: OtherColumnsOptions): ReadonlyMap<string, readonly OtherTextColumn[]> => {
  const front = comparableText(frontMatter);
  const texts = selected.map(({ selection }) => wordsOf(selection.text));
  spendWork(
    work,
    texts.reduce((sum, { tokens }) => sum + tokens.length, 0),
  );
  return new Map(
    selected.map(({ opinion, selection }, index) => {
      const words = texts[index] ?? panic("An opinion has no words");
      const holder = joinTexts(front, words);
      const siblings = texts.toSpliced(index, 1);
      return [
        opinion.row.id,
        lowerColumnFormats(opinion.row, selection.format).flatMap((format) => {
          const column = readOtherColumn({
            format,
            holder,
            opinion,
            selection,
            siblings,
            words,
            work,
          });
          return column === null ? [] : [column];
        }),
      ];
    }),
  );
};
