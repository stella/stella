/**
 * What the other text columns of an opinion hold beyond the decision.
 *
 * Precedence picks the column an opinion shows, the most structured usable
 * one, which proves nothing about its words. Every later column is compared
 * with the decision as composed, after repeated captions and apparatus are
 * left out, and one that holds more is reported by kind and size.
 *
 * It is never shown instead. A column holds more where the first is a word
 * subsequence of it, so "did not find" holds more than "did find", and no
 * count tells which the court wrote. The stored source record keeps every
 * column, so that text is read there.
 */

import { panic } from "better-result";

import type { Block } from "@stll/legal-ast/document-ast";

import { withoutCaptions } from "./caption-paragraphs";
import { type ColumnWork, spendWork } from "./column-work";
import type { ComparableText } from "./moved-passages";
import type { TextCandidateUnusable, TextUnit } from "./outcome";
import { type PrintedMark, printedStructure } from "./printed-structure";
import {
  columnUsability,
  type CourtListenerTextFormat,
  type CourtListenerTextOpinion,
  lowerColumnFormats,
  parseLowerColumn,
} from "./select";
import {
  comparableText,
  compareColumnText,
  isSameText,
  joinTexts,
  type MissingText,
  type SurplusText,
  surplusText,
  TEXT_COMPARISON,
  textSize,
} from "./text-coverage";
import { COURTLISTENER_TEXT_USABILITY } from "./usability";
import { type Parting, sharedWordsBefore } from "./word-alignment";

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
  /**
   * Every word of the shown column, and its opinions, notes, calls, pages,
   * headings and tables, each at the same place among those words.
   */
  SAME: "same",
  OTHER: "other",
} as const;

type UnreadReason = TextCandidateUnusable | "requires-assets" | "over-limit";

export const UNALIGNED_REASON = {
  TOO_DIFFERENT: "too-different",
  WORK_LIMIT: "work-limit",
} as const;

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
  | {
      readonly status: typeof OTHER_COLUMN_STATUS.UNALIGNED;
      readonly reason: typeof UNALIGNED_REASON.TOO_DIFFERENT;
      /** Letters and digits of the column and of the shown opinion. */
      readonly characters: number;
      readonly shownCharacters: number;
      /** The least the column holds beyond the decision. */
      readonly atLeast: SurplusText;
    }
  | {
      readonly status: typeof OTHER_COLUMN_STATUS.UNALIGNED;
      readonly reason: typeof UNALIGNED_REASON.WORK_LIMIT;
      /** The stored columns' lengths, markup included: nothing more is read. */
      readonly sourceLength: number;
      readonly shownSourceLength: number;
    }
  | {
      readonly status: typeof OTHER_COLUMN_STATUS.UNREAD;
      readonly reason: UnreadReason;
    }
);

/** An opinion as the decision prints it. */
type ComposedOpinion = {
  readonly opinion: CourtListenerTextOpinion;
  readonly format: CourtListenerTextFormat;
  readonly units: readonly TextUnit[];
  /** The front matter's paragraphs the opinion does not print again. */
  readonly captions: ReadonlySet<string>;
};

/** A column the work ended before or at. */
const pastTheWork = (
  { format: shownFormat, opinion: { row } }: ComposedOpinion,
  format: CourtListenerTextFormat,
): OtherTextColumn => ({
  format,
  status: OTHER_COLUMN_STATUS.UNALIGNED,
  reason: UNALIGNED_REASON.WORK_LIMIT,
  sourceLength: row[format].length,
  shownSourceLength: row[shownFormat].length,
});

const blocksOf = (units: readonly TextUnit[]): readonly Block[] =>
  units.flatMap(({ blocks }) => blocks);

const wordsOf = (
  blocks: readonly Block[],
  work: ColumnWork,
): ComparableText | null =>
  comparableText(blocks.map(({ plainText }) => plainText).join("\n\n"), work);

type CompareStructureOptions = {
  readonly shown: ComposedOpinion;
  readonly units: readonly TextUnit[];
  readonly partings: readonly Parting[];
  /** Words of the holder before the shown opinion. */
  readonly frontWords: number;
  readonly work: ColumnWork;
};

/**
 * Whether `units` print the shown structure, or null if the work ends. Where
 * they lack a shown word, no place among the words is proven the same: a note
 * call moved past a repeated word reads as that word moved past the call.
 */
const compareStructure = ({
  frontWords,
  partings,
  shown,
  units,
  work,
}: CompareStructureOptions):
  | (typeof OTHER_COLUMN_STRUCTURE)[keyof typeof OTHER_COLUMN_STRUCTURE]
  | null => {
  const lacksShownWord = partings.some(
    ({ holder, holderAt }) =>
      holder.length > 0 && holderAt + holder.length > frontWords,
  );
  if (lacksShownWord) {
    return OTHER_COLUMN_STRUCTURE.OTHER;
  }
  const composed = new Set(
    blocksOf(withoutCaptions(units, shown.captions).units),
  );
  const first = printedStructure({
    units: shown.units,
    leftOut: new Set(),
    work,
  });
  const other =
    first === null
      ? null
      : printedStructure({
          units,
          leftOut: new Set(
            blocksOf(units).filter((block) => !composed.has(block)),
          ),
          work,
        });
  if (
    first === null ||
    other === null ||
    !spendWork(work, 2 * partings.length + first.length + other.length)
  ) {
    return null;
  }
  const placesOf = (marks: readonly PrintedMark[], wordsAhead: number) =>
    marks.map(({ wordsBefore }) => wordsAhead + wordsBefore);
  const firstPlaces = sharedWordsBefore({
    partings,
    side: "holder",
    places: placesOf(first, frontWords),
  });
  const otherPlaces = sharedWordsBefore({
    partings,
    side: "text",
    places: placesOf(other, 0),
  });
  return first.length === other.length &&
    first.every(
      ({ mark }, at) =>
        mark === other[at]?.mark && firstPlaces[at] === otherPlaces[at],
    )
    ? OTHER_COLUMN_STRUCTURE.SAME
    : OTHER_COLUMN_STRUCTURE.OTHER;
};

