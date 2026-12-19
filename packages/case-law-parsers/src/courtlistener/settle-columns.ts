/**
 * Which column an opinion shows once its other columns are compared with it.
 *
 * Precedence picks the most structured usable column, which proves nothing
 * about its words. Another column takes its place only where it holds every
 * word the opinion would otherwise show, holds words the decision lacks, and
 * keeps the notes, note calls, printed pages and opinion boundaries. How long
 * a column is never decides. Where no column holds the others, precedence
 * stands and each column holding words the decision lacks is reported: the
 * stored source record keeps every column, so those words are read there.
 */

import { hasDecodedMarkup } from "@stll/case-law-parsers/text-check";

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
import { comparableText, missingFrom, type MissingText } from "./text-coverage";

type ParsedSelection = Extract<OpinionTextSelection, { status: "parsed" }>;

export type SelectedOpinion<Selection = OpinionTextSelection> = {
  readonly opinion: CourtListenerTextOpinion;
  readonly selection: Selection;
  readonly spent: TextBudget;
};

/**
 * Another text column of an opinion, reported where it adds something to
 * know. A column whose words the decision holds is left out.
 */
export type OtherTextColumn = { readonly format: CourtListenerTextFormat } & (
  | {
      /** Holds a passage the decision lacks, or prints one more often. */
      readonly status: "differs";
      readonly missing: MissingText;
    }
  /** Precedence chose it; the shown column holds all its words and more. */
  | { readonly status: "replaced" }
  /** Could not be read, so its words are not compared. */
  | {
      readonly status: "unread";
      readonly reason: TextCandidateUnusable | "requires-assets" | "over-limit";
    }
);

export type SettledOpinion = SelectedOpinion<ParsedSelection> & {
  readonly otherColumns: readonly OtherTextColumn[];
};

const wordsOf = ({ units }: ParsedOpinionText): string =>
  comparableText(
    units
      .flatMap(({ blocks }) => blocks.map(({ plainText }) => plainText))
      .join("\n\n"),
  );

/** Texts side by side: no passage runs from one into the next. */
const together = (texts: readonly string[]): string => texts.join("|");

/** What a reader loses when words move to a less structured column. */
const structureOf = ({ counts, units }: ParsedOpinionText) => ({
  opinions: units.filter(({ kind }) => kind === "opinion").length,
  provenUnits: units.filter(({ boundaries }) => boundaries === "markup").length,
  notes: counts.notes,
  noteCalls: counts.noteCalls.linked,
  pages: counts.pageAnchors,
  soundNotes: -counts.noteSpanDefects,
});

const keepsStructure = (
  candidate: ParsedOpinionText,
  shown: ParsedOpinionText,
): boolean => {
  const offered = structureOf(candidate);
  const needed = structureOf(shown);
  return (
    offered.opinions >= needed.opinions &&
    offered.provenUnits >= needed.provenUnits &&
    offered.notes >= needed.notes &&
    offered.noteCalls >= needed.noteCalls &&
    offered.pages >= needed.pages &&
    offered.soundNotes >= needed.soundNotes
  );
};

type ReadColumn = {
  readonly format: CourtListenerTextFormat;
  readonly selection: ParsedSelection;
  readonly spent: TextBudget;
  readonly words: string;
};

type ComparedOpinion = {
  readonly opinion: CourtListenerTextOpinion;
  readonly columns: readonly ReadColumn[];
  readonly unread: readonly OtherTextColumn[];
};

const readColumns = ({
  opinion,
  selection,
  spent,
}: SelectedOpinion<ParsedSelection>): ComparedOpinion => {
  const columns: ReadColumn[] = [
    {
      format: selection.format,
      selection,
      spent,
      words: wordsOf(selection.text),
    },
  ];
  const unread: OtherTextColumn[] = [];
  for (const { budget, format, reading } of readLowerColumns({
    ...opinion,
    selected: selection.format,
  })) {
    if (reading.status === "accepted") {
      columns.push({
        format,
        selection: { ...reading, status: "parsed", format, attempts: [] },
        spent: budget,
        words: wordsOf(reading.text),
      });
      continue;
    }
    unread.push({
      format,
      status: "unread",
      reason: reading.status === "unusable" ? reading.reason : reading.status,
    });
  }
  return { opinion, columns, unread };
};

/** Tags printed as text count as words, yet a decision showing them is held. */
const printsMarkup = ({ units }: ParsedOpinionText): boolean =>
  units.some(({ blocks }) =>
    blocks.some(({ plainText }) => hasDecodedMarkup(plainText)),
  );

/**
 * The column `opinion` shows: precedence's, or the first after it that holds
 * all of it, and more than `elsewhere` and it do, with its structure.
 */
const shownColumn = (
  first: ReadColumn,
  lower: readonly ReadColumn[],
  elsewhere: string,
): ReadColumn => {
  let shown = first;
  for (const candidate of lower) {
    if (
      candidate.words !== shown.words &&
      candidate.spent.blocks <= COURTLISTENER_TEXT_LIMITS.BLOCKS &&
      keepsStructure(candidate.selection.text, shown.selection.text) &&
      !printsMarkup(candidate.selection.text) &&
      missingFrom(candidate.words, shown.words) === null &&
      missingFrom(together([shown.words, elsewhere]), candidate.words) !== null
    ) {
      shown = candidate;
    }
  }
  return shown;
};

/**
 * Settles the column of every opinion of one decision. `frontMatter` is the
 * cluster's own text above the opinions: a caption it holds is not missing
 * from the decision.
 */
export const settleColumns = (
  selected: readonly SelectedOpinion<ParsedSelection>[],
  frontMatter: string,
): SettledOpinion[] => {
  const front = comparableText(frontMatter);
  const compared = selected.map(readColumns);
  const precedence = compared.map(({ columns }) => columns.at(0)?.words ?? "");
  const settled = compared.flatMap((opinion, index) => {
    const [first, ...lower] = opinion.columns;
    if (first === undefined) {
      return [];
    }
    const elsewhere = together([front, ...precedence.toSpliced(index, 1)]);
    return [{ ...opinion, first, shown: shownColumn(first, lower, elsewhere) }];
  });
  const decision = together([
    front,
    ...settled.map(({ shown }) => shown.words),
  ]);
  return settled.map(({ columns, first, opinion, shown, unread }) => ({
    opinion,
    spent: shown.spent,
    // The columns precedence refused stay named, whichever column is shown.
    selection: { ...shown.selection, attempts: first.selection.attempts },
    otherColumns: [
      ...columns.flatMap((column): OtherTextColumn[] => {
        if (column === shown || column.words === shown.words) {
          return [];
        }
        // Its own opinion answers for most columns, without the rest.
        const missing =
          missingFrom(shown.words, column.words) === null
            ? null
            : missingFrom(decision, column.words);
        if (missing !== null) {
          return [{ format: column.format, status: "differs", missing }];
        }
        return column === first
          ? [{ format: column.format, status: "replaced" }]
          : [];
      }),
      ...unread,
    ],
  }));
};
