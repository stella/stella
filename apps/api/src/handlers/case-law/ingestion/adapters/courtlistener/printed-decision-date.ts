/**
 * The date a CourtListener decision is shown with. The cluster's
 * `date_filed` is sometimes a later event's date (a rehearing denied, an
 * amendment), while the opinion's own front matter prints the day it was
 * decided. The printed date is shown only when the front matter states it
 * once, explicitly and cleanly, and it fits `date_filed`: never after it,
 * and within a year of it. Otherwise `date_filed` stands, with the reason.
 */
import type { Block } from "@stll/legal-ast/document-ast";
import { Temporal } from "@stll/time";

import { canonicalDecisionDate } from "@/api/lib/dates";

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

export type DecisionDateChoice =
  | {
      readonly source: "printed-line";
      readonly date: string;
      /** The front-matter line the date is read from, as printed. */
      readonly line: string;
    }
  | {
      readonly source: "date-filed";
      readonly date: string | undefined;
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

/** A line that opens with a decision-date label, wherever its date stands. */
const LABELLED =
  /^\(?\s*(?:decided(?:\s+and\s+filed)?|(?:opinion\s+|date\s+)?filed)\b/iu;
/** A labelled line that is only its label and one written-out or numeric date. */
const CLEAN =
  /^\(?\s*(?:decided(?:\s+and\s+filed)?|(?:opinion\s+|date\s+)?filed)\s*:?\s*(?:(?<month>[a-z]+)\.?\s+(?<day>\d{1,2}),\s*(?<year>\d{4})|(?<mm>\d{1,2})\/(?<dd>\d{1,2})\/(?<yyyy>\d{4}))\s*\.?\s*\)?\s*$/iu;

/** A month written out or abbreviated to three letters or more ("Sept"). */
const monthOf = (written: string): number | undefined => {
  const name = written.toLowerCase();
  const index =
    name.length < 3
      ? -1
      : MONTH_NAMES.findIndex((month) => month.startsWith(name));
  return index === -1 ? undefined : index + 1;
};

const pad = (value: number) => String(value).padStart(2, "0");

/** The calendar day a clean labelled line states, or `null`. */
const printedDayOf = (line: string): string | null => {
  const groups = CLEAN.exec(line)?.groups;
  if (groups === undefined) {
    return null;
  }
  const month =
    groups["month"] === undefined
      ? Number(groups["mm"])
      : monthOf(groups["month"]);
  const day = Number(groups["day"] ?? groups["dd"]);
  const year = Number(groups["year"] ?? groups["yyyy"]);
  if (month === undefined) {
    return null;
  }
  return canonicalDecisionDate(`${year}-${pad(month)}-${pad(day)}`, "USA");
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
    date: dateFiled,
    reason,
  });
  const labelled = frontMatterLines(blocks).filter((line) =>
    LABELLED.test(line),
  );
  if (labelled.length === 0) {
    return kept(DECISION_DATE_KEPT_REASON.NO_PRINTED_LINE);
  }
  const printed = labelled.map((line) => ({ line, day: printedDayOf(line) }));
  if (printed.some(({ day }) => day === null)) {
    return kept(DECISION_DATE_KEPT_REASON.UNCLEAN_PRINTED_LINE);
  }
  // A caption printed twice repeats its line; one date is still one statement.
  const days = new Set(printed.map(({ day }) => day));
  const [first] = printed;
  if (days.size !== 1 || first === undefined || first.day === null) {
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
  if (Temporal.PlainDate.compare(printedDay.add({ years: 1 }), filedDay) < 0) {
    return kept(DECISION_DATE_KEPT_REASON.OVER_A_YEAR_BEFORE);
  }
  return { source: "printed-line", date: first.day, line: first.line };
};