type ComparedTexts = {
  readonly words: ComparableText;
  /** The front matter and the opinion, as the decision prints them. */
  readonly holder: ComparableText;
  /** The words of the decision's other opinions. */
  readonly siblings: readonly ComparableText[];
};

type ReadOtherColumnOptions = {
  readonly shown: ComposedOpinion;
  readonly format: CourtListenerTextFormat;
  readonly texts: ComparedTexts;
  readonly work: ColumnWork;
};

/**
 * One later column, or null where the decision holds all it prints. A charge
 * that does not fit ends it as `unaligned`, whatever was found before. Only a
 * column that adds words is asked whether it holds an opinion at all.
 */
const readOtherColumn = ({
  format,
  shown,
  texts: { holder, siblings, words },
  work,
}: ReadOtherColumnOptions): OtherTextColumn | null => {
  const unaligned = pastTheWork(shown, format);
  const { domNodes, parsed } = parseLowerColumn(
    shown.opinion,
    format,
    work.left,
  );
  if (!spendWork(work, domNodes)) {
    return unaligned;
  }
  switch (parsed.status) {
    case "parsed":
      break;
    case "unusable":
      return {
        format,
        status: OTHER_COLUMN_STATUS.UNREAD,
        reason: parsed.reason,
      };
    case "requires-assets":
    case "over-limit":
      return {
        format,
        status: OTHER_COLUMN_STATUS.UNREAD,
        reason: parsed.status,
      };
    default:
      parsed satisfies never;
      return panic("Unhandled column outcome");
  }
  const text = wordsOf(blocksOf(parsed.text.units), work);
  if (text === null || !spendWork(work, text.tokens.length)) {
    return unaligned;
  }
  if (isSameText(text, words)) {
    return null;
  }
  const comparison = compareColumnText({
    elsewhere: siblings,
    holder,
    text,
    work,
  });
  if (comparison.status === TEXT_COMPARISON.HELD) {
    return null;
  }
  if (work.status === "spent") {
    return unaligned;
  }
  const usability = columnUsability(parsed.text.units);
  if (usability !== COURTLISTENER_TEXT_USABILITY.USABLE) {
    return { format, status: OTHER_COLUMN_STATUS.UNREAD, reason: usability };
  }
  switch (comparison.status) {
    case TEXT_COMPARISON.DIFFERS: {
      const structure = compareStructure({
        shown,
        units: parsed.text.units,
        partings: comparison.partings,
        frontWords: holder.tokens.length - words.tokens.length,
        work,
      });
      return structure === null
        ? unaligned
        : {
            format,
            status: OTHER_COLUMN_STATUS.DIFFERS,
            missing: comparison.missing,
            structure,
          };
    }
    case TEXT_COMPARISON.UNALIGNED: {
      const atLeast = surplusText({ elsewhere: siblings, holder, text, work });
      return atLeast === null
        ? unaligned
        : {
            format,
            status: OTHER_COLUMN_STATUS.UNALIGNED,
            reason: UNALIGNED_REASON.TOO_DIFFERENT,
            characters: textSize(text),
            shownCharacters: textSize(words),
            atLeast,
          };
    }
    default:
      comparison satisfies never;
      return panic("Unhandled text comparison");
  }
};

/** Each of `blocks` read as one text, or null if the work ends first. */
const readTexts = (
  texts: readonly (readonly Block[])[],
  work: ColumnWork,
): ComparableText[] | null => {
  const read: ComparableText[] = [];
  for (const blocks of texts) {
    const words = wordsOf(blocks, work);
    if (words === null) {
      return null;
    }
    read.push(words);
  }
  return read;
};

type OtherColumnsOptions = {
  readonly opinions: readonly ComposedOpinion[];
  /** The decision's own blocks above the opinions. */
  readonly frontMatter: readonly Block[];
  /** What the comparisons of the whole cluster spend together. */
  readonly work: ColumnWork;
};

/** What the later columns of every opinion hold, by opinion row. */
export const otherColumnsOf = ({
  frontMatter,
  opinions,
  work,
}: OtherColumnsOptions): ReadonlyMap<string, readonly OtherTextColumn[]> => {
  const rows = opinions.map((shown) => ({
    shown,
    formats: lowerColumnFormats(shown.opinion.row, shown.format),
  }));
  const [front, ...texts] = rows.some(({ formats }) => formats.length > 0)
    ? (readTexts(
        [frontMatter, ...opinions.map(({ units }) => blocksOf(units))],
        work,
      ) ?? [])
    : [];
  const comparedTexts = (index: number): ComparedTexts | null => {
    const words = texts[index];
    if (front === undefined || words === undefined) {
      return null;
    }
    const holder = joinTexts({ first: front, second: words, work });
    return holder === null
      ? null
      : { words, holder, siblings: texts.toSpliced(index, 1) };
  };
  return new Map(
    rows.map(({ formats, shown }, index) => {
      const compared = formats.length === 0 ? null : comparedTexts(index);
      return [
        shown.opinion.row.id,
        formats.flatMap((format): OtherTextColumn[] => {
          if (compared === null || work.status === "spent") {
            return [pastTheWork(shown, format)];
          }
          const column = readOtherColumn({
            format,
            shown,
            texts: compared,
            work,
          });
          return column === null ? [] : [column];
        }),
      ];
    }),
  );
};
