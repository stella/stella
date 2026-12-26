import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { Block, ParagraphRole } from "@stll/legal-ast/document-ast";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import {
  chooseDecisionDate,
  DECISION_DATE_KEPT_REASON,
  type DecisionDateKeptReason,
} from "./printed-decision-date";

/**
 * Generated front matter. The oracle decides from the generated structure
 * (which lines are labelled, which date each states, whether each is clean),
 * never by reading the printed text back.
 */
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;
const SHORT = [
  "Jan.",
  "Feb.",
  "Mar.",
  "Apr.",
  "May",
  "June",
  "July",
  "Aug.",
  "Sept.",
  "Oct.",
  "Nov.",
  "Dec.",
] as const;
const LABELS = [
  "Decided",
  "Filed",
  "Opinion filed",
  "Decided and Filed",
  "Date Filed:",
] as const;

// Every calendar day from 1789 to 2199, leap days and month ends included.
const FIRST_DAY = Temporal.PlainDate.from("1789-01-01");
const day = fc
  .integer({ min: 0, max: 150_000 })
  .map((offset) => FIRST_DAY.add({ days: offset }));

type Line =
  | { kind: "labelled"; date: Temporal.PlainDate; clean: boolean; text: string }
  | { kind: "other"; text: string };

const writtenDate = (date: Temporal.PlainDate, style: number) => {
  switch (style % 4) {
    case 0:
      return `${MONTHS[date.month - 1] ?? ""} ${date.day}, ${date.year}`;
    case 1:
      return `${SHORT[date.month - 1] ?? ""} ${date.day}, ${date.year}`;
    case 2:
      return `${date.month}/${date.day}/${date.year}`;
    default:
      return `${String(date.month).padStart(2, "0")}/${String(date.day).padStart(2, "0")}/${date.year}`;
  }
};

/** How a line is enclosed, and whether that leaves it clean. */
const ENCLOSURES = [
  { open: "", close: "", balanced: true },
  { open: "(", close: ")", balanced: true },
  { open: "(", close: ").", balanced: true },
  { open: "(", close: "", balanced: false },
  { open: "", close: ")", balanced: false },
  { open: "((", close: "))", balanced: false },
] as const;

const line: fc.Arbitrary<Line> = fc.oneof(
  fc
    .record({
      label: fc.constantFrom(...LABELS),
      date: day,
      style: fc.nat(3),
      dot: fc.boolean(),
      enclosure: fc.constantFrom(...ENCLOSURES),
      // An unclean line carries a second statement after its date.
      trailing: fc.boolean(),
    })
    .map(({ label, date, style, dot, enclosure, trailing }) => ({
      kind: "labelled" as const,
      date,
      clean: enclosure.balanced && !trailing,
      text: `${enclosure.open}${label} ${writtenDate(date, style)}${dot ? "." : ""}${trailing ? " Rehearing Denied" : ""}${enclosure.close}`,
    })),
  // Month words: only full names, three-letter cuts and "Sept" are months.
  fc.constantFrom(
    ...[
      ["Sep", true],
      ["Sept", true],
      ["Marc", false],
      ["Janu", false],
      ["Ju", false],
    ].map(([month, clean]) => ({
      kind: "labelled" as const,
      date: Temporal.PlainDate.from(clean ? "1950-09-16" : "1950-01-16"),
      clean: clean === true,
      text: `Decided ${String(month)} 16, 1950.`,
    })),
  ),
  fc
    .constantFrom(
      "Argued Oct. 3, 1990.",
      "Submitted May 4, 1992",
      "Rehearing Denied Dec. 5, 1955.",
      "United States Court of Appeals",
      "Nos. 22154, 22442.",
    )
    .map((text) => ({ kind: "other" as const, text })),
);

/** The lines as front-matter paragraphs, `perBlock` lines to each. */
const frontMatter = (
  lines: readonly Line[],
  role: ParagraphRole,
  perBlock = lines.length,
): Block[] => {
  const blocks: Block[] = [];
  for (let start = 0; start < lines.length; start += Math.max(perBlock, 1)) {
    const text = lines
      .slice(start, start + Math.max(perBlock, 1))
      .map((l) => l.text)
      .join("\n");
    blocks.push({
      type: "paragraph",
      id: `cl-headmatter-b${start + 1}`,
      anchorId: `cl-headmatter-p${start + 1}`,
      role,
      inlines: [{ type: "text", text }],
      plainText: text,
    });
  }
  return blocks;
};

/** A footnote in the front matter: its words are no statement of the date. */
const noteBlock: Block = {
  type: "paragraph",
  id: "cl-headmatter-b99",
  anchorId: "cl-headmatter-fn1",
  role: "front-matter",
  note: { type: "footnote", label: "1", noteId: "cl-headmatter-fn1" },
  inlines: [{ type: "text", text: "Decided March 3, 1900." }],
  plainText: "Decided March 3, 1900.",
};

