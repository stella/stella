/**
 * The date a CourtListener decision is shown with. The cluster's
 * `date_filed` is sometimes a later event's date (a rehearing denied, an
 * amendment), while the opinion's own front matter prints the day it was
 * decided. The printed date is shown only when the front matter states it
 * once, explicitly and cleanly, and it fits `date_filed`: never after it,
 * and within a year of it. Otherwise `date_filed` stands, with the reason.
 */
import { panic, Result } from "better-result";

import type { Block } from "@stll/legal-ast/document-ast";
import { Temporal } from "@stll/time";

import { decisionDateMinYear } from "@/api/lib/dates";

/** Why `date_filed` was kept rather than a printed date. */
export const DECISION_DATE_KEPT_REASON = {
  NO_PRINTED_LINE: "no-printed-line",
  UNCLEAN_PRINTED_LINE: "unclean-printed-line",
  SEVERAL_PRINTED_DATES: "several-printed-dates",
  AFTER_DATE_FILED: "after-date-filed",
  OVER_A_YEAR_BEFORE: "over-a-year-before-date-filed",
  NO_DATE_FILED: "no-date-filed",
} as const;
export type DecisionDateKeptReason =
  (typeof DECISION_DATE_KEPT_REASON)[keyof typeof DECISION_DATE_KEPT_REASON];

declare const shownDecisionDateProof: unique symbol;

/**
 * The day a CourtListener decision is shown with. Only `chooseDecisionDate`
 * makes one, so the shown date always carries the choice that made it.
 */
export type ShownDecisionDate = string & {
  readonly [shownDecisionDateProof]: true;
};

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/u;
const isShownDecisionDate = (day: string): day is ShownDecisionDate =>
  ISO_DAY.test(day);
const shown = (day: string): ShownDecisionDate =>
  isShownDecisionDate(day)
    ? day
    : panic(`A decision date is a canonical calendar day, not "${day}"`);

export type DecisionDateChoice =
  | {
      readonly source: "printed-line";
      readonly date: ShownDecisionDate;
      /** The front-matter line the date is read from, as printed. */
      readonly line: string;
    }
  | {
      readonly source: "date-filed";
      readonly date: ShownDecisionDate | undefined;
      readonly reason: DecisionDateKeptReason;
    };

const MONTH_NAMES = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
] as const;

/**
 * A line that opens with a decision-date label, wherever its date stands
 * and however many parentheses open it (more than one makes it unclean).
 */
const LABELLED =
  /^[(\s]*(?:decided(?:\s+and\s+filed)?|(?:opinion\s+|date\s+)?filed)\b/iu;
/** A line set in parentheses, which close it (a period may follow them). */
const PARENTHESISED = /^\((?<inner>[^()]*)\)\.?$/u;
const SPACES = /\s+/gu;
/**
 * A labelled line that is only its label and one written-out or numeric
 * date, outside any parentheses. It reads the line with its spaces
 * collapsed to single ones.
 */
const CLEAN =
  /^(?:decided(?: and filed)?|(?:opinion |date )?filed) ?:? ?(?:(?<month>[a-z]+)\.? (?<day>\d{1,2}), ?(?<year>\d{4})|(?<mm>\d{1,2})\/(?<dd>\d{1,2})\/(?<yyyy>\d{4})) ?\.?$/iu;

/**
 * A month written out, cut to its first three letters, or as "Sept", as
 * its two-digit number.
 */
const monthOf = (written: string): string | undefined => {
  const name = written.toLowerCase();
  const index = MONTH_NAMES.findIndex(
    (month) =>
      month === name ||
      month.slice(0, 3) === name ||
      (month === "september" && name === "sept"),
  );
  return index === -1 ? undefined : String(index + 1).padStart(2, "0");
};

/**
 * The calendar day a clean labelled line states, or `null`. Only the
 * calendar decides: the guards against `date_filed` bound it, never today.
 */
const printedDayOf = (line: string): string | null => {
  const inner = PARENTHESISED.exec(line)?.groups?.["inner"] ?? line;
  const groups = CLEAN.exec(inner.replace(SPACES, " ").trim())?.groups;
  if (groups === undefined) {
    return null;
  }
  const month =
    groups["month"] === undefined
      ? groups["mm"]?.padStart(2, "0")
      : monthOf(groups["month"]);
  const year = groups["year"] ?? groups["yyyy"];
  const dayOfMonth = (groups["day"] ?? groups["dd"])?.padStart(2, "0");
  if (month === undefined || year === undefined || dayOfMonth === undefined) {
    return null;
  }
  // An ISO day that is not on the calendar (30 February, month 13) throws.
  const day = Result.try(() =>
    Temporal.PlainDate.from(`${year}-${month}-${dayOfMonth}`),
  );
  // A day before the jurisdiction's floor is no decision date the corpus
  // stores, so the line cannot be read as one.
  return Result.isError(day) || day.value.year < decisionDateMinYear("USA")
    ? null
    : day.value.toString();
};

/** The front matter's lines: outside notes, one per printed line. */
const frontMatterLines = (blocks: readonly Block[]): string[] =>
  blocks.flatMap((block) =>
    block.type === "paragraph" &&
    block.note === undefined &&
    block.role === "front-matter"
      ? block.plainText.split("\n").map((line) => line.trim())
      : [],
  );

export const chooseDecisionDate = ({
  blocks,
  dateFiled,
}: {
  readonly blocks: readonly Block[];
  /** The cluster's `date_filed`, already canonical; absent when invalid. */
  readonly dateFiled: string | undefined;
}): DecisionDateChoice => {
  const kept = (reason: DecisionDateKeptReason): DecisionDateChoice => ({
    source: "date-filed",
    date: dateFiled === undefined ? undefined : shown(dateFiled),
    reason,
  });
  const labelled = frontMatterLines(blocks).filter((line) =>
    LABELLED.test(line),
  );
  if (labelled.length === 0) {
    return kept(DECISION_DATE_KEPT_REASON.NO_PRINTED_LINE);
  }
  const printed: { readonly line: string; readonly day: string }[] = [];
  for (const line of labelled) {
    const day = printedDayOf(line);
    if (day === null) {
      return kept(DECISION_DATE_KEPT_REASON.UNCLEAN_PRINTED_LINE);
    }
    printed.push({ line, day });
  }
  // A caption printed twice repeats its line; one date is still one statement.
  const [first] = printed;
  if (first === undefined || printed.some(({ day }) => day !== first.day)) {
    return kept(DECISION_DATE_KEPT_REASON.SEVERAL_PRINTED_DATES);
  }
  if (dateFiled === undefined) {
    return kept(DECISION_DATE_KEPT_REASON.NO_DATE_FILED);
  }
  const printedDay = Temporal.PlainDate.from(first.day);
  const filedDay = Temporal.PlainDate.from(dateFiled);
  if (Temporal.PlainDate.compare(printedDay, filedDay) > 0) {
    return kept(DECISION_DATE_KEPT_REASON.AFTER_DATE_FILED);
  }
  // A year before 29 February is 28 February of the year before.
  if (
    Temporal.PlainDate.compare(printedDay, filedDay.subtract({ years: 1 })) < 0
  ) {
    return kept(DECISION_DATE_KEPT_REASON.OVER_A_YEAR_BEFORE);
  }
  return { source: "printed-line", date: shown(first.day), line: first.line };
};