const oracle = (
  lines: readonly Line[],
  filed: Temporal.PlainDate,
): { date: string; reason: DecisionDateKeptReason | null } => {
  const kept = (reason: DecisionDateKeptReason) => ({
    date: filed.toString(),
    reason,
  });
  const labelled = lines.filter((l) => l.kind === "labelled");
  const [printed] = labelled;
  if (printed === undefined) {
    return kept(DECISION_DATE_KEPT_REASON.NO_PRINTED_LINE);
  }
  if (labelled.some((l) => !l.clean)) {
    return kept(DECISION_DATE_KEPT_REASON.UNCLEAN_PRINTED_LINE);
  }
  if (new Set(labelled.map((l) => l.date.toString())).size > 1) {
    return kept(DECISION_DATE_KEPT_REASON.SEVERAL_PRINTED_DATES);
  }
  if (Temporal.PlainDate.compare(printed.date, filed) > 0) {
    return kept(DECISION_DATE_KEPT_REASON.AFTER_DATE_FILED);
  }
  // A year before date_filed: the same month and day a year earlier, the
  // day cut to that month's length (29 February -> 28 February).
  const daysInMonth = Temporal.PlainYearMonth.from({
    year: filed.year - 1,
    month: filed.month,
  }).daysInMonth;
  const earliest = Temporal.PlainDate.from({
    year: filed.year - 1,
    month: filed.month,
    day: Math.min(filed.day, daysInMonth),
  });
  if (Temporal.PlainDate.compare(printed.date, earliest) < 0) {
    return kept(DECISION_DATE_KEPT_REASON.OVER_A_YEAR_BEFORE);
  }
  return { date: printed.date.toString(), reason: null };
};

test(
  "the shown date is the one clean printed date that fits date_filed, else date_filed",
  async () => {
    await assertProperty(
      "the shown date is the one clean printed date that fits date_filed, else date_filed",
      fc.property(
        fc.array(line, { maxLength: 4 }).chain((lines) => {
          const printed = lines.find((l) => l.kind === "labelled");
          // A date_filed around a printed date exercises both guards' edges.
          const near =
            printed?.kind === "labelled"
              ? [
                  fc
                    .integer({ min: -800, max: 800 })
                    .map((offset) => printed.date.add({ days: offset })),
                  fc
                    .constantFrom(-1, 0, 1)
                    .map((offset) =>
                      printed.date.add({ years: 1 }).add({ days: offset }),
                    ),
                ]
              : [];
          return fc.tuple(
            fc.constant(lines),
            fc.oneof(day, ...near),
            fc.boolean(),
            fc.integer({ min: 1, max: 3 }),
            fc.boolean(),
          );
        }),
        ([lines, filed, repeated, perBlock, withNote]) => {
          // A caption printed twice repeats its lines.
          const printed = repeated ? [...lines, ...lines] : lines;
          const choice = chooseDecisionDate({
            blocks: [
              ...frontMatter(printed, "front-matter", perBlock),
              ...(withNote ? [noteBlock] : []),
            ],
            dateFiled: filed.toString(),
          });
          const expected = oracle(printed, filed);
          expect<string | undefined>(choice.date).toBe(expected.date);
          expect(choice.source === "date-filed" ? choice.reason : null).toBe(
            expected.reason,
          );
        },
      ),
    );
  },
  propertyTestTimeout(10_000),
);

describe("printed decision dates outside the front matter", () => {
  test("a labelled line in the opinion body is not read", () => {
    const choice = chooseDecisionDate({
      blocks: frontMatter(
        [
          {
            kind: "labelled",
            date: Temporal.PlainDate.from("1950-01-16"),
            clean: true,
            text: "Decided January 16, 1950.",
          },
        ],
        "argumentation",
      ),
      dateFiled: "1950-02-13",
    });
    expect<string | undefined>(choice.date).toBe("1950-02-13");
    expect(choice.source === "date-filed" && choice.reason).toBe(
      DECISION_DATE_KEPT_REASON.NO_PRINTED_LINE,
    );
  });

  test("a printed date with no valid date_filed keeps date_filed absent", () => {
    const choice = chooseDecisionDate({
      blocks: frontMatter(
        [
          {
            kind: "labelled",
            date: Temporal.PlainDate.from("1950-01-16"),
            clean: true,
            text: "Decided January 16, 1950.",
          },
        ],
        "front-matter",
      ),
      dateFiled: undefined,
    });
    expect(choice).toEqual({
      source: "date-filed",
      date: undefined,
      reason: DECISION_DATE_KEPT_REASON.NO_DATE_FILED,
    });
  });

  test("a printed day before the corpus floor is not clean", () => {
    const choice = chooseDecisionDate({
      blocks: frontMatter(
        [{ kind: "other", text: "Decided Dec. 31, 1599." }],
        "front-matter",
      ),
      dateFiled: "1600-06-01",
    });
    expect<string | undefined>(choice.date).toBe("1600-06-01");
    expect(choice.source === "date-filed" && choice.reason).toBe(
      DECISION_DATE_KEPT_REASON.UNCLEAN_PRINTED_LINE,
    );
  });

  test("an impossible printed day is not clean", () => {
    const choice = chooseDecisionDate({
      blocks: frontMatter(
        [{ kind: "other", text: "Decided February 30, 1950." }],
        "front-matter",
      ),
      dateFiled: "1950-03-13",
    });
    expect(choice.source === "date-filed" && choice.reason).toBe(
      DECISION_DATE_KEPT_REASON.UNCLEAN_PRINTED_LINE,
    );
  });
});
